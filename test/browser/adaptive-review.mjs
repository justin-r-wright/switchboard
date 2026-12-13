// JRWP-980 local design regression checks for the selected fix and a retained winner.
// Every profile, run and verdict is synthetic and lives in a temporary folder. Only local HTTP and the fake Codex CLI run.
// Install Playwright separately, then run: node test/browser/adaptive-review.mjs (PROBE_WIDTH=375 runs one width).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'switchboard-adaptive-browser-'));
const configHome = join(root, 'config');
const stateHome = join(root, 'state');
const cwd = join(root, 'work');
mkdirSync(join(root, 'home'), { recursive: true });
mkdirSync(cwd);
Object.assign(process.env, {
  HOME: join(root, 'home'),
  XDG_CONFIG_HOME: configHome,
  XDG_STATE_HOME: stateHome,
  XDG_CACHE_HOME: join(root, 'cache'),
});
for (const name of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'])
  delete process.env[name];

const { saveConfig } = await import('../../dist/config.js');
const { uiAccess } = await import('../../dist/ui/access.js');
const { createUiServer } = await import('../../dist/ui/server.js');
const { uiHeaders } = await import('../ui-access.mjs');
const { adaptiveConfig, buildHistory, makeCodexHomes, seededRun, buildTrial, seedTrial, writeState } =
  await import('../adaptive-fixtures.mjs');
const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');

const save = (config) => {
  saveConfig(config);
  makeCodexHomes(configHome, config);
};

test('Keep the selected fix and the trial result independent of other edits', async (t) => {
  const prev = process.cwd();
  process.chdir(cwd);
  t.after(() => {
    process.chdir(prev);
    rmSync(root, { recursive: true, force: true });
  });
  save(adaptiveConfig());
  const secret = (await import('../../dist/ui/access.js')).newSecret();
  const { server } = createUiServer({ secret, latest: async () => undefined });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(url, uiAccess(secret).connectKey);

  const browser = await chromium.launch({
    executablePath: process.env.SWITCHBOARD_BROWSER_EXECUTABLE || undefined,
  });
  t.after(() => browser.close());
  const errors = [];
  const open = async (width = 1280) => {
    const context = await browser.newContext({ viewport: { width, height: 960 } });
    const [name, value] = headers.Cookie.split('=');
    await context.addCookies([{ name, value, url }]);
    await context.addInitScript((proof) => {
      if (location.hostname === '127.0.0.1') localStorage.setItem('switchboard-browser-proof', proof);
    }, headers['Switchboard-Browser-Proof']);
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(url);
    return page;
  };
  const panel = (page) => page.locator('#adaptive-panel');
  const results = (page) => page.locator('#adaptive-results');
  const ready = async (where, text) => {
    try {
      await where.getByText(text, { exact: true }).first().waitFor();
    } catch (error) {
      error.message += '\nShown: ' + (await where.innerText().catch(() => '(missing)'));
      throw error;
    }
  };
  const trio = async (where) =>
    (await where.locator('.adp-trio dd:not(.adp-eligible)').allInnerTexts()).map((text) => text.trim());
  const classes = async (page) => {
    await page.locator('#tab-classes').click();
    await panel(page).locator('.adp-trio').waitFor();
  };
  const analytics = async (page) => {
    await page.locator('#tab-analytics').click();
    await results(page).locator('.adp-trio').waitFor();
  };
  const widths = process.env.PROBE_WIDTH ? [Number(process.env.PROBE_WIDTH)] : [1280, 375];
  assert.ok(widths.every(width => [1280, 375].includes(width)));
  const failures = [];
  for (const width of widths) {
    const view = async () => (await fetch(url + '/api/adaptive?class=coding', { headers })).json();
    const cleanPage = async () => {
      const page = await open(width);
      if (width === 375) await page.locator('#class-select-0').click();
      await panel(page).locator('.adp-trio').waitFor();
      await page.waitForLoadState('networkidle');
      return page;
    };
    function check(id, ok, observed) {
      console.log(width, ok ? 'PASS' : 'FAIL', id, JSON.stringify(observed));
      if (!ok) failures.push(width + ' ' + id);
    }
    const onRuns = async (page) => {
      const loaded = page.waitForResponse((r) => r.url() === url + '/api/runs');
      await page.locator('#tab-runs').click();
      await (await loaded).finished();
      await page.waitForLoadState('networkidle');
    };
    const press = async (page, id, key = 'Enter') => page.locator('#' + id).press(key);
    const a = 'r_seed-99-0';
    const b = 'r_seed-99-1';
    const show = async (page, run) => {
      await press(page, 'run-' + run + '-toggle');
      await ready(page.locator('#run-' + run + '-feedback'), 'Your feedback · Revision 1');
    };

    for (const mode of ['manual', 'automatic']) {
      const extraRuns = ['r_short', 'r_long'].map((run, index) => seededRun({
        run, level: 'xhigh', started: new Date(Date.now() - (3 - index) * 1_000_000).toISOString(),
        seconds: index ? 600 : 60, attempt: { adaptive: undefined },
      }));
      seedTrial(stateHome, {
        extraRuns, runPatch: (_, i, j) => i === 99 && j === 0 ? { extra: { changeSha: 'a'.repeat(40) } } : {},
      });
      const page = await cleanPage();
      if (mode === 'manual') {
        await analytics(page);
        await press(page, 'adaptive-results-apply');
        await ready(results(page), 'High runs next.');
      } else {
        await press(page, 'adaptive-auto-summary');
        await press(page, 'adaptive-enable');
        await ready(panel(page), 'Automatic is on. High runs next.');
      }
      await onRuns(page);
      await show(page, a);
      await show(page, b);
      await press(page, 'run-' + b + '-verdict-fixes');
      await ready(page.locator('#run-' + b + '-feedback'), 'Your feedback · Revision 2');
      const picker = page.locator('#run-' + b + '-fix-run');
      await picker.selectOption('r_short');
      assert.equal(await picker.inputValue(), 'r_short');
      await press(page, 'run-' + a + '-check-summary');
      await page.locator('#run-' + a + '-check-source').selectOption('test');
      await page.locator('#run-' + a + '-check-verdict').selectOption('worked');
      await press(page, 'run-' + a + '-check-bound', 'Space');
      await press(page, 'run-' + a + '-check-save');
      await ready(page.locator('#run-' + a + '-feedback'), 'Independent test · Worked');
      const selected = await picker.inputValue();
      await press(page, 'run-' + b + '-fix-link');
      const linked = page.locator('#run-' + b + '-feedback .adp-box');
      await linked.waitFor();
      const linkedId = await linked.locator('code').innerText();
      const seconds = await linked.locator('b').innerText();
      check('Preserve selected fix ' + mode, selected === 'r_short' && linkedId === 'r_short' && seconds === '+60 s',
        { selected, linkedId, seconds });
      await page.context().close();
    }

    for (const strong of [true, false]) {
      const n = strong ? 100 : 1;
      const history = buildHistory({ count: { high: n, xhigh: n } });
      const trial = buildTrial();
      writeState(stateHome, [...history.runs, ...trial.runs], {
        ...trial.file, evidence: { ...history.evidence, ...trial.file.evidence },
      });
      const page = await cleanPage();
      await analytics(page);
      await ready(results(page), 'Apply High');
      assert.deepEqual(await trio(results(page)), ['XHigh', 'XHigh', 'High']);
      await press(page, 'adaptive-results-stop');
      await ready(results(page), 'Adaptive Thinking is off. XHigh runs next.');
      await classes(page);
      await press(page, 'adaptive-mode-recommend', 'Space');
      await press(page, 'adaptive-recommend');
      await ready(panel(page), 'Recommend is on. XHigh still runs next.');
      await press(page, 'adaptive-results');
      await page.locator('#adaptive-results-history[aria-pressed=true]').waitFor();
      assert.equal((await trio(results(page)))[2], strong ? 'High' : 'Insufficient evidence');
      await press(page, 'adaptive-results-trial');
      await ready(results(page), 'Meets quality checks');
      const current = await view();
      assert.equal(current.result.gates.qualifies, true);
      assert.equal(current.next, 'xhigh');
      const summary = await trio(results(page));
      const actions = await page.locator('#adaptive-results-apply,#adaptive-results-dismiss,#adaptive-enable').count();
      check('Retained winner with ' + n + ' observations per level',
        summary[0] === 'XHigh' && summary[1] === 'XHigh' && summary[2] === 'High' && actions === 0,
        { summary, qualifies: current.result.gates.qualifies, actions });
      await page.context().close();
    }
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
});

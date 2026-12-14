// Run as test/browser/adaptive-link-conflicts.mjs from the built checkout with the same browser variables as adaptive-scope.mjs.
// Stale Link fix forms in a second window, fixes stored before a job could hold only one, and History at Medium. Synthetic data only.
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
const { adaptiveConfig, firstPass, makeCodexHomes, seedTrial, seededRun, writeState } =
  await import('../adaptive-fixtures.mjs');
const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');

const save = (config) => {
  saveConfig(config);
  makeCodexHomes(configHome, config);
};


test('Stale Link fix forms and direct Codex Medium history', async (t) => {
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
    page.setDefaultTimeout(30_000);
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
    async function capture(page, key, area = page.locator('.card.rt:has(#adaptive-panel)')) {
      if (!process.env.SWITCHBOARD_BROWSER_SCREENSHOTS) return;
      await area.waitFor();
      await page.getByText('Loading run history…',{exact:true}).waitFor({ state:'hidden' });
      await area.waitFor();
      const overflow = await area.evaluate(n => Math.max(n.scrollWidth - n.clientWidth, document.documentElement.scrollWidth - innerWidth));
      assert.ok(overflow <= 1, key + ' overflow ' + overflow);
      const clip = await area.evaluate(n => {
        const r = n.getBoundingClientRect();
        return { x:r.left + scrollX, y:r.top + scrollY, width:r.width, height:r.height };
      });
      await page.screenshot({ animations: 'disabled', fullPage:true, clip,
        path: join(process.env.SWITCHBOARD_BROWSER_SCREENSHOTS, key + '-' + width + '.png') });
    }
    const run = 'r_seed-99-1';
    const id = '#run-' + run + '-';
    const feedback = page => page.locator(id + 'feedback');
    const press = (page, selector, key = 'Enter') => page.locator(selector).press(key);
    const show = async page => {
      await press(page, '#tab-runs');
      await press(page, id + 'toggle');
      await ready(feedback(page), 'Your feedback · Revision 2');
      await page.waitForLoadState('networkidle');
    };
    const summary = async () => {
      const { result: { candidate } } = await view();
      return { first: candidate.firstPass, accepted: candidate.accepted, seconds: candidate.secondsPerAcceptance,
        count: candidate.linkedFixes };
    };
    const settled = async page => {
      await page.waitForLoadState('networkidle');
      await feedback(page).locator('button:enabled').first().waitFor();
    };

    for (const [scenario, secondRun] of [['Same', 'r_60s'], ['Different', 'r_600s']]) {
      save(adaptiveConfig());
      const extraRuns = ['r_60s', 'r_600s'].map((run, i) => seededRun({
        run, level: 'xhigh', started: new Date(Date.now() - (3 - i) * 1_000_000).toISOString(),
        seconds: i ? 600 : 60, attempt: { adaptive: undefined },
      }));
      seedTrial(stateHome, { extraRuns });
      const a = await cleanPage();
      if (scenario === 'Same') {
        await press(a, '#adaptive-results');
        await press(a, '#adaptive-results-apply');
        await ready(results(a), 'High runs next.');
      } else {
        await press(a, '#adaptive-auto-summary');
        await press(a, '#adaptive-enable');
        await ready(panel(a), 'Automatic is on. High runs next.');
      }
      await press(a, '#tab-runs');
      await press(a, id + 'toggle');
      await ready(feedback(a), 'Your feedback · Revision 1');
      await press(a, id + 'verdict-fixes');
      await ready(feedback(a), 'Your feedback · Revision 2');
      const b = await cleanPage();
      await show(b);
      await a.locator(id + 'fix-run').selectOption('r_60s');
      await b.locator(id + 'fix-run').selectOption(secondRun);
      await capture(b, scenario + '1', feedback(b));
      await press(a, id + 'fix-link');
      await press(a, id + 'fix-accepted', 'Space');
      await ready(feedback(a), 'After a fix');
      await settled(a);
      const before = await summary();
      assert.deepEqual(before, { first: 99, accepted: 100, seconds: 80.6, count: 1 });
      await capture(a, scenario + '2', feedback(a));
      await press(a, id + 'results');
      await ready(results(a).locator('table:visible'), '80.6 s');
      await capture(a, scenario + '3', results(a));

      // B is still looking at its pre-link form. It has never changed the acceptance checkbox.
      await press(b, id + 'fix-link');
      await settled(b);
      await capture(b, scenario + '4', feedback(b));
      const after = await summary();
      check(scenario + ' link preserves the first acceptance', after.accepted === 100 && after.first === 99, after);
      const read = await fetch(url + '/api/adaptive/evidence?run=' + run, { headers });
      assert.equal(read.status, 200);
      const { fixes } = await read.json();
      const first = fixes.find(fix => fix.run === 'r_60s');
      check(scenario + ' original fix is still accepted', first?.accepted === true, fixes);
      const visible = await feedback(b).innerText();
      check(scenario + ' saved fixes are visible in Runs', fixes.every(fix => visible.includes(fix.run)) &&
        await feedback(b).getByRole('button', { name: /Unlink/ }).count() === fixes.length, { visible, fixes });
      await press(b, id + 'results');
      await results(b).locator('.adp-trio').waitFor();
      await b.waitForLoadState('networkidle');
      await capture(b, scenario + '5', results(b));
      const trial = await results(b).innerText();
      check(scenario + ' no extra time from a stale form', after.count === 1 && after.seconds === 80.6 &&
        trial.includes('80.6 s') && trial.includes('99/100'), after);
      await press(b, '#adaptive-evidence > summary');
      await capture(b, scenario + '6', b.locator('#adaptive-evidence'));
      await b.reload();
      await show(b);
      await capture(b, scenario + '7', feedback(b));
      const reopened = await feedback(b).innerText();
      check(scenario + ' accepted fix survives reload', reopened.includes('After a fix') &&
        fixes.every(fix => reopened.includes(fix.run)), reopened);
      await a.context().close();
      await b.context().close();
    }

    {
      // Feedback saved before a job could hold one fix may link two. Both stay visible and each unlinks on its own.
      save(adaptiveConfig());
      const extraRuns = ['r_60s', 'r_600s'].map((run, i) => seededRun({
        run, level: 'xhigh', started: new Date(Date.now() - (3 - i) * 1_000_000).toISOString(),
        seconds: i ? 600 : 60, attempt: { adaptive: undefined },
      }));
      const built = seedTrial(stateHome, { extraRuns });
      const at = new Date().toISOString();
      Object.assign(built.file.evidence, {
        [run + '|user|first-pass']: firstPass(run, 'fixes', 2),
        ...Object.fromEntries(['r_60s', 'r_600s'].map(fix => [fix + '|user|fix',
          { run: fix, source: 'user', id: 'fix', revision: 1, verdict: null, rootRun: run, accepted: true, at }])),
      });
      writeState(stateHome, built.runs, built.file);
      const page = await cleanPage();
      await show(page);
      const both = await feedback(page).innerText();
      const names = await feedback(page).getByRole('button', { name: /Unlink/ }).evaluateAll(nodes =>
        nodes.map(node => node.getAttribute('aria-label') ?? node.textContent));
      check('Legacy both fixes listed and unlinkable', both.includes('r_60s') && both.includes('r_600s') &&
        names.join() === 'Unlink r_60s,Unlink r_600s', { names });
      await capture(page, 'Legacy1', feedback(page));
      await press(page, id + 'fix-2-unlink');
      await feedback(page).getByText('r_600s', { exact: true }).waitFor({ state: 'detached' });
      await settled(page);
      const left = await summary();
      check('Legacy unlink removes only that fix', left.count === 1 && left.accepted === 100 &&
        await feedback(page).locator(id + 'fix-unlink').isVisible(), left);
      await page.context().close();
    }

    save(adaptiveConfig({ effort: 'medium' }));
    writeState(stateHome, [], { version: 1, classes: {}, evidence: {} });
    const page = await cleanPage();
    const current = await view();
    assert.equal(current.provider, 'codex');
    assert.equal(current.eligibility.reason, 'level');
    await press(page, '#adaptive-mode-recommend', 'Space');
    await press(page, '#adaptive-recommend');
    await ready(panel(page), 'Recommend is on. Medium still runs next.');
    await capture(page, 'Medium1');
    await press(page, '#adaptive-results');
    await page.locator('#adaptive-results-history[aria-pressed=true]').waitFor();
    await page.waitForLoadState('networkidle');
    await capture(page, 'Medium2', results(page));
    const card = await results(page).locator('section').last().innerText();
    check('Medium is still a direct Codex route', !/primary isn.t one/i.test(card) &&
      /High/.test(card) && /XHigh/.test(card) && /saved|set to/i.test(card), card);
    await page.context().close();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
});

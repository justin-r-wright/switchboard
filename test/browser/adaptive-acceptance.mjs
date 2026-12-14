// Change the acceptance of each fix on a job stored earlier with two links. Uses the same setup as adaptive-link-conflicts.mjs.
// Uses its two-link fixture with one accepted fix. Each case starts from the same state.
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


test('Change the acceptance of a stored fix without adding or removing links', async (t) => {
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

    for (const [target, choice, expectedTotal] of [
      ['r_60s', 'fix-accepted', 99], ['r_600s', 'fix-2-accepted', 100],
    ]) {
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
          { run: fix, source: 'user', id: 'fix', revision: 1, verdict: null, rootRun: run, accepted: fix === "r_60s", at }])),
      });
      writeState(stateHome, built.runs, built.file);
      const page = await cleanPage();
      await show(page);
      const expected = target === 'r_600s';
      const before = await summary();
      assert.deepEqual(before, { first: 99, accepted: 100, seconds: 86.6, count: 2 });
      const response = page.waitForResponse(r => r.url() === url + '/api/adaptive/evidence' && r.request().method() === 'POST');
      await press(page, id + choice, 'Space');
      const status = (await response).status();
      await settled(page);
      const card = await feedback(page).innerText();
      const checked = await page.locator(id + choice).isChecked();
      await capture(page, target + '-edit', feedback(page));
      await page.reload();
      await show(page);
      const both = await feedback(page).getByRole('checkbox').evaluateAll(nodes => nodes.map(node => node.checked));
      const after = await summary();
      await press(page, id + 'results');
      await results(page).locator('.adp-trio').waitFor();
      await page.waitForLoadState('networkidle');
      await capture(page, target + '-trial', results(page));
      const accepted = await results(page).locator('table:visible').first().innerText();
      const correct = width === 375 ? accepted.includes('Accepted\t' + expectedTotal + '\t100')
        : accepted.split('\n').some(row => row.startsWith('High\t') && row.endsWith('\t' + expectedTotal));
      check(target + ' saves independently and persists in Trial', status === 200 && checked === expected &&
        both.length === 2 && both.every(value => value === expected) && after.count === 2 &&
        after.first === 99 && after.accepted === expectedTotal && correct, {
          status, message: card.split('\n')[0], both, expectedTotal, after, correct,
        });
      await page.context().close();
    }
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
});

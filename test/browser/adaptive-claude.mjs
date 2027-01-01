// Run with node test/run-adaptive-browser.mjs. No live credentials or provider discovery.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { allClassesConfig, makeCodexHomes, requestedTrial, writeState } from '../adaptive-fixtures.mjs';
import { absoluteAccount, configPath, saveConfig } from '../../dist/config.js';
import { readAdaptive } from '../../dist/adaptive-state.js';
import { runClass } from '../../dist/router.js';
import { createUiServer } from '../../dist/ui/server.js';
import { uiAccess } from '../../dist/ui/access.js';
import { uiHeaders } from '../ui-access.mjs';

const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');

test('Claude group eligibility, exact model, observed history and assigned pair at both widths', async t => {
  assert.ok(process.execArgv.some(arg => arg.endsWith('/go-usage-stub.mjs')), 'use the isolated runner');
  const root = mkdtempSync(join(tmpdir(), 'claude-browser-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = join(root, 'state');
  const config = allClassesConfig();
  for (const cls of config.classes) for (const route of cls.routes) if (route.group) route.model = 'opus';
  saveConfig(config);
  makeCodexHomes(process.env.XDG_CONFIG_HOME, config);
  const model = 'claude-opus-example';
  for (const account of config.accounts.filter(a => a.provider === 'claude')) {
    writeFileSync(join(absoluteAccount(account).home, 'adaptive.json'), JSON.stringify({ model, efforts: ['xhigh', 'high', 'medium'] }));
  }
  const before = readFileSync(configPath());
  const browser = await chromium.launch({ executablePath: process.env.SWITCHBOARD_BROWSER_EXECUTABLE || undefined });
  t.after(() => browser.close());
  for (const width of [1280, 375]) {
    writeState(process.env.XDG_STATE_HOME, [], { version: 1, classes: { 'sample-8': { mode: 'recommend', revision: 1 } }, evidence: {} });
    const secret = 'c'.repeat(64);
    const { server } = createUiServer({ secret, latest: async () => undefined });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
    const url = 'http://127.0.0.1:' + server.address().port;
    const headers = await uiHeaders(url, uiAccess(secret).connectKey);
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(10000);
    const [name, value] = headers.Cookie.split('=');
    await page.context().addCookies([{ name, value, url }]);
    await page.addInitScript(proof => localStorage.setItem('switchboard-browser-proof', proof), headers['Switchboard-Browser-Proof']);
    const job = () => runClass('sample-8', { cwd: root, platform: 'cli', prompt: 'fixture' });
    await job();
    await page.goto(url);
    await page.waitForLoadState('networkidle');
    const rows = page.locator('#class-list .cl');
    assert.equal(await rows.getByText('Off', { exact: true }).count(), 15);
    const panel = page.locator('#adaptive-panel');
    const checkDisclosureHeights = async (scope, section, minimumCount) => {
      // A refresh can replace the disclosures. Find and measure them in the same frame.
      const rendered = await page.waitForFunction(({ scope, minimumCount }) => {
        const nodes = document.querySelectorAll(scope + ' .adp-help-level > summary');
        if (nodes.length < minimumCount) return false;
        const heights = Array.from(nodes, node => node.getBoundingClientRect().height);
        return heights.every(height => height > 0) && heights;
      }, { scope, minimumCount });
      const heights = await rendered.jsonValue();
      await rendered.dispose();
      t.diagnostic(`${section} at ${width}px: ${heights.join(', ')}px`);
      assert.ok(heights.every(height => height >= (width === 375 ? 44 : 40)), `Small disclosure in ${section} at ${width}px`);
    };
    await rows.nth(8).click();
    assert.equal(await panel.locator('#adaptive-check').count(), 0);
    await panel.locator('#adaptive-mode-experiment:enabled').waitFor();
    assert.ok(await panel.locator('#adaptive-mode-recommend').isEnabled());
    const availability = await (await fetch(url + '/api/adaptive/availability', { headers })).json();
    for (const row of availability.classes.slice(8, 12)) {
      assert.equal(row.basis, 'requested');
      assert.equal(row.modes.experiment, true);
    }
    assert.match(await panel.innerText(), /Each account’s jobs are paired only with its own/);
    await checkDisclosureHeights('#adaptive-panel', 'Setup', 1);
    await panel.locator('.adp-help-level summary').press('Space');
    assert.match(await panel.innerText(), /Claude Code doesn’t report the level it ran/);
    await panel.locator('#adaptive-mode-experiment').press('Space');
    await panel.locator('#adaptive-choice-xhigh').press('Space');
    await panel.locator('#adaptive-start').click();
    await panel.getByText(/2 trials started/).first().waitFor();
    const logs = [(await job()).log, (await job()).log];
    const requests = readFileSync(join(root, 'claude-requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).slice(-3);
    assert.equal(requests[0].effort, 'high');
    assert.ok(requests.every(r => r.model === model && r.mode === 'usage-soon'));
    assert.deepEqual(requests.slice(1).map(r => r.effort).sort(), ['high', 'xhigh']);
    const view = await (await fetch(url + '/api/adaptive?class=sample-8', { headers })).json();
    assert.equal(view.trial.basis, 'requested');
    assert.equal(view.result.separation.complete, 1);
    assert.deepEqual([view.saved, view.next, view.suggested, view.trial.pairs.complete], ['high', 'random', null, 1]);
    await panel.locator('#adaptive-history').click();
    const results = page.locator('#adaptive-results');
    await results.locator('th:visible').filter({ hasText: 'Account 2 · High' }).waitFor();
    assert.match(await results.locator('.adp-filter').textContent(), /Claude Code · Group · claude-opus-example/);
    if (process.env.SWITCHBOARD_BROWSER_SCREENSHOTS) {
      // Usage refreshes can replace the results node while Playwright is waiting for fonts.
      await page.screenshot({ fullPage: true, path: join(process.env.SWITCHBOARD_BROWSER_SCREENSHOTS, 'claude-history-' + width + '.png') });
    }
    await results.locator('#adaptive-results-trial').click();
    assert.match(await results.locator('.adp-filter').textContent(), /Claude Code · claude-opus-example/);
    assert.match(await results.innerText(), /Checked from 10 pairs/);
    const log = logs.find(item => item.attempts[0].effortRequested === 'xhigh');
    await page.locator('#analytics-run-' + log.run).click();
    await page.locator('.insight-timeline .adp-requested').waitFor();
    assert.match(await page.locator('.insight-timeline').innerText(), /Switchboard requested XHigh/);
    await page.locator('#tab-runs').click();
    const toggle = page.locator('#run-' + log.run + '-toggle');
    const row = page.locator('article.rr').filter({ has: toggle });
    assert.match(await row.innerText(), /XHigh\s*Unconfirmed/);
    await toggle.press('Enter');
    await row.locator('.adp-run .adp-requested').waitFor();
    await row.getByRole('heading', { name: /Attempt 1: .*XHigh, Unconfirmed/ }).waitFor({ state: 'attached' });
    assert.match(await row.innerText(), /Switchboard requested XHigh/);
    assert.doesNotMatch(await row.innerText(), /Not confirmed/);
    if (process.env.SWITCHBOARD_BROWSER_SCREENSHOTS) await row.screenshot({
      path: join(process.env.SWITCHBOARD_BROWSER_SCREENSHOTS, 'requested-run-' + width + '.png') });
    if (width === 375) await page.emulateMedia({ colorScheme: 'dark' });
    const original = readAdaptive().classes['sample-8'];
    const show = async (pairs, wins, { automatic, pause, lower = 100, higher = 120 } = {}) => {
      const { runs, trial, file } = requestedTrial({ saved: 'high', candidate: 'medium', pairs,
        closed: pairs === 100, seconds: { high: 100, medium: 80 }, groupOf: () => 'multica|agent-1|small|1' });
      Object.assign(trial, { model, higher: 'high', versions: original.trial.versions, catalogRevision: original.trial.catalogRevision });
      for (const run of runs) {
        run.class = 'sample-8';
        const a = run.attempts[0];
        a.adaptive.member = 1;
        Object.assign(a, { account: 'one', model, modelRan: model, cliVersion: trial.versions[0],
          signal: { kind: 'output', tokens: wins === 0 || a.effortRequested === 'medium' ? lower : a.adaptive.pair < wins ? higher : 80 } });
      }
      const seeded = { ...original, trial };
      if (pause) seeded.paused = { member: 2, code: 'signal', at: new Date().toISOString() };
      file.classes = { 'sample-8': seeded };
      if (automatic) {
        file.mode = 'automatic';
        seeded.source = { kind: 'follows' };
      }
      writeState(process.env.XDG_STATE_HOME, runs, file);
      if (automatic) await job();
      await page.goto(url);
      await rows.nth(8).click();
      await panel.locator('#adaptive-results').click();
      await results.locator('.adp-levels').waitFor();
      assert.ok(await results.evaluate(node => node.scrollWidth <= node.clientWidth));
      assert.ok(await results.locator('.adp-requested').count());
      if (process.env.SWITCHBOARD_BROWSER_SCREENSHOTS) await page.screenshot({
        path: join(process.env.SWITCHBOARD_BROWSER_SCREENSHOTS, 'levels-' + pairs + '-' + wins + '-' + width + '.png') });
      return results.innerText();
    };
    const paused = await show(9, 9, { pause: true });
    assert.match(paused, /Claude Code on two didn’t report output tokens for a job. That job doesn’t count. High runs next/);
    assert.doesNotMatch(paused, /No winner until/);
    assert.match(await show(10, 8), /Not yet[\s\S]*p 0.055/);
    assert.match(await show(10, 10, { lower: 10000, higher: 10996 }), /Not yet[\s\S]*Median \+9%/);
    const open = await show(10, 9);
    assert.match(open, /Yes[\s\S]*9 of 10 pairs[\s\S]*p 0.011/);
    assert.match(open, /quality and time checks decide/);
    const proxy = results.getByText('Output tokens as a proxy');
    await checkDisclosureHeights('#adaptive-results', 'Trial results', 2);
    // History replaces the results panel when it arrives. Space activates on keyup,
    // so let that redraw finish before exercising the same disclosure twice.
    await page.getByText('Loading run history…', { exact: true }).waitFor({ state: 'hidden' });
    await proxy.press('Enter');
    await results.locator('#adaptive-proxy[open] p').waitFor();
    assert.match(await results.innerText(), /Longer answers raise them too/);
    await proxy.press('Space');
    await results.locator('#adaptive-proxy:not([open])').waitFor();
    assert.doesNotMatch(await results.innerText(), /Longer answers raise them too/);
    assert.match(await show(20, 0), /No clear difference[\s\S]*20 tied[\s\S]*No clear difference\. High runs next/);
    assert.equal(await results.locator('#adaptive-results-apply,#adaptive-results-resume').count(), 0);
    assert.ok(await results.getByText(/too small and too inconsistent/).count());
    const decided = await show(100, 100, { automatic: true });
    assert.match(decided, /Median \+20% · p < 0.001/);
    assert.match(decided, /High → Medium · Trial winner/);
    await checkDisclosureHeights('#adaptive-results .events', 'Automatic changes', 1);
    assert.doesNotMatch(decided, /quality and time checks decide/);
    // Lost separation must also withdraw the previously live Undo.
    const applied = readAdaptive();
    const runs = readFileSync(join(process.env.XDG_STATE_HOME, 'switchboard', 'runs.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    for (const run of runs) run.attempts[0].signal.tokens = 100;
    writeState(process.env.XDG_STATE_HOME, runs, applied);
    await page.goto(url);
    await rows.nth(8).click();
    await panel.locator('#adaptive-results').click();
    await results.getByText(/Levels stopped differing/).waitFor();
    assert.match(await results.innerText(), /Medium is no longer applied. High runs next/);
    assert.equal(await results.getByRole('button', { name: /Undo/ }).count(), 0);
    await show(100, 100, { automatic: true });
    const checkEventName = async (text, live) => {
      if (width !== 375) return;
      const event = results.locator('.events .event').filter({ hasText: text });
      const summary = event.locator('.adp-help-level > summary');
      await summary.press('Enter');
      await event.locator('.adp-help-level[open] p').waitFor();
      const layout = await event.locator('.row > b').evaluate(label => {
        const range = document.createRange();
        range.selectNodeContents(label);
        const undo = label.parentElement.querySelector('button')?.getBoundingClientRect();
        return { name: label.textContent, lines: range.getClientRects().length,
          right: range.getBoundingClientRect().right, undoLeft: undo?.left };
      });
      assert.equal(layout.name, 'sample-8');
      assert.equal(layout.lines, 1, text + ' class name should fit on one line');
      if (live) assert.ok(layout.right < layout.undoLeft, 'class name should clear Undo');
      else assert.equal(layout.undoLeft, undefined);
      if (process.env.SWITCHBOARD_BROWSER_SCREENSHOTS) await event.screenshot({
        path: join(process.env.SWITCHBOARD_BROWSER_SCREENSHOTS, live ? 'winner-375.png' : 'undo-375.png') });
      await summary.press('Space');
    };
    await checkEventName('Trial winner', true);
    await results.locator('#adaptive-results-undo').click();
    await results.getByText(/You chose Undo/).first().waitFor();
    await checkEventName('You chose Undo', false);
    await results.locator('#adaptive-results-stop').click();
    await results.getByText(/Earlier trial/).first().waitFor();
    assert.doesNotMatch(await results.innerText(), /quality and time checks decide/);
    assert.ok(await results.locator('.events .adp-requested').count() >= 2);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
    assert.equal(readAdaptive().classes['sample-8'].mode, 'off');
    await page.context().close();
  }
  assert.deepEqual(readFileSync(configPath()), before);
});

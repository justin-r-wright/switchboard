// Run with node test/run-adaptive-browser.mjs. No live credentials or provider discovery.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { allClassesConfig, confirmingClaude, makeCodexHomes, writeState } from '../adaptive-fixtures.mjs';
import { adapters } from '../../dist/adapters/index.js';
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
  const browser = await chromium.launch();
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
    await rows.nth(8).click();
    await panel.locator('#adaptive-check').click();
    await panel.getByText(/can’t yet confirm which level Claude Code ran/).first().waitFor();
    assert.equal(await panel.locator('#adaptive-mode-experiment').count(), 0);
    assert.equal(await rows.getByText('No experiments on Claude Code yet').count(), 4);
    assert.ok(await panel.locator('#adaptive-mode-recommend').isEnabled());
    const restore = confirmingClaude(adapters);
    t.after(restore);
    for (const id of ['one', 'two']) assert.ok((await fetch(url + '/api/models?account=' + id, { headers })).ok);
    await page.reload();
    await page.waitForLoadState('networkidle');
    await rows.nth(8).click();
    await panel.locator('#adaptive-mode-experiment').press('Space');
    await panel.locator('#adaptive-choice-xhigh').press('Space');
    await panel.locator('#adaptive-start').click();
    await panel.getByText(/Experiment started/).first().waitFor();
    await job();
    await job();
    const requests = readFileSync(join(root, 'claude-requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).slice(-3);
    assert.equal(requests[0].effort, 'high');
    assert.ok(requests.every(r => r.model === model && r.mode === 'usage-soon'));
    assert.deepEqual(requests.slice(1).map(r => r.effort).sort(), ['high', 'xhigh']);
    const view = await (await fetch(url + '/api/adaptive?class=sample-8', { headers })).json();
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
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
    assert.equal(readAdaptive().classes['sample-8'].mode, 'experiment');
    await page.context().close();
    restore();
  }
  assert.deepEqual(readFileSync(configPath()), before);
});

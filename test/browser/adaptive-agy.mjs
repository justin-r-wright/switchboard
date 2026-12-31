// Run with node test/run-adaptive-browser.mjs. No live credentials or provider discovery.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { allClassesConfig, makeCodexHomes, writeState } from '../adaptive-fixtures.mjs';
import { fakeAgySignIn } from '../fixtures/agy.mjs';
import { absoluteAccount, configPath, saveConfig } from '../../dist/config.js';
import { readAdaptive } from '../../dist/adaptive-state.js';
import { runClass } from '../../dist/router.js';
import { createUiServer } from '../../dist/ui/server.js';
import { uiAccess } from '../../dist/ui/access.js';
import { uiHeaders } from '../ui-access.mjs';

const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');

test('Gemini requested trial, unconfirmed history and synthetic pair at both widths', async t => {
  assert.ok(process.execArgv.some(arg => arg.endsWith('/go-usage-stub.mjs')), 'use the isolated runner');
  const root = mkdtempSync(join(tmpdir(), 'agy-browser-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = join(root, 'state');
  const config = allClassesConfig();
  const google = config.accounts.find(a => a.provider === 'agy');
  google.riskAccepted = true;
  const model = 'gemini-test';
  config.classes[14].routes[0].model = model;
  saveConfig(config);
  makeCodexHomes(process.env.XDG_CONFIG_HOME, config);
  const { home } = absoluteAccount(google);
  fakeAgySignIn(home);
  writeFileSync(join(home, 'adaptive.json'), JSON.stringify({
    turnUsage: { thinking_tokens: 7 }, reports: [{ model }],
    model: { id: model, effort: 'xhigh' }, effort: { adjustable: true, available: ['xhigh', 'high'] },
    usage: { groups: [
      { name: 'Gemini Models', buckets: [{ remaining_fraction: 0.21 }] },
      { name: 'Claude and GPT models', buckets: [{ remaining_fraction: 0 }] },
    ] },
  }));
  const calls = () => readFileSync(join(home, 'agy-calls'), 'utf8').trim().split('\n');
  const before = readFileSync(configPath());
  const browser = await chromium.launch({ executablePath: process.env.SWITCHBOARD_BROWSER_EXECUTABLE || undefined });
  t.after(() => browser.close());
  for (const width of [1280, 375]) {
    writeState(process.env.XDG_STATE_HOME, [], { version: 1, classes: { 'sample-14': { mode: 'recommend', revision: 1 } }, evidence: {} });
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
    const job = () => runClass('sample-14', { cwd: root, platform: 'cli', prompt: 'fixture' });
    await job();
    await page.goto(url);
    await page.waitForLoadState('networkidle');
    const rows = page.locator('#class-list .cl');
    assert.equal(await rows.getByText('Off', { exact: true }).count(), 15);
    const panel = page.locator('#adaptive-panel');
    await rows.nth(14).click();
    assert.equal(await panel.locator('#adaptive-check').count(), 0);
    await panel.locator('#adaptive-mode-experiment:enabled').waitFor();
    assert.ok(await panel.locator('#adaptive-mode-recommend').isEnabled());
    const endpoint = url + '/api/adaptive';
    const read = async () => (await fetch(endpoint + '?class=sample-14', { headers })).json();
    const previous = calls();
    const current = await read();
    assert.deepEqual([current.saved, current.next, current.suggested], ['xhigh', 'xhigh', null]);
    for (const action of [
      { action: 'mode', mode: 'experiment', levels: ['high', 'xhigh'], confirm: true, catalogRevision: '0'.repeat(64) },
      { action: 'mode', mode: 'automatic', evidence: '0'.repeat(16), confirm: true },
      { action: 'apply', evidence: '0'.repeat(16) },
    ]) {
      const response = await fetch(endpoint, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ class: 'sample-14', revision: current.revision, configRevision: current.configRevision, ...action }) });
      assert.equal(response.status, 409);
    }
    for (let i = 0; i < 2; i++) assert.ok((await fetch(endpoint + '/availability', { headers })).ok);
    assert.deepEqual(calls(), previous, 'availability and rejected actions never probe the CLI');
    await panel.locator('#adaptive-mode-experiment').press('Space');
    await panel.locator('#adaptive-choice-high').press('Space');
    await panel.locator('#adaptive-start').click();
    await panel.getByText(/2 trials started/).first().waitFor();
    await job();
    await job();
    const requests = readFileSync(join(home, 'agy-requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).slice(-3);
    assert.equal(requests[0].effort, 'xhigh');
    assert.ok(requests.every(r => r.model === model));
    assert.deepEqual(requests.slice(1).map(r => r.effort).sort(), ['high', 'xhigh']);
    const view = await read();
    assert.equal(view.trial.basis, 'requested');
    assert.equal(view.result.separation.complete, 1);
    assert.deepEqual([view.saved, view.next, view.suggested, view.trial.pairs.complete], ['xhigh', 'random', null, 1]);
    await panel.locator('#adaptive-history').click();
    const results = page.locator('#adaptive-results');
    await results.getByText('Unconfirmed · 1 run').waitFor();
    assert.match(await results.locator('.adp-filter').textContent(), /Antigravity · gemini-test/);
    assert.match(await results.innerText(), /History doesn’t count them. Trials go by the level Switchboard requested/);
    await results.locator('#adaptive-results-trial').click();
    await results.locator('.adp-help-level summary').press('Enter');
    assert.match(await results.innerText(), /Antigravity doesn’t report[\s\S]*10% more thinking tokens/);
    assert.doesNotMatch(await results.innerText(), /Output tokens as a proxy/);
    assert.match(await results.locator('.adp-filter').textContent(), /Antigravity · gemini-test/);
    assert.ok(calls().every(call => ['models', '/usage', '/credits', '/config', '/model', '/effort', 'turn', '--version'].includes(call)));
    assert.equal(calls().filter(call => call === 'turn').length, width === 1280 ? 3 : 6);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
    assert.equal(readAdaptive().classes['sample-14'].mode, 'experiment');
    await page.context().close();
  }
  assert.deepEqual(readFileSync(configPath()), before);
});

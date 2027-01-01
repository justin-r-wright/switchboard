// Run with node test/run-adaptive-browser.mjs. No live credentials or provider discovery.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { allClassesConfig, makeCodexHomes, writeState } from '../adaptive-fixtures.mjs';
import { absoluteAccount, configPath, saveConfig } from '../../dist/config.js';
import { readAdaptive } from '../../dist/adaptive-state.js';
import { runClass } from '../../dist/router.js';
import { createUiServer } from '../../dist/ui/server.js';
import { uiAccess } from '../../dist/ui/access.js';
import { uiHeaders } from '../ui-access.mjs';

const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');

for (const major of [1, 2]) {
  test('OpenCode Go v' + major + ' trial and older v2 advisory controls at both widths', t => checkGo(t, major));
}

async function checkGo(t, major) {
  assert.ok(process.execArgv.some(arg => arg.endsWith('/go-usage-stub.mjs')), 'use the isolated runner');
  const root = mkdtempSync(join(tmpdir(), 'go-browser-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = join(root, 'state');
  const config = allClassesConfig();
  const go = config.accounts.find(a => a.provider === 'opencode-go');
  Object.assign(go, { home: major === 1 ? 'go-adaptive' : 'verified/go-v2-adaptive', overageOffConfirmed: true });
  const v2 = { ...go, id: 'second', home: 'go-v2-adaptive' };
  config.accounts.push(v2);
  const model = 'opencode-go/deepseek-v4.1-flash';
  config.classes[12].routes[0] = { account: go.id, model, effort: 'max' };
  config.classes[13].routes[0] = { account: v2.id, model, effort: 'max' };
  saveConfig(config);
  makeCodexHomes(process.env.XDG_CONFIG_HOME, config);
  for (const account of [go, v2]) {
    const { home } = absoluteAccount(account);
    const dir = join(home, 'data/opencode');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: 'fixture-go' } }), { mode: 0o600 });
    writeFileSync(join(home, 'go.json'), JSON.stringify({ levels: ['max', 'low', 'high'] }));
  }
  if (major === 2) writeFileSync(join(absoluteAccount(go).home, 'cli-version'), 'opencode v2.5.1');
  const before = readFileSync(configPath());
  const browser = await chromium.launch({ executablePath: process.env.SWITCHBOARD_BROWSER_EXECUTABLE || undefined });
  t.after(() => browser.close());
  for (const width of [1280, 375]) {
    writeState(process.env.XDG_STATE_HOME, [], { version: 1, classes: { 'sample-12': { mode: 'recommend', revision: 1 } }, evidence: {} });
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
    const job = async cls => (await runClass(cls, { cwd: root, platform: 'cli', prompt: 'fixture' })).log;
    await job('sample-12');
    await job('sample-13');
    for (const id of [go.id, v2.id]) assert.ok((await fetch(url + '/api/models?account=' + id, { headers })).ok);
    assert.ok((await fetch(url + '/api/doctor', { headers })).ok);
    await page.goto(url);
    await page.waitForLoadState('networkidle');
    const rows = page.locator('#class-list .cl');
    assert.equal(await rows.getByText('Off', { exact: true }).count(), 15);
    const panel = page.locator('#adaptive-panel');
    await rows.nth(13).click();
    await panel.getByText(/can’t yet confirm which level OpenCode Go ran/).first().waitFor();
    assert.ok(await panel.locator('#adaptive-mode-experiment').isEnabled(), 'Codex fallback can experiment');
    await panel.locator('#adaptive-mode-experiment').press('Space');
    assert.equal(await panel.locator('#adaptive-choice-high').count(), 0);
    await panel.locator('#adaptive-route-1-choice-medium').waitFor();
    await panel.locator('#adaptive-cancel').click();
    assert.ok(await panel.locator('#adaptive-mode-recommend').isEnabled());
    const endpoint = url + '/api/adaptive';
    const read = async cls => (await fetch(endpoint + '?class=' + cls, { headers })).json();
    const current = await read('sample-13');
    assert.deepEqual([current.saved, current.next, current.suggested], ['max', 'max', null]);
    for (const action of [
      { action: 'mode', mode: 'experiment', levels: ['high', 'max'], confirm: true, catalogRevision: current.eligibility.catalogRevision },
      { action: 'mode', mode: 'automatic', evidence: '0'.repeat(16), confirm: true },
      { action: 'apply', evidence: '0'.repeat(16) },
    ]) {
      const response = await fetch(endpoint, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ class: 'sample-13', revision: current.revision, configRevision: current.configRevision, ...action }) });
      assert.equal(response.status, 409);
    }
    assert.deepEqual(current.history.unconfirmed, [{ provider: 'opencode-go', level: 1, model: 0, both: 0 }]);
    await page.keyboard.press('Escape');
    await rows.nth(12).click();
    await panel.locator('#adaptive-mode-experiment').press('Space');
    assert.deepEqual(await panel.locator('input[name=adaptive-levels]').evaluateAll(nodes => nodes.map(n => n.value)), ['high']);
    await panel.locator('#adaptive-choice-high').press('Space');
    await panel.locator('#adaptive-start').click();
    await panel.getByText(/Experiment started/).first().waitFor();
    const logs = [await job('sample-12'), await job('sample-12')];
    const requests = readFileSync(join(absoluteAccount(go).home, 'requests'), 'utf8').trim().split('\n').map(JSON.parse).slice(-3);
    assert.equal(requests[0].variant, 'max');
    assert.ok(requests.every(r => r.providerID + '/' + (major === 1 ? r.modelID : r.id) === model));
    assert.deepEqual(requests.slice(1).map(r => r.variant).sort(), ['high', 'max']);
    const view = await read('sample-12');
    assert.deepEqual([view.saved, view.next, view.suggested, view.trial.pairs.complete], ['max', 'random', null, 1]);
    await panel.locator('#adaptive-history').click();
    const results = page.locator('#adaptive-results');
    await results.locator('th:visible').filter({ hasText: 'Max' }).first().waitFor();
    assert.ok((await results.locator('.adp-filter').textContent()).includes('OpenCode Go · ' + model));
    await results.locator('#adaptive-results-trial').click();
    assert.ok((await results.locator('.adp-filter').textContent()).includes('OpenCode Go · ' + model));
    await page.locator('#tab-runs').click();
    for (const [index, log] of logs.entries()) {
      const row = page.locator('article.rr').filter({ has: page.locator('#run-' + log.run + '-toggle') });
      await row.getByText('go · ' + model + ' · ' + requests[index + 1].variant, { exact: true }).waitFor();
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
    assert.equal(readAdaptive().classes['sample-12'].mode, 'experiment');
    await page.context().close();
  }
  assert.deepEqual(readFileSync(configPath()), before);
}

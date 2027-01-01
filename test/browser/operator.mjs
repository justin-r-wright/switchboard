// Run with the isolated browser harness. No installed providers or user state.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeCodexHomes, operatorConfig, setupOpus } from '../adaptive-fixtures.mjs';
import { configPath, saveConfig } from '../../dist/config.js';
import { createUiServer } from '../../dist/ui/server.js';
import { uiAccess } from '../../dist/ui/access.js';
import { uiHeaders } from '../ui-access.mjs';

const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');

export async function withOperator(t, check) {
  assert.ok(process.execArgv.some(arg => arg.endsWith('/go-usage-stub.mjs')));
  const root = mkdtempSync(join(tmpdir(), 'route-browser-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const browser = await chromium.launch({ executablePath: process.env.SWITCHBOARD_BROWSER_EXECUTABLE || undefined });
  t.after(() => browser.close());
  for (const width of [1280, 375]) {
    const home = process.env.XDG_CONFIG_HOME = join(root, 'config-' + width);
    const state = process.env.XDG_STATE_HOME = join(root, 'state-' + width);
    const config = operatorConfig();
    config.classes[0].name = 'operator';
    saveConfig(config);
    const before = readFileSync(configPath());
    makeCodexHomes(home, config);
    setupOpus(home);
    const secret = 'e'.repeat(64);
    const { server } = createUiServer({ secret, latest: async () => ({ method: 'unknown' }) });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
    const url = 'http://127.0.0.1:' + server.address().port;
    const headers = await uiHeaders(url, uiAccess(secret).connectKey);
    const context = await browser.newContext({ viewport: { width, height: width === 375 ? 812 : 900 } });
    const errors = [];
    context.on('page', tab => tab.on('pageerror', e => errors.push(e.message)));
    context.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    context.setDefaultTimeout(6000);
    const page = await context.newPage();
    const [name, value] = headers.Cookie.split('=');
    await context.addCookies([{ name, value, url }]);
    await page.addInitScript(proof => localStorage.setItem('switchboard-browser-proof', proof), headers['Switchboard-Browser-Proof']);
    const get = async path => (await fetch(url + '/api/' + path, { headers })).json();
    const view = () => get('adaptive?class=operator');
    for (const id of ['first', 'second', 'codex']) await get('models?account=' + id);
    await get('doctor');
    const open = async () => {
      await page.goto(url);
      await page.locator('#class-select-0').click();
      await page.waitForLoadState('networkidle');
    };
    const press = (id, key = 'Enter') => page.locator('#' + id).press(key);
    const capture = async (kind, fullPage = true) => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const dir = process.env.SWITCHBOARD_BROWSER_SCREENSHOTS;
      if (dir) await page.screenshot({ animations: 'disabled', fullPage, path: join(dir, 'operator-' + kind + '-' + width + '.png') });
    };
    await check({ page, url, root, home, state, config, before, width, get, view, open, press, capture, errors });
    await context.close();
  }
}

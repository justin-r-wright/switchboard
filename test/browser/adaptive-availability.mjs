// Run with node test/run-adaptive-browser.mjs. The parent supplies a disposable home and PATH before imports.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { adaptiveConfig, makeCodexHomes, model } from '../adaptive-fixtures.mjs';
import { configPath, saveConfig } from '../../dist/config.js';
import { adaptivePath } from '../../dist/adaptive-state.js';
import { createUiServer } from '../../dist/ui/server.js';
import { uiAccess } from '../../dist/ui/access.js';
import { uiHeaders } from '../ui-access.mjs';

const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');

test('Classes availability, keyboard navigation and neighbour selection', async t => {
  assert.ok(process.execArgv.some(arg => arg.endsWith('/go-usage-stub.mjs')), 'use the isolated runner');
  const root = mkdtempSync(join(tmpdir(), 'availability-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = join(root, 'state');
  const config = adaptiveConfig({ home: 'adaptive-full' });
  const fake = (id, provider, home) => ({ id, provider, home, bin: fileURLToPath(
    new URL('../fake-cli/' + (provider === 'opencode-go' ? 'opencode' : provider), import.meta.url)) });
  config.accounts.push(fake('one', 'claude', 'usage-demo'), fake('two', 'claude', 'usage-soon'),
    fake('go', 'opencode-go', 'go'), fake('google', 'agy', 'google'));
  config.groups = [{ name: 'pair', accounts: ['one', 'two'], mode: 'auto' }];
  const codex = effort => ({ account: 'codex', model, effort });
  const claude = effort => ({ group: 'pair', model: 'haiku', effort });
  const go = { account: 'go', model: 'opencode-go/example', effort: 'max' };
  const primaries = [
    ...['medium', 'max', 'high', 'high', 'high', 'xhigh', 'xhigh', 'persistent'].map(codex),
    ...['high', 'high', 'high', 'xhigh'].map(claude), go, go,
    { account: 'google', model: 'gemini', effort: 'xhigh' },
  ];
  config.classes = primaries.map((primary, index) => ({ name: 'sample-' + index,
    routes: index === 12 ? [primary] : [primary, index < 8 ? claude('high') : codex('high')] }));
  saveConfig(config);
  makeCodexHomes(process.env.XDG_CONFIG_HOME, config);
  const before = readFileSync(configPath());
  const secret = 'a'.repeat(64);
  const { server } = createUiServer({ secret, latest: async () => undefined });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(url, uiAccess(secret).connectKey);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const width of [1280, 375]) {
    const page = await browser.newPage({ viewport: { width, height: width === 375 ? 812 : 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(8000);
    const [name, value] = headers.Cookie.split('=');
    await page.context().addCookies([{ name, value, url }]);
    await page.addInitScript(proof => localStorage.setItem('switchboard-browser-proof', proof), headers['Switchboard-Browser-Proof']);
    if (width === 1280) {
      await page.route('**/api/models?account=codex', request => request.abort(), { times: 1 });
    }
    await page.goto(url);
    await page.waitForLoadState('networkidle');
    if (width === 1280) {
      await page.getByText('Levels not checked', { exact: true }).first().waitFor();
      await page.locator('#adaptive-check').press('Enter');
      await page.waitForFunction(() => document.activeElement.id === 'adaptive-mode-off');
    }
    await page.waitForFunction(() => document.querySelector('#availability')?.textContent.includes('7 of 15'));
    const rows = page.locator('#class-list .cl');
    assert.equal(await rows.count(), 15);
    assert.equal(await rows.getByText('Off', { exact: true }).count(), 15);
    assert.equal(await rows.getByText('Experiment available').count(), 7);
    assert.equal(await rows.getByText('No experiments on groups yet').count(), 4);
    assert.equal(await rows.getByText('No experiments on OpenCode Go yet').count(), 2);
    assert.equal(await rows.getByText('No experiments on Antigravity yet').count(), 1);
    assert.equal(await rows.getByText('Persistent can’t be compared').count(), 1);
    const shot = async key => {
      const dir = process.env.SWITCHBOARD_BROWSER_SCREENSHOTS;
      if (dir) await page.screenshot({ path: join(dir, key + '-' + width + '.png') });
    };
    await shot('classes');
    await rows.first().focus();
    for (let i = 0; i < 15; i++) {
      assert.equal(await page.evaluate(() => document.activeElement.id), 'class-select-' + i);
      await page.keyboard.press(i % 2 ? 'Space' : 'Enter');
      const panel = page.locator('#adaptive-panel');
      await panel.locator('.adp-trio').waitFor();
      assert.equal(await page.evaluate(() => document.activeElement.id), width === 375 ? 'back-classes' : 'adaptive-heading');
      assert.equal(await panel.locator('#adaptive-mode-recommend').isEnabled(), true);
      assert.equal(await panel.locator('#adaptive-history').isVisible(), true);
      assert.equal(await panel.locator('#adaptive-mode-experiment').isEnabled(), i < 7, width + ' row ' + i + ': ' + await panel.innerText());
      assert.equal(await panel.getByText('Automatic needs a finished trial with a winner.').count(), 1);
      if (i < 2) {
        await page.locator('#adaptive-mode-experiment').press('Space');
        const choices = panel.locator('input[name=adaptive-levels]');
        assert.deepEqual(await choices.evaluateAll(nodes => nodes.map(node => node.value)), i ? ['xhigh'] : ['low', 'high']);
        assert.ok(await page.locator('#adaptive-start').isDisabled());
        await choices.first().press('Space');
        assert.ok(await page.locator('#adaptive-start').isEnabled());
        await shot(i ? 'edge' : 'compare');
        await page.keyboard.press('Escape');
        assert.equal(await panel.locator('#adaptive-start').count(), 0);
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (width === 375) await page.locator('#back-classes').press('Enter');
      else await page.keyboard.press('Escape');
      await page.keyboard.press('Tab');
    }
    assert.deepEqual(errors, []);
    await page.context().close();
  }
  assert.deepEqual(readFileSync(configPath()), before);
  assert.ok(!existsSync(adaptivePath()));
});

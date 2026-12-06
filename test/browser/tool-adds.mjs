// Run against the built settings server with a disposable browser and state.
// Install Playwright separately, then run: node test/browser/tool-adds.mjs
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { saveConfig, settingsSnapshot } from '../../dist/config.js';
import { statePath } from '../../dist/state.js';
import { atomicJson } from '../../dist/storage.js';
import { prepareToolAdd } from '../../dist/tool-adds.js';
import { uiAccess } from '../../dist/ui/access.js';
import { createUiServer } from '../../dist/ui/server.js';
import { startOAuthMcpFixture } from '../fixtures/oauth-mcp-server.mjs';
import { uiHeaders } from '../ui-access.mjs';

const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');
const role = (where, name) => where.getByRole('button', { name, exact: true });
const displayed = (where, text) => where.getByText(text, { exact: true }).waitFor();
const heading = (where, name) => where.getByRole('heading', { name, exact: true });
const focused = control => control.evaluate(node => node === document.activeElement);
const markup = '<img src=x onerror=alert(1)>';
const key = 'fixture-key-value-01';

test('Add a tool in the settings browser', async t => {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-browser-tools-'));
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = join(root, 'state');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const memoryStore = () => {
    const entries = new Map();
    return { getKey: async id => entries.get(id), setKey: async (id, value) => entries.set(id, value),
      deleteKey: async id => entries.delete(id) };
  };
  const deps = { store: memoryStore(), keys: memoryStore(), lookup: async hostname => {
    assert.equal(hostname, 'private.test');
    return [{ address: '127.0.0.1' }];
  } };
  const fixture = async options => {
    const server = await startOAuthMcpFixture(options);
    t.after(server.close);
    return server;
  };
  const oauth = await fixture();
  const open = await fixture({ open: true, toolDescription: markup });
  const requireKey = await fixture({ keyHeader: 'X-Api-Key', keyValue: key, echoKey: true });
  const invalid = await fixture({ jsonNotMcp: true });
  const program = '/usr/bin/true';
  saveConfig({ version: 1, accounts: [{ id: 'fixture', provider: 'claude', home: 'fixture', bin: resolve('test/fake-cli/claude') }],
    classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: 'low' }] }] });

  const secret = 'f'.repeat(64);
  const { server } = createUiServer({ secret, latest: async () => undefined, mcpAuth: deps });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(url, uiAccess(secret).connectKey);
  const call = (path, data) => fetch(url + '/api/' + path, {
    method: data ? 'POST' : 'GET', headers: { ...headers, 'Content-Type': 'application/json' },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  const browser = await chromium.launch({ executablePath: process.env.SWITCHBOARD_BROWSER_EXECUTABLE || undefined });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
    const [cookieName, cookieValue] = headers.Cookie.split('=');
    await context.addCookies([{ name: cookieName, value: cookieValue, url }]);
    await context.addInitScript(proof => {
      if (location.hostname === '127.0.0.1') localStorage.setItem('switchboard-browser-proof', proof);
    }, headers['Switchboard-Browser-Proof']);
    const page = await context.newPage();
    page.setDefaultTimeout(7_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const paste = async (input, { picker = false } = {}) => {
      const scope = picker ? page.locator('.picker') : page.locator('.atv');
      const field = scope.getByLabel('Server URL or command');
      await field.fill(input);
      const [response] = await Promise.all([
        page.waitForResponse(response => response.url() === url + '/api/tool-adds' && response.request().method() === 'POST'),
        field.press('Enter'),
      ]);
      assert.equal(response.status(), 200, await response.text());
      const { id } = await response.json();
      const card = scope.locator('#tool-add-' + id);
      await card.locator('h3').waitFor();
      assert.equal(await field.inputValue(), '');
      assert.equal(await role(scope, 'Continue').isDisabled(), true);
      return card;
    };
    const checkPrivate = async (card, fixture) => {
      const before = fixture.requests.length;
      await card.getByText('On your private network', { exact: true }).waitFor();
      assert.equal(await role(card, 'Check').count(), 0);
      const button = role(card, 'Check anyway');
      assert.equal(await button.evaluate(node => node.classList.contains('pri')), false);
      assert.equal(fixture.requests.length, before);
      await button.click();
    };
    const assessWidth = async card => {
      assert.deepEqual(await card.evaluate(node => ({
        overflow: document.documentElement.scrollWidth > innerWidth || node.scrollWidth > node.clientWidth,
        primary: node.querySelectorAll('.btn.pri:enabled:not([aria-disabled=true])').length,
      })), { overflow: false, primary: 1 });
    };
    const maybeScreenshot = async name => {
      if (process.env.SWITCHBOARD_BROWSER_SCREENSHOTS) {
        await page.locator('#toast').waitFor({ state: 'hidden' });
        await page.screenshot({ path: join(process.env.SWITCHBOARD_BROWSER_SCREENSHOTS, name + '.png'),
          fullPage: true, animations: 'disabled' });
      }
    };

    let releaseLoading;
    const loading = new Promise(resolve => { releaseLoading = resolve; });
    await page.route('**/api/tool-adds', async route => {
      if (route.request().method() !== 'GET') return route.continue();
      await loading;
      return route.fulfill({ status: 500, json: { error: 'fixture list failure' } });
    });
    await page.goto(url);
    await page.getByRole('button', { name: /^Add a tool/ }).click();
    try {
      assert.equal(await page.locator('#waiting-tool-list [aria-busy=true] .skeleton').count(), 2);
    } finally {
      releaseLoading();
    }
    await displayed(page, "Couldn't load waiting tools.");
    await page.unroute('**/api/tool-adds');
    await role(page, 'Try again').click();
    await displayed(page, 'Nothing waiting to add');

    const secretPaste = 'ghp_' + 'x'.repeat(36);
    await page.getByLabel('Server URL or command').fill(secretPaste);
    await role(page, 'Continue').click();
    await displayed(page, 'That looks like a key. Keys go in the key field on a card, never in a URL or command.');
    assert.equal(await page.getByLabel('Server URL or command').inputValue(), '');
    assert.ok(!(await page.content()).includes(secretPaste));

    const beforeCheck = oauth.requests.length;
    let card = await paste(oauth.resource);
    assert.equal(oauth.requests.length, beforeCheck);
    assert.equal(await focused(role(card, 'Check anyway')), true);
    await maybeScreenshot('add-tool-private-1280');
    const live = card.locator('.sr-only[role=status]');
    const liveRegion = await live.elementHandle();
    const name = await card.locator('h3').textContent();
    assert.equal(await live.textContent(), `${name}: Needs a check`);
    await checkPrivate(card, oauth);
    await role(card, 'Sign in ↗').waitFor();
    assert.equal(await live.textContent(), `${name}: Not signed in`);
    assert.equal(await liveRegion.evaluate(node => node.isConnected), true);

    const pasteField = page.getByLabel('Server URL or command');
    const pasteForm = page.locator('.paste');
    const pasteKind = pasteForm.locator('.sr-only[role=status]');
    assert.equal(await pasteKind.textContent(), '');
    await pasteField.fill('https://example.test/mcp');
    assert.equal(await pasteKind.textContent(), 'URL');
    assert.equal(await pasteForm.locator('.paste-field .chip').getAttribute('aria-hidden'), 'true');
    assert.equal(await role(pasteForm, 'Continue').evaluate(node => node.classList.contains('pri')), false);
    await pasteField.fill(program);
    assert.equal(await pasteKind.textContent(), 'Command');
    await pasteField.clear();
    assert.equal(await pasteKind.textContent(), '');

    await role(card, 'Sign in ↗').click();
    await displayed(card, 'Signs you in');
    const [popup] = await Promise.all([context.waitForEvent('page'), role(card, 'Continue in browser ↗').click()]);
    await popup.getByText(/signed in|complete/i).first().waitFor();
    await popup.close();
    await role(card, 'Add').waitFor();
    const coding = card.getByLabel('coding', { exact: true });
    await role(card, 'Add').press('Enter');
    assert.equal(await focused(coding), true);
    await card.getByLabel('coding', { exact: true }).check();
    await role(card, 'Add').click();
    await heading(page, 'Recently added').waitFor();
    await role(page, 'Show in Classes').click();
    await page.locator('#class-tools .srv.tool').getByText(settingsSnapshot().config.toolServers[0].name, { exact: true }).waitFor();
    await role(page, 'Connect apps').click();
    await page.getByRole('button', { name: /Sign-ins/ }).click();
    await displayed(page.locator('.mcp-detail .srv'), 'Signed in');

    await page.getByRole('button', { name: /^Add a tool/ }).click();
    card = await paste(open.resource + '/');
    await displayed(card, 'Switchboard will use');
    await checkPrivate(card, open);
    await displayed(card, 'Open');
    await role(card, '3 tools').click();
    assert.equal(await card.getByText(markup, { exact: true }).count(), 3);
    assert.equal(await card.locator('img').count(), 0);
    await card.getByLabel('coding', { exact: true }).check();
    await assessWidth(card);
    await maybeScreenshot('add-tool-open-1280');
    await role(card, 'Dismiss').click();

    card = await paste(invalid.resource);
    await checkPrivate(card, invalid);
    await displayed(card, 'That address answered, but not as an MCP server.');
    await role(card, 'Check again').click();
    await role(card, 'Check anyway').waitFor();
    await role(card, 'Dismiss').click();

    card = await paste('https://private.test/mcp');
    assert.equal(await role(card, 'Check anyway').count(), 0);
    await role(card, 'Check').click();
    await role(card, 'Check anyway').waitFor();
    await displayed(card, 'On your private network');
    await role(card, 'Dismiss').click();

    card = await paste(requireKey.resource);
    await checkPrivate(card, requireKey);
    await displayed(card, 'Sends Authorization: Bearer ••••');
    const field = card.getByLabel('API key', { exact: true });
    assert.equal(await field.getAttribute('type'), 'password');
    assert.equal(await field.getAttribute('autocomplete'), 'off');
    await field.fill('tiny');
    await role(card, 'Save key').click();
    await displayed(card, 'Keys must be 8 to 4096 characters with no spaces');
    assert.equal(await field.inputValue(), '');
    await card.getByText('Advanced', { exact: true }).click();
    await card.getByLabel('Header', { exact: true }).fill('X-Api-Key');
    assert.equal(await card.getByLabel('Scheme', { exact: true }).inputValue(), '');
    await displayed(card, 'Sends X-Api-Key: ••••');
    await field.fill('fixture-wrong-key');
    await role(card, 'Save key').click();
    await displayed(card, 'The server refused that key');
    assert.equal(await field.inputValue(), '');
    assert.deepEqual(await field.evaluate(node =>
      node.getAttribute('aria-describedby').split(/\s+/).map(id => document.getElementById(id)?.textContent)), [
      'Sends X-Api-Key: ••••', 'The server refused that key',
    ]);
    for (const width of [1280, 375, 320]) {
      await page.setViewportSize({ width, height: 960 });
      await assessWidth(card);
      const [inputBox, errorBox, saveBox] = await Promise.all([
        field.boundingBox(), card.getByText('The server refused that key').boundingBox(), role(card, 'Save key').boundingBox(),
      ]);
      assert.ok(errorBox.y >= inputBox.y + inputBox.height);
      if (width < 640) assert.ok(saveBox.y >= errorBox.y + errorBox.height);
    }
    await page.waitForFunction(() => document.getElementById('tool-paste').placeholder === 'URL or command');
    await page.evaluate(() => scrollTo(0, 0));
    assert.ok((await page.locator('#waiting-tool-count').boundingBox()).y >= 0);
    await maybeScreenshot('add-tool-key-320');
    await page.setViewportSize({ width: 375, height: 960 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await assessWidth(card);
    await maybeScreenshot('add-tool-key-375-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1280, height: 960 });
    await field.fill(key);
    await role(card, 'Save key').click();
    await role(card, 'Add').waitFor();
    assert.ok(!(await page.content()).includes(key));
    assert.equal(await page.locator('input').evaluateAll(inputs => inputs.some(input => input.value.includes('fixture-key-value-01'))), false);
    await card.getByLabel('coding', { exact: true }).check();
    await role(card, 'Add').click();
    await heading(page, 'Recently added').waitFor();
    await role(page, 'Connect apps').click();
    await page.getByRole('button', { name: /Sign-ins/ }).click();
    const keyRow = page.locator('.mcp-detail .srv').filter({ hasText: 'Key saved' });
    await displayed(keyRow, 'Sends X-Api-Key: ••••');
    await role(keyRow, 'Replace key').click();
    await keyRow.getByLabel('API key', { exact: true }).fill(key);
    await role(keyRow, 'Save key').click();
    await role(keyRow, 'Replace key').waitFor();
    await role(keyRow, 'Remove key').click();
    await role(keyRow, 'Remove key').click();
    await displayed(page.locator('.mcp-detail .srv'), 'Needs a key');

    await page.getByRole('button', { name: /^Add a tool/ }).click();
    for (const [command, warning, tick] of [
      ['npx -y @scope/pkg', 'Downloads and runs', 'I trust this package'],
      ['npx -y "--call=echo hi"', 'Runs a shell or script command.', 'I trust this command'],
      [program + ' --stdio', 'Runs this command on your Mac', 'I trust this command'],
      ['docker run -v /:/host img', 'Runs the container image', 'I trust this container and its options'],
    ]) {
      card = await paste(command);
      await card.getByText(warning, { exact: false }).first().waitFor();
      assert.equal(await focused(card.getByRole('group', { name: 'Exact command and trust' })), true);
      const trust = card.getByLabel(tick, { exact: true });
      await card.getByLabel('coding', { exact: true }).check();
      assert.equal(await role(card, 'Add').isDisabled(), true);
      await role(card, 'Add').press('Enter');
      assert.equal(await focused(trust), true);
      if (tick === 'I trust this package') {
        const [add] = (await (await call('tool-adds')).json()).adds.filter(row => row.status === 'ready');
        const check = await call(`tool-adds/${add.id}/apply`, { name: add.candidate.name, targets: { classes: ['coding'], sets: [] },
          revision: settingsSnapshot().revision, digest: add.digest, confirmed: true });
        assert.equal(check.status, 400);
        assert.equal((await check.json()).error, 'not_trusted');
        assert.deepEqual(await card.locator('.cmd-prev .arg').allTextContents(), ['-y', '--', '@scope/pkg']);
        await card.getByText(/No version pinned/).waitFor();
      }
      if (command.startsWith(program)) {
        assert.equal(await card.locator('.cmd-prev .run').textContent(), program);
        assert.deepEqual(await card.locator('.cmd-prev .arg').allTextContents(), ['--stdio']);
      }
      await trust.check();
      assert.equal(await role(card, 'Add').isDisabled(), false);
      if (command.startsWith('docker ')) await maybeScreenshot('add-tool-command-1280');
      await role(card, 'Dismiss').click();
    }

    const seeded = await prepareToolAdd('npx -y @scope/notes@1.0.0',
      { origin: 'cli', note: 'Agent \u202e note', targets: { classes: ['coding'], sets: ['marketing'] } }, deps);
    const agentRow = page.locator('#tool-add-' + seeded.id);
    await agentRow.getByRole('button').click();
    await displayed(agentRow, 'Prepared by an agent (CLI)');
    await displayed(agentRow, 'Note from the agent (unverified)');
    assert.equal(await agentRow.locator('blockquote').textContent(), 'Agent note');
    assert.ok((await agentRow.locator('.tn').last().getAttribute('class')).includes('todo'));
    await displayed(agentRow, 'new set');
    await agentRow.getByLabel('I trust this package', { exact: true }).check();
    await role(agentRow, 'Add').click();
    await agentRow.waitFor({ state: 'detached' });
    assert.ok(settingsSnapshot().config.toolSets.some(set => set.name === 'marketing' && set.servers.includes(seeded.candidate.name)));

    const ambiguous = await prepareToolAdd({ kind: 'name', name: 'fixture' }, { origin: 'mcp' }, {
      ...deps, resolveName: () => ({ candidates: ['alpha', 'beta'].map(name => ({
        candidate: { type: 'http', name, url: 'https://' + name + '.example/mcp' },
        source: { kind: 'registry', label: 'MCP Registry', publisher: name },
      })) }),
    });
    const choiceCard = page.locator('#tool-add-' + ambiguous.id);
    await choiceCard.getByRole('button').click();
    await choiceCard.getByRole('button', { name: /beta.*Use/ }).click();
    await role(choiceCard, 'Check').waitFor();
    await displayed(choiceCard, 'Published as beta in the MCP Registry');
    await role(choiceCard, 'Dismiss').click();

    const target = { classes: ['coding'], sets: [] };
    const renamed = await prepareToolAdd(oauth.resource.replace('/mcp', '/different'), { origin: 'ui', targets: target }, deps);
    assert.ok(renamed.renamedFrom);
    const shadow = await prepareToolAdd(invalid.resource, { origin: 'ui', name: settingsSnapshot().config.toolServers[0].name, targets: target }, deps);
    const path = statePath('tool-adds.json');
    const updateState = update => atomicJson(path, JSON.parse(readFileSync(path, 'utf8')).map(update));
    updateState(add => add.id === shadow.id ? { ...add, status: 'ready', auth: 'open', tools: [] } : add);
    const shadowCard = page.locator('#tool-add-' + shadow.id);
    await shadowCard.getByRole('button').click();
    assert.equal(await role(shadowCard, 'Add').isDisabled(), true);
    await role(shadowCard, 'Add').press('Enter');
    assert.equal(await focused(shadowCard.getByLabel('Use this name anyway', { exact: true })), true);
    await role(shadowCard, 'Rename tool').click();
    const toolName = shadowCard.getByRole('textbox', { name: 'Tool name' });
    await toolName.fill('invalid name');
    await toolName.press('Enter');
    await role(shadowCard, 'Add').press('Enter');
    assert.equal(await focused(toolName), true);
    await toolName.fill(shadow.candidate.name);
    await toolName.press('Enter');
    await shadowCard.getByLabel('Use this name anyway', { exact: true }).check();
    assert.equal(await role(shadowCard, 'Add').isDisabled(), false);
    updateState(add => add.id === shadow.id ? { ...add, input: { kind: 'url', url: open.resource },
      candidate: { ...add.candidate, url: open.resource } } : add);
    await role(shadowCard, 'Add').click();
    await displayed(shadowCard, 'This tool changed since you opened it. Check the card again.');
    assert.ok((await shadowCard.locator('.tn .box').first().textContent()).includes(open.resource));
    assert.equal(await shadowCard.getByLabel('Use this name anyway', { exact: true }).isChecked(), false);
    await role(shadowCard, 'Dismiss').click();

    const renamedCard = page.locator('#tool-add-' + renamed.id);
    await renamedCard.getByRole('button').click();
    await displayed(renamedCard, `Named ${renamed.candidate.name} because ${renamed.renamedFrom} is already used.`);
    await role(renamedCard, 'Dismiss').click();

    await page.locator('#tab-classes').click();
    await page.locator('#add-class-tool').click();
    await role(page, 'Add by URL or command…').click();
    card = await paste(open.resource, { picker: true });
    assert.equal(await card.getByLabel('coding', { exact: true }).isChecked(), true);
    await checkPrivate(card, open);
    await role(card, 'Add').waitFor();
    await page.setViewportSize({ width: 375, height: 960 });
    await assessWidth(card);
    await page.setViewportSize({ width: 1280, height: 960 });
    const className = page.locator('#class-name');
    await className.fill('modified');
    await displayed(card, 'Save or discard your class changes first');
    assert.equal(await role(card, 'Add').isDisabled(), true);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

// Run against the built settings server with a disposable browser and state.
// Install Playwright separately, then run: node test/browser/tool-chat.mjs
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { saveConfig, settingsSnapshot } from '../../dist/config.js';
import { uiAccess } from '../../dist/ui/access.js';
import { createUiServer } from '../../dist/ui/server.js';
import { discoveryFixture, fixtureLookup, registryFixture } from '../fixtures/tool-discovery.mjs';
import { uiHeaders } from '../ui-access.mjs';

const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');
const role = (where, name) => where.getByRole('button', { name, exact: true });
const displayed = (where, text) => where.getByText(text, { exact: true }).waitFor();
const focused = control => control.evaluate(node => node === document.activeElement);
const markup = '<img src=x onerror=alert(1)>';
const registryHost = 'registry.modelcontextprotocol.io';

test('Add tools by chat in the settings browser', async t => {
  const registry = {
    servers: [
      ...registryFixture.servers,
      {
        server: {
          name: 'com.alpha-choices/choices',
          title: 'Choices',
          remotes: [{ type: 'streamable-http', url: 'https://alpha.example/mcp' }],
        },
        _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } },
      },
      {
        server: {
          name: 'com.beta-choices/choices',
          title: 'Choices',
          remotes: [{ type: 'streamable-http', url: 'https://beta.example/mcp' }],
        },
        _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } },
      },
      {
        server: {
          name: `io.github.${markup}/xss`,
          title: 'XssTool',
          remotes: [{ type: 'streamable-http', url: 'https://xss.example/mcp' }],
        },
        _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } },
      },
    ],
  };
  const e = discoveryFixture(t, { registry });
  e.useEnv();
  const codexHome = join(e.root, 'codex');
  e.config.accounts = [
    { id: 'claude-a', provider: 'claude', home: e.claudeHome, bin: resolve('test/fake-cli/claude') },
    { id: 'codex-a', provider: 'codex', home: codexHome, bin: resolve('test/fake-cli/codex') },
  ];
  e.config.classes = [
    { name: 'coding', routes: [{ account: 'claude-a', model: 'haiku', effort: 'low' }] },
    { name: 'fast', routes: [{ account: 'claude-a', model: 'haiku', effort: 'low' }] },
    { name: 'bulk', routes: [{ account: 'codex-a', model: 'gpt-fixture', effort: null }] },
    { name: 'review', routes: [{ account: 'claude-a', model: 'haiku', effort: 'low' }] },
  ];
  saveConfig(e.config);

  const memoryStore = () => {
    const entries = new Map();
    return {
      getKey: async id => entries.get(id),
      setKey: async (id, value) => entries.set(id, value),
      deleteKey: async id => entries.delete(id),
    };
  };

  const linear = 'https://mcp.linear.app';
  const deps = {
    store: memoryStore(),
    keys: memoryStore(),
    lookup: fixtureLookup,
    fetch: async (input, init) => {
      const url = new URL(input);
      if (url.hostname === registryHost) return Response.json(registry);
      if (url.origin === linear) {
        if (url.pathname === '/mcp') {
          return new Response(null, {
            status: 401,
            headers: { 'WWW-Authenticate': `Bearer resource_metadata="${linear}/.well-known/oauth-protected-resource"` },
          });
        }
        return url.pathname.endsWith('oauth-protected-resource')
          ? Response.json({ resource: linear + '/mcp', authorization_servers: [linear] })
          : Response.json({
            issuer: linear, code_challenge_methods_supported: ['S256'],
            authorization_endpoint: linear + '/auth', token_endpoint: linear + '/token',
            registration_endpoint: linear + '/register',
          });
      }
      const req = JSON.parse(init.body);
      if (req.method === 'notifications/initialized') return new Response(null, { status: 202 });
      const result = req.method === 'initialize'
        ? { protocolVersion: '2025-11-25', capabilities: {} }
        : { tools: [{ name: 'fixture_tool', description: markup }] };
      return Response.json({ jsonrpc: '2.0', id: req.id, result });
    },
  };

  const secret = 'e'.repeat(64);
  const { server } = createUiServer({ secret, latest: async () => undefined, mcpAuth: deps });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(url, uiAccess(secret).connectKey);

  const browser = await chromium.launch({ executablePath: process.env.SWITCHBOARD_BROWSER_EXECUTABLE || undefined });
  const errors = [];
  const dialogs = [];
  const maybeScreenshot = async (page, name) => {
    if (process.env.SWITCHBOARD_BROWSER_SCREENSHOTS) {
      await page.locator('#toast').waitFor({ state: 'hidden' }).catch(() => {});
      await page.screenshot({
        path: join(process.env.SWITCHBOARD_BROWSER_SCREENSHOTS, name + '.png'),
        fullPage: true,
        animations: 'disabled',
      });
    }
  };

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
    const [cookieName, cookieValue] = headers.Cookie.split('=');
    await context.addCookies([{ name: cookieName, value: cookieValue, url }]);
    await context.addInitScript(proof => {
      if (location.hostname === '127.0.0.1') localStorage.setItem('switchboard-browser-proof', proof);
    }, headers['Switchboard-Browser-Proof']);
    const page = await context.newPage();
    page.setDefaultTimeout(7_000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.dismiss(); });

    await page.goto(url);
    assert.equal(await page.locator('header.top > button, header.top > .dial-wrap > button').count(), 3);
    await page.getByRole('button', { name: /^Add a tool/ }).click();

    // AC & Design AC #1: First open shows Paste; mode switch under h1; Chat persists across reload.
    const pasteRadio = page.locator('#add-tool-mode-paste');
    const chatRadio = page.locator('#add-tool-mode-chat');
    assert.equal(await pasteRadio.isChecked(), true);
    assert.equal(await chatRadio.isChecked(), false);
    await page.locator('.atv-mode label').nth(1).click();
    assert.equal(await chatRadio.isChecked(), true);
    await displayed(page, 'No requests yet');
    await maybeScreenshot(page, 'chat-empty-1280');

    // AC #6: Class picker defaults to fast, lists non-Claude disabled, shows helper text, persists across reload.
    const classSelect = page.locator('#tool-chat-class');
    assert.equal(await classSelect.inputValue(), 'fast');
    assert.equal(await classSelect.locator('option[disabled]').textContent(), 'bulk · no Claude route');
    await displayed(page,
      "Used only when Switchboard can't read your message directly. Runs on a Claude route in this class, with no tools, on your subscription.");
    await classSelect.selectOption('review');
    await page.reload();
    await page.getByRole('button', { name: /^Add a tool/ }).click();
    assert.equal(await page.locator('#add-tool-mode-chat').isChecked(), true);
    assert.equal(await page.locator('#tool-chat-class').inputValue(), 'review');
    await page.locator('#tool-chat-class').selectOption('fast');

    // Design AC #2, #3, #4: Example chip fills & focuses without sending; counter >1800 and >2000; Shift+Enter adds newline.
    const box = page.locator('#tool-chat');
    const sendBtn = page.locator('#tool-chat-send');
    assert.equal(await sendBtn.getAttribute('aria-disabled'), 'true');
    assert.equal(await sendBtn.evaluate(n => n.classList.contains('pri')), false);
    await page.locator('.chat-eg button').click();
    assert.equal(await box.inputValue(), 'Add PostHog and Linear to the Marketing set');
    assert.equal(await focused(box), true);
    assert.equal(await page.locator('#tool-chat-log').isVisible(), false);
    assert.equal(await sendBtn.getAttribute('aria-disabled'), 'false');

    await box.fill('a'.repeat(1800));
    assert.equal(await page.locator('#tool-chat-count').isVisible(), false);
    await box.fill('a'.repeat(1801));
    assert.equal(await page.locator('#tool-chat-count').isVisible(), true);
    assert.equal(await page.locator('#tool-chat-count').textContent(), '1,801 / 2,000');
    assert.equal(await sendBtn.getAttribute('aria-disabled'), 'false');
    await box.fill('a'.repeat(2001));
    assert.equal((await box.inputValue()).length, 2001);
    assert.equal(await page.locator('#tool-chat-count').textContent(), '2,001 / 2,000');
    assert.equal(await page.locator('#tool-chat-count').evaluate(n => n.classList.contains('over')), true);
    assert.equal(await sendBtn.getAttribute('aria-disabled'), 'true');

    await box.fill('line 1');
    await box.press('Shift+Enter');
    await box.type('line 2');
    assert.equal(await box.inputValue(), 'line 1\nline 2');
    assert.equal(await page.locator('#tool-chat-log').isVisible(), false);

    // AC #1 & #2 & Design AC #7, #8, #9, #10, #11, #16, #20: Three cards, add 2, dismiss 1, fold, Marketing set.
    const prompt3 = 'Add OpenSEO, PostHog and Linear to the Marketing set';
    await box.fill(prompt3);
    await box.press('Enter');
    assert.equal(await box.inputValue(), '');

    const chx1 = page.locator('#tool-chat-1');
    await chx1.locator('.chx-cards .tc.open').waitFor();
    assert.equal(await focused(chx1.locator('.chx-cards .tc.open h3')), true);
    assert.equal(await focused(role(chx1.locator('.chx-cards .tc.open'), 'Add')), false);
    await displayed(chx1, "Marketing doesn't exist yet. Add will create it.");
    // Build Note 1: status lines for the returned cards must not repeat in the reply.
    const replyText = await chx1.locator('.chx-reply').textContent();
    assert.doesNotMatch(replyText, /openseo:|posthog:|linear:/i);

    const jacks = chx1.locator('.jt ol li');
    assert.equal(await jacks.count(), 3);
    assert.deepEqual(await jacks.locator('.jn').allTextContents(), ['openseo', 'posthog', 'linear']);
    assert.equal(await chx1.locator('.jt-n').textContent(), '0 of 3 added');
    // Build Note 2: jack buttons must NOT have a title attribute.
    assert.equal(await chx1.locator('.jt button.jb[title]').count(), 0);
    // Single primary blue button on the page (only the open card's Add button).
    assert.equal(await page.locator('.atv .btn.pri:not([aria-disabled=true])').count(), 1);
    // Top bar counts all 3 waiting adds, while Waiting to add shows 0 because chat owns them.
    assert.equal(await page.locator('#waiting-tool-count').textContent(), '3');
    assert.equal(await page.locator('#waiting-list-count').textContent(), '0');
    await displayed(page.locator('#waiting-tool-list'), 'Nothing waiting to add');

    // Design AC #20: at 1280, request text, reply, first jack, and open card share one left edge.
    const edges = await chx1.evaluate(el => ({
      req: el.querySelector('.chx-req > p').getBoundingClientRect().left,
      reply: el.querySelector('.chx-reply').getBoundingClientRect().left,
      jack: el.querySelector('.jt .jk').getBoundingClientRect().left,
      card: el.querySelector('.chx-cards .tc').getBoundingClientRect().left,
    }));
    assert.ok(Math.abs(edges.req - edges.reply) <= 1);
    assert.ok(Math.abs(edges.req - edges.jack) <= 1);
    assert.ok(Math.abs(edges.req - edges.card) <= 1);

    // Check card details: exact URL, source, publisher, sign-in type, Marketing ticked with "new set".
    const openCard = chx1.locator('.chx-cards .tc.open');
    await displayed(openCard, 'openseo');
    await displayed(openCard, 'Open');
    await displayed(openCard, 'MCP Registry');
    assert.match(await openCard.textContent(), /https:\/\/\s*mcp\.\s*openseo\.\s*example\/\s*mcp/);
    assert.match(await openCard.textContent(), /Published as com\.openseo in the MCP Registry/);
    assert.equal(await openCard.getByRole('checkbox', { name: /Marketing/ }).isChecked(), true);
    await displayed(openCard, 'new set');
    await maybeScreenshot(page, 'chat-three-cards-1280');

    // Click second jack to jump to PostHog, then back to first jack.
    await chx1.locator('.jt button.jb', { hasText: 'posthog' }).click();
    assert.equal(await chx1.locator('.chx-cards .tc.open h3').textContent(), 'posthog');
    assert.equal(await focused(chx1.locator('.chx-cards .tc.open h3')), true);
    assert.equal(await chx1.locator('.jt button.jb[aria-current=true] .jn').textContent(), 'posthog');
    await chx1.locator('.jt button.jb', { hasText: 'openseo' }).click();
    assert.equal(await chx1.locator('.chx-cards .tc.open h3').textContent(), 'openseo');
    assert.equal(await focused(chx1.locator('.chx-cards .tc.open h3')), true);

    // Mode switch to Paste while exchange is live keeps request log visible (Frame F9) and preserves drafts.
    await box.fill('draft chat text');
    await page.locator('#add-tool-mode-paste').evaluate(n => n.closest('label').click());
    assert.equal(await page.locator('#tool-paste').isVisible(), true);
    assert.equal(await chx1.isVisible(), true);
    await page.locator('#tool-paste').fill('https://draft.example/mcp');
    await page.locator('#add-tool-mode-chat').evaluate(n => n.closest('label').click());
    assert.equal(await box.inputValue(), 'draft chat text');
    await page.locator('#add-tool-mode-paste').evaluate(n => n.closest('label').click());
    assert.equal(await page.locator('#tool-paste').inputValue(), 'https://draft.example/mcp');
    await page.locator('#tool-paste').fill('');
    await page.locator('#add-tool-mode-chat').evaluate(n => n.closest('label').click());
    await box.fill('');

    // Confirm OpenSEO by keyboard. Enter on the next card's heading must not confirm it.
    await role(chx1.locator('.chx-cards .tc.open'), 'Add').press('Enter');
    await chx1.locator('.chx-cards .tc.open h3', { hasText: 'posthog' }).waitFor();
    assert.equal(await focused(chx1.locator('.chx-cards .tc.open h3')), true);
    await page.keyboard.press('Enter');
    assert.equal(await chx1.locator('.jt-n').textContent(), '1 of 3 added');
    assert.equal(await chx1.locator('.jt li.done .jb').evaluate(n => n.tagName), 'SPAN');
    await displayed(chx1.locator('.chx-cards .tc.open'), 'fixture-market');

    // Dismissing Linear returns to the unresolved PostHog card.
    await chx1.locator('.jt button.jb', { hasText: 'linear' }).click();
    await chx1.locator('.chx-cards .tc.open h3', { hasText: 'linear' }).waitFor();
    await displayed(chx1.locator('.chx-cards .tc.open'), 'Sign in (OAuth)');
    await displayed(chx1.locator('.chx-cards .tc.open'), 'Claude Code (claude-a)');
    await role(chx1.locator('.chx-cards .tc.open'), 'Dismiss').click();
    await chx1.locator('.chx-cards .tc.open h3', { hasText: 'posthog' }).waitFor();
    assert.equal(await chx1.locator('.jt-n').textContent(), '1 of 3 added · 1 dismissed');
    assert.equal(await focused(chx1.locator('.chx-cards .tc.open h3')), true);
    assert.equal(await focused(role(chx1.locator('.chx-cards .tc.open'), 'Add')), false);
    await role(chx1.locator('.chx-cards .tc.open'), 'Add').click();

    await page.locator('#tool-chat-1.chx.folded').waitFor();
    assert.equal(await focused(box), true);
    assert.equal(await chx1.locator('.jt-n').textContent(), '3 of 3 done');
    assert.equal(await chx1.locator('.jt span.jb[title]').count(), 3);
    assert.equal(await chx1.locator('.jt span.jb').nth(0).getAttribute('title'), 'openseo · Added');
    assert.equal(await chx1.locator('.jt span.jb').nth(2).getAttribute('title'), 'linear · Dismissed');

    // AC #2: Verify Marketing set in Classes / Tool sets contains only openseo & posthog.
    await page.locator('#tab-classes').click();
    await page.getByRole('button', { name: /Marketing/ }).click();
    const setEditor = page.locator('#tool-set-editor');
    await displayed(setEditor, 'openseo');
    await displayed(setEditor, 'posthog');
    assert.equal(await setEditor.getByText('linear', { exact: true }).count(), 0);
    assert.deepEqual(settingsSnapshot().config.toolSets, [{ name: 'Marketing', servers: ['openseo', 'posthog'] }]);

    await page.getByRole('button', { name: /^Add a tool/ }).click();

    // AC #3 & AC #7: Ambiguous choices -> pick -> Check; and XSS markup renders literally.
    await box.fill('Add Choices and XssTool to the Marketing set');
    await box.press('Enter');
    const chx2 = page.locator('#tool-chat-2');
    await chx2.locator('.chx-cards .tc.open').waitFor();
    assert.equal(await focused(chx2.locator('.chx-cards .tc.open h3')), true);
    await displayed(chx2, 'Pick one');
    await chx2.locator('.tc-choice', { hasText: 'beta-choices' }).click();
    await role(chx2.locator('.chx-cards .tc.open'), 'Check').waitFor();
    await role(chx2.locator('.chx-cards .tc.open'), 'Check').click();
    await role(chx2.locator('.chx-cards .tc.open'), 'Add').waitFor();
    await chx2.locator('.jt button.jb', { hasText: 'xss' }).click();
    const xssCard = chx2.locator('.chx-cards .tc.open');
    await xssCard.getByText(markup, { exact: false }).first().waitFor();
    assert.equal(await page.locator('img').count(), 0);

    // The settings refresh that runs when the window regains focus must preserve the heading.
    const config = settingsSnapshot().config;
    saveConfig({ ...config, classes: [...config.classes, { ...config.classes[0], name: 'refreshed' }] });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await classSelect.locator('option[value="refreshed"]').waitFor({ state: 'attached' });
    assert.equal(await focused(xssCard.locator('h3')), true);

    // AC #4: Keys in message -> Message removed + key warning + secret absent from DOM & input.
    const secretMsg = 'Add Linear with ghp_' + 'a'.repeat(36);
    await box.fill(secretMsg);
    await box.press('Enter');
    const chx3 = page.locator('#tool-chat-3');
    await displayed(chx3, 'Message removed');
    await displayed(chx3, 'That looks like a key. Keys go in the key field on a card, never in chat.');
    assert.equal(await box.inputValue(), '');
    assert.ok(!(await page.content()).includes('ghp_' + 'a'.repeat(36)));

    // AC #8: Cancel aborts hanging request & re-enables Send; Network error + Try again recovers.
    let releaseHang;
    await page.route('**/api/tool-chat', async route => {
      if (route.request().postDataJSON()?.message === 'Add HangingTool to Marketing') {
        await new Promise(resolve => { releaseHang = resolve; });
        return route.abort().catch(() => {});
      }
      return route.continue();
    });
    await box.fill('Add HangingTool to Marketing');
    await box.press('Enter');
    const chx4 = page.locator('#tool-chat-4');
    await chx4.locator('.chx-wait').waitFor();
    assert.equal(await sendBtn.getAttribute('aria-disabled'), 'true');
    const [abortedReq] = await Promise.all([
      page.waitForEvent('requestfailed', req => req.url().endsWith('/api/tool-chat')),
      page.locator('#tool-chat-4-cancel').click(),
    ]);
    assert.ok(abortedReq);
    releaseHang?.();
    await page.unroute('**/api/tool-chat');
    await chx4.getByText(/Stopped\. Anything already found is in/).waitFor();
    assert.equal(await sendBtn.getAttribute('aria-disabled'), 'true');
    await box.fill('something');
    assert.equal(await sendBtn.getAttribute('aria-disabled'), 'false');
    await box.fill('');
    await chx4.locator('.chx-stop .lnk').click();
    assert.equal(await focused(page.locator('#waiting-tool-heading')), true);

    // Partial results + red × jack + XSS in reply text + Network error + Try again.
    let failOnce = true;
    await page.route('**/api/tool-chat', async route => {
      if (failOnce) {
        failOnce = false;
        return route.abort('failed');
      }
      return route.fulfill({
        status: 200,
        json: {
          reply: `Notion: not checked in time; click Check\nFigma: not looked up in time; ask again\nNote: ${markup}`,
          adds: [
            {
              id: '000000000000000000000000000000a1',
              origin: 'chat',
              input: { kind: 'name', name: 'Notion' },
              candidate: { type: 'http', name: 'notion', url: 'https://mcp.notion.com/mcp' },
              source: { kind: 'registry', label: 'MCP Registry', publisher: 'com.notion' },
              status: 'needs-check',
              targets: { classes: [], sets: ['Research'] },
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
            {
              id: '000000000000000000000000000000a2',
              origin: 'chat',
              input: { kind: 'name', name: 'Nosuch' },
              status: 'not-found',
              targets: { classes: [], sets: ['Research'] },
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          ],
        },
      });
    });
    await box.fill(`Add Notion, Figma and Nosuch to Research ${markup}`);
    await box.press('Enter');
    const chx5 = page.locator('#tool-chat-5');
    await chx5.getByText(/Couldn't reach Switchboard\./).waitFor();
    await page.locator('#tool-chat-5-retry').click();
    await chx5.locator('.chx-cards .tc.open').waitFor();
    const partialReply = await chx5.locator('.chx-reply').textContent();
    assert.match(partialReply, /Notion: not checked in time; click Check/);
    assert.match(partialReply, /Figma: not looked up in time; ask again/);
    assert.ok(partialReply.includes(markup));
    assert.equal(await page.locator('img').count(), 0);
    await role(chx5.locator('.chx-cards .tc.open'), 'Check').waitFor();
    assert.equal(await chx5.locator('.jt li.risk button.jb').count(), 1);
    await chx5.locator('.jt li.risk button.jb').click();
    await chx5.locator('.chx-cards .tc.open').getByText('Not found', { exact: true }).first().waitFor();

    // AC #9 & Design ACs #17, #22: Responsive layout at 375px light and dark with no horizontal scroll.
    await page.unroute('**/api/tool-chat');
    await page.setViewportSize({ width: 375, height: 812 });
    const mobileMetrics = await page.evaluate(() => {
      const box = document.getElementById('tool-chat');
      const send = document.getElementById('tool-chat-send');
      const select = document.getElementById('tool-chat-class');
      const modeTab = document.querySelector('.atv-mode label');
      const jackBtn = document.querySelector('.jt button.jb');
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        boxFontSize: getComputedStyle(box).fontSize,
        sendH: send.getBoundingClientRect().height,
        tabH: modeTab.getBoundingClientRect().height,
        jackH: jackBtn.getBoundingClientRect().height,
        selectW: select.getBoundingClientRect().width,
        runsW: select.closest('.chat-runs').getBoundingClientRect().width,
      };
    });
    assert.equal(mobileMetrics.overflow, false);
    assert.equal(mobileMetrics.boxFontSize, '16px');
    assert.ok(mobileMetrics.sendH >= 44);
    assert.ok(mobileMetrics.tabH >= 44);
    assert.ok(mobileMetrics.jackH >= 44);
    assert.ok(mobileMetrics.selectW < mobileMetrics.runsW - 20);
    await maybeScreenshot(page, 'chat-mobile-375-light');

    await page.emulateMedia({ colorScheme: 'dark' });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    await maybeScreenshot(page, 'chat-mobile-375-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1280, height: 960 });

    // AC #5: Reload clears chat history and moves unresolved chat adds into Waiting to add.
    await page.reload();
    await page.getByRole('button', { name: /^Add a tool/ }).click();
    assert.equal(await page.locator('#tool-chat-log').isVisible(), false);
    await displayed(page, 'No requests yet');
    assert.equal(await page.locator('#waiting-tool-list .tc').count(), 2);

    // Design AC #18: Reduced motion disables animations.
    const reducedContext = await browser.newContext({ viewport: { width: 1280, height: 960 }, reducedMotion: 'reduce' });
    await reducedContext.addCookies([{ name: cookieName, value: cookieValue, url }]);
    await reducedContext.addInitScript(proof => {
      if (location.hostname === '127.0.0.1') localStorage.setItem('switchboard-browser-proof', proof);
    }, headers['Switchboard-Browser-Proof']);
    const reducedPage = await reducedContext.newPage();
    await reducedPage.goto(url);
    await reducedPage.getByRole('button', { name: /^Add a tool/ }).click();
    await reducedPage.locator('.atv-mode label').nth(1).click();
    await reducedPage.route('**/api/tool-chat', async route => {
      await new Promise(resolve => {
        reducedContext.once('close', resolve);
      });
      await route.abort().catch(() => {});
    });
    await reducedPage.locator('#tool-chat').fill('Add OpenSEO to Marketing');
    await reducedPage.locator('#tool-chat').press('Enter');
    await reducedPage.locator('#tool-chat-1 .chx-wait').waitFor();
    const anim = await reducedPage.locator('#tool-chat-1').evaluate(el => ({
      chx: getComputedStyle(el).animationName,
      wireBefore: getComputedStyle(el.querySelector('.chx-wire'), '::before').animationName,
      wireAfter: getComputedStyle(el.querySelector('.chx-wire'), '::after').animationName,
    }));
    assert.equal(anim.chx, 'none');
    assert.equal(anim.wireBefore, 'none');
    assert.equal(anim.wireAfter, 'none');
    await reducedPage.locator('#tool-chat').press('Escape');
    await reducedPage.locator('#tool-chat-1').getByText(/Stopped\. Anything already found is in/).waitFor();
    await reducedContext.close();

    assert.deepEqual(errors, []);
    assert.deepEqual(dialogs, []);
  } finally {
    await browser.close();
  }
});

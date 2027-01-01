// Run with node test/run-adaptive-browser.mjs. The parent supplies a disposable home and PATH before imports.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { allClassesConfig, makeCodexHomes, requestedProfile } from '../adaptive-fixtures.mjs';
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
  const config = allClassesConfig();
  // This matrix counts classes with one route. The fallback suite covers mixed eligibility.
  for (const cls of config.classes) cls.routes.length = 1;
  config.accounts.find(account => account.id === 'one').home = 'one-signed-out';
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
  const browser = await chromium.launch({ executablePath: process.env.SWITCHBOARD_BROWSER_EXECUTABLE || undefined });
  t.after(() => browser.close());
  for (const width of [1280, 375]) {
    const page = await browser.newPage({ viewport: { width, height: width === 375 ? 812 : 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(8000);
    const [name, value] = headers.Cookie.split('=');
    await page.context().addCookies([{ name, value, url }]);
    await page.addInitScript(proof => localStorage.setItem('switchboard-browser-proof', proof), headers['Switchboard-Browser-Proof']);
    const availability = '**/api/adaptive/availability';
    // Hold one response in the checking state until the row is visible.
    await page.route(availability, async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.classes[8].routes[0].eligibility = json.classes[8].eligibility = { reason: 'unchecked', checks: [{ account: 'one', status: 'checking' }] };
      await route.fulfill({ response, json });
    });
    await page.goto(url);
    await page.waitForLoadState('networkidle');
    await page.locator('#class-select-8').getByText('Checking models…').waitFor({ state: 'attached' });
    const checkSheets = async text => {
      for (const id of ['allExperiment', 'allAutomatic']) {
        await page.locator('#' + id).press('Enter');
        const row = page.locator('dialog li:has([aria-label="Include sample-8"])');
        assert.equal(await row.locator('.cause').innerText(), (id === 'allAutomatic' ? 'Unavailable · ' : 'Recommend until ready · ') + text);
        assert.equal(await row.locator('.adp-requested').count(), 0);
        await page.keyboard.press('Escape');
      }
    };
    await checkSheets('Checking models…');
    await page.unroute(availability);
    await page.locator('#class-select-8').getByText('Couldn’t check models').waitFor({ state: 'attached' });
    await checkSheets('Couldn’t check models · Not signed in');
    await page.waitForFunction(() => document.querySelector('#availability')?.textContent.includes('7 of 15'));
    const rows = page.locator('#class-list .cl');
    assert.equal(await rows.count(), 15);
    assert.equal(await rows.getByText('Off', { exact: true }).count(), 15);
    assert.equal(await rows.getByText('Experiment available').count(), 7);
    assert.equal(await rows.getByText('Couldn’t check models').count(), 4);
    assert.equal(await rows.getByText('No experiments on OpenCode Go yet').count(), 2);
    assert.equal(await rows.getByText('Review Antigravity settings').count(), 1);
    assert.equal(await rows.getByText('Persistent can’t be compared').count(), 1);
    const shot = async (key, target = page) => {
      const dir = process.env.SWITCHBOARD_BROWSER_SCREENSHOTS;
      if (dir) await target.screenshot({ path: join(dir, key + '-' + width + '.png') });
    };
    await shot('classes');
    assert.equal(await page.getByRole('button', {
      name: /^sample-8 Claude Code · Group · Auto · 2 accounts [Hh]aiku · High saved Off Couldn’t check models$/,
    }).count(), 1);

    for (const stay of [false, true]) {
      await page.route(availability, route => route.abort());
      await page.reload();
      await page.waitForLoadState('networkidle');
      await page.unroute(availability);
      const retry = page.locator('#availability').getByRole('button', { name: 'Try again' });
      await retry.focus();
      await page.evaluate(() => {
        window.messages = [];
        const live = document.querySelector('#announcer');
        new MutationObserver(() => window.messages.push(live.textContent)).observe(live, { childList: true });
      });
      await page.route(availability, async route => {
        if (!stay) await rows.nth(2).focus();
        await route.continue();
      }, { times: 1 });
      await retry.press('Enter');
      await page.locator('#availability').getByText('7 of 15').waitFor();
      assert.equal(await page.evaluate(() => document.activeElement.id), stay ? 'class-select-0' : 'class-select-2');
      assert.deepEqual(await page.evaluate(() => window.messages), stay ? ['7 of 15 classes can run an experiment.'] : []);
      if (stay) await shot('availability-retry');
    }
    await page.route('**/api/adaptive?class=sample-9', async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.routes[0].eligibility = json.eligibility = { ok: false, reason: 'version_unknown', member: 2, neighbours: [] };
      await route.fulfill({ response, json });
    });
    for (let i = 0; i < 15; i++) {
      assert.equal(await page.evaluate(() => document.activeElement.id), 'class-select-' + i);
      await page.keyboard.press(i % 2 ? 'Space' : 'Enter');
      const panel = page.locator('#adaptive-panel');
      await panel.locator('.adp-trio').waitFor();
      assert.equal(await page.evaluate(() => document.activeElement.id), width === 375 ? 'back-classes' : 'adaptive-heading');
      assert.equal(await panel.locator('#adaptive-mode-recommend').isEnabled(), true);
      assert.equal(await panel.locator('#adaptive-history').isVisible(), true);
      assert.equal(await panel.locator('#adaptive-mode-experiment:enabled').count(), i < 7 ? 1 : 0);
      if (i >= 7) {
        assert.equal(await panel.locator('#adaptive-mode-experiment').isDisabled(), true);
        assert.match(await panel.locator('.adp-modes').innerText(), /Off.*Recommend.*Experiment.*Automatic/s);
        if (i === 8) {
          assert.equal(await panel.locator('#adaptive-check').count(), 0);
          assert.match(await panel.innerText(), /Couldn’t check models because one isn’t signed in. Sign in from Terminal. Switchboard tries again/);
          await shot('group', panel);
        }
        if (i === 9) {
          assert.match(await panel.innerText(), /Switchboard couldn’t read the Claude Code version on two, so a trial can’t start\./);
          await shot('group-version', panel);
        }
      }
      assert.equal(await panel.locator('#adaptive-mode-automatic').isDisabled(), false);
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
        assert.ok(await panel.isVisible());
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'class-select-' + i);
      await page.keyboard.press('Tab');
    }
    assert.deepEqual(errors, []);
    await page.context().close();
  }
  assert.deepEqual(readFileSync(configPath()), before);
  assert.ok(!existsSync(adaptivePath()));
});

test('healthy 15-class profile exposes five requested comparisons and keeps Persistent excluded', async t => {
  const root = mkdtempSync(join(tmpdir(), 'requested-availability-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = join(root, 'state');
  const profile = requestedProfile(process.env.XDG_CONFIG_HOME);
  for (const cls of profile.classes) cls.routes.length = 1;
  saveConfig(profile);
  const secret = 'b'.repeat(64);
  const { server } = createUiServer({ secret, latest: async () => undefined });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(url, uiAccess(secret).connectKey);
  assert.ok((await fetch(url + '/api/doctor', { headers })).ok);
  const browser = await chromium.launch({ executablePath: process.env.SWITCHBOARD_BROWSER_EXECUTABLE || undefined });
  t.after(() => browser.close());
  for (const width of [1280, 375]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const [name, value] = headers.Cookie.split('=');
    await page.context().addCookies([{ name, value, url }]);
    await page.addInitScript(proof => localStorage.setItem('switchboard-browser-proof', proof), headers['Switchboard-Browser-Proof']);
    await page.goto(url);
    await page.waitForLoadState('networkidle');
    const rows = page.locator('#class-list .cl');
    const { classes } = await (await fetch(url + '/api/adaptive/availability', { headers })).json();
    for (const index of [8, 9, 10, 11, 14]) {
      assert.equal(classes[index].basis, 'requested');
      assert.equal(classes[index].modes.experiment, true);
      assert.equal(await rows.nth(index).getByText('Experiment available').count(), 1);
    }
    assert.equal(await rows.locator('.adp-requested').count(), 5);
    for (const index of [8, 9, 10, 11, 14]) {
      const row = rows.nth(index);
      assert.match(await row.innerText(), /Experiment available\s*Unconfirmed/);
      assert.match(await row.evaluate(node => document.getElementById(node.getAttribute('aria-describedby')).textContent),
        /doesn’t report the level it ran/);
    }
    const sheet = page.locator('dialog[open]');
    const include = i => sheet.getByRole('checkbox', { name: 'Include sample-' + i, exact: true });
    for (const id of ['allExperiment', 'allAutomatic']) {
      await page.locator('#' + id).press('Enter');
      const summaries = sheet.locator('.adp-key summary');
      assert.equal(await sheet.locator('.review-route .adp-requested').count(), 5);
      const pair = sheet.getByRole('radiogroup', { name: /^sample-8,/ });
      const radios = pair.getByRole('radio');
      await radios.first().press('ArrowRight');
      for (const i of [8, 14]) {
        await include(i).press('Space');
        const row = sheet.locator('li:has([aria-label="Include sample-' + i + '"])');
        assert.equal(await row.locator('.adp-requested').count(), 1);
        assert.ok(await row.getByRole('radio').first().isDisabled());
        assert.equal(await row.locator('input[type=radio]:enabled').count(), 0);
        assert.match(await row.innerText(), /Custom · Off/);
      }
      assert.match(await sheet.locator('header').innerText(), /13 of 15 included/);
      assert.match(await sheet.locator('#summaryAll').textContent(), id === 'allAutomatic' ? /10 routes waiting · 0 trials running/ : /10 trials start now 3 use Recommend 2 Custom/);
      assert.match(await sheet.locator('#commitAll').innerText(), id === 'allAutomatic' ? /Turn on Automatic/ : /10 trials/);
      if (process.env.SWITCHBOARD_BROWSER_SCREENSHOTS) await page.screenshot({
        path: join(process.env.SWITCHBOARD_BROWSER_SCREENSHOTS, id + '-excluded-' + width + '.png') });
      assert.equal(await summaries.count(), 2);
      assert.match(await pair.evaluate(node => document.getElementById(node.getAttribute('aria-describedby')).textContent),
        /Claude Code doesn’t report/);
      assert.equal(await sheet.getByRole('radiogroup', { name: /^sample-0,/ }).getAttribute('aria-describedby'), null);
      const session = await page.context().newCDPSession(page);
      const { nodes } = await session.send('Accessibility.getFullAXTree');
      const description = label => nodes.find(n => n.role.value === 'radiogroup' && n.name?.value.startsWith(label + ','))?.description?.value;
      assert.match(description('sample-8'), /Claude Code doesn’t report/);
      for (const [i, provider] of [[8, 'Claude Code'], [14, 'Antigravity']]) {
        const checkbox = nodes.find(n => n.role.value === 'checkbox' && n.name?.value === 'Include sample-' + i);
        assert.ok(checkbox.description.value.includes(provider + ' doesn’t report'));
        assert.match(checkbox.description.value, /Custom · Off/);
      }
      assert.equal(description('sample-0'), undefined);
      await session.detach();
      await summaries.first().press('Enter');
      await summaries.last().press('Space');
      assert.equal(await sheet.locator('.adp-key details[open]').count(), 1);
      assert.ok(await sheet.locator('#commitAll').isEnabled());
      assert.ok(await sheet.evaluate(node => node.scrollWidth <= node.clientWidth));
      if (process.env.SWITCHBOARD_BROWSER_SCREENSHOTS) await page.screenshot({
        path: join(process.env.SWITCHBOARD_BROWSER_SCREENSHOTS, id + '-requested-' + width + '.png') });
      await include(8).press('Space');
      assert.ok(await radios.nth(1).isChecked() && await radios.nth(1).isEnabled());
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.activeElement.id), id);
    }
    assert.equal(classes[7].eligibility.reason, 'persistent');
    assert.equal(classes[7].modes.experiment, false);
    assert.equal(classes[0].basis, 'confirmed');
    assert.ok(!existsSync(adaptivePath()));
    // A saved exclusion must stay Custom in either sheet, even after the
    // automatic checks have supplied fresh levels for both providers.
    await page.locator('#allAutomatic').click();
    for (const i of [8, 14]) await include(i).uncheck();
    await sheet.locator('#commitAll').click();
    await sheet.waitFor({ state: 'detached' });
    await page.reload();
    await page.waitForLoadState('networkidle');
    for (const id of ['allExperiment', 'allAutomatic']) {
      await page.locator('#' + id).press('Enter');
      assert.ok(await sheet.locator('#keep').isChecked());
      assert.match(await sheet.locator('#summaryAll').textContent(), id === 'allAutomatic' ? /10 routes waiting · 0 trials running/ : /10 trials start now/);
      assert.equal(await sheet.locator('.review-route .adp-requested').count(), 5);
      for (const i of [8, 14]) assert.ok(!await include(i).isChecked());
      await sheet.locator('#replace').check();
      assert.match(await sheet.locator('#summaryAll').textContent(), id === 'allAutomatic' ? /12 routes waiting/ : /12 trials start now/);
      await sheet.locator('#keep').check();
      assert.equal(await sheet.locator('.trialPair').filter({ has: page.locator('input:enabled') }).count(), 10);
      await include(9).uncheck();
      assert.match(await sheet.locator('.impact').innerText(), /Unconfirmed/);
      await page.keyboard.press('Escape');
    }
    rmSync(adaptivePath());
    await page.context().close();
  }
});

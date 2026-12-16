// Run with node test/run-adaptive-browser.mjs. The parent supplies a disposable home and PATH before imports.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { allClassesConfig, makeCodexHomes, requestedProfile, buildTrial, writeState, facts } from '../adaptive-fixtures.mjs';
import { configPath, saveConfig } from '../../dist/config.js';
import { adaptivePath, readAdaptive } from '../../dist/adaptive-state.js';
import { runClass } from '../../dist/router.js';
import { createUiServer } from '../../dist/ui/server.js';
import { uiAccess } from '../../dist/ui/access.js';
import { uiHeaders } from '../ui-access.mjs';

const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');

test('All classes confirms a single plan, retries only pending IDs and inherits Automatic', async t => {
  assert.ok(process.execArgv.some(arg => arg.endsWith('/go-usage-stub.mjs')), 'use the isolated runner');
  const root = mkdtempSync(join(tmpdir(), 'availability-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = join(root, 'state');
  const config = allClassesConfig();
  config.accounts.find(account => account.id === 'one').home = 'one-signed-out';
  config.classes[0].name = 'compose';
  config.classes[8].name = 'triage';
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
  // Interrupt only the two specified stop writes, after the journal is durable.
  const rename = fs.renameSync;
  let failStops = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (failStops && to === adaptivePath()) {
      const before = readAdaptive().classes;
      const next = JSON.parse(readFileSync(from, 'utf8')).classes;
      if (['compose', 'triage'].some(key => before[key]?.source.kind === 'pending' && next[key].mode === 'off')) {
        throw new Error('Simulated storage failure');
      }
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  for (const width of [1280, 375]) {
    saveConfig(config);
    rmSync(adaptivePath(), { force: true });
    const page = await browser.newPage({ viewport: { width, height: width === 375 ? 812 : 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(8000);
    const [name, value] = headers.Cookie.split('=');
    await page.context().addCookies([{ name, value, url }]);
    await page.addInitScript(proof => localStorage.setItem('switchboard-browser-proof', proof), headers['Switchboard-Browser-Proof']);
    const shot = async (key, target = page) => {
      const dir = process.env.SWITCHBOARD_BROWSER_SCREENSHOTS;
      if (dir) await target.screenshot({ path: join(dir, key + '-' + width + '.png') });
    };
    const rows = page.locator('#class-list .cl');
    const compose = rows.first();
    const back = async () => { if (width === 375) await page.locator('#back-classes').click(); };
    const confirm = async () => {
      await page.locator('#commitAll').click();
      await page.locator('#commitAll').waitFor({ state: 'detached' });
    };
    const focus = id => page.waitForFunction(id => document.activeElement.id === id, id);
    const expectText = (selector, text) => page.locator(selector).filter({ hasText: text }).first().waitFor();
    const open = async () => {
      await page.goto(url);
      await page.waitForLoadState('networkidle');
      if (width === 375 && await page.locator('#back-classes').isVisible()) await back();
    };
    await open();
    const trialHelp = 'Experiment and Automatic wait until Codex confirms which level each job ran.';
    assert.equal(await page.locator('.ws').getByText(trialHelp, { exact: true }).count(), 0);
    await page.locator('#allExperiment').press('Enter');
    await focus('sheetTitle');
    assert.equal(await page.locator('dialog[open] .adp-key').count(), 0);
    assert.equal(await page.locator('[aria-label="Trials"] li').count(), 7);
    assert.equal(await page.locator('[aria-label="Recommend"] li').count(), 8);
    await expectText('#summaryAll', '7 classes start a trial. 8 use Recommend.');
    await expectText('.cause', 'Couldn’t check models · Not signed in');
    const options = page.locator('input[name=pair0]');
    assert.ok(await options.first().isChecked());
    await options.first().press('ArrowRight');
    assert.ok(await options.last().isChecked());
    assert.equal(await page.locator('.trialPair .pin').first().innerText(), 'Medium · saved');
    assert.ok(await page.locator('dialog,.sheetBody').evaluateAll(nodes => nodes.every(n => n.scrollWidth <= n.clientWidth)));
    await shot('all-classes');
    await page.keyboard.press('Escape');
    await focus('allExperiment');
    assert.ok(!existsSync(adaptivePath()));
    await page.locator('#allExperiment').click();
    await confirm();
    await expectText('#availability', '7 Experiment');
    await expectText('#availability', '8 Recommend');
    assert.equal(readAdaptive().classes.compose.trial.candidate, 'low');
    const trial = buildTrial({ config, saved: 'medium', candidate: 'low', seconds: { low: 80, medium: 100 },
      runPatch: () => ({ className: 'compose' }), catalog: facts(undefined, ['low','medium','high','xhigh','max']),
      classState: { source: { kind: 'follows' } } });
    const file = readAdaptive();
    file.classes.compose = trial.file.classes.coding;
    file.evidence = trial.file.evidence;
    writeState(process.env.XDG_STATE_HOME, trial.runs, file);
    await page.reload();
    await page.waitForLoadState('networkidle');
    if (width === 375 && await page.locator('#back-classes').isVisible()) await back();
    await page.locator('#allAutomatic').click();
    await expectText('#summaryAll', 'compose runs Low next.');
    await confirm();
    await expectText('#class-select-0', 'Low runs next');
    const automatic = readAdaptive();
    for (const branch of ['retry', 'individual', 'keep']) {
      if (branch !== 'retry') {
        writeState(process.env.XDG_STATE_HOME, trial.runs, automatic);
        await page.reload();
        await page.waitForLoadState('networkidle');
        if (width === 375 && await page.locator('#back-classes').isVisible()) await back();
      }
      await page.locator('#stopAll').click();
      await focus('cancelAll');
      failStops = true;
      await confirm();
      await focus('tryStop');
      failStops = false;
      await expectText('#stopStatus', '2 still on');
      await expectText('#availability', '13 Off');
      const ids = ['compose', 'triage'].map(key => readAdaptive().classes[key].source.id);
      assert.equal(new Set(ids).size, 2);
      await page.locator('#allOff').click();
      await page.keyboard.press('Escape');
      assert.deepEqual(['compose', 'triage'].map(key => readAdaptive().classes[key].source.id), ids);
      if (branch === 'individual') {
        for (const i of [8, 0]) {
          await rows.nth(i).click();
          await page.locator('#adaptive-stop').click();
          await expectText('#adaptive-panel', 'Adaptive Thinking is off.');
          await back();
          await expectText('#availability', i ? '14 Off' : '15 Off');
        }
        assert.equal(await page.locator('#tryStop').count(), 0);
        continue;
      }
      await compose.click();
      await expectText('#adaptive-panel', 'Stop & revert all didn’t finish here.');
      await expectText('#adaptive-undo-help', 'Undo goes back to Medium for compose and marks it Custom, so Automatic leaves it alone.');
      if (branch === 'retry') {
        await page.locator('#adaptive-undo').click();
        await expectText('#adaptive-panel', 'You set this class yourself.');
        await back();
      } else {
        await page.locator('#adaptive-results').click();
        await page.getByRole('button', { name: 'Undo for compose' }).click();
        await expectText('.events', 'You chose Undo · Now Custom');
        await page.locator('#tab-classes').click();
        await back();
      }
      await expectText('#stopStatus', '1 still on · 1 Custom');
      assert.equal(await rows.getByText('Still on', { exact: true }).count(), 1);
      await expectText('#class-select-8', 'Still on');
      await expectText('#class-select-0', 'Medium runs next');
      await shot('stop-recovery');
      if (branch === 'retry') {
        const retries = [];
        page.on('request', req => {
          if (req.url().endsWith('/api/adaptive/all') && req.postDataJSON()?.action === 'retry') retries.push(req.postDataJSON().id);
        });
        await page.locator('#tryStop').click();
        await expectText('#availability', '14 Off');
        assert.deepEqual(retries, [ids[1]]);
        assert.equal(await page.locator('#tryStop').count(), 0);
        assert.equal(readAdaptive().classes.compose.source.kind, 'custom');
        assert.deepEqual(readFileSync(configPath()), before);
      } else {
        await page.locator('#allAutomatic').click();
        await expectText('#summaryAll', '6 classes start a trial. 8 use Recommend.');
        assert.ok(await page.locator('#keep').isChecked());
        await page.locator('#replace').check();
        await expectText('#summaryAll', '7 classes start a trial.');
        await page.locator('#keep').check();
        await confirm();
        await expectText('#availability', 'Automatic · 1 Custom');
        assert.equal(await page.locator('#tryStop').count(), 0);
        await expectText('#class-select-8', 'Recommend');
        await compose.click();
        await page.locator('#class-actions').click();
        await page.getByText('Duplicate', { exact: true }).click();
        await page.locator('#class-name').fill('draft-16');
        await page.locator('#save-config').click();
        await page.waitForLoadState('networkidle');
        await expectText('#announcer', 'draft-16 saved. It follows All classes, so its trial starts with the next eligible job.');
        assert.ok(await page.locator('#toast').evaluate(node => {
          const bounds = node.getBoundingClientRect();
          return bounds.left >= 0 && bounds.right <= innerWidth && node.scrollWidth <= node.clientWidth;
        }), 'save notice fits the viewport');
        await back();
        await expectText('#class-select-1', 'Medium vs Low, then Automatic');
        await expectText('#class-select-0', 'Medium runs next');
        await page.evaluate(() => window.scrollTo(0, 0));
        await shot('inherited');
        await rows.nth(1).click();
        await expectText('#adaptive-panel', 'Each eligible job runs once. When the trial picks a winner, draft-16 switches to it.');
        const progress = page.locator('#adaptive-panel .adp-prog');
        await expectText('#adaptive-panel .adp-prog', 'Ends ');
        if (width === 375) assert.ok(await progress.evaluate(node => {
          const bar = node.querySelector('progress').getBoundingClientRect();
          return bar.width === node.clientWidth && bar.width === 283 && bar.height === 12 &&
            bar.top >= node.querySelector('span').getBoundingClientRect().bottom;
        }));
        await page.locator('#adaptive-panel summary').filter({ hasText: 'Trial rules' }).press('Enter');
        await expectText('#adaptive-panel details[open]', 'Random order within each pair');
        if (process.env.SWITCHBOARD_BROWSER_SCREENSHOTS) await page.locator('#toast').waitFor({ state: 'hidden' });
        await shot('trial-rules', page.locator('#adaptive-panel'));
        await back();
      }
    }
    // No eligible trials, then an entirely Custom list. The selected mode remains
    // actionable as a default, and single-class copy never announces a zero.
    const single = structuredClone(config);
    single.classes = [single.classes[0]];
    single.classes[0].routes[0].effort = 'persistent';
    saveConfig(single);
    rmSync(adaptivePath(), { force: true });
    await page.reload();
    await page.waitForLoadState('networkidle');
    if (width === 375 && await page.locator('#back-classes').isVisible()) await back();
    await page.locator('#allExperiment').click();
    await expectText('#commitAll', 'Set All classes to Experiment');
    assert.doesNotMatch(await page.locator('#summaryAll').innerText(), /\b0\b/);
    await confirm();
    await expectText('#announcer', 'All classes set to Experiment. 1 class uses Recommend until it can run a trial.');
    await compose.click();
    await expectText('#adaptive-panel', 'Suggests a level from past runs until this class can run a trial.');
    await page.locator('#adaptive-stop').click();
    await expectText('#adaptive-panel', 'You set this class yourself.');
    await back();
    await expectText('#availability', 'Experiment · 1 Custom');
    await page.locator('#allOff').click();
    await expectText('#commitAll', 'Set All classes to Off');
    await expectText('#summaryAll', 'No classes change. compose is Custom and keeps its setting.');
    await confirm();
    await expectText('#announcer', 'All classes set to Off. No classes changed. New classes follow it.');
    await page.locator('#allRecommend').click();
    await page.locator('#replace').check();
    await confirm();
    await expectText('#announcer', 'compose uses Recommend.');
    await page.locator('#stopAll').click();
    await expectText('#sheetTitle', 'Stop compose?');
    await confirm();
    await expectText('#announcer', 'Adaptive Thinking is off for compose. Persistent runs next.');

    // Without execution confirmation, the reason stays visible even when mode counts replace the tally.
    const unconfirmed = structuredClone(config);
    unconfirmed.accounts[0].home = 'adaptive-unconfirmed';
    saveConfig(unconfirmed);
    makeCodexHomes(process.env.XDG_CONFIG_HOME, unconfirmed);
    rmSync(adaptivePath(), { force: true });
    await open();
    await expectText('#availability', 'No class can run an experiment yet.');
    await expectText('#class-select-1', 'gpt-6.2-sol doesn’t list Max');
    for (const mode of ['Off', 'Recommend']) {
      if (mode === 'Recommend') {
        await page.locator('#allRecommend').press('Enter');
        await confirm();
        await expectText('#availability', '15 Recommend');
      }
      const reason = page.locator('.ws .adp-fine').filter({ hasText: trialHelp });
      assert.ok(await reason.isVisible());
      for (const target of ['Experiment', 'Automatic']) {
        const button = page.locator('#all' + target);
        assert.ok(await button.isDisabled());
        assert.equal(await button.getAttribute('title'), trialHelp);
        const help = await button.getAttribute('aria-describedby');
        assert.equal(await page.locator('#' + help).textContent(), trialHelp);
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.evaluate(() => window.scrollTo(0, 0));
      await shot('production-' + mode);
    }
    await rows.nth(1).click();
    await expectText('#adaptive-panel', 'Codex’s model list doesn’t include Max for gpt-6.2-sol. Save a level it lists to compare.');
    await back();
    await compose.click();
    await expectText('#adaptive-eligibility', 'Experiment · Codex isn’t confirming which model and level ran');
    assert.equal(await page.locator('#adaptive-mode-experiment').count(), 0);
    await shot('production-panel', page.locator('#adaptive-panel'));

    // Finish discovery on either footer button. A locator press would refocus a replaced button.
    for (const [profile, mode, target] of [
      [config, 'Recommend', 'Discard'], [config, 'Recommend', 'Save'],
      [config, 'Automatic', 'Discard'], [config, 'Automatic', 'Save'],
      [unconfirmed, 'Recommend', 'Discard'],
    ]) {
      saveConfig(profile);
      rmSync(adaptivePath(), { force: true });
      await open();
      if (profile === unconfirmed) assert.ok(await page.locator('#allAutomatic').isDisabled());
      await page.locator('#all' + mode).press('Enter');
      await confirm();
      await compose.click();
      const discovery = Promise.withResolvers();
      await page.route('**/api/discover', async route => {
        await discovery.promise;
        await route.continue();
      }, { times: 1 });
      await page.locator('#route-0-summary').press('Enter');
      await page.locator('#route-0-effort-high').press('Space');
      const focused = page.locator('#savebar button:focus').filter({ hasText: target });
      for (let i = 0; i < 30 && !await focused.count(); i++) await page.keyboard.press('Tab');
      assert.equal(await focused.count(), 1, 'Tab reaches ' + target);
      assert.ok(await page.locator('#route-0-scan').isDisabled());
      discovery.resolve();
      await page.locator('#route-0-scan:enabled').waitFor({ state: 'attached' });
      assert.equal(await focused.count(), 1, mode + ' retains ' + target + ' focus at ' + width);
      if (profile === unconfirmed) await shot('discard-focus');
      if (target === 'Discard') await page.keyboard.press('Tab');
      assert.equal(await page.locator('#save-config:enabled:focus').count(), 1);
      if (profile === unconfirmed) await shot('save-focus');
      const puts = [];
      const record = req => {
        if (req.url() === url + '/api/config' && req.method() === 'PUT') puts.push(req);
      };
      page.on('request', record);
      await page.keyboard.press('Enter');
      await page.locator('#savebar').waitFor({ state: 'hidden' });
      page.off('request', record);
      assert.equal(puts.length, 1);
      assert.equal((await puts[0].response()).status(), 200);
      assert.equal(JSON.parse(readFileSync(configPath())).classes[0].routes[0].effort, 'high');
      await open();
      await expectText('#class-select-0 .sub', '· High saved');
    }
    assert.deepEqual(errors, []);
    await page.context().close();
  }
});

test('Automatic enrolls a newly eligible requested class once and preserves Custom and existing trials', async t => {
  const root = mkdtempSync(join(tmpdir(), 'requested-all-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = join(root, 'state');
  const config = requestedProfile(process.env.XDG_CONFIG_HOME);
  saveConfig(config);
  const secret = 'd'.repeat(64);
  const { server } = createUiServer({ secret, latest: async () => undefined });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(url, uiAccess(secret).connectKey);
  const get = async path => (await fetch(url + '/api/' + path, { headers })).json();
  const put = async (path, data) => assert.equal((await fetch(url + '/api/' + path, {
    headers: { ...headers, 'Content-Type': 'application/json' }, method: 'PUT', body: JSON.stringify(data),
  })).status, 200);
  await get('models?account=codex');
  await get('doctor');
  const custom = await get('adaptive?class=sample-9');
  await put('adaptive', { class: custom.class, revision: custom.revision, configRevision: custom.configRevision,
    action: 'mode', mode: 'recommend' });
  const { revision } = await get('adaptive/availability');
  await put('adaptive/all', { mode: 'automatic', keep: true, revision, pairs: {}, confirm: true });
  const existing = readAdaptive().classes['sample-0'].trial.id;
  const job = name => runClass(name, { cwd: root, platform: 'cli', prompt: 'fixture' });
  const first = await job('sample-8');
  const second = await job('sample-8');
  assert.equal(first.log.attempts[0].adaptive.basis, 'requested');
  assert.equal(first.log.trial, second.log.trial);
  assert.equal((await job('sample-9')).log.attempts[0].adaptive, undefined);
  assert.equal(readAdaptive().classes['sample-0'].trial.id, existing);
});

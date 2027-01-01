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
  // This matrix counts classes with one route. The fallback suite covers mixed eligibility.
  for (const cls of config.classes) cls.routes.length = 1;
  config.accounts.find(account => account.id === 'one').home = 'one-signed-out';
  config.classes[0].name = 'compose';
  config.classes[8].name = 'triage';
  saveConfig(config);
  makeCodexHomes(process.env.XDG_CONFIG_HOME, config);
  const before = readFileSync(configPath());
  // A signed-out catalog retries after one minute, changing the snapshot
  // mid-selection on slower runs. Drive stale revisions explicitly below.
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const secret = 'a'.repeat(64);
  const { server } = createUiServer({ secret, latest: async () => undefined });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(url, uiAccess(secret).connectKey);
  const browser = await chromium.launch({ executablePath: process.env.SWITCHBOARD_BROWSER_EXECUTABLE || undefined });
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
    const box = i => page.getByRole('checkbox', { name: 'Include sample-' + i, exact: true });
    const bulk = name => page.getByRole('button', { name, exact: true });
    const commit = page.locator('#commitAll');
    const fit = async () => assert.ok(await page.locator('dialog,.sheetBody,dialog footer').evaluateAll(nodes =>
      nodes.every(n => n.scrollWidth <= n.clientWidth)));
    const writes = [];
    const recordWrite = req => {
      if (req.url() === url + '/api/adaptive/all' && req.method() === 'PUT') writes.push(req.postDataJSON());
    };
    page.on('request', recordWrite);
    const sample = allClassesConfig();
    sample.accounts.find(account => account.id === 'one').home = 'one-signed-out';
    // A blocked primary and a waiting fallback share one exclusion mode.
    saveConfig({ ...sample, classes: [sample.classes[8], sample.classes[0]] });
    await open();
    await page.locator('#allAutomatic').click();
    await confirm();
    await open();
    await page.locator('#allAutomatic').click();
    await box(8).uncheck();
    await page.locator('#deltaAll').press('Enter');
    const fallback = page.locator('.impact li').filter({ hasText: 'sample-8 · Route 2' });
    assert.match(await fallback.innerText(), /Custom · Recommend/);
    await fallback.scrollIntoViewIfNeeded();
    await fit();
    await shot('exclude-fallback');
    await confirm();
    await open();
    const excluded = readAdaptive().classes['sample-8'];
    assert.deepEqual([excluded.configuredMode, excluded.mode, excluded.fallbacks[1].mode],
      ['recommend', 'recommend', 'recommend']);
    assert.equal(excluded.fallbacks[1].trial, undefined);

    // The remaining matrix counts classes with one route.
    for (const cls of sample.classes) cls.routes.length = 1;
    saveConfig(sample);
    for (const mode of ['Automatic', 'Experiment']) for (const prior of ['Off', 'Recommend']) {
      rmSync(adaptivePath(), { force: true });
      await open();
      if (prior === 'Recommend') {
        await page.locator('#allRecommend').click();
        await confirm();
        await expectText('#availability', '15 Recommend');
      }
      writes.length = 0;
      const trigger = '#all' + mode;
      assert.equal(await page.locator('#helpExperiment').textContent(),
        'Starts trials on the classes you include. You decide what to apply.');
      await page.locator(trigger).press('Enter');
      await focus('sheetTitle');
      if (mode === 'Automatic') {
        await expectText('#introAll', 'Switchboard chooses unless you pin a pair.');
        await expectText('#summaryAll', '7 routes waiting · 0 trials running');
        await bulk('Exclude all, Automatic preview').press('Enter');
        assert.ok(await commit.isDisabled());
        await bulk('Include all, Automatic preview').press('Space');
        const pins = page.locator('input[name=pair0]');
        assert.equal(await pins.first().inputValue(), '');
        await pins.first().press('ArrowRight');
        for (const i of [1, 2, 7]) await box(i).press('Space');
        await expectText('#summaryAll', '5 routes waiting · 0 trials running');
        await fit();
        await shot(mode + '-selection');
        await confirm();
        assert.deepEqual(writes.map(w => w.pairs), [{ 'sample-0': 'low' }]);
        assert.equal(readAdaptive().classes['sample-0'].cycle.pin, 'low');
        assert.ok(Object.values(readAdaptive().classes).every(r => !r.trial));
        await open();
        await page.locator(trigger).click();
        await expectText('#summaryAll', '5 routes waiting · 0 trials running');
        await expectText('dialog li', 'Pinned to Low vs Medium');
        for (const i of [1, 2, 7]) assert.ok(!await box(i).isChecked());
        await page.keyboard.press('Escape');
        continue;
      }
      await expectText('#introAll', 'start a trial as soon as they can, without another confirmation.');
      await expectText('#sheetTitle', 'Choose classes for ' + mode);
      await expectText('#summaryAll', '7 trials start now 8 use Recommend');
      await expectText('dialog header', '15 of 15 included');
      const actions = await page.locator('.sheet .groupActions').first().getByRole('button').evaluateAll(nodes =>
        nodes.map(n => n.getBoundingClientRect().top));
      assert.equal(actions[0], actions[1]);
      await page.keyboard.press('Shift+Tab');
      await focus('commitAll');
      await page.keyboard.press('Tab');
      assert.ok(await page.locator('.sheetBody:focus').count());
      await page.keyboard.press('Tab');
      assert.ok(await bulk('Include all, Trials').evaluate(n => n === document.activeElement));
      await page.locator('dialog [role=status][aria-live=polite][aria-atomic=true]').evaluate(n => {
        window.updates = [];
        new MutationObserver(() => window.updates.push(n.textContent)).observe(n, { childList: true, subtree: true });
      });
      const draft = page.getByRole('radiogroup', { name: /sample-2, .*High saved/ }).getByRole('radio');
      await draft.first().press('ArrowRight');
      assert.ok(await draft.last().isChecked());
      await box(2).press('Space');
      assert.ok(await draft.last().isDisabled());
      await box(2).press('Space');
      assert.ok(await draft.last().isChecked() && await draft.last().isEnabled());
      await bulk('Exclude all, Trials').press('Enter');
      await expectText('#summaryAll', 'No trial starts now.');
      await expectText('#commitAll', 'Set All classes to ' + mode);
      assert.ok(await commit.isEnabled());
      assert.equal(await page.locator('dialog input[type=checkbox]:checked').count(), 8);
      await bulk('Exclude all, Recommend').press('Space');
      await expectText('#summaryAll', 'Include at least one class.');
      assert.ok(await commit.isDisabled());
      await page.keyboard.press('Enter');
      assert.equal(writes.length, 0);
      await bulk('Include all, Trials').press('Enter');
      await bulk('Include all, Recommend').press('Enter');
      for (const i of [1, 2, 7]) {
        const input = box(i);
        await input.focus();
        const scroll = await page.locator('.sheetBody').evaluate(n => n.scrollTop);
        await page.keyboard.press('Space');
        assert.ok(await input.evaluate(n => document.activeElement === n));
        assert.equal(await page.locator('.sheetBody').evaluate(n => n.scrollTop), scroll);
        await expectText('dialog li:has([aria-label="Include sample-' + i + '"])', 'Custom · ' + prior);
      }
      const updates = await page.evaluate(() => window.updates);
      assert.equal(updates.length, 9, updates.join(' / '));
      assert.equal(updates.at(-1), '12 of 15 included. 5 trials start now. 7 use Recommend. 3 Custom. Changes · 8.');
      assert.equal(await page.locator('dialog input[type=checkbox]').count(), 15);
      await expectText('dialog header', '12 of 15 included');
      await expectText('dialog h3', 'Trials · 5');
      await expectText('dialog h3', 'Recommend · 7');
      await expectText('#commitAll', 'Experiment · Start 5 trials');
      await fit();
      if (prior === 'Off') {
        await shot(mode + '-waiting');
        await page.locator('.sheetBody').evaluate(n => n.scrollTop = 0);
        await shot(mode + '-selection');
      }
      await confirm();
      await expectText('#announcer', '5 trials started. 7 routes use Recommend');
      await focus('all' + mode);
      assert.equal(writes.length, 1);
      assert.deepEqual(writes[0].included, sample.classes.filter((_, i) => ![1, 2, 7].includes(i)).map(c => c.name));
      assert.deepEqual(Object.keys(writes[0].pairs), [0, 3, 4, 5, 6].map(i => 'sample-' + i));
      assert.equal(writes[0].keep, true);
      const other = 'Automatic';
      for (const target of [mode, other]) {
        await open();
        await page.locator('#all' + target).click();
        if (target === 'Automatic') {
          await expectText('#summaryAll', '0 routes waiting · 5 trials running');
          await confirm();
          await expectText('#announcer', 'Automatic is on.');
          await expectText('#availability', 'Automatic · 3 Custom');
          assert.equal(writes.at(-1).keep, true);
          continue;
        }
        await expectText('dialog h3', 'Existing trials · 5');
        await expectText('dialog h3', 'Recommend · 7');
        await expectText('dialog h3', 'Currently Custom · 3');
        await expectText('#summaryAll', '5 existing trials 3 Custom');
        for (const i of [1, 2, 7]) {
          assert.ok(!await box(i).isChecked());
          await expectText('dialog li:has([aria-label="Include sample-' + i + '"])', 'Custom · ' + prior);
        }
        if (target === mode) {
          await box(0).press('Space');
          assert.equal(await page.locator('li:has([aria-label="Include sample-0"]) .cause').innerText(), 'Trial ends');
          await expectText('#deltaAll', 'Changes · 1');
          await page.locator('#deltaAll').press('Enter');
          await focus('changesAll');
          await expectText('.impact', 'Trial ends · Custom Off');
          await fit();
          if (prior === 'Off') await shot(mode + '-changes');
          await page.keyboard.press('Escape');
          await focus('all' + mode);
          assert.equal(writes.length, 1);
        }
      }
      await open();
      await page.locator('#all' + other).click();
      await box(1).press('Space');
      await expectText('#mixedAll', 'Mixed · 1 of 3 included');
      assert.equal(await page.locator('.choices :checked').count(), 0);
      await expectText('#commitAll', 'Turn on Automatic');
      await expectText('dialog li', 'Custom → All classes');
      await confirm();
      assert.equal(writes.at(-1).keep, false);
      await expectText('#availability', other + ' · 2 Custom');
      await page.locator('#all' + other).click();
      await page.locator('#replace').check();
      await expectText('dialog header', '15 of 15 included');
      await confirm();
      await expectText('#availability', '15 ' + other);
      assert.ok(Object.values(readAdaptive().classes).every(r => r.source.kind === 'follows'));
    }

    rmSync(adaptivePath(), { force: true });
    await open();
    await page.locator('#allAutomatic').click();
    await box(2).press('Space');
    await page.locator('#cancelAll').click();
    await focus('allAutomatic');
    assert.ok(!existsSync(adaptivePath()));
    await page.locator('#allAutomatic').click();
    await box(1).press('Space');
    await page.locator('input[name=pair0]').first().press('ArrowRight');
    const reject = status => page.route('**/api/adaptive/all', route =>
      route.fulfill({ status, json: { error: 'Selection rejected' } }), { times: 1 });
    const saving = Promise.withResolvers();
    await page.route('**/api/adaptive/all', async route => {
      await saving.promise;
      await route.fulfill({ status: 400, json: {} });
    }, { times: 1 });
    writes.length = 0;
    await commit.click();
    await expectText('#commitAll', 'Saving…');
    assert.ok(await commit.isDisabled());
    await page.keyboard.press('Enter');
    saving.resolve();
    await expectText('#sheetError', 'Nothing was saved. Check the selected classes and levels, then try again.');
    assert.equal(writes.length, 1);
    const loading = Promise.withResolvers();
    await reject(409);
    await page.route('**/api/adaptive/availability', async route => {
      await loading.promise;
      await route.continue();
    }, { times: 1 });
    await commit.click();
    await expectText('#commitAll', 'Loading classes…');
    assert.ok(await commit.isDisabled());
    loading.resolve();
    await expectText('#sheetError', 'Classes changed, so nothing was saved. Review the updated list and confirm again.');
    await focus('sheetTitle');
    assert.ok(await box(1).isChecked() && await page.locator('input[name=pair0]').first().isChecked());
    await reject(409);
    await page.route('**/api/adaptive/availability', route => route.fulfill({ status: 500, json: {} }), { times: 1 });
    await commit.click();
    await expectText('#sheetError', 'Classes changed, so nothing was saved. Close and reopen to try again.');
    assert.ok(await commit.isDisabled());
    assert.ok(!existsSync(adaptivePath()));
    await page.keyboard.press('Escape');
    await open();
    await page.locator('#allExperiment').click();
    await reject(409);
    await page.route('**/api/adaptive/availability', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), classes: [], trials: false } });
    }, { times: 1 });
    await commit.click();
    await expectText('#summaryAll', 'No classes to include.');
    assert.ok(await commit.isDisabled());
    await page.keyboard.press('Escape');
    page.off('request', recordWrite);
    saveConfig(config);
    await open();
    const trialHelp = 'Experiment waits until Codex confirms which level each job ran.';
    assert.equal(await page.locator('.ws').getByText(trialHelp, { exact: true }).count(), 0);
    await page.locator('#allExperiment').press('Enter');
    await focus('sheetTitle');
    assert.equal(await page.locator('dialog[open] .adp-key').count(), 0);
    assert.equal(await page.locator('[aria-label="Trials"] li').count(), 7);
    assert.equal(await page.locator('[aria-label="Recommend"] li').count(), 8);
    await expectText('#summaryAll', '7 trials start now 8 use Recommend');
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
    await expectText('#availability', '15 Experiment');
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
    await expectText('.impact', 'Medium → Low');
    await page.locator('#deltaAll').press('Enter');
    await focus('changesAll');
    await confirm();
    await expectText('#class-select-0', 'Low runs next');
    const automatic = readAdaptive();
    await page.locator('#allAutomatic').click();
    await page.getByRole('checkbox', { name: 'Include compose' }).uncheck();
    assert.equal(await page.locator('li:has([aria-label="Include compose"]) .cause').innerText(), 'Revert · Low → Medium');
    await expectText('.impact', 'Revert · Low → Medium · Custom Off');
    await confirm();
    await expectText('#availability', 'Automatic · 1 Custom');
    const reverted = readAdaptive();
    assert.equal(reverted.classes.compose.mode, 'off');
    assert.equal(reverted.classes.compose.applied, undefined);
    assert.equal(reverted.changes[0].reason, 'stop');
    writeState(process.env.XDG_STATE_HOME, trial.runs, automatic);
    await open();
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
      await expectText('#adaptive-undo-help', 'Undo restores Medium and excludes route 1 until you include it again.');
      if (branch === 'retry') {
        await page.locator('#adaptive-undo').click();
        await expectText('#adaptive-panel', 'You set this class yourself.');
        await back();
      } else {
        await page.locator('#adaptive-results').click();
        await page.getByRole('button', { name: 'Undo for compose' }).click();
        await expectText('.events', 'You chose Undo');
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
        await expectText('#summaryAll', '6 routes waiting');
        assert.ok(await page.locator('#keep').isChecked());
        await page.locator('#replace').check();
        await expectText('#summaryAll', '6 routes waiting');
        await page.locator('#keep').check();
        await confirm();
        await expectText('#availability', 'Automatic · 1 Custom');
        assert.equal(await page.locator('#tryStop').count(), 0);
        await expectText('#class-select-8', 'Automatic');
        await compose.click();
        await page.locator('#class-actions').click();
        await page.getByText('Duplicate', { exact: true }).click();
        await page.locator('#class-name').fill('draft-16');
        // Race a background refresh against the post-check list and save notice.
        // Until those reads finish the inherited class can still show unknown capacity.
        await page.route('**/api/doctor', async check => {
          const response = await check.fetch();
          const release = Promise.withResolvers();
          let reads = 0;
          await page.route('**/api/adaptive/availability', async request => {
            if (++reads === 2) {
              await page.evaluate(() => adaptive.refreshPaused());
              release.resolve();
            }
            await release.promise;
            await request.continue();
          }, { times: 2 });
          await check.fulfill({ response });
        }, { times: 1 });
        await page.locator('#save-config').click();
        await page.waitForLoadState('networkidle');
        await expectText('#announcer', 'draft-16 saved. It follows All classes, so its trial starts with the next eligible job.');
        assert.ok(await page.locator('#toast').evaluate(node => {
          const bounds = node.getBoundingClientRect();
          return bounds.left >= 0 && bounds.right <= innerWidth && node.scrollWidth <= node.clientWidth;
        }), 'save notice fits the viewport');
        await back();
        await expectText('#class-select-1', 'Waiting for runs');
        await expectText('#class-select-0', 'Medium runs next');
        await page.evaluate(() => window.scrollTo(0, 0));
        await shot('inherited');
        await rows.nth(1).click();
        await expectText('#adaptive-panel', 'Starts on the next eligible job');
        assert.equal(await page.locator('#adaptive-panel .adp-prog').count(), 0);
        await back();
      }
    }
    saveConfig({ ...sample, classes: sample.classes.slice(0, 2) });
    rmSync(adaptivePath(), { force: true });
    await open();
    await page.locator('#allExperiment').click();
    await box(1).uncheck();
    await confirm();
    await expectText('#announcer', '1 trial started. 1 class stays Custom.');
    await page.locator('#allExperiment').click();
    await expectText('#summaryAll', '1 existing trial 1 Custom');
    await confirm();
    await expectText('#announcer', '1 existing trial stays as it is. 1 class stays Custom.');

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
    await expectText('#announcer', 'All classes set to Experiment. 1 route uses Recommend until it can run a trial.');
    await compose.click();
    await expectText('#adaptive-panel', 'All classes · Experiment');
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
      assert.ok(await page.locator('#allAutomatic').isEnabled());
      for (const target of ['Experiment']) {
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
    await expectText('#adaptive-panel', 'Codex isn’t confirming which model and level ran');
    assert.equal(await page.locator('#adaptive-mode-experiment').isDisabled(), true);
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
      if (profile === unconfirmed) assert.ok(await page.locator('#allAutomatic').isEnabled());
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
  assert.equal(readAdaptive().classes['sample-0'].trial, undefined);
  const job = name => runClass(name, { cwd: root, platform: 'cli', prompt: 'fixture' });
  const first = await job('sample-8');
  const second = await job('sample-8');
  assert.equal(first.log.attempts[0].adaptive.basis, 'requested');
  assert.equal(first.log.trial, second.log.trial);
  assert.equal((await job('sample-9')).log.attempts[0].adaptive, undefined);
  assert.equal(readAdaptive().classes['sample-0'].trial, undefined);
});

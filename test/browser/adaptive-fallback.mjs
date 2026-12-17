// Run with the isolated browser harness. No installed providers or user state.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildTrial, makeCodexHomes, operatorConfig, requestedTrial, setupOpus, writeState } from '../adaptive-fixtures.mjs';
import { configPath, saveConfig } from '../../dist/config.js';
import { readAdaptive } from '../../dist/adaptive-state.js';
import { runClass } from '../../dist/router.js';
import { createUiServer } from '../../dist/ui/server.js';
import { uiAccess } from '../../dist/ui/access.js';
import { uiHeaders } from '../ui-access.mjs';

const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');

async function withOperator(t, check) {
  assert.ok(process.execArgv.some(arg => arg.endsWith('/go-usage-stub.mjs')));
  const root = mkdtempSync(join(tmpdir(), 'route-browser-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const browser = await chromium.launch();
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

test('operator keeps one mode, restarts Claude independently and attributes a fallback win to Codex', async t => {
  await withOperator(t, async ({ page, url, root, home, state, config, before, width, view, open, press, capture, errors }) => {
    await page.goto(url);
    await press('allAutomatic');
    assert.equal(await page.locator('dialog input[type=checkbox]').count(), 1);
    await page.getByRole('heading', { name: 'Trials · 1 class', exact: true }).waitFor();
    assert.match(await page.locator('#summaryAll').innerText(), /2 trials start now/);
    await capture('counts', false);
    const controls = page.locator('dialog .review-route');
    assert.equal(await controls.count(), 2);
    await controls.first().getByRole('radio').first().press('ArrowRight');
    assert.ok(await controls.last().getByRole('radio').first().isChecked());
    await controls.first().getByRole('radio').last().press('ArrowLeft');
    assert.ok(await page.locator('dialog[open]').evaluate(n => n.scrollWidth <= n.clientWidth));
    await press('commitAll');
    await page.locator('#commitAll').waitFor({ state: 'detached' });
    await page.goto(url);
    await press('allAutomatic');
    await page.getByRole('heading', { name: 'Existing trials · 1 class', exact: true }).waitFor();
    assert.match(await page.locator('#summaryAll').innerText(), /No trial starts now.*2 existing trials/s);
    assert.equal(await controls.getByRole('radio').count(), 0);
    await capture('repeat', false);
    await page.keyboard.press('Escape');
    const file = readAdaptive();
    const owner = file.classes.operator;
    const { trial, runs } = requestedTrial({ pairs: 20, closed: false, saved: 'high', candidate: 'medium',
      groupOf: i => 'multica|agent-1|small|' + (1 + i % 2) });
    Object.assign(trial, { higher: 'high', model: owner.trial.model, versions: owner.trial.versions,
      catalogRevision: owner.trial.catalogRevision });
    for (const run of runs) {
      run.class = 'operator';
      const a = run.attempts[0];
      const member = a.adaptive.member = 1 + a.adaptive.pair % 2;
      Object.assign(a, { model: trial.model, modelRan: trial.model, account: member === 1 ? 'first' : 'second',
        cliVersion: trial.versions[member - 1], signal: { kind: 'output',
          tokens: a.effortRequested === 'medium' ? 100 : a.adaptive.pair < 7 ? 90 : 127 } });
    }
    owner.trial = trial;
    writeState(state, runs, file);
    await open();
    const reports = page.locator('.adp-route');
    assert.equal(await reports.count(), 2);
    assert.match(await reports.first().innerText(), /Trial invalid[\s\S]*Unconfirmed[\s\S]*13 of 20 pairs. The check required 15/);
    assert.match(await reports.last().innerText(), /Waiting for runs[\s\S]*0\/100 pairs/);
    assert.deepEqual(await page.locator('.adp-modes :checked').evaluateAll(nodes => nodes.map(n => n.value)), ['automatic']);
    assert.equal(await page.locator('#adaptive-apply,#adaptive-resume').count(), 0);
    await capture('after');
    assert.ok(await page.evaluate(() => {
      const ids = Array.from(document.querySelectorAll('[id]'), n => n.id);
      return ids.length === new Set(ids).size;
    }));
    await press('adaptive-restart');
    assert.ok(await page.locator('#adaptive-restart-medium:focus').count());
    assert.ok(await page.locator('#adaptive-restart-start').isDisabled());
    await page.keyboard.press('ArrowRight');
    assert.ok(await page.locator('#adaptive-restart-xhigh').isChecked());
    await press('adaptive-route-1-history', 'Escape');
    assert.ok(await page.locator('#adaptive-route-1-history:focus').count());
    assert.ok(await page.locator('#adaptive-restart-xhigh').isChecked());
    await press('adaptive-restart-start', 'Escape');
    assert.ok(await page.locator('#adaptive-restart:focus').count());
    assert.equal((await view()).trial.id, trial.id);
    await press('adaptive-route-1-history');
    assert.equal(await page.locator('#adaptive-route').inputValue(), '1');
    await page.locator('#adaptive-results').getByText('No comparable past runs yet').first().waitFor();

    // Stop keeps the invalid result. Only the fallback can start without an explicit restart.
    await open();
    for (const mode of ['Automatic', 'Experiment', 'Custom']) {
      await press('adaptive-stop');
      await page.locator('#adaptive-mode-off:checked').waitFor();
      assert.equal(await page.locator('#adaptive-restart').count(), 0);
      if (mode === 'Custom') {
        await press('adaptive-mode-experiment', 'Space');
        await press('adaptive-route-1-choice-medium', 'Space');
        await press('adaptive-start');
        await page.locator('#adaptive-start').waitFor({ state: 'detached' });
      } else {
        await page.goto(url);
        await press('all' + mode);
        const include = page.getByRole('checkbox', { name: 'Include operator' });
        assert.ok(!await include.isChecked());
        await include.press('Space');
        assert.match(await controls.first().innerText(), /Trial invalid · Stays closed · High vs Medium/);
        assert.equal(await controls.first().getByRole('radio').count(), 0);
        assert.match(await controls.last().innerText(), /Start/);
        assert.match(await page.locator('#summaryAll').innerText(), /1 trial starts now/);
        if (mode === 'Automatic') await capture('reinclude', false);
        const save = page.waitForResponse(r => r.url() === url + '/api/adaptive/all' && r.request().method() === 'PUT');
        await press('commitAll');
        const response = await save;
        assert.equal(response.status(), 200);
        const { pairs, routePairs } = response.request().postDataJSON();
        assert.deepEqual(pairs, {});
        assert.deepEqual(routePairs.map(r => [r.class, r.routeIndex, r.candidate]), [['operator', 1, 'medium']]);
        await page.locator('#commitAll').waitFor({ state: 'detached' });
      }
      await open();
      const saved = await view();
      assert.equal(saved.configuredMode, mode === 'Automatic' ? 'automatic' : 'experiment');
      assert.ok(await page.locator('#adaptive-mode-' + saved.configuredMode).isChecked());
      assert.equal(saved.trial.id, trial.id);
      assert.equal(saved.trial.pairs.complete, 20);
      assert.equal(saved.routes[1].next, 'random');
      assert.match(await reports.first().innerText(), /Trial invalid.*Unconfirmed.*13 of 20 pairs.*High runs next/s);
      assert.ok(await page.locator('#adaptive-restart').isEnabled());
    }
    await capture('reenabled');
    await press('adaptive-restart');
    await press('adaptive-restart-medium', 'Space');
    await press('adaptive-restart-start');
    await page.locator('#adaptive-report:focus').waitFor();
    assert.equal((await view()).trial.pairs.complete, 0);

    const backup = owner.fallbacks[1];
    backup.trial.pairs.push({ group: 'multica|agent-1|small', order: ['high', 'medium'], runs: ['r_waiting', null] });
    writeState(state, runs, file);
    await open();
    await reports.last().getByText('1 job', { exact: false }).first().waitFor();
    await press('adaptive-restart');
    await page.keyboard.press('ArrowRight');
    await press('adaptive-restart-start');
    await page.locator('#adaptive-report:focus').waitFor();
    const updated = await view();
    assert.equal(updated.configuredMode, 'automatic');
    assert.equal(updated.trial.pairs.jobs, 0);
    assert.equal(updated.trial.candidate, 'xhigh');
    assert.equal(updated.prior.invalid.wins, 13);
    assert.equal(updated.routes[1].trial.id, backup.trial.id);
    assert.equal(updated.routes[1].trial.pairs.jobs, 1);
    assert.deepEqual(readAdaptive().classes.operator.fallbacks[1], backup);
    owner.source = { kind: 'custom' };
    owner.configuredMode = 'experiment';
    writeState(state, runs, file);
    await open();
    assert.ok(await page.locator('#adaptive-mode-experiment').isChecked());

    // A simulated outage reaches the third attempt on saved route two.
    owner.source = { kind: 'follows' };
    delete owner.configuredMode;
    const built = buildTrial({ saved: 'high', candidate: 'medium', seconds: { high: 100, medium: 80 } });
    backup.trial = { ...built.trial, id: backup.trial.id, catalogRevision: backup.trial.catalogRevision };
    for (const run of built.runs) {
      run.class = 'operator';
      run.trial = run.attempts[0].adaptive.trial = backup.trial.id;
      Object.assign(run.attempts[0], { routeIndex: 1, routeKey: backup.route });
    }
    for (const run of runs) run.run = run.run.replace('seed', 'opus');
    for (const pair of trial.pairs) pair.runs = pair.runs.map(id => id.replace('seed', 'opus'));
    file.evidence = built.file.evidence;
    writeState(state, [...runs, ...built.runs], file);
    setupOpus(home, { outage: true });
    const { log } = await runClass('operator', { cwd: root, platform: 'cli', prompt: 'fixture' });
    assert.deepEqual(log.attempts.map(a => a.routeIndex), [0, 0, 1]);
    await open();
    assert.match(await reports.first().innerText(), /Trial invalid/);
    assert.match(await reports.last().innerText(), /Winner applied/);
    await press('tab-runs');
    await press('run-' + log.run + '-toggle');
    const feedback = page.locator('#run-' + log.run + '-feedback');
    await feedback.getByText(/Attempt 3 · Route 2 · Codex/).waitFor();
    await press('run-' + log.run + '-verdict-worked');
    await feedback.getByText(/Feedback saved/).waitFor();
    await open();
    await press('adaptive-route-1-results');
    assert.equal(await page.locator('#adaptive-route').inputValue(), '1');
    await page.locator('.events .event').filter({ hasText: 'Route 2' }).getByRole('button', { name: /Undo/ }).click();
    await page.locator('.events').getByText(/You chose Undo/).waitFor();
    const undone = await view();
    assert.equal(undone.routes[1].next, 'high');
    assert.equal(undone.trial.invalidReason, 'no_separation');
    assert.deepEqual(readFileSync(configPath()), before);
    assert.deepEqual(errors, []);
    // An edited revision rejects an old form. No second request can reapply it to the refreshed route.
    await open();
    await press('adaptive-restart');
    await page.keyboard.press('Space');
    const stale = readAdaptive();
    stale.classes.operator.revision++;
    writeState(state, [...runs, ...built.runs, log], stale);
    let writes = 0;
    page.on('request', request => { if (request.method() === 'PUT') writes++; });
    const response = page.waitForResponse(r => r.url() === url + '/api/adaptive' && r.request().method() === 'PUT');
    await press('adaptive-restart-start');
    assert.equal((await response).status(), 409);
    await reports.first().getByText(/Review the latest settings/).waitFor();
    assert.equal(writes, 1);
    assert.equal(await page.locator('#adaptive-restart-start').count(), 0);
    assert.equal((await view()).trial.invalidReason, 'no_separation');
    const swap = async () => {
      await press('route-1-menu');
      await page.getByRole('button', { name: 'Move up', exact: true }).press('Enter');
      await page.waitForLoadState('networkidle');
      const save = page.waitForResponse(r => r.url() === url + '/api/config' && r.request().method() === 'PUT');
      await press('save-config');
      assert.equal((await save).status(), 200);
      await open();
    };
    for (const mode of ['Automatic', 'Custom', 'Edit-back']) {
      saveConfig(config);
      writeState(state, [...runs, ...built.runs, log], stale);
      await open();
      await press('adaptive-stop');
      await page.locator('#adaptive-mode-off:checked').waitFor();
      await swap();
      if (mode === 'Edit-back') await swap();
      if (mode === 'Custom') {
        await press('adaptive-mode-experiment', 'Space');
        assert.ok(await page.locator('#adaptive-choice-medium').isChecked());
        assert.ok(await page.locator('#adaptive-route-1-choice-medium').isChecked());
        await capture('custom-pairs');
        await press('adaptive-start');
        await page.locator('#adaptive-start').waitFor({ state: 'detached' });
      } else {
        await page.goto(url);
        await press('allAutomatic');
        await page.getByRole('checkbox', { name: 'Include operator' }).press('Space');
        assert.match(await page.locator('#summaryAll').innerText(), /2 trials start now/);
        await press('commitAll');
        await page.locator('#commitAll').waitFor({ state: 'detached' });
      }
      await open();
      const fresh = await view();
      assert.deepEqual(fresh.routes.map(r => r.trial.provider), mode === 'Edit-back' ? ['claude', 'codex'] : ['codex', 'claude']);
      assert.ok(fresh.routes.every(r => r.trial.pairs.jobs === 0));
      assert.equal(await page.getByRole('button', { name: /Restart trial/ }).count(), 0);
      assert.match(await reports.first().innerText(), /Earlier trial · Claude.*13 of 20 pairs/);
      const rules = reports.first().locator('.adp-rules summary');
      assert.ok((await rules.boundingBox()).height >= (width === 375 ? 44 : 40));
      if (mode === 'Automatic') await capture('swapped');
    }
    assert.deepEqual(errors.filter(text => !text.includes('409 (Conflict)')), []);
  });
});

for (const change of ['remove', 'swap', 're-enroll']) {
  test('Runs keeps feedback on the original Codex job after ' + change, async t => {
    await withOperator(t, async ({ page, url, root, home, get, view, open, press, capture, errors }) => {
      const enroll = async custom => {
        await page.goto(url);
        await press('allAutomatic');
        if (custom) await page.getByRole('checkbox', { name: 'Include operator' }).press('Space');
        await press('commitAll');
        await page.locator('#commitAll').waitFor({ state: 'detached' });
      };
      await enroll(false);
      setupOpus(home, { outage: true });
      const { log } = await runClass('operator', { cwd: root, platform: 'cli', prompt: 'fixture' });
      assert.ok(log.trial);
      const id = 'run-' + log.run;
      const card = page.locator('#' + id + '-feedback');
      const link = card.locator('#' + id + '-results');
      const showRun = async (tab = page) => {
        await tab.goto(url);
        await tab.locator('#tab-runs').press('Enter');
        await tab.locator('#' + id + '-toggle').press('Enter');
        await tab.getByText(/Attempt 3 · Route 2 · Codex/).waitFor();
        await tab.waitForLoadState('networkidle');
      };
      await showRun();
      await link.press('Enter');
      await page.locator('#adaptive-results .adp-trio').waitFor();
      assert.equal(await page.locator('#adaptive-route').inputValue(), '1');
      const original = (await view()).routes[1].trial;
      assert.equal(original.id, log.trial);
      assert.equal(original.pairs.jobs, 1);

      // Leave a working link open while the same saved position gets a fresh trial.
      const other = change === 're-enroll' && await page.context().newPage();
      if (other) {
        await showRun(other);
        await other.locator('#' + id + '-results').waitFor();
      }
      await open();
      if (change !== 'remove') {
        await press('adaptive-stop');
        await page.locator('#adaptive-mode-off:checked').waitFor();
      }
      if (change !== 're-enroll') {
        if (change === 'remove') await press('route-1-remove');
        else {
          await press('route-1-menu');
          await page.getByRole('button', { name: 'Move up', exact: true }).press('Enter');
        }
        const save = page.waitForResponse(r => r.url() === url + '/api/config' && r.request().method() === 'PUT');
        await press('save-config');
        assert.equal((await save).status(), 200);
      }
      setupOpus(home);
      await get('doctor');
      if (change !== 'remove') await enroll(true);
      const after = await view();
      assert.ok(after.routes.every(r => r.trial?.id !== original.id));
      if (change !== 'remove') assert.equal(after.routes[1].trial.pairs.jobs, 0);
      const retired = 'This trial is no longer available.';
      if (other) {
        await other.locator('#' + id + '-results').press('Enter');
        await other.getByText(retired, { exact: true }).and(other.locator(':focus')).waitFor();
        assert.equal(await other.locator('#tab-runs').getAttribute('aria-selected'), 'true');
        await other.close();
      }

      await showRun();
      const unavailable = card.getByText(retired, { exact: true });
      await unavailable.waitFor();
      assert.equal(await link.count(), 0);
      await press(id + '-verdict-worked');
      await card.getByText('Feedback saved.', { exact: true }).waitFor();
      await unavailable.waitFor();
      assert.equal(await page.locator('#announcer').textContent(), 'Feedback saved.');
      const evidence = await get('adaptive/evidence?run=' + log.run);
      assert.deepEqual(evidence.records.map(r => [r.run, r.verdict]), [[log.run, 'worked']]);
      await capture('retired-' + change);
      assert.deepEqual(errors, []);
    });
  });
}

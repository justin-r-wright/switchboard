import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readAdaptive } from '../../dist/adaptive-state.js';
import { runClass } from '../../dist/router.js';
import { fillComparison, writeState } from '../adaptive-fixtures.mjs';
import { withOperator } from './operator.mjs';

async function openEvidence(page, control) {
  await page.locator('#' + control).press('Enter');
  // Analytics draws the cached route first, then replaces the entire panel
  // when run history arrives. Measure and capture only the finished render.
  await page.locator('#adaptive-results').waitFor();
  await page.getByText('Loading run history…', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#retry-analytics').count(), 0);
}

test('Automatic waits for work, persists policies and rejects stale pins', async t => {
  await withOperator(t, async ({ page, open, view, press, state, capture, errors }) => {
    const cards = page.locator('.adp-route');
    const primary = cards.first();
    const fallback = cards.last();
    const writes = [];
    page.on('request', req => { if (req.method() === 'PUT') writes.push(req.postDataJSON()); });
    await open();
    const release = Promise.withResolvers();
    await page.route('**/api/adaptive?class=operator', async route => {
      await release.promise;
      await route.fulfill({ status: 200, json: {} });
    });
    await page.reload();
    await page.locator('#class-select-0').click();
    await page.locator('#adaptive-policy').getByText('Loading results…').waitFor();
    release.resolve();
    await page.locator('#adaptive-policy').getByText('Couldn’t load results.').waitFor();
    await page.unroute('**/api/adaptive?class=operator');
    await press('adaptive-retry');
    await press('adaptive-mode-automatic', 'Space');
    await press('adaptive-confirm-automatic');
    await page.locator('#adaptive-policy').getByText('Automatic is on.', { exact: true }).waitFor();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].evidence, undefined);
    await open();
    const initial = await view();
    assert.equal(initial.configuredMode, 'automatic');
    assert.ok(await page.locator('#adaptive-mode-automatic').isChecked());
    assert.deepEqual(initial.routes.map(r => r.automatic.state), ['waiting', 'waiting']);
    assert.equal(await cards.locator('progress').count(), 0);
    assert.equal(await primary.locator('.adp-requested').count(), 1);
    assert.equal(await fallback.locator('.adp-requested').count(), 0);
    await capture('waiting');
    await press('adaptive-pin');
    assert.ok(await page.locator('#adaptive-policy-save').isDisabled());
    await page.keyboard.press('Escape');
    assert.ok(await page.locator('#adaptive-pin:focus').count());
    await press('adaptive-pin');
    await page.keyboard.press('ArrowRight');
    await capture('pin');
    await press('adaptive-policy-save');
    await page.locator('#adaptive-report:focus').waitFor();
    assert.deepEqual(writes.at(-1).levels, ['high', 'xhigh']);
    assert.ok(writes.at(-1).catalogRevision);
    await open();
    await primary.getByText('Pinned to High vs XHigh').waitFor();
    await press('adaptive-unpin');
    await page.locator('#adaptive-unpin').waitFor({ state: 'detached' });
    await press('adaptive-exclude');
    await press('adaptive-policy-save');
    await page.locator('#adaptive-include').waitFor();
    await open();
    assert.ok((await view()).automatic.excluded);
    assert.deepEqual((await view()).routes[1].automatic, initial.routes[1].automatic);
    await capture('excluded');
    await press('adaptive-include');
    await page.locator('#adaptive-pin').waitFor();
    await press('adaptive-pin');
    await page.keyboard.press('Space');
    const stale = readAdaptive();
    stale.classes.operator.revision++;
    writeState(state, [], stale);
    const count = writes.length;
    await press('adaptive-policy-save');
    await primary.getByText('Settings changed. Review the latest values and try again.').waitFor();
    assert.equal(writes.length, count + 1);
    assert.equal(await page.locator('#adaptive-policy-save').count(), 0);
    assert.equal((await view()).automatic.pinned, null);
    await press('adaptive-stop');
    await page.locator('#adaptive-mode-off:checked').waitFor();
    assert.ok((await view()).routes.every(r => !r.automatic));
    await page.goto(page.url().split('#')[0]);
    await press('allAutomatic');
    await page.getByRole('checkbox', { name: 'Include operator' }).check();
    await page.locator('#summaryAll').getByText('2 routes waiting · 0 trials running').waitFor();
    await capture('bulk', false);
    await press('commitAll');
    await page.locator('#commitAll').waitFor({ state: 'detached' });
    assert.deepEqual(writes.at(-1).pairs, {});
    assert.deepEqual(writes.at(-1).routePairs, []);
    await open();
    assert.ok((await view()).routes.every(r => r.automatic.state === 'waiting' && !r.automatic.pinned && !r.trial));
    await page.goto(page.url().split('#')[0]);
    await press('stopAll');
    await press('commitAll');
    await page.locator('#commitAll').waitFor({ state: 'detached' });
    assert.equal((await view()).configuredMode, 'off');
    assert.deepEqual(errors.filter(e => !e.includes('409')), []);
  });
});

function completeOperator(state, runs, options) {
  const file = readAdaptive();
  const owner = file.classes.operator;
  const batch = fillComparison(owner, options);
  for (const run of batch.runs) {
    run.class = 'operator';
    run.attempts[0].account = 'first';
    run.attempts[0].adaptive.member = 1;
  }
  runs.push(...batch.runs);
  Object.assign(file.evidence, batch.evidence);
  writeState(state, runs, file);
}

test('Automatic keeps the winner separate from the remaining comparison and its result', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await withOperator(t, async ({ page, url, root, home, state, get, view, open, press, capture, errors, width }) => {
    const runs = [];
    const complete = async savings => {
      completeOperator(state, runs, { savings });
      now += 4 * 3600000;
      await get('doctor');
    };
    const dispatch = () => runClass('operator', { cwd: root, platform: 'cli', prompt: 'fixture' });
    const primary = page.locator('.adp-route').first();
    const results = page.locator('#adaptive-results');
    const result = results.locator('.adp-trio div:last-child dd');
    await open();
    await press('adaptive-mode-automatic', 'Space');
    await press('adaptive-confirm-automatic');
    await page.locator('#adaptive-pin').waitFor();
    await dispatch();
    await complete(20);
    assert.equal((await view()).next, 'medium');
    await page.goto(url);
    await press('allAutomatic');
    await page.getByRole('checkbox', { name: 'Include operator' }).check();
    await press('commitAll');
    await page.locator('#allAutomatic:focus').waitFor();
    assert.equal(await page.locator('#announcer').textContent(), 'Automatic is on.');
    assert.equal((await view()).next, 'medium');
    await open();
    assert.match(await primary.innerText(), /Medium won.*High vs XHigh.*Checking the remaining neighbour/s);
    await capture('winner-cooldown');
    now += 86400000;
    await dispatch();
    await open();
    assert.match(await primary.innerText(), /High vs XHigh.*Checking the remaining neighbour/s);
    await openEvidence(page, 'adaptive-results');
    assert.equal(await result.innerText(), 'Trial in progress');
    assert.match(await results.locator('.events').innerText(), /Trial started.*High vs XHigh.*Checking the remaining neighbour/s);
    assert.doesNotMatch(await results.innerText(), /Insufficient evidence|Rechecking the last winner/);
    await capture('follow-up');
    await complete(10);
    await open();
    await openEvidence(page, 'adaptive-results');
    assert.equal(await result.innerText(), 'High held against XHigh');
    assert.equal(await results.locator('.adp-next').innerText(), 'Medium');
    await capture('held');

    // Replay independent ways of retiring the same winner. Read both logs on a fresh page.
    const settled = readAdaptive();
    const restore = () => writeState(state, runs, settled);
    const checkLogs = async (key, why) => {
      await open();
      await openEvidence(page, 'adaptive-history');
      const log = results.locator('.events');
      for (const heading of ['Route history', 'Automatic changes']) {
        await log.getByText(heading).waitFor();
        const reversals = log.locator('.event').filter({ hasText: 'back to High' });
        assert.equal(await reversals.count(), 1);
        assert.equal(await reversals.getByText('Route 1 · back to High · ' + why, { exact: true }).count(), 1);
        assert.ok(await log.evaluate(n => n.scrollWidth <= n.clientWidth));
        const dir = process.env.SWITCHBOARD_BROWSER_SCREENSHOTS;
        const history = heading === 'Route history';
        if (dir) await log.screenshot({ animations: 'disabled',
          path: join(dir, `operator-${key}-${history ? 'history' : 'analytics'}-${width}.png`) });
        if (history) await press('adaptive-results-trial');
      }
    };
    await open();
    await press('adaptive-pin');
    await page.keyboard.press('ArrowRight');
    await press('adaptive-policy-save');
    await primary.getByText('Pinned to High vs XHigh').waitFor();
    await checkLogs('pinned', 'Pinned to High vs XHigh');
    restore();
    await open();
    await press('adaptive-exclude');
    await press('adaptive-policy-save');
    await page.locator('#adaptive-include').waitFor();
    await checkLogs('exclude', 'Route excluded');
    restore();
    await open();
    await press('adaptive-undo');
    await page.locator('#adaptive-include').waitFor();
    await checkLogs('undo', 'You chose Undo');
    restore();
    await open();
    const beforeVersion = await primary.innerText();
    now += 86400000; // Let the server's cached catalog expire before changing the CLI.
    writeFileSync(join(home, 'switchboard', 'first', 'cli-version'), '2.1.349');
    assert.ok((await get('models?account=first')).some(model => model.cliVersion === '2.1.349'));
    await get('doctor');
    await open();
    assert.equal(await primary.innerText(), beforeVersion);
    assert.doesNotMatch(await primary.innerText(), /CLI version changed/);
    assert.deepEqual(readAdaptive().changes, settled.changes);
    settled.changes.unshift({ ...settled.changes.find(e => e.reason === 'winner'), reason: 'cli' });
    restore();
    await checkLogs('version', 'CLI version changed');
    settled.changes.shift();
    restore();
    now += 90 * 86400000;
    await dispatch();
    await checkLogs('age', '90 days since the last test');
    assert.deepEqual(errors, []);
  });
});

async function capturePin(element, key, width) {
  assert.ok(await element.evaluate(n => n.scrollWidth <= n.clientWidth));
  const dir = process.env.SWITCHBOARD_BROWSER_SCREENSHOTS;
  if (dir) await element.screenshot({ animations: 'disabled', path: join(dir, `pin-${key}-${width}.png`) });
}

test('a pin restores saved without adopting the other winner, and only the current win has Undo', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await withOperator(t, async ({ page, open, state, root, press, get, view, width, errors }) => {
    const runs = [];
    const dispatch = () => runClass('operator', { cwd: root, platform: 'cli', prompt: 'fixture' });
    const card = page.locator('.adp-route').first();
    const results = page.locator('#adaptive-results');
    const log = results.locator('.events');
    await open();
    await press('adaptive-mode-automatic', 'Space');
    await press('adaptive-confirm-automatic');
    await page.locator('#adaptive-pin').waitFor();
    for (const [savings, level] of [[20, 'medium'], [30, 'xhigh']]) {
      if (runs.length) now += 86400000;
      await dispatch();
      completeOperator(state, runs, { savings });
      now += 4 * 3600000;
      await get('doctor');
      assert.equal((await view()).next, level);
    }

    // Reapply XHigh at the same instant. The earlier XHigh and Medium rows stay read-only.
    await open();
    await press('adaptive-exclude');
    await press('adaptive-policy-save');
    await press('adaptive-include');
    await card.getByText('XHigh won').waitFor();
    await get('doctor');
    await open();
    await openEvidence(page, 'adaptive-history');
    for (const tab of ['history', 'analytics']) {
      if (tab === 'analytics') await press('adaptive-results-trial');
      const wins = log.locator('.event').filter({ hasText: 'Trial winner' });
      assert.equal(await wins.count(), 3);
      assert.equal(await log.getByRole('button', { name: /Undo/ }).count(), 1);
      assert.equal(await wins.first().getByRole('button', { name: /Undo/ }).count(), 1);
      await capturePin(log, tab, width);
    }

    now += 1000;
    await open();
    await press('adaptive-pin');
    await page.keyboard.press('Space');
    await card.getByText(/Restores High/).waitFor();
    await capturePin(card, 'preview', width);
    await press('adaptive-policy-save');
    await card.getByText('Pinned to Medium vs High').waitFor();
    for (const step of ['accepted', 'reloaded']) {
      if (step === 'reloaded') await open();
      assert.equal(await card.locator('.adp-next').innerText(), 'High');
      assert.equal(await card.locator('.adp-trio div:last-child dd').first().innerText(), 'High vs XHigh');
      assert.match(await card.innerText(), /High vs XHigh · 100\/100 pairs · 200 jobs/);
      assert.equal(await card.getByRole('button', { name: /Undo/ }).count(), 0);
      await capturePin(card, step, width);
    }
    await openEvidence(page, 'adaptive-results');
    assert.equal(await results.locator('.adp-trio div:last-child dd').innerText(), 'XHigh');
    assert.match(await results.innerText(), /XHigh used 30% less time/);
    assert.equal(await results.getByRole('button', { name: /Undo/ }).count(), 0);
    await capturePin(results.locator('section').first(), 'trial', width);
    await capturePin(log, 'retired', width);
    // Saved dispatch has no adaptive override. Inspect the actual --effort sent to the fake CLI.
    const attempt = (await dispatch()).log.attempts[0];
    const requests = readFileSync(join(root, 'claude-requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(requests.at(-1).effort, 'high');
    assert.equal(attempt.adaptive, undefined);
    assert.equal(attempt.effortConfirmed, false);
    assert.equal((await view()).next, 'high');
    assert.deepEqual(errors, []);
  });
});

async function withPin(t, check) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await withOperator(t, async ctx => {
    const { page, open, state, root, press, get, errors } = ctx;
    const runs = [];
    const card = page.locator('.adp-route').first();
    const results = page.locator('#adaptive-results');
    const compare = async options => {
      await runClass('operator', { cwd: root, platform: 'cli', prompt: 'fixture' });
      completeOperator(state, runs, options);
      now += 4 * 3600000;
      await get('doctor');
    };
    await open();
    await press('adaptive-mode-automatic', 'Space');
    await press('adaptive-confirm-automatic');
    await page.locator('#adaptive-pin').waitFor();
    const pin = async (key, pair) => {
      await open();
      await press('adaptive-pin');
      await page.keyboard.press(key);
      await press('adaptive-policy-save');
      await card.getByText('Pinned to ' + pair).waitFor();
    };
    await check({ ...ctx, compare, pin, card, results, advanceDay: () => { now += 86400000; } });
    assert.deepEqual(errors, []);
  });
}

test('pin explains the invalid pair separately from the last winner', async t => {
  await withPin(t, async ({ compare, advanceDay, view, pin, open, page, card, results, width }) => {
    await compare({ pairs: 20, wins: 13 });
    advanceDay();
    await compare({ savings: 30 });
    assert.equal((await view()).next, 'xhigh');
    await pin('Space', 'Medium vs High');
    await open();
    assert.equal((await view()).next, 'high');
    assert.match(await card.innerText(), /Last test\s+High vs XHigh.*High vs XHigh · 100\/100 pairs · 200 jobs/s);
    for (const [key, panel] of [['invalid', card], ['invalid-results', results.locator('section').first()]]) {
      if (panel !== card) await openEvidence(page, 'adaptive-results');
      const text = await panel.innerText();
      // The card's disclosure already says it, so the card drops the reason line. Results still carry it (JRWP-1192).
      if (panel === card) assert.doesNotMatch(text, /showed no clear difference/);
      else assert.match(text, /Medium vs High showed no clear difference\./);
      assert.ok(text.includes('Medium vs High · No clear difference · Keeping High'));
      assert.doesNotMatch(text, /Trial invalid|Invalid/);
      assert.doesNotMatch(text, /Too few comparable runs/);
      await capturePin(panel, key, width);
    }
  });
});

test('pinning a different pair preserves the stopped comparison in both logs', async t => {
  await withPin(t, async ({ compare, view, pin, press, page, open, results, width }) => {
    await compare({ pairs: 8 });
    assert.equal((await view()).trial.pairs.complete, 8);
    await pin('ArrowRight', 'High vs XHigh');
    await press('adaptive-unpin');
    await page.locator('#adaptive-unpin').waitFor({ state: 'detached' });
    await open();
    await openEvidence(page, 'adaptive-history');
    const log = results.locator('.events');
    for (const tab of ['history', 'analytics']) {
      if (tab === 'analytics') await press('adaptive-results-trial');
      await log.getByText(tab === 'history' ? 'Route history' : 'Automatic changes').waitFor();
      const stopped = log.locator('.event').filter({ hasText: 'Trial stopped' });
      assert.equal(await stopped.count(), 1);
      assert.match(await stopped.innerText(), /Medium vs High.*You pinned a different pair\./s);
      await capturePin(log, 'stop-' + tab, width);
    }
  });
});

// Replay the public route projections with a fixed clock and no provider traffic.
test('Automatic separates past evidence, live progress, next dispatch and scheduled checks', async t => {
  await withOperator(t, async ({ page, open, view, press, capture, errors }) => {
    await open();
    await press('adaptive-mode-automatic', 'Space');
    await press('adaptive-confirm-automatic');
    await page.locator('#adaptive-pin').waitFor();
    const snapshot = await view();
    const primary = page.locator('.adp-route').first();
    const at = '2026-12-18T19:00:00Z';
    const reviewAt = '2027-03-18T19:00:00Z';
    const up = ['high', 'xhigh'], down = ['high', 'medium'];
    const previous = { pair: down, outcome: 'invalid' };
    const prior = { saved: 'high', candidate: 'medium', model: 'opus', provider: 'claude', basis: 'requested',
      signalKind: 'output', invalid: { wins: 13, complete: 20, medianLift: .3, p: .13158798217773438 },
      started: '2026-12-01T19:00:00Z', closed: { at } };
    const events = ['trial_stop', 'trial_start'].map((reason, i) => ({ class: 'operator', routeIndex: 0, ...prior,
      pair: down, reason, at: i ? prior.started : at, cause: i ? 'lower' : 'invalid', outcome: i ? undefined : 'invalid' }));
    let projection;
    await page.route('**/api/adaptive?class=operator', route => route.fulfill({ json: projection }));
    const show = async (state, text, auto, next = 'high', extra = {}, key = state) => {
      const card = { ...snapshot.routes[0], automatic: { pinned: null, excluded: false, state, ...auto },
        changes: events, next, candidate: auto.pair?.[1], ...extra };
      projection = { ...snapshot, ...card, routes: [card, snapshot.routes[1]] };
      await open();
      assert.match(await primary.innerText(), text);
      assert.equal(await page.locator('#adaptive-restart,#adaptive-apply,#adaptive-start').count(), 0);
      assert.ok(await primary.evaluate(n => n.scrollWidth <= n.clientWidth));
      await capture(key);
    };
    await show('queued', /Waiting for another trial on this account/, { pair: up, reason: 'history' }, 'high', {}, 'queued-unnamed');
    // The holder's estimates come from the server; the card drops any that the browser clock has passed.
    const latestAt = '2099-02-01T12:00:00Z';
    const blocker = { class: 'copywriter', routeIndex: 0, pair: up, complete: 8, expectedAt: '2099-01-20T12:00:00Z',
      checkAt: '2099-01-10T12:00:00Z', latestAt, others: 1 };
    // The visible line keeps only the dates. The full sentences are its hover title.
    const detail = primary.locator('.adp-eligible');
    const hint = async pattern => assert.match(await detail.getAttribute('title'), pattern);
    await show('queued', /Waiting for copywriter’s High vs XHigh trial on this account.*Likely free around .+ · .+ at the latest/s,
      { pair: up, reason: 'history', blocker });
    await hint(/^Likely done around .+, by .+ at the latest\. Could end around .+ if the levels don’t differ\. 1 more trial also holds this account\.$/);
    assert.doesNotMatch(await primary.innerText(), /Could end|also holds/);
    await show('queued', /Waiting for the Medium vs High trial on coding’s route 2.*Likely free around .+ · .+ at the latest/s,
      { pair: up, reason: 'history', blocker: { ...blocker, class: 'coding', routeIndex: 1, pair: down, checkAt: undefined, others: 0 } },
      'high', {}, 'queued-fallback');
    await hint(/^Likely done around .+, by .+ at the latest\.$/);
    await show('queued', /Waiting for the High vs XHigh trial on route 2/,
      { pair: up, reason: 'history', blocker: { ...blocker, class: 'operator', routeIndex: 1, others: 0 } }, 'high', {}, 'queued-route');
    await show('queued', /Waiting for copywriter’s High vs XHigh trial on this account[\s\S]*Done by .+ at the latest\./,
      { pair: up, reason: 'history', blocker: { ...blocker, expectedAt: '2026-01-02T00:00:00Z', checkAt: '2026-01-01T00:00:00Z', others: 0 } },
      'high', {}, 'queued-stale');
    assert.doesNotMatch(await primary.innerText(), /Likely|Could end/);
    // Justin's operator card: queued behind another class after a closed no-difference trial, with real-length dates.
    await show('queued', /Waiting for copywriter’s High vs XHigh trial on this account.*Likely free around .+ · .+ at the latest.*Medium vs High · 20 pairs · 42 jobs.*No clear difference · Keeping High/s,
      { previous, pair: up, reason: 'invalid', blocker: { ...blocker, expectedAt: '2099-12-22T12:00:00Z', latestAt: '2100-01-15T12:00:00Z',
        checkAt: '2099-12-20T12:00:00Z', others: 1 } },
      'high', { prior: undefined, trial: { ...prior, pairs: { complete: 20, jobs: 42, incomplete: 0 }, invalidReason: 'no_separation' } },
      'queued-invalid');
    assert.doesNotMatch(await primary.innerText(), /showed no clear difference|No winner/);
    const viewport = page.viewportSize();
    for (const width of [1280, 375, 320]) {
      await page.setViewportSize({ ...viewport, width });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const lines = await detail.evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size;
      });
      assert.ok(lines <= 2, 'queued date line takes ' + lines + ' lines at ' + width + ' px');
      if (width === 320) await capture('queued-invalid-320');
    }
    await page.setViewportSize(viewport);
    await show('cooldown', /Keeping High.*High vs XHigh.*Next eligible job after/s,
      { previous, pair: up, reason: 'invalid', eligibleAt: at }, 'high', { prior });
    assert.doesNotMatch(await primary.innerText(), /No winner|showed no clear difference/);
    const trial = { ...prior, closed: undefined, invalid: undefined, candidate: 'xhigh', ends: reviewAt,
      pairs: { complete: 8, jobs: 16, incomplete: 0 } };
    await show('testing', /High vs XHigh.*Medium vs High · No clear difference · Keeping High.*8\/100 pairs/s,
      { previous, pair: up, reason: 'invalid' }, 'random', { prior, trial, mode: 'experiment' });
    await press('adaptive-invalid-summary');
    await primary.getByText(/High produced more output in only 13 of 20 pairs, so the levels didn’t clearly differ\. High stays\./).waitFor();
    assert.match(await primary.locator('.adp-invalid').innerText(), /Median lift \+30% · p = 0\.13 · Required p ≤ 0\.05/);
    await capture('testing-open');
    await openEvidence(page, 'adaptive-history');
    const log = page.locator('.events');
    for (const heading of ['Route history', 'Automatic changes']) {
      await log.getByText(heading).waitFor();
      for (const title of ['Trial started', 'Trial stopped']) assert.equal(await log.getByText(title).count(), 1);
      assert.match(await log.innerText(), /Trial stopped.*Medium vs High.*Levels showed no clear difference · Kept High.*Trial started/s);
      // Results can redraw while loading. Read the labels and their line counts in one layout.
      const lines = await log.evaluate(section => [...section.querySelectorAll('.event')].map(row =>
        ['.adp-flow:first-child b', '.adp-flow:last-child span'].map(selector => {
          const node = row.querySelector(selector);
          const range = document.createRange();
          range.selectNodeContents(node);
          return [node.textContent, range.getClientRects().length];
        })));
      assert.deepEqual(lines, Array(2).fill([['operator', 1], ['Medium vs High', 1]]));
      await capture(heading === 'Route history' ? 'history' : 'analytics');
      if (heading === 'Route history') await press('adaptive-results-trial');
    }
    await show('testing', /Medium vs High.*High held against XHigh/s,
      { pair: down, previous: { pair: up, outcome: 'held' }, reason: 'held' }, 'random',
      { trial: { ...trial, candidate: 'medium' } }, 'downward');
    await show('finishing', /Waiting for the last jobs/, { pair: up }, 'high',
      { trial: { ...trial, pairs: { complete: 99, jobs: 200, incomplete: 1 } } });
    await show('paused', /High runs until checks pass/, { pair: up, reason: 'signal' }, 'high',
      { trial, paused: { code: 'signal' }, mode: 'experiment' });
    await show('unavailable', /No shared level next to High/, { reason: 'singleton' });
    await show('unavailable', /Pinned pair unavailable.*Change or unpin it/s,
      { reason: 'unsupported', pinned: up }, 'high', {}, 'unsupported-pin');
    assert.ok(await page.locator('#adaptive-unpin').isEnabled());
    await show('waiting', /90 days since the last test/, { reason: 'age', pair: up }, 'random', {}, 'retest');
    await show('inconclusive', /No clear winner.*Keeping High/s, { previous, reviewAt }, 'high', { prior });
    await show('settled', /Keeping High/, { previous: { pair: up, outcome: 'held' }, reviewAt }, 'high', {}, 'hold');
    await show('settled', /XHigh won/, { previous: { pair: up, outcome: 'winner' }, reviewAt }, 'xhigh',
      { applied: { level: 'xhigh' }, trial: { ...trial, closed: { at }, pairs: { complete: 100, jobs: 200 } } });
    assert.equal(await page.locator('#adaptive-undo').getAttribute('aria-describedby'), 'adaptive-undo-help');
    assert.deepEqual(errors, []);
  });
});

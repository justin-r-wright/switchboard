import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adaptiveAction, adaptiveView, adaptiveDispatch, adaptiveFinished, adaptivePath, availability, readAdaptive, recheckPaused, enrollWaiting, setWorkspace, AdaptiveConflict, AdaptiveInvalid } from '../dist/adaptive-state.js';
import { primaryKey } from '../dist/adaptive-policy.js';
import { absoluteAccount, saveConfig, settingsSnapshot } from '../dist/config.js';
import { adaptiveConfig, facts, fillComparison, model, seedTrial, writeState } from './adaptive-fixtures.mjs';

const day = 86400000;
function fixture(t, config = adaptiveConfig({ effort: 'high', backup: true })) {
  const dir = mkdtempSync(join(tmpdir(), 'cycles-'));
  const env = { ...process.env };
  process.env.XDG_CONFIG_HOME = dir;
  process.env.XDG_STATE_HOME = dir;
  t.after(() => { process.env = env; rmSync(dir, { recursive: true, force: true }); });
  saveConfig(config);
  const check = { ...facts(), now: Date.now() };
  check.catalog[0].cliVersion = '1.0.0';
  const view = (name = 'coding') => adaptiveView(name, check);
  const act = (action, name = 'coding', v = view(name)) => adaptiveAction(name, v.revision, v.configRevision, { confirm: true, ...action }, check);
  let seq = 0;
  const dispatch = (name = 'coding', routeIndex = 0, { remaining = 90, checkedAt = check.now } = {}) => {
    const cls = config.classes.find(c => c.name === name);
    const route = cls.routes[routeIndex];
    const account = absoluteAccount(config.accounts.find(a => a.id === route.account));
    return adaptiveDispatch(name, { routeIndex, routeKey: primaryKey(config, cls, routeIndex), account, route, resolved: route,
      checkedAt, now: check.now, job: { platform: 'multica', prompt: 'job' }, run: 'r_job-' + ++seq,
      preflight: { ...check.catalog[0], ok: true, windows: [{ remainingPercent: remaining }] } });
  };
  return { dir, config, view, act, check, dispatch };
}

// Pins the route's next pair. `levels` is [saved, candidate].
const pin = (f, name, levels, routeIndex = 0) => f.act({ action: 'policy', routeIndex, policy: 'pin', levels,
  catalogRevision: f.view(name).routes[routeIndex].eligibility.catalogRevision }, name);

test('standing Automatic reserves an account on dispatch only, including duplicate positions', async t => {
  const f = fixture(t);
  const { view, act, dispatch, check } = f;
  await act({ action: 'mode', mode: 'automatic' });
  await act({ action: 'mode', mode: 'automatic' }, 'review');
  // Only a higher-level trial holds the account, so both shared-account routes test a higher level.
  await pin(f, 'coding', ['high', 'xhigh']);
  await pin(f, 'review', ['high', 'xhigh']);
  const before = readFileSync(adaptivePath(), 'utf8');
  assert.equal(view().trial, undefined);
  assert.equal(view().automatic.state, 'waiting');
  assert.deepEqual(availability(settingsSnapshot(), () => check).classes[0].automatic, view().automatic);
  assert.equal(readFileSync(adaptivePath(), 'utf8'), before);
  const slots = await Promise.all([dispatch(), dispatch('review'), dispatch('coding', 1)]);
  assert.equal(slots.filter(Boolean).length, 2);
  assert.ok(slots[2]);
  const [waiting, holder] = slots[0] ? ['review', 'coding'] : ['coding', 'review'];
  const queued = view(waiting).automatic;
  assert.equal(queued.state, 'queued');
  assert.deepEqual(queued.blocker, { class: holder, routeIndex: 0, pair: ['high', 'xhigh'], complete: 0,
    latestAt: view(holder).trial.ends, others: 0 });
  const listed = availability(settingsSnapshot(), () => check).classes.find(c => c.class === waiting).automatic;
  assert.deepEqual(listed, queued);
  // Case 7: a holder past its deadline no longer blocks.
  check.now += 31 * day;
  assert.ok(await dispatch(waiting));
  assert.equal(readAdaptive().changes.filter(c => c.reason === 'trial_stop').length, 2);
});

// Case 1 and 6: the blocker carries pace estimates from logged runs, and the list revision ignores the clock.
test('a queued route names the higher-level holder with estimates that never read the clock', async t => {
  const f = fixture(t);
  const { view, act, dispatch, check } = f;
  await act(opt);
  await act(opt, 'review');
  await pin(f, 'coding', ['high', 'xhigh']);
  await pin(f, 'review', ['high', 'xhigh']);
  assert.ok(await dispatch());
  const file = readAdaptive();
  const { runs } = fillComparison(file.classes.coding, { pairs: 8 });
  writeState(f.dir, runs, file);
  const queued = view('review').automatic;
  assert.equal(queued.state, 'queued');
  const { blocker } = queued;
  assert.deepEqual([blocker.class, blocker.routeIndex, blocker.pair, blocker.complete, blocker.others],
    ['coding', 0, ['high', 'xhigh'], 8, 0]);
  const started = Date.parse(file.classes.coding.trial.started);
  const last = Math.max(...runs.map(r => Date.parse(r.ended)));
  const pace = (last - started) / 8;
  assert.equal(blocker.expectedAt, new Date(last + 92 * pace).toISOString());
  assert.equal(blocker.checkAt, new Date(last + 12 * pace).toISOString());
  assert.equal(blocker.latestAt, file.classes.coding.trial.ends);
  const list = () => availability(settingsSnapshot(), () => check);
  const first = list();
  assert.deepEqual(first.classes.find(c => c.class === 'review').automatic, queued);
  check.now += 3600000;
  assert.equal(list().revision, first.revision);
});

// Case 2: a lower-level candidate starts behind a higher-level holder.
test('a lower-level trial never waits for a higher-level holder', async t => {
  const f = fixture(t);
  const { view, act, dispatch } = f;
  await act(opt);
  await act(opt, 'review');
  await pin(f, 'coding', ['high', 'xhigh']);
  await pin(f, 'review', ['high', 'medium']);
  assert.ok(await dispatch());
  assert.equal(view('review').automatic.state, 'waiting');
  assert.equal(view('review').automatic.blocker, undefined);
  assert.equal((await dispatch('review')).kind, 'trial');
  assert.equal(view('review').automatic.state, 'testing');
});

// Case 3: a lower-level holder blocks neither a higher nor a lower candidate.
test('a lower-level trial holds no account', async t => {
  const f = fixture(t);
  const { view, act, dispatch } = f;
  await act(opt);
  await act(opt, 'review');
  await pin(f, 'coding', ['high', 'medium']);
  assert.ok(await dispatch());
  for (const levels of [['high', 'medium'], ['high', 'xhigh']]) {
    await pin(f, 'review', levels);
    assert.equal(view('review').automatic.state, 'waiting', levels.join(' vs '));
  }
  assert.equal((await dispatch('review')).kind, 'trial');
  assert.equal(view('review').automatic.state, 'testing');
});

// Case 4 and 5: a paused holder still blocks, and an unknown level fails closed.
test('paused and unrecognised higher-level holders keep the account', async t => {
  const f = fixture(t);
  const { view, act, dispatch } = f;
  await act(opt);
  await act(opt, 'review');
  await pin(f, 'coding', ['high', 'xhigh']);
  await pin(f, 'review', ['high', 'xhigh']);
  assert.ok(await dispatch());
  const file = readAdaptive();
  const fill = fillComparison(file.classes.coding, { pairs: 8 });
  file.classes.coding.paused = { code: 'decline', at: new Date(f.check.now).toISOString() };
  writeState(f.dir, fill.runs, file);
  const { blocker } = view('review').automatic;
  assert.equal(view('review').automatic.state, 'queued');
  assert.equal(blocker.latestAt, new Date(Date.parse(file.classes.coding.trial.started) + 60 * day).toISOString());
  assert.equal(blocker.expectedAt, undefined);
  assert.equal(blocker.checkAt, undefined);
  delete file.classes.coding.paused;
  for (const [saved, candidate, state] of [['high', 'turbo', 'queued'], ['custom', 'medium', 'queued'], ['high', 'medium', 'waiting']]) {
    const trial = file.classes.coding.trial;
    for (const pair of trial.pairs) pair.order = pair.order.map(level => level === trial.saved ? saved : candidate);
    Object.assign(trial, { saved, candidate });
    writeState(f.dir, fill.runs, file);
    assert.equal(view('review').automatic.state, state, saved + ' vs ' + candidate);
  }
});

import { shifted, fell, rank, contextChange, raisesLevel, freesUp } from '../dist/adaptive-lifecycle.js';

test('raisesLevel ranks known levels and treats unknown ones as raising', () => {
  assert.equal(raisesLevel('high', 'xhigh'), true);
  assert.equal(raisesLevel('xhigh', 'max'), true);
  assert.equal(raisesLevel('high', 'medium'), false);
  assert.equal(raisesLevel('medium', 'medium'), false);
  assert.equal(raisesLevel('default', 'low'), true);
  assert.equal(raisesLevel('high', 'ultra'), true);
});

test('freesUp estimates from finished pairs only, caps at the deadline and skips paused trials', () => {
  const started = Date.parse('2026-01-01T00:00:00Z');
  const hour = 3600000;
  const ends = new Date(started + 30 * day).toISOString();
  // Pair i finishes at i + 1 hours; pair 6 has an unfinished second slot.
  const pairs = Array.from({ length: 7 }, (_, i) => ({ runs: ['a' + i, i === 6 ? null : 'b' + i] }));
  const ended = id => ({ a: 0.5, b: 1 }[id[0]] + Number(id.slice(1))) * hour + started;
  const trial = { started: new Date(started).toISOString(), ends, pairs };
  const open = freesUp(trial, ended, false);
  assert.equal(open.complete, 6);
  // Pace is one hour per pair from the trial start.
  assert.equal(open.expectedAt, new Date(started + 6 * hour + 94 * hour).toISOString());
  assert.equal(open.checkAt, new Date(started + 6 * hour + 14 * hour).toISOString());
  assert.equal(open.latestAt, ends);
  assert.deepEqual(freesUp({ ...trial, firstPassPairs: 16 }, ended, false).checkAt, undefined);
  assert.equal(freesUp({ ...trial, ends: new Date(started + 2 * day).toISOString() }, ended, false).expectedAt,
    new Date(started + 2 * day).toISOString());
  const missing = freesUp(trial, id => id === 'b0' ? undefined : ended(id), false);
  assert.equal(missing.complete, 5);
  const few = freesUp({ ...trial, pairs: pairs.slice(0, 4) }, ended, false);
  assert.deepEqual(few, { complete: 4, latestAt: ends });
  assert.deepEqual(freesUp(trial, ended, true), { complete: 6, latestAt: new Date(started + 60 * day).toISOString() });
});
const opt = { action: 'mode', mode: 'automatic' };
const route = { action: 'policy', routeIndex: 0 };

function complete(f, options) {
  const file = readAdaptive();
  const { runs, evidence } = fillComparison(file.classes.coding, options);
  Object.assign(file.evidence, evidence);
  f.runs = [...(f.runs ?? []), ...runs];
  writeState(f.dir, f.runs, file);
  f.check.now += 4 * 3600000;
  return enrollWaiting(() => f.check);
}

for (const source of ['class', 'bulk', 'v2']) test(source + ' Automatic moves past 13/20, keeps a winner across CLI updates and settles', async t => {
  const config = adaptiveConfig({ effort: 'high' });
  config.accounts[0].provider = 'claude';
  config.classes.length = 1;
  const f = fixture(t, config);
  const { view, act, dispatch, check } = f;
  check.catalog[0].comparison.confirmable = false;
  const before = settingsSnapshot().revision;
  if (source === 'bulk') {
    await setWorkspace({ action: 'set', mode: 'automatic', keep: false, pairs: {},
      revision: availability(settingsSnapshot(), () => check).revision }, () => check);
  } else await act(opt);
  assert.deepEqual(view().automatic.pair, ['high', 'medium']);
  assert.equal((await dispatch()).basis, 'requested');
  if (source === 'v2') {
    const file = readAdaptive();
    delete file.classes.coding.cycle;
    delete file.changes;
    writeState(f.dir, [], file);
  }
  await complete(f, { pairs: 20, wins: 13 });
  assert.equal(view().trial.invalid.wins, 13);
  assert.equal(view().automatic.state, 'cooldown');
  assert.deepEqual(view().automatic.pair, ['high', 'xhigh']);
  check.now += day - 60000;
  await act(opt);
  assert.equal(await dispatch(), undefined);
  check.now += 60000;
  assert.equal(view().automatic.state, 'waiting');
  assert.equal((await dispatch()).kind, 'trial');
  assert.equal(view().trial.pairs.jobs, 1);
  assert.equal(view().result.candidate.evaluated, 0);
  await complete(f);
  assert.equal(view().next, 'xhigh');
  assert.equal(view().automatic.state, 'settled');
  check.catalog[0].cliVersion = '1.0.1';
  await enrollWaiting(() => check);
  assert.equal(view().next, 'xhigh');
  assert.equal(view().automatic.state, 'settled');
  assert.equal((await dispatch()).kind, 'automatic');
  check.now += 90 * day;
  assert.equal(view().automatic.reason, 'age');
  await dispatch();
  await complete(f);
  check.now += day;
  await dispatch();
  assert.deepEqual(view().automatic.pair, ['high', 'medium']);
  await complete(f, { savings: 10 });
  assert.equal(view().automatic.state, 'settled');
  assert.equal(view().next, 'xhigh');
  assert.equal((await dispatch()).level, 'xhigh');
  const starts = view().changes.filter(e => e.reason === 'trial_start');
  assert.equal(new Set(starts.map(e => e.trial)).size, source === 'v2' ? 3 : 4);
  assert.equal(view().changes.filter(e => e.reason === 'trial_stop').length, 4);
  assert.equal(settingsSnapshot().revision, before);
  check.now += 89 * day;
  assert.equal(view().automatic.state, 'settled');
  check.now += day;
  assert.equal(view().automatic.reason, 'age');
  await dispatch();
  assert.equal(view().automatic.state, 'testing');
  assert.equal(view().changes.filter(e => e.reason === 'trial_start').length, starts.length + 1);
  assert.equal(view().changes[1].reason, 'age');
});

test('a pin records the new pair separately from the retired winner, even after unpinning', async t => {
  const f = fixture(t);
  await f.act(opt);
  await f.dispatch();
  await complete(f);
  assert.equal(f.view().next, 'medium');
  await f.act({ ...route, policy: 'pin', levels: ['high', 'xhigh'], catalogRevision: f.view().eligibility.catalogRevision });
  await f.act({ ...route, policy: 'auto' });
  const pins = f.view().changes.filter(e => e.reason === 'pin');
  assert.equal(pins.length, 1);
  assert.equal(pins[0].level, 'medium');
  assert.deepEqual(pins[0].pair, ['high', 'xhigh']);
  const file = readAdaptive();
  const pin = file.changes.find(e => e.reason === 'pin');
  const original = { ...pin };
  for (const patch of [{ pair: ['high', 'invalid level'] }, { level: pin.saved }, { level: pin.pair[1] }]) {
    Object.assign(pin, original, patch);
    writeState(f.dir, f.runs, file);
    assert.equal(f.view().error, 'state');
  }
});

test('pinning a matching winner preserves it and a malformed retirement flag fails closed', async t => {
  const f = fixture(t);
  await f.act(opt);
  await f.dispatch();
  await complete(f);
  const winner = f.view();
  await f.act({ ...route, policy: 'pin', levels: ['high', 'medium'], catalogRevision: winner.eligibility.catalogRevision });
  assert.deepEqual(f.view().applied, winner.applied);
  assert.equal(f.view().changes.filter(e => e.live).length, 1);
  const file = readAdaptive();
  file.classes.coding.cycle.attempts[0].retired = 'true';
  writeState(f.dir, f.runs, file);
  assert.equal(f.view().error, 'state');
  await assert.rejects(f.dispatch(), /unexpected shape/);
});

test('only the latest adoption can be undone when the same level wins twice at one instant', async t => {
  const f = fixture(t);
  await f.act(opt);
  await f.dispatch();
  await complete(f);
  const first = f.view();
  await f.act({ ...route, policy: 'exclude' });
  await f.act({ ...route, policy: 'auto' });
  await enrollWaiting(() => f.check);
  const current = f.view();
  assert.equal(current.next, 'medium');
  for (const log of [current.changes, current.routes[0].changes]) {
    const winners = log.filter(e => e.reason === 'winner');
    assert.deepEqual(winners.map(e => e.at), [first.applied.at, first.applied.at]);
    assert.deepEqual(winners.map(e => e.revision), [current.revision, undefined]);
    assert.deepEqual(winners.filter(e => e.live), [winners[0]]);
  }
  await assert.rejects(f.act({ action: 'undo' }, 'coding', first), AdaptiveConflict);
  assert.equal(f.view().next, 'medium');
  await f.act({ action: 'undo' });
  assert.ok(!f.view().changes.some(e => e.live));
});

for (const source of ['route', 'bulk']) test(source + ' pin cannot adopt a previous qualifier or relabel the last trial', async t => {
  const f = fixture(t);
  await f.act(opt);
  await f.dispatch();
  await complete(f, { savings: 20 });
  f.check.now += day;
  await f.dispatch();
  await complete(f, { savings: 30 });
  const last = f.view();
  assert.equal(last.next, 'xhigh');
  const availabilityView = () => availability(settingsSnapshot(), () => f.check);
  if (source === 'bulk') {
    await setWorkspace({ action: 'set', mode: 'automatic', keep: false, pairs: { coding: 'medium' },
      revision: availabilityView().revision }, () => f.check);
  } else {
    await f.act({ ...route, policy: 'pin', levels: ['high', 'medium'], catalogRevision: last.eligibility.catalogRevision });
  }
  await enrollWaiting(() => f.check);
  const pinned = f.view();
  assert.equal(pinned.next, 'high');
  assert.equal(pinned.applied, undefined);
  assert.ok(!pinned.changes.some(e => e.live));
  assert.deepEqual(pinned.automatic.pinned, ['high', 'medium']);
  assert.deepEqual(pinned.automatic.previous.pair, ['high', 'xhigh']);
  assert.equal(pinned.trial.id, last.trial.id);
  assert.equal(pinned.automatic.state, 'settled');
  assert.deepEqual(availabilityView().classes[0].automatic, pinned.automatic);
  assert.equal(await f.dispatch(), undefined);
  await f.act({ ...route, policy: 'auto' });
  assert.equal(f.view().next, 'high');
  f.check.now += 90 * day;
  assert.ok(await f.dispatch());
  await complete(f);
  assert.equal(f.view().applied.level, f.view().trial.candidate);
});

for (const source of ['bulk', 'route']) test(source + ' pin retires a displaced legacy v2 winner before unpin', async t => {
  const f = fixture(t, adaptiveConfig({ effort: 'high' }));
  await f.act(opt);
  await f.dispatch();
  await complete(f);
  // Before cycles, v2 stored the applied decision and trial without an attempt list.
  const file = readAdaptive();
  delete file.classes.coding.cycle;
  file.changes = file.changes.filter(e => e.reason === 'winner');
  writeState(f.dir, f.runs, file);
  assert.equal(f.view().next, 'medium');
  f.check.now += 1000;
  if (source === 'bulk') {
    await setWorkspace({ action: 'set', mode: 'automatic', keep: false, pairs: { coding: 'xhigh' },
      revision: availability(settingsSnapshot(), () => f.check).revision }, () => f.check);
  } else {
    await f.act({ ...route, policy: 'pin', levels: ['high', 'xhigh'], catalogRevision: f.view().eligibility.catalogRevision });
  }
  assert.equal(f.view().next, 'high');
  assert.deepEqual(f.view().automatic.pinned, ['high', 'xhigh']);
  f.check.now += 1000;
  await f.act({ ...route, policy: 'auto' });
  const v = f.view();
  const slot = await f.dispatch();
  assert.equal(v.changes.filter(e => e.reason === 'trial_stop').length, 0);
  assert.deepEqual({ next: v.next, live: v.changes.filter(e => e.live).length, assigned: slot?.level },
    { next: 'high', live: 0, assigned: undefined });
  f.check.now += day;
  assert.equal((await f.dispatch()).kind, 'trial');
  assert.deepEqual(f.view().automatic.pair, ['high', 'xhigh']);
});

test('explicit winner and incompatible pin in the same class opt-in', async t => {
  const f = fixture(t, adaptiveConfig({ effort: 'high' }));
  seedTrial(f.dir, { saved: 'high', candidate: 'medium', seconds: { medium: 80, high: 100 }, catalog: f.check });
  const v = f.view();
  await f.act({ ...opt, evidence: v.result.evidence, routePairs: [{
    class: 'coding', routeIndex: 0, candidate: 'xhigh', catalogRevision: v.eligibility.catalogRevision,
  }] });
  assert.equal(f.view().next, 'high');
  assert.deepEqual(f.view().automatic.pinned, ['high', 'xhigh']);
  f.check.now += 1000;
  await f.act({ ...route, policy: 'auto' });
  assert.equal((await f.dispatch())?.level, undefined);
  assert.equal(f.view().next, 'high');
  assert.ok(!f.view().changes.some(e => e.live || e.reason === 'trial_stop'));
});

test('pin, stale writes, exclusion, bulk saves and stop never repeat a consumed pair', async t => {
  const { view, act, dispatch, check } = fixture(t);
  await act(opt);
  const v = view();
  const pin = { ...route, policy: 'pin', levels: ['high', 'xhigh'], catalogRevision: v.eligibility.catalogRevision };
  const before = readFileSync(adaptivePath());
  await assert.rejects(act({ ...pin, levels: ['high', 'low'] }), AdaptiveInvalid);
  await assert.rejects(act({ ...pin, catalogRevision: '0'.repeat(64) }), AdaptiveConflict);
  assert.deepEqual(readFileSync(adaptivePath()), before);
  await act(pin);
  await assert.rejects(act(pin, 'coding', v), AdaptiveConflict);
  await dispatch();
  const id = view().trial.id;
  await act(pin);
  assert.equal(view().trial.id, id);
  await act({ ...route, policy: 'exclude' });
  await setWorkspace({ action: 'set', mode: 'automatic', keep: false, pairs: {},
    revision: availability(settingsSnapshot(), () => check).revision }, () => check);
  assert.equal(view().automatic.state, 'excluded');
  assert.equal(await dispatch(), undefined);
  await act({ ...route, policy: 'auto' });
  assert.deepEqual(view().automatic.pair, ['high', 'medium']);
  await act({ action: 'stop' });
  assert.equal(view().automatic, undefined);
  await act(opt);
  assert.equal(view().automatic.state, 'cooldown');
  check.now += day;
  assert.notEqual((await dispatch()).trial, id);
});

test('thresholds and tie breaking use complete windows and semantic changes', () => {
  const mix = n => [...Array(40 - n).fill('a'), ...Array(n).fill('b')];
  assert.equal(shifted(mix(5).slice(1)), false);
  assert.equal(shifted(mix(4)), false);
  assert.equal(shifted(mix(5)), true);
  const results = Array(30).fill(true);
  results[29] = false;
  assert.equal(fell(results.slice(1)), false);
  assert.equal(fell(results), true);
  results[0] = false;
  assert.equal(fell(results), false);
  const scores = [{ candidate: 'xhigh', saving: .2 }, { candidate: 'medium', saving: .2 }];
  assert.equal(rank(scores, ['medium', 'xhigh']), 'medium');
  scores[0].saving = .21;
  assert.equal(rank(scores, ['medium', 'xhigh']), 'xhigh');
  const base = { model: 'example', versions: ['1.0.0'], catalog: 'one' };
  const changed = { model: 'new', versions: ['1.0.1'], catalog: 'two' };
  assert.equal(contextChange(base, { ...base }), undefined);
  assert.equal(contextChange(base, changed), 'model');
  assert.equal(contextChange(base, { ...changed, model: base.model }), 'catalog');
  assert.equal(contextChange(base, { ...base, versions: changed.versions }), undefined);
  assert.equal(contextChange(base, { ...base, catalog: 'two' }), 'catalog');
});

test('confirmed hold, two winners, incomplete feedback and timeouts keep independent evidence', async t => {
  const f = fixture(t);
  const { view, act, dispatch, check } = f;
  await act(opt);
  await dispatch();
  await complete(f, { savings: 15 });
  assert.equal(view().next, 'medium');
  assert.equal(view().automatic.reason, 'remaining');
  check.now += day;
  assert.equal(view().automatic.reason, 'remaining');
  await dispatch();
  assert.equal(view().next, 'random');
  assert.deepEqual(view().automatic.pair, ['high', 'xhigh']);
  assert.equal(view().automatic.reason, 'remaining');
  assert.equal(view().changes.find(e => e.reason === 'trial_start').cause, 'remaining');
  await complete(f, { savings: 30 });
  assert.equal(view().next, 'xhigh');
  check.catalog[0].cliVersion = '1.0.1';
  check.now += day;
  assert.equal((await dispatch()).level, 'xhigh');
  assert.equal(view().automatic.state, 'settled');
  check.now += 89 * day;
  await dispatch();
  await complete(f, { savings: 14 });
  assert.equal(view().automatic.previous.outcome, 'held');
  check.now += day;
  await dispatch();
  await complete(f, { verdict: () => null });
  assert.equal(view().automatic.state, 'settled');
  assert.equal(view().next, 'high');
  check.now += 90 * day;
  await dispatch();
  const file = readAdaptive();
  const { runs } = fillComparison(file.classes.coding);
  writeState(f.dir, runs.slice(1), file);
  assert.equal(view().automatic.state, 'finishing');
  assert.equal(await dispatch(), undefined);
  check.now += 30 * day;
  await enrollWaiting(() => check);
  assert.equal(view().automatic.previous.outcome, 'timeout');
  assert.equal(view().applied, undefined);
});

test('corrections to the retained winner restore saved without promoting the second qualifier', async t => {
  const f = fixture(t);
  await f.act(opt);
  await f.dispatch();
  await complete(f, { savings: 25 });
  f.check.now += day;
  await f.dispatch();
  await complete(f, { savings: 20 });
  assert.equal(f.view().next, 'medium');
  const { recordEvidence } = await import('../dist/adaptive-state.js');
  await recordEvidence({ run: f.runs[0].run, source: 'user', id: 'first-pass', revision: 2, verdict: 'failed' },
    f.check.now, () => f.check);
  assert.equal(f.view().next, 'high');
  assert.equal(f.view().automatic.state, 'paused');
  assert.equal(await f.dispatch(), undefined);
});

test('unsupported lifecycle data fails closed on reads and writes', async t => {
  const f = fixture(t);
  await f.act(opt);
  const file = readAdaptive();
  file.classes.coding.cycle.attempts = [{ candidate: 'medium', id: 't_invalid', outcome: 'winner', at: 'unknown' }];
  writeState(f.dir, [], file);
  assert.equal(f.view().error, 'state');
  await assert.rejects(f.dispatch(), /unexpected shape/);
});

test('two invalid comparisons rest until a trigger, with no automatic retries', async t => {
  const config = adaptiveConfig({ effort: 'high' });
  config.accounts[0].provider = 'claude';
  const f = fixture(t, config);
  f.check.catalog[0].comparison.confirmable = false;
  await f.act(opt);
  for (let i = 0; i < 2; i++) {
    await f.dispatch();
    await complete(f, { pairs: 20, wins: 13 });
    f.check.now += day;
  }
  assert.equal(f.view().automatic.state, 'inconclusive');
  assert.equal(await f.dispatch(), undefined);
  assert.equal(f.view().changes.length, 4);
});

for (const cause of ['quality', 'mix']) test(cause + ' consumes a complete post-close window once', async t => {
  const f = fixture(t, adaptiveConfig());
  await f.act(opt);
  await f.dispatch();
  await complete(f, { savings: 0 });
  const { buildHistory } = await import('./adaptive-fixtures.mjs');
  const file = readAdaptive();
  const state = file.classes.coding;
  const { runs, evidence } = buildHistory({
    start: f.check.now + 1000, count: { xhigh: 40 },
    verdict: (_, i) => cause === 'quality' && i === 39 ? 'failed' : 'worked',
    patch: (_, i) => ({ agentId: i >= 35 ? 'new' : 'old', attempt: { routeIndex: 0, routeKey: state.route } }),
  });
  Object.assign(file.evidence, evidence);
  f.check.now += day;
  writeState(f.dir, [...f.runs, ...runs.slice(0, 39)], file);
  assert.equal(f.view().automatic.state, 'settled');
  f.runs.push(...runs);
  writeState(f.dir, f.runs, file);
  await enrollWaiting(() => f.check);
  assert.equal(readAdaptive().classes.coding.cycle.queued, cause);
  assert.equal(f.view().automatic.reason, cause);
  await f.dispatch();
  await complete(f, { savings: 0 });
  await enrollWaiting(() => f.check);
  assert.equal(f.view().automatic.state, 'settled');
  assert.equal(f.view().changes.filter(e => e.reason === 'trial_start').length, 2);
});

test('a missing CLI reading waits, labels do not retire an open trial, and changed adjacency does', async t => {
  const f = fixture(t);
  await f.act(opt);
  const id = (await f.dispatch()).trial;
  const entry = f.check.catalog[0];
  entry.label = 'New label';
  await enrollWaiting(() => f.check);
  assert.equal(f.view().trial.id, id);
  delete entry.cliVersion;
  assert.equal(f.view().automatic.state, 'paused');
  assert.equal(await f.dispatch(), undefined);
  entry.cliVersion = '1.0.0';
  entry.efforts = entry.comparison.ordered = ['medium', 'high'];
  await enrollWaiting(() => f.check);
  await enrollWaiting(() => f.check);
  assert.equal(f.view().automatic.reason, 'catalog');
  assert.equal(f.view().trial, undefined);
  assert.equal(f.view().changes.filter(e => e.reason === 'trial_stop').length, 1);
});

test('a legacy CLI reset remembers the completed neighbour but leaves untouched routes eligible', async t => {
  const f = fixture(t);
  await f.act(opt);
  const original = await f.dispatch();
  await complete(f, { savings: 0 });
  const file = readAdaptive();
  const state = file.classes.coding;
  state.prior = { ...state.trial, pairs: undefined };
  delete state.trial;
  state.mode = 'recommend';
  state.cycle.queued = 'cli';
  state.cycle.attempts = [];
  state.fallbacks[1].cycle.queued = 'cli';
  writeState(f.dir, f.runs, file);
  f.check.now += day;
  await enrollWaiting(() => f.check);
  assert.equal(readAdaptive().classes.coding.cycle.attempts[0].id, original.trial);
  assert.deepEqual(f.view().automatic.pair, ['high', 'xhigh']);
  assert.equal(f.view().routes[1].automatic.reason, 'lower');
  await f.dispatch();
  assert.equal(readAdaptive().classes.coding.trial.candidate, 'xhigh');
  assert.equal(readAdaptive().classes.coding.cycle.attempts.length, 1);
});

test('legacy CLI queue cannot reset an applied result and age still triggers after reload', async t => {
  const f = fixture(t, adaptiveConfig());
  await f.act(opt);
  await f.dispatch();
  await complete(f);
  const file = readAdaptive();
  const state = file.classes.coding;
  state.cycle.queued = 'cli';
  writeState(f.dir, f.runs, file);
  f.check.now += day;
  assert.equal((await f.dispatch()).kind, 'automatic');
  assert.equal(readAdaptive().classes.coding.trial.id, state.trial.id);
  assert.deepEqual(readAdaptive().classes.coding.cycle.attempts, state.cycle.attempts);
  f.check.now += 89 * day;
  assert.equal(f.view().automatic.reason, 'age');
});

for (const context of [true, false]) test('requested legacy digest migration with context ' + context, async t => {
  const { createHash } = await import('node:crypto');
  const config = adaptiveConfig({ effort: 'high' });
  config.accounts[0].provider = 'claude';
  const f = fixture(t, config);
  f.check.catalog[0].comparison.confirmable = false;
  await f.act(opt);
  const first = await f.dispatch();
  await complete(f, { pairs: 20, wins: 13 });
  f.check.now += day;
  const second = await f.dispatch();
  const file = readAdaptive();
  const { trial, cycle } = file.classes.coding;
  const e = f.view().eligibility;
  const digest = createHash('sha256').update(JSON.stringify([e.basis, e.provider, e.exactModel, trial.saved,
    [f.check.catalog[0].comparison.ordered], e.neighbours, trial.versions])).digest('hex');
  trial.catalogRevision = cycle.other.catalogRevision = digest;
  if (!context) delete cycle.context;
  cycle.reason = 'cli';
  writeState(f.dir, f.runs, file);
  f.check.catalog[0].cliVersion = '1.1.0';
  await enrollWaiting(() => f.check);
  const after = readAdaptive().classes.coding;
  assert.equal(after.trial.catalogRevision, e.catalogRevision);
  assert.equal(after.cycle.other.catalogRevision, e.catalogRevision);
  assert.equal(after.cycle.other.id, first.trial);
  assert.equal(f.view().automatic.reason, 'auto');
  assert.equal((await f.dispatch()).trial, second.trial);
  trial.catalogRevision = cycle.other.catalogRevision = 'f'.repeat(64);
  writeState(f.dir, f.runs, file);
  await enrollWaiting(() => f.check);
  assert.equal(f.view().automatic.reason, 'catalog');
  assert.equal(f.view().trial, undefined);
});

// ---------- Automatic resume ----------

const usageCodes = ['low_capacity', 'cap', 'unknown_capacity'];
const checkCodes = ['unsupported', 'version_unknown', 'version_changed', 'override'];
const judgmentCodes = ['mismatch', 'model', 'signal', 'contradiction', 'rejected', 'signal_changed', 'decline', 'separation', 'sparse',
  'coverage', 'groups', 'first_pass', 'quality', 'worst_case', 'conflict', 'timing', 'drop'];
const iso = ms => new Date(ms).toISOString();

/** One clock for dispatch, the scheduled check and stored deadlines. */
function clocked(t, config) {
  const f = fixture(t, config);
  t.mock.method(Date, 'now', () => f.check.now);
  const coding = () => readAdaptive().classes.coding;
  const recheck = (patch = {}) => recheckPaused(settingsSnapshot().revision, ['coding'], () => ({ ...f.check, checkedAt: f.check.now, ...patch }));
  const confirmable = value => { f.check.catalog[0].comparison.confirmable = value; };
  // A real failed check, not a seeded pause.
  const fail = async () => {
    confirmable(false);
    assert.equal(await f.dispatch(), undefined);
    confirmable(true);
    f.check.now += 60000;
  };
  const seed = (paused, options) => seedTrial(f.dir, { saved: 'high', candidate: 'xhigh', pairs: 2, closed: false,
    start: f.check.now - 2 * day, classState: { paused }, ...options });
  return { ...f, coding, recheck, confirmable, fail, seed };
}

test('only usage and check pauses resume by themselves, at a job or a scheduled check', async t => {
  const f = clocked(t);
  for (const code of [...usageCodes, ...checkCodes, ...judgmentCodes]) {
    const usage = usageCodes.includes(code);
    const resumes = usage || checkCodes.includes(code);
    for (const via of ['job', 'scheduled']) {
      const { trial } = f.seed({ code, at: iso(f.check.now - 60000) });
      const slot = via === 'job' ? await f.dispatch() : await f.recheck();
      const state = f.coding();
      const label = code + ' ' + via;
      assert.equal(state.paused?.code, resumes ? undefined : code, label);
      assert.equal(slot?.trial, resumes && via === 'job' ? trial.id : undefined, label);
      assert.equal(state.trial.id, trial.id, label);
      assert.deepEqual(state.trial.pairs.slice(0, 2), trial.pairs, label);
      const { changes = [] } = readAdaptive();
      assert.equal(changes.length, resumes ? 1 : 0, label);
      if (resumes) {
        assert.deepEqual([changes[0].reason, changes[0].cause, changes[0].remaining], ['resumed', usage ? undefined : 'check', via === 'job' ? 90 : 95], label);
        assert.equal('cause' in changes[0], !usage, label);
      }
    }
  }
});

test('a failing check leaves a check pause untouched', async t => {
  const f = clocked(t);
  const original = structuredClone(f.check.catalog);
  const missing = structuredClone(original);
  missing[0].efforts = missing[0].comparison.ordered = ['low', 'medium', 'high'];
  const unconfirmed = structuredClone(original);
  unconfirmed[0].comparison.confirmable = false;
  const paused = { code: 'unsupported', at: iso(f.check.now - 60000) };
  for (const [label, catalog, remaining, checkedAt] of [
    ['level missing', missing], ['unconfirmed', unconfirmed], ['exactly 20%', original, 20], ['capped', original, 0],
    ['stale reading', original, 90, f.check.now - 60001],
  ]) {
    f.seed(paused);
    const before = f.coding();
    f.check.catalog = catalog;
    assert.equal(await f.dispatch('coding', 0, { remaining, checkedAt }), undefined, label);
    await f.recheck({ ...(remaining !== undefined && { capacity: { remaining, code: remaining > 20 ? undefined : 'low_capacity', resetAt: iso(f.check.now + day) } }),
      ...(checkedAt && { checkedAt }) });
    assert.deepEqual(f.coding().paused, paused, label);
    assert.deepEqual(f.coding().trial.pairs, before.trial.pairs, label);
    assert.equal(readAdaptive().changes, undefined, label);
    f.check.catalog = original;
  }
  // The route changed under the pause.
  f.seed(paused);
  const { revision } = settingsSnapshot();
  saveConfig(adaptiveConfig({ effort: 'high', home: 'adaptive-other' }));
  for (const at of [revision, settingsSnapshot().revision]) {
    await recheckPaused(at, ['coding'], () => ({ ...f.check, checkedAt: f.check.now }));
  }
  assert.equal(await f.dispatch(), undefined);
  assert.deepEqual(f.coding().paused, paused);
  assert.equal(f.coding().trial.pairs.length, 2);
  assert.equal(readAdaptive().changes, undefined);
});

test('a check pause extends the end date by exactly the paused time, never past day 60', async t => {
  for (const [pausedOn, days, expected] of [[27, 7.123456, 37.123456], [10, 45, 60]]) {
    await t.test(`${days} days`, async t => {
      const f = clocked(t);
      const start = f.check.now - pausedOn * day;
      f.seed(undefined, { start });
      await f.fail();
      const at = f.coding().paused.at;
      assert.equal(Date.parse(at), start + pausedOn * day);
      f.check.now = start + Math.round((pausedOn + days) * day);
      assert.ok(await f.dispatch());
      const { trial } = f.coding();
      assert.equal(trial.closed, undefined);
      assert.equal(Date.parse(trial.ends), start + Math.round(expected * day));
      assert.deepEqual(trial.capacityPauses, [{ start: at, end: iso(f.check.now) }]);
    });
  }
  const f = clocked(t);
  const start = f.check.now - 2 * day;
  f.seed({ code: 'unsupported', at: iso(f.check.now) }, { start });
  f.check.now = start + 60 * day;
  await f.recheck();
  assert.deepEqual(f.coding().trial.closed, { at: iso(f.check.now), reason: 'time' });
  assert.equal(f.coding().paused, undefined);
  assert.equal(readAdaptive().changes, undefined);
  const { trial } = f.seed({ code: 'mismatch', at: iso(f.check.now - day) });
  await f.recheck();
  assert.equal(f.coding().trial.ends, trial.ends);
  assert.equal(f.coding().trial.capacityPauses, undefined);
});

test('a route that keeps pausing resumes three times a day, then waits for the oldest to age out', async t => {
  const f = clocked(t);
  const { trial } = f.seed(undefined);
  const first = f.check.now;
  const resumes = [];
  for (let i = 0; i < 6; i++) {
    f.check.now = first + i * 3600000;
    await f.fail();
    const slot = await f.dispatch();
    assert.equal(!!slot, i < 3, 'pause ' + (i + 1));
    if (slot) resumes.push(f.check.now);
    await f.recheck();
    assert.equal(f.coding().paused?.code, i < 3 ? undefined : 'unsupported');
    assert.equal(f.view().resumeAfter, i < 3 ? undefined : iso(resumes[0] + day));
  }
  const listed = () => availability(settingsSnapshot(), () => f.check).classes[0];
  assert.equal(listed().resumeAfter, iso(resumes[0] + day));
  assert.equal(readAdaptive().changes.length, 3);
  // Manual Resume ignores the limit and writes no event.
  const waiting = readAdaptive();
  assert.equal(f.view().resume.allowed, true);
  await f.act({ action: 'resume' });
  assert.equal(f.coding().paused, undefined);
  assert.equal(readAdaptive().changes.length, 3);
  writeState(f.dir, [], waiting);
  f.check.now = resumes[0] + day - 1;
  assert.equal(await f.dispatch(), undefined);
  f.check.now++;
  assert.equal(listed().resumeAfter, undefined);
  assert.equal((await f.dispatch()).trial, trial.id);
  assert.equal(readAdaptive().changes.length, 4);
});

test('a model list that drops the pair retires a check-paused Automatic trial and starts another after cooldown', async t => {
  for (const via of ['job', 'scheduled']) await t.test(via, async t => {
    const f = clocked(t);
    await f.act(opt);
    const old = await f.dispatch();
    assert.equal(f.coding().trial.candidate, 'medium');
    await f.fail();
    assert.equal(f.coding().paused.code, 'unsupported');
    const entry = f.check.catalog[0];
    entry.efforts = entry.comparison.ordered = ['high', 'xhigh'];
    if (via === 'job') assert.equal(await f.dispatch(), undefined);
    else await f.recheck();
    assert.equal(f.coding().paused, undefined);
    assert.equal(f.coding().trial, undefined);
    assert.equal(f.view().automatic.state, 'cooldown');
    const [stop] = readAdaptive().changes;
    assert.deepEqual([stop.reason, stop.cause, stop.trial], ['trial_stop', 'catalog', old.trial]);
    f.check.now += day - 1;
    assert.equal(await f.dispatch(), undefined);
    f.check.now++;
    const next = await f.dispatch();
    assert.equal(next.kind, 'trial');
    assert.notEqual(next.trial, old.trial);
    assert.equal(f.coding().trial.candidate, 'xhigh');
  });
});

test('a check-paused applied winner runs again after a passing check, and is retired if its pair is gone', async t => {
  const f = clocked(t);
  await f.act(opt);
  await f.dispatch();
  await complete(f);
  assert.equal((await f.dispatch()).level, 'medium');
  await f.fail();
  assert.equal(f.coding().paused.code, 'unsupported');
  assert.equal(f.view().next, 'high');
  const slot = await f.dispatch();
  assert.deepEqual([slot.kind, slot.level], ['automatic', 'medium']);
  assert.equal(f.view().next, 'medium');
  assert.equal(readAdaptive().changes[0].cause, 'check');
  await f.fail();
  const entry = f.check.catalog[0];
  entry.efforts = entry.comparison.ordered = ['high', 'xhigh'];
  await f.recheck();
  assert.equal(f.coding().paused, undefined);
  assert.equal(f.coding().applied, undefined);
  assert.notEqual(f.view().automatic.state, 'paused');
});

test('a running job that reports another model turns a check pause into a mismatch that waits for Resume', async t => {
  const f = clocked(t);
  f.seed(undefined);
  const adaptive = await f.dispatch();
  await f.fail();
  const attempt = { routeIndex: 0, routeKey: f.coding().route, adaptive, model: f.coding().trial.model, modelConfirmed: true,
    effortConfirmed: true, effortRan: adaptive.level };
  await adaptiveFinished('coding', { ...attempt, outcome: 'cap' }, f.check.now);
  assert.equal(f.coding().paused.code, 'unsupported', 'a cap never replaces a pause');
  await adaptiveFinished('coding', { ...attempt, outcome: 'ok', modelRan: 'other' }, f.check.now);
  assert.deepEqual([f.coding().paused.code, f.coding().paused.field], ['mismatch', 'model']);
  f.check.now += 60000;
  assert.equal(await f.dispatch(), undefined);
  await f.recheck();
  assert.equal(f.coding().paused.code, 'mismatch');
  assert.equal(readAdaptive().changes, undefined);
});

// ---------- Why a check pause can't resume (display only) ----------

const declining = { pairs: 10, saved: 'high', candidate: 'xhigh', seconds: { high: 100, xhigh: 90 },
  verdict: (level, pair) => level === 'xhigh' && pair === 0 ? 'failed' : 'worked' };
// The class view, its route and the Classes list row must agree.
const blockedIn = f => {
  const view = f.view();
  const row = availability(settingsSnapshot(), () => f.check).classes[0];
  const found = [view.resumeBlocked, view.routes[0].resumeBlocked, row.resumeBlocked, row.routes[0].resumeBlocked];
  assert.equal(new Set(found).size, 1, JSON.stringify(found));
  return found[0];
};
const paused = f => ({ code: 'unsupported', at: iso(f.check.now - 60000) });
const automatic = { source: { kind: 'custom' }, configuredMode: 'automatic', mode: 'automatic', cycle: { attempts: [] } };
test('resumeBlocked is decline once results drop, in Experiment and Automatic, even while a check fails', async t => {
  const f = clocked(t);
  for (const state of [{}, automatic]) {
    f.seed(paused(f), { ...declining, classState: { paused: paused(f), ...state } });
    assert.equal(blockedIn(f), 'decline');
    f.confirmable(false);
    assert.equal(blockedIn(f), 'decline');
    f.confirmable(true);
    await f.recheck();
    assert.equal(f.coding().paused?.code, 'unsupported', 'the field describes what resumePaused does');
  }
});

test('resumeBlocked is model when the exact model changed, including on low usage, but not in Automatic', async t => {
  // Claude's exact model can change under the same alias.
  const config = adaptiveConfig({ effort: 'high' });
  config.accounts[0].provider = 'claude';
  const f = clocked(t, config);
  const seed = state => {
    const { trial, file } = f.seed(undefined, { catalog: f.check, classState: { paused: paused(f), ...state } });
    trial.provider = 'claude';
    writeState(f.dir, [], file);
  };
  seed();
  assert.equal(blockedIn(f), undefined);
  f.check.catalog[0].comparison.exactModel = 'claude-next';
  assert.equal(blockedIn(f), 'model');
  await f.recheck();
  assert.equal(f.coding().paused.code, 'unsupported');
  f.check.capacity = { remaining: 12, code: 'low_capacity' };
  assert.equal(f.view().eligibility.reason, 'low_capacity');
  assert.equal(blockedIn(f), 'model');
  f.check.capacity = { remaining: 95 };
  f.check.catalog[0].comparison.exactModel = model;
  seed(automatic);
  f.check.catalog[0].comparison.exactModel = 'claude-next';
  assert.equal(blockedIn(f), undefined);
});

test('resumeBlocked is levels when a level was added or removed, but not in Automatic or while a check fails', async t => {
  const f = clocked(t);
  const list = (...levels) => { f.check.catalog[0].efforts = f.check.catalog[0].comparison.ordered = levels; };
  for (const levels of [['low', 'medium', 'high', 'plus', 'xhigh'], ['low', 'medium', 'high'], ['medium', 'high', 'xhigh']]) {
    list('low', 'medium', 'high', 'xhigh');
    f.seed(paused(f));
    assert.equal(blockedIn(f), undefined);
    list(...levels);
    assert.equal(blockedIn(f), 'levels', levels.join());
    await f.recheck();
    assert.equal(f.coding().paused.code, 'unsupported');
    f.check.capacity = { remaining: 12, code: 'low_capacity' };
    assert.equal(blockedIn(f), 'levels', 'low usage');
    f.check.capacity = {};
    assert.equal(f.view().eligibility.reason, 'unknown_capacity');
    assert.equal(blockedIn(f), 'levels', 'usage unknown');
    f.check.capacity = { remaining: 95 };
    f.confirmable(false);
    assert.equal(f.view().eligibility.reason, 'unconfirmed');
    assert.equal(blockedIn(f), undefined, 'unconfirmed');
    f.confirmable(true);
    f.seed(paused(f), { classState: { paused: paused(f), ...automatic } });
    assert.equal(blockedIn(f), undefined, 'automatic');
  }
});

test('resumeBlocked stays unset when low usage hides that levels cannot be confirmed', t => {
  const f = clocked(t);
  f.seed(paused(f));
  f.confirmable(false);
  for (const code of usageCodes) {
    f.check.capacity = { remaining: 12, code };
    const { reason, code: kept } = f.view().eligibility;
    assert.deepEqual([reason, kept], ['unconfirmed', code]);
    assert.equal(blockedIn(f), undefined, code);
  }
});

test('resumeBlocked stays unset for usage and judgment pauses, and once a failed catalog read hides the levels', t => {
  const f = clocked(t);
  for (const code of [...usageCodes, ...judgmentCodes]) {
    f.seed({ ...paused(f), code }, { ...declining });
    assert.equal(blockedIn(f), undefined, code);
  }
  f.seed(paused(f));
  f.check.catalog[0].comparison.ordered = f.check.catalog[0].efforts = ['low', 'medium', 'high'];
  assert.equal(blockedIn(f), 'levels');
  const { catalog } = f.check;
  for (const missing of [null, undefined]) {
    f.check.catalog = missing;
    assert.equal(blockedIn(f), undefined);
  }
  f.check.catalog = catalog;
  f.seed(undefined);
  assert.equal(blockedIn(f), undefined, 'not paused');
});

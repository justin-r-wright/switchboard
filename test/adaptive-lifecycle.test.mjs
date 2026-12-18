import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adaptiveAction, adaptiveView, adaptiveDispatch, adaptivePath, availability, readAdaptive, enrollWaiting, setWorkspace, AdaptiveConflict, AdaptiveInvalid } from '../dist/adaptive-state.js';
import { primaryKey } from '../dist/adaptive-policy.js';
import { absoluteAccount, saveConfig, settingsSnapshot } from '../dist/config.js';
import { adaptiveConfig, facts, fillComparison, seedTrial, writeState } from './adaptive-fixtures.mjs';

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
  const dispatch = (name = 'coding', routeIndex = 0) => {
    const cls = config.classes.find(c => c.name === name);
    const route = cls.routes[routeIndex];
    const account = absoluteAccount(config.accounts.find(a => a.id === route.account));
    return adaptiveDispatch(name, { routeIndex, routeKey: primaryKey(config, cls, routeIndex), account, route, resolved: route,
      checkedAt: check.now, now: check.now, job: { platform: 'multica', prompt: 'job' }, run: 'r_job-' + ++seq,
      preflight: { ...check.catalog[0], ok: true, windows: [{ remainingPercent: 90 }] } });
  };
  return { dir, config, view, act, check, dispatch };
}

test('standing Automatic reserves an account on dispatch only, including duplicate positions', async t => {
  const { view, act, dispatch, check } = fixture(t);
  await act({ action: 'mode', mode: 'automatic' });
  await act({ action: 'mode', mode: 'automatic' }, 'review');
  const before = readFileSync(adaptivePath(), 'utf8');
  assert.equal(view().trial, undefined);
  assert.equal(view().automatic.state, 'waiting');
  assert.deepEqual(availability(settingsSnapshot(), () => check).classes[0].automatic, view().automatic);
  assert.equal(readFileSync(adaptivePath(), 'utf8'), before);
  const slots = await Promise.all([dispatch(), dispatch('review'), dispatch('coding', 1)]);
  assert.equal(slots.filter(Boolean).length, 2);
  assert.ok(slots[2]);
  const waiting = slots[0] ? 'review' : 'coding';
  assert.equal(view(waiting).automatic.state, 'queued');
  check.now += 31 * day;
  assert.ok(await dispatch(waiting));
  assert.equal(readAdaptive().changes.filter(c => c.reason === 'trial_stop').length, 2);
});

import { shifted, fell, rank, contextChange } from '../dist/adaptive-lifecycle.js';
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

for (const source of ['class', 'bulk', 'v2']) test(source + ' Automatic moves past 13/20, retires a winner on CLI change and settles', async t => {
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
  assert.equal(view().next, 'high');
  assert.equal(view().automatic.reason, 'cli');
  assert.equal(view().changes[0].reason, 'cli');
  assert.deepEqual(view().automatic.pair, ['high', 'xhigh']);
  check.now += day;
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
  assert.equal(contextChange(base, { ...changed, model: base.model }), 'cli');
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

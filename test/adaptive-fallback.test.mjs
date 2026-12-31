import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adaptiveAction, adaptivePath, adaptiveView, availability, finishStop, readAdaptive, recheckPaused, recordEvidence,
  reconcileSavedRoutes, setWorkspace } from '../dist/adaptive-state.js';
import { saveConfig, settingsSnapshot } from '../dist/config.js';
import { runClass } from '../dist/router.js';
import { adaptiveConfig, buildHistory, buildTrial, facts, makeCodexHomes, operatorConfig, operatorFacts, requestedTrial, setupOpus, writeState } from './adaptive-fixtures.mjs';

function fixture(t, config = adaptiveConfig({ home: 'adaptive-cap', backup: true }), read = () => facts()) {
  const cwd = mkdtempSync(join(tmpdir(), 'route-trials-'));
  const previous = { ...process.env };
  process.env.XDG_CONFIG_HOME = join(cwd, 'config');
  process.env.XDG_STATE_HOME = join(cwd, 'state');
  t.after(() => {
    process.env = previous;
    rmSync(cwd, { recursive: true, force: true });
  });
  saveConfig(config);
  makeCodexHomes(process.env.XDG_CONFIG_HOME, config);
  const view = () => adaptiveView('coding', read);
  const act = action => adaptiveAction('coding', view().revision, view().configRevision, action, read);
  const list = () => availability(settingsSnapshot(), read);
  const workspace = mode => setWorkspace({ action: 'set', keep: true, revision: list().revision, mode, pairs: {} }, read);
  const job = async (taskId, extra) => (await runClass('coding', {
    cwd, platform: 'multica', prompt: 'fixture', origin: { agentId: 'agent-1', taskId }, ...extra,
  })).log;
  return { view, act, workspace, job, config, list, read };
}

test('a started cap reserves one excluded slot and only the completing route gets feedback', async t => {
  const f = fixture(t);
  await f.workspace('automatic');
  const [primary, backup] = f.view().routes;
  assert.equal(primary.trial, undefined);
  assert.equal(backup.trial, undefined);
  const run = await f.job('first');
  assert.deepEqual(run.attempts.map(a => [a.routeIndex, a.outcome]), [[0, 'cap'], [1, 'ok']]);
  assert.equal(run.trial, f.view().routes[1].trial.id);
  assert.notEqual(run.trial, f.view().trial.id);
  await recordEvidence({ run: run.run, source: 'user', id: 'first-pass', verdict: 'worked', revision: 1 });
  const [a, b] = f.view().routes;
  assert.equal(a.paused.code, 'cap');
  assert.equal(a.result.jobs[0].category, 'quota');
  assert.equal(a.result.jobs[0].verdict, null);
  assert.equal(a.result.jobs[0].accepted, null);
  assert.equal(b.result.jobs[0].category, 'eligible');
  assert.equal(b.result.jobs[0].verdict, 'worked');
  assert.equal(b.result.jobs[0].seconds, (Date.parse(run.attempts[1].ended) - Date.parse(run.attempts[1].started)) / 1000);
  const retry = await f.job('first');
  assert.equal(retry.attempts.at(-1).adaptive.root, run.run);
  assert.equal(f.view().routes[1].result.jobs.length, 1);
});

test('two-member group and Codex enroll independently, including after an outage with no handoff', async t => {
  const f = fixture(t, operatorConfig(), operatorFacts);
  setupOpus(process.env.XDG_CONFIG_HOME);
  await f.workspace('experiment');
  const [a, b] = f.view().routes;
  assert.deepEqual([a.trial.basis, b.trial.basis], ['requested', 'confirmed']);
  assert.deepEqual([a.candidate, b.candidate], ['medium', 'medium']);
  const first = await f.job('first');
  assert.equal(first.trial, a.trial.id);
  assert.equal(first.attempts[0].effortConfirmed, false);
  assert.equal(first.attempts[0].effortRan, undefined);
  assert.equal(f.view().routes[1].trial.pairs.jobs, 0);
  setupOpus(process.env.XDG_CONFIG_HOME, { outage: true });
  const switched = await f.job('second');
  assert.deepEqual(switched.attempts.map(a => a.routeIndex), [0, 0, 1]);
  assert.equal(switched.trial, b.trial.id);
  assert.equal(f.view().routes[1].result.jobs[0].category, 'eligible');
  assert.equal(f.view().trial.pairs.jobs, 2);
  assert.equal(f.view().result.jobs.find(j => j.root === switched.run).verdict, null);
  assert.equal(f.view().result.separation.complete, 0);
});

test('an individual opt-in reaches a grouped fallback after a preflight cap and pins its signal', async t => {
  const f = fixture(t, operatorConfig({ reverse: true }), operatorFacts);
  setupOpus(process.env.XDG_CONFIG_HOME);
  const [a, b] = f.view().routes;
  await f.act({ action: 'mode', mode: 'experiment', confirm: true, levels: ['high', 'medium'],
    catalogRevision: a.eligibility.catalogRevision,
    routePairs: [{ class: 'coding', routeIndex: 1, candidate: 'xhigh', catalogRevision: b.eligibility.catalogRevision }] });
  const first = await f.job('first');
  assert.equal(first.attempts[0].adaptive, undefined);
  assert.equal(first.attempts[1].adaptive.basis, 'requested');
  assert.equal(f.view().trial.pairs.jobs, 0);
  assert.equal(f.view().routes[1].trial.signalKind, 'output');
  writeFileSync(join(process.env.XDG_CONFIG_HOME, 'switchboard', 'first', 'cli-version'), '2.1.353');
  const upgraded = await f.job('upgrade');
  assert.equal(upgraded.trial, first.trial);
  assert.deepEqual(readAdaptive().classes.coding.fallbacks[1].trial.pairs[0].cliVersions, ['2.1.348', '2.1.353']);
  setupOpus(process.env.XDG_CONFIG_HOME, { turnUsage: { thinking_tokens: 20 } });
  await f.job('second');
  assert.equal(f.view().routes[1].paused.code, 'signal_changed');
  assert.equal(f.view().routes[1].result.separation.complete, 1);
  assert.equal(f.view().paused.code, 'cap');
});

test('duplicate targets and a second fallback use the saved index, even for concurrent jobs', async t => {
  const config = adaptiveConfig({ home: 'adaptive-preflight-cap', backup: true });
  config.classes[0].routes.splice(1, 0, { ...config.classes[0].routes[0] });
  const f = fixture(t, config);
  await f.workspace('automatic');
  assert.ok(f.view().routes.every(r => !r.trial));
  const logs = await Promise.all([f.job('a'), f.job('b')]);
  for (const run of logs) {
    assert.deepEqual(run.attempts.map(a => a.routeIndex), [0, 1, 2]);
    assert.equal(run.attempts[0].routeKey, run.attempts[1].routeKey);
    assert.equal(run.trial, f.view().routes[2].trial.id);
  }
  assert.deepEqual(f.view().routes.map(r => r.trial?.pairs.jobs), [undefined, undefined, 2]);
  assert.equal(f.view().routes[2].trial.pairs.complete, 1);
  for (const extra of [{ effortOverride: 'high' }, { resume: { provider: 'codex', account: 'backup', id: 'prior' } }, { omitContent: true }]) {
    assert.ok((await f.job('other', extra)).attempts.every(a => !a.adaptive));
  }
  const ids = await setWorkspace({ action: 'stop', revision: f.list().revision }, f.read);
  for (const id of ids) await finishStop(id);
  await assert.rejects(finishStop(ids[0]), /changed/);
  assert.deepEqual(f.view().routes.map(r => r.mode), ['off', 'off', 'off']);
});

test('a Custom edit retires only the affected binding, even when edited back', async t => {
  const f = fixture(t);
  await f.act({ action: 'mode', mode: 'experiment', confirm: true, levels: ['xhigh', 'high'],
    catalogRevision: f.view().eligibility.catalogRevision });
  const [primary, backup] = f.view().routes;
  const changed = structuredClone(f.config);
  changed.classes[0].routes[1].effort = 'high';
  await reconcileSavedRoutes(changed);
  await reconcileSavedRoutes(f.config);
  assert.equal(f.view().trial.id, primary.trial.id);
  assert.equal(f.view().routes[1].mode, 'off');
  assert.equal(f.view().routes[1].trial.id, backup.trial.id);
  assert.equal(f.view().routes[1].trial.closed.reason, 'stopped');
  await f.act({ action: 'stop' });
  assert.ok(f.view().routes.every(r => r.mode === 'off'));
});

test('Automatic adopts only a qualified fallback and withdraws it on correction', async t => {
  const config = adaptiveConfig({ home: 'adaptive-preflight-cap', backup: true });
  config.classes[0].routes[1].effort = 'xhigh';
  const f = fixture(t, config);
  await f.workspace('automatic');
  const file = readAdaptive();
  const state = file.classes.coding.fallbacks[1];
  const built = buildTrial();
  state.trial = built.trial;
  file.evidence = built.file.evidence;
  for (const run of built.runs) {
    Object.assign(run.attempts[0], { account: 'backup', routeIndex: 1, routeKey: state.route });
    run.attempts.unshift({ account: 'codex', outcome: 'cap', routeIndex: 0, routeKey: file.classes.coding.route });
  }
  writeState(process.env.XDG_STATE_HOME, built.runs, file);
  const log = await f.job('adopt');
  assert.equal(log.attempts[1].adaptive.kind, 'automatic');
  assert.equal(log.attempts[1].effortRan, 'high');
  assert.equal(f.view().applied, undefined);
  assert.equal(f.view().changes[0].routeIndex, 1);
  const root = built.runs[0].run;
  await recordEvidence({ run: root, source: 'user', id: 'first-pass', revision: 2, verdict: 'failed' });
  assert.equal(f.view().routes[1].applied, undefined);
  assert.equal(f.view().routes[1].next, 'xhigh');
  assert.deepEqual(f.view().changes.map(c => [c.reason, c.routeIndex]), [['quality', 1], ['winner', 1]]);
});

test('Recommend uses only confirmed fallback observations and ignores other slots and stale fingerprints', async t => {
  const config = adaptiveConfig({ backup: true });
  config.classes[0].routes[1] = { ...config.classes[0].routes[0] };
  const f = fixture(t, config);
  await f.act({ action: 'mode', mode: 'recommend' });
  const file = readAdaptive();
  const routeKey = file.classes.coding.fallbacks[1].route;
  const { runs, evidence } = buildHistory({ patch: () => ({ attempt: { routeIndex: 1, routeKey } }) });
  for (const run of runs) run.attempts.unshift({ routeIndex: 0, routeKey, outcome: 'cap' });
  writeState(process.env.XDG_STATE_HOME, runs, { ...file, evidence });
  assert.deepEqual(f.view().routes.map(r => [r.suggested, r.next]), [[null, 'xhigh'], ['high', 'xhigh']]);
  runs[0].attempts[1].routeKey = 'v2:' + 'a'.repeat(64);
  writeState(process.env.XDG_STATE_HOME, runs, { ...file, evidence });
  assert.equal(f.view().routes[1].suggested, null);
});

test('invalid fallback state fails closed and stays byte-identical on reads', t => {
  const f = fixture(t);
  for (const fallbacks of [{ 0: { mode: 'off' } }, { 1: { mode: 'experiment' } }, { 1: { mode: 'off', revision: 9 } }]) {
    writeState(process.env.XDG_STATE_HOME, [], { version: 2, classes: { coding: { revision: 1, mode: 'off', fallbacks } }, evidence: {} });
    const before = readFileSync(adaptivePath());
    assert.equal(f.view().error, 'state');
    assert.deepEqual(readFileSync(adaptivePath()), before);
  }
});

test('a fallback winner waits for a fresh reading above 20% and Undo leaves the primary alone', async t => {
  const config = adaptiveConfig({ backup: true });
  config.classes[0].routes[1].effort = 'xhigh';
  const f = fixture(t, config);
  await f.workspace('experiment');
  const file = readAdaptive();
  const state = file.classes.coding.fallbacks[1];
  const built = buildTrial();
  state.trial = built.trial;
  for (const run of built.runs) Object.assign(run.attempts[0], { account: 'backup', routeIndex: 1, routeKey: state.route });
  writeState(process.env.XDG_STATE_HOME, built.runs, { ...file, evidence: built.file.evidence });
  const evidence = f.view().routes[1].result.evidence;
  await assert.rejects(f.act({ action: 'apply', routeIndex: 0, evidence }), /Results changed/);
  await f.act({ action: 'apply', routeIndex: 1, evidence });
  const applied = readAdaptive();
  assert.equal(applied.classes.coding.fallbacks[1].applied.level, 'high');
  const now = Date.now();
  applied.classes.coding.fallbacks[1].paused = { code: 'low_capacity', at: new Date(now - 500).toISOString() };
  writeState(process.env.XDG_STATE_HOME, built.runs, applied);
  const check = (remaining, checkedAt = now) => recheckPaused(settingsSnapshot().revision,
    [{ name: 'coding', routeIndex: 1 }], () => ({ ...facts({ remaining }), checkedAt }));
  await check(90, now - 1000);
  await check(undefined);
  await check(20);
  assert.equal(f.view().routes[1].next, 'xhigh');
  await check(21);
  assert.equal(f.view().routes[1].next, 'high');
  await f.act({ action: 'undo', routeIndex: 1 });
  assert.equal(f.view().routes[1].next, 'xhigh');
  assert.deepEqual(readAdaptive().classes.coding.trial, file.classes.coding.trial);
});

// A class whose only route shares the coding fallback's account, saved at Low so Medium is a higher level.
function holderFixture(t) {
  const config = adaptiveConfig({ home: 'adaptive-cap', backup: true });
  config.classes.push({ name: 'holder', routes: [{ account: 'backup', model: config.classes[0].routes[1].model, effort: 'low' }] });
  const f = fixture(t, config);
  const holderView = () => adaptiveView('holder', f.read);
  const pin = (name, routeIndex, levels) => {
    const v = name === 'holder' ? holderView() : f.view();
    return adaptiveAction(name, v.revision, v.configRevision, { action: 'policy', routeIndex, policy: 'pin', confirm: true, levels,
      catalogRevision: v.routes[routeIndex].eligibility.catalogRevision }, f.read);
  };
  const holderJob = async taskId => (await runClass('holder', {
    cwd: process.env.XDG_STATE_HOME, platform: 'multica', prompt: 'fixture', origin: { agentId: 'agent-1', taskId } })).log;
  return { ...f, holderView, pin, holderJob };
}

test('a carrying fallback testing a lower level starts behind a higher-level holder', async t => {
  const f = holderFixture(t);
  await f.workspace('automatic');
  await f.pin('holder', 0, ['low', 'medium']);
  assert.ok((await f.holderJob('hold')).attempts[0].adaptive);
  assert.equal(f.holderView().automatic.state, 'testing');
  await f.pin('coding', 1, ['medium', 'low']);
  assert.equal(f.view().routes[1].automatic.state, 'waiting');
  assert.equal(f.view().routes[1].automatic.blocker, undefined);
  const run = await f.job('carried');
  assert.deepEqual(run.attempts.map(a => [a.routeIndex, a.outcome]), [[0, 'cap'], [1, 'ok']]);
  const backup = f.view().routes[1];
  assert.ok(backup.trial && !backup.trial.closed);
  assert.equal(backup.automatic.state, 'testing');
});

test('a carrying fallback testing a higher level waits behind another higher-level holder', async t => {
  const f = holderFixture(t);
  await f.workspace('automatic');
  await f.pin('holder', 0, ['low', 'medium']);
  await f.holderJob('hold');
  await f.pin('coding', 1, ['medium', 'high']);
  const queued = f.view().routes[1].automatic;
  assert.equal(queued.state, 'queued');
  assert.deepEqual([queued.blocker.class, queued.blocker.routeIndex, queued.blocker.pair], ['holder', 0, ['low', 'medium']]);
  const run = await f.job('carried');
  assert.deepEqual(run.attempts.map(a => [a.routeIndex, a.outcome]), [[0, 'cap'], [1, 'ok']]);
  assert.equal(run.attempts[1].adaptive, undefined);
  assert.equal(f.view().routes[1].trial, undefined);
});

test('a fallback trial testing a higher level holds the account for other classes', async t => {
  const f = holderFixture(t);
  await f.workspace('automatic');
  await f.pin('coding', 1, ['medium', 'high']);
  await f.job('carried');
  assert.equal(f.view().routes[1].automatic.state, 'testing');
  await f.pin('holder', 0, ['low', 'medium']);
  const queued = f.holderView().automatic;
  assert.equal(queued.state, 'queued');
  assert.deepEqual([queued.blocker.class, queued.blocker.routeIndex, queued.blocker.pair], ['coding', 1, ['medium', 'high']]);
  const list = f.list().classes;
  assert.deepEqual(list.find(c => c.class === 'holder').automatic, queued);
  assert.deepEqual(list.find(c => c.class === 'coding').routes[1].automatic, f.view().routes[1].automatic);
});

// A Claude primary with a Codex fallback, either direct or a two-member group, in a disposable home folder.
async function claudeFixture(t, { direct = false, applied = false } = {}) {
  const config = operatorConfig();
  if (direct) config.classes[0].routes[0] = { account: 'first', model: 'opus', effort: 'high' };
  const group = { routes: [{ group: 'team' }] };
  const read = (snapshot, cls, index) => index ? facts() : direct ? operatorFacts(snapshot, group, 0).members[0]
    : operatorFacts(snapshot, cls, index);
  const f = fixture(t, config, read);
  setupOpus(process.env.XDG_CONFIG_HOME);
  const home = mkdtempSync(join(tmpdir(), 'route-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  process.env.HOME = home;
  await f.workspace('experiment');
  if (applied) {
    const file = readAdaptive();
    const state = file.classes.coding;
    const { runs, trial, file: { evidence } } = requestedTrial({ config, saved: 'high', candidate: 'xhigh', seconds: { high: 100, xhigh: 80 },
      groupOf: () => 'multica|agent-1|small' + (direct ? '' : '|1') });
    const { model, catalogRevision, versions } = state.trial;
    Object.assign(trial, { model, catalogRevision, versions });
    for (const { attempts: [a] } of runs) {
      Object.assign(a, { account: 'first', model, modelRan: model, cliVersion: versions[0], routeIndex: 0, routeKey: state.route });
      if (!direct) a.adaptive.member = 1;
    }
    state.trial = trial;
    writeState(process.env.XDG_STATE_HOME, runs, { ...file, evidence });
    await f.act({ action: 'apply', routeIndex: 0, evidence: f.view().result.evidence });
  }
  const folder = (name, settings) => {
    const cwd = join(home, name);
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    if (settings) writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify(settings), { mode: 0o600 });
    return cwd;
  };
  const account = (name, content) => {
    for (const id of ['first', 'second']) writeFileSync(join(process.env.XDG_CONFIG_HOME, 'switchboard', id, name), content, { mode: 0o600 });
  };
  return { ...f, folder, account, primary: () => readAdaptive().classes.coding };
}

const blockedSettings = { hooks: { hooks: {} }, mcpServers: { mcpServers: {} } };
for (const direct of [true, false]) for (const applied of [false, true]) {
  test(`project settings leave ${applied ? 'an applied winner' : 'a running trial'} alone on a ${direct ? 'direct route' : 'group'}`, async t => {
    const f = await claudeFixture(t, { direct, applied });
    const members = direct ? 1 : 2;
    const before = structuredClone(f.primary().trial);
    for (const [key, settings] of Object.entries(blockedSettings)) {
      const run = await f.job(key, { cwd: f.folder(key, settings) });
      assert.equal(run.outcome, 'ok');
      assert.deepEqual(run.attempts.map(a => [a.provider, a.outcome]),
        [...Array(members).fill(['claude', 'skipped']), ['codex', 'ok']]);
      for (const a of run.attempts.slice(0, members)) {
        assert.equal(a.phase, 'preflight');
        assert.match(a.reason, /remove hooks and MCP server settings from project settings/);
        assert.deepEqual(a.claudeSettingsRefusal, { source: 'project', path: '.claude/settings.json', key });
        assert.equal(a.adaptive, undefined);
      }
      assert.equal(f.primary().paused, undefined);
      assert.deepEqual(f.primary().trial, before);
    }
    const next = await f.job('normal', { cwd: f.folder('normal') });
    assert.equal(next.attempts[0].provider, 'claude');
    assert.equal(next.attempts[0].adaptive?.kind, applied ? 'manual' : 'trial');
    if (!applied) assert.equal(f.primary().trial.pairs[0].runs[0], next.run);
    assert.ok(readAdaptive().changes?.every(change => change.reason !== 'resumed') ?? true);
  });
}

test('signed-out accounts and hooks in shared account settings still pause the trial', async t => {
  for (const [name, breakAccount, reason, settings] of [
    ['signed out', f => f.account('usage-recovery', 'signed-out'), /sign in/],
    ['shared hooks', f => { f.account('settings.json', '{}'); f.folder('.', { hooks: {} }); }, /remove hooks and MCP server settings/,
      { source: 'project', path: '~/.claude/settings.json', key: 'hooks' }],
    ['shared hooks without an account settings file', f => f.folder('.', { hooks: {} }), /remove hooks and MCP server settings/,
      { source: 'project', key: 'hooks' }],
  ]) await t.test(name, async t => {
    const f = await claudeFixture(t);
    breakAccount(f);
    const run = await f.job('blocked', { cwd: f.folder('normal') });
    assert.deepEqual(run.attempts.map(a => a.provider), ['claude', 'claude', 'codex']);
    assert.match(run.attempts[0].reason, reason);
    assert.deepEqual(run.attempts[0].claudeSettingsRefusal && JSON.parse(JSON.stringify(run.attempts[0].claudeSettingsRefusal)), settings);
    assert.ok(!('claudeHomeSettings' in run.attempts[0]));
    assert.equal(f.primary().paused.code, 'unsupported');
    assert.equal(f.primary().trial.pairs.length, 0);
  });
});

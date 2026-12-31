import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adapters } from '../dist/adapters/index.js';
import { absoluteAccount, configPath, saveConfig } from '../dist/config.js';
import { adaptiveAction, adaptiveView, cacheManualCatalog, readAdaptive, reconcileSavedRoutes, recordEvidence, AdaptiveConflict } from '../dist/adaptive-state.js';
import { runClass } from '../dist/router.js';
import { confirmingClaude, requestedTrial, buildHistory, buildTrial, seededRun, trialId, writeState } from './adaptive-fixtures.mjs';

const bin = fileURLToPath(new URL('./fake-cli/claude', import.meta.url));
const model = 'claude-opus-example';
const efforts = ['xhigh', 'high', 'medium', 'high'];
const provider = adapters.claude;

function fixture(t, mode) {
  const root = mkdtempSync(join(tmpdir(), 'adaptive-claude-'));
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const previous = { ...process.env };
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = join(root, 'state');
  t.after(() => {
    adapters.claude = provider;
    process.env = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const accounts = ['first', 'second'].map(id => ({ id, provider: 'claude', home: id, bin }));
  const route = { ...(mode ? { group: 'team' } : { account: 'first' }), model: 'opus', effort: mode ? 'high' : 'medium' };
  const config = { version: 1, accounts, classes: [{ name: 'coding', routes: [route] }],
    groups: [{ name: 'team', mode: mode ?? 'manual', accounts: accounts.map(a => a.id) }] };
  saveConfig(config);
  const setup = (i, patch = {}) => {
    const { home } = absoluteAccount(accounts[i]);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'adaptive.json'), JSON.stringify({ model, efforts, ...patch }));
  };
  setup(0);
  setup(1);
  let count = 0;
  const job = async (taskId = 'task-' + ++count, extra = {}) =>
    (await runClass('coding', { cwd, platform: 'multica', origin: { agentId: 'agent-1', taskId }, prompt: 'fixture', ...extra })).log;
  const sent = () => readFileSync(join(cwd, 'claude-requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  return { config, setup, job, sent };
}

test('Claude lists actual IDs, resolves the alias and labels unverified streams requested', async t => {
  const { config, job, sent } = fixture(t);
  const account = absoluteAccount(config.accounts[0]);
  const catalog = await provider.listModels(account);
  const comparison = { exactModel: model, ordered: ['medium', 'high', 'xhigh'], confirmable: false };
  assert.deepEqual(catalog.find(m => m.id === 'opus')?.comparison, comparison);
  const check = await provider.preflight(account, config.classes[0].routes[0]);
  assert.deepEqual(check.comparison, comparison);
  assert.deepEqual(check.efforts, efforts);
  const facts = { catalog, capacity: { remaining: 90 } };
  const view = adaptiveView('coding', facts);
  assert.equal(view.eligibility.basis, 'requested');
  const act = action => adaptiveAction('coding', 0, view.configRevision, action, facts);
  await assert.rejects(act({ action: 'mode', mode: 'experiment', levels: ['medium', 'high'],
    confirm: true, catalogRevision: '0'.repeat(64) }), AdaptiveConflict);
  await job('same');
  await act({ action: 'mode', mode: 'recommend' });
  await job('same');
  assert.deepEqual(sent()[0], sent()[1]);
  assert.equal(sent()[0].model, model);
});

test('Claude catalog and preflight ignore only saved effort defaults with explicit effort', async t => {
  const { config } = fixture(t);
  const account = absoluteAccount(config.accounts[0]);
  const route = config.classes[0].routes[0];
  const defaults = { effortLevel: 'high', modelSettings: { [model]: { effortLevel: 'xhigh' } } };
  for (const [settings, expected] of [
    [defaults, undefined],
    [{ ...defaults, env: { CLAUDE_CODE_EFFORT_LEVEL: 'low' } }, 'CLAUDE_CODE_EFFORT_LEVEL'],
    [{ ...defaults, modelSettings: { [model]: { effortLevel: 'high', thinkingBudget: 10 } } }, 'thinkingBudget'],
    [{ ...defaults, nested: { effortLevel: 'low' } }, 'effortLevel'],
    [{ ...defaults, showThinking: false }, 'thinking'],
  ]) {
    writeFileSync(join(account.home, 'settings.json'), JSON.stringify(settings));
    const entry = (await provider.listModels(account)).find(m => m.id === route.model);
    const check = await provider.preflight(account, route);
    assert.equal(check.ok, true);
    for (const result of [entry, check]) {
      assert.equal(result.setting, expected);
      assert.equal(result.effortOverride, !!expected);
    }
    if (!expected) assert.equal((await provider.preflight(account, { ...route, effort: null })).setting, 'effortLevel');
  }
});

// Two successful root streams on one exact model. The fake omits fields set to null.
const observed = { version: '2.1.348', requested: ['low', 'medium'], init: null, result: null };

test('Claude 2.1.348 confirms the model but neither requested effort', async t => {
  const { config, setup, job, sent } = fixture(t);
  const account = absoluteAccount(config.accounts[0]);
  const route = config.classes[0].routes[0];
  route.model = model;
  setup(0, { efforts: observed.requested, init: observed.init, result: observed.result });
  writeFileSync(join(account.home, 'cli-version'), observed.version);
  const catalog = await provider.listModels(account);
  assert.equal(catalog.find(m => m.id === model).comparison.confirmable, false);
  for (const effort of observed.requested) {
    route.effort = effort;
    saveConfig(config);
    const check = await provider.preflight(account, route);
    assert.equal(check.comparison.confirmable, false);
    const view = adaptiveView('coding', { catalog, capacity: { remaining: 90 } });
    assert.equal(view.eligibility.basis, 'requested');
    const { attempts } = await job(undefined, { noTools: true });
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].outcome, 'ok');
    assert.equal(attempts[0].modelConfirmed, true);
    assert.equal(attempts[0].effortRan, undefined);
    assert.equal(attempts[0].effortConfirmed, false);
  }
  assert.deepEqual(sent().map(r => r.effort), observed.requested);
});

test('Claude keeps older and unknown patches unconfirmed even with adjacent levels', async t => {
  const { config } = fixture(t);
  const account = absoluteAccount(config.accounts[0]);
  for (const version of ['2.1.346', '2.1.999']) {
    writeFileSync(join(account.home, 'cli-version'), version);
    const catalog = await provider.listModels(account);
    assert.equal(catalog.find(m => m.id === 'opus').comparison.confirmable, false);
    const check = await provider.preflight(account, config.classes[0].routes[0]);
    assert.equal(check.comparison.confirmable, false);
  }
});

const levels = ['medium', 'high', 'xhigh'];
const meter = remaining => remaining == null ? undefined :
  { remaining, code: remaining === 0 ? 'cap' : remaining <= 20 ? 'low_capacity' : undefined };
function facts(config, capacities = [90, 90], orders = [levels, levels]) {
  const members = config.accounts.map((_, i) => ({
    catalog: [{ id: 'opus', efforts: orders[i], comparison: { exactModel: model, ordered: orders[i], confirmable: true } }],
    capacity: meter(capacities[i]),
  }));
  return config.classes[0].routes[0].group ? { members } : members[0];
}

function trial(t, mode) {
  const f = fixture(t, mode);
  t.after(confirmingClaude(adapters));
  const view = (context = facts(f.config)) => adaptiveView('coding', context);
  const act = async (action, context = facts(f.config)) => {
    const current = view(context);
    await adaptiveAction('coding', current.revision, current.configRevision,
      { catalogRevision: current.eligibility.catalogRevision, ...action }, context);
    return view(context);
  };
  const start = () => act({ action: 'mode', mode: 'experiment', confirm: true,
    levels: mode ? ['high', 'xhigh'] : ['medium', 'high'] });
  return { ...f, view, start, act };
}

const windows = (reset, used = 10) => ({ five_hour: { utilization: used, resets_at: '2038-01-0' + reset + 'T00:00:00Z' } });

for (const mode of ['manual', 'auto']) test(mode + ' uses normal account order and pairs on saved member ordinals', async t => {
  const f = trial(t, mode);
  const before = readFileSync(configPath());
  const sequence = async prefix => {
    const runs = [];
    for (const [index, first] of [true, false, false, true].entries()) {
      f.setup(0, { windows: windows(first ? 1 : 2) });
      f.setup(1, { windows: windows(first ? 2 : 1) });
      runs.push(await f.job(prefix + index));
    }
    return runs.map(run => run.attempts[0].account);
  };
  const off = await sequence('off');
  assert.deepEqual(off, mode === 'auto' ? ['first', 'second', 'second', 'first'] : Array(4).fill('first'));
  await f.start();
  assert.deepEqual(await sequence('trial'), off);
  const requests = f.sent().slice(4);
  assert.equal(requests.length, 4);
  for (const id of new Set(off)) {
    const sent = requests.filter(r => r.mode === id);
    assert.equal(sent.filter(r => r.effort === 'high').length, sent.length / 2);
    assert.equal(sent.filter(r => r.effort === 'xhigh').length, sent.length / 2);
  }
  assert.deepEqual(f.view().trial.pairs, { total: 2, complete: 2, incomplete: 0, jobs: 4 });
  assert.ok(f.view().result.jobs.every(job => job.category === 'eligible'));
  assert.deepEqual(readFileSync(configPath()), before);
  if (mode === 'auto') {
    f.setup(0, { windows: windows(3) });
    const rerun = (await f.job('trial0')).attempts[0];
    assert.equal(rerun.account, 'second');
    assert.equal(rerun.adaptive.level, requests[0].effort);
    assert.equal(f.view().result.jobs[0].category, 'ambiguous');
    assert.equal(f.view().trial.pairs.jobs, 4);
    assert.deepEqual(readAdaptive().classes.coding.trial.pairs.map(p => p.group),
      ['multica|agent-1|small|1', 'multica|agent-1|small|2']);
  }
});

test('group uses only common immediate neighbours on a pinned model and ends on membership edits', async t => {
  const f = trial(t, 'auto');
  const context = facts(f.config, undefined, [['medium', 'high', 'max'], ['medium', 'high', 'xhigh', 'max']]);
  assert.deepEqual(f.view(context).eligibility.neighbours, ['medium']);
  context.members[1].catalog[0].comparison.exactModel = 'different';
  assert.equal(f.view(context).eligibility.reason, 'group_models');
  assert.equal(f.view(context).eligibility.member, 2);
  assert.equal(f.view(facts(f.config, undefined, [['medium', 'high'], ['high', 'xhigh']])).eligibility.reason, 'group_levels');
  delete context.members[1].catalog;
  assert.equal(f.view(context).eligibility.reason, 'unchecked');
  await f.start();
  f.setup(1, { efforts: ['medium', 'high'] });
  assert.equal((await f.job()).attempts[0].adaptive, undefined);
  assert.equal(f.view().paused.code, 'unsupported');
  await assert.rejects(f.act({ action: 'resume' }, context), AdaptiveConflict);
  const changed = structuredClone(f.config);
  changed.groups[0].accounts.reverse();
  for (const config of [changed, f.config]) {
    await reconcileSavedRoutes(config);
    saveConfig(config);
  }
  assert.equal(f.view().mode, 'off');
  assert.equal(f.view().trial.closed.reason, 'stopped');
  await f.start();
  f.setup(1, { model: 'claude-opus-drift' });
  assert.equal((await f.job()).attempts[0].adaptive, undefined);
  assert.equal(f.view().paused.code, 'unsupported');
});

test('only shared and matching family meters govern, and only the paused member can resume', async t => {
  const f = trial(t, 'auto');
  await f.start();
  f.setup(0, { windows: windows(3) });
  const family = (opus, sonnet) => f.setup(1, { windows: { ...windows(1), seven_day_opus: { utilization: opus },
    seven_day_sonnet: { utilization: sonnet } } });
  family(79, 100);
  assert.equal((await f.job()).attempts[0].adaptive.kind, 'trial');
  family(80, 0);
  assert.equal((await f.job()).attempts[0].adaptive, undefined);
  assert.equal(f.view().paused.member, 2);
  for (const remaining of [undefined, 0, 20]) {
    const context = facts(f.config, [99, remaining]);
    assert.equal(f.view(context).resume.allowed, false);
    await assert.rejects(f.act({ action: 'resume' }, context), AdaptiveConflict);
  }
  family(79, 0);
  assert.equal((await f.job()).attempts[0].adaptive.kind, 'trial');
  f.setup(1, { windows: { seven_day_opus: windows(1).five_hour } });
  assert.equal((await f.job()).attempts[0].adaptive, undefined);
  assert.equal(f.view().paused.code, 'unknown_capacity');
});

test('a capped manual primary pauses without reserving a job or adapting the secondary', async t => {
  const f = trial(t, 'manual');
  await f.start();
  f.setup(0, { windows: { ...windows(1), seven_day_opus: { utilization: 100, resets_at: '2038-01-02T00:00:00Z' } } });
  const { attempts } = await f.job();
  assert.deepEqual(attempts.map(a => a.outcome), ['cap', 'ok']);
  assert.match(attempts[0].resetAt, /^2038-01-02/);
  assert.equal(attempts[1].adaptive, undefined);
  assert.equal(f.sent()[0].effort, 'high');
  assert.equal(f.view().paused.code, 'cap');
  assert.equal(f.view().trial.pairs.jobs, 0);
  assert.deepEqual(f.view().history.rows.filter(row => row.eligible).map(row => row.member), [2]);
});

test('unconfirmed or conflicting root fields pause once and never receive replacement jobs', async t => {
  const f = trial(t);
  for (const [patch, field] of [
    [{ init: null, child: true }, 'level'], [{ init: 'medium', result: 'high' }, 'level'],
    [{ result: 'max', init: null }, 'level'], [{ models: [], child: true }, 'model'],
    [{ models: ['<synthetic>'] }, 'model'], [{ models: ['other'] }, 'model'], [{ models: [model, 'other'] }, 'model'],
  ]) {
    await f.start();
    f.setup(0, patch);
    const run = await f.job();
    assert.equal(run.outcome, 'ok');
    assert.equal(run.attempts.length, 1);
    const view = f.view();
    assert.equal(view.paused?.field, field);
    assert.equal(view.result.jobs[0].category, 'mismatch');
    f.setup(0);
    assert.equal((await f.job()).attempts[0].adaptive, undefined);
    assert.equal(f.sent().at(-1).effort, 'medium');
    assert.equal(f.view().trial.pairs.jobs, 1);
    await f.act({ action: 'stop' });
  }
  assert.equal(f.sent().length, 14);
});

test('99 direct pairs close with two jobs, opposite levels and no config change', async t => {
  const f = trial(t);
  await f.start();
  const before = readFileSync(configPath());
  const { runs, file } = buildTrial({ pairs: 99, closed: false, saved: 'medium', candidate: 'high',
    seconds: { medium: 100, high: 80 }, runPatch: () => ({ attempt: { provider: 'claude', account: 'first', model, modelRan: model } }) });
  const state = readAdaptive();
  const active = state.classes.coding.trial;
  Object.assign(active, { id: trialId, pairs: file.classes.coding.trial.pairs });
  state.evidence = file.evidence;
  writeState(process.env.XDG_STATE_HOME, runs, state);
  for (const extra of [{ effortOverride: true }, { omitContent: true }, { noTools: true },
    { resume: { account: 'first', provider: 'claude', id: 'session', class: 'coding' } }]) {
    assert.equal((await f.job(undefined, extra)).attempts[0]?.adaptive, undefined);
  }
  const count = f.sent().length;
  for (let i = 0; i < 2; i++) assert.equal((await f.job()).attempts[0].adaptive.pair, 99);
  assert.deepEqual(f.sent().slice(count).map(r => r.effort).sort(), ['high', 'medium']);
  assert.equal(f.view().trial.pairs.complete, 100);
  assert.equal(f.view().trial.closed.reason, 'pairs');
  assert.deepEqual(readFileSync(configPath()), before);
});

function sample(f, patch = {}) {
  const built = buildTrial({ config: f.config, catalog: facts(f.config), groupOf: i => 'multica|agent-1|small|' + (i ? 1 : 2),
    runPatch: (_, i) => ({ attempt: { provider: 'claude', account: i ? 'first' : 'second', model, modelRan: model } }),
    ...patch });
  Object.assign(built.trial, { provider: 'claude', model });
  return built;
}

test('a loss or an unevaluated arm on one member vetoes a pooled winner', t => {
  const f = trial(t, 'auto');
  f.config.classes[0].routes[0].effort = 'xhigh';
  saveConfig(f.config);
  for (const verdict of ['worked', 'fixes', null]) {
    const { file, runs } = sample(f, { verdict: (level, i) => level === 'high' && !i ? verdict :
      level === 'xhigh' && i > 0 && i < 8 ? 'fixes' : 'worked' });
    writeState(process.env.XDG_STATE_HOME, runs, file);
    const { result, suggested } = f.view();
    assert.ok(result.candidate.firstPass > result.saved.firstPass);
    assert.equal(result.gates.coverage.groups.length, 2);
    assert.equal(result.gates.coverage.groups[1].ok, verdict === 'worked');
    assert.equal(suggested, verdict === 'worked' ? 'high' : null);
  }
});

test('Claude correction invalidates the winner, reverts Automatic and warns on a manual choice until Undo', async t => {
  const f = trial(t, 'auto');
  f.config.classes[0].routes[0].effort = 'xhigh';
  saveConfig(f.config);
  for (const mode of ['automatic', 'manual']) {
    const { runs, file } = sample(f);
    const fix = seededRun({ run: 'r_fix-1', level: 'xhigh', started: new Date().toISOString(), seconds: 60,
      attempt: { provider: 'claude', model, modelRan: model, account: 'second', adaptive: undefined } });
    writeState(process.env.XDG_STATE_HOME, [...runs, fix], file);
    const { result, suggested, next } = f.view();
    assert.deepEqual([suggested, next, result.saved.secondsPerAcceptance, result.candidate.secondsPerAcceptance],
      ['high', 'xhigh', 100, 80]);
    const { evidence } = result;
    await f.act(mode === 'automatic' ? { action: 'mode', mode, evidence, confirm: true } : { action: 'apply', evidence });
    const run = runs[0].run;
    await recordEvidence({ run, source: 'user', id: 'first-pass', revision: 2, verdict: 'fixes' });
    await recordEvidence({ run: fix.run, source: 'user', id: 'fix', revision: 1, verdict: null, rootRun: run, accepted: true });
    const updated = f.view();
    assert.equal(updated.result.candidate.firstPass, 99);
    assert.equal(updated.result.candidate.secondsPerAcceptance, 80.6);
    assert.equal(updated.suggested, null);
    assert.equal(updated.next, mode === 'automatic' ? 'xhigh' : 'high');
    await assert.rejects(f.act({ action: 'apply', evidence }), AdaptiveConflict);
    if (mode === 'manual') {
      assert.equal(updated.applied.qualifies, false);
      assert.equal((await f.act({ action: 'undo' })).next, 'xhigh');
    }
    await f.act({ action: 'stop' });
    assert.equal(readAdaptive().classes.coding.mode, 'off');
  }
});

test('History separates accounts, deduplicates tasks, and cannot authorize adoption', async t => {
  const f = trial(t, 'auto');
  f.config.classes[0].routes[0].effort = 'xhigh';
  saveConfig(f.config);
  const { runs, evidence } = buildHistory({ patch: (_, i) => ({
    attempt: { provider: 'claude', account: i % 2 ? 'second' : 'first', model: 'opus', resolvedModel: model, modelRan: model },
  }) });
  const repeat = { ...runs[0], run: 'r_repeat' };
  const unconfirmed = { ...runs[0], run: 'r_unknown', origin: {}, attempts: [{ ...runs[0].attempts[0], effortConfirmed: false }] };
  const old = { ...runs[0], run: 'r_old', origin: {}, started: new Date(Date.now() - 31 * 86400000).toISOString() };
  writeState(process.env.XDG_STATE_HOME, [...runs, repeat, old, unconfirmed], { version: 2, classes: {}, evidence });
  const view = await f.act({ action: 'mode', mode: 'recommend' });
  assert.equal(view.suggestedSource, 'history');
  assert.deepEqual(view.history.rows.filter(row => row.eligible).map(row => [row.member, row.eligible]),
    [[1, 50], [1, 50], [2, 50], [2, 50]]);
  assert.equal(view.history.unconfirmed[0].level, 1);
  await assert.rejects(f.act({ action: 'apply', evidence: 'history' }), AdaptiveConflict);
  await assert.rejects(f.act({ action: 'mode', mode: 'automatic', confirm: true, evidence: 'history' }), AdaptiveConflict);
});

async function requested(t, mode) {
  const f = fixture(t, mode);
  const members = await Promise.all(f.config.accounts.map(async account => ({
    catalog: await provider.listModels(absoluteAccount(account)), capacity: { remaining: 90 },
  })));
  const context = mode ? { members } : members[0];
  const view = () => adaptiveView('coding', context);
  const act = async action => {
    const current = view();
    await adaptiveAction('coding', current.revision, current.configRevision,
      { catalogRevision: current.eligibility.catalogRevision, ...action }, context);
    return view();
  };
  const start = () => act({ action: 'mode', mode: 'experiment', confirm: true,
    levels: mode ? ['high', 'xhigh'] : ['medium', 'high'] });
  return { ...f, view, act, members, start };
}

test('requested Claude Auto keeps A/B/B/A order, pairs within each member and excludes a moved task', async t => {
  const f = await requested(t, 'auto');
  await f.start();
  const order = [];
  for (const [i, first] of [true, false, false, true].entries()) {
    f.setup(0, { windows: windows(first ? 1 : 2), init: null });
    f.setup(1, { windows: windows(first ? 2 : 1), init: null });
    const [a] = (await f.job('a' + i)).attempts;
    order.push(a.account);
    assert.equal(a.adaptive.basis, 'requested');
    assert.equal(a.effort, 'high');
    assert.equal(a.effortRequested, a.adaptive.level);
    assert.equal(a.effortConfirmed, false);
    assert.equal(a.effortRan, undefined);
    assert.equal(a.signal.kind, 'output');
  }
  assert.deepEqual(order, ['first', 'second', 'second', 'first']);
  for (const id of new Set(order)) {
    assert.deepEqual(f.sent().filter(r => r.mode === id).map(r => r.effort).sort(), ['high', 'xhigh']);
  }
  assert.equal(f.view().result.separation.complete, 2);
  await f.job('a1');
  assert.equal(f.view().result.separation.complete, 1);
  assert.equal(f.view().result.jobs.filter(j => j.category === 'ambiguous').length, 1);
});

for (const index of [0, 1]) {
  test('requested Auto identifies model drift on member ' + (index + 1) + ' against the pinned model', async t => {
    const f = await requested(t, 'auto');
    await f.start();
    f.setup(index, { model: 'claude-opus-changed' });
    const [attempt] = (await f.job()).attempts;
    assert.equal(attempt.adaptive, undefined);
    const { paused } = f.view();
    assert.equal(paused.code, 'model');
    assert.equal(paused.member, index + 1);
    assert.equal(paused.reportedModel, 'claude-opus-changed');
  });
}

test('requested Manual inherits only a common checked catalog and rechecks the selected version', async t => {
  const f = await requested(t, 'manual');
  writeState(process.env.XDG_STATE_HOME, [], { version: 2, mode: 'automatic', classes: {}, evidence: {} });
  assert.equal((await f.job()).attempts[0].adaptive, undefined);
  cacheManualCatalog(f.config, f.config.accounts[1], f.members[1].catalog);
  assert.equal((await f.job()).attempts[0].adaptive.basis, 'requested');
  const id = readAdaptive().classes.coding.trial.id;
  const path = join(absoluteAccount(f.config.accounts[0]).home, 'cli-version');
  writeFileSync(path, '2.1.348');
  assert.equal((await f.job()).attempts[0].adaptive.trial, id);
  f.members[0].catalog = await provider.listModels(absoluteAccount(f.config.accounts[0]));
  assert.equal(f.view().automatic.state, 'testing');
  assert.equal(f.view().result.separation.complete, 1);
  assert.deepEqual(readAdaptive().classes.coding.trial.pairs[0].cliVersions, [f.members[1].catalog[0].cliVersion, '2.1.348']);
  assert.ok(f.sent().every(r => r.mode === 'first'));
});

test('requested Claude requires a matching root and one stable signal, without replacement attempts', async t => {
  const f = await requested(t);
  for (const [patch, code] of [
    [{ models: ['other'] }, 'model'], [{ child: true, models: [] }, 'model'], [{ reject: true }, 'rejected'],
    [{ init: 'max' }, 'contradiction'], [{ turnUsage: {} }, 'signal'],
    [{ turnUsage: { thinking_tokens: -1, output_tokens: 123 } }, 'signal'],
    [{ turnUsage: { thinking_tokens: 0, output_tokens: 42 } }, 'signal_changed'],
  ]) {
    await f.start();
    if (code === 'signal_changed') await f.job();
    f.setup(0, patch);
    const run = await f.job();
    assert.equal(run.attempts.length, 1);
    assert.equal(f.view().paused?.code, code);
    assert.equal(f.view().result.jobs.at(-1).category, 'mismatch');
    f.setup(0);
    assert.equal((await f.job()).attempts[0].adaptive, undefined);
    assert.equal(f.sent().at(-1).effort, 'medium');
    await f.act({ action: 'stop' });
  }
  await f.start();
  writeFileSync(join(absoluteAccount(f.config.accounts[0]).home, 'settings.json'),
    JSON.stringify({ env: { MAX_THINKING_TOKENS: '123' } }));
  assert.equal((await f.job()).attempts[0].adaptive, undefined);
  assert.equal(f.view().paused.code, 'override');
  assert.equal(f.view().paused.setting, 'MAX_THINKING_TOKENS');
  assert.equal(f.view().trial.pairs.jobs, 0);
});

test('requested group passes 100 pairs, applies manually or automatically and records permanent reversal', async t => {
  const f = await requested(t, 'auto');
  await f.start();
  const state = readAdaptive().classes.coding;
  for (const automatic of [false, true]) {
    const { runs, trial, file } = requestedTrial({ config: f.config, saved: 'high', candidate: 'xhigh',
      seconds: { high: 100, xhigh: 80 }, groupOf: i => 'multica|agent-1|small|' + (1 + i % 2) });
    Object.assign(trial, { model, catalogRevision: state.trial.catalogRevision, versions: state.trial.versions });
    for (const run of runs) {
      const a = run.attempts[0];
      const member = a.adaptive.member = 1 + a.adaptive.pair % 2;
      Object.assign(a, { account: f.config.accounts[member - 1].id, model, modelRan: model, cliVersion: trial.versions[member - 1] });
    }
    if (automatic) {
      file.mode = 'automatic';
      file.classes.coding.source = { kind: 'follows' };
    }
    writeState(process.env.XDG_STATE_HOME, runs, file);
    const view = f.view();
    assert.equal(view.result.separation.status, 'passed');
    assert.equal(view.suggested, 'xhigh');
    const evidence = view.result.evidence;
    if (!automatic) await f.act({ action: 'apply', evidence });
    const [a] = (await f.job()).attempts;
    assert.equal(a.adaptive.kind, automatic ? 'automatic' : 'manual');
    assert.equal(a.effortRequested, 'xhigh');
    assert.equal(f.view().applied.basis, 'requested');
    const applied = readAdaptive();
    assert.equal(applied.classes.coding.trial.firstPassPairs, 10);
    for (const run of runs) run.attempts[0].signal.tokens = 100;
    writeState(process.env.XDG_STATE_HOME, runs, applied);
    await assert.rejects(f.act({ action: 'apply', evidence }), AdaptiveConflict);
    assert.equal((await f.job()).attempts[0].adaptive, undefined);
    const after = f.view();
    assert.equal(after.trial.closed.reason, 'invalid');
    assert.equal(after.changes[0].reason, 'invalid');
    assert.equal(after.trial.invalidReason, 'lost_separation');
    assert.equal(after.trial.reversed, true);
    assert.equal(after.applied, undefined);
    assert.equal(after.next, 'high');
    assert.equal(after.suggested, null);
    assert.equal(readAdaptive().classes.coding.trial.invalid.status, 'invalid');
  }
});

test('a recovered Claude meter resumes across a compatible CLI version change', async t => {
  const f = await requested(t);
  await f.start();
  f.setup(0, { windows: { five_hour: { utilization: 93 } } });
  await f.job();
  assert.equal(f.view().paused.code, 'low_capacity');
  f.setup(0, { windows: { five_hour: { utilization: 10 } } });
  writeFileSync(join(absoluteAccount(f.config.accounts[0]).home, 'cli-version'), '2.1.348');
  assert.equal((await f.job()).attempts[0].adaptive.basis, 'requested');
  assert.equal(f.view().paused, undefined);
  assert.equal(f.view().changes[0].reason, 'resumed');
});

test('a mid-launch upgrade refuses once and the next job resumes on the new checked version', async t => {
  const f = await requested(t);
  const { trial } = await f.start();
  const account = absoluteAccount(f.config.accounts[0]);
  adapters.claude = { ...provider, async run(...args) {
    writeFileSync(join(account.home, 'cli-version'), '2.1.353');
    return provider.run(...args);
  } };
  const refused = await f.job();
  assert.equal(refused.attempts.length, 1);
  assert.equal(refused.attempts[0].trialIssue, 'version_changed');
  assert.equal(f.view().paused.code, 'version_changed');
  const next = await f.job();
  assert.equal(next.attempts[0].adaptive.trial, trial.id);
  assert.equal(next.attempts[0].cliVersion, '2.1.353');
  assert.equal(f.sent().length, 1);
  assert.equal(readAdaptive().changes[0].cause, 'check');
});

test('a level missing from the model list and a local override pause, then resume at the next passing job', async t => {
  const f = await requested(t);
  const { trial } = await f.start();
  const settings = join(absoluteAccount(f.config.accounts[0]).home, 'settings.json');
  for (const [code, breakCheck, fixCheck] of [
    ['unsupported', () => f.setup(0, { efforts: ['high', 'xhigh'] }), () => f.setup(0)],
    ['override', () => writeFileSync(settings, JSON.stringify({ env: { MAX_THINKING_TOKENS: '123' } })), () => rmSync(settings)],
  ]) {
    breakCheck();
    assert.equal((await f.job()).attempts[0].adaptive, undefined);
    assert.equal(readAdaptive().classes.coding.paused.code, code);
    fixCheck();
    assert.equal((await f.job()).attempts[0].adaptive.trial, trial.id);
    assert.equal(readAdaptive().classes.coding.paused, undefined);
    assert.equal(readAdaptive().changes[0].cause, 'check');
  }
});

test('a requested job that reports another model outranks a check pause, but another check report does not', async t => {
  const f = await requested(t);
  await f.start();
  const account = absoluteAccount(f.config.accounts[0]);
  const at = () => readAdaptive().classes.coding.paused;
  // The pause starts while this job is already running.
  const during = change => {
    adapters.claude = { ...provider, async run(...args) {
      const file = readAdaptive();
      file.classes.coding.paused = { code: 'unsupported', at: new Date().toISOString() };
      writeFileSync(join(process.env.XDG_STATE_HOME, 'switchboard', 'adaptive.json'), JSON.stringify(file), { mode: 0o600 });
      change();
      return provider.run(...args);
    } };
  };
  during(() => writeFileSync(join(account.home, 'cli-version'), '2.1.353'));
  assert.equal((await f.job()).attempts[0].trialIssue, 'version_changed');
  assert.equal(at().code, 'unsupported');
  during(() => f.setup(0, { models: ['other'] }));
  await f.job();
  assert.equal(at().code, 'model');
  adapters.claude = provider;
  f.setup(0);
  assert.equal((await f.job()).attempts[0].adaptive, undefined);
  assert.equal(at().code, 'model');
});

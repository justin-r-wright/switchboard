import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adapters } from '../dist/adapters/index.js';
import { collect } from '../dist/adapters/process.js';
import { absoluteAccount, configPath, saveConfig } from '../dist/config.js';
import { adaptiveAction, adaptiveView, readAdaptive, reconcileSavedRoutes, recordEvidence, AdaptiveConflict } from '../dist/adaptive-state.js';
import { scopedCapacity } from '../dist/adaptive-policy.js';
import { runClass } from '../dist/router.js';
import { confirmingAgy, buildHistory, buildTrial, seededRun, writeState } from './adaptive-fixtures.mjs';
import { createUiServer } from '../dist/ui/server.js';
import { uiAccess } from '../dist/ui/access.js';
import { usageCacheMs } from '../dist/usage.js';
import { uiHeaders } from './ui-access.mjs';
import { fakeAgySignIn } from './fixtures/agy.mjs';

const model = 'gemini-test';
const route = { account: 'google', model, effort: 'xhigh' };
const levels = ['high', 'xhigh'];
const reset = '2038-01-01T00:00:00.000Z';
const pools = (gemini, other = 0) => [
  { name: 'Gemini Models', buckets: [{ remaining_fraction: gemini, reset_time: reset }] },
  { name: 'Claude and GPT models', buckets: [{ remaining_fraction: other }] },
];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'adaptive-agy-'));
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const previous = { ...process.env };
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = join(root, 'state');
  t.after(() => {
    process.env = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const fake = name => fileURLToPath(new URL('./fake-cli/' + name, import.meta.url));
  const accounts = [{ id: 'google', provider: 'agy', home: 'google', riskAccepted: true, bin: fake('agy') },
    { id: 'backup', provider: 'codex', home: 'adaptive-backup', bin: fake('codex') }];
  const backup = { account: 'backup', model: 'gpt-6.2-sol', effort: 'medium' };
  const config = { version: 1, accounts, classes: [{ name: 'coding', routes: [route, backup] }] };
  saveConfig(config);
  const account = absoluteAccount(accounts[0]);
  fakeAgySignIn(account.home);
  mkdirSync(absoluteAccount(accounts[1]).home, { recursive: true });
  const setup = (patch = {}) => writeFileSync(join(account.home, 'adaptive.json'), JSON.stringify({
    effort: { adjustable: true, available: ['xhigh', 'high', 'high', 'other'] },
    model: { id: model + '-xhigh', effort: 'xhigh' }, usage: { groups: pools(0.9) }, ...patch,
  }));
  setup();
  const sent = () => readFileSync(join(account.home, 'agy-requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  let count = 0;
  const job = async (taskId = 'job-' + ++count, extra = {}) =>
    (await runClass('coding', { cwd, platform: 'multica', origin: { agentId: 'agent-1', taskId }, prompt: 'fixture', ...extra })).log;
  return { account, config, cwd, setup, job, sent };
}

test('agy 1.5.31 reports a model at init and thinking token counts, but no executed effort', async t => {
  const { account, cwd, setup, sent } = fixture(t);
  for (const version of ['unknown', '1.5.30', '1.5.31']) {
    writeFileSync(join(account.home, 'cli-version'), version);
    assert.equal((await collect(account, ['--version'])).output.trim(), version);
    assert.equal((await adapters.agy.listModels(account))[0].comparison.confirmable, false);
    assert.equal((await adapters.agy.preflight(account, route)).comparison.confirmable, false);
  }
  // Both live levels had the same field shape. Model IDs and token counts here are synthetic.
  for (const effort of ['high', 'xhigh']) {
    setup({
      model: { id: model + '-' + effort, effort },
      reports: [{ model }],
      turnUsage: { thinking_tokens: 7 },
    });
    const selected = { ...route, effort };
    const attempt = await adapters.agy.run(account, selected, { cwd, platform: 'cli', prompt: 'fixture' }, () => {});
    assert.equal(attempt.outcome, 'ok');
    assert.equal(attempt.usage.agy.thinking_tokens, 7);
    assert.equal(attempt.effortRan, undefined);
    assert.equal(attempt.effortConfirmed, false);
  }
  assert.deepEqual(sent().map(r => r.effort), ['high', 'xhigh']);
});

test('agy catalog and preflight ignore only the root thinking display preference with explicit effort', async t => {
  const { account, setup } = fixture(t);
  for (const [settings, expected] of [
    [{ showThinking: false }, undefined],
    [{ showThinking: true }, undefined],
    [{ showThinking: true, thinkingEnabled: false }, 'thinkingEnabled'],
    [{ showThinking: false, effortLevel: 'high' }, 'effortLevel'],
    [{ nested: { showThinking: true } }, 'thinking'],
  ]) {
    setup({ config: { config: { useG1Credits: false, ...settings } } });
    const [entry] = await adapters.agy.listModels(account);
    const check = await adapters.agy.preflight(account, route);
    assert.equal(check.ok, true);
    for (const result of [entry, check]) {
      assert.equal(result.setting, expected);
      assert.equal(result.effortOverride, !!expected);
    }
    if (!expected) assert.equal((await adapters.agy.preflight(account, { ...route, effort: null })).setting, 'thinking');
  }
});

test('agy lists only actual neighbours and keeps lookup and stream echoes out of evidence', async t => {
  const { account, setup, job, sent } = fixture(t);
  const catalog = await adapters.agy.listModels(account);
  const comparison = { exactModel: model, ordered: levels, confirmable: false };
  assert.deepEqual(catalog[0].comparison, comparison);
  const probe = await adapters.agy.preflight(account, route);
  assert.deepEqual(probe.comparison, comparison);
  assert.deepEqual(probe.efforts, ['xhigh', 'high', 'high', 'other']);
  const facts = { catalog, capacity: scopedCapacity(account, route, probe.windows) };
  const view = adaptiveView('coding', facts);
  assert.equal(view.eligibility.basis, 'requested');
  assert.deepEqual(view.eligibility.neighbours, ['high']);
  const act = action => adaptiveAction('coding', 0, view.configRevision, action, facts);
  await assert.rejects(act({ action: 'mode', mode: 'experiment', levels, confirm: true,
    catalogRevision: '0'.repeat(64) }), AdaptiveConflict);
  setup({ reports: [] });
  await job('same');
  await act({ action: 'mode', mode: 'recommend' });
  setup({ reports: [{ model, effort: 'xhigh' }, { model: model + '-other', effort: 'high' }] });
  const log = await job('same');
  assert.equal(log.outcome, 'ok');
  assert.equal(sent().length, 2);
  assert.deepEqual(sent()[0], sent()[1]);
  assert.deepEqual(sent()[0], { model, effort: 'xhigh', settings: '{"useG1Credits":false}' });
  assert.deepEqual(adaptiveView('coding', facts).history.unconfirmed, [{ provider: 'agy', both: 1, model: 0, level: 0 }]);
  assert.equal(log.attempts[0].modelConfirmed, false);
  assert.equal(log.attempts[0].effortConfirmed, false);
  for (const effort of [{ adjustable: false, available: levels }, { adjustable: true, available: ['xhigh'] }]) {
    setup({ effort });
    const catalog = await adapters.agy.listModels(account);
    assert.deepEqual(adaptiveView('coding', { ...facts, catalog }).eligibility.neighbours, []);
    assert.equal((await adapters.agy.preflight(account, route)).ok, effort.adjustable);
  }
});

async function trial(t) {
  const f = fixture(t);
  t.after(confirmingAgy(adapters));
  const catalog = await adapters.agy.listModels(f.account);
  const facts = { catalog, capacity: { remaining: 90 } };
  const view = (context = facts) => adaptiveView('coding', context);
  const act = async (action, context = facts) => {
    const current = view(context);
    await adaptiveAction('coding', current.revision, current.configRevision,
      { catalogRevision: current.eligibility.catalogRevision, ...action }, context);
    return view(context);
  };
  const start = () => act({ action: 'mode', mode: 'experiment', levels, confirm: true });
  return { ...f, facts, view, act, start };
}

const attempt = { provider: 'agy', account: route.account, model, modelRan: model };
function seed(f, pairs = 100, extraRuns = []) {
  const built = buildTrial({ config: f.config, catalog: f.facts, pairs, closed: pairs === 100,
    runPatch: () => ({ attempt }), extraRuns });
  Object.assign(built.trial, { provider: 'agy', model });
  writeState(process.env.XDG_STATE_HOME, built.runs, built.file);
  return built;
}

test('99 pairs close on two opposite turns with one model and unchanged routes', async t => {
  const f = await trial(t);
  const before = readFileSync(configPath());
  seed(f, 99);
  for (const extra of [{ effortOverride: true }, { omitContent: true }, { noTools: true },
    { resume: { account: route.account, provider: 'agy', id: 'session', class: 'coding' } }]) {
    assert.equal((await f.job(undefined, extra)).attempts[0]?.adaptive, undefined);
  }
  const count = f.sent().length;
  for (let i = 0; i < 2; i++) {
    const { attempts } = await f.job();
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].adaptive.pair, 99);
    assert.equal(attempts[0].effortRan, f.sent().at(-1).effort);
  }
  assert.deepEqual(f.sent().slice(count).map(r => [r.model, r.effort]).sort(), levels.map(level => [model, level]));
  assert.equal(f.view().trial.pairs.complete, 100);
  assert.equal(f.view().trial.closed.reason, 'pairs');
  assert.ok(f.view().result.jobs.every(j => j.category === 'eligible'));
  assert.deepEqual(readFileSync(configPath()), before);
});

test('missing, child-only, conflicting or wrong turn fields pause without retry or replacement', async t => {
  const f = await trial(t);
  for (const reports of [[], [{ child: true, model, effort: 'high' }], [{ model }], [{ effort: 'high' }],
    [{ model: model + '-other', effort: 'high' }], [{ model, effort: 'wrong' }],
    [{ model }, { model: 'other' }], [{ model, effort: 'high' }, { model, effort: 'xhigh' }]]) {
    await f.start();
    f.setup({ reports });
    const log = await f.job();
    assert.equal(log.outcome, 'ok');
    assert.equal(log.attempts.length, 1);
    assert.equal(f.view().paused.code, 'mismatch');
    assert.equal(f.view().result.jobs[0].category, 'mismatch');
    f.setup();
    assert.equal((await f.job()).attempts[0].adaptive, undefined);
    assert.equal(f.sent().at(-1).effort, 'xhigh');
    assert.equal(f.view().trial.pairs.jobs, 1);
    await f.act({ action: 'stop' });
  }
  assert.equal(f.sent().length, 16);
});

test('only the selected pool and shared meters count, and 21% resumes automatically', async t => {
  const f = await trial(t);
  const shared = { name: 'shared', remainingPercent: 20 };
  const other = { name: 'other', remainingPercent: 90, appliesTo: { pool: 'Claude and GPT models' } };
  const matching = { name: 'selected', remainingPercent: 21, appliesTo: { pool: 'Gemini Models' } };
  assert.equal(scopedCapacity(f.account, route, [shared, other]).code, 'unknown_capacity');
  assert.equal(scopedCapacity(f.account, route, [shared, matching]).code, 'low_capacity');
  await f.start();
  assert.equal((await f.job()).attempts[0].adaptive.kind, 'trial');
  for (const [fraction, code] of [[0.20, 'low_capacity'], [undefined, 'unknown_capacity'], [0, 'cap']]) {
    const jobs = f.view().trial.pairs.jobs;
    f.setup({ usage: { groups: pools(fraction, 1) } });
    const { attempts } = await f.job();
    assert.equal(attempts[0].adaptive, undefined);
    if (attempts[1]) assert.equal(attempts[1].adaptive.kind, 'trial');
    assert.equal(f.view().paused.code, code);
    assert.equal(f.view().trial.pairs.jobs, jobs);
    if (code === 'low_capacity') assert.equal(f.sent().at(-1).effort, 'xhigh');
    else assert.equal(attempts[1].account, 'backup');
    if (code === 'cap') assert.equal(attempts[0].resetAt, reset);
    for (const windows of [[], [other], [{ ...matching, remainingPercent: 20 }]]) {
      const capacity = scopedCapacity(f.account, route, windows);
      await assert.rejects(f.act({ action: 'resume' }, { ...f.facts, capacity }), AdaptiveConflict);
    }
    f.setup({ usage: { groups: pools(0.21) } });
    assert.equal((await f.job()).attempts[0].adaptive.kind, 'trial');
  }
});

test('catalog changes pause, editing back stays Off, and credit and risk checks still refuse', async t => {
  const f = await trial(t);
  await f.start();
  f.setup({ effort: { adjustable: true, available: ['xhigh'] } });
  assert.equal((await f.job()).attempts[0].adaptive, undefined);
  assert.equal(f.view().paused.code, 'unsupported');
  assert.equal(f.view().trial.pairs.jobs, 0);
  const changed = structuredClone(f.config);
  changed.classes[0].routes[0].effort = 'high';
  for (const config of [changed, f.config]) {
    await reconcileSavedRoutes(config);
    saveConfig(config);
  }
  assert.equal(f.view().mode, 'off');
  for (const patch of [{ credits: { remaining_credits: 1 } }, { config: { config: { useG1Credits: true } } }]) {
    f.setup(patch);
    const check = await adapters.agy.preflight(f.account, route);
    assert.equal(check.ok, false);
    assert.equal(check.alarm, true);
  }
  assert.equal((await adapters.agy.preflight({ ...f.account, riskAccepted: false }, route)).reason, 'agy risk not accepted');
});

test('confirmed history counts each task once and cannot authorize Apply or Automatic', async t => {
  const f = fixture(t);
  const facts = { catalog: await adapters.agy.listModels(f.account), capacity: { remaining: 90 } };
  const { runs, evidence } = buildHistory({ patch: () => ({ attempt }) });
  const copy = (run, fields) => ({ ...runs[0], run, origin: {}, ...fields });
  const other = patch => [{ ...runs[0].attempts[0], ...patch }];
  const fix = copy('r_fix', {});
  evidence['r_fix|user|fix'] = { run: fix.run, rootRun: runs[0].run, verdict: null, source: 'user', id: 'fix',
    revision: 1, accepted: true, at: new Date().toISOString() };
  writeState(process.env.XDG_STATE_HOME, [...runs, fix, copy('r_repeat', { origin: runs[0].origin }),
    copy('r_old', { started: new Date(Date.now() - 31 * 86400000).toISOString() }),
    copy('r_trial', { trial: 't_other' }), copy('r_other', { attempts: other({ account: 'other' }) }),
    copy('r_model', { attempts: other({ model: model + '-alt', modelRan: model + '-alt' }) }),
    copy('r_fallback', { attempts: [...other({ outcome: 'cap' }), ...other({ account: 'backup' })] }),
  ], { version: 2, classes: {}, evidence });
  const act = action => {
    const view = adaptiveView('coding', facts);
    return adaptiveAction('coding', view.revision, view.configRevision, action, facts);
  };
  await act({ action: 'mode', mode: 'recommend' });
  const view = adaptiveView('coding', facts);
  assert.deepEqual(view.history.rows.map(row => [row.level, row.eligible]), [['high', 100], ['xhigh', 100]]);
  assert.equal(view.suggestedSource, 'history');
  await assert.rejects(act({ action: 'apply', evidence: 'history' }), AdaptiveConflict);
  await assert.rejects(act({ action: 'mode', mode: 'automatic', confirm: true, evidence: 'history' }), AdaptiveConflict);
});

test('a correction withdraws the winner, rolls back Automatic and warns until Undo for manual adoption', async t => {
  const f = await trial(t);
  const before = readFileSync(configPath());
  for (const mode of ['automatic', 'manual']) {
    const fix = seededRun({ run: 'r_fix', level: 'xhigh', started: new Date().toISOString(), seconds: 60,
      attempt: { ...attempt, adaptive: undefined } });
    const { runs } = seed(f, 100, [fix]);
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
  assert.deepEqual(readFileSync(configPath()), before);
});

test('workspace Automatic pauses on a missing Gemini pool and rejects stale Resume', async t => {
  const f = await trial(t);
  const secret = 'a'.repeat(64);
  const { server } = createUiServer({ secret, latest: async () => undefined });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(url, uiAccess(secret).connectKey);
  const get = async path => (await fetch(url + '/api/' + path, { headers })).json();
  const put = async (path, data) => (await fetch(url + '/api/' + path, {
    method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  })).status;
  await get('models?account=google');
  await get('doctor');
  const before = await get('adaptive/availability');
  assert.equal(await put('adaptive/all', { mode: 'experiment', keep: true, pairs: {}, confirm: true, revision: before.revision }), 200);
  const { revision } = await get('adaptive/availability');
  assert.equal(await put('adaptive/all', { mode: 'automatic', keep: true, pairs: {}, confirm: true, revision }), 200);
  f.setup({ usage: { groups: pools(undefined, 1) } });
  assert.equal((await f.job()).attempts[1].account, 'backup');
  const view = () => get('adaptive?class=coding');
  const paused = await view();
  assert.equal(paused.paused.code, 'unknown_capacity');
  assert.equal(paused.trial.pairs.jobs, 0);
  const resume = () => put('adaptive', { action: 'resume', class: 'coding',
    revision: paused.revision, configRevision: paused.configRevision });
  await get('doctor');
  assert.equal(await resume(), 409);
  f.setup({ usage: { groups: pools(0.21) } });
  await get('doctor');
  assert.equal((await view()).resume.allowed, true);
  const future = Date.now() + usageCacheMs + 1;
  const clock = t.mock.method(Date, 'now', () => future);
  assert.equal((await view()).resume.allowed, false);
  assert.equal(await resume(), 409);
  clock.mock.restore();
  await get('doctor');
  assert.equal(await resume(), 200);
  assert.equal((await f.job()).attempts[0].adaptive.kind, 'trial');
});

test('requested agy zero ties stay pending at 19 and concurrent completions permanently invalidate at 20', async t => {
  const f = fixture(t);
  f.setup({ turnUsage: { thinking_tokens: 0 }, reports: [{ model }] });
  const catalog = await adapters.agy.listModels(f.account);
  const facts = { catalog, capacity: { remaining: 90 } };
  const view = () => adaptiveView('coding', facts);
  writeState(process.env.XDG_STATE_HOME, [], { version: 2, mode: 'automatic', classes: {}, evidence: {} });
  const first = (await f.job()).attempts[0];
  assert.equal(first.effortConfirmed, false);
  assert.equal(first.effortRan, undefined);
  assert.deepEqual(first.signal, { kind: 'thinking', tokens: 0 });
  const file = readAdaptive();
  const trial = file.classes.coding.trial;
  const { runs, trial: seed } = buildTrial({ pairs: 19, closed: false });
  trial.pairs = seed.pairs;
  for (const run of runs) {
    const slot = run.attempts[0].adaptive;
    run.trial = trial.id;
    run.attempts[0] = { ...first, effortRequested: slot.level, adaptive: { ...slot, basis: 'requested', trial: trial.id } };
  }
  writeState(process.env.XDG_STATE_HOME, runs, file);
  assert.deepEqual(view().result.separation, { status: 'pending', complete: 19, wins: 0, nonTies: 0, medianLift: 0, p: 1 });
  writeFileSync(join(f.account.home, 'cli-version'), '1.5.31');
  await Promise.all([f.job(), f.job()]);
  assert.equal(readAdaptive().classes.coding.trial.invalid.complete, 20);
  assert.deepEqual(readAdaptive().classes.coding.trial.pairs[19].cliVersions, ['1.5.31', '1.5.31']);
  writeFileSync(join(f.account.home, 'cli-version'), '1.5.32');
  assert.equal(view().trial.invalidReason, 'no_separation');
  assert.equal(view().suggested, null);
  assert.equal(view().resume, undefined);
  assert.equal((await f.job()).attempts[0].adaptive, undefined);
  assert.equal(f.sent().at(-1).effort, 'xhigh');
  assert.equal(view().trial.id, trial.id);
  assert.equal(view().trial.closed.reason, 'invalid');
  const current = view();
  await assert.rejects(adaptiveAction('coding', current.revision, current.configRevision, { action: 'resume' }, facts), AdaptiveConflict);
  await assert.rejects(adaptiveAction('coding', current.revision, current.configRevision,
    { action: 'restart', levels: ['xhigh', 'high'], confirm: true, catalogRevision: current.eligibility.catalogRevision }, facts), AdaptiveConflict);
  assert.equal(view().trial.id, trial.id);
  assert.equal(view().automatic.state, 'inconclusive');
});

test('requested agy rejects session totals, unsafe counts, conflicting reports and local settings', async t => {
  const f = fixture(t);
  const catalog = await adapters.agy.listModels(f.account);
  for (const [patch, reason] of [
    [{ numTurns: 2 }, 'signal'], [{ turnUsage: { thinking_tokens: Number.MAX_SAFE_INTEGER + 1 } }, 'signal'],
    [{ reports: [{ model: 'other' }] }, 'model'], [{ reports: [{ model }, { model: 'other' }] }, 'contradiction'],
    [{ config: { config: { useG1Credits: false, effort: 'high' } } }, 'override'],
  ]) {
    const facts = { catalog, capacity: { remaining: 90 } };
    const current = adaptiveView('coding', facts);
    await adaptiveAction('coding', current.revision, current.configRevision, { action: 'mode', mode: 'experiment',
      levels, confirm: true, catalogRevision: current.eligibility.catalogRevision }, facts);
    f.setup({ turnUsage: { thinking_tokens: 3 }, ...patch });
    assert.equal((await f.job()).attempts.length, 1);
    const paused = adaptiveView('coding', facts);
    assert.equal(paused.paused?.code, reason);
    assert.equal(paused.next, 'xhigh');
    await adaptiveAction('coding', paused.revision, paused.configRevision, { action: 'stop' }, facts);
  }
});

test('scheduled agy checks never start a CLI and wait for a fresh scoped reading', async t => {
  const { capacityScheduler } = await import('../dist/ui/capacity.js');
  const f = await trial(t);
  await f.start();
  f.setup({ usage: { groups: pools(0.07, 1) } });
  await f.job();
  const path = join(f.account.home, 'agy-calls');
  const before = readFileSync(path, 'utf8');
  let now = Date.now() + 15 * 60000;
  t.mock.method(Date, 'now', () => now);
  let requests = 0;
  let reading = {};
  const scheduler = capacityScheduler(async () => { requests++; }, () => reading);
  t.after(() => scheduler.close());
  await scheduler.run();
  assert.equal(f.view().paused.code, 'low_capacity');
  now += 15 * 60000;
  reading = { ...f.facts, checkedAt: now };
  await scheduler.run();
  assert.equal(f.view().paused, undefined);
  assert.equal(requests, 0);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('a scheduled check leaves an agy check pause for the next job, but still resumes a usage pause', async t => {
  const { capacityScheduler } = await import('../dist/ui/capacity.js');
  const f = await trial(t);
  await f.start();
  f.setup({ effort: { adjustable: true, available: ['xhigh'] } });
  await f.job();
  const file = readAdaptive();
  const { paused } = file.classes.coding;
  assert.equal(paused.code, 'unsupported');
  f.setup();
  const scheduled = async code => {
    file.classes.coding.paused = { ...paused, code, at: new Date(Date.parse(paused.at) - 16 * 60000).toISOString() };
    writeState(process.env.XDG_STATE_HOME, [], file);
    // A reading is always older than the check that uses it. One stamped during the check can look like it's from the future.
    const checkedAt = Date.now();
    const scheduler = capacityScheduler(async () => assert.fail('agy has no scheduled read'), () => ({ ...f.facts, checkedAt }));
    await scheduler.run();
    scheduler.close();
    return readAdaptive().classes.coding.paused?.code;
  };
  assert.equal(await scheduled('low_capacity'), undefined);
  assert.equal(await scheduled('unsupported'), 'unsupported');
  assert.equal((await f.job()).attempts[0].adaptive.kind, 'trial');
  assert.equal(readAdaptive().classes.coding.paused, undefined);
  assert.equal(readAdaptive().changes[0].cause, 'check');
});

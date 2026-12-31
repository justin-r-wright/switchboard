import './go-usage-stub.mjs';
import test from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adapters } from '../dist/adapters/index.js';
import { absoluteAccount, configPath, saveConfig } from '../dist/config.js';
import { adaptiveAction, adaptiveView, readAdaptive, reconcileSavedRoutes, recordEvidence, AdaptiveConflict } from '../dist/adaptive-state.js';
import { primaryEligibility, scopedCapacity } from '../dist/adaptive-policy.js';
import { runClass } from '../dist/router.js';
import { buildHistory, buildTrial, seededRun, writeState } from './adaptive-fixtures.mjs';
import { createUiServer } from '../dist/ui/server.js';
import { uiAccess } from '../dist/ui/access.js';
import { usageCacheMs } from '../dist/usage.js';
import { uiHeaders } from './ui-access.mjs';

const [proof, latest] = ['2.5.1', '2.7.0'].map(version =>
  JSON.parse(readFileSync(new URL('./fixtures/opencode-go-' + version + '.json', import.meta.url))));
const provider = 'opencode-go';
const model = 'opencode-go/deepseek-v4.1-flash';
const route = { account: 'go', model, effort: 'max' };
const levels = ['high', 'max'];
const seconds = { high: 80, max: 100 };
const attempt = { provider, account: 'go', model, modelRan: model };
const fake = name => fileURLToPath(new URL('./fake-cli/' + name, import.meta.url));

function fixture(t, major = 1) {
  const root = mkdtempSync(join(tmpdir(), 'adaptive-go-'));
  const previous = { ...process.env };
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = join(root, 'state');
  const fetch = globalThis.fetch;
  let checks = 0;
  globalThis.fetch = (url, options) => {
    if (url === 'https://opencode.ai/inference/go/v1/usage') {
      checks++;
      assert.equal(options.headers.authorization, 'Bearer fixture-go');
    } else assert.equal(new URL(url).hostname, '127.0.0.1');
    return fetch(url, options);
  };
  t.after(() => {
    globalThis.fetch = fetch;
    process.env = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const accounts = [{ id: 'go', provider, home: major === 1 ? 'go-adaptive' : 'go-v2-adaptive',
    overageOffConfirmed: true, bin: fake('opencode') },
    { id: 'backup', provider: 'codex', home: 'adaptive-backup', bin: fake('codex') }];
  const config = { version: 1, accounts, classes: [{ name: 'coding', routes: [route,
    { account: 'backup', model: 'gpt-6.2-sol', effort: 'medium' }] }] };
  saveConfig(config);
  const account = absoluteAccount(accounts[0]);
  mkdirSync(absoluteAccount(accounts[1]).home, { recursive: true });
  const dir = join(account.home, 'data/opencode');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'auth.json'), JSON.stringify({ [provider]: { type: 'api', key: 'fixture-go' } }), { mode: 0o600 });
  const setup = patch => writeFileSync(join(account.home, 'go.json'), JSON.stringify({ levels: ['max', 'low', 'high'], ...patch }));
  if (major === 2) writeFileSync(join(account.home, 'cli-version'), proof.version);
  setup();
  const sent = () => readFileSync(join(account.home, 'requests'), 'utf8').trim().split('\n').map(JSON.parse);
  let count = 0;
  const job = async (extra = {}) => (await runClass('coding', { cwd: root, platform: 'multica',
    origin: { agentId: 'agent-1', taskId: 'job-' + ++count }, prompt: 'fixture', ...extra })).log;
  return { root, account, config, setup, job, sent, checks: () => checks };
}

for (const major of [1, 2]) {
  test('Go v' + major + ' ranks actual variants and keeps the exact route in Off and Recommend', async t => {
    const f = fixture(t, major);
    const adapter = adapters[provider];
    const catalog = await adapter.listModels(f.account);
    const comparison = { exactModel: model, ordered: ['low', 'high', 'max'], confirmable: true };
    assert.deepEqual(catalog.map(entry => entry.id), [model]);
    assert.deepEqual(catalog[0].comparison, comparison);
    const probe = await adapter.preflight(f.account, route);
    assert.deepEqual(probe.comparison, comparison);
    assert.deepEqual(probe.efforts, ['max', 'low', 'high']);
    const capacity = scopedCapacity(f.account, route, probe.windows);
    const facts = { catalog, capacity };
    const view = adaptiveView('coding', facts);
    assert.deepEqual(view.eligibility.neighbours, ['high']);
    assert.equal(view.eligibility.ok, true);
    const act = action => adaptiveAction('coding', view.revision, view.configRevision, action, facts);
    await f.job();
    await act({ action: 'mode', mode: 'recommend' });
    const log = await f.job();
    assert.equal(log.outcome, 'ok');
    assert.equal(f.checks(), 3);
    assert.deepEqual(f.sent(), Array(2).fill({ providerID: provider,
      [major === 1 ? 'modelID' : 'id']: 'deepseek-v4.1-flash', variant: 'max' }));
    assert.equal(log.attempts[0].modelConfirmed, true);
    assert.equal(log.attempts[0].effortConfirmed, true);
    for (const [variants, choices] of [[['max', 'low'], ['low']], [['max', 'unknown'], []], [['max'], []], [[], []]]) {
      f.setup({ levels: variants });
      const catalog = await adapter.listModels(f.account);
      assert.deepEqual(catalog[0].efforts, variants);
      assert.deepEqual(adaptiveView('coding', { catalog, capacity }).eligibility.neighbours, choices);
      if (variants.includes('unknown')) {
        const cls = { name: 'coding', routes: [{ ...route, effort: 'unknown' }] };
        assert.equal(primaryEligibility(f.config, cls, { catalog, capacity }).reason, 'unranked');
      }
    }
  });
}

test('Go v2 confirms both observed root steps against the corresponding assistant export', async t => {
  const f = fixture(t, 2);
  for (const { version, turns } of [proof, latest]) for (const turn of turns) {
    writeFileSync(join(f.account.home, 'cli-version'), version);
    const step = turn['session.step.started.data.model'];
    f.setup({ stream: [step], export: turn['assistant.model'] });
    const result = await adapters[provider].run(f.account, { ...route, effort: step.variant },
      { cwd: f.root, platform: 'cli', prompt: 'fixture' }, () => {});
    assert.equal(result.outcome, 'ok');
    assert.deepEqual([result.modelRan, result.effortRan, result.modelConfirmed, result.effortConfirmed],
      [model, step.variant, true, true]);
  }
  assert.deepEqual(f.sent().map(r => r.variant), [...levels, ...levels]);
});

for (const [major, version] of [[1, '1.20.0'], [2, latest.version], [2, 'opencode v2.10.0']]) {
  test('Go ' + version + ' confirms matching reports and rejects missing or conflicting ones', async t => {
    const f = fixture(t, major);
    writeFileSync(join(f.account.home, 'cli-version'), version);
    const id = major === 1 ? 'modelID' : 'id';
    assert.equal((await adapters[provider].listModels(f.account))[0].comparison.confirmable, true);
    for (const [patch, modelConfirmed, effortConfirmed] of [
      [{}, true, true],
      [{ stream: [{ variant: null }] }, true, false],
      [{ export: { variant: null } }, true, false],
      [{ export: { variant: '' } }, true, false],
      [{ stream: [{ variant: 'low' }, {}] }, true, false],
      [{ stream: [{ [id]: null }] }, false, true],
      [{ stream: [{ [id]: 'other' }, {}] }, false, true],
      [{ stream: [] }, false, false],
      [{ stale: true }, false, false],
    ]) {
      f.setup(patch);
      const [attempt] = (await f.job()).attempts;
      assert.deepEqual([attempt.modelConfirmed, attempt.effortConfirmed], [modelConfirmed, effortConfirmed], JSON.stringify(patch));
    }
  });
}

test('unverified Go v2 versions remain advisory and cannot confirm a matching variant', async t => {
  const f = fixture(t, 2);
  const adapter = adapters[provider];
  const version = join(f.account.home, 'cli-version');
  for (const value of ['opencode v2.4.3', 'opencode v2.5.0', 'opencode v2.5.1-rc.1', 'opencode v2.7.0-rc.1']) {
    writeFileSync(version, value);
    const facts = { catalog: await adapter.listModels(f.account), capacity: { remaining: 90 } };
    const view = adaptiveView('coding', facts);
    assert.equal(view.eligibility.reason, provider);
    assert.equal((await adapter.preflight(f.account, route)).comparison.confirmable, false);
    const act = action => adaptiveAction('coding', view.revision, view.configRevision, action, facts);
    await assert.rejects(act({ action: 'mode', mode: 'experiment', levels, confirm: true,
      catalogRevision: view.eligibility.catalogRevision }), AdaptiveConflict);
    await assert.rejects(act({ action: 'mode', mode: 'automatic', confirm: true, evidence: 'history' }), AdaptiveConflict);
    const [attempt] = (await f.job()).attempts;
    assert.deepEqual([attempt.effortRan, attempt.effortConfirmed], ['max', false]);
  }
  writeFileSync(version, 'unknown');
  await assert.rejects(adapter.listModels(f.account));
  assert.equal((await adapter.preflight(f.account, route)).ok, false);
});

async function trial(t, major = 1) {
  const f = fixture(t, major);
  const facts = { catalog: await adapters[provider].listModels(f.account), capacity: { remaining: 90 } };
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

function seed(f, pairs = 100, extraRuns = []) {
  const built = buildTrial({ config: f.config, catalog: f.facts, pairs, closed: pairs === 100,
    saved: 'max', seconds, runPatch: () => ({ attempt }), extraRuns });
  Object.assign(built.trial, { provider, model });
  writeState(process.env.XDG_STATE_HOME, built.runs, built.file);
  return built;
}

for (const major of [1, 2]) {
  test('Go v' + major + ' completes pair 100 in two turns and preserves the saved configuration', async t => {
    const f = await trial(t, major);
    const before = readFileSync(configPath());
    seed(f, 99);
    for (const extra of [{ effortOverride: true }, { omitContent: true }, { noTools: true },
      { resume: { account: 'go', provider, id: major === 1 ? 'ses_go' : 'ses_v2', class: 'coding' } }]) {
      assert.ok((await f.job(extra)).attempts.every(a => !a.adaptive));
    }
    const count = f.sent().length;
    assert.ok(f.sent().every(request => request.variant === 'max'));
    for (let i = 0; i < 2; i++) {
      const log = await f.job();
      assert.equal(log.attempts.length, 1);
      const [a] = log.attempts;
      assert.equal(a.adaptive.pair, 99);
      assert.equal(a.cliVersion, major === 1 ? '1.19.5' : '2.5.1');
      assert.equal(readAdaptive().classes.coding.trial.pairs[99].cliVersions[i], a.cliVersion);
      assert.deepEqual([a.modelRan, a.effortRan, a.modelConfirmed, a.effortConfirmed], [model, f.sent().at(-1).variant, true, true]);
    }
    const sent = f.sent().slice(count);
    assert.deepEqual(sent.map(r => r.variant).sort(), levels);
    assert.ok(sent.every(r => r.providerID + '/' + (r.modelID ?? r.id) === model));
    assert.equal(f.view().trial.pairs.complete, 100);
    assert.equal(f.view().trial.closed.reason, 'pairs');
    assert.ok(f.view().result.jobs.every(j => j.category === 'eligible'));
    assert.deepEqual(readFileSync(configPath()), before);
  });

  test('Go v' + major + ' excludes unconfirmed turns, pauses and returns to saved without retry', async t => {
    const f = await trial(t, major);
    const id = major === 1 ? 'modelID' : 'id';
    const cases = [
      [{ stream: [{ variant: null }], export: { variant: null } }, 'level'],
      [{ stream: [], export: { variant: null } }, 'model and level'],
      [{ export: { variant: null } }, 'level'],
      [{ stream: [{ variant: 'low' }], export: { variant: 'max' } }, 'level'],
      [{ stream: [{ [id]: null }] }, 'model'],
      [{ stale: true }, 'model and level'],
      [{ stream: [{ variant: 'low' }, {}] }, 'level'],
      [{ stream: [{ [id]: 'other' }, {}] }, 'model'],
      [{ stream: [{ [id]: 'other' }], export: { [id]: 'other' } }, 'model'],
      [{ stream: [{ variant: 'low' }], export: { variant: 'low' } }, 'level'],
    ];
    for (const [patch, field] of cases) {
      await f.start();
      f.setup(patch);
      const log = await f.job();
      assert.equal(log.outcome, 'ok');
      assert.equal(log.attempts.length, 1);
      const view = f.view();
      assert.equal(view.paused.code, 'mismatch');
      assert.equal(view.paused.field, field);
      assert.equal(view.result.jobs[0].category, 'mismatch');
      f.setup();
      assert.equal((await f.job()).attempts[0].adaptive, undefined);
      assert.equal(f.sent().at(-1).variant, 'max');
      assert.equal(f.view().trial.pairs.jobs, 1);
      await f.act({ action: 'stop' });
    }
    assert.equal(f.sent().length, cases.length * 2);
    f.setup({ export: { providerID: 'opencode' } });
    const log = await f.job();
    assert.equal(log.attempts.length, 1);
    assert.equal(log.attempts[0].alarm, true);
    assert.match(log.attempts[0].reason, /non-Go provider/);
  });
}

test('a Go update keeps the trial running, and an unverified version pauses it until a verified one returns', async t => {
  const f = await trial(t, 2);
  const version = join(f.account.home, 'cli-version');
  await f.start();
  const { id } = f.view().trial;
  await f.job();
  writeFileSync(version, latest.version);
  const [updated] = (await f.job()).attempts;
  assert.deepEqual([updated.adaptive.pair, updated.cliVersion, updated.modelConfirmed, updated.effortConfirmed], [0, '2.7.0', true, true]);
  assert.equal(f.view().trial.pairs.complete, 1);
  const { pairs } = readAdaptive().classes.coding.trial;
  assert.deepEqual(pairs[0].cliVersions, ['2.5.1', '2.7.0']);
  writeFileSync(version, 'opencode v2.4.3');
  const [paused] = (await f.job()).attempts;
  assert.deepEqual([paused.adaptive, paused.effortConfirmed], [undefined, false]);
  assert.equal(f.view().paused.code, 'unsupported');
  await assert.rejects(f.act({ action: 'resume' }, { ...f.facts, catalog: await adapters[provider].listModels(f.account) }), AdaptiveConflict);
  writeFileSync(version, latest.version);
  await f.act({ action: 'resume' }, { ...f.facts, catalog: await adapters[provider].listModels(f.account) });
  const resumed = readAdaptive().classes.coding.trial;
  assert.equal(resumed.id, id);
  assert.deepEqual(resumed.pairs, pairs);
  assert.equal((await f.job()).attempts[0].adaptive.pair, 1);
});

test('Go v2 pauses before assignment when the CLI drops below the verified version', async t => {
  const f = await trial(t, 2);
  await f.start();
  writeFileSync(join(f.account.home, 'cli-version'), 'opencode v2.5.0');
  const [attempt] = (await f.job()).attempts;
  assert.equal(attempt.adaptive, undefined);
  assert.equal(f.view().paused.code, 'unsupported');
  assert.equal(f.view().trial.pairs.jobs, 0);
  assert.deepEqual(f.sent().map(r => r.variant), ['max']);
});

test('Go rechecks the version, pair and Extra Usage guard before assignment and edits retire the trial', async t => {
  const f = await trial(t);
  const adapter = adapters[provider];
  await f.start();
  writeFileSync(join(f.account.home, 'cli-version'), '1.19.4');
  assert.equal((await adapter.listModels(f.account))[0].comparison.confirmable, false);
  assert.equal((await f.job()).attempts[0].adaptive, undefined);
  assert.equal(f.view().paused.code, 'unsupported');
  assert.equal(f.view().trial.pairs.jobs, 0);
  writeFileSync(join(f.account.home, 'cli-version'), '1.19.5');
  f.setup({ levels: ['low', 'max'] });
  const catalog = await adapter.listModels(f.account);
  await assert.rejects(f.act({ action: 'resume' }, { ...f.facts, catalog }), AdaptiveConflict);
  const changed = structuredClone(f.config);
  changed.classes[0].routes[0].effort = 'low';
  for (const config of [changed, f.config]) {
    await reconcileSavedRoutes(config);
    saveConfig(config);
  }
  assert.equal(f.view().mode, 'off');
  const before = f.checks();
  assert.equal((await adapter.preflight({ ...f.account, overageOffConfirmed: false }, route)).reason, 'overage attestation missing');
  assert.equal(f.checks(), before);
});

const windows = ['rolling', 'weekly', 'monthly'];
const reset = '2038-01-19T03:14:07.000Z';
function meter(field, reading) {
  const usage = Object.fromEntries(windows.map(key => [key, key === field ? reading : { percent: 0, status: 'ok' }]));
  process.env.SWITCHBOARD_TEST_GO_USAGE = JSON.stringify({ body: { usage } });
}

for (const field of windows) {
  test('Go ' + field + ' alone can cap, pause, or prevent Resume', async t => {
    const f = await trial(t);
    await f.start();
    for (const [reading, code] of [[undefined, 'unknown_capacity'], [{ percent: 80 }, 'low_capacity']]) {
      meter(field, reading);
      const jobs = f.view().trial.pairs.jobs;
      assert.equal((await f.job()).attempts[0].adaptive, undefined);
      assert.equal(f.sent().at(-1).variant, 'max');
      assert.equal(f.view().paused.code, code);
      const capacity = async () => scopedCapacity(f.account, route, (await adapters[provider].preflight(f.account, route)).windows);
      await assert.rejects(f.act({ action: 'resume' }, { ...f.facts, capacity: await capacity() }), AdaptiveConflict);
      meter(field, { percent: 79 });
      assert.equal((await f.job()).attempts[0].adaptive.kind, 'trial');
    }
    meter(field, { status: 'rate-limited', resetsAt: reset, percent: field === 'monthly' ? undefined : 1 });
    const log = await f.job();
    assert.equal(log.attempts[0].resetAt, reset);
    assert.equal(log.attempts[1].account, 'backup');
    assert.equal(log.attempts[0].adaptive, undefined);
    assert.equal(log.attempts[1].adaptive.kind, 'trial');
    assert.equal(f.view().paused.code, 'cap');
    assert.equal(f.view().trial.pairs.jobs, 2);
    assert.equal(f.checks(), 7);
  });
}

test('Go usage outage keeps ordinary fallback and pauses before assignment', async t => {
  const f = await trial(t);
  await f.start();
  process.env.SWITCHBOARD_TEST_GO_USAGE = JSON.stringify({ status: 503 });
  const log = await f.job();
  assert.equal(log.attempts[1].account, 'backup');
  assert.equal(f.view().paused.code, 'unknown_capacity');
  assert.equal(f.view().trial.pairs.jobs, 0);
  assert.equal(f.checks(), 1);
});

test('Go confirmed history counts each task once and cannot authorize Apply or Automatic', async t => {
  const f = fixture(t);
  const facts = { catalog: await adapters[provider].listModels(f.account), capacity: { remaining: 90 } };
  const { runs, evidence } = buildHistory({ count: { high: 100, max: 100 }, seconds, patch: () => ({ saved: 'max', attempt }) });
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
  assert.deepEqual(view.history.rows.map(row => [row.level, row.eligible]), [['high', 100], ['max', 100]]);
  assert.equal(view.suggestedSource, 'history');
  await assert.rejects(act({ action: 'apply', evidence: 'history' }), AdaptiveConflict);
  await assert.rejects(act({ action: 'mode', mode: 'automatic', confirm: true, evidence: 'history' }), AdaptiveConflict);
});

test('a Go correction withdraws the winner, rolls back Automatic and warns until Undo for manual adoption', async t => {
  const f = await trial(t);
  const before = readFileSync(configPath());
  for (const mode of ['automatic', 'manual']) {
    const fix = seededRun({ run: 'r_fix', level: 'max', saved: 'max', started: new Date().toISOString(), seconds: 60,
      attempt: { ...attempt, adaptive: undefined } });
    const { runs } = seed(f, 100, [fix]);
    const { result, suggested, next } = f.view();
    assert.deepEqual([suggested, next, result.saved.secondsPerAcceptance, result.candidate.secondsPerAcceptance],
      ['high', 'max', 100, 80]);
    const { evidence } = result;
    await f.act(mode === 'automatic' ? { action: 'mode', mode, evidence, confirm: true } : { action: 'apply', evidence });
    const run = runs[0].run;
    await recordEvidence({ run, source: 'user', id: 'first-pass', revision: 2, verdict: 'fixes' });
    await recordEvidence({ run: fix.run, source: 'user', id: 'fix', revision: 1, verdict: null, rootRun: run, accepted: true });
    const updated = f.view();
    assert.equal(updated.result.candidate.firstPass, 99);
    assert.equal(updated.result.gates.qualifies, false);
    assert.equal(updated.result.candidate.secondsPerAcceptance, 80.6);
    assert.equal(updated.suggested, null);
    assert.equal(updated.next, mode === 'automatic' ? 'max' : 'high');
    await assert.rejects(f.act({ action: 'apply', evidence }), AdaptiveConflict);
    if (mode === 'manual') {
      assert.equal(updated.applied.qualifies, false);
      assert.equal((await f.act({ action: 'undo' })).next, 'max');
    }
    await f.act({ action: 'stop' });
    assert.equal(readAdaptive().classes.coding.mode, 'off');
  }
  assert.deepEqual(readFileSync(configPath()), before);
});

for (const major of [1, 2]) {
  test('Go v' + major + ' workspace Automatic requires fresh, complete usage before Resume', t => checkAutomatic(t, major));
}

async function checkAutomatic(t, major) {
  const f = await trial(t, major);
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
  await get('models?account=go');
  await get('doctor');
  const before = await get('adaptive/availability');
  assert.equal(await put('adaptive/all', { mode: 'experiment', keep: true, pairs: {}, confirm: true, revision: before.revision }), 200);
  const { revision } = await get('adaptive/availability');
  assert.equal(await put('adaptive/all', { mode: 'automatic', keep: true, pairs: {}, confirm: true, revision }), 200);
  meter('rolling', undefined);
  assert.equal((await f.job()).attempts[0].adaptive, undefined);
  const view = () => get('adaptive?class=coding');
  const paused = await view();
  assert.equal(paused.paused.code, 'unknown_capacity');
  assert.equal(paused.trial.pairs.jobs, 0);
  const resume = () => put('adaptive', { action: 'resume', class: 'coding',
    revision: paused.revision, configRevision: paused.configRevision });
  await get('doctor');
  assert.equal(await resume(), 409);
  meter('rolling', { percent: 79 });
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
}

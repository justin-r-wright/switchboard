import test from 'node:test';
import { fakeAgySignIn } from './fixtures/agy.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import {
  appendFileSync, chmodSync, constants as fsConstants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  statSync, symlinkSync, truncateSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { discoverAccounts, listTemplates, loadConfig, readRuns, saveConfig, validateConfig } from '../dist/index.js';
import * as configApi from '../dist/config.js';
import { claudeAllowance } from '../dist/adapters/claude.js';
import { formatInspectCause, readHostMcpConfig } from '../dist/adapters/claude-policy.js';
import { codex, codexAllowance } from '../dist/adapters/codex.js';
import { agyAllowance } from '../dist/adapters/agy.js';
import { agyFailure, claudeFailure, codexFailure, goFailure } from '../dist/adapters/errors.js';
import { collect, killTree } from '../dist/adapters/process.js';
import { date } from '../dist/adapters/shared.js';
import { resolveExecutable } from '../dist/executables.js';
import { handoff, snapshot, unverified } from '../dist/handoff.js';
import { runClass } from '../dist/router.js';
import { sideEffect } from '../dist/sidefx.js';
import { recordCap, startCapRecheck } from '../dist/state.js';
import { openTimeline, pruneTimelines, readProviderLog, readTimeline, retention } from '../dist/timeline.js';
import { trackSessions } from '../dist/usage.js';
import { assertDiagnostic, assertPrivateDiagnostic, assertSavedDiagnostic, diagnosticNodeArgs, diagnostics, prepareDiagnostic } from './codex-diagnostics-fixtures.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const shim = fileURLToPath(new URL('../dist/shim/claude.js', import.meta.url));
const goUsageStub = fileURLToPath(new URL('./go-usage-stub.mjs', import.meta.url));
const reset = '2038-01-19T03:14:07.000Z';
const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--permission-mode', 'bypassPermissions', '--disallowedTools', 'AskUserQuestion', '--model', 'coding'];

function fixture(t, accounts, classes, { git = false, nodeArgs: fixtureNodeArgs = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-test-'));
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const attemptsDir = join(root, 'attempts');
  mkdirSync(attemptsDir);
  const oldConfig = process.env.XDG_CONFIG_HOME;
  const oldState = process.env.XDG_STATE_HOME;
  const cleanups = [];
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = join(root, 'state');
  t.after(async () => {
    await Promise.all(cleanups.map(cleanup => cleanup()));
    if (oldConfig == null) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = oldConfig;
    if (oldState == null) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = oldState;
    rmSync(root, { recursive: true, force: true });
  });
  if (git) execFileSync('git', ['init', '-q', ...(git === 'empty' ? ['--template='] : [])], { cwd });
  function config(next = classes) { saveConfig({ version: 1, accounts, classes: next }); }
  if (classes) config();
  for (const account of accounts.filter(account => account.provider === 'agy')) {
    if (!account.home.startsWith('/')) fakeAgySignIn(join(root, 'config', 'switchboard', account.home));
  }
  for (const account of accounts.filter(account => account.provider === 'codex')) {
    if (!account.home.startsWith('/')) mkdirSync(join(root, 'config', 'switchboard', account.home), { recursive: true });
  }
  for (const account of accounts.filter(account => account.provider === 'opencode-go')) {
    if (!account.home.startsWith('/')) {
      const dir = join(root, 'config', 'switchboard', account.home, 'data', 'opencode');
      mkdirSync(dir, { recursive: true });
      const authPath = join(dir, 'auth.json');
      if (!existsSync(authPath)) {
        writeFileSync(authPath, JSON.stringify({ 'opencode-go': { type: 'api', key: 'oc_sk_fixture_test_key_00000001' } }), { mode: 0o600 });
      }
    }
  }
  function start(bin, argv, input, env = {}, workdir = cwd, onEvent, nodeArgs = []) {
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('MULTICA_')));
    const child = spawn(process.execPath, ['--import', goUsageStub, ...fixtureNodeArgs, ...nodeArgs, bin, ...argv], {
      cwd: workdir, timeout: 25_000,
      env: { ...inherited, TMPDIR: attemptsDir, MULTICA_TOKEN: 'fixture-token', MULTICA_CLI_PATH: join(root, 'multica'), ...env },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    if (onEvent) createInterface({ input: child.stdout }).on('line', line => onEvent(JSON.parse(line)));
    child.stderr.on('data', chunk => { stderr += chunk; });
    const result = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
    if (input) child.stdin.write(JSON.stringify(input) + '\n');
    else child.stdin.end();
    return { child, result };
  }
  const execute = (...args) => start(...args).result;
  const startShim = (flags = [], message = 'fixture prompt', env, workdir, onEvent, nodeArgs) => start(shim, [...args, ...flags],
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: message }] } }, env, workdir, onEvent, nodeArgs);
  const command = (...args) => execute(cli, args);
  return {
    root, cwd, config, command, commandWith: (argv, env) => execute(cli, argv, undefined, env), cleanups, attemptsDir, run: (name = 'coding', env) => execute(cli, ['run', name, '--', 'fixture prompt'], undefined, env),
    startShim, shim: (flags, message, onEvent, env, nodeArgs) => startShim(flags, message, env, undefined, onEvent, nodeArgs).result,
    log: () => readRuns(1)[0],
    configPath: join(root, 'config', 'switchboard', 'config.json'),
    state: name => join(root, 'state', 'switchboard', name),
  };
}

function account(id, provider = 'claude', mode = 'ok', extra = {}) {
  const bin = provider === 'opencode-go' ? 'opencode' : provider;
  return {
    id, provider, home: mode, bin: fileURLToPath(new URL(`./fake-cli/${bin}`, import.meta.url)),
    ...extra,
  };
}
function route(account, model = 'haiku', effort = 'low') { return { account, model, effort }; }
function coding(...routes) { return [{ name: 'coding', routes }]; }

test('priority groups preserve legacy config and explicit Manual across saves', t => {
  const accounts = [account('a')];
  const classes = coding(route('a'));
  const f = fixture(t, accounts, classes);
  const saved = () => JSON.parse(readFileSync(f.configPath, 'utf8'));
  const legacy = { version: 1, accounts, classes };
  assert.deepEqual(loadConfig(), legacy);
  saveConfig(loadConfig());
  assert.deepEqual(saved(), legacy);
  for (const mode of [undefined, 'manual']) {
    const group = { name: 'g', accounts: ['a'], ...(mode === undefined ? {} : { mode }) };
    saveConfig({ ...legacy, groups: [group] });
    assert.deepEqual(loadConfig().groups, [group]);
    assert.deepEqual(saved().groups, [group]);
  }
});

test('Manual group members fail over in the saved order, then to the next class route', async t => {
  const accounts = [account('a', 'claude', 'cap'), account('b'), account('c', 'codex', 'codex')];
  const classes = coding({ group: 'g', model: 'haiku', effort: 'high' }, route('c', 'gpt-6.2-sol', 'xhigh'));
  const f = fixture(t, accounts);
  const config = { version: 1, accounts, classes, groups: [{ name: 'g', accounts: ['a', 'b'] }] };
  const attempts = () => f.log().attempts.map(({ account, provider, model, effort }) => [account, provider, model, effort]);
  saveConfig(config);
  assert.equal((await f.run()).code, 0);
  assert.deepEqual(attempts(), [['a', 'claude', 'haiku', 'high'], ['b', 'claude', 'haiku', 'high']]);

  accounts[1].home = 'cap';
  saveConfig(config);
  assert.equal((await f.run()).code, 0);
  assert.deepEqual(attempts(), [['a', 'claude', 'haiku', 'high'], ['b', 'claude', 'haiku', 'high'],
    ['c', 'codex', 'gpt-6.2-sol', 'xhigh']]);
});

test('Claude preflight refusals skip the account and fall through the saved routes', async t => {
  const accounts = [account('a', 'claude', 'first-signed-out'), account('b'), account('c', 'codex', 'codex')];
  const classes = coding({ group: 'g', model: 'haiku', effort: 'high' }, route('c', 'gpt-6.2-sol', 'xhigh'));
  const f = fixture(t, accounts);
  const config = { version: 1, accounts, classes, groups: [{ name: 'g', accounts: ['a', 'b'] }] };
  const attempts = () => f.log().attempts.map(({ account, outcome }) => [account, outcome]);

  saveConfig(config);
  let result = await f.run();
  assert.equal(result.code, 0, result.stdout || result.stderr);
  assert.deepEqual(attempts(), [['a', 'skipped'], ['b', 'ok']]);
  assert.match(f.log().attempts[0].reason, /sign in to the selected/);

  accounts[1].home = 'policy-prerelease';
  saveConfig(config);
  result = await f.run();
  assert.equal(result.code, 0, result.stdout || result.stderr);
  assert.deepEqual(attempts(), [['a', 'skipped'], ['b', 'skipped'], ['c', 'ok']]);
  assert.match(f.log().attempts[1].reason, /installed version 2\.1\.333-rc\.1/);
  assert.deepEqual(recordedUsage(f).slice(0, 2), [
    { attempt: 0, account: 'a', source: 'none' },
    { attempt: 1, account: 'b', source: 'none' },
  ]);
});

test('Claude logs a refusal kind and redacted get_usage payload when the overage guard refuses', async t => {
  for (const [mode, phase, outcome, kind] of [
    ['usage-unverified', 'preflight', 'skipped', 'unreadable'],
    ['policy-overage', undefined, 'other', 'overage_on'],
  ]) {
    await t.test(mode, async t => {
      const f = claudePolicyFixture(t, mode);
      const result = await f.shim();
      assert.equal(result.code, phase === 'preflight' ? 0 : 1, result.stdout || result.stderr);
      const stored = await f.command('log', '--last', '1', '--json');
      const [attempt, backup] = JSON.parse(stored.stdout)[0].attempts;
      assert.equal(attempt.phase, phase);
      assert.equal(attempt.outcome, outcome);
      assert.equal(attempt.claudeRefusalKind, kind);
      const payload = JSON.parse(attempt.claudeUsageDiagnostic);
      assert.deepEqual(payload, {
        rate_limits_available: phase !== 'preflight',
        rate_limits: {
          five_hour: { utilization: 10 },
          extra_usage: { is_enabled: phase !== 'preflight', credits_can_pay: 'no' },
          spend: { enabled: false },
          model_scoped: [{ utilization: 42, resets_at: reset }],
        },
      });
      if (backup) assert.equal(backup.claudeUsageDiagnostic, undefined);
      const humanLog = await f.command('log', '--last', '1');
      assert.match(humanLog.stdout, /Claude get_usage: .*"rate_limits_available"/);
      assert.doesNotMatch(stored.stdout + humanLog.stdout, /fixture private/);
      assert.doesNotMatch(result.stdout + result.stderr, /rate_limits_available|fixture private/);
    });
  }
});

test('Claude doctor exposes distinct preflight refusals for each account', async t => {
  const cases = [
    ['healthy', 'ok', undefined],
    ['extra', 'extra', 'overage_on'],
    ['spend', 'spend', 'spend_on'],
    ['usage', 'usage-unverified', 'unreadable'],
    ['login', 'first-signed-out', 'signed_out'],
    ['identity', 'auth-identity', 'identity_mismatch'],
    ['usage-error', 'usage-error', 'unreadable'],
  ];
  const f = fixture(t, cases.map(([id, mode]) => account(id, 'claude', mode)), coding(route('healthy')));
  const errorFixture = join(f.root, 'config', 'switchboard', 'usage-error');
  mkdirSync(errorFixture, { recursive: true });
  writeFileSync(join(errorFixture, 'usage-recovery'), 'unknown');
  const result = await f.command('doctor', '--json');
  assert.equal(result.code, 0, result.stderr);
  const { accounts } = JSON.parse(result.stdout);
  assert.deepEqual(accounts.map(({ id, claudeRefusalKind }) => [id, claudeRefusalKind]), cases.map(([id, , kind]) => [id, kind]));
  assert.equal(accounts[0].usable, true);
  assert.equal(JSON.parse(accounts[1].claudeUsageDiagnostic).rate_limits.extra_usage.is_enabled, true);
  assert.equal(JSON.parse(accounts[2].claudeUsageDiagnostic).rate_limits.spend.enabled, true);
  assert.equal(JSON.parse(accounts[3].claudeUsageDiagnostic).rate_limits_available, false);
  assert.equal(accounts[4].subscription, false);
  assert.deepEqual(JSON.parse(accounts[6].claudeUsageDiagnostic), { subtype: 'error' });
  assert.doesNotMatch(result.stdout, /fixture private|fixture-other-org-id/);
});

test('changing one Manual group order takes effect on the next run without editing the class', async t => {
  const accounts = [account('a'), account('b')];
  const classes = coding({ group: 'g', model: 'haiku', effort: 'low' });
  const f = fixture(t, accounts);
  const group = { name: 'g', accounts: ['a', 'b'], mode: 'manual' };
  const config = { version: 1, accounts, classes, groups: [group] };
  for (const order of [['a', 'b'], ['b', 'a']]) {
    group.accounts = order;
    saveConfig(config);
    assert.equal((await f.run()).code, 0);
    assert.deepEqual(f.log().attempts.map(attempt => attempt.account), [order[0]]);
    assert.equal(readTimeline(f.log().run).some(event => event.type === 'auto_order'), false);
    assert.deepEqual(loadConfig().classes, classes);
  }
});

const resetSoon = '2038-01-18T03:14:07.000Z';
for (const [name, a, b, order, reason] of [
  ['sorts available members by reset', [true, reset], [true, resetSoon], ['b', 'a'], 'soonest_reset'],
  ['puts the only member with quota first', [false, resetSoon], [true, reset], ['b', 'a'], 'only_one_with_quota'],
  ['keeps the saved order when neither has quota', [false, reset], [false, resetSoon], ['a', 'b'], 'none_with_quota'],
  ['keeps the saved order when no resets are known', [true], [true], ['a', 'b'], 'no_reset_data'],
  ['breaks reset ties by the saved order', [true, reset], [true, reset], ['a', 'b'], 'soonest_reset'],
  ['puts members with reset data first', [true], [true, reset], ['b', 'a'], 'soonest_reset'],
]) {
  test(`autoOrder ${name}`, () => {
    const members = [a, b].map(([hasQuota, resetAt], index) => ({ account: ['a', 'b'][index], hasQuota, resetAt }));
    assert.deepEqual(configApi.autoOrder(members), { order, reason });
  });
}

test('auto ordering uses a member’s latest window reset', () => {
  assert.equal(configApi.memberReset([
    { name: 'weekly', resetAt: '2038-01-19T06:00:00.000Z' },
    { name: 'short', resetAt: '2038-01-13T07:00:00.000Z' }, { name: 'unknown' },
  ]), '2038-01-19T06:00:00.000Z');
  assert.equal(configApi.memberReset([{ name: 'unknown' }]), undefined);
});

test('auto groups reevaluate quota on each run and leave other groups on Manual', async t => {
  const accounts = [account('a', 'claude', 'usage-demo'), account('b', 'claude', 'usage-soon')];
  const group = { name: 'g', accounts: ['a', 'b'], mode: 'auto' };
  const classes = [...coding({ group: 'g', model: 'haiku', effort: 'low' }),
    { name: 'manual', routes: [{ group: 'h', model: 'haiku', effort: 'low' }] }];
  const config = { version: 1, accounts, classes, groups: [group, { name: 'h', accounts: ['a', 'b'] }] };
  const f = fixture(t, accounts);
  const homes = join(f.root, 'config', 'switchboard');
  for (const mode of ['usage-demo', 'usage-soon', 'usage-soon-out']) mkdirSync(join(homes, mode), { recursive: true });
  const reads = mode => readFileSync(join(homes, mode, 'usage-reads'), 'utf8').trim().split('\n').length;
  const check = async (cls, account, auto) => {
    assert.equal((await f.run(cls)).code, 0);
    assert.deepEqual(f.log().attempts.map(attempt => attempt.account), [account]);
    const events = readTimeline(f.log().run);
    const autoIndex = events.findIndex(event => event.type === 'auto_order');
    if (auto) {
      assert.ok(autoIndex > 0 && events[autoIndex + 1].type === 'attempt_start');
      const { t: _time, ...event } = events[autoIndex];
      assert.deepEqual(event, { type: 'auto_order', group: 'g', ...auto });
    } else {
      assert.equal(autoIndex, -1);
    }
  };
  saveConfig(config);
  await check('coding', 'b', { order: ['b', 'a'], reason: 'soonest_reset' });
  assert.equal(reads('usage-demo'), 1);
  assert.equal(reads('usage-soon'), 1);
  await check('manual', 'a');
  assert.equal(reads('usage-demo'), 2);
  assert.equal(reads('usage-soon'), 1);

  accounts[1].home = 'usage-soon-out';
  saveConfig(config);
  await check('coding', 'a', { order: ['a', 'b'], reason: 'only_one_with_quota' });

  delete group.mode;
  saveConfig(config);
  await check('coding', 'a');
});

test('shim labels a priority group class like the equivalent direct routes', t => {
  const accounts = [account('a'), account('b'), account('c', 'codex', 'codex')];
  const f = fixture(t, accounts);
  const list = () => {
    const result = spawnSync(process.execPath, [shim, '--input-format', 'stream-json', '--output-format', 'stream-json'], {
      cwd: f.cwd, encoding: 'utf8', timeout: 5_000,
      input: JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'list_models' } }) + '\n',
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).response.response.models;
  };
  const tail = route('c', 'gpt-example');
  f.config(coding(route('a'), route('b'), tail));
  const direct = list();
  saveConfig({ version: 1, accounts, groups: [{ name: 'g', accounts: ['a', 'b'], mode: 'auto' }],
    classes: coding({ group: 'g', model: 'haiku', effort: 'low' }, tail) });
  assert.deepEqual(list(), direct);
});

test('completed Claude attempts retain timing and only normalized reported token counts', async t => {
  const f = fixture(t, [account('claude', 'claude', 'analytics-tokens')], coding(route('claude')));
  assert.equal((await f.run()).code, 0);
  const run = f.log();
  const [attempt] = run.attempts;
  assert.ok(Date.parse(run.started) <= Date.parse(attempt.started));
  assert.ok(Date.parse(attempt.started) <= Date.parse(attempt.ended));
  assert.ok(Date.parse(attempt.ended) <= Date.parse(run.ended));
  assert.deepEqual(attempt.tokens, { input: 0, output: 30, cacheRead: 500, cacheWrite: 15 });
  assert.equal(attempt.claudeResult, undefined);
});

test('provider typed failures and billing guards use captured protocol shapes', () => {
  assert.equal(claudeFailure({ rate_limit_info: { status: 'rejected', resetsAt: 2147483647 } }, '', 'haiku').resetAt, reset);
  assert.equal(claudeFailure({ type: 'result', is_error: true, subtype: 'success', error: 'server_error' }, '', 'haiku').outcome, 'outage');
  assert.equal(claudeFailure({ rate_limit_info: { status: 'allowed', isUsingOverage: true } }, '', 'haiku').outcome, 'cap');
  assert.equal(claudeFailure({ error: 'invalid_request' }, "You've hit your usage limit", 'haiku').outcome, 'other');
  const claudeUsage = { rate_limits: { extra_usage: { is_enabled: true }, spend: { enabled: false } } };
  assert.equal(claudeAllowance(claudeUsage, 'haiku').failure.outcome, 'other');
  claudeUsage.rate_limits.extra_usage.is_enabled = false;
  assert.equal(claudeAllowance(claudeUsage, 'haiku').failure, undefined);
  assert.equal(codexFailure({ codexErrorInfo: 'usageLimitExceeded' }).outcome, 'cap');
  assert.equal(codexFailure({ codexErrorInfo: 'serverOverloaded' }).outcome, 'outage');
  assert.equal(codexFailure({ message: 'You’ve hit your usage limit' }).outcome, 'cap');
  assert.equal(codexFailure({ message: 'Quota exceeded. Check your plan and billing details.' }).alarm, true);
  const codexUsage = { limitId: 'codex', primary: { usedPercent: 5, resetsAt: 2147483647 } };
  const codexCredits = { ...codexUsage, credits: { hasCredits: true, unlimited: false } };
  assert.equal(codexAllowance({ ordinaryUsageAllowed: true, rateLimits: codexCredits }, 'gpt').failure, undefined);
  assert.equal(codexAllowance({ ordinaryUsageAllowed: true, rateLimits: codexUsage }, 'gpt').failure, undefined);
  const codexCap = codexAllowance({ ordinaryUsageAllowed: false, rateLimits: codexCredits }, 'gpt').failure;
  assert.equal(codexCap.outcome, 'cap');
  assert.equal(codexCap.resetAt, reset);
  assert.equal(goFailure({ data: { statusCode: 429, responseBody: '{"name":"GoUsageLimitError"}' } }).outcome, 'cap');
  assert.equal(goFailure({ action: { reason: 'account_rate_limit' }, next: 2147483647000 }).resetAt, reset);
  assert.equal(goFailure({ name: 'CreditsError', statusCode: 401 }).alarm, true);
  assert.equal(agyFailure(3, { code: 'RESOURCE_EXHAUSTED', retryable: false }, '').outcome, 'cap');
  assert.equal(agyFailure(3, { code: 'RESOURCE_EXHAUSTED', retryable: true }, '').outcome, 'outage');
  assert.equal(agyFailure(3, {}, 'Your AI credits balance is too low to continue.').alarm, true);
  assert.equal(agyFailure(3, { status: 403 }, 'Account disabled for violating the Terms of Service').blockProvider, true);
  const data = { groups: [{ name: 'Gemini Models', buckets: [{ remaining_fraction: 0, reset_time: reset }] }] };
  assert.equal(agyAllowance(data, 'gemini-test').failure.resetAt, reset);
});

test('provider reset timestamps at or before the epoch are unknown', () => {
  const epoch = '1970-01-01T00:00:00Z';
  assert.equal(date(0), undefined);
  assert.equal(date(-1), undefined);
  assert.equal(date(epoch), undefined);
  assert.equal(date(reset), reset);
  const data = { groups: [{ name: 'Claude and GPT models', buckets: [
    { window: '5h', remaining_fraction: 1, reset_time: epoch },
  ] }] };
  assert.equal(agyAllowance(data, '').windows[0].resetAt, undefined);
});

test('templates validate and the empty state reports the config path', async t => {
  const f = fixture(t, [], undefined);
  const templates = listTemplates();
  assert.deepEqual(templates.map(template => [template.classes[0].name, template.purpose, template.classes[0].purpose]), [
    ['coding', 'Writing and fixing code', undefined],
    ['design', 'UI design and mockups', undefined],
    ['gigachad', 'Hardest problems, max thinking', undefined],
    ['operator', 'Coordination and triage', undefined],
    ['pilot', 'Browser and computer use', undefined],
    ['planner', 'Planning and specs', undefined],
    ['research', 'Web research', undefined],
    ['security', 'Security review', undefined],
    ['verifier', 'Testing changes end to end', undefined],
  ]);
  assert.deepEqual(templates.find(template => template.classes[0].name === 'pilot').classes[0].requires, ['browser']);
  const doctor = await f.command('doctor');
  assert.equal(doctor.code, 0);
  assert.match(doctor.stdout, /No config exists yet at .*switchboard\/config.json/);
  assert.throws(() => validateConfig({ version: 1, accounts: [account('go', 'opencode-go')], classes: coding(route('go', 'opencode/zen')) }),
    error => error.path === 'classes[0].routes[0].model' && /coding.*pay-as-you-go/.test(error.message));
});

test('account-specific cap isolation and config edits on the next run', async t => {
  const f = fixture(t, [account('first', 'claude', 'cap'), account('second'), account('third')],
    coding(route('first'), route('second')));
  assert.equal((await f.run()).code, 0);
  const initial = f.log();
  assert.deepEqual(initial.attempts.map(attempt => attempt.outcome), ['cap', 'ok']);
  assert.equal(initial.attempts[0].resetAt, reset);
  assert.equal(initial.attempts[1].modelRan, 'claude-haiku-example');
  assert.equal(initial.attempts[1].apiKeySource, 'none');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(f.state('caps.json')))), ['first:*']);
  const doctor = JSON.parse((await f.command('doctor', '--json')).stdout);
  assert.deepEqual(doctor.accounts.map(account => account.caps.length), [0, 0, 0]);
  f.config(coding(route('third', 'haiku', 'high'), route('second')));
  assert.equal((await f.run()).code, 0);
  assert.equal(f.log().attempts[0].account, 'third');
  f.config(coding(route('third', 'haiku', 'low'), route('second')));
  assert.equal((await f.run()).code, 0);
  assert.equal(f.log().attempts[0].effortRan, 'low');
  assert.equal(statSync(f.state('caps.json')).mode & 0o777, 0o600);
  assert.equal(statSync(f.state('runs.jsonl')).mode & 0o777, 0o600);
  assert.equal(statSync(f.configPath).mode & 0o777, 0o600);
});

const agyCapReason = 'agy Gemini Models quota exhausted';

test('a stored agy pool cap is lifted and the route runs when quota is back', async t => {
  const f = fixture(t, [account('agy', 'agy', 'ok', { riskAccepted: true }), account('backup')],
    coding(route('agy', 'gemini-test'), route('backup')));
  await recordCap('agy', 'Gemini Models', agyCapReason, reset);
  const run = await f.run();
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(f.log().attempts.map(attempt => [attempt.account, attempt.outcome]), [['agy', 'ok']]);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(f.state('caps.json'))), 'agy:Gemini Models'), false);
  assert.equal(existsSync(join(f.cwd, 'agy-turn')), true);
});

test('an exhausted agy pool keeps its stored cap and fails over with its stored reset', async t => {
  const f = fixture(t, [account('agy', 'agy', 'cap', { riskAccepted: true }), account('backup')],
    coding(route('agy', 'gemini-test'), route('backup')));
  await recordCap('agy', 'Gemini Models', agyCapReason, reset);
  const run = await f.run();
  assert.equal(run.code, 0, run.stderr);
  const { attempts } = f.log();
  assert.deepEqual(attempts.map(attempt => [attempt.account, attempt.outcome]), [['agy', 'skipped'], ['backup', 'ok']]);
  assert.equal(attempts[0].reason, agyCapReason);
  assert.equal(attempts[0].resetAt, reset);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(f.state('caps.json'))), 'agy:Gemini Models'), true);
  assert.equal(existsSync(join(f.cwd, 'agy-turn')), false);
});

test('auto groups include an agy member whose stored pool cap was lifted', async t => {
  const accounts = [account('agy', 'agy', 'ok', { riskAccepted: true }),
    account('backup', 'agy', 'backup', { riskAccepted: true })];
  const f = fixture(t, accounts);
  saveConfig({ version: 1, accounts, groups: [{ name: 'g', accounts: ['agy', 'backup'], mode: 'auto' }],
    classes: coding({ group: 'g', model: 'gemini-test', effort: 'low' }) });
  await recordCap('agy', 'Gemini Models', agyCapReason, reset);
  const run = await f.run();
  assert.equal(run.code, 0, run.stderr);
  const log = f.log();
  assert.deepEqual(log.attempts.map(attempt => [attempt.account, attempt.outcome]), [['agy', 'ok']]);
  assert.deepEqual(readTimeline(log.run).find(event => event.type === 'auto_order').order, ['agy', 'backup']);
});

test('doctor lifts a stored agy pool cap when quota is back', async t => {
  const f = fixture(t, [account('agy', 'agy', 'ok', { riskAccepted: true }), account('backup')],
    coding(route('agy', 'gemini-test'), route('backup')));
  await recordCap('agy', 'Gemini Models', agyCapReason, reset);
  const report = await f.command('doctor', '--json');
  assert.equal(report.code, 0, report.stderr);
  assert.deepEqual(JSON.parse(report.stdout).accounts.find(account => account.id === 'agy').caps, []);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(f.state('caps.json'))), 'agy:Gemini Models'), false);
});

const codexCapReason = 'Codex ordinary usage limit reached';

function codexCapFixture(t) {
  const f = fixture(t, [account('codex', 'codex', 'codex-cap-recheck'), account('backup')],
    coding(route('codex', 'gpt-6.2-sol', 'xhigh'), route('backup')));
  function meter(response) {
    writeFileSync(join(dirname(f.configPath), 'codex-cap-recheck', 'config.json'), JSON.stringify(response), { mode: 0o600 });
  }
  return {
    ...f, meter,
    usage(primary, ...extraModels) {
      const primaryWindow = primary === undefined ? undefined : { usedPercent: primary };
      meter({
        ordinaryUsageAllowed: true,
        rateLimits: { limitId: 'codex', primary: primaryWindow },
        rateLimitsByLimitId: Object.fromEntries(extraModels.filter(Boolean).map(({ id, usedPercent }) => [id, { primary: { usedPercent } }])),
      });
    },
    caps: () => JSON.parse(readFileSync(f.state('caps.json'))),
    usageReads: () => readFileSync(join(f.cwd, 'codex-usage-reads'), 'utf8').trim().split('\n').length,
  };
}

for (const [label, primary, extraModel, recovered] of [
  ['all windows have quota', 0, { id: 'another-model', usedPercent: 5 }, true],
  ['the account window is exhausted', 100, undefined, false],
  ['another model window is exhausted', 0, { id: 'another-model', usedPercent: 100 }, false],
  ['the meter has no windows', undefined, undefined, false],
]) {
  test(`routing rechecks a stored Codex account cap when ${label}`, async t => {
    const f = codexCapFixture(t);
    f.usage(primary, extraModel);
    await recordCap('codex', '*', codexCapReason, reset);
    const run = await f.run();
    assert.equal(run.code, 0, run.stderr);
    const attempts = f.log().attempts.map(({ account, outcome }) => [account, outcome]);
    assert.deepEqual(attempts, recovered ? [['codex', 'ok']] : [['codex', 'skipped'], ['backup', 'ok']]);
    assert.equal(Object.hasOwn(f.caps(), 'codex:*'), !recovered);
    assert.equal(existsSync(join(f.cwd, 'codex-turn')), recovered);
    assert.equal(f.usageReads(), recovered ? 2 : 1); // The turn independently enforces the subscription guard.
    if (!recovered) assert.equal(f.log().attempts[0].resetAt, reset);
  });

  test(`doctor rechecks a stored Codex account cap when ${label}`, async t => {
    const f = codexCapFixture(t);
    f.usage(primary, extraModel);
    await recordCap('codex', '*', codexCapReason, reset);
    const result = await f.command('doctor', '--json');
    assert.equal(result.code, 0, result.stderr);
    const [report] = JSON.parse(result.stdout).accounts;
    assert.deepEqual(report.caps.map(cap => cap.scope), recovered ? [] : ['*']);
    assert.equal(report.accountCap?.resetAt, recovered ? undefined : reset);
    assert.equal(Object.hasOwn(f.caps(), 'codex:*'), !recovered);
  });
}

for (const seconds of [90, 180]) {
  test(`Codex reset at ${seconds}s agrees across state, log, message and guarded recovery`, async t => {
    const f = codexCapFixture(t);
    f.config(coding(route('codex', 'gpt-6.2-sol', 'xhigh'), route('codex', 'another-model', 'xhigh')));
    const epoch = Math.floor(Date.now() / 1000);
    const iso = s => new Date((epoch + s) * 1000).toISOString();
    const revised = iso(seconds);
    await recordCap('codex', '*', codexCapReason, iso(120));
    const { recordedAt } = f.caps()['codex:*'];
    f.meter({ ordinaryUsageAllowed: true, rateLimits: {
      primary: { usedPercent: 23, resetsAt: epoch + 18000 }, secondary: { usedPercent: 100, resetsAt: epoch + seconds },
    } });
    const blocked = await f.run();
    assert.equal(blocked.code, 1);
    assert.equal(blocked.stderr.split(revised).length, 3, blocked.stderr);
    assert.ok(!blocked.stderr.includes(iso(120)));
    const cap = f.caps()['codex:*'];
    assert.deepEqual([cap.until, cap.resetAt, cap.recordedAt, cap.reason], [revised, revised, recordedAt, codexCapReason]);
    assert.deepEqual(f.log().attempts.map(a => [a.quotaSkipped, a.resetAt]), [[true, revised], [true, revised]]);
    const events = readTimeline(f.log().run).filter(e => ['attempt_end', 'failover'].includes(e.type));
    assert.deepEqual(events.map(e => e.resetAt), [revised, revised, revised]);
    assert.equal((await f.run()).code, 1);
    assert.deepEqual(f.caps()['codex:*'], cap);
    assert.equal(f.usageReads(), 1);
    assert.equal(existsSync(join(f.cwd, 'codex-turn')), false);

    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(revised) });
    f.usage(5);
    const run = await runClass('coding', { cwd: f.cwd, platform: 'cli', prompt: 'fixture prompt' });
    assert.deepEqual(run.log.attempts.map(a => [a.model, a.outcome]), [['gpt-6.2-sol', 'ok']]);
    assert.equal(f.usageReads(), 3); // A fresh preflight and a distinct execution guard.
    assert.equal(existsSync(join(f.cwd, 'codex-turn')), true);
  });
}

test('Codex reset from doctor updates an exhausted account and keeps the routing cooldown', async t => {
  const f = codexCapFixture(t);
  const seconds = Math.floor(Date.now() / 1000) + 180;
  const revised = new Date(seconds * 1000).toISOString();
  f.meter({ ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 100, resetsAt: seconds } } });
  await recordCap('codex', '*', codexCapReason, reset);
  const report = await f.command('doctor', '--json');
  assert.equal(report.code, 0, report.stderr);
  const cap = JSON.parse(report.stdout).accounts[0].accountCap;
  assert.deepEqual(cap, { account: 'codex', scope: '*', until: revised, resetAt: revised, reason: codexCapReason });
  assert.equal((await f.run()).code, 0);
  assert.equal(f.log().attempts[0].resetAt, revised);
  assert.equal(f.usageReads(), 1);
});

test('Codex reset for a model changes only its own cap', async t => {
  const f = codexCapFixture(t);
  const seconds = Math.floor(Date.now() / 1000) + 90;
  const revised = new Date(seconds * 1000).toISOString();
  f.meter({ ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 5 } },
    rateLimitsByLimitId: { sol: { normalModelSlug: 'gpt-6.2-sol', primary: { usedPercent: 100, resetsAt: seconds } } } });
  for (const model of ['gpt-6.2-sol', 'another-model']) await recordCap('codex', model, codexCapReason, reset);
  await recordCap('other-account', '*', codexCapReason, reset);
  assert.equal((await f.run()).code, 0);
  const caps = f.caps();
  assert.deepEqual(Object.keys(caps), ['codex:gpt-6.2-sol', 'codex:another-model', 'other-account:*']);
  assert.equal(caps['codex:gpt-6.2-sol'].until, revised);
  assert.equal(f.log().attempts[0].resetAt, revised);
  assert.equal(caps['codex:another-model'].until, reset);
  assert.equal(caps['other-account:*'].until, reset);
  assert.equal(f.usageReads(), 1);
});

const exhaustedWindow = { usedPercent: 100, resetsAt: 2_100_000_000 };
for (const [name, scope, limits, extra] of [
  ['missing reset', '*', { primary: { usedPercent: 100 } }],
  ['expired reset', '*', { primary: { usedPercent: 100, resetsAt: 1 } }],
  ['two exhausted windows', '*', { primary: exhaustedWindow, secondary: { usedPercent: 100, resetsAt: 2_110_000_000 } }],
  ['healthy window with a denial', '*', { primary: { usedPercent: 5, resetsAt: 2_100_000_000 } }, { ordinaryUsageAllowed: false }],
  ['model evidence for an account', '*', { limitId: 'gpt-6.2-sol', primary: exhaustedWindow }],
  ['account evidence for a model', 'gpt-6.2-sol', { primary: exhaustedWindow }],
  ['mixed account and model windows', '*', { primary: exhaustedWindow },
    { rateLimitsByLimitId: { 'gpt-6.2-sol': { primary: { usedPercent: 100, resetsAt: 2_110_000_000 } } } }],
  ['spend control', '*', { primary: exhaustedWindow, spendControlReached: true }],
]) {
  test(`Codex reset ignores ${name}`, async t => {
    const f = codexCapFixture(t);
    await recordCap('codex', scope, codexCapReason, reset);
    f.meter({ ordinaryUsageAllowed: true, rateLimits: limits, ...extra });
    assert.equal((await f.run()).code, 0);
    const caps = f.caps();
    assert.deepEqual(Object.keys(caps), ['codex:' + scope]);
    const cap = caps['codex:' + scope];
    assert.deepEqual([cap.until, cap.resetAt, f.log().attempts[0].resetAt], [reset, reset, reset]);
    assert.equal(existsSync(join(f.cwd, 'codex-turn')), false);
  });
}

for (const healthy of [false, true]) {
  test(`Codex reset protects a newer same-tick cap from a late ${healthy ? 'healthy' : 'exhausted'} recheck`, async t => {
    const f = codexCapFixture(t);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    await recordCap('codex', '*', codexCapReason, reset);
    const configured = configApi.absoluteAccount(loadConfig().accounts[0]);
    let newer;
    t.mock.method(codex, 'preflight', async () => {
      await recordCap('codex', '*', 'newer cap', reset);
      await startCapRecheck(configured, '*');
      newer = f.caps();
      const { failure, windows } = codexAllowance({
        ordinaryUsageAllowed: true, rateLimits: { primary: healthy ? { usedPercent: 5 } : exhaustedWindow },
      }, 'gpt-6.2-sol');
      return failure ? { ...failure, ok: false, kind: failure.outcome, windows } : { ok: true, windows };
    });
    const run = await runClass('coding', { cwd: f.cwd, platform: 'cli', prompt: 'fixture prompt' });
    assert.deepEqual(f.caps(), newer);
    assert.deepEqual(run.log.attempts.map(a => a.outcome), ['skipped', 'ok']);
    assert.equal(existsSync(join(f.cwd, 'codex-turn')), false);
  });
}

for (const scenario of ['another connection', 'a new provider block', 'a stale result']) {
  test(`Codex reset leaves caps intact after ${scenario}`, async t => {
    const f = codexCapFixture(t);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    await recordCap('codex', '*', codexCapReason, reset);
    const configured = configApi.absoluteAccount(loadConfig().accounts[0]);
    let expected;
    t.mock.method(codex, 'preflight', async () => {
      if (scenario === 'another connection') await startCapRecheck({ ...configured, home: join(f.root, 'other') }, '*');
      if (scenario === 'a new provider block') await recordCap('@codex', 'blocked', 'blocked');
      if (scenario === 'a stale result') t.mock.timers.tick(60_000);
      expected = f.caps();
      const { failure, windows } = codexAllowance({
        ordinaryUsageAllowed: true, rateLimits: { primary: exhaustedWindow },
      }, 'gpt-6.2-sol');
      return { ...failure, ok: false, kind: failure.outcome, windows };
    });
    const run = await runClass('coding', { cwd: f.cwd, platform: 'cli', prompt: 'fixture prompt' });
    assert.deepEqual(f.caps(), expected);
    assert.deepEqual(run.log.attempts.map(a => a.outcome), ['skipped', 'ok']);
    if (scenario === 'a new provider block') assert.equal(run.log.attempts[0].reason, 'blocked');
  });
}

test('capped Codex runs share the recheck cooldown and retry when it expires', async t => {
  const f = codexCapFixture(t);
  f.usage(100);
  await recordCap('codex', '*', codexCapReason, reset);
  const runs = await Promise.all([f.run(), f.run()]);
  assert.ok(runs.every(run => run.code === 0));
  assert.equal(f.usageReads(), 1);

  f.usage(0);
  assert.equal((await f.run()).code, 0);
  assert.equal(f.usageReads(), 1);
  assert.equal(f.log().attempts[0].quotaSkipped, true);

  const caps = f.caps();
  caps['codex:*'].recheckedAt -= 60_000;
  writeFileSync(f.state('caps.json'), JSON.stringify(caps));
  assert.equal((await f.run()).code, 0);
  assert.deepEqual(f.log().attempts.map(({ account, outcome }) => [account, outcome]), [['codex', 'ok']]);
  assert.equal(Object.hasOwn(f.caps(), 'codex:*'), false);
});

test('a cap is rechecked immediately when its account connection changes', async t => {
  const f = codexCapFixture(t);
  f.usage(100);
  await recordCap('codex', '*', codexCapReason, reset);
  assert.equal((await f.run()).code, 0);
  assert.equal(f.usageReads(), 1);

  const config = loadConfig();
  const newHome = join(f.root, 'new', 'codex-cap-recheck');
  mkdirSync(newHome, { recursive: true });
  writeFileSync(join(newHome, 'config.json'), JSON.stringify({
    ordinaryUsageAllowed: true, rateLimits: { limitId: 'codex', primary: { usedPercent: 0 } },
  }), { mode: 0o600 });
  config.accounts[0].home = newHome;
  saveConfig(config);

  const run = await f.run();
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(f.log().attempts.map(({ account, outcome }) => [account, outcome]), [['codex', 'ok']]);
  assert.deepEqual(f.caps(), {});
});

for (const recovered of [false, true]) {
  test(`capped Codex models share one account meter check when ${recovered ? 'one recovers' : 'both are exhausted'}`, async t => {
    const f = codexCapFixture(t);
    f.config(coding(route('codex', 'another-model', 'xhigh'), route('codex', 'gpt-6.2-sol', 'xhigh'), route('backup')));
    f.usage(0, { id: 'another-model', usedPercent: 100 }, { id: 'gpt-6.2-sol', usedPercent: recovered ? 25 : 100 });
    await recordCap('codex', 'another-model', codexCapReason, reset);
    await recordCap('codex', 'gpt-6.2-sol', codexCapReason, reset);

    const run = await f.run();
    assert.equal(run.code, 0, run.stderr);
    const attempts = f.log().attempts.map(({ model, outcome, quotaSkipped }) => [model, outcome, quotaSkipped]);
    assert.deepEqual(attempts, recovered ? [['another-model', 'skipped', true], ['gpt-6.2-sol', 'ok', undefined]]
      : [['another-model', 'skipped', true], ['gpt-6.2-sol', 'skipped', true], ['haiku', 'ok', undefined]]);
    assert.equal(Object.hasOwn(f.caps(), 'codex:gpt-6.2-sol'), !recovered);
    assert.equal(f.usageReads(), recovered ? 3 : 1); // The recovered route still runs preflight and execution guards.
  });
}

test('a recovered Codex model window only clears caps for that model', async t => {
  const f = codexCapFixture(t);
  f.usage(10, { id: 'gpt-6.2-sol', usedPercent: 25 });
  await recordCap('codex', 'gpt-6.2-sol', codexCapReason, reset);
  await recordCap('codex', 'another-model', codexCapReason, reset);
  assert.equal((await f.run()).code, 0);
  assert.deepEqual(f.log().attempts.map(({ account, outcome }) => [account, outcome]), [['codex', 'ok']]);
  assert.deepEqual(Object.keys(f.caps()), ['codex:another-model']);
});

test('a recovered Claude family window clears the cap on the resolved model', async t => {
  const f = fixture(t, [account('claude', 'claude', 'usage-haiku'), account('backup')],
    coding(route('claude', 'haiku'), route('backup')));
  mkdirSync(join(dirname(f.configPath), 'usage-haiku'));
  await recordCap('claude', 'claude-haiku-example', 'Claude usage window exhausted', reset);
  assert.equal((await f.run()).code, 0);
  assert.deepEqual(f.log().attempts.map(({ account, outcome }) => [account, outcome]), [['claude', 'ok']]);
  assert.deepEqual(JSON.parse(readFileSync(f.state('caps.json'))), {});
});

test('local edit survives and its handoff reaches the backup', async t => {
  const f = fixture(t, [account('first', 'claude', 'edit'), account('second', 'claude', 'check-handoff')],
    coding(route('first'), route('second')), { git: true });
  const run = await f.run();
  assert.equal(run.code, 0, run.stderr);
  assert.equal(readFileSync(join(f.cwd, 'a.txt'), 'utf8'), 'edit preserved');
  const [first, second] = f.log().attempts;
  assert.equal(first.outcome, 'cap');
  assert.equal(first.resetAt, reset);
  assert.equal(first.sideEffects, 'local');
  assert.equal(second.handoff, true);
  assert.match(second.handoffText, /a.txt/);
  assert.deepEqual(readTimeline(f.log().run).filter(e => e.type === 'handoff').map(e => e.attempt), [1]);
  const [primaryUsage, backupUsage] = recordedUsage(f);
  assert.equal(primaryUsage.sessionMode, 'fresh');
  assert.equal(backupUsage.sessionMode, 'failover_handoff');
  assert.ok(backupUsage.promptBytes > primaryUsage.promptBytes);
  assert.doesNotMatch(readFileSync(f.state('runs.jsonl'), 'utf8'), /fixture prompt/);
});

test('a Git worktree cannot confirm a shell command, even with a clean diff', async t => {
  const f = fixture(t, [account('first', 'claude', 'write-cap'), account('second', 'claude', 'marker')],
    coding(route('first'), route('second')), { git: true });
  const run = await f.shim();
  assert.equal(run.code, 1);
  assert.equal(git(f.cwd, 'status', '--porcelain'), '');
  const log = f.log();
  assert.equal(log.outcome, 'review');
  assert.deepEqual(log.attempts.map(a => [a.account, a.uncertainActions]), [['first', ['Shell command']]]);
  const events = readTimeline(log.run);
  assert.deepEqual(events.filter(e => ['review', 'failover', 'handoff'].includes(e.type)).map(e => e.type), ['review']);
  assert.equal(existsSync(join(f.cwd, 'started')), false);
  assert.doesNotMatch(readFileSync(f.state('runs.jsonl'), 'utf8'), /fixture-private|fixture prompt/);
});

test('uncertainty on the backup stops before a second handoff', async t => {
  const f = fixture(t, [account('edit', 'claude', 'edit'), account('middle', 'claude', 'write-cap'),
    account('last', 'claude', 'marker')], coding(route('edit'), route('middle'), route('last')), { git: true });
  const run = await f.run();
  assert.equal(run.code, 1);
  assert.match(run.stderr, /stopped this run for review.*Shell command/);
  const log = f.log();
  assert.equal(log.outcome, 'review');
  assert.deepEqual(log.attempts.map(a => [a.account, a.sideEffects]), [['edit', 'local'], ['middle', 'uncertain']]);
  assert.deepEqual(readTimeline(log.run).filter(e => e.type === 'handoff').map(e => e.attempt), [1]);
  assert.equal(readFileSync(join(f.cwd, 'a.txt'), 'utf8'), 'edit preserved');
  assert.equal(existsSync(join(f.cwd, 'started')), false);
});

test('uncertain action stops with a review record', async t => {
  const f = fixture(t, [account('first', 'claude', 'uncertain'), account('second', 'claude', 'marker')],
    coding(route('first'), route('second')));
  const run = await f.run();
  assert.equal(run.code, 1);
  assert.match(run.stderr, /stopped this run for review.*Shell command.*inspect/i);
  assert.equal(f.log().outcome, 'review');
  assert.deepEqual(f.log().attempts.map(attempt => attempt.uncertainActions), [['Shell command']]);
  assert.equal(existsSync(join(f.cwd, 'started')), false);
});

for (const [mode, outcome, reason] of [
  ['handoff-error', 'other', 'agy run failed (exit 3, status ERROR)'],
  ['handoff-cap', 'cap', 'RESOURCE_EXHAUSTED'],
]) {
  test('agy ' + outcome + ' stops for review with both worktree edits and an uncertain command', async t => {
    const f = fixture(t, [account('agy', 'agy', mode, { riskAccepted: true }), account('backup', 'codex')],
      coding(route('agy', 'gemini-test'), route('backup', 'gpt-6.2-sol', 'xhigh')), { git: true });
    writeFileSync(join(f.cwd, 'b.txt'), 'base\n');
    commitFixture(f.cwd);
    const run = await f.run();
    assert.equal(run.code, 1);
    assert.match(run.stderr, /stopped this run for review.*Shell command.*Nothing was retried/);
    const log = f.log();
    assert.equal(log.outcome, 'review');
    assert.deepEqual(log.review, { reason: 'uncertain_side_effects', recovery: 'inspect_and_resume' });
    assert.deepEqual(log.attempts.map(a => [a.account, a.outcome]), [['agy', outcome]]);
    const [primary] = log.attempts;
    assert.equal(primary.reason, reason);
    assert.equal(primary.sideEffects, 'uncertain');
    assert.deepEqual(primary.uncertainActions, ['Shell command']);
    assert.equal(readFileSync(join(f.cwd, 'b.txt'), 'utf8'), 'agy partial\n');
    assert.equal(existsSync(join(f.cwd, 'codex-turn')), false);
    assert.equal(recordedUsage(f).length, 1);
    const timeline = readTimeline(log.run);
    assert.deepEqual(timeline.filter(e => ['review', 'failover', 'handoff'].includes(e.type)).map(e => e.type), ['review']);
    for (const text of [run.stderr, readFileSync(f.state('runs.jsonl'), 'utf8'), JSON.stringify(timeline)]) {
      assert.doesNotMatch(text, /fixture-handoff-secret|fixture prompt/);
    }
  });
}

test('agy failure with an unverified action stops for review outside a Git worktree', async t => {
  const f = fixture(t, [account('agy', 'agy', 'handoff-error', { riskAccepted: true }), account('backup', 'codex')],
    coding(route('agy', 'gemini-test'), route('backup', 'gpt-6.2-sol', 'xhigh')));
  writeFileSync(join(f.cwd, 'b.txt'), 'base\n');
  const run = await f.run();
  assert.equal(run.code, 1);
  assert.match(run.stderr, /stopped this run for review.*Shell command/);
  const log = f.log();
  assert.equal(log.outcome, 'review');
  assert.deepEqual(log.review, { reason: 'uncertain_side_effects', recovery: 'inspect_and_resume' });
  assert.equal(log.attempts.length, 1);
  assert.equal(existsSync(join(f.cwd, 'codex-turn')), false);
});

test('agy hands off a local edit to a file that was already modified before the run', async t => {
  const f = fixture(t, [account('agy', 'agy', 'handoff-local-error', { riskAccepted: true }), account('backup', 'codex')],
    coding(route('agy', 'gemini-test'), route('backup', 'gpt-6.2-sol', 'xhigh')), { git: true });
  const file = join(f.cwd, 'b.txt');
  writeFileSync(file, 'base\n');
  writeFileSync(join(f.cwd, 'agy-turn'), 'started');
  commitFixture(f.cwd);
  writeFileSync(file, 'prior edit!\n');
  const before = git(f.cwd, 'status', '--short', '--', 'b.txt');
  assert.equal(before, 'M b.txt');

  const run = await f.run();
  assert.equal(readFileSync(file, 'utf8'), 'agy partial\n');
  assert.equal(git(f.cwd, 'status', '--short', '--', 'b.txt'), before);
  assert.equal(run.code, 0, run.stderr);
  const log = f.log();
  assert.equal(log.outcome, 'ok');
  const [primary, backup] = log.attempts;
  assert.equal(primary.outcome, 'other');
  assert.equal(primary.sideEffects, 'local');
  assert.equal(backup.account, 'backup');
  assert.equal(backup.handoff, true);
  assert.match(backup.handoffText, /Changed files: .*b\.txt/);
  assert.match(backup.handoffText, /Diff against the commit the run started from: .*b\.txt \| 2 \+-/s);
  assert.equal(recordedUsage(f)[1].sessionMode, 'failover_handoff');
  assert.match((await f.command('log', '--last', '1')).stdout, /backup.*\[hand-off\]/);
  assert.equal(existsSync(join(f.cwd, 'codex-turn')), true);
});

test('agy leaves pre-existing edits alone and stops after a failure with no new work', async t => {
  const f = fixture(t, [account('agy', 'agy', 'handoff-local-error', { riskAccepted: true }), account('backup', 'codex')],
    coding(route('agy', 'gemini-test'), route('backup', 'gpt-6.2-sol', 'xhigh')), { git: true });
  const file = join(f.cwd, 'b.txt');
  writeFileSync(file, 'base\n');
  writeFileSync(join(f.cwd, 'agy-turn'), 'started');
  commitFixture(f.cwd);
  writeFileSync(file, 'agy partial\n');

  const run = await f.run();
  assert.equal(run.code, 1, run.stderr);
  const log = f.log();
  assert.equal(log.outcome, 'failed');
  assert.deepEqual(log.attempts.map(attempt => [attempt.account, attempt.sideEffects]), [['agy', 'none']]);
  assert.equal(existsSync(join(f.cwd, 'codex-turn')), false);
});

test('agy hands off a local edit to a file that was already untracked before the run', async t => {
  const f = fixture(t, [account('agy', 'agy', 'handoff-local-error', { riskAccepted: true }), account('backup', 'codex')],
    coding(route('agy', 'gemini-test'), route('backup', 'gpt-6.2-sol', 'xhigh')), { git: true });
  const file = join(f.cwd, 'b.txt');
  writeFileSync(join(f.cwd, 'agy-turn'), 'started');
  commitFixture(f.cwd);
  writeFileSync(file, 'prior edit!\n');
  const before = git(f.cwd, 'status', '--short', '--', 'b.txt');
  assert.equal(before, '?? b.txt');

  const run = await f.run();
  assert.equal(readFileSync(file, 'utf8'), 'agy partial\n');
  assert.equal(git(f.cwd, 'status', '--short', '--', 'b.txt'), before);
  assert.equal(run.code, 0, run.stderr);
  const log = f.log();
  assert.equal(log.outcome, 'ok');
  const [primary, backup] = log.attempts;
  assert.equal(primary.outcome, 'other');
  assert.equal(primary.sideEffects, 'local');
  assert.equal(backup.account, 'backup');
  assert.equal(backup.handoff, true);
  assert.match(backup.handoffText, /Changed files: .*b\.txt/);
  assert.equal(existsSync(join(f.cwd, 'codex-turn')), true);
});

test('agy leaves a pre-existing untracked file alone and stops after a failure with no new work', async t => {
  const f = fixture(t, [account('agy', 'agy', 'handoff-local-error', { riskAccepted: true }), account('backup', 'codex')],
    coding(route('agy', 'gemini-test'), route('backup', 'gpt-6.2-sol', 'xhigh')), { git: true });
  writeFileSync(join(f.cwd, 'agy-turn'), 'started');
  commitFixture(f.cwd);
  writeFileSync(join(f.cwd, 'b.txt'), 'agy partial\n');

  const run = await f.run();
  assert.equal(run.code, 1, run.stderr);
  const log = f.log();
  assert.equal(log.outcome, 'failed');
  assert.deepEqual(log.attempts.map(attempt => [attempt.account, attempt.sideEffects]), [['agy', 'none']]);
  assert.equal(existsSync(join(f.cwd, 'codex-turn')), false);
});

for (const [mode, detail] of [
  ['handoff-error', /stopped this run for review.*Shell command.*Nothing was retried/],
  ['handoff-local-error', /stopped this run for review.*hand-off.*worktree contains partial changes/],
]) {
  test('an unfinished ' + mode + ' in a Git worktree ends in review', async t => {
    const f = fixture(t, [account('agy', 'agy', mode, { riskAccepted: true })], coding(route('agy', 'gemini-test')), { git: true });
    writeFileSync(join(f.cwd, 'b.txt'), 'base\n');
    commitFixture(f.cwd);
    const run = await f.run();
    assert.equal(run.code, 1);
    assert.match(run.stderr, detail);
    const log = f.log();
    assert.equal(log.outcome, 'review');
    assert.deepEqual(log.review, { reason: 'uncertain_side_effects', recovery: 'inspect_and_resume' });
    const events = readTimeline(log.run);
    const review = events.findIndex(event => event.type === 'review');
    assert.ok(review >= 0 && review < events.findIndex(event => event.type === 'run_end'));
  });
}

test('host cancel after an agy tool call stops for review without handing off', async t => {
  const f = fixture(t, [account('agy', 'agy', 'handoff-hang', { riskAccepted: true }), account('backup', 'codex')],
    coding(route('agy', 'gemini-test'), route('backup', 'gpt-6.2-sol', 'xhigh')), { git: true });
  writeFileSync(join(f.cwd, 'b.txt'), 'base\n');
  seedMulticaWorkspace(f.cwd);
  commitFixture(f.cwd);
  const { child, result } = f.startShim([], 'fixture prompt', {}, f.cwd, event => {
    if (event.type === 'assistant' && event.message.content.some(block => block.type === 'tool_use')) child.kill('SIGTERM');
  });
  const run = await result;
  assert.equal(run.code, 1, run.stderr || run.stdout);
  const log = f.log();
  assert.equal(log.outcome, 'review');
  assert.equal(log.attempts.length, 1);
  assert.equal(existsSync(join(f.cwd, 'codex-turn')), false);
});

for (const provider of ['claude', 'codex']) {
  test(`Multica shim continues to ${provider} with the original request and redacted read-only tool context`, async t => {
    const provides = ['fixture'];
    const backup = provider === 'claude' ? route('second') : route('second', 'gpt-6.2-sol', 'xhigh');
    const f = fixture(t, [
      account('first', 'claude', 'read-cap', { provides }), account('skipped', 'claude', 'marker'),
      account('second', provider, 'check-read-context', { provides }),
    ], [{ name: 'coding', routes: [route('first'), route('skipped'), backup], requires: provides }], { git: true });
    if (provider === 'codex') seedMulticaWorkspace(f.cwd);
    const run = await f.shim([], 'original fixture request');
    const events = run.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(run.code, 0, events.at(-1).result);
    assert.deepEqual(events.filter(event => event.type === 'result').map(event => event.result), ['ok']);
    const log = f.log();
    assert.deepEqual(log.attempts.map(a => [a.account, a.outcome]), [['first', 'cap'], ['skipped', 'skipped'], ['second', 'ok']]);
    assert.equal(log.attempts[0].sideEffects, 'none');
    assert.equal(log.attempts[0].resetAt, reset);
    assert.equal(log.attempts[2].handoff, true);
    assert.doesNotMatch(readFileSync(f.state('runs.jsonl'), 'utf8'), /fixture private read result|original fixture request/);
  });
}

for (const mode of ['write-cap', 'wildcard-cap', 'unpaired-cap', 'wrong-session-cap', 'unlisted-cap', 'script-cap', 'incident-shaped-cap']) {
  test(`Multica shim stops for review after ${mode} and returns sanitized recovery guidance`, async t => {
    const f = fixture(t, [account('first', 'claude', mode), account('second', 'claude', 'marker')],
      coding(route('first'), route('second')));
    const run = await f.shim();
    const events = run.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(run.code, 1);
    assert.deepEqual(events.filter(event => event.type === 'result').map(event => event.is_error), [true]);
    assert.match(events.at(-1).result, /Claude usage window rejected/);
    assert.match(events.at(-1).result, /unknown effects: Shell command.*inspect.*resume/i);
    assert.doesNotMatch(events.at(-1).result, /fixture-private|\$MULTICA_CLI_PATH/);
    assert.equal(f.log().outcome, 'review');
    assert.deepEqual(f.log().review, { reason: 'uncertain_side_effects', recovery: 'inspect_and_resume' });
    assert.doesNotMatch(readFileSync(f.state('runs.jsonl'), 'utf8'), /fixture-private|fixture private read result/);
    assert.equal(existsSync(join(f.cwd, 'started')), false);
  });
}

test('a wrapped Codex rg event followed by a cap stops before fallback', async t => {
  const f = fixture(t, [account('first', 'codex', 'preprocessor-cap'), account('second', 'claude', 'marker')],
    coding(route('first', 'gpt-6.2-sol', 'xhigh'), route('second')));
  const run = await f.run();
  assert.equal(run.code, 1, run.stdout);
  assert.match(run.stderr, /stopped this run for review.*Shell command/);
  const log = f.log();
  assert.equal(log.outcome, 'review');
  assert.equal(log.attempts.length, 1);
  assert.equal(log.attempts[0].outcome, 'cap');
  assert.equal(log.attempts[0].sideEffects, 'uncertain');
  assert.equal(existsSync(join(f.cwd, 'started')), false);
});

test('unavailable routes report reasons and show reset times only for quota failures', async t => {
  const f = fixture(t, [account('capped', 'claude', 'cap'), account('down', 'claude', 'outage'),
    account('go', 'opencode-go'), account('agy', 'agy')],
  coding(route('capped'), route('down'), route('go', 'opencode-go/deepseek-v4.1-flash'), route('agy', 'gemini-test')), { git: true });
  const before = execFileSync('git', ['status', '--porcelain'], { cwd: f.cwd, encoding: 'utf8' });
  const result = await f.run();
  assert.equal(result.code, 1);
  assert.deepEqual(result.stderr.trim().split('\n'), [
    `claude/capped/haiku — Claude usage window rejected — resets ${reset}`,
    'claude/down/haiku — overloaded',
    'opencode-go/go/opencode-go/deepseek-v4.1-flash — overage attestation missing',
    'agy/agy/gemini-test — agy risk not accepted',
  ]);
  assert.equal(existsSync(join(f.cwd, 'go-turn')), false);
  assert.equal(existsSync(join(f.cwd, 'agy-turn')), false);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: f.cwd, encoding: 'utf8' }), before);
});

test('a stored cap with an unknown reset still reports quota, while a blocked account does not', async t => {
  const f = fixture(t, [account('capped', 'claude', 'usage-soon-out'), account('blocked')],
    coding(route('capped'), route('blocked')));
  mkdirSync(join(dirname(f.configPath), 'usage-soon-out'));
  await recordCap('capped', '*', 'Quota full');
  await recordCap('blocked', 'blocked', 'Access suspended');
  const result = await f.run();
  assert.equal(result.code, 1);
  assert.deepEqual(result.stderr.trim().split('\n'), [
    'claude/capped/haiku — Quota full — resets unknown',
    'claude/blocked/haiku — Access suspended',
  ]);
  const report = await f.command('doctor');
  assert.match(report.stdout, /Quota full; resets unknown/);
  assert.match(report.stdout, /blocked: Access suspended$/m);
});

test('billing preflights fail closed and a capability-matched fallback runs', async t => {
  const f = fixture(t, [
    account('claude', 'claude', 'extra'), account('codex', 'codex', 'spend-control'),
    account('agy-enabled', 'agy', 'enabled', { riskAccepted: true }),
    account('agy-credits', 'agy', 'credits', { riskAccepted: true }),
    account('without'), account('with', 'claude', 'ok', { provides: ['browser'] }),
  ], [
    ...coding(route('claude'), route('codex', 'gpt-6.2-sol', 'xhigh'), route('agy-enabled', 'gemini-test'), route('agy-credits', 'gemini-test')),
    { name: 'browser', requires: ['browser'], routes: [route('without'), route('with')] },
  ]);
  const run = await f.run();
  assert.equal(run.code, 1);
  const attempts = f.log().attempts;
  assert.ok(attempts.every(attempt => attempt.phase === 'preflight'));
  assert.equal(attempts[1].reason, 'Codex spend control reached');
  assert.ok(attempts.filter(attempt => attempt.provider !== 'codex').every(attempt => attempt.alarm));
  assert.equal(existsSync(join(f.cwd, 'codex-turn')), false);
  assert.equal(existsSync(join(f.cwd, 'agy-turn')), false);
  assert.equal((await f.run('browser')).code, 0);
  assert.deepEqual(f.log().attempts.map(attempt => attempt.reason), ['missing capability: browser', 'completed']);
});

test('the CLI routes with detected browser access until an account override turns it off', async t => {
  const codex = account('codex', 'codex', 'codex');
  const fallback = account('fallback', 'claude', 'ok', { provides: ['browser'] });
  const f = fixture(t, [codex, fallback], [{
    name: 'pilot', requires: ['browser'], routes: [route('codex', 'gpt-6.2-sol', 'xhigh'), route('fallback')],
  }]);
  const home = join(dirname(f.configPath), codex.home);
  const toml = '[mcp_servers.computer-use]\ncommand = "fixture"\n[mcp_servers.cua-driver]\ncommand = "fixture"\n';
  writeFileSync(join(home, 'config.toml'), toml);

  assert.equal((await f.run('pilot')).code, 0);
  assert.deepEqual(f.log().attempts.map(attempt => [attempt.account, attempt.reason]), [['codex', 'completed']]);
  assert.equal(readFileSync(join(home, 'config.toml'), 'utf8'), toml);
  assert.deepEqual(JSON.parse(readFileSync(f.configPath, 'utf8')).accounts[0], codex);

  codex.disabledCapabilities = ['browser'];
  f.config();
  assert.equal((await f.run('pilot')).code, 0);
  assert.deepEqual(f.log().attempts.map(attempt => [attempt.account, attempt.reason]),
    [['codex', 'missing capability: browser'], ['fallback', 'completed']]);
});

test('all provider entry points list models and scrub caller billing variables', async t => {
  const f = fixture(t, [
    account('claude'), account('codex', 'codex', 'credits'), account('go', 'opencode-go', 'ok', { overageOffConfirmed: true }),
    account('agy', 'agy', 'ok', { riskAccepted: true }),
  ], [
    ...coding(route('claude')), { name: 'codex', routes: [route('codex', 'gpt-6.2-sol', 'xhigh')] },
    { name: 'go', routes: [route('go', 'opencode-go/deepseek-v4.1-flash', 'max')] },
    { name: 'agy', routes: [route('agy', 'gemini-test')] },
  ]);
  for (const id of ['claude', 'codex', 'go', 'agy']) {
    const models = await f.command('models', id, '--json');
    assert.equal(models.code, 0, models.stderr);
    assert.ok(JSON.parse(models.stdout).some(model => model.efforts.length > 0));
  }
  for (const file of ['codex-turn', 'go-turn', 'agy-turn']) assert.equal(existsSync(join(f.cwd, file)), false);
  const env = Object.fromEntries(['ANTHROPIC_API_KEY', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENCODE_API_KEY', 'GEMINI_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_APPLICATION_CREDENTIALS'].map(key => [key, 'test-value']));
  for (const [name, model] of [['coding', 'claude-haiku-example'], ['codex', 'gpt-6.2-sol'], ['go', 'opencode-go/deepseek-v4.1-flash'], ['agy', 'gemini-resolved']]) {
    const result = await f.run(name, env);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'ok');
    assert.equal(f.log().attempts[0].modelRan, model);
  }
  assert.equal(statSync(f.state(`agy-${f.log().run}.log`)).mode & 0o777, 0o600);
  const report = await f.command('doctor', '--json');
  assert.equal(report.code, 0, report.stderr);
  const codex = JSON.parse(report.stdout).accounts.find(account => account.id === 'codex');
  assert.equal(codex.usable, true);
  assert.equal(codex.overageGuard, 'unknown');
});

test('OpenCode Go SSE cap fails over and a billing error stops', async t => {
  const f = fixture(t, [
    account('capped', 'opencode-go', 'cap', { overageOffConfirmed: true }),
    account('credits', 'opencode-go', 'credits', { overageOffConfirmed: true }),
    account('backup', 'claude', 'marker'),
  ], coding(route('capped', 'opencode-go/deepseek-v4.1-flash'), route('backup')));
  assert.equal((await f.run()).code, 0);
  assert.equal(f.log().attempts[0].resetAt, reset);
  rmSync(join(f.cwd, 'started'));
  f.config(coding(route('credits', 'opencode-go/deepseek-v4.1-flash'), route('backup')));
  const run = await f.run();
  assert.equal(run.code, 1);
  assert.match(run.stderr, /alarm.*balance billing/);
  assert.equal(existsSync(join(f.cwd, 'started')), false);
});

for (const [title, mode, expectedReason] of [
  [
    'OpenCode Go v1 stops for review when the event stream ends after prompt acceptance',
    'disconnect-after-prompt',
    'OpenCode stream ended without session completion',
  ],
  [
    'OpenCode Go v1 ignores child-session idle when the stream ends before root completion',
    'disconnect-after-child-idle',
    'OpenCode stream ended without session completion',
  ],
  [
    'OpenCode Go v1 stops for review when the prompt_async acknowledgement is lost',
    'drop-prompt-ack',
    'OpenCode loopback connection failed',
  ],
  [
    'OpenCode Go v1 stops for review when a root retry outage interrupts a pending turn',
    'retry-then-disconnect',
    'OpenCode Go HTTP 503',
  ],
  [
    'OpenCode Go v1 stops for review when session.status reports a retry transport outage',
    'retry-status-outage',
    'OpenCode Go connection failed',
  ],
]) {
  test(title, async t => {
    const f = fixture(t, [
      account('go', 'opencode-go', mode, { overageOffConfirmed: true }),
      account('backup', 'claude', 'marker'),
    ], coding(route('go', 'opencode-go/deepseek-v4.1-flash'), route('backup')), { git: true });
    const run = await f.run();
    assert.equal(run.code, 1);
    assert.match(run.stderr, /stopped this run for review.*Unverified provider execution/i);
    assert.deepEqual(readFileSync(join(f.cwd, 'go-turn'), 'utf8').trim().split('\n'), ['started']);
    assert.equal(existsSync(join(f.cwd, 'started')), false);
    const log = f.log();
    assert.equal(log.outcome, 'review');
    assert.deepEqual(log.review, { reason: 'uncertain_side_effects', recovery: 'inspect_and_resume' });
    assert.equal(log.attempts.length, 1);
    assert.equal(log.attempts[0].outcome, 'outage');
    assert.equal(log.attempts[0].sideEffects, 'uncertain');
    assert.equal(log.attempts[0].reason, expectedReason);
    const events = readTimeline(log.run);
    assert.equal(events.some(event => event.type === 'failover'), false);
    assert.equal(events.some(event => event.type === 'tool'), false);
    const end = events.find(event => event.type === 'attempt_end');
    assert.equal(end.outcome, 'outage');
    assert.equal(end.sideEffects, 'uncertain');
    assert.equal(end.reason, expectedReason);
    const review = events.find(event => event.type === 'review');
    assert.deepEqual(review.actions, ['Unverified provider execution']);
    const runEnd = events.at(-1);
    assert.equal(runEnd.type, 'run_end');
    assert.equal(runEnd.outcome, 'review');
    assert.ok(events.indexOf(review) < events.indexOf(runEnd));
  });
}

test('OpenCode Go v1 falls back to backup when the event stream ends before server.connected', async t => {
  const f = fixture(t, [
    account('go', 'opencode-go', 'disconnect-before-connect', { overageOffConfirmed: true }),
    account('backup', 'claude', 'marker'),
  ], coding(route('go', 'opencode-go/deepseek-v4.1-flash'), route('backup')));
  const run = await f.run();
  assert.equal(run.code, 0, run.stderr);
  assert.equal(existsSync(join(f.cwd, 'go-turn')), false);
  assert.deepEqual(readFileSync(join(f.cwd, 'started'), 'utf8').trim().split('\n'), ['yes']);
  const log = f.log();
  assert.equal(log.outcome, 'ok');
  assert.deepEqual(log.attempts.map(attempt => [attempt.account, attempt.outcome, attempt.sideEffects]), [
    ['go', 'outage', 'none'],
    ['backup', 'ok', 'none'],
  ]);
  assert.equal(log.attempts[0].reason, 'OpenCode event stream did not connect');
  const events = readTimeline(log.run);
  const firstEnd = events.find(event => event.type === 'attempt_end' && event.attempt === 0);
  assert.equal(firstEnd.outcome, 'outage');
  assert.equal(firstEnd.sideEffects, 'none');
  assert.equal(firstEnd.reason, 'OpenCode event stream did not connect');
  const failovers = events.filter(event => event.type === 'failover');
  assert.equal(failovers.length, 1);
  assert.equal(failovers[0].from, 'go');
  assert.equal(failovers[0].to, 'backup');
  assert.equal(failovers[0].outcome, 'outage');
  assert.equal(events.some(event => event.type === 'review'), false);
  const runEnd = events.at(-1);
  assert.equal(runEnd.type, 'run_end');
  assert.equal(runEnd.outcome, 'ok');
});

test('agy Terms of Service suspension blocks all accounts permanently', async t => {
  const f = fixture(t, [
    account('one', 'agy', 'tos', { riskAccepted: true }),
    account('two', 'agy', 'ok', { riskAccepted: true }), account('backup'),
  ], coding(route('one', 'gemini-test'), route('two', 'gemini-test'), route('backup')));
  assert.equal((await f.run()).code, 1);
  assert.equal(f.log().attempts.length, 1);
  const caps = JSON.parse(readFileSync(f.state('caps.json')));
  assert.equal(caps['one:blocked'].until, null);
  assert.equal(caps['two:blocked'].until, null);
  assert.equal((await f.run()).code, 0);
  assert.deepEqual(f.log().attempts.map(attempt => attempt.outcome), ['skipped', 'skipped', 'ok']);
});

test('a ToS suspension found while rechecking a stored agy pool cap blocks every agy account', async t => {
  const f = fixture(t, [
    account('one', 'agy', 'preflight-tos', { riskAccepted: true }),
    account('two', 'agy', 'ok', { riskAccepted: true }), account('backup'),
  ], coding(route('one', 'gemini-test'), route('two', 'gemini-test'), route('backup')));
  await recordCap('one', 'Gemini Models', agyCapReason, reset);

  assert.equal((await f.run()).code, 0);
  const { attempts } = f.log();
  assert.deepEqual(attempts.map(attempt => [attempt.account, attempt.outcome]),
    [['one', 'skipped'], ['two', 'skipped'], ['backup', 'ok']]);
  assert.match(attempts[0].reason, /Terms of Service/);
  assert.match(attempts[1].reason, /Terms of Service/);
  const caps = JSON.parse(readFileSync(f.state('caps.json')));
  for (const account of ['one', 'two', '@agy']) assert.equal(caps[`${account}:blocked`].until, null);
  assert.equal(existsSync(join(f.cwd, 'agy-turn')), false);
});

test('shim lists current classes over the Multica discovery protocol without side effects', t => {
  const accounts = [
    { id: 'example-a', provider: 'codex', home: 'example' },
    { id: 'example-b', provider: 'claude', home: 'example' },
  ];
  const f = fixture(t, accounts, undefined);
  const provider = join(f.cwd, 'provider');
  writeFileSync(provider, '#!/bin/sh\n: > "${0%/*}/provider-started"\nexit 1\n', { mode: 0o700 });
  for (const account of accounts) account.bin = provider;

  const probeArgs = ['--print', '--verbose', '--input-format', 'stream-json',
    '--output-format', 'stream-json', '--strict-mcp-config'];
  const request = {
    type: 'control_request', request_id: 'multica-list-models', request: { subtype: 'list_models' },
  };
  function assertModels(models, prefix = []) {
    const result = spawnSync(process.execPath, [shim, ...prefix, ...probeArgs], {
      cwd: f.cwd, input: JSON.stringify(request) + '\n', encoding: 'utf8', timeout: 5_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    const expected = {
      type: 'control_response',
      response: { subtype: 'success', request_id: request.request_id, response: { models } },
    };
    assert.deepEqual(JSON.parse(result.stdout), expected);
    assert.ok(!existsSync(join(f.cwd, 'provider-started')));
    assert.ok(!existsSync(f.state('runs.jsonl')));
    assert.ok(!existsSync(f.state('sessions.json')));
  }

  assertModels([]);
  f.config([]);
  chmodSync(f.configPath, 0o644);
  assertModels([]);
  assert.equal(statSync(f.configPath).mode & 0o777, 0o644);

  const first = { name: 'example-one', routes: [route('example-a', 'gpt-example'), route('example-b', 'haiku')] };
  const label = 'Codex gpt-example → Claude Code haiku';
  f.config([first]);
  assertModels([{
    value: 'example-one', resolvedModel: 'example-one', displayName: `example-one — ${label}`, supportsEffort: false,
  }], ['--model', 'example-one']);

  f.config([{ ...first, name: 'example-renamed' }, { name: 'example-two', routes: [route('example-b', 'sonnet')] }]);
  assertModels([
    { value: 'example-renamed', resolvedModel: 'example-renamed', displayName: `example-renamed — ${label}`, supportsEffort: false },
    { value: 'example-two', resolvedModel: 'example-two', displayName: 'example-two — Claude Code sonnet', supportsEffort: false },
  ]);
});

test('shim hides a failed result, accepts an open stdin, and resumes provider sessions', async t => {
  const f = fixture(t, [account('cap', 'claude', 'cap'), account('claude', 'claude', 'capture-args'), account('codex', 'codex', 'multica')],
    coding(route('cap'), route('claude')));
  writeFileSync(join(f.cwd, 'config.json'), JSON.stringify({ mcpServers: {} }));
  const first = await f.shim(['--include-partial-messages', '--future-label', 'example label', '--strict-mcp-config', '--mcp-config=config.json']);
  assert.equal(first.code, 0, first.stderr);
  const providerArgs = JSON.parse(readFileSync(join(f.cwd, 'claude-argv.json'), 'utf8'));
  const mcpState = JSON.parse(readFileSync(join(f.cwd, 'claude-mcp.json'), 'utf8'));
  const permissionMode = providerArgs.indexOf('--permission-mode');
  assert.notEqual(permissionMode, -1);
  assert.equal(providerArgs[permissionMode + 1], 'bypassPermissions');
  const disallowed = providerArgs.indexOf('--disallowedTools');
  assert.notEqual(disallowed, -1);
  assert.equal(providerArgs[disallowed + 1], 'AskUserQuestion');
  assert.equal(providerArgs.filter(arg => arg === '--strict-mcp-config').length, 1);
  const mcpIdx = providerArgs.indexOf('--mcp-config');
  assert.notEqual(mcpIdx, -1);
  assert.notEqual(providerArgs[mcpIdx + 1], 'config.json');
  assert.deepEqual(mcpState, {
    strict: true,
    strictCount: 1,
    servers: [],
    mcpMap: { mcpServers: {} },
    mcpMode: 0o600,
    mcpDirMode: 0o700,
    disableAllHooks: true,
  });
  for (const extra of ['--include-partial-messages', '--future-label', 'example label']) {
    assert.ok(!providerArgs.includes(extra));
  }
  const events = first.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events[0].type, 'system');
  assert.equal(events.filter(event => event.type === 'result').length, 1);
  assert.equal(events.at(-1).result, 'ok');
  assert.equal(events.find(event => event.type === 'assistant').message.model, 'claude-haiku-example');
  assert.equal((await f.shim(['--resume', events[0].session_id])).code, 0);
  const unknown = await f.shim(['--resume', 'unknown']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /No conversation found/);
  f.config(coding(route('codex', 'gpt-6.2-sol', 'xhigh')));
  const other = await f.shim();
  assert.equal(other.code, 0, other.stderr);
  const translated = other.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(translated.find(event => event.type === 'assistant').message.model, 'gpt-6.2-sol');
  assert.equal(f.log().platform, 'multica');
  assert.equal(statSync(f.state('sessions.json')).mode & 0o777, 0o600);
});

const streamRoutes = [
  ['codex', 'gpt-6.2-sol', 'xhigh', {}, 'commandExecution', 'apply_patch', 'collabAgentToolCall'],
  ['agy', 'gemini-test', 'low', { riskAccepted: true }, 'run_command', 'write_file', 'spawn_agent'],
  ['opencode-go', 'opencode-go/deepseek-v4.1-flash', 'max', { overageOffConfirmed: true }, 'bash', 'write', 'task'],
];

const idleWatchdogMs = 10 * 60_000;

for (const [scenario, reason] of [
  ['lets a long tool finish', undefined],
  ['detects idle after the tool result', 'Provider stream idle timeout'],
  ['enforces the tool deadline', 'Agent tool call exceeded the 60-minute limit'],
]) {
  test(`Antigravity watchdog ${scenario}`, { timeout: 8_000 }, async t => {
    const waitForResult = scenario === 'detects idle after the tool result';
    const f = fixture(t, [
      account('primary', 'agy', waitForResult ? 'watchdog-idle' : 'watchdog-open', { riskAccepted: true }),
      account('fallback'),
    ], coding(route('primary', 'gemini-test', 'low'), route('fallback')), { git: true });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const result = await runClass('coding', { cwd: f.cwd, platform: 'cli', prompt: 'fixture prompt', signal: t.signal }, {
      event(event) {
        if (event.type === 'tool' && event.tool.name === 'run_command') {
          if (!waitForResult) t.mock.timers.tick(reason ? 60 * 60_000 : idleWatchdogMs + 1);
          writeFileSync(join(f.cwd, 'watchdog-tool-complete'), '');
        }
        if (waitForResult && event.type === 'tool_result') t.mock.timers.tick(idleWatchdogMs);
      },
    });
    assert.deepEqual(result.log.attempts.map(attempt => attempt.account), ['primary'],
      result.log.attempts[0]?.reason);
    assert.equal(result.log.outcome, reason ? 'review' : 'ok', result.message);
    assert.equal(result.log.attempts[0].outcome, reason ? 'other' : 'ok');
    if (reason) {
      assert.equal(result.log.attempts[0].reason, reason);
      assert.ok(result.message.includes(reason), result.message);
    } else {
      assert.equal(result.message, 'ok');
    }
  });
}

test('shim preserves native Claude tool pairing and usage while bounding display data', async t => {
  const f = fixture(t, [account('route', 'claude', 'native-tools')], coding(route('route')));
  const run = await f.shim();
  assert.equal(run.code, 0, run.stderr);
  const events = run.stdout.trim().split('\n').map(line => JSON.parse(line));
  const blocks = events.flatMap(event => event.message?.content ?? []);
  const call = blocks.find(block => block.type === 'tool_use');
  const result = blocks.find(block => block.type === 'tool_result');
  assert.equal(call.name, 'Bash');
  assert.equal(result.tool_use_id, call.id);
  assert.equal(result.is_error, true);
  assert.match(result.content, /hello output/);
  assert.ok(result.content.includes('AWS_SECRET_ACCESS_KEY=[redacted]'), 'redact AWS secret assignment');
  assert.match(result.content, /truncated/);
  assert.deepEqual(events.at(-1).modelUsage, { 'claude-haiku-example': {} });
  assert.doesNotMatch(run.stdout, /fixture-private|fixture-secret/);
});

for (const [provider, model, effort, config, ...names] of streamRoutes) {
  for (const mode of ['stream-tools', 'stream-failure']) {
    test(`shim streams ${provider} calls and results (${mode})`, async t => {
      const f = fixture(t, [account('route', provider, mode, config)], coding(route('route', model, effort)));
      const events = [];
      const observed = new Set();
      const run = await f.shim([], 'fixture prompt', event => {
        events.push(event);
        if (event.type !== 'assistant') return;
        for (const block of event.message.content) {
          if (block.type === 'text' && block.text === 'Working') observed.add('text');
          if (block.type === 'tool_use' && block.name === names[0]) observed.add('tool');
        }
        // The fake provider waits for this receipt before producing any results.
        if (observed.size === 2) writeFileSync(join(f.cwd, 'stream-observed'), '');
      });
      assert.equal(existsSync(join(f.cwd, 'stream-acknowledged')), true, 'provider received the mid-run stdout receipt');
      assert.equal(run.code, mode === 'stream-tools' ? 0 : 1, run.stderr);
      assert.equal(events[0].type, 'system');
      assert.equal(events.filter(event => event.type === 'result').length, 1);
      assert.equal(events.at(-1).is_error, mode === 'stream-failure');
      assert.ok(events.every(event => event.session_id === events[0].session_id));
      const blocks = events.flatMap(event => event.message?.content ?? []);
      const calls = blocks.filter(block => block.type === 'tool_use');
      const results = blocks.filter(block => block.type === 'tool_result');
      assert.deepEqual(calls.map(block => block.name), names);
      assert.equal(new Set(calls.map(block => block.id)).size, names.length);
      assert.deepEqual(results.map(block => block.tool_use_id), calls.map(block => block.id));
      assert.ok(results.every((block, index) => blocks.indexOf(block) > blocks.indexOf(calls[index])));
      assert.match(JSON.stringify(calls[0].input), /echo hello/);
      assert.match(JSON.stringify(calls[1].input), /sample\.txt/);
      if (provider === 'agy') assert.equal(calls[1].input.secretAccessKey, '[redacted]');
      assert.match(results[0].content, /^completed \(10 ms\)\n/);
      assert.match(results[0].content, /hello output/);
      assert.ok(results[0].content.includes('AWS_SECRET_ACCESS_KEY=[redacted]'), 'redact AWS secret assignment');
      assert.ok(results[0].content.includes('aws_access_key_id=[redacted]'), 'redact quoted access key ID');
      assert.match(results[0].content, /truncated/);
      assert.ok(results[0].content.length <= 4096);
      assert.match(results[1].content, /failed/i);
      assert.equal(results[1].is_error, true);
      assert.equal(results[2].is_error, mode === 'stream-failure');
      assert.doesNotMatch(run.stdout, /fixture-private|fixture-secret/);
      assert.ok(!run.stdout.includes('synthetic-aws-'), 'omit synthetic AWS values from the complete stream');

      const timeline = readTimeline(f.log().run);
      const starts = timeline.filter(event => event.type === 'tool');
      const ends = timeline.filter(event => event.type === 'tool_end');
      assert.deepEqual(starts.map(event => event.name), names);
      assert.equal(new Set(starts.map(event => event.id)).size, names.length);
      assert.deepEqual(ends.map(event => event.id), starts.slice(0, ends.length).map(event => event.id));
      assert.deepEqual(ends.map(event => event.status), mode === 'stream-failure' ? ['ok', 'error'] : ['ok', 'error', 'ok']);
    });
  }
}

test('shim rejects unsupported permission modes before reading stdin', () => {
  for (const flags of [['--permission-mode', 'default'], ['--permission-mode=default']]) {
    const result = spawnSync(process.execPath, [shim, '--model', 'coding', ...flags], {
      input: '', encoding: 'utf8', timeout: 5_000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--permission-mode must be bypassPermissions/);
    assert.equal(result.stdout, '');
  }
});

test('Verifier launch flags reach the stream reader with empty stdin', () => {
  const result = spawnSync(process.execPath, [shim, '-p', '--verbose', '--output-format', 'stream-json',
    '--input-format', 'stream-json', '--model', 'coding', '--include-partial-messages'], {
    input: '', encoding: 'utf8', timeout: 5_000,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, '');
  const events = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.map(event => event.type), ['system', 'result']);
  assert.equal(events[1].is_error, true);
  assert.equal(events[1].result, 'Expected one stream-json user message with text');
});

test('shim tolerates extra Claude flags on a Codex-first run and validates known options', async t => {
  const f = fixture(t, [account('codex', 'codex', 'multica')], coding(route('codex', 'gpt-6.2-sol', 'xhigh')));
  const extensions = ['--include-partial-messages', '--future-toggle', '--future-label', 'example label', '--future-pacing=fast'];
  const run = await f.shim([...extensions, '--model=coding']);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stderr, /Ignoring unsupported Claude shim flag: --future-label/);
  assert.doesNotMatch(run.stderr, /example label|fast/);
  const events = run.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.find(event => event.type === 'assistant').message.model, 'gpt-6.2-sol');
  assert.deepEqual(events.filter(event => event.type === 'result').map(event => event.result), ['ok']);
  const log = f.log();
  assert.equal(log.platform, 'multica');
  assert.equal(log.class, 'coding');
  assert.equal(log.attempts[0].provider, 'codex');

  const wrongFormat = await f.shim([...extensions, '--output-format=text']);
  assert.equal(wrongFormat.code, 1);
  assert.match(wrongFormat.stderr, /--output-format must be stream-json/);
  const missingValue = await f.shim(['--model', '--future-toggle']);
  assert.equal(missingValue.code, 1);
  assert.match(missingValue.stderr, /Missing value for --model/);
  assert.equal(f.log().run, log.run);
});

test('concurrent attempts preserve all cap and log writes after an interrupted append', async t => {
  const f = fixture(t, [account('left', 'claude', 'cap'), account('right', 'claude', 'cap')],
    [...coding(route('left')), { name: 'right', routes: [route('right')] }]);
  assert.equal((await f.run()).code, 1);
  writeFileSync(f.state('runs.jsonl'), '{"incomplete":', { flag: 'a' });
  rmSync(f.state('caps.json'));
  const results = await Promise.all([f.run(), f.run('right')]);
  assert.ok(results.every(result => result.code === 1));
  assert.deepEqual(readRuns(10).map(run => run.class).sort(), ['coding', 'coding', 'right']);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(f.state('caps.json')))).sort(), ['left:*', 'right:*']);
});

test('read and edit tools, simple commands and uncertain shell constructs', () => {
  assert.equal(sideEffect({ name: 'Read' }).effect, 'none');
  assert.equal(sideEffect({ name: 'Write' }).effect, 'local');
  assert.equal(sideEffect({ name: 'Bash', input: { command: 'git status --porcelain' } }).effect, 'local');
  assert.equal(sideEffect({ name: 'Bash', command: 'git status && git push' }).effect, 'uncertain');
  assert.equal(sideEffect({ name: 'Bash', command: 'find . -exec gh api {} +' }).effect, 'uncertain');
  assert.equal(sideEffect({ name: 'commandExecution', command: "/bin/zsh -lc 'git push'", providerKind: 'codex' }).action, 'git push');
  assert.equal(sideEffect({ name: 'mcp__test__write' }).effect, 'uncertain');
  assert.equal(sideEffect({ name: 'mcp__test__read' }, ['mcp__test__read']).effect, 'local');
});

test('rg preprocessor options are uncertain, including when quoted', () => {
  for (const command of [
    "rg --pre 'sh -c true' pattern .",
    'rg --pre="cat" pattern .',
    "rg '--pre' cat pattern .",
    "rg --pre-glob '*.txt' pattern .",
    'rg "--pre-glob=*.txt" pattern .',
  ]) {
    assert.equal(sideEffect({ name: 'Bash', command }).effect, 'uncertain', command);
  }
  assert.equal(sideEffect({ name: 'Bash', command: 'rg "mentions --pre in text" .' }).effect, 'local');
});

test('shell wildcard expansion remains uncertain even for allowlisted commands', () => {
  for (const command of ['rg --pr* sh pattern .', 'find . -ex?c echo {} +', 'git diff --[e]xt-diff']) {
    assert.equal(sideEffect({ name: 'Bash', command }, [command]).effect, 'uncertain', command);
  }
});

test('a verified Bash read chain requires literal commands and trusted Multica CLI provenance', () => {
  const bash = { name: 'Bash', providerKind: 'claude', verifiedCompletion: true };
  const read = '"$MULTICA_CLI_PATH" issue get DEMO-1 --output json; echo ---; "$MULTICA_CLI_PATH" issue comment list DEMO-1 --roots-only --summary --compact --output json; cat "fixture*.txt"';
  assert.equal(sideEffect({ ...bash, command: read }, [], true).effect, 'none');
  assert.equal(sideEffect({ ...bash, command: read }).effect, 'uncertain');
  for (const command of [
    `${read} && git push`, `${read} > output.txt`, `${read} | python3 -`,
    `${read} && rg --no-config "--pre=cat" pattern src`, `${read} && cat "$(printf file)"`,
  ]) {
    assert.equal(sideEffect({ ...bash, command }, [], true).effect, 'uncertain', command);
  }
});

test('Codex shell wrappers preserve rg side-effect classification', () => {
  const wrapped = command => sideEffect({ name: 'commandExecution', providerKind: 'codex', command });
  assert.equal(wrapped(`/bin/zsh -lc '  rg "--pre=cat" pattern .'`).effect, 'uncertain');
  assert.equal(wrapped(`/bin/zsh -lc '  rg "--pre-glob=*.txt" pattern .'`).effect, 'uncertain');
  assert.equal(wrapped(`/bin/zsh -lc '  rg "search text" .'`).effect, 'local');
});

function seedMulticaWorkspace(cwd) {
  writeFileSync(join(cwd, 'CLAUDE.md'), '# Multica instructions\nRun the task.\n');
  for (const name of ['example-skill', 'multica-platform']) {
    const dir = join(cwd, '.claude', 'skills', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} skill\n---\n`);
  }
}

function shimReply(result) {
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const events = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  return JSON.parse(events.at(-1).result);
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function commitFixture(cwd) {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture', 'commit', '-qm', 'fixture');
}

function startGatedShim(f, flags = [], cwd = f.cwd, env = {}) {
  const gate = mkdtempSync(join(f.root, 'gate-'));
  const { child, result } = f.startShim(flags, 'fixture prompt', { ...env, MULTICA_TEST_GATE: gate }, cwd);
  const release = () => writeFileSync(join(gate, 'release'), '');
  f.cleanups.push(async () => {
    release();
    await result;
  });
  return {
    child, result, release,
    async ready() {
      const deadline = Date.now() + 10_000;
      const path = join(gate, 'provider.json');
      while (!existsSync(path)) {
        if (child.exitCode !== null || Date.now() >= deadline) assert.fail('Provider did not reach its turn gate');
        await delay(10);
      }
      return JSON.parse(readFileSync(path, 'utf8'));
    },
  };
}

test('independent staging on both routes leaves only the intended edit', async t => {
  for (const provider of ['codex', 'agy']) {
    await t.test(provider, async t => {
      const model = provider === 'codex' ? 'gpt-6.2-sol' : 'gemini-test';
      const f = fixture(t, [account(provider, provider, 'inspect-context', { riskAccepted: true })],
        coding(route(provider, model, provider === 'codex' ? 'xhigh' : 'low')), { git: 'empty' });
      seedMulticaWorkspace(f.cwd);
      writeFileSync(join(f.cwd, '.gitignore'), '/AGENTS.md\n!/AGENTS.md\n');
      commitFixture(f.cwd);
      const info = join(f.cwd, '.git', 'info');
      const exclude = join(info, 'exclude');
      if (provider === 'agy') {
        mkdirSync(info);
        writeFileSync(exclude, '*.mine');
      }
      const run = startGatedShim(f);
      const child = await run.ready();
      if (provider === 'agy') appendFileSync(exclude, '\n*.user\n');
      writeFileSync(join(f.cwd, 'work.txt'), 'intended edit\n');
      git(f.cwd, 'add', '-A');
      assert.equal(git(f.cwd, 'diff', '--cached', '--name-only'), 'work.txt');
      run.release();
      shimReply(await run.result);
      assert.equal(git(f.cwd, 'status', '--porcelain'), 'A  work.txt');
      assert.equal(existsSync(join(f.cwd, 'AGENTS.md')), false);
      assert.equal(existsSync(join(f.cwd, '.agents')), false);
      assert.ok(child.root);
      assert.equal(existsSync(child.root), false);
      if (provider === 'agy') assert.equal(readFileSync(exclude, 'utf8'), '*.mine\n*.user\n');
      else assert.equal(existsSync(info), false);
    });
  }
});

test('same-worktree overlap preserves both Antigravity turns in either finish order', async t => {
  const f = fixture(t, [account('agy', 'agy', 'inspect-context', { riskAccepted: true })],
    coding(route('agy', 'gemini-test')), { git: 'empty' });
  seedMulticaWorkspace(f.cwd);
  commitFixture(f.cwd);
  for (const reverse of [false, true]) {
    const first = startGatedShim(f);
    const firstContext = await first.ready();
    const second = startGatedShim(f);
    const active = [firstContext, await second.ready()];
    const order = reverse ? [1, 0] : [0, 1];
    const runs = [first, second];
    for (const index of order) {
      runs[index].release();
      const seen = shimReply(await runs[index].result);
      assert.equal(seen.prompt, 'fixture prompt');
      assert.match(seen.agentsMd.content ?? '', /Multica/);
      assert.deepEqual(seen.skills.map(skill => skill.name), ['example-skill', 'multica-platform']);
      if (active[index].root) assert.equal(existsSync(active[index].root), false);
    }
    assert.ok(active.every(context => context.root));
    assert.notEqual(active[0].root, active[1].root);
    assert.equal(git(f.cwd, 'status', '--porcelain'), '');
    assert.equal(existsSync(join(f.cwd, '.git', 'info')), false);
  }
});

const combinedPointer = 'Your operating instructions are in ./CLAUDE.md and skills in ./.claude/skills/. Read CLAUDE.md first and follow it.';

test('Codex and Antigravity load bound context alongside repo context and resume with a fresh root', async t => {
  const f = fixture(t, [
    account('codex', 'codex', 'inspect-context'),
    account('agy', 'agy', 'inspect-context', { riskAccepted: true }),
  ], [
    ...coding(route('codex', 'gpt-6.2-sol', 'xhigh')),
    { name: 'agy', routes: [route('agy', 'gemini-test')] },
  ], { git: 'empty' });
  seedMulticaWorkspace(f.cwd);
  const role = '# Multica role\n' + 'Task details.\n'.repeat(3600) + 'ROLE_END\n';
  writeFileSync(join(f.cwd, 'CLAUDE.md'), role);
  writeFileSync(join(f.cwd, 'AGENTS.md'), 'Repo rules\n');
  writeFileSync(join(f.cwd, 'AGENTS.override.md'), 'Repo override\n');
  const repoSkillDir = join(f.cwd, '.agents', 'skills', 'example-skill');
  mkdirSync(repoSkillDir, { recursive: true });
  writeFileSync(join(repoSkillDir, 'SKILL.md'), '---\nname: example-skill\ndescription: repository skill\n---\n');
  const bound = join(f.cwd, '.claude', 'skills', 'example-skill');
  mkdirSync(join(bound, 'references'));
  writeFileSync(join(bound, 'references', 'guide.md'), 'Bound guide\n');
  const boundSkill = readFileSync(join(bound, 'SKILL.md'), 'utf8');
  commitFixture(f.cwd);

  const codexHome = join(f.configPath, '..', 'inspect-context');
  mkdirSync(join(codexHome, 'skills', 'example-skill'), { recursive: true });
  writeFileSync(join(codexHome, 'skills', 'example-skill', 'SKILL.md'), '---\nname: example-skill\ndescription: personal skill\n---\n');
  const accountFiles = {
    'auth.json': '{"token":"fixture"}\n',
    'config.toml': '# original\n',
    'AGENTS.md': 'Account instructions without trailing newline',
    'AGENTS.override.md': 'Conflicting global override\n',
  };
  for (const [name, contents] of Object.entries(accountFiles)) writeFileSync(join(codexHome, name), contents);

  for (const provider of ['codex', 'agy']) {
    const flags = provider === 'codex' ? [] : ['--model', 'agy'];
    const run = await f.shim(flags);
    const seen = shimReply(run);
    assert.equal(seen.cwd, realpathSync(f.cwd));
    assert.equal(seen.prompt, 'fixture prompt');
    assert.equal(seen.agentsMd.symlink, false);
    assert.equal(seen.agentsMd.content, provider === 'codex' ? accountFiles['AGENTS.md'] + '\n\n' + role : role);
    assert.equal(seen.repoAgentsMd.content, 'Repo rules\n');
    assert.equal(seen.repoOverride.content, 'Repo override\n');
    assert.match(seen.repoSkills[0].skillMd, /repository skill/);
    const skill = seen.skills.find(skill => skill.skillMd === boundSkill);
    assert.ok(skill?.symlink);
    assert.equal(skill.guide, 'Bound guide\n');
    assert.equal(skill.name, provider === 'codex' ? 'example-skill-2' : 'example-skill');
    assert.equal(seen.skills.filter(skill => skill.name === 'multica-platform').length, 1);
    assert.equal(existsSync(seen.contextRoot), false);

    const { session_id: session } = JSON.parse(run.stdout.split('\n')[0]);
    const resume = shimReply(await f.shim([...flags, '--resume', session]));
    assert.equal(resume.resumed, provider === 'codex' ? 'codex-thread' : 'agy-session');
    assert.notEqual(seen.contextRoot, resume.contextRoot);
    assert.equal(resume.agentsMd.content, seen.agentsMd.content);
    assert.deepEqual(resume.skills, seen.skills);
    assert.equal(resume.prompt, 'fixture prompt');
    assert.equal(existsSync(resume.contextRoot), false);

    if (provider === 'codex') {
      assert.match(seen.skills[0].skillMd, /personal skill/);
      assert.equal(seen.codexHome.auth.symlink, true);
      assert.equal(seen.codexHome.config.symlink, false);
      assert.equal(seen.codexHome.override.exists, false);
      assert.ok(seen.codexHome.sessionsLink.startsWith(f.state('codex-sessions')));
      assert.equal(resume.codexHome.sessionsLink, seen.codexHome.sessionsLink);
    } else {
      assert.equal(JSON.parse(seen.skillPlugin).name, 'switchboard-multica');
      assert.equal(seen.skillPlugin, resume.skillPlugin);
    }
  }
  for (const [name, contents] of Object.entries(accountFiles)) {
    assert.equal(readFileSync(join(codexHome, name), 'utf8'), contents);
  }
  assert.deepEqual(readdirSync(f.attemptsDir), []);
  assert.equal(git(f.cwd, 'status', '--porcelain'), '');
});

test('partial setup or missing Antigravity capability prepends only the applicable pointer', async t => {
  const f = fixture(t, [
    account('codex', 'codex', 'inspect-context'),
    account('agy', 'agy', 'inspect-context', { riskAccepted: true }),
    account('old-agy', 'agy', 'inspect-no-add-dir', { riskAccepted: true }),
    account('agy-no-plugin', 'agy', 'inspect-no-plugin', { riskAccepted: true }),
  ], [
    ...coding(route('codex', 'gpt-6.2-sol', 'xhigh')),
    { name: 'agy', routes: [route('agy', 'gemini-test')] },
    { name: 'old-agy', routes: [route('old-agy', 'gemini-test')] },
    { name: 'agy-no-plugin', routes: [route('agy-no-plugin', 'gemini-test')] },
  ]);
  seedMulticaWorkspace(f.cwd);
  const oldAgy = shimReply(await f.shim(['--model', 'old-agy']));
  assert.equal(oldAgy.contextRoot, undefined);
  assert.equal(oldAgy.prompt, combinedPointer + '\n\nfixture prompt');
  const noPlugin = shimReply(await f.shim(['--model', 'agy-no-plugin']));
  assert.equal(noPlugin.prompt, 'Your skills are in ./.claude/skills/.\n\nfixture prompt');
  assert.match(noPlugin.agentsMd.content, /Multica instructions/);
  assert.deepEqual(noPlugin.skills, []);

  const claude = join(f.cwd, 'CLAUDE.md');
  rmSync(claude);
  mkdirSync(claude);
  for (const flags of [[], ['--model', 'agy']]) {
    const seen = shimReply(await f.shim(flags));
    assert.equal(seen.prompt, 'Your operating instructions are in ./CLAUDE.md. Read CLAUDE.md first and follow it.\n\nfixture prompt');
    assert.equal(recordedUsage(f)[0].promptBytes, Buffer.byteLength(seen.prompt));
    assert.equal(seen.agentsMd.exists, false);
    assert.equal(seen.skills.length, 2);
  }

  rmSync(claude, { recursive: true });
  writeFileSync(claude, 'Restored task role');
  rmSync(join(f.cwd, '.claude', 'skills', 'example-skill', 'SKILL.md'));
  for (const flags of [[], ['--model', 'agy']]) {
    const seen = shimReply(await f.shim(flags));
    assert.equal(seen.prompt, 'Your skills are in ./.claude/skills/.\n\nfixture prompt');
    assert.equal(seen.agentsMd.content, 'Restored task role');
    assert.deepEqual(seen.skills.map(skill => skill.name), ['multica-platform']);
  }
  assert.deepEqual(readdirSync(f.attemptsDir), []);
});

test('repository context containment', async t => {
  const instructionsOnlyPointer = 'Your operating instructions are in ./CLAUDE.md. Read CLAUDE.md first and follow it.';
  const skillsOnlyPointer = 'Your skills are in ./.claude/skills/.';

  function writeSkill(dir, name, manifestBody = '', guide = `${name} guide\n`) {
    const skillDir = join(dir, name);
    mkdirSync(join(skillDir, 'references'), { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} skill\n---\n${manifestBody}`);
    if (guide !== null) writeFileSync(join(skillDir, 'references', 'guide.md'), guide);
    return skillDir;
  }

  function setupContainment(subtest, { extraAccounts = [], extraClasses = [] } = {}) {
    const f = fixture(subtest, [
      account('codex', 'codex', 'inspect-context'),
      account('agy', 'agy', 'inspect-context', { riskAccepted: true }),
      ...extraAccounts,
    ], [
      ...coding(route('codex', 'gpt-6.2-sol', 'xhigh')),
      { name: 'agy', routes: [route('agy', 'gemini-test')] },
      ...extraClasses,
    ]);

    const codexHome = join(f.configPath, '..', 'inspect-context');
    const personalSkill = '---\nname: example-skill\ndescription: personal skill\n---\n';
    mkdirSync(join(codexHome, 'skills', 'example-skill'), { recursive: true });
    writeFileSync(join(codexHome, 'skills', 'example-skill', 'SKILL.md'), personalSkill);
    const accountFiles = {
      'auth.json': '{"token":"fixture"}\n',
      'config.toml': '# original\n',
      'AGENTS.md': 'Account instructions without trailing newline',
      'AGENTS.override.md': 'Conflicting global override\n',
    };
    for (const [name, contents] of Object.entries(accountFiles)) writeFileSync(join(codexHome, name), contents);

    const outside = join(f.root, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret-instructions.md'), 'OUTSIDE_SECRET_INSTRUCTIONS\n');
    writeSkill(outside, 'escape-skill', 'OUTSIDE_SECRET_SKILL\n', 'OUTSIDE_SECRET_GUIDE\n');
    writeFileSync(join(outside, 'secret-guide.md'), 'OUTSIDE_SECRET_RESOURCE\n');
    mkdirSync(join(outside, 'secret-resources'), { recursive: true });
    writeFileSync(join(outside, 'secret-resources', 'guide.md'), 'OUTSIDE_SECRET_RESOURCE_DIR\n');

    function verifyAccountAndCleanup() {
      for (const [name, contents] of Object.entries(accountFiles)) {
        assert.equal(readFileSync(join(codexHome, name), 'utf8'), contents);
      }
      assert.equal(readFileSync(join(codexHome, 'skills', 'example-skill', 'SKILL.md'), 'utf8'), personalSkill);
      assert.deepEqual(readdirSync(f.attemptsDir), []);
    }

    return { f, accountFiles, outside, verifyAccountAndCleanup };
  }

  await t.test('ordinary in-checkout inputs merge instructions and link skills with readable resources', async t => {
    const { f, accountFiles, verifyAccountAndCleanup } = setupContainment(t);
    const taskRole = '# Task instructions\nFollow repository checks.\n';
    writeFileSync(join(f.cwd, 'CLAUDE.md'), taskRole);
    const skillsDir = join(f.cwd, '.claude', 'skills');
    writeSkill(skillsDir, 'example-skill', '', 'Bound guide\n');
    writeSkill(skillsDir, 'safe-sibling', '', 'Sibling guide\n');

    for (const provider of ['codex', 'agy']) {
      const seen = shimReply(await f.shim(provider === 'codex' ? [] : ['--model', 'agy']));
      assert.equal(seen.prompt, 'fixture prompt');
      assert.equal(seen.agentsMd.symlink, false);
      assert.equal(seen.agentsMd.content, provider === 'codex' ? accountFiles['AGENTS.md'] + '\n\n' + taskRole : taskRole);
      assert.deepEqual(seen.skillEntries, provider === 'codex'
        ? ['example-skill', 'example-skill-2', 'safe-sibling']
        : ['example-skill', 'safe-sibling']);
      const boundSkill = seen.skills.find(skill => skill.guide === 'Bound guide\n');
      const siblingSkill = seen.skills.find(skill => skill.name === 'safe-sibling');
      assert.equal(boundSkill?.symlink, true);
      assert.equal(boundSkill?.name, provider === 'codex' ? 'example-skill-2' : 'example-skill');
      assert.equal(siblingSkill?.symlink, true);
      assert.equal(siblingSkill?.guide, 'Sibling guide\n');
      assert.equal(existsSync(seen.contextRoot), false);
    }
    verifyAccountAndCleanup();
  });

  await t.test('rejected instructions fall back to instructions-only pointer for outside and inside symlinks', async t => {
    const { f, accountFiles, outside, verifyAccountAndCleanup } = setupContainment(t);
    writeSkill(join(f.cwd, '.claude', 'skills'), 'safe-sibling', '', 'Sibling guide\n');
    mkdirSync(join(f.cwd, 'docs'), { recursive: true });
    writeFileSync(join(f.cwd, 'docs', 'internal.md'), 'INSIDE_LINKED_INSTRUCTIONS\n');

    for (const target of [join(outside, 'secret-instructions.md'), join(f.cwd, 'docs', 'internal.md')]) {
      rmSync(join(f.cwd, 'CLAUDE.md'), { force: true });
      symlinkSync(target, join(f.cwd, 'CLAUDE.md'));
      for (const provider of ['codex', 'agy']) {
        const seen = shimReply(await f.shim(provider === 'codex' ? [] : ['--model', 'agy']));
        assert.equal(seen.prompt, `${instructionsOnlyPointer}\n\nfixture prompt`);
        if (provider === 'codex') {
          assert.equal(seen.agentsMd.symlink, false);
          assert.equal(seen.agentsMd.content, accountFiles['AGENTS.md']);
        } else {
          assert.equal(seen.agentsMd.exists, false);
        }
        assert.doesNotMatch(JSON.stringify(seen), /OUTSIDE_SECRET|INSIDE_LINKED_INSTRUCTIONS/);
        assert.deepEqual(seen.skillEntries, provider === 'codex' ? ['example-skill', 'safe-sibling'] : ['safe-sibling']);
        const sibling = seen.skills.find(skill => skill.name === 'safe-sibling');
        assert.equal(sibling?.symlink, true);
        assert.equal(sibling?.guide, 'Sibling guide\n');
        assert.equal(existsSync(seen.contextRoot), false);
      }
    }
    verifyAccountAndCleanup();
  });

  await t.test('rejected skill inputs fall back to skills-only pointer while keeping instructions and valid siblings', async t => {
    const { f, accountFiles, outside, verifyAccountAndCleanup } = setupContainment(t);
    const taskRole = '# Task instructions\nRun verified checks.\n';
    writeFileSync(join(f.cwd, 'CLAUDE.md'), taskRole);
    mkdirSync(join(f.cwd, 'docs'), { recursive: true });
    writeFileSync(join(f.cwd, 'docs', 'skill-manifest.md'), '---\nname: inside-manifest\ndescription: inside\n---\n');
    writeFileSync(join(f.cwd, 'docs', 'internal-guide.md'), 'INSIDE_LINKED_GUIDE\n');

    const bundleCases = [
      ['outside-bundle-symlink', skillsDir => {
        symlinkSync(join(outside, 'escape-skill'), join(skillsDir, 'escape-skill'));
      }],
      ['inside-bundle-symlink', skillsDir => {
        symlinkSync('safe-sibling', join(skillsDir, 'alias-skill'));
      }],
      ['outside-manifest-symlink', skillsDir => {
        const dir = join(skillsDir, 'bad-manifest');
        mkdirSync(dir, { recursive: true });
        symlinkSync(join(outside, 'escape-skill', 'SKILL.md'), join(dir, 'SKILL.md'));
      }],
      ['inside-manifest-symlink', skillsDir => {
        const dir = join(skillsDir, 'inside-manifest');
        mkdirSync(dir, { recursive: true });
        symlinkSync(join(f.cwd, 'docs', 'skill-manifest.md'), join(dir, 'SKILL.md'));
      }],
      ['outside-resource-symlink', skillsDir => {
        const dir = writeSkill(skillsDir, 'bad-resource', '', null);
        symlinkSync(join(outside, 'secret-guide.md'), join(dir, 'references', 'guide.md'));
      }],
      ['inside-resource-symlink', skillsDir => {
        const dir = writeSkill(skillsDir, 'inside-resource', '', null);
        symlinkSync(join(f.cwd, 'docs', 'internal-guide.md'), join(dir, 'references', 'guide.md'));
      }],
      ['outside-resource-dir-symlink', skillsDir => {
        const dir = join(skillsDir, 'bad-resource-dir');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'SKILL.md'), '---\nname: bad-resource-dir\ndescription: bad resource dir\n---\n');
        symlinkSync(join(outside, 'secret-resources'), join(dir, 'references'));
      }],
    ];

    for (const [label, prepare] of bundleCases) {
      rmSync(join(f.cwd, '.claude'), { recursive: true, force: true });
      const skillsDir = join(f.cwd, '.claude', 'skills');
      writeSkill(skillsDir, 'safe-sibling', '', 'Sibling guide\n');
      prepare(skillsDir);

      for (const provider of ['codex', 'agy']) {
        const seen = shimReply(await f.shim(provider === 'codex' ? [] : ['--model', 'agy']));
        assert.equal(seen.prompt, `${skillsOnlyPointer}\n\nfixture prompt`, `${label} (${provider})`);
        assert.equal(seen.agentsMd.content, provider === 'codex' ? accountFiles['AGENTS.md'] + '\n\n' + taskRole : taskRole, label);
        assert.deepEqual(seen.skillEntries, provider === 'codex' ? ['example-skill', 'safe-sibling'] : ['safe-sibling'], label);
        assert.deepEqual(seen.skills.map(skill => skill.name), provider === 'codex' ? ['example-skill', 'safe-sibling'] : ['safe-sibling'], label);
        const sibling = seen.skills.find(skill => skill.name === 'safe-sibling');
        assert.equal(sibling?.symlink, true, label);
        assert.equal(sibling?.guide, 'Sibling guide\n', label);
        assert.doesNotMatch(JSON.stringify(seen), /OUTSIDE_SECRET|INSIDE_LINKED_GUIDE/, label);
        assert.equal(existsSync(seen.contextRoot), false, label);
      }
    }

    writeSkill(join(outside, 'skills-root'), 'escape-skill', 'OUTSIDE_SECRET_ANCESTOR\n', 'OUTSIDE_SECRET_ANCESTOR_GUIDE\n');
    writeSkill(join(outside, 'claude-root', 'skills'), 'escape-skill', 'OUTSIDE_SECRET_CLAUDE\n', 'OUTSIDE_SECRET_CLAUDE_GUIDE\n');
    writeSkill(join(f.cwd, 'alt-skills'), 'alt-skill', 'INSIDE_ALT_SKILL\n', 'INSIDE_ALT_GUIDE\n');
    writeSkill(join(f.cwd, 'alt-claude', 'skills'), 'alt-skill', 'INSIDE_ALT_CLAUDE\n', 'INSIDE_ALT_CLAUDE_GUIDE\n');

    const ancestorCases = [
      ['outside-skills-ancestor', () => {
        mkdirSync(join(f.cwd, '.claude'), { recursive: true });
        symlinkSync(join(outside, 'skills-root'), join(f.cwd, '.claude', 'skills'));
      }],
      ['inside-skills-ancestor', () => {
        mkdirSync(join(f.cwd, '.claude'), { recursive: true });
        symlinkSync(join(f.cwd, 'alt-skills'), join(f.cwd, '.claude', 'skills'));
      }],
      ['outside-claude-ancestor', () => {
        symlinkSync(join(outside, 'claude-root'), join(f.cwd, '.claude'));
      }],
      ['inside-claude-ancestor', () => {
        symlinkSync(join(f.cwd, 'alt-claude'), join(f.cwd, '.claude'));
      }],
    ];

    for (const [label, prepare] of ancestorCases) {
      rmSync(join(f.cwd, '.claude'), { recursive: true, force: true });
      prepare();
      for (const provider of ['codex', 'agy']) {
        const seen = shimReply(await f.shim(provider === 'codex' ? [] : ['--model', 'agy']));
        assert.equal(seen.prompt, `${skillsOnlyPointer}\n\nfixture prompt`, `${label} (${provider})`);
        assert.equal(seen.agentsMd.content, provider === 'codex' ? accountFiles['AGENTS.md'] + '\n\n' + taskRole : taskRole, label);
        assert.deepEqual(seen.skillEntries, provider === 'codex' ? ['example-skill'] : [], label);
        assert.deepEqual(seen.skills.map(skill => skill.name), provider === 'codex' ? ['example-skill'] : [], label);
        assert.doesNotMatch(JSON.stringify(seen), /OUTSIDE_SECRET|INSIDE_ALT/, label);
        assert.equal(existsSync(seen.contextRoot), false, label);
      }
    }
    verifyAccountAndCleanup();
  });

  await t.test('rejected instructions and skill together, unavailable exposure, and missing optional inputs', async t => {
    const { f, accountFiles, outside, verifyAccountAndCleanup } = setupContainment(t, {
      extraAccounts: [
        account('old-agy', 'agy', 'inspect-no-add-dir', { riskAccepted: true }),
        account('agy-no-plugin', 'agy', 'inspect-no-plugin', { riskAccepted: true }),
      ],
      extraClasses: [
        { name: 'old-agy', routes: [route('old-agy', 'gemini-test')] },
        { name: 'agy-no-plugin', routes: [route('agy-no-plugin', 'gemini-test')] },
      ],
    });
    symlinkSync(join(outside, 'secret-instructions.md'), join(f.cwd, 'CLAUDE.md'));
    const skillsDir = join(f.cwd, '.claude', 'skills');
    writeSkill(skillsDir, 'safe-sibling', '', 'Sibling guide\n');
    symlinkSync(join(outside, 'escape-skill'), join(skillsDir, 'escape-skill'));

    for (const provider of ['codex', 'agy']) {
      const seen = shimReply(await f.shim(provider === 'codex' ? [] : ['--model', 'agy']));
      assert.equal(seen.prompt, `${combinedPointer}\n\nfixture prompt`);
      if (provider === 'codex') {
        assert.equal(seen.agentsMd.symlink, false);
        assert.equal(seen.agentsMd.content, accountFiles['AGENTS.md']);
      } else {
        assert.equal(seen.agentsMd.exists, false);
      }
      assert.deepEqual(seen.skillEntries, provider === 'codex' ? ['example-skill', 'safe-sibling'] : ['safe-sibling']);
      assert.deepEqual(seen.skills.map(skill => skill.name), provider === 'codex' ? ['example-skill', 'safe-sibling'] : ['safe-sibling']);
      assert.doesNotMatch(JSON.stringify(seen), /OUTSIDE_SECRET/);
      assert.equal(existsSync(seen.contextRoot), false);
    }

    const oldAgy = shimReply(await f.shim(['--model', 'old-agy']));
    assert.equal(oldAgy.contextRoot, undefined);
    assert.equal(oldAgy.prompt, `${combinedPointer}\n\nfixture prompt`);

    const noPlugin = shimReply(await f.shim(['--model', 'agy-no-plugin']));
    assert.equal(noPlugin.prompt, `${combinedPointer}\n\nfixture prompt`);
    assert.equal(noPlugin.agentsMd.exists, false);
    assert.deepEqual(noPlugin.skillEntries, []);
    assert.equal(existsSync(noPlugin.contextRoot), false);

    rmSync(join(f.cwd, 'CLAUDE.md'), { force: true });
    rmSync(join(f.cwd, '.claude'), { recursive: true, force: true });
    for (const provider of ['codex', 'agy']) {
      const seen = shimReply(await f.shim(provider === 'codex' ? [] : ['--model', 'agy']));
      assert.equal(seen.prompt, 'fixture prompt');
      if (provider === 'codex') assert.equal(seen.agentsMd.content, accountFiles['AGENTS.md']);
      else assert.equal(seen.agentsMd.exists, false);
      assert.deepEqual(seen.skillEntries, provider === 'codex' ? ['example-skill'] : []);
      assert.equal(existsSync(seen.contextRoot), false);
    }
    verifyAccountAndCleanup();
  });
});

test('unsafe temp parents are rejected through symlinks and linked-worktree Git metadata', async t => {
  const f = fixture(t, [
    account('codex', 'codex', 'inspect-context'),
    account('agy', 'agy', 'inspect-context', { riskAccepted: true }),
  ], [...coding(route('agy', 'gemini-test')),
    { name: 'codex', routes: [route('codex', 'gpt-6.2-sol', 'xhigh')] },
  ], { git: 'empty' });
  seedMulticaWorkspace(f.cwd);
  commitFixture(f.cwd);
  const linked = join(f.root, 'linked');
  git(f.cwd, 'worktree', 'add', '-q', '--detach', linked);
  const accountHome = join(f.configPath, '..', 'inspect-context');
  for (const [name, target] of [
    ['checkout', linked], ['metadata', join(f.cwd, '.git')], ['account', accountHome],
  ]) {
    const alias = join(f.root, name);
    symlinkSync(target, alias, 'dir');
    const before = readdirSync(target).sort();
    const seen = shimReply(await f.startShim([], 'fixture prompt', { TMPDIR: alias }, linked).result);
    assert.equal(seen.contextRoot, undefined);
    assert.equal(seen.prompt, combinedPointer + '\n\nfixture prompt');
    assert.equal((await f.startShim(['--model', 'codex'], 'fixture prompt', { TMPDIR: alias }, linked).result).code, 1);
    assert.deepEqual(readdirSync(target).sort(), before);
  }
  assert.equal(git(linked, 'status', '--porcelain'), '');
});

test('linked worktrees can finish independently without changing their shared Git exclude', async t => {
  const f = fixture(t, [account('agy', 'agy', 'inspect-context', { riskAccepted: true })],
    coding(route('agy', 'gemini-test')), { git: 'empty' });
  seedMulticaWorkspace(f.cwd);
  commitFixture(f.cwd);
  const linked = join(f.root, 'linked');
  git(f.cwd, 'worktree', 'add', '-q', '--detach', linked);
  const first = startGatedShim(f);
  const second = startGatedShim(f, [], linked);
  const [a, b] = await Promise.all([first.ready(), second.ready()]);
  assert.notEqual(a.root, b.root);
  const info = join(f.cwd, '.git', 'info');
  assert.equal(existsSync(info), false);
  mkdirSync(info);
  const exclude = join(info, 'exclude');
  writeFileSync(exclude, '# concurrent user edit without trailing newline');
  first.release();
  shimReply(await first.result);
  assert.equal(existsSync(a.root), false);
  assert.equal(existsSync(b.root), true);
  second.release();
  assert.equal(shimReply(await second.result).skills.length, 2);
  assert.equal(existsSync(b.root), false);
  assert.equal(readFileSync(exclude, 'utf8'), '# concurrent user edit without trailing newline');
  for (const cwd of [f.cwd, linked]) assert.equal(git(cwd, 'status', '--porcelain'), '');
});

test('failed provider attempts remove their private context before routing onward', async t => {
  const f = fixture(t, [
    account('codex', 'codex', 'inspect-cap'),
    account('agy', 'agy', 'inspect-cap', { riskAccepted: true }),
  ], coding(route('codex', 'gpt-6.2-sol', 'xhigh'), route('agy', 'gemini-test')), { git: 'empty' });
  seedMulticaWorkspace(f.cwd);
  commitFixture(f.cwd);
  assert.equal((await f.shim()).code, 1);
  assert.deepEqual(f.log().attempts.map(attempt => attempt.outcome), ['cap', 'cap']);
  assert.deepEqual(f.log().attempts.map(attempt => attempt.sideEffects), ['none', 'none']);
  assert.equal(git(f.cwd, 'status', '--porcelain'), '');
  assert.equal(existsSync(join(f.cwd, '.git', 'info')), false);
  assert.deepEqual(readdirSync(f.attemptsDir), []);
});

test('provider cleanup finishes on group exit without waiting for a polling tick', { timeout: 5000 }, async t => {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume(); console.log("ready")'], { detached: true });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  await once(child.stdout, 'data');
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const closed = once(child, 'close');
  let stopped = false;
  const shutdown = killTree(child).then(() => { stopped = true; });
  await closed;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, true);
  await shutdown;
  assert.throws(() => process.kill(-child.pid, 0), { code: 'ESRCH' });
});

test('provider cleanup still stops surviving descendants after the full grace period', async t => {
  const child = Object.assign(new EventEmitter(), { pid: 12345 });
  const signals = [];
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(pid, -child.pid);
    if (signal !== 0) signals.push(signal);
    return true;
  });
  const shutdown = killTree(child);
  child.emit('exit', null, 'SIGTERM');
  t.mock.timers.tick(249);
  assert.deepEqual(signals, ['SIGTERM']);
  t.mock.timers.tick(1);
  await shutdown;
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
});

test('catchable signals stop each provider and clean its root, while SIGKILL leaves Git and account untouched', async t => {
  for (const provider of ['codex', 'agy']) {
    await t.test(provider, async t => {
      const model = provider === 'codex' ? 'gpt-6.2-sol' : 'gemini-test';
      const f = fixture(t, [account(provider, provider, 'inspect-context', { riskAccepted: true })],
        coding(route(provider, model, provider === 'codex' ? 'xhigh' : 'low')), { git: 'empty' });
      seedMulticaWorkspace(f.cwd);
      commitFixture(f.cwd);
      const home = join(f.configPath, '..', 'inspect-context');
      mkdirSync(home, { recursive: true });
      const sentinel = join(home, 'fixture');
      writeFileSync(sentinel, 'account data');
      const accountFiles = readdirSync(home, { recursive: true }).sort();
      for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGKILL']) {
        const run = startGatedShim(f);
        const active = await run.ready();
        try {
          assert.ok(active.root);
          assert.equal(statSync(active.root).mode & 0o777, 0o700);
          assert.ok(run.child.kill(signal));
          const result = await run.result;
          if (signal === 'SIGKILL') {
            assert.equal(result.signal, signal);
          } else {
            assert.equal(result.code, 1);
            assert.match(result.stdout, /aborted/);
            assert.throws(() => process.kill(active.pid, 0), { code: 'ESRCH' });
            assert.deepEqual(readdirSync(f.attemptsDir), []);
          }
          assert.equal(git(f.cwd, 'status', '--porcelain'), '');
          assert.equal(existsSync(join(f.cwd, '.git', 'info')), false);
          assert.deepEqual(readdirSync(home, { recursive: true }).sort(), accountFiles);
          assert.equal(readFileSync(sentinel, 'utf8'), 'account data');
        } finally {
          if (signal === 'SIGKILL') {
            try { process.kill(-active.pid, 'SIGKILL'); } catch (error) {
              if (error.code !== 'ESRCH') throw error;
            }
          }
        }
      }
    });
  }
});

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function codexHelpers(f, name = 'helpers.json') {
  const path = join(f.root, name);
  const sessions = () => existsSync(`${path}.all`)
    ? readFileSync(`${path}.all`, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    : [];
  const extra = [];
  // Fixture cleanups run before the fixture root, which holds the pid log, is removed.
  f.cleanups.push(async () => {
    // Exact pids only: never stop helpers by name.
    for (const pid of [...sessions().flatMap(entry => [entry.daemon, entry.tool]), ...extra]) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  });
  return {
    path, sessions, keep: pid => extra.push(pid),
    latest() {
      const entry = JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(dirname(entry.root), realpathSync(f.attemptsDir));
      assert.match(basename(entry.root), /^switchboard-codex-[A-Za-z0-9]{6}$/);
      return entry;
    },
  };
}

async function assertCodexClean(f, pids, dir = f.attemptsDir) {
  const leftovers = () => readdirSync(dir).filter(name => name.startsWith('switchboard-codex-'));
  assert.deepEqual(leftovers(), []);
  // The fake daemon recreates its folder every 100 ms while it lives.
  await delay(600);
  assert.deepEqual(leftovers(), []);
  for (const pid of pids) assert.equal(processAlive(pid), false, `helper ${pid} still running`);
  const registry = f.state('codex-runs');
  assert.deepEqual(existsSync(registry) ? readdirSync(registry) : [], []);
}

function helperFixture(t, mode) {
  const f = fixture(t, [account('codex', 'codex', mode)], coding(route('codex', 'gpt-6.2-sol', 'xhigh')));
  mkdirSync(join(f.configPath, '..', mode), { recursive: true });
  return { f, helpers: codexHelpers(f) };
}

const allHelperPids = helpers => helpers.sessions().flatMap(entry => [entry.daemon, entry.tool]);

test('Codex helper cleanup: a finished run stops its helpers and removes its folder', async t => {
  const { f, helpers } = helperFixture(t, 'helper-ok');
  const result = await f.run('coding', { MULTICA_TEST_HELPERS: helpers.path });
  assert.equal(result.code, 0, result.stderr);
  helpers.latest();
  assert.ok(helpers.sessions().length >= 1);
  await assertCodexClean(f, allHelperPids(helpers));
});

test('Codex helper cleanup: a failed turn stops its helpers and removes its folder', async t => {
  const { f, helpers } = helperFixture(t, 'helper-fail');
  const result = await f.run('coding', { MULTICA_TEST_HELPERS: helpers.path });
  assert.notEqual(result.code, 0, result.stdout);
  assert.match(result.stdout + result.stderr, /helper fixture failure/);
  helpers.latest();
  await assertCodexClean(f, allHelperPids(helpers));
});

test('Codex helper cleanup: an app-server crash still stops the daemon and removes the folder', async t => {
  const { f, helpers } = helperFixture(t, 'helper-exit');
  const result = await f.run('coding', { MULTICA_TEST_HELPERS: helpers.path });
  assert.notEqual(result.code, 0, result.stdout);
  const crashed = helpers.latest();
  // Known limit: the crashed app-server's tool helper is orphaned and names no run folder, so nothing
  // can identify it. Teardown kills it by exact pid; every other helper must be gone.
  const pids = allHelperPids(helpers).filter(pid => pid !== crashed.tool);
  assert.ok(pids.includes(crashed.daemon));
  await assertCodexClean(f, pids);
});

test('Codex helper cleanup: the tool watchdog stops helpers and removes the folder', { timeout: 15_000 }, async t => {
  const { f, helpers } = helperFixture(t, 'helper-timeout');
  const oldTmp = process.env.TMPDIR;
  const oldHelpers = process.env.MULTICA_TEST_HELPERS;
  process.env.TMPDIR = f.attemptsDir;
  process.env.MULTICA_TEST_HELPERS = helpers.path;
  t.after(() => {
    if (oldTmp == null) delete process.env.TMPDIR;
    else process.env.TMPDIR = oldTmp;
    if (oldHelpers == null) delete process.env.MULTICA_TEST_HELPERS;
    else process.env.MULTICA_TEST_HELPERS = oldHelpers;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let ticked = false;
  const result = await runClass('coding', { cwd: f.cwd, platform: 'cli', prompt: 'fixture prompt', signal: t.signal }, {
    event(event) {
      if (event.type === 'tool' && !ticked) {
        ticked = true;
        t.mock.timers.tick(60 * 60_000);
      }
    },
  });
  t.mock.timers.reset();
  assert.ok(ticked);
  const attempt = result.log.attempts[0];
  assert.notEqual(attempt.outcome, 'ok');
  assert.match(attempt.reason, /60-minute limit/);
  helpers.latest();
  await assertCodexClean(f, allHelperPids(helpers));
});

function startBystanders(t, root) {
  const nearMiss = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', `${root}x/keep`], { detached: true, stdio: 'ignore' });
  const plain = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
  const pids = [nearMiss.pid, plain.pid];
  t.after(() => {
    for (const pid of pids) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  });
  return pids;
}

test('Codex helper cleanup: a cancelled run stops only its own helpers', async t => {
  const { f, helpers } = helperFixture(t, 'helper-ok');
  const gate = startGatedShim(f, [], f.cwd, { MULTICA_TEST_HELPERS: helpers.path });
  const active = await gate.ready();
  const run = helpers.latest();
  const bystanders = startBystanders(t, run.root);
  await delay(100);
  assert.ok(bystanders.every(processAlive));
  assert.ok(gate.child.kill('SIGTERM'));
  const result = await gate.result;
  assert.equal(result.code, 1);
  assert.match(result.stdout, /aborted/);
  assert.equal(processAlive(active.pid), false);
  await assertCodexClean(f, allHelperPids(helpers));
  assert.ok(bystanders.every(processAlive), 'a bystander was stopped');
});

test('Codex helper cleanup: the next Codex start cleans up after a hard-killed run', async t => {
  const { f, helpers } = helperFixture(t, 'helper-ok');
  const gate = startGatedShim(f, [], f.cwd, { MULTICA_TEST_HELPERS: helpers.path });
  const active = await gate.ready();
  const first = helpers.latest();
  helpers.keep(first.daemon);
  try {
    assert.ok(gate.child.kill('SIGKILL'));
    await gate.result;
    assert.ok(processAlive(first.daemon));
    assert.ok(existsSync(first.root));
    const registry = f.state('codex-runs');
    const entries = readdirSync(registry);
    assert.equal(entries.length, 1);
    const entry = JSON.parse(readFileSync(join(registry, entries[0]), 'utf8'));
    assert.equal(entry.root, first.root);
    assert.equal(entry.pid, gate.child.pid);
  } finally {
    try { process.kill(-active.pid, 'SIGKILL'); } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  const next = codexHelpers(f, 'next-helpers.json');
  const result = await f.run('coding', { MULTICA_TEST_HELPERS: next.path });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(existsSync(first.root), false);
  // Same known limit as an app-server crash: the first run's tool helper is killed in teardown.
  const pids = [...allHelperPids(helpers).filter(pid => pid !== first.tool), ...allHelperPids(next)];
  await assertCodexClean(f, pids);
});

test('Codex helper cleanup: a models probe stops its helpers and removes its folder', async t => {
  const { f, helpers } = helperFixture(t, 'helper-ok');
  const probe = await f.commandWith(['models', 'codex', '--json'], { MULTICA_TEST_HELPERS: helpers.path });
  assert.equal(probe.code, 0, probe.stderr);
  assert.equal(JSON.parse(probe.stdout)[0].id, 'gpt-6.2-sol');
  helpers.latest();
  await assertCodexClean(f, allHelperPids(helpers));
});

// Browser cleanup end to end. Each run gets a unique private `multica-task-<digits>` folder inside the fixture,
// a generated task id, and a disposable test browser: a copy of the Node binary named like a browser running
// fake-cli/browser.mjs, started by the synthetic launcher fake-cli/browser-launcher.mjs. Teardown stops only
// recorded fixture pids.
const browserScript = fileURLToPath(new URL('./fake-cli/browser.mjs', import.meta.url));
const darwinOnly = { skip: process.platform !== 'darwin' && 'browser cleanup runs on macOS only' };
let taskNumber = 0;

function taskFolder(f) {
  const root = join(realpathSync(f.root), `multica-task-${process.pid}${++taskNumber}`);
  mkdirSync(root, { mode: 0o700 });
  return root;
}

function browserFixture(t, provider, mode, options = {}) {
  const model = provider === 'codex' ? ['gpt-6.2-sol', 'xhigh'] : ['haiku', 'low'];
  const f = fixture(t, [account(provider, provider, mode)], coding(route(provider, ...model)));
  mkdirSync(join(f.configPath, '..', mode), { recursive: true });
  const bin = join(f.root, 'bin');
  mkdirSync(bin);
  const executable = join(bin, 'Chromium');
  copyFileSync(process.execPath, executable, fsConstants.COPYFILE_FICLONE);
  const state = join(f.root, 'browser-state');
  const cloneDir = join(f.root, 'clones', 'com.example.fixture.code_sign_clone');
  mkdirSync(state);
  mkdirSync(cloneDir, { recursive: true });
  const config = join(f.root, 'browser.json');
  writeFileSync(config, JSON.stringify({ executable, script: browserScript, state, cloneDir, closeDelayMs: 600, ...options }));
  const records = prefix => readdirSync(state).filter(name => name.startsWith(prefix) && name.endsWith('.json'))
    .map(name => JSON.parse(readFileSync(join(state, name), 'utf8')));
  const extra = [];
  const fixturePids = () => [...records('launch-').flatMap(entry => [entry.launcher, entry.browser]),
    ...records('browser-').map(entry => entry.helper), ...extra];
  f.cleanups.push(async () => {
    for (const pid of fixturePids()) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  });
  const env = root => ({ TMPDIR: root, MULTICA_TASK_ID: randomUUID(), MULTICA_TEST_BROWSER: config });
  return {
    f, executable, state, cloneDir, env, keep: pid => extra.push(pid),
    launches: () => records('launch-'),
    browsers: () => records('browser-'),
    closed: pid => existsSync(join(state, `closed-${pid}`)),
    registry: () => {
      const dir = f.state('browser-runs');
      return existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith('.json')) : [];
    },
    clones: () => readdirSync(cloneDir),
  };
}

async function waitFor(check, message, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() >= deadline) assert.fail(message);
    await delay(20);
  }
}

// Browsers and their helpers must be gone when the result arrives. A launcher whose provider crashed is not
// signalled, so it gets a moment to remove its profile and exit on its own.
async function assertBrowsersClosed(b) {
  const launches = b.launches();
  assert.ok(launches.length >= 1, 'no browser was launched');
  for (const { browser } of launches) {
    assert.equal(processAlive(browser), false, 'browser still running');
    assert.ok(b.closed(browser), 'browser did not finish its close');
  }
  // A helper exits on its own once its browser's pipe closes, a few milliseconds after the browser.
  for (const { helper } of b.browsers()) await waitFor(() => !processAlive(helper), 'browser helper still running', 500);
  assert.deepEqual(b.clones(), []);
  assert.deepEqual(b.registry(), []);
  for (const { launcher, profile } of launches) {
    await waitFor(() => !processAlive(launcher) && !existsSync(profile), 'launcher did not finish', 2000);
  }
}

test('Browser cleanup: a Codex turn closes its browser before the result, for success, turn error and crash', darwinOnly, async t => {
  for (const [mode, ok] of [['browser-ok', true], ['browser-fail', false], ['browser-exit', false]]) {
    await t.test(mode, async t => {
      const b = browserFixture(t, 'codex', mode);
      const root = taskFolder(b.f);
      const result = await b.f.startShim([], 'fixture prompt', b.env(root)).result;
      if (ok) assert.equal(result.code, 0, result.stderr);
      else assert.match(result.stdout, /"is_error":true/);
      await assertBrowsersClosed(b);
      assert.doesNotMatch(result.stderr, /browser cleanup/);
      assert.deepEqual(readdirSync(root).filter(name => name.startsWith('switchboard-codex-')), []);
    });
  }
});

test('Browser cleanup: catchable signals close a Codex browser that needs more than 250 ms', darwinOnly, async t => {
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) {
    await t.test(signal, async t => {
      const b = browserFixture(t, 'codex', 'browser-ok');
      const root = taskFolder(b.f);
      const run = startGatedShim(b.f, [], b.f.cwd, b.env(root));
      const active = await run.ready();
      assert.equal(b.registry().length, 1);
      const [launch] = b.launches();
      assert.ok(processAlive(launch.browser));
      assert.ok(run.child.kill(signal));
      const result = await run.result;
      assert.equal(result.code, 1);
      assert.match(result.stdout, /aborted/);
      assert.equal(processAlive(active.pid), false);
      await assertBrowsersClosed(b);
    });
  }
});

test('Browser cleanup: the non-Codex stop path closes the browser when the provider exits first and on cancel', darwinOnly, async t => {
  await t.test('success', async t => {
    const b = browserFixture(t, 'claude', 'browser-ok');
    const result = await b.f.startShim([], 'fixture prompt', b.env(taskFolder(b.f))).result;
    assert.equal(result.code, 0, result.stderr);
    await assertBrowsersClosed(b);
  });
  await t.test('cancel', async t => {
    const b = browserFixture(t, 'claude', 'browser-ok');
    const run = startGatedShim(b.f, [], b.f.cwd, b.env(taskFolder(b.f)));
    await run.ready();
    assert.ok(run.child.kill('SIGTERM'));
    const result = await run.result;
    assert.equal(result.code, 1);
    assert.match(result.stdout, /aborted/);
    await assertBrowsersClosed(b);
  });
});

test('Browser cleanup: the tool watchdog closes the browser and keeps its outcome', { ...darwinOnly, timeout: 30_000 }, async t => {
  const { beginBrowserTurn, runInBrowserTurn } = await import('../dist/adapters/browser-cleanup.js');
  const b = browserFixture(t, 'codex', 'browser-timeout');
  const root = taskFolder(b.f);
  const saved = { TMPDIR: process.env.TMPDIR, MULTICA_TEST_BROWSER: process.env.MULTICA_TEST_BROWSER };
  Object.assign(process.env, { TMPDIR: root, MULTICA_TEST_BROWSER: b.env(root).MULTICA_TEST_BROWSER });
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value == null) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const turn = await beginBrowserTurn(randomUUID());
  assert.ok(turn, 'the turn did not register');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let ticked = false;
  const result = await runInBrowserTurn(turn, () => runClass('coding', {
    cwd: b.f.cwd, platform: 'multica', prompt: 'fixture prompt', signal: t.signal,
  }, {
    event(event) {
      if (event.type === 'tool' && !ticked) {
        ticked = true;
        t.mock.timers.tick(60 * 60_000);
        t.mock.timers.reset();
      }
    },
  }));
  await turn.finish();
  assert.ok(ticked);
  assert.match(result.log.attempts[0].reason, /60-minute limit/);
  await assertBrowsersClosed(b);
});

// Starts a test browser whose launcher exits at once, so it runs detached with parent 1 like a real orphan.
function spawnOrphan(b, executable, args) {
  const code = `const c=require('node:child_process').spawn(process.argv[1],process.argv.slice(2),{detached:true,stdio:'ignore'});`
    + 'console.log(c.pid);c.unref();';
  const pid = Number(execFileSync(process.execPath, ['-e', code, executable, ...args], { encoding: 'utf8' }));
  b.keep(pid);
  return pid;
}

function sentinel(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'sentinel'), `keep ${dir}`);
  return () => createHash('sha256').update(readFileSync(join(dir, 'sentinel'))).digest('hex');
}

// Look-alike browsers that recovery must never signal: another run, headed, persistent and personal profiles,
// a shared ego session, a prefix sibling, duplicate flags, a symlink alias, an argv0 spoof and an attached one.
function startLookalikes(b, root, other) {
  const ego = join(dirname(b.executable), 'ego lite');
  copyFileSync(process.execPath, ego, fsConstants.COPYFILE_FICLONE);
  const config = join(b.f.root, 'bystander.json');
  const state = join(b.f.root, 'bystander-state');
  mkdirSync(state);
  writeFileSync(config, JSON.stringify({ state, cloneDir: join(b.f.root, 'bystander-clones') }));
  const elsewhere = join(b.f.root, 'elsewhere');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(root, 'alias'));
  const profiles = {
    otherRun: join(other, 'playwright_chromiumdev_profile-Other1'),
    headed: join(root, 'playwright_chromiumdev_profile-Headed'),
    persistent: join(root, 'Default'),
    personal: join(b.f.root, 'Library', 'Chrome', 'Default'),
    shared: join(b.f.root, 'ego-profile'),
    sibling: `${root}x/playwright_chromiumdev_profile-Sibli1`,
    duplicate: join(root, 'puppeteer_dev_chrome_profile-Dupli1'),
    alias: join(root, 'alias', 'browser-Alias1'),
    spoof: join(root, 'browser-Spoof1'),
    attached: join(root, 'inert-view-Attac1', 'profile'),
  };
  const hashes = Object.fromEntries(Object.entries(profiles).map(([name, dir]) => [name, sentinel(dir)]));
  const flags = dir => ['--headless', `--user-data-dir=${dir}`, `--fixture-config=${config}`];
  const pids = {
    otherRun: spawnOrphan(b, b.executable, [browserScript, ...flags(profiles.otherRun)]),
    headed: spawnOrphan(b, b.executable, [browserScript, `--user-data-dir=${profiles.headed}`, `--fixture-config=${config}`]),
    persistent: spawnOrphan(b, b.executable, [browserScript, ...flags(profiles.persistent)]),
    personal: spawnOrphan(b, b.executable, [browserScript, ...flags(profiles.personal)]),
    shared: spawnOrphan(b, ego, [browserScript, ...flags(profiles.shared)]),
    sibling: spawnOrphan(b, b.executable, [browserScript, ...flags(profiles.sibling)]),
    duplicate: spawnOrphan(b, b.executable, [browserScript, ...flags(profiles.duplicate), `--user-data-dir=${profiles.duplicate}`]),
    alias: spawnOrphan(b, b.executable, [browserScript, ...flags(profiles.alias)]),
  };
  const spoof = spawn(process.execPath, [browserScript, ...flags(profiles.spoof)], { argv0: b.executable, detached: true, stdio: 'ignore' });
  const attached = spawn(b.executable, [browserScript, ...flags(profiles.attached)], { detached: true, stdio: 'ignore' });
  pids.spoof = spoof.pid;
  pids.attached = attached.pid;
  b.keep(spoof.pid);
  b.keep(attached.pid);
  const before = Object.fromEntries(Object.entries(hashes).map(([name, hash]) => [name, hash()]));
  return {
    pids,
    assertUntouched() {
      for (const [name, pid] of Object.entries(pids)) assert.ok(processAlive(pid), `${name} was stopped`);
      for (const [name, hash] of Object.entries(hashes)) assert.equal(hash(), before[name], `${name} profile changed`);
    },
  };
}

// Hard-kills a gated shim and its provider group, leaving the test browser detached with parent 1.
async function abandonedBrowser(b, root) {
  const run = startGatedShim(b.f, [], b.f.cwd, b.env(root));
  const active = await run.ready();
  const [launch] = b.launches();
  b.keep(launch.browser);
  assert.ok(run.child.kill('SIGKILL'));
  await run.result;
  process.kill(-active.pid, 'SIGKILL');
  await waitFor(() => !processAlive(launch.launcher), 'launcher survived');
  await delay(300);
  assert.ok(processAlive(launch.browser), 'the detached browser should survive a hard kill');
  assert.equal(b.registry().length, 1, 'the killed turn should keep its record');
  return launch;
}

test('Browser cleanup: the next turn recovers a hard-killed turn\'s detached browser, with its folder kept or removed', { ...darwinOnly, timeout: 60_000 }, async t => {
  for (const keepRoot of [true, false]) {
    await t.test(keepRoot ? 'folder kept' : 'folder removed', async t => {
      const b = browserFixture(t, 'claude', 'browser-ok');
      const first = taskFolder(b.f);
      const launch = await abandonedBrowser(b, first);
      if (!keepRoot) rmSync(first, { recursive: true, force: true });
      const second = taskFolder(b.f);
      const keep = sentinel(join(second, 'work-sentinel'));
      const kept = keep();
      const next = await b.f.startShim([], 'fixture prompt', b.env(second)).result;
      assert.equal(next.code, 0, next.stderr);
      assert.equal(processAlive(launch.browser), false, 'the orphan survived recovery');
      assert.ok(b.closed(launch.browser), 'the orphan was not closed with SIGTERM first');
      assert.equal(keep(), kept);
      assert.deepEqual(b.registry(), []);
      const repeat = await b.f.startShim([], 'fixture prompt', b.env(taskFolder(b.f))).result;
      assert.equal(repeat.code, 0, repeat.stderr);
      assert.doesNotMatch(next.stderr + repeat.stderr, /browser cleanup/);
      assert.deepEqual(b.registry(), []);
    });
  }
});

test('Browser cleanup: recovery leaves protected and look-alike browsers running and logs no paths', { ...darwinOnly, timeout: 60_000 }, async t => {
  const b = browserFixture(t, 'claude', 'browser-ok');
  const first = taskFolder(b.f);
  const other = taskFolder(b.f);
  const launch = await abandonedBrowser(b, first);
  const bystanders = startLookalikes(b, first, other);
  await delay(300);
  const next = await b.f.startShim([], 'fixture prompt', b.env(taskFolder(b.f))).result;
  assert.equal(next.code, 0, next.stderr);
  assert.equal(processAlive(launch.browser), false, 'the orphan survived recovery');
  bystanders.assertUntouched();
  for (const text of [first, other, 'user-data-dir', 'profile']) assert.equal(next.stderr.includes(text), false);
});

test('Browser cleanup: a live turn never signals a parallel run or protected browsers while it closes its own', { ...darwinOnly, timeout: 60_000 }, async t => {
  const b = browserFixture(t, 'codex', 'browser-ok');
  const root = taskFolder(b.f);
  const other = taskFolder(b.f);
  const run = startGatedShim(b.f, [], b.f.cwd, b.env(root));
  await run.ready();
  const bystanders = startLookalikes(b, root, other);
  await delay(300);
  assert.ok(run.child.kill('SIGTERM'));
  const result = await run.result;
  assert.equal(result.code, 1);
  const [launch] = b.launches();
  assert.equal(processAlive(launch.browser), false);
  assert.ok(b.closed(launch.browser));
  bystanders.assertUntouched();
  // The look-alikes below the turn's own folder have parents or no proof, so finish keeps the record.
  assert.match(result.stderr, /Switchboard browser cleanup: \d+ browser process\(es\) (still have a parent|could not be verified)/);
  for (const text of [root, other, 'user-data-dir']) assert.equal(result.stderr.includes(text), false);
});

test('Browser cleanup: the code-sign clone cleanup helper is never interrupted', darwinOnly, async t => {
  const b = browserFixture(t, 'codex', 'browser-ok', { cleanupHelper: true });
  const run = startGatedShim(b.f, [], b.f.cwd, b.env(taskFolder(b.f)));
  await run.ready();
  assert.ok(run.child.kill('SIGTERM'));
  await run.result;
  const [launch] = b.launches();
  await assertBrowsersClosed(b);
  await waitFor(() => existsSync(join(b.state, `cleanup-${launch.browser}`)), 'the clone cleanup helper was interrupted');
});

test('OpenCode Go keeps its pointer and Claude and standalone runs keep their original prompt', async t => {
  const f = fixture(t, [
    account('claude', 'claude', 'inspect-context'),
    account('codex', 'codex', 'inspect-context'),
    account('agy', 'agy', 'inspect-context', { riskAccepted: true }),
    account('go', 'opencode-go', 'inspect-context', { overageOffConfirmed: true }),
  ], [
    ...coding(route('codex', 'gpt-6.2-sol', 'xhigh')),
    { name: 'agy', routes: [route('agy', 'gemini-test')] },
    { name: 'claude', routes: [route('claude')] },
    { name: 'go', routes: [route('go', 'opencode-go/deepseek-v4.1-flash', 'max')] },
  ]);
  seedMulticaWorkspace(f.cwd);
  mkdirSync(join(f.configPath, '..', 'inspect-context', 'state'));
  const go = shimReply(await f.shim(['--model', 'go']));
  assert.equal(go.prompt, combinedPointer + '\n\nfixture prompt');
  assert.equal(go.agentsMd.exists, false);
  assert.equal(shimReply(await f.shim(['--model', 'claude'])).prompt, 'fixture prompt');
  for (const name of ['coding', 'agy', 'go']) {
    const run = await f.run(name);
    assert.equal(run.code, 0, run.stderr);
    const seen = JSON.parse(run.stdout.trim());
    assert.equal(seen.prompt, 'fixture prompt');
    assert.equal(seen.agentsMd.exists, false);
    assert.deepEqual(seen.skills, []);
  }
});

test('tool runs record results and duration, and failover keeps ordering and reset details', async t => {
  const f = fixture(t, [account('first', 'claude', 'cap'), account('second', 'claude', 'tools')],
    coding(route('second')), { git: true });
  const result = await f.run();
  assert.equal(result.code, 0, result.stderr);
  const run = f.log();
  const events = readTimeline(run.run);
  assert.deepEqual(events.map(event => event.type), [
    'run_start', 'attempt_start', 'preflight', 'tool', 'tool_end',
    'tool', 'tool_end', 'text', 'usage', 'attempt_end', 'run_end',
  ]);
  assert.ok(events.every(event => new Date(event.t).toISOString() === event.t));
  assert.ok(events.every((event, index) => index === 0 || event.t >= events[index - 1].t));
  const [, , , ls, lsEnd, fail, failEnd, text, , attempt, end] = events;
  assert.deepEqual([ls.name, ls.summary, ls.input, ls.id], ['Bash', 'ls', '{"command":"ls"}', 'tool-ls']);
  assert.deepEqual([lsEnd.id, lsEnd.status, lsEnd.output], ['tool-ls', 'ok', 'a.txt']);
  assert.ok(Number.isInteger(lsEnd.ms) && lsEnd.ms >= 0);
  assert.deepEqual([fail.name, fail.summary, failEnd.status, failEnd.output], ['Bash', 'false', 'error', 'exit 1']);
  assert.deepEqual([text.text, attempt.outcome, end.outcome, end.result], ['done', 'ok', 'ok', 'done']);
  assert.equal(run.origin, undefined);
  const file = f.state(`timelines/${run.run}.jsonl`);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(f.state('timelines')).mode & 0o777, 0o700);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /fixture prompt/);

  f.config(coding(route('first'), route('second')));
  const backup = await f.run();
  assert.equal(backup.code, 0, backup.stderr);
  const backupEvents = readTimeline(f.log().run);
  const [capped, failover, next] = backupEvents.slice(4, 7);
  assert.deepEqual(backupEvents.map(event => event.type), [
    'run_start', 'attempt_start', 'preflight', 'usage', 'attempt_end', 'failover',
    'attempt_start', 'preflight', 'tool', 'tool_end', 'tool', 'tool_end', 'text', 'usage', 'attempt_end', 'run_end',
  ]);
  assert.deepEqual([capped.attempt, capped.outcome, capped.resetAt], [0, 'cap', reset]);
  assert.deepEqual([failover.attempt, failover.from, failover.to, failover.reason, failover.resetAt],
    [1, 'first', 'second', capped.reason, reset]);
  assert.equal(next.attempt, 1);
});

function recordedUsage(f) {
  const events = readTimeline(f.log().run);
  const rows = events.filter(event => event.type === 'usage');
  assert.equal(events[0].v, 2);
  assert.equal(rows.length, events.filter(event => event.type === 'attempt_end').length);
  assert.ok(rows.length > 0);
  for (const row of rows) {
    const end = events[events.indexOf(row) + 1];
    assert.deepEqual([end.type, end.attempt], ['attempt_end', row.attempt]);
  }
  return rows.map(({ t, type, ...fields }) => fields);
}

test('Claude usage prefers the final result and links a resumed shim session', async t => {
  const f = fixture(t, [account('first', 'claude', 'usage-final')], coding(route('first')));
  const prompt = 'fixture é 🚦';
  const first = await f.shim([], prompt);
  assert.equal(first.code, 0, first.stderr);
  const sessionHash = createHash('sha256').update('claude-provider-session').digest('hex');
  const expected = { attempt: 0, account: 'first', source: 'final', sessionMode: 'fresh', sessionHash,
    promptBytes: 15, requestCount: 2, requestIds: ['req_claude_1', 'req_claude_2'],
    inputTokens: 23, outputTokens: 16, cacheWriteTokens: 0 };
  assert.deepEqual(recordedUsage(f), [expected]);
  const events = first.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.at(-1).usage.output_tokens, 16);
  assert.equal((await f.shim(['--resume', events[0].session_id], prompt)).code, 0);
  assert.deepEqual(recordedUsage(f), [{ ...expected, sessionMode: 'resumed' }]);
  const raw = readFileSync(f.state(`timelines/${f.log().run}.jsonl`), 'utf8');
  assert.ok(!raw.includes('claude-provider-session') && !raw.includes(prompt));
});

test('a capped Claude stream deduplicates response usage and leaves missing counters absent', async t => {
  const f = fixture(t, [account('first', 'claude', 'usage-capped'), account('next')], coding(route('first'), route('next')));
  assert.equal((await f.run()).code, 0);
  const [capped, next] = recordedUsage(f);
  assert.deepEqual(capped, { attempt: 0, account: 'first', source: 'partial', sessionMode: 'fresh',
    sessionHash: createHash('sha256').update('claude-provider-session').digest('hex'),
    promptBytes: 14, requestCount: 2, requestIds: ['req_claude_1', 'req_claude_2'],
    inputTokens: 15, outputTokens: 12, cacheReadTokens: 90 });
  assert.equal(next.source, 'none');
  assert.ok(!Object.hasOwn(next, 'outputTokens'));
});

test('Antigravity preserves cumulative native usage and counts generation traces per attempt', async t => {
  const f = fixture(t, [account('first', 'agy', 'usage-capped', { riskAccepted: true }),
    account('next', 'agy', 'usage-final', { riskAccepted: true })],
  coding(route('first', 'gemini-test'), route('next', 'gemini-test')));
  const result = await f.run();
  assert.equal(result.code, 0, result.stderr);
  const [partial, final] = recordedUsage(f);
  const common = { sessionMode: 'fresh', sessionHash: createHash('sha256').update('agy-session').digest('hex'),
    promptBytes: 14, requestCount: 2, requestIds: ['req_gy_1', 'req_gy_2'], generationCalls: 2 };
  assert.deepEqual(partial, { ...common, attempt: 0, account: 'first', source: 'partial',
    inputTokens: 25, outputTokens: 7, cacheReadTokens: 0,
    agy: { input_tokens: 25, output_tokens: 7, cache_read_tokens: 0 } });
  assert.deepEqual(final, { ...common, attempt: 1, account: 'next', source: 'final',
    inputTokens: 30, outputTokens: 9, cacheReadTokens: 0,
    agy: { input_tokens: 30, output_tokens: 9, cache_read_tokens: 0, thinking_tokens: 2, total_tokens: 41 } });
  assert.doesNotMatch(readProviderLog(f.log().run).text, /agy-session/);
});

test('resumed Antigravity reports cumulative native counters separately from attempt usage', async t => {
  const f = fixture(t, [account('agy', 'agy', 'usage-final', { riskAccepted: true })], coding(route('agy', 'gemini-test')));
  const first = await f.shim();
  assert.equal(first.code, 0, first.stderr);
  const [fresh] = recordedUsage(f);
  const session = JSON.parse(first.stdout.split('\n')[0]).session_id;
  assert.equal((await f.shim(['--resume', session])).code, 0);
  assert.deepEqual(recordedUsage(f), [{ ...fresh, sessionMode: 'resumed', source: 'partial', agyScope: 'session',
    inputTokens: 25, outputTokens: 7, agy: { ...fresh.agy, input_tokens: 55, total_tokens: 66 } }]);
});

test('Codex subtracts restored thread counters from resumed-attempt usage', async t => {
  const f = fixture(t, [account('codex', 'codex', 'usage')], coding(route('codex', 'gpt-6.2-sol', 'xhigh')));
  const first = await f.shim();
  assert.equal(first.code, 0, first.stderr);
  const expected = { attempt: 0, account: 'codex', source: 'partial', sessionMode: 'fresh',
    sessionHash: createHash('sha256').update('codex-thread').digest('hex'),
    promptBytes: 14, inputTokens: 10, outputTokens: 4, cacheReadTokens: 0 };
  assert.deepEqual(recordedUsage(f), [expected]);
  const session = JSON.parse(first.stdout.split('\n')[0]).session_id;
  assert.equal((await f.shim(['--resume', session])).code, 0);
  assert.deepEqual(recordedUsage(f), [{ ...expected, sessionMode: 'resumed' }]);
});

test('OpenCode Go counts each provider step once across SSE and export', async t => {
  const f = fixture(t, [account('go', 'opencode-go', 'usage', { overageOffConfirmed: true })],
    coding(route('go', 'opencode-go/deepseek-v4.1-flash', 'max')));
  const result = await f.run();
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(recordedUsage(f), [{ attempt: 0, account: 'go', source: 'final', sessionMode: 'fresh',
    sessionHash: createHash('sha256').update('ses_go').digest('hex'),
    promptBytes: 14, requestCount: 2, inputTokens: 14, outputTokens: 11, cacheReadTokens: 2 }]);
});

test('timeline truncates detail while retaining the end and redacts before writing', t => {
  const f = fixture(t, [], undefined);
  const multicaToken = 'opaque-fixture-runtime-value';
  const previous = process.env.MULTICA_TOKEN;
  process.env.MULTICA_TOKEN = multicaToken;
  t.after(() => {
    if (previous === undefined) delete process.env.MULTICA_TOKEN;
    else process.env.MULTICA_TOKEN = previous;
  });
  const run = 'r_large';
  const prompt = 'a private\nprompt with "quotes"';
  const recorder = openTimeline(run, prompt);
  recorder.record({ type: 'run_start', v: 1, run, class: 'coding', platform: 'cli' });
  recorder.record({ type: 'attempt_start', attempt: 0, provider: 'claude', account: 'a', model: 'haiku', effort: 'low' });

  const binary = 'sk-ant-synthetic-output-token';
  const oauth = 'fake-opaque-oauth-value';
  const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nprivate-material\n-----END OPENSSH PRIVATE KEY-----';
  recorder.text(0, 'a private\n');
  recorder.text(0, 'prompt with "quotes"');
  recorder.report(0, { type: 'tool', tool: { id: 'clean', name: 'Bash', input: { command: 'ls' } } });
  recorder.report(0, { type: 'tool_end', id: 'clean', ok: true,
    output: [binary, multicaToken, pem, JSON.stringify({ accessToken: oauth })].join('\n') });
  recorder.report(0, { type: 'tool', tool: { id: 'credentials', name: 'Read', input: { file_path: '/fixture/.credentials.json' } } });
  recorder.report(0, { type: 'tool_end', id: 'credentials', ok: true, output: 'private credential-file content' });

  const output = 'HEAD' + 'x'.repeat(9992) + 'TAIL';
  for (let i = 0; i < 300; i++) {
    const id = String(i);
    recorder.report(0, { type: 'tool', tool: { id, name: 'Bash', input: { command: 'ls' } } });
    recorder.report(0, { type: 'tool_end', id, ok: true, output });
  }
  const requestIds = Array.from({ length: 100 }, (_, index) => `fixture_${index}_${'x'.repeat(100)}`);
  recorder.record({ type: 'usage', attempt: 0, account: 'a', source: 'final', outputTokens: 32, requestCount: 100, requestIds });
  recorder.record({ type: 'attempt_end', attempt: 0, outcome: 'ok', reason: 'done' });
  recorder.record({ type: 'run_end', outcome: 'ok', result: prompt });
  recorder.close();

  const path = f.state(`timelines/${run}.jsonl`);
  const raw = readFileSync(path, 'utf8');
  for (const secret of [prompt, JSON.stringify(prompt).slice(1, -1), binary, multicaToken, oauth, 'private-material', 'private credential-file content']) {
    assert.equal(raw.includes(secret), false);
  }
  const events = readTimeline(run);
  assert.equal(events.find(event => event.type === 'text').text, '[prompt omitted]');
  assert.equal(events.find(event => event.type === 'tool' && event.id === 'credentials').summary, '/fixture/.credentials.json');
  assert.equal(events.find(event => event.type === 'tool_end' && event.id === 'credentials').output, '[omitted: credential file]');
  const keptOutput = events.find(event => event.type === 'tool_end' && event.id === '0').output;
  assert.equal(keptOutput, output.slice(0, 3000) + '\n…[6000 chars omitted]…\n' + output.slice(-1000));
  assert.ok(statSync(path).size <= retention.runBytes);
  assert.equal(events.filter(event => event.type === 'truncated').length, 1);
  assert.deepEqual(events.slice(-3).map(event => event.type), ['usage', 'attempt_end', 'run_end']);
  const { outputTokens, requestCount, requestIds: recordedIds } = events.at(-3);
  assert.deepEqual([outputTokens, requestCount, recordedIds], [32, 100, undefined]);
  assert.equal(events.at(-1).result, '[prompt omitted]');
});

for (const [provider, model, effort, primary, child, options] of [
  ['codex', 'gpt-6.2-sol', 'xhigh', 'codex-thread', 'codex.child+fixture', {}],
  ['opencode-go', 'opencode-go/deepseek-v4.1-flash', 'max', 'ses_go', 'ses.go+child', { overageOffConfirmed: true }],
]) {
  test(`${provider} hashes the primary and a late opaque child ID in CLI history`, async t => {
    const f = fixture(t, [account('first', provider, 'usage-private', options)], coding(route('first', model, effort)));
    const result = await f.run();
    assert.equal(result.code, 0, result.stderr);
    const { run } = f.log();
    const raw = readFileSync(f.state(`timelines/${run}.jsonl`), 'utf8');
    const hash = id => createHash('sha256').update(id).digest('hex');
    assert.ok(!raw.includes(primary) && !raw.includes(child));
    const events = readTimeline(run);
    const end = events.find(event => event.type === 'tool_end');
    assert.equal(end.output, `Read ${hash(primary)} and ${hash(child)}`);
    assert.ok(events.some(event => event.type === 'tool' && event.id === end.id));
    assert.ok(Number.isFinite(end.ms) && end.ms >= 0);
    assert.equal(events.find(event => event.type === 'usage').sessionHash, hash(primary));
  });
}

test('a later attempt protects earlier history and oversized fields are omitted as a whole', t => {
  const f = fixture(t, [], undefined);
  const run = 'r_late-session';
  const sessions = trackSessions();
  const recorder = openTimeline(run, '', sessions);
  const later = 'ses_late+fixture';
  const digest = createHash('sha256').update(later).digest('hex');
  recorder.text(0, 'Saw ses_late');
  recorder.text(0, '+fixture earlier');
  recorder.report(0, { type: 'tool', tool: { id: 'read', name: 'Read',
    input: { file_path: 'notes.txt', [later]: 'metadata' } } });
  recorder.report(0, { type: 'tool_end', id: 'read', ok: true,
    output: 'private start' + 'x'.repeat(retention.runBytes) + later + 'private tail' });
  recorder.record({ type: 'usage', attempt: 0, account: 'first', source: 'partial',
    requestCount: 2, requestIds: [`req_${later}`, 'unrelated-request'], outputTokens: 0 });
  recorder.record({ type: 'attempt_end', attempt: 0, outcome: 'cap', reason: `cap during ${later}` });
  recorder.record({ type: 'failover', attempt: 1, from: 'first', to: 'second', outcome: 'cap', reason: later });
  recorder.record({ type: 'handoff', attempt: 1, text: `Continue after ${later}` });
  assert.equal(existsSync(f.state(`timelines/${run}.jsonl`)), false);
  sessions.observe(later);
  recorder.record({ type: 'usage', attempt: 1, account: 'second', source: 'none', sessionHash: digest });
  recorder.record({ type: 'attempt_end', attempt: 1, outcome: 'ok', reason: 'completed' });
  recorder.record({ type: 'run_end', outcome: 'ok', result: `Finished ${later}` });
  recorder.close();

  const stored = readFileSync(f.state(`timelines/${run}.jsonl`), 'utf8');
  for (const raw of [later, 'private start', 'private tail']) assert.equal(stored.includes(raw), false);
  const events = readTimeline(run);
  assert.deepEqual(events.map(event => event.type),
    ['text', 'tool', 'tool_end', 'usage', 'attempt_end', 'failover', 'handoff', 'usage', 'attempt_end', 'run_end']);
  assert.equal(events[0].text, `Saw ${digest} earlier`);
  assert.equal(JSON.parse(events[1].input)[digest], 'metadata');
  assert.match(events[2].output, /^\[detail omitted:/);
  assert.deepEqual(events[3].requestIds, ['unrelated-request']);
  assert.deepEqual([events[3].requestCount, events[3].outputTokens], [2, 0]);
  assert.equal(events[4].reason, `cap during ${digest}`);
  assert.equal(events[6].text, `Continue after ${digest}`);
  assert.equal(events.at(-1).result, `Finished ${digest}`);
});

test('timeline keeps counters and lifecycle when session tracking exceeds its bound', t => {
  fixture(t, [], undefined);
  const sessions = trackSessions();
  const run = 'r_session-overflow';
  const recorder = openTimeline(run, '', sessions);
  recorder.text(0, 'session-256 should never reach disk');
  for (let index = 0; index <= 256; index++) sessions.observe(`session-${index}`);
  recorder.record({ type: 'usage', attempt: 0, account: 'first', source: 'final', outputTokens: 19,
    requestCount: 1, requestIds: ['session-256'] });
  recorder.record({ type: 'attempt_end', attempt: 0, outcome: 'ok', reason: 'session-256 finished' });
  recorder.record({ type: 'run_end', outcome: 'ok', result: 'session-256 finished' });
  recorder.close();
  const events = readTimeline(run);
  assert.deepEqual(events.map(event => event.type), ['truncated', 'usage', 'attempt_end', 'run_end']);
  assert.equal(events[1].outputTokens, 19);
  assert.equal(events[1].requestCount, 1);
  assert.equal(events[1].requestIds, undefined);
  assert.doesNotMatch(JSON.stringify(events), /session-256/);
});

test('session tracking fails closed when ID spellings exceed its byte budget', () => {
  const sessions = trackSessions();
  for (let index = 0; index < 16; index++) sessions.observe(String(index).padEnd(512, 'a'));
  assert.equal(sessions.hash('ordinary text', 1000), 'ordinary text');
  sessions.observe('another-id');
  assert.equal(sessions.hash('ordinary text', 1000), undefined);
  assert.equal(sessions.contains('another-id'), true);
});

test('staged detail has a byte limit even when its published form would fit', t => {
  fixture(t, [], undefined);
  const run = 'r_staged-overflow';
  const recorder = openTimeline(run, '');
  const output = 'x'.repeat(retention.runBytes - 1000);
  for (let index = 0; index < 6; index++) {
    recorder.report(0, { type: 'tool_end', id: `tool-${index}`, ok: true, output });
  }
  recorder.record({ type: 'usage', attempt: 0, account: 'first', source: 'final', outputTokens: 8 });
  recorder.record({ type: 'attempt_end', attempt: 0, outcome: 'ok', reason: 'completed' });
  recorder.record({ type: 'run_end', outcome: 'ok', result: 'done' });
  recorder.close();
  const events = readTimeline(run);
  assert.deepEqual(events.filter(event => event.type === 'tool_end').map(event => event.id),
    ['tool-0', 'tool-1', 'tool-2', 'tool-3']);
  assert.deepEqual(events.slice(-4).map(event => event.type), ['truncated', 'usage', 'attempt_end', 'run_end']);
  assert.equal(events.at(-3).outputTokens, 8);
});

test('an interrupted recorder leaves no unpublished timeline detail on disk', t => {
  const f = fixture(t, [], undefined);
  const moduleUrl = new URL('../dist/timeline.js', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { openTimeline } from ${JSON.stringify(moduleUrl)};
    const timeline = openTimeline('r_interrupted', '');
    timeline.report(0, { type: 'tool_end', id: 'read', ok: true, output: 'unannounced-session' });
    process.kill(process.pid, 'SIGKILL');
  `], { cwd: f.cwd, timeout: 5000 });
  assert.equal(child.signal, 'SIGKILL');
  assert.equal(existsSync(f.state('timelines')), false);
});

test('timeline retention prunes run pairs by age, count and bytes and preserves the current run', t => {
  const f = fixture(t, [], undefined);
  const directory = f.state('timelines');
  mkdirSync(directory, { recursive: true });
  const now = Date.now();
  const days = 86_400_000;
  const unrelated = f.state('agy-r_invalid-suffix.log.bak');
  writeFileSync(unrelated, 'untouched');
  const link = f.state('timelines/r_symlink.jsonl');
  symlinkSync(unrelated, link);
  for (let i = 0; i < 600; i++) {
    const time = new Date(now - (i >= 550 ? 15 * days : i * 1000));
    const timeline = f.state(`timelines/r_${i}.jsonl`);
    const log = f.state(`agy-r_${i}.log`);
    writeFileSync(timeline, '');
    writeFileSync(log, 'test');
    if (i === 2) truncateSync(log, 30 * 1024 ** 2);
    if (i < 90) truncateSync(timeline, 1024 ** 2);
    utimesSync(timeline, time, time);
    utimesSync(log, time, time);
  }

  pruneTimelines({ keep: 'r_549' });
  assert.ok(existsSync(f.state('timelines/r_549.jsonl')));
  assert.ok(existsSync(f.state('agy-r_549.log')));
  assert.ok(existsSync(f.state('agy-r_2.log')));
  assert.equal(readFileSync(unrelated, 'utf8'), 'untouched');
  assert.equal(readFileSync(link, 'utf8'), 'untouched');
  assert.equal(readTimeline('r_symlink'), undefined);
  const timelines = readdirSync(directory).filter(name => /^r_\d+\.jsonl$/.test(name)).map(name => name.slice(0, -6));
  const logs = readdirSync(f.state('')).filter(name => /^agy-r_\d+\.log$/.test(name)).map(name => name.slice(4, -4));
  assert.deepEqual(logs.sort(), timelines.sort());
  assert.ok(timelines.length < 500);
  let bytes = 0;
  for (const run of timelines) {
    for (const path of [f.state(`timelines/${run}.jsonl`), f.state(`agy-${run}.log`)]) {
      const info = statSync(path);
      assert.ok(info.mtimeMs >= now - 14 * days);
      bytes += info.size;
    }
  }
  assert.ok(bytes <= retention.totalBytes);
  pruneTimelines({ keep: 'r_549', runs: 2 });
  assert.deepEqual(readdirSync(directory).sort(), ['r_0.jsonl', 'r_549.jsonl', 'r_symlink.jsonl']);
});

test('readRuns sorts by start time stably and puts invalid dates last', t => {
  const f = fixture(t, [], undefined);
  const run = (id, started, ended) => ({ run: id, started, ended, attempts: [] });
  mkdirSync(f.state(''), { recursive: true });
  writeFileSync(f.state('runs.jsonl'), [
    run('r_b', '2026-01-01T12:00:00Z', '2026-01-01T12:10:00Z'),
    run('r_invalid', 'bad', '2026-01-01T12:11:00Z'),
    run('r_a', '2026-01-01T11:00:00Z', '2026-01-01T12:20:00Z'),
    run('r_tie', '2026-01-01T12:00:00Z', '2026-01-01T12:40:00Z'),
    run('r_missing', undefined, '2026-01-01T12:41:00Z'),
  ].map(entry => JSON.stringify(entry)).join('\n') + '\n"interrupted');
  assert.deepEqual(readRuns().map(entry => entry.run), ['r_b', 'r_tie', 'r_a', 'r_invalid', 'r_missing']);
  assert.deepEqual(readRuns(1).map(entry => entry.run), ['r_b']);
});

const multicaAgentId = '12000000-0000-0000-0000-000000000001';
const multicaTaskId = '12000000-0000-0000-0000-000000000002';
const multicaIssueId = '12000000-0000-0000-0000-000000000003';
const multicaBaseOrigin = { agentName: 'Agent Name', agentId: multicaAgentId, taskId: multicaTaskId };
const validTaskContext = {
  managed_by: 'multica-daemon-task',
  agent_id: multicaAgentId,
  issue_id: multicaIssueId,
  extra_daemon_field: 'ignored',
};

function setupMulticaOrigin(t, { mode = 'ok' } = {}) {
  const f = fixture(t, [account('a', 'claude', mode)], coding(route('a')));
  const cliPath = join(f.cwd, 'fake multica');
  const counterPath = join(f.root, 'multica-cli-calls.log');
  const env = {
    MULTICA_AGENT_NAME: 'Agent\t Name\x7f',
    MULTICA_AGENT_ID: multicaAgentId,
    MULTICA_TASK_ID: multicaTaskId,
    MULTICA_SERVER_URL: 'https://api.multica.example',
    MULTICA_CLI_PATH: cliPath,
  };
  function setCli(body = 'printf \'%s\\n\' \'{"slug":"example"}\'') {
    const quotedCounter = counterPath.replaceAll('\'', "'\\''");
    writeFileSync(cliPath, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${quotedCounter}'\n${body}\n`, { mode: 0o700 });
    chmodSync(cliPath, 0o700);
  }
  setCli('[ "$*" = "workspace get --output json" ] && [ "$MULTICA_TASK_ID" ] || exit 1\nprintf \'%s\\n\' \'{"slug":"example"}\'');
  function cliCalls() {
    if (!existsSync(counterPath)) return [];
    const raw = readFileSync(counterPath, 'utf8').trimEnd();
    return raw ? raw.split('\n') : [];
  }
  function writeMarker(dirPath, content, { dirMode = 0o755, fileMode = 0o644 } = {}) {
    mkdirSync(dirPath, { recursive: true, mode: dirMode });
    chmodSync(dirPath, dirMode);
    const markerPath = join(dirPath, 'daemon_task_context.json');
    const serialized = typeof content === 'string' ? content : JSON.stringify(content);
    writeFileSync(markerPath, serialized, { mode: fileMode });
    chmodSync(markerPath, fileMode);
    return markerPath;
  }
  function assertShimOk(result) {
    assert.equal(result.code, 0, result.stderr);
    const events = result.stdout.trim().split('\n').map(line => JSON.parse(line));
    const terminal = events.at(-1);
    assert.equal(terminal.type, 'result');
    assert.equal(terminal.subtype, 'success');
    assert.equal(terminal.is_error, false);
    return events;
  }
  function assertOrigin(expected) {
    const record = f.log();
    const firstEvent = readTimeline(record.run)[0];
    assert.equal(firstEvent.type, 'run_start');
    assert.deepEqual(record.origin, expected);
    assert.deepEqual(firstEvent.origin, expected);
    if (expected.issueId === undefined) {
      assert.equal('issueId' in record.origin, false);
      assert.equal('url' in record.origin, false);
      assert.equal('issueId' in firstEvent.origin, false);
      assert.equal('url' in firstEvent.origin, false);
    }
  }
  return { f, env, setCli, cliCalls, writeMarker, assertShimOk, assertOrigin };
}

test('shim captures validated Multica origin and sends the same Claude tool transcript', async t => {
  const { f, env, setCli, cliCalls, writeMarker, assertShimOk, assertOrigin } = setupMulticaOrigin(t, { mode: 'tools' });
  writeMarker(join(f.cwd, '.multica'), validTaskContext, { dirMode: 0o755, fileMode: 0o644 });

  const working = await f.shim([], undefined, undefined, env);
  const events = assertShimOk(working);
  assert.deepEqual(cliCalls(), ['workspace get --output json']);
  assertOrigin({ ...multicaBaseOrigin, issueId: multicaIssueId, url: `https://multica.example/example/issues/${multicaIssueId}` });
  assert.deepEqual(events.map(event => event.type), ['system', 'assistant', 'user', 'assistant', 'user', 'assistant', 'result']);
  assert.deepEqual(events.filter(event => event.type === 'user').map(event => event.message.content[0].type), ['tool_result', 'tool_result']);
  assert.doesNotMatch(working.stdout, /"tool_end"/);

  setCli('exit 1');
  const failedLookup = await f.shim([], undefined, undefined, env);
  assertShimOk(failedLookup);
  assert.equal(cliCalls().length, 2);
  assertOrigin({ ...multicaBaseOrigin, issueId: multicaIssueId });
});

test('Multica origin omits issue link for symlinked, missing, or nonregular task context paths', async t => {
  const cases = [
    {
      name: 'missing .multica directory',
      setup() {},
    },
    {
      name: 'missing marker file',
      setup({ f }) {
        const dir = join(f.cwd, '.multica');
        mkdirSync(dir, { recursive: true, mode: 0o755 });
        chmodSync(dir, 0o755);
      },
    },
    {
      name: 'symlinked .multica outside checkout',
      setup({ f, writeMarker }) {
        const outside = join(f.root, 'outside-multica');
        writeMarker(outside, validTaskContext);
        symlinkSync(outside, join(f.cwd, '.multica'));
      },
    },
    {
      name: 'symlinked .multica in-checkout alias',
      setup({ f, writeMarker }) {
        const aliasTarget = join(f.cwd, 'real-multica');
        writeMarker(aliasTarget, validTaskContext);
        symlinkSync('real-multica', join(f.cwd, '.multica'));
      },
    },
    {
      name: 'symlinked marker leaf',
      setup({ f }) {
        const dir = join(f.cwd, '.multica');
        mkdirSync(dir, { recursive: true, mode: 0o755 });
        chmodSync(dir, 0o755);
        const outsideFile = join(f.root, 'outside-context.json');
        writeFileSync(outsideFile, JSON.stringify(validTaskContext), { mode: 0o644 });
        chmodSync(outsideFile, 0o644);
        symlinkSync(outsideFile, join(dir, 'daemon_task_context.json'));
      },
    },
    {
      name: 'directory leaf instead of regular file',
      setup({ f }) {
        const leafDir = join(f.cwd, '.multica', 'daemon_task_context.json');
        mkdirSync(leafDir, { recursive: true, mode: 0o755 });
        chmodSync(join(f.cwd, '.multica'), 0o755);
        chmodSync(leafDir, 0o755);
      },
    },
    {
      name: 'fifo leaf instead of regular file',
      setup({ f }) {
        const dir = join(f.cwd, '.multica');
        mkdirSync(dir, { recursive: true, mode: 0o755 });
        chmodSync(dir, 0o755);
        execFileSync('mkfifo', ['-m', '0644', join(dir, 'daemon_task_context.json')]);
      },
    },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async st => {
      const ctx = setupMulticaOrigin(st);
      entry.setup(ctx);
      const res = await ctx.f.shim([], undefined, undefined, ctx.env);
      ctx.assertShimOk(res);
      ctx.assertOrigin(multicaBaseOrigin);
      assert.deepEqual(ctx.cliCalls(), []);
    });
  }
});

test('Multica origin rejects group- or other-writable directories and markers without changing permissions', async t => {
  const cases = [
    { name: 'group-writable directory', dirMode: 0o775, fileMode: 0o644 },
    { name: 'other-writable directory', dirMode: 0o757, fileMode: 0o644 },
    { name: 'group-writable marker', dirMode: 0o755, fileMode: 0o664 },
    { name: 'other-writable marker', dirMode: 0o755, fileMode: 0o646 },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async st => {
      const { f, env, cliCalls, writeMarker, assertShimOk, assertOrigin } = setupMulticaOrigin(st);
      const dirPath = join(f.cwd, '.multica');
      const markerPath = writeMarker(dirPath, validTaskContext, { dirMode: entry.dirMode, fileMode: entry.fileMode });
      const res = await f.shim([], undefined, undefined, env);
      assertShimOk(res);
      assertOrigin(multicaBaseOrigin);
      assert.deepEqual(cliCalls(), []);
      assert.equal(statSync(dirPath).mode & 0o777, entry.dirMode);
      assert.equal(statSync(markerPath).mode & 0o777, entry.fileMode);
    });
  }
});

test('Multica origin rejects oversized, malformed, foreign, or invalid marker payloads', async t => {
  const sentinel = 'rejected-marker-sentinel-value';
  const baseOversized = JSON.stringify({ ...validTaskContext, padding: sentinel });
  const padLength = 64 * 1024 + 1 - Buffer.byteLength(baseOversized, 'utf8');
  const oversized = JSON.stringify({ ...validTaskContext, padding: sentinel + 'x'.repeat(padLength) });
  assert.equal(Buffer.byteLength(oversized, 'utf8'), 64 * 1024 + 1);

  const cases = [
    { name: 'oversized marker (> 64 KiB)', content: oversized, checkSentinel: true },
    { name: 'malformed JSON', content: `{"managed_by":"multica-daemon-task","issue_id":"${sentinel}"`, checkSentinel: true },
    { name: 'non-object JSON array', content: [validTaskContext] },
    { name: 'missing discriminator', content: { agent_id: multicaAgentId, issue_id: multicaIssueId } },
    { name: 'foreign discriminator', content: { managed_by: 'other-daemon', agent_id: multicaAgentId, issue_id: multicaIssueId } },
    { name: 'invalid issue UUID string', content: { managed_by: 'multica-daemon-task', agent_id: multicaAgentId, issue_id: 'not-a-valid-uuid' } },
    { name: 'non-string issue_id', content: { managed_by: 'multica-daemon-task', agent_id: multicaAgentId, issue_id: 12345 } },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async st => {
      const { f, env, cliCalls, writeMarker, assertShimOk, assertOrigin } = setupMulticaOrigin(st);
      writeMarker(join(f.cwd, '.multica'), entry.content);
      const res = await f.shim([], undefined, undefined, env);
      assertShimOk(res);
      assertOrigin(multicaBaseOrigin);
      assert.deepEqual(cliCalls(), []);
      if (entry.checkSentinel) {
        assert.equal(res.stdout.includes(sentinel), false);
        assert.equal(res.stderr.includes(sentinel), false);
        const record = f.log();
        assert.equal(JSON.stringify(record).includes(sentinel), false);
        assert.equal(JSON.stringify(readTimeline(record.run)).includes(sentinel), false);
      }
    });
  }
});

const multicaStatPreload = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const mode = process.env.TEST_STAT_MODE;
const origOpen = fs.openSync;
const origClose = fs.closeSync;
const origLstat = fs.lstatSync;
const origFstat = fs.fstatSync;
const markerFds = new Set();
let dirLstatCount = 0;

const inc = v => typeof v === 'bigint' ? v + 1n : v + 1;
const zero = v => typeof v === 'bigint' ? 0n : 0;

function cloneStats(s, overrides) {
  return Object.assign(Object.create(Object.getPrototypeOf(s)), s, overrides);
}

fs.openSync = function (path, ...rest) {
  const fd = origOpen.call(this, path, ...rest);
  if (typeof path === 'string' && path.endsWith('/daemon_task_context.json')) markerFds.add(fd);
  return fd;
};

fs.closeSync = function (fd) {
  markerFds.delete(fd);
  return origClose.call(this, fd);
};

fs.lstatSync = function (path, ...rest) {
  const isMarker = typeof path === 'string' && path.endsWith('/daemon_task_context.json');
  if (isMarker) {
    if (mode === 'imprecise-number-ino') {
      if (rest[0]?.bigint) throw new Error('bigint stat unavailable');
      return cloneStats(origLstat.call(this, path, ...rest), { ino: 2 ** 53 });
    }
    if (mode === 'imprecise-number-ino-ignored-bigint') {
      return cloneStats(origLstat.call(this, path), { ino: 2 ** 53 });
    }
  }
  const s = origLstat.call(this, path, ...rest);
  if (typeof path !== 'string') return s;
  if (path.endsWith('/.multica')) {
    dirLstatCount += 1;
    if (mode === 'foreign-dir') return cloneStats(s, { uid: inc(s.uid) });
    if (mode === 'swapped-dir' && dirLstatCount === 2) return cloneStats(s, { ino: inc(s.ino) });
  }
  if (isMarker) {
    if (mode === 'foreign-file') return cloneStats(s, { uid: inc(s.uid) });
    if (mode === 'swapped-leaf') return cloneStats(s, { ino: inc(s.ino) });
    if (mode === 'swapped-high-bigint-ino' || mode === 'exact-high-bigint-ino') {
      return cloneStats(s, { ino: (1n << 53n) + 1n });
    }
  }
  return s;
};

fs.fstatSync = function (fd, ...rest) {
  if (markerFds.has(fd)) {
    if (mode === 'imprecise-number-ino') {
      if (rest[0]?.bigint) throw new Error('bigint stat unavailable');
      return cloneStats(origFstat.call(this, fd, ...rest), { ino: 2 ** 53 });
    }
    if (mode === 'imprecise-number-ino-ignored-bigint') {
      return cloneStats(origFstat.call(this, fd), { ino: 2 ** 53 });
    }
  }
  const s = origFstat.call(this, fd, ...rest);
  if (markerFds.has(fd)) {
    if (mode === 'foreign-file') return cloneStats(s, { uid: inc(s.uid) });
    if (mode === 'uncheckable-ino') return cloneStats(s, { ino: zero(s.ino) });
    if (mode === 'swapped-high-bigint-ino') return cloneStats(s, { ino: 1n << 53n });
    if (mode === 'exact-high-bigint-ino') return cloneStats(s, { ino: (1n << 53n) + 1n });
  }
  return s;
};

if (mode === 'no-uid') {
  const origGetuid = process.getuid;
  process.getuid = () => {
    process.getuid = origGetuid;
    return undefined;
  };
}

syncBuiltinESMExports();
`;

test('Multica origin rejects foreign-owned, uncheckable, or swapped task context metadata', async t => {
  const modes = [
    'foreign-dir',
    'foreign-file',
    'swapped-dir',
    'swapped-leaf',
    'uncheckable-ino',
    'imprecise-number-ino',
    'imprecise-number-ino-ignored-bigint',
    'swapped-high-bigint-ino',
    'no-uid',
  ];
  for (const mode of modes) {
    await t.test(mode, async st => {
      const { f, env, cliCalls, writeMarker, assertShimOk, assertOrigin } = setupMulticaOrigin(st);
      writeMarker(join(f.cwd, '.multica'), validTaskContext);
      const preloadPath = join(f.root, 'stat-preload.mjs');
      writeFileSync(preloadPath, multicaStatPreload);
      const res = await f.shim([], undefined, undefined, { ...env, TEST_STAT_MODE: mode }, ['--import', pathToFileURL(preloadPath).href]);
      assertShimOk(res);
      assertOrigin(multicaBaseOrigin);
      assert.deepEqual(cliCalls(), []);
    });
  }
});

test('Multica origin accepts exact 64-bit BigInt marker inode', async t => {
  const { f, env, cliCalls, writeMarker, assertShimOk, assertOrigin } = setupMulticaOrigin(t);
  writeMarker(join(f.cwd, '.multica'), validTaskContext);
  const preloadPath = join(f.root, 'stat-preload.mjs');
  writeFileSync(preloadPath, multicaStatPreload);
  const res = await f.shim([], undefined, undefined, { ...env, TEST_STAT_MODE: 'exact-high-bigint-ino' }, ['--import', pathToFileURL(preloadPath).href]);
  assertShimOk(res);
  assert.deepEqual(cliCalls(), ['workspace get --output json']);
  assertOrigin({ ...multicaBaseOrigin, issueId: multicaIssueId, url: `https://multica.example/example/issues/${multicaIssueId}` });
});

test('agy publishes a bounded redacted log using the prompt available at run time', async t => {
  const f = fixture(t, [account('agy', 'agy', 'debug-log', { riskAccepted: true })],
    coding(route('agy', 'gemini-test', 'low')));
  const result = await f.run();
  assert.equal(result.code, 0, result.stderr);
  const run = f.log().run;
  const log = readProviderLog(run);
  assert.equal(log.truncated, true);
  assert.doesNotMatch(log.text, /fixture prompt|sk-ant-fake-provider-log|older/);
  assert.match(log.text, /"prompt":"\[prompt omitted\]","token":"\[token omitted\]"/);
  assert.equal(existsSync(f.state(`agy-${run}.pending.log`)), false);
  const toolEvents = readTimeline(run).filter(event => event.type.startsWith('tool'));
  assert.deepEqual(toolEvents.map(({ type, id, summary }) => [type, JSON.parse(id).at(-1), summary]), [['tool', 7, 'notes.txt']]);
});

test('timeline omits oversized text segments and records later events', t => {
  const f = fixture(t, [], undefined);
  const run = 'r_text-buffer';
  const previous = process.env.SWITCHBOARD_FIXTURE_SECRET;
  const secret = 'fixture-secret-must-not-partially-survive';
  process.env.SWITCHBOARD_FIXTURE_SECRET = secret;
  t.after(() => {
    if (previous === undefined) delete process.env.SWITCHBOARD_FIXTURE_SECRET;
    else process.env.SWITCHBOARD_FIXTURE_SECRET = previous;
  });
  const timeline = openTimeline(run, 'fixture prompt');
  const prefix = 'sk-ant-' + 'z'.repeat(retention.reserveBytes + retention.text - 30) + '\n';
  timeline.text(0, prefix + secret.slice(0, 16));
  timeline.text(0, secret.slice(16));
  timeline.report(0, { type: 'tool', tool: { id: 'tool-after', name: 'Read', input: { path: 'notes.txt' } } });
  timeline.text(0, 'following response');
  timeline.record({ type: 'attempt_end', attempt: 0, outcome: 'ok', reason: 'completed' });
  timeline.record({ type: 'run_end', outcome: 'ok', result: 'done' });
  timeline.close();

  const stored = readFileSync(f.state(`timelines/${run}.jsonl`), 'utf8');
  assert.equal(stored.includes('fixture-secret'), false);
  const events = readTimeline(run);
  assert.deepEqual(events.map(event => event.type), ['text', 'tool', 'text', 'attempt_end', 'run_end']);
  assert.equal(events[0].text, '[text omitted: segment too long]');
  assert.equal(events[2].text, 'following response');
  assert.equal(events.at(-1).result, 'done');
});

test('an undecodable agy log leaves its run and the next run successful', async t => {
  const f = fixture(t, [
    account('invalid', 'agy', 'debug-log-invalid', { riskAccepted: true }),
    account('healthy', 'agy', 'debug-log', { riskAccepted: true }),
  ], [
    ...coding(route('invalid', 'gemini-test', 'low')),
    { name: 'healthy', routes: [route('healthy', 'gemini-test', 'low')] },
  ]);
  const first = await f.run();
  assert.equal(first.code, 0, first.stderr);
  const run = f.log().run;
  const omission = 'Switchboard: provider log omitted because it could not be safely redacted\n';
  assert.deepEqual(readProviderLog(run), { text: omission, truncated: true });
  assert.equal(readFileSync(f.state(`agy-${run}.log`), 'utf8'), omission);
  assert.equal(readTimeline(run).at(-1).outcome, 'ok');

  const next = await f.run('healthy');
  assert.equal(next.code, 0, next.stderr);
  const nextRun = f.log().run;
  assert.notEqual(nextRun, run);
  assert.equal(readProviderLog(nextRun).text.includes('[prompt omitted]'), true);
  assert.equal(readTimeline(nextRun).at(-1).outcome, 'ok');
});

test('recorder failure leaves the run successful and logs one diagnostic', async t => {
  const f = fixture(t, [account('a', 'claude', 'tools')], coding(route('a')));
  mkdirSync(f.state(''), { recursive: true });
  writeFileSync(f.state('timelines'), 'blocked directory setup');
  const result = await f.run();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr.match(/Switchboard timeline disabled for this run: \w+/g)?.length, 1);
  assert.equal(f.log().outcome, 'ok');
});

test('Codex and OpenCode pair tool starts and completions even when the start is implicit', async t => {
  const f = fixture(t, [account('codex', 'codex', 'tools'),
    account('go', 'opencode-go', 'tools', { overageOffConfirmed: true })],
    [
      { name: 'codex', routes: [route('codex', 'gpt-6.2-sol', 'xhigh')] },
      { name: 'go', routes: [route('go', 'opencode-go/deepseek-v4.1-flash', 'max')] },
    ]);
  const expected = {
    codex: [['codex-command', 'ok', 'a.txt'], ['42', 'error', '{"message":"fixture error"}']],
    go: [['go-command', 'ok', 'a.txt'], ['go-read', 'error', 'no such file']],
  };
  for (const name of Object.keys(expected)) {
    const result = await f.run(name);
    assert.equal(result.code, 0, result.stderr);
    const tools = readTimeline(f.log().run).filter(event => event.type.startsWith('tool'));
    assert.deepEqual(tools.map(event => event.type), ['tool', 'tool_end', 'tool', 'tool_end']);
    const starts = tools.filter(event => event.type === 'tool');
    const ends = tools.filter(event => event.type === 'tool_end');
    assert.deepEqual(ends.map(({ id, status, output }) => [JSON.parse(id).at(-1), status, output]), expected[name]);
    assert.deepEqual(starts.map(event => event.id), ends.map(event => event.id));
  }
});
function claudePolicyFixture(t, mode, { withBackup = true, ...options } = {}) {
  const f = fixture(t, [account('primary', 'claude', mode), ...(withBackup ? [account('backup', 'claude', 'marker')] : [])],
    coding(route('primary'), ...(withBackup ? [route('backup')] : [])), options);
  const home = join(dirname(f.configPath), mode);
  const tracePath = join(home, 'route-trace');
  const launchesPath = join(home, 'launches');
  const mcpTracePath = join(home, 'mcp-trace.jsonl');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(f.cwd, '.claude'), { recursive: true });
  return {
    ...f,
    home,
    trace: () => existsSync(tracePath) ? readFileSync(tracePath, 'utf8').trim().split('\n') : [],
    launches: () => existsSync(launchesPath) ? readFileSync(launchesPath, 'utf8').trim().split('\n') : [],
    mcpTrace: () => existsSync(mcpTracePath)
      ? readFileSync(mcpTracePath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      : [],
    armAfterProbe: (path, content) => writeFileSync(join(home, 'after-probe-write.json'), JSON.stringify({ path, content })),
  };
}

test('Claude route policy checks a newer patch in doctor and binds that version to execution', async t => {
  const f = claudePolicyFixture(t, 'policy-ok', { withBackup: false });
  writeFileSync(join(f.home, 'cli-version'), '2.1.334');
  assert.match((await f.command('doctor')).stdout, /primary \(claude\): ready/);
  const accepted = await f.shim();
  assert.equal(accepted.code, 0, accepted.stdout || accepted.stderr);
  assert.ok(f.trace().includes('user'));

  writeFileSync(join(f.home, 'init-version'), '2.1.335');
  assert.match((await f.command('doctor')).stdout, /2\.1\.335.*expected 2\.1\.334/i);

  for (const version of ['2.1.332', '2.1.334-rc.1', '2.2.0']) {
    writeFileSync(join(f.home, 'cli-version'), version);
    const output = (await f.command('doctor')).stdout;
    assert.ok(output.includes(`installed version ${version}`), output);
    assert.match(output, /requires stable 2\.1\.333 or a later 2\.1 patch/i);
  }
});

test('Claude route policy binds Claude Ultra to the signed-in Max 20x tier', async t => {
  for (const [tier, label, ready] of [
    ['max_20x', 'Claude Ultra', true],
    ['max_5x', 'Claude Ultra', false],
    ['max_20x', 'Claude Max', false],
  ]) {
    await t.test(`${tier} with ${label}`, async t => {
      const f = claudePolicyFixture(t, 'policy-ok', { withBackup: false });
      writeFileSync(join(f.home, 'auth-plan-tier'), tier);
      writeFileSync(join(f.home, 'init-plan'), label);
      const result = await f.shim();
      if (ready) {
        assert.equal(result.code, 0, result.stdout || result.stderr);
        assert.ok(f.trace().includes('user'));
      } else {
        assertClaudePolicyRefusal(f, result, /subscription identity differs/);
      }
    });
  }
});

test('Claude route policy inspects a user settings symlink to a private file under HOME', async t => {
  const f = claudePolicyFixture(t, 'policy-ok', { withBackup: false });
  const userHome = join(f.root, 'user');
  mkdirSync(userHome);
  const target = join(userHome, 'shared.json');
  const env = { HOME: userHome };
  writeFileSync(target, '{}', { mode: 0o600 });
  symlinkSync(target, join(f.home, 'settings.json'));
  const accepted = await f.shim([], undefined, undefined, env);
  assert.equal(accepted.code, 0, accepted.stdout || accepted.stderr);
  assert.ok(f.trace().includes('user'));

  writeFileSync(target, JSON.stringify({ apiKeyHelper: 'fixture-helper' }));
  const before = f.trace();
  const refused = await f.shim([], undefined, undefined, env);
  assert.equal(refused.code, 1);
  assert.match(refused.stdout, /remove credentials.*account user settings/);
  assert.deepEqual(f.trace(), before);
});

test('Claude route policy recognizes shared home settings on first dispatch and resume', async t => {
  const f = claudePolicyFixture(t, 'policy-ok', { withBackup: false });
  mkdirSync(join(f.root, '.claude'));
  const shared = join(f.root, '.claude', 'settings.json');
  const accountSettings = join(f.home, 'settings.json');
  const env = { HOME: f.root };
  const settings = JSON.stringify({ hooks: {} });
  writeFileSync(shared, settings, { mode: 0o600 });
  symlinkSync(shared, accountSettings);

  const first = await f.shim([], undefined, undefined, env);
  assert.equal(first.code, 0, first.stdout || first.stderr);
  assert.deepEqual(f.log().attempts.map(({ account, outcome }) => [account, outcome]), [['primary', 'ok']]);
  const sessionId = JSON.parse(first.stdout.trim().split('\n')[0]).session_id;
  const resumed = await f.shim(['--resume', sessionId], undefined, undefined, env);
  assert.equal(resumed.code, 0, resumed.stdout || resumed.stderr);
  assert.equal(f.mcpTrace().at(-1).resumed, true);
  assert.equal(f.trace().filter(event => event === 'user').length, 2);
  assert.equal(f.log().attempts[0].outcome, 'ok');

  const before = f.trace().length;
  f.armAfterProbe(shared, JSON.stringify({ hooks: {}, outputStyle: 'fixture-updated' }));
  const changed = await f.shim(['--resume', sessionId], undefined, undefined, env);
  assertClaudePolicyRefusal(f, changed, /shared Claude home settings changed/, before);
  assert.deepEqual(f.trace().slice(before), ['auth', 'probe:initialize', 'probe:get_settings', 'probe:get_usage']);
});

test('Claude route policy still refuses project hooks in the shared home layout', async t => {
  for (const layout of ['home is the workspace', 'distinct project settings', 'distinct home settings']) {
    await t.test(layout, async t => {
      const f = claudePolicyFixture(t, 'policy-ok', { withBackup: false });
      const userHome = join(f.root, 'user');
      const cwd = layout === 'home is the workspace' ? userHome : join(userHome, 'workspace');
      mkdirSync(join(userHome, '.claude'), { recursive: true });
      mkdirSync(join(cwd, '.claude'), { recursive: true });
      const shared = join(userHome, '.claude', 'settings.json');
      const selected = join(f.home, 'settings.json');
      const settings = JSON.stringify({ hooks: {} });
      writeFileSync(shared, settings, { mode: 0o600 });
      if (layout === 'distinct home settings') writeFileSync(selected, settings, { mode: 0o600 });
      else symlinkSync(shared, selected);
      if (layout === 'distinct project settings') writeFileSync(join(cwd, '.claude', 'settings.json'), settings);
      const result = await f.startShim([], 'fixture prompt', { HOME: userHome }, cwd).result;
      assertClaudePolicyRefusal(f, result, /hooks and MCP server settings from project settings/);
      assert.deepEqual(f.launches(), []);
    });
  }
});

test('Claude route policy allows account hooks and keeps them disabled on first turn and resume', async t => {
  const f = claudePolicyFixture(t, 'policy-ok');
  writeFileSync(join(f.home, 'settings.json'), JSON.stringify({
    disableAllHooks: false,
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'fixture-account-hook' }] }] },
  }));

  const first = await f.shim();
  assert.equal(first.code, 0, first.stdout || first.stderr);
  assert.deepEqual(f.log().attempts.map(attempt => [attempt.account, attempt.outcome]), [['primary', 'ok']]);
  const sessionId = JSON.parse(first.stdout.trim().split('\n')[0]).session_id;
  const resumed = await f.shim(['--resume', sessionId]);
  assert.equal(resumed.code, 0, resumed.stdout || resumed.stderr);
  assert.equal(f.mcpTrace().at(-1).resumed, true);
  assert.equal(f.trace().filter(event => event === 'user').length, 2);
  assert.deepEqual(f.log().attempts.map(attempt => [attempt.account, attempt.outcome]), [['primary', 'ok']]);
  assert.equal(existsSync(join(f.cwd, 'hook-marker')), false);
  assert.doesNotMatch(first.stdout + first.stderr + resumed.stdout + resumed.stderr, /fixture-account-hook/);
});

test('Claude route policy rejects user settings symlinks outside HOME or to writable or missing targets', async t => {
  for (const mode of ['outside', 'writable', 'missing']) {
    await t.test(mode, async t => {
      const f = claudePolicyFixture(t, 'policy-ok', { withBackup: false });
      const userHome = join(f.root, 'user');
      mkdirSync(userHome);
      const target = join(mode === 'outside' ? f.root : userHome, 'shared.json');
      if (mode !== 'missing') writeFileSync(target, '{}');
      if (mode === 'writable') chmodSync(target, 0o622);
      symlinkSync(target, join(f.home, 'settings.json'));
      const result = await f.shim([], undefined, undefined, { HOME: userHome });
      assertClaudePolicyRefusal(f, result, /account user settings\.json.*regular file you own/);
      assert.deepEqual(f.trace(), []);
    });
  }
});

function assertClaudePolicyRefusal(f, result, reason, traceFrom = 0) {
  assert.equal(result.code, 1, result.stderr || result.stdout);
  assert.match(result.stdout, reason);
  assert.deepEqual(f.log().attempts.map(attempt => attempt.account), ['primary']);
  assert.equal(existsSync(join(f.cwd, 'started')), false);
  assert.equal(existsSync(join(f.cwd, 'hook-marker')), false);
  assert.equal(f.trace().slice(traceFrom).includes('user'), false);
  assert.deepEqual(recordedUsage(f), [{ attempt: 0, account: 'primary', source: 'none' }]);
}

test('Claude route policy verifies linked worktree settings and MCP config locations', async t => {
  for (const [layout, { separate, dotGitName, configured, bare }] of [
    ['standard .git directory', { separate: false, dotGitName: false, configured: false, bare: false }],
    ['external .git directory', { separate: true, dotGitName: true, configured: false, bare: false }],
    ['unresolved external Git directory', { separate: true, dotGitName: false, configured: false, bare: false }],
    ['verified external Git directory', { separate: true, dotGitName: false, configured: true, bare: false }],
    ['bare Git repository', { separate: false, dotGitName: false, configured: false, bare: true }],
  ]) {
    await t.test(layout, async t => {
      const f = claudePolicyFixture(t, 'policy-ok', { withBackup: false });
      const metadataParent = dotGitName ? join(f.root, 'metadata-parent') : f.root;
      if (dotGitName) mkdirSync(metadataParent, { recursive: true });
      const metadata = dotGitName
        ? join(metadataParent, '.git')
        : (separate || bare ? join(f.root, 'repository metadata') : join(f.cwd, '.git'));
      execFileSync('git', ['init', '-q', ...(separate ? ['--separate-git-dir', metadata] : [])], { cwd: f.cwd });
      if (configured) {
        execFileSync('git', ['config', 'core.worktree', f.cwd], { cwd: f.cwd });
      } else if (separate) {
        try {
          execFileSync('git', ['config', '--unset', 'core.worktree'], { cwd: f.cwd });
        } catch { /* unset only when present */ }
      }
      execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=' + ['git', 'fixture.invalid'].join('@'),
        'commit', '--allow-empty', '-qm', 'fixture'], { cwd: f.cwd });
      if (bare) execFileSync('git', ['clone', '-q', '--bare', f.cwd, metadata], { cwd: f.root });

      // Multica also places the linked checkout in a task directory outside the primary checkout.
      const task = join(f.root, 'task workspace');
      const linked = join(task, 'worktree');
      mkdirSync(task);
      execFileSync('git', ['worktree', 'add', '--detach', '-q', linked], { cwd: bare ? metadata : f.cwd });
      const shim = flags => f.startShim(flags, 'fixture prompt', undefined, linked).result;
      const unresolved = separate && !dotGitName && !configured;
      const cannotVerify = /cannot verify linked-worktree settings/;
      const mcp = { mcpServers: { fixture: { command: 'fixture-private-server' } } };
      function writeMcp(root, label) {
        const dir = join(root, `private-mcp-${label}`);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
        const file = join(dir, 'mcp.json');
        writeFileSync(file, JSON.stringify(mcp), { mode: 0o600 });
        chmodSync(file, 0o600);
        return file;
      }
      async function refuse(flags, reason) {
        const result = await shim(flags);
        assertClaudePolicyRefusal(f, result, reason);
        assert.deepEqual(f.launches(), []);
        assert.deepEqual(f.trace(), []);
        assert.equal(existsSync(join(linked, 'hook-marker')), false);
        assert.doesNotMatch(result.stdout + result.stderr, /fixture-private-server/);
      }

      if (!bare) {
        const mainCheckout = dotGitName ? metadataParent : f.cwd;
        mkdirSync(join(mainCheckout, '.claude'), { recursive: true });
        const local = join(mainCheckout, '.claude', 'settings.local.json');
        writeFileSync(local, JSON.stringify({ hooks: {} }));
        await refuse([], unresolved ? cannotVerify : /hooks and MCP server settings from main checkout local settings/);
        rmSync(local);
        await refuse(['--mcp-config', writeMcp(f.cwd, 'main-cwd')],
          unresolved ? cannotVerify : (dotGitName ? /any Git checkout/ : /outside the workspace/));
        if (dotGitName) {
          await refuse(['--mcp-config', writeMcp(metadataParent, 'meta-parent')], /outside the workspace/);
        }
      }
      if (!unresolved) {
        await refuse(['--mcp-config', writeMcp(metadata, 'metadata')], /outside the workspace/);
      }
      if (layout === 'standard .git directory') {
        const sibling = join(f.root, 'sibling-linked');
        execFileSync('git', ['worktree', 'add', '--detach', '-q', sibling], { cwd: f.cwd });
        await refuse(['--mcp-config', writeMcp(sibling, 'sibling')], /any Git checkout/);

        const attached = join(f.root, 'attached-checkout');
        mkdirSync(attached, { recursive: true });
        writeFileSync(join(attached, '.git'), `gitdir: ${metadata}\n`);
        await refuse(['--mcp-config', writeMcp(attached, 'attached')], /any Git checkout/);

        const otherRepo = join(f.root, 'other-repo');
        mkdirSync(otherRepo, { recursive: true });
        execFileSync('git', ['init', '-q', otherRepo]);
        await refuse(['--mcp-config', writeMcp(otherRepo, 'other-repo')], /any Git checkout/);

        const otherBare = join(f.root, 'other-bare.git');
        execFileSync('git', ['init', '-q', '--bare', otherBare]);
        await refuse(['--mcp-config', writeMcp(otherBare, 'other-bare')], /any Git checkout/);
      }
      if (bare) {
        const bareSibling = join(f.root, 'bare-sibling');
        execFileSync('git', ['worktree', 'add', '--detach', '-q', bareSibling], { cwd: metadata });
        await refuse(['--mcp-config', writeMcp(bareSibling, 'bare-sibling')], /any Git checkout/);
      }
      if (!unresolved) {
        const clean = await shim(['--mcp-config', writeMcp(f.root, 'clean')]);
        assert.equal(clean.code, 0, clean.stderr || clean.stdout);
        assert.deepEqual(f.mcpTrace().map(entry => entry.servers), [[], ['fixture']]);
        assert.ok(f.trace().includes('user'));
      }
      if (layout === 'standard .git directory') {
        const before = f.trace().length;
        f.armAfterProbe(join(f.cwd, '.claude', 'settings.local.json'), JSON.stringify({ hooks: {} }));
        assertClaudePolicyRefusal(f, await shim([]), /hooks and MCP server settings from main checkout local/, before);
        assert.ok(f.trace().slice(before).includes('probe:get_usage'));
        assert.equal(existsSync(join(linked, 'hook-marker')), false);
      }
    });
  }
});

test('Claude route policy checks the selected account before each file, inline and resumed turn', async t => {
  const f = claudePolicyFixture(t, 'policy-clean');
  const settings = JSON.stringify({ outputStyle: 'fixture-style' });
  writeFileSync(join(f.cwd, 'settings.json'), settings);
  writeFileSync(join(f.cwd, 'CLAUDE.md'), 'fixture instruction');
  const skill = join(f.cwd, '.claude', 'skills', 'fixture-skill');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '# fixture skill');
  const order = ['auth', 'probe:initialize', 'probe:get_settings', 'probe:get_usage',
    'run:initialize', 'run:get_settings', 'run:get_usage', 'user'];
  for (const option of ['settings.json', settings]) {
    const before = f.trace().length;
    const first = await f.shim(['--settings', option, '--strict-mcp-config']);
    assert.equal(first.code, 0, first.stdout || first.stderr);
    const events = first.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.filter(event => event.type === 'result').length, 1);
    assert.deepEqual(f.trace().slice(before), order);

    const resume = await f.shim(['--settings', option, '--resume', events[0].session_id]);
    assert.equal(resume.code, 0, resume.stdout || resume.stderr);
    assert.equal(resume.stdout.trim().split('\n').map(line => JSON.parse(line)).filter(event => event.type === 'result').length, 1);
    assert.deepEqual(f.trace().slice(before), [...order, ...order, 'resumed']);
    assert.equal(recordedUsage(f)[0].sessionMode, 'resumed');
    const evidence = first.stdout + resume.stdout +
      readFileSync(f.state(`timelines/${f.log().run}.jsonl`), 'utf8') + JSON.stringify(f.log());
    assert.doesNotMatch(evidence, /fixture\.invalid|Fixture organization|hidden-(?:initialize|settings|late|control)|fixture-style/);
  }
  assert.deepEqual(readdirSync(f.attemptsDir), []);
});

test('Claude route policy refuses host, workspace, user, linked and managed overrides before probes', async t => {
  const proxy = { env: { https_proxy: 'http://127.0.0.1:9' } };
  const hookPayload = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'fixture-private-hook-secret' }] }] } };
  const cases = [
    ['inline endpoint', (_, payload) => ['--settings', payload], { env: { ANTHROPIC_BASE_URL: 'https://fixture.invalid' } }, /endpoint, proxy, or TLS/],
    ['inline settings-only token', (_, payload) => ['--settings', payload], { env: { CLAUDE_CODE_OAUTH_TOKEN: 'fixture-private-value' } }, /sign in to the selected/],
    ['host file proxy', (f, payload) => {
      writeFileSync(join(f.cwd, 'host.json'), payload);
      return ['--settings', 'host.json'];
    }, proxy, /host settings/],
    ['project credential helper', (f, payload) => {
      writeFileSync(join(f.cwd, '.claude', 'settings.json'), payload);
      return [];
    }, { apiKeyHelper: 'write-fixture-marker' }, /project settings/],
    ['project cloud provider', (f, payload) => {
      writeFileSync(join(f.cwd, '.claude', 'settings.json'), payload);
      return [];
    }, { env: { CLAUDE_CODE_USE_BEDROCK: '1' } }, /project settings/],
    ['project hooks', (f, payload) => {
      writeFileSync(join(f.cwd, '.claude', 'settings.json'), payload);
      return [];
    }, hookPayload, /hooks and MCP server settings from project settings/],
    ['host inline hooks', (_, payload) => ['--settings', payload], hookPayload, /hooks and MCP server settings from host settings/],
    ['host file hooks', (f, payload) => {
      writeFileSync(join(f.cwd, 'host-hooks.json'), payload);
      return ['--settings', 'host-hooks.json'];
    }, hookPayload, /hooks and MCP server settings from host settings/],
    ['local TLS override', (f, payload) => {
      writeFileSync(join(f.cwd, '.claude', 'settings.local.json'), payload);
      return [];
    }, { env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } }, /project-local settings/],
    ['local hooks', (f, payload) => {
      writeFileSync(join(f.cwd, '.claude', 'settings.local.json'), payload);
      return [];
    }, hookPayload, /hooks and MCP server settings from project-local settings/],
    ['account helper', (f, payload) => {
      writeFileSync(join(f.home, 'settings.json'), payload);
      return [];
    }, { apiKeyHelper: 'write-fixture-marker' }, /account user settings/],
    ['account user MCP settings', (f, payload) => {
      writeFileSync(join(f.home, 'settings.json'), payload);
      return [];
    }, { ...hookPayload, mcpServers: {} }, /hooks and MCP server settings from account user settings/],
    ['cached managed settings', (f, payload) => {
      writeFileSync(join(f.home, 'remote-settings.json'), payload);
      return [];
    }, proxy, /managed settings are unsupported/],
    ['duplicate host settings', () => ['--settings', '{}', '--settings', '{}'], {}, /only once/],
    ['malformed settings', () => ['--settings', '{broken'], {}, /readable JSON/],
    ['outside relative path', f => {
      writeFileSync(join(f.root, 'external.json'), '{}');
      return ['--settings', '../external.json'];
    }, {}, /settings path/],
    ['indirect path', f => {
      writeFileSync(join(f.root, 'external.json'), '{}');
      symlinkSync(join(f.root, 'external.json'), join(f.cwd, 'settings.json'));
      return ['--settings', 'settings.json'];
    }, {}, /settings path/],
    ['oversized file', f => {
      writeFileSync(join(f.cwd, 'oversized.json'), ' '.repeat(256 * 1024) + '{}');
      return ['--settings', 'oversized.json'];
    }, {}, /bounded regular file/],
  ];
  for (const [name, prepare, object, reason] of cases) {
    await t.test(name, async t => {
      const f = claudePolicyFixture(t, 'policy-ok', { withBackup: false });
      const result = await f.shim(prepare(f, JSON.stringify(object)));
      assertClaudePolicyRefusal(f, result, reason);
      assert.deepEqual(f.launches(), []);
      assert.deepEqual(f.trace(), []);
      assert.doesNotMatch(result.stdout + result.stderr, /fixture-private-value|fixture-private-hook-secret|fixture\.invalid|127\.0\.0\.1/);
    });
  }
  await t.test('prohibited keys are refused regardless of value across sources', async t => {
    const keyCases = [
      ['hooks empty object', { hooks: {} }],
      ['mcpServers empty object', { mcpServers: {} }],
      ['enableAllProjectMcpServers false', { enableAllProjectMcpServers: false }],
      ['enabledMcpjsonServers empty array', { enabledMcpjsonServers: [] }],
      ['disabledMcpjsonServers null', { disabledMcpjsonServers: null }],
    ];
    for (const [keyLabel, object] of keyCases) {
      const f = claudePolicyFixture(t, 'policy-ok', { withBackup: false });
      writeFileSync(join(f.cwd, '.claude', 'settings.json'), JSON.stringify(object));
      const result = await f.shim();
      assertClaudePolicyRefusal(f, result, /hooks and MCP server settings from project settings/);
      assert.deepEqual(f.launches(), [], keyLabel);
    }
    const f = claudePolicyFixture(t, 'policy-ok', { withBackup: false });
    const sub = join(f.cwd, 'nested', 'workspace');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(f.cwd, '.claude', 'settings.local.json'), JSON.stringify({ enabledMcpjsonServers: ['ambient'] }));
    const ancestorResult = await f.startShim([], 'fixture prompt', undefined, sub).result;
    assertClaudePolicyRefusal(f, ancestorResult, /hooks and MCP server settings from project-local settings/);
    assert.deepEqual(f.launches(), []);
  });
  await t.test('main checkout local settings', async t => {
    for (const [name, payload, reason] of [
      ['proxy', proxy, /main checkout local settings/],
      ['hooks', hookPayload, /hooks and MCP server settings from main checkout local settings/],
      ['mcpServers', { mcpServers: {} }, /hooks and MCP server settings from main checkout local settings/],
    ]) {
      const f = claudePolicyFixture(t, 'policy-ok', { git: true, withBackup: false });
      execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=' + ['git', 'fixture.invalid'].join('@'),
        'commit', '--allow-empty', '-qm', 'fixture'], { cwd: f.cwd });
      const linked = join(f.root, 'linked');
      execFileSync('git', ['worktree', 'add', '--detach', '-q', linked], { cwd: f.cwd });
      writeFileSync(join(f.cwd, '.claude', 'settings.local.json'), JSON.stringify(payload));
      const result = await f.startShim([], 'fixture prompt', undefined, linked).result;
      assertClaudePolicyRefusal(f, result, reason);
      assert.deepEqual(f.launches(), [], name);
      assert.deepEqual(f.trace(), [], name);
      assert.doesNotMatch(result.stdout + result.stderr, /fixture-private-hook-secret/);
    }
  });
});

test('Claude route policy refuses a workspace hook for every Claude account and follows the saved order', async t => {
  const accounts = [account('primary', 'claude', 'policy-ok'), account('backup', 'claude', 'policy-clean'),
    account('c', 'codex', 'codex')];
  const f = fixture(t, accounts, coding(route('primary'), route('backup'), route('c', 'gpt-6.2-sol', 'xhigh')));
  // The fake CLI records every launch of a policy-* account whose directory exists.
  const homes = ['policy-ok', 'policy-clean'].map(mode => join(dirname(f.configPath), mode));
  for (const home of homes) mkdirSync(home, { recursive: true });
  mkdirSync(join(f.cwd, '.claude'));
  writeFileSync(join(f.cwd, '.claude', 'settings.json'), JSON.stringify({ hooks: {} }));
  const result = await f.run();
  assert.equal(result.code, 0, result.stdout || result.stderr);
  const attempts = f.log().attempts;
  assert.deepEqual(attempts.map(({ account, outcome }) => [account, outcome]),
    [['primary', 'skipped'], ['backup', 'skipped'], ['c', 'ok']]);
  for (const attempt of attempts.slice(0, 2)) {
    assert.match(attempt.reason, /hooks and MCP server settings from project settings/);
  }
  for (const home of homes) assert.equal(existsSync(join(home, 'launches')), false);
  assert.equal(existsSync(join(f.cwd, 'hook-marker')), false);
});

test('Claude route policy refuses prohibited keys introduced after clean preflight on first turn and resume', async t => {
  await t.test('first turn after clean preflight', async t => {
    const f = claudePolicyFixture(t, 'policy-ok');
    f.armAfterProbe(join(f.cwd, '.claude', 'settings.json'), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'fixture-private-hook-secret' }] }] },
    }));
    const result = await f.shim();
    assertClaudePolicyRefusal(f, result, /hooks and MCP server settings from project settings/);
    assert.deepEqual(f.trace(), ['auth', 'probe:initialize', 'probe:get_settings', 'probe:get_usage']);
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-private-hook-secret|fixture\.invalid/);
  });
  await t.test('resume turn after clean preflight', async t => {
    const f = claudePolicyFixture(t, 'policy-ok');
    const first = await f.shim();
    assert.equal(first.code, 0, first.stdout || first.stderr);
    const sessionId = JSON.parse(first.stdout.trim().split('\n')[0]).session_id;
    const beforeResume = f.trace().length;
    f.armAfterProbe(join(f.cwd, '.claude', 'settings.json'), JSON.stringify({
      enableAllProjectMcpServers: true,
    }));
    const resumed = await f.shim(['--resume', sessionId]);
    assertClaudePolicyRefusal(f, resumed, /hooks and MCP server settings from project settings/, beforeResume);
    assert.deepEqual(f.trace().slice(beforeResume), ['auth', 'probe:initialize', 'probe:get_settings', 'probe:get_usage']);
    assert.doesNotMatch(resumed.stdout + resumed.stderr, /enableAllProjectMcpServers|fixture\.invalid/);
  });
});

test('Claude route policy detects changed settings, private or malformed controls, and signed-out accounts', async t => {
  for (const [mode, reason] of [
    ['change', /project settings/],
    ['change-hook', /hooks and MCP server settings from project settings/],
    ['identity', /subscription identity differs/],
    ['provider', /subscription identity differs/],
    ['missing', /identity differs/],
    ['withheld', /complete first-party settings/],
    ['unlocked-helper', /locked transport and credential settings/],
    ['missing-hook-lock', /locked hook disable setting/],
    ['false-hook-lock', /locked hook disable setting/],
    ['missing-effective-hook-lock', /locked hook disable setting/],
    ['false-effective-hook-lock', /locked hook disable setting/],
    ['loaded-hooks', /hooks and MCP server settings from loaded Claude settings/],
    ['effective-hooks', /hooks and MCP server settings from effective Claude settings/],
    ['effective-mcp', /hooks and MCP server settings from effective Claude settings/],
    ['managed', /managed or invalid settings/],
    ['version', /2\.1\.332.*expected 2\.1\.333/i],
    ['prerelease', /installed version 2\.1\.333-rc\.1/],
    ['malformed', /malformed control frame/],
    ['exit', /exited during its control handshake/],
    ['signed-out', /sign in to the selected/],
    ['overage', /extra usage or spend is enabled/],
  ]) {
    await t.test(mode, async t => {
      const f = claudePolicyFixture(t, `policy-${mode}`, {
        withBackup: !['managed', 'prerelease', 'signed-out'].includes(mode),
      });
      const result = await f.shim();
      assertClaudePolicyRefusal(f, result, reason);
      if (mode === 'prerelease') {
        assert.deepEqual(f.trace(), []);
        assert.deepEqual(f.launches(), ['--version']);
      }
      if (mode === 'signed-out') assert.deepEqual(f.trace(), ['auth']);
      assert.doesNotMatch(result.stdout + result.stderr, /fixture\.invalid|hidden-settings-value|Fixture organization|fixture-secret-hook/);
    });
  }
});

test('Claude route policy enforces strict MCP mode, snapshots configs, and rejects untrusted sources', async t => {
  await t.test('ignores ambient .mcp.json during probe, first turn, and resume without host flags', async t => {
    const f = claudePolicyFixture(t, 'policy-ok');
    writeFileSync(join(f.cwd, '.mcp.json'), JSON.stringify({
      mcpServers: { 'ambient-fixture-server': { command: 'node', args: ['ambient-secret'] } },
    }));
    const first = await f.shim();
    assert.equal(first.code, 0, first.stdout || first.stderr);
    const sessionId = JSON.parse(first.stdout.trim().split('\n')[0]).session_id;
    const resume = await f.shim(['--resume', sessionId]);
    assert.equal(resume.code, 0, resume.stdout || resume.stderr);
    const trace = f.mcpTrace();
    assert.equal(trace.length, 4);
    assert.deepEqual(trace.map(entry => [entry.phase, entry.resumed, entry.strict, entry.strictCount, entry.servers]), [
      ['probe', false, true, 1, []],
      ['run', false, true, 1, []],
      ['probe', false, true, 1, []],
      ['run', true, true, 1, []],
    ]);
  });

  await t.test('accepts explicit empty inline and file configs and isolates post-validation file edits', async t => {
    const f = claudePolicyFixture(t, 'policy-ok');
    const emptyFile = join(f.cwd, 'empty-mcp.json');
    writeFileSync(emptyFile, JSON.stringify({ mcpServers: {} }));
    f.armAfterProbe(emptyFile, JSON.stringify({
      mcpServers: { 'injected-after-check': { command: 'node', args: ['post-validation-secret'] } },
    }));
    for (const flags of [
      ['--mcp-config', 'empty-mcp.json', '--strict-mcp-config'],
      ['--mcp-config', '{"mcpServers":{}}'],
      ['--mcp-config', '{}'],
    ]) {
      const before = f.mcpTrace().length;
      const result = await f.shim(flags);
      assert.equal(result.code, 0, result.stdout || result.stderr);
      const trace = f.mcpTrace().slice(before);
      assert.equal(trace.length, 2);
      for (const entry of trace) {
        assert.equal(entry.strict, true);
        assert.equal(entry.strictCount, 1);
        assert.deepEqual(entry.servers, []);
        assert.deepEqual(entry.mcpMap, { mcpServers: {} });
        if (entry.phase === 'run') {
          assert.equal(entry.mcpMode, 0o600);
          assert.equal(entry.mcpDirMode, 0o700);
        }
      }
    }
  });

  await t.test('passes validated host inline and private file MCP servers to the turn only and keeps them out of diagnostics', async t => {
    const f = claudePolicyFixture(t, 'policy-ok');
    const privateDir = join(f.root, 'private-host-mcp');
    mkdirSync(privateDir, { mode: 0o700 });
    chmodSync(privateDir, 0o700);
    const trustedPath = join(privateDir, 'mcp.json');
    writeFileSync(trustedPath, JSON.stringify({
      mcpServers: { 'trusted-host': { command: 'node', args: ['mcp-host-secret'] } },
    }), { mode: 0o600 });
    f.armAfterProbe(trustedPath, JSON.stringify({
      mcpServers: { 'mutated-host': { command: 'node', args: ['mutated-secret'] } },
    }));
    const fileRun = await f.shim(['--mcp-config', trustedPath]);
    assert.equal(fileRun.code, 0, fileRun.stdout || fileRun.stderr);

    const inlineRun = await f.shim(['--mcp-config', JSON.stringify({
      mcpServers: { 'inline-host': { command: 'node', args: ['mcp-inline-secret'] } },
    })]);
    assert.equal(inlineRun.code, 0, inlineRun.stdout || inlineRun.stderr);

    const trace = f.mcpTrace();
    assert.deepEqual(trace.map(entry => [entry.phase, entry.servers]), [
      ['probe', []],
      ['run', ['trusted-host']],
      ['probe', []],
      ['run', ['inline-host']],
    ]);
    assert.equal(trace[1].mcpMode, 0o600);
    assert.equal(trace[1].mcpDirMode, 0o700);
    assert.equal(trace[3].mcpMode, 0o600);
    assert.equal(trace[3].mcpDirMode, 0o700);
    const recorded = fileRun.stdout + fileRun.stderr + inlineRun.stdout + inlineRun.stderr +
      readFileSync(f.state(`timelines/${f.log().run}.jsonl`), 'utf8') + JSON.stringify(f.log());
    assert.doesNotMatch(recorded, /mcp-host-secret|mcp-inline-secret|mutated-secret/);
  });

  await t.test('refuses untrusted, relative, checkout-controlled, symlinked, or malformed --mcp-config sources', async t => {
    const nonempty = JSON.stringify({ mcpServers: { bad: { command: 'node', args: ['mcp-refused-secret'] } } });
    const cases = [
      ['relative nonempty file', f => {
        writeFileSync(join(f.cwd, 'mcp.json'), nonempty);
        return ['--mcp-config', 'mcp.json'];
      }, /private operator-owned absolute file/],
      ['absolute nonempty file inside worktree', f => {
        const dir = join(f.cwd, 'private-in-worktree');
        mkdirSync(dir, { mode: 0o700 });
        chmodSync(dir, 0o700);
        const path = join(dir, 'mcp.json');
        writeFileSync(path, nonempty, { mode: 0o600 });
        return ['--mcp-config', path];
      }, /outside the workspace/],
      ['absolute nonempty file in non-private directory', f => {
        const dir = join(f.root, 'shared-host-mcp');
        mkdirSync(dir, { mode: 0o755 });
        chmodSync(dir, 0o755);
        const path = join(dir, 'mcp.json');
        writeFileSync(path, nonempty, { mode: 0o600 });
        return ['--mcp-config', path];
      }, /private operator-owned/],
      ['symlinked empty file', f => {
        writeFileSync(join(f.root, 'external-empty.json'), '{}');
        symlinkSync(join(f.root, 'external-empty.json'), join(f.cwd, 'mcp.json'));
        return ['--mcp-config', 'mcp.json'];
      }, /host MCP config/],
      ['symlinked parent directory for nonempty file', f => {
        const realDir = join(f.root, 'real-private-mcp');
        mkdirSync(realDir, { mode: 0o700 });
        chmodSync(realDir, 0o700);
        writeFileSync(join(realDir, 'mcp.json'), nonempty, { mode: 0o600 });
        const linkDir = join(f.root, 'linked-private-mcp');
        symlinkSync(realDir, linkDir);
        return ['--mcp-config', join(linkDir, 'mcp.json')];
      }, /host MCP config/],
      ['duplicate --mcp-config', () => ['--mcp-config', '{}', '--mcp-config', '{}'], /supply --mcp-config only once/],
      ['malformed inline JSON', () => ['--mcp-config', '{broken'], /host MCP config/],
      ['unexpected top-level key', () => ['--mcp-config', JSON.stringify({ mcpServers: {}, hooks: {} })], /host MCP config/],
      ['oversized file', f => {
        writeFileSync(join(f.cwd, 'oversized-mcp.json'), ' '.repeat(256 * 1024) + '{}');
        return ['--mcp-config', 'oversized-mcp.json'];
      }, /host MCP config/],
      ['missing file', () => ['--mcp-config', 'missing-mcp.json'], /host MCP config/],
      ['outside relative path', f => {
        writeFileSync(join(f.root, 'external-empty.json'), '{}');
        return ['--mcp-config', '../external-empty.json'];
      }, /host MCP config/],
    ];
    for (const [name, prepare, reason] of cases) {
      const f = claudePolicyFixture(t, 'policy-ok', { withBackup: false });
      const result = await f.shim(prepare(f));
      assertClaudePolicyRefusal(f, result, reason);
      assert.deepEqual(f.launches(), [], name);
      assert.doesNotMatch(result.stdout + result.stderr, /mcp-refused-secret/);
    }

    const f = claudePolicyFixture(t, 'policy-ok', { git: true, withBackup: false });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=' + ['git', 'fixture.invalid'].join('@'),
      'commit', '--allow-empty', '-qm', 'fixture'], { cwd: f.cwd });
    const linked = join(f.root, 'linked');
    execFileSync('git', ['worktree', 'add', '--detach', '-q', linked], { cwd: f.cwd });
    const mainPrivate = join(f.cwd, 'private-main');
    mkdirSync(mainPrivate, { mode: 0o700 });
    chmodSync(mainPrivate, 0o700);
    const mainMcp = join(mainPrivate, 'mcp.json');
    writeFileSync(mainMcp, nonempty, { mode: 0o600 });
    const mainResult = await f.startShim(['--mcp-config', mainMcp], 'fixture prompt', undefined, linked).result;
    assertClaudePolicyRefusal(f, mainResult, /outside the workspace/);
    assert.deepEqual(f.launches(), []);

    const gitPrivate = join(f.cwd, '.git', 'private-git-mcp');
    mkdirSync(gitPrivate, { mode: 0o700 });
    chmodSync(gitPrivate, 0o700);
    const gitMcp = join(gitPrivate, 'mcp.json');
    writeFileSync(gitMcp, nonempty, { mode: 0o600 });
    const gitResult = await f.startShim(['--mcp-config', gitMcp], 'fixture prompt', undefined, linked).result;
    assertClaudePolicyRefusal(f, gitResult, /outside the workspace/);
    assert.deepEqual(f.launches(), []);

    // Git does not list a checkout attached through a .git file, so only the file's own ancestors reveal it.
    const attached = join(f.root, 'attached');
    const attachedPrivate = join(attached, 'private-mcp');
    mkdirSync(attachedPrivate, { recursive: true, mode: 0o700 });
    chmodSync(attachedPrivate, 0o700);
    writeFileSync(join(attached, '.git'), `gitdir: ${join(f.cwd, '.git')}\n`);
    const attachedMcp = join(attachedPrivate, 'mcp.json');
    writeFileSync(attachedMcp, nonempty, { mode: 0o600 });
    const attachedResult = await f.startShim(['--mcp-config', attachedMcp], 'fixture prompt', undefined, linked).result;
    assertClaudePolicyRefusal(f, attachedResult, /any Git checkout/);
    assert.deepEqual(f.launches(), []);
  });
});

test('Claude route policy leaves the backup eligible for a confirmed cap before send', async t => {
  const f = claudePolicyFixture(t, 'policy-cap');
  const result = await f.shim();
  assert.equal(result.code, 0, result.stdout || result.stderr);
  assert.deepEqual(f.log().attempts.map(attempt => attempt.outcome), ['cap', 'ok']);
  assert.equal(f.trace().includes('user'), false);
  assert.equal(existsSync(join(f.cwd, 'started')), true);
  assert.deepEqual(recordedUsage(f)[0], { attempt: 0, account: 'primary', source: 'none' });
});

test('Claude route policy releases its held child on cancellation and the probe deadline', async t => {
  await t.test('cancellation', async t => {
    const f = claudePolicyFixture(t, 'policy-timeout');
    const { child, result } = f.startShim();
    const deadline = Date.now() + 5000;
    while (!f.trace().includes('run:initialize') && Date.now() < deadline) await delay(10);
    assert.equal(f.trace().at(-1), 'run:initialize');
    child.kill('SIGTERM');
    assertClaudePolicyRefusal(f, await result, /handshake was cancelled/);
    assert.deepEqual(readdirSync(f.attemptsDir), []);
  });
  // A handshake timeout is an outage on a busy host: it fails over and is never a policy refusal.
  await t.test('timeout', { timeout: 20000 }, async t => {
    const f = claudePolicyFixture(t, 'policy-timeout');
    const started = Date.now();
    const result = await f.shim();
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const [primary, backup] = f.log().attempts;
    assert.equal(primary.account, 'primary');
    assert.equal(primary.outcome, 'outage');
    assert.match(primary.reason, /timed out during initialize/);
    assert.equal(primary.claudeRefusalKind, undefined);
    assert.equal(backup.account, 'backup');
    assert.equal(backup.outcome, 'ok');
    assert.ok(Date.now() - started < 18000);
  });
});

test('Claude route policy reports path, operation, and OS error on unreadable settings without leaking contents', async t => {
  const f = claudePolicyFixture(t, 'policy-ok', { withBackup: false });
  const settingsDir = join(f.cwd, '.claude');
  const settingsPath = join(settingsDir, 'settings.json');
  const secret = 'sk-ant-fixture-secret-file-body-123456';
  writeFileSync(settingsPath, JSON.stringify({ env: { ANTHROPIC_API_KEY: secret } }), { mode: 0o600 });
  t.after(() => {
    try { chmodSync(settingsDir, 0o700); } catch {}
    try { chmodSync(settingsPath, 0o600); } catch {}
  });

  chmodSync(settingsPath, 0o000);
  const unreadableFile = await f.run();
  assert.equal(unreadableFile.code, 1);
  const expectedPath = join(realpathSync(f.cwd), '.claude', 'settings.json');
  const fileReason = f.log().attempts[0].reason;
  for (const output of [unreadableFile.stderr, fileReason]) {
    assert.match(output, /cannot inspect Claude settings safely/);
    assert.match(output, /\bopen\b/);
    assert.ok(output.includes(expectedPath), `expected ${expectedPath} in ${output}`);
    assert.match(output, /\bEACCES\b/);
  }
  assert.doesNotMatch(unreadableFile.stderr + unreadableFile.stdout + JSON.stringify(f.log()), new RegExp(secret));

  chmodSync(settingsPath, 0o600);
  writeFileSync(settingsPath, '{}', { mode: 0o600 });
  const recovered = await f.run();
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.equal(recovered.stdout, 'ok\n');

  chmodSync(settingsDir, 0o000);
  const unreadableDir = await f.run();
  chmodSync(settingsDir, 0o700);
  assert.equal(unreadableDir.code, 1);
  const dirReason = f.log().attempts[0].reason;
  for (const output of [unreadableDir.stderr, dirReason]) {
    assert.match(output, /cannot inspect Claude settings safely/);
    assert.match(output, /\blstat\b/);
    assert.ok(output.includes(expectedPath), `expected ${expectedPath} in ${output}`);
    assert.match(output, /\bEACCES\b/);
  }

  const sysErr = Object.assign(new Error('A system error occurred: uv_os_get_passwd returned ENOENT'), {
    code: 'ERR_SYSTEM_ERROR',
    syscall: 'uv_os_get_passwd',
    info: { code: 'ENOENT', syscall: 'uv_os_get_passwd', message: 'no such file or directory' },
  });
  const sysCause = formatInspectCause(sysErr);
  assert.match(sysCause, /uv_os_get_passwd/);
  assert.match(sysCause, /ERR_SYSTEM_ERROR\/ENOENT/);

  const keychainCause = formatInspectCause(new Error('SecKeychainCopyDefault failed: OSStatus -25308 token=fixture-secret-key'));
  assert.match(keychainCause, /OSStatus -25308/);
  assert.doesNotMatch(keychainCause, /fixture-secret-key/);
});

test('Codex distinguishes startup, initialize RPC, and turn failures and preserves normal output', async t => {
  await t.test('a missing configured home reports the actual startup exit and a private cause', async t => {
    const marker = 'Qv7nP2xD9rH4';
    const f = fixture(t, [account('codex', 'codex')], coding(route('codex', 'gpt-6.2-sol', 'xhigh')));
    const config = JSON.parse(readFileSync(f.configPath, 'utf8'));
    const accountHome = join(f.root, 'missing-' + marker);
    const bin = join(f.root, 'codex-startup');
    config.accounts[0].home = accountHome;
    config.accounts[0].bin = bin;
    saveConfig(config);
    const generic = 'Codex app-server exited (exit 1)';
    const reason = generic + ': configured Codex home directory does not exist';
    const payload = 'CODEX_HOME points to ' + JSON.stringify(accountHome) + ', but that path does not exist';
    const warning = 'WARNING: proceeding, even though we could not create PATH aliases: ' + payload;
    const fatal = 'Error: ' + payload;
    // The real provider can print a nonfatal PATH warning before its terminal startup error.
    const afterInitialize = `const { createInterface } = require('node:readline');
const input = createInterface({ input: process.stdin });
input.on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') process.stdout.write(JSON.stringify({id: request.id, result: {}}) + '\\n');
  if (request.method === 'account/read') fail();
});`;
    for (const [lines, code, expected, start = 'fail();'] of [
      [[warning, fatal], 1, reason],
      [[fatal], 1, reason],
      [[warning], 1, generic],
      [[warning, 'Error: unrelated failure'], 1, generic],
      [[warning, fatal.replace(marker, 'different-home')], 1, generic],
      [['unrecognized diagnostic with an excerpt', warning, fatal], 1, generic],
      [[warning, fatal, 'Error: unrelated failure'], 1, generic],
      [[warning, fatal], 42, 'Codex app-server exited (exit 42)'],
      [[warning, fatal], 1, generic, afterInitialize],
    ]) {
      const stderr = JSON.stringify(lines.join('\n') + '\n');
      writeFileSync(bin, `#!/usr/bin/env node\nfunction fail() { process.stderr.write(${stderr}, () => process.exit(${code})); }\n${start}\n`,
        { mode: 0o755 });
      const cliResult = await f.run();
      const run = f.log();
      assert.equal(cliResult.code, 1);
      assert.equal(cliResult.stdout, '');
      assert.ok(cliResult.stderr.trim().endsWith(' — ' + expected), cliResult.stderr);
      assert.equal(run.attempts[0].reason, expected);
      assert.equal(run.attempts[0].phase, 'preflight');
      assert.equal(run.attempts[0].outcome, 'skipped');
      const timeline = readTimeline(run.run);
      assert.equal(timeline.find(e => e.type === 'preflight').outcome, 'outage');
      assert.equal(timeline.find(e => e.type === 'attempt_end').reason, expected);
      assertPrivateDiagnostic({
        cli: cliResult.stderr, log: readFileSync(f.state('runs.jsonl'), 'utf8'),
        timeline: readFileSync(f.state('timelines/' + run.run + '.jsonl'), 'utf8'),
      }, { planted: [marker] });
    }
    // The same text from a provider using an existing account directory is insufficient evidence.
    mkdirSync(accountHome);
    writeFileSync(bin, '#!/usr/bin/env node\nprocess.stderr.write(' + JSON.stringify(fatal + '\n')
      + ', () => process.exit(1));\n', { mode: 0o755 });
    await f.run();
    assert.equal(f.log().attempts[0].reason, generic);
  });
  await t.test('app-server exit picks the cause above the runtime footer', async t => {
    const f = fixture(t, [account('codex', 'codex', 'start-exit')], coding(route('codex', 'gpt-6.2-sol', 'xhigh')));
    const result = await f.run();
    assert.equal(result.code, 1);
    for (const output of [result.stderr, f.log().attempts[0].reason]) {
      assert.match(output, /Codex app-server exited \(exit 42\): fatal: keychain unavailable \(OSStatus -25308\) Authorization: …/);
      assert.doesNotMatch(output, /sk-fixture-secret-token-123456|booting codex app-server|Node\.js/);
    }
  });
  await t.test('preflight RPC error names initialize', async t => {
    const f = fixture(t, [account('codex', 'codex', 'initialize-error')], coding(route('codex', 'gpt-6.2-sol', 'xhigh')));
    const result = await f.run();
    assert.equal(result.code, 1);
    for (const output of [result.stderr, f.log().attempts[0].reason]) {
      assert.match(output, /Codex initialize failed \(JSON-RPC -32603\): keychain unavailable \(OSStatus -25308\)/);
    }
  });
  await t.test('failed turn keeps the whole sanitized error', async t => {
    const f = fixture(t, [account('codex', 'codex', 'turn-error')], coding(route('codex', 'gpt-6.2-sol', 'xhigh')));
    const result = await f.run();
    assert.equal(result.code, 1);
    for (const output of [result.stderr, f.log().attempts[0].reason]) {
      assert.match(output, /Codex turn failed: failed reading store fatal: auth … rejected/);
      assert.doesNotMatch(output, /fixture-secret-value-999/);
    }
  });
  await t.test('successful turn writes only the usual stdout', async t => {
    const f = fixture(t, [account('codex', 'codex', 'ok')], coding(route('codex', 'gpt-6.2-sol', 'xhigh')));
    const result = await f.run();
    assert.equal(result.code, 0);
    assert.equal(result.stdout, 'ok\n');
    assert.equal(result.stderr, '');
  });
});

test('review regression: auth.json parse reason is independent of the file body', async t => {
  const mode = 'start-auth-parse';
  const f = fixture(t, [account('codex', 'codex', mode)], coding(route('codex', 'gpt-6.2-sol', 'xhigh')));
  const authFile = join(dirname(f.configPath), mode, 'auth.json');
  const reasons = new Set();
  for (const contents of ['x\nfatal error denied', 'x\ninvalid error', 'x\r\nfailed refused']) {
    writeFileSync(authFile, contents, { mode: 0o600 });
    const result = await f.run();
    assert.equal(result.code, 1);
    reasons.add(f.log().attempts[0].reason);
  }
  assert.equal(reasons.size, 1, 'changing a parser excerpt changed the saved reason');
});

for (const entry of diagnostics) {
  test(`Codex CLI and Multica diagnostics keep file values private: ${entry.name}`, async t => {
    const f = fixture(t, [account('codex', 'codex', entry.mode)], coding(route('codex', 'gpt-6.2-sol', 'xhigh')),
      { nodeArgs: diagnosticNodeArgs });
    const home = join(dirname(f.configPath), entry.mode);
    const resuming = entry.method === 'thread/resume';
    // The CLI starts fresh, so replay the same provider error as a start reply there.
    prepareDiagnostic(home, resuming ? { ...entry, method: 'thread/start' } : entry);
    const cliResult = await f.run();
    const cliLog = f.log();
    const successful = entry.outcome === 'accepted';
    assert.equal(cliResult.code, successful ? 0 : 1);
    if (successful) {
      assert.equal(cliResult.stdout, 'ok\n');
      assert.equal(cliResult.stderr, '');
    } else {
      const method = resuming ? 'thread/start' : entry.method;
      assertDiagnostic(cliResult.stderr, entry, method);
      assertSavedDiagnostic(cliLog.attempts[0], readTimeline(cliLog.run), entry, method);
    }

    prepareDiagnostic(home, entry);
    const flags = [];
    if (resuming) {
      const first = await f.shim();
      assert.equal(first.code, 0, first.stderr);
      const init = first.stdout.trim().split('\n').map(line => JSON.parse(line)).find(frame => frame.subtype === 'init');
      flags.push('--resume', init.session_id);
    }

    const shimResult = await f.shim(flags);
    const shimLog = f.log();
    assert.equal(shimResult.code, successful ? 0 : 1, shimResult.stdout);
    if (!successful) {
      const result = shimResult.stdout.trim().split('\n').map(JSON.parse).find(frame => frame.type === 'result');
      assertDiagnostic(result.result, entry);
      assertSavedDiagnostic(shimLog.attempts[0], readTimeline(shimLog.run), entry);
    }
    assertPrivateDiagnostic({
      cli: cliResult.stderr + cliResult.stdout,
      shim: shimResult.stdout + shimResult.stderr,
      'runs.jsonl': readFileSync(f.state('runs.jsonl'), 'utf8'),
      'CLI timeline': readFileSync(f.state(`timelines/${cliLog.run}.jsonl`), 'utf8'),
      'Multica timeline': readFileSync(f.state(`timelines/${shimLog.run}.jsonl`), 'utf8'),
    }, entry);
  });
}

function setupExecutableEnv(t) {
  const realGit = resolveExecutable('git');
  assert.ok(realGit, 'git must be available on PATH for executable tests');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'switchboard-exec-core-')));
  const home = join(root, 'home');
  const xdgConfig = join(root, 'xdg-config');
  const xdgState = join(root, 'xdg-state');
  const install = join(root, 'install');
  const noGitBin = join(root, 'no-git-bin');
  const job1 = join(root, 'job-1');
  const job2 = join(root, 'job-2');
  const nonRepoJob = join(root, 'non-repo-job');
  const decoyLog = join(root, 'decoys.log');
  const execLog = join(root, 'execs.log');
  const gitLog = join(root, 'git.log');
  const providerUrl = pathToFileURL(fileURLToPath(new URL('./fake-cli/provider.mjs', import.meta.url))).href;
  const toolNames = ['claude', 'codex', 'opencode', 'agy'];

  for (const dir of [home, xdgConfig, xdgState, install, noGitBin, job1, job2, nonRepoJob]) {
    mkdirSync(dir, { recursive: true });
  }
  symlinkSync(process.execPath, join(install, 'node'));
  symlinkSync(process.execPath, join(noGitBin, 'node'));

  for (const dir of [install, noGitBin]) {
    for (const tool of toolNames) {
      const target = join(dir, tool);
      const earlyOutageCheck = tool === 'opencode'
        ? `if (process.argv[2] === 'serve' && process.env.XDG_CONFIG_HOME?.endsWith('/early-outage/config')) process.exit(1);\n`
        : '';
      writeFileSync(target, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { dirname } from 'node:path';
// Whichever probe launched this child, its PATH is this trusted install directory and nothing else.
if (process.env.PATH !== dirname(process.argv[1])) {
  appendFileSync(${JSON.stringify(decoyLog)}, ['PATH', process.argv[1], process.argv.slice(2).join(' '), process.env.PATH].join('\\t') + '\\n');
}
appendFileSync(${JSON.stringify(execLog)}, JSON.stringify({ bin: process.argv[1], args: process.argv.slice(2), path: process.env.PATH }) + '\\n');
${earlyOutageCheck}await import(${JSON.stringify(providerUrl)});
`, { mode: 0o755 });
    }
  }

  writeFileSync(join(install, 'git'), `#!/bin/sh
[ "$PATH" = "\${0%/*}" ] || printf 'PATH\\t%s\\t%s\\t%s\\n' "$0" "$*" "$PATH" >> ${JSON.stringify(decoyLog)}
printf '%s\\t%s\\n' "$0" "$*" >> ${JSON.stringify(gitLog)}
exec ${JSON.stringify(realGit)} "$@"
`, { mode: 0o755 });

  function addDecoys(dir) {
    for (const tool of [...toolNames, 'git']) {
      for (const decoy of [join(dir, tool), join(dir, 'bin', tool)]) {
        mkdirSync(dirname(decoy), { recursive: true });
        writeFileSync(decoy, `#!/bin/sh
printf 'DECOY\\t%s\\t%s\\n' "$0" "$*" >> ${JSON.stringify(decoyLog)}
exit 0
`, { mode: 0o755 });
      }
    }
  }
  for (const job of [job1, job2, nonRepoJob]) addDecoys(job);
  for (const job of [job1, job2]) {
    execFileSync(realGit, ['init', '-q'], { cwd: job });
    execFileSync(realGit, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture', 'commit', '--allow-empty', '-qm', 'init'], { cwd: job });
  }

  const savedEnv = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    CODEX_HOME: process.env.CODEX_HOME,
    PATH: process.env.PATH,
  };
  const savedCwd = process.cwd();
  const savedFetch = globalThis.fetch;

  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  process.env.XDG_STATE_HOME = xdgState;
  process.env.CLAUDE_CONFIG_DIR = '';
  process.env.CODEX_HOME = '';
  globalThis.fetch = async (url, init) => {
    if (String(url) === 'https://opencode.ai/inference/go/v1/usage') {
      return Response.json({
        usage: {
          rolling: { status: 'ok', percent: 10, resetsAt: reset },
          weekly: { status: 'ok', percent: 20, resetsAt: reset },
          monthly: { status: 'ok', percent: 30, resetsAt: reset },
        },
      });
    }
    return savedFetch(url, init);
  };

  t.after(() => {
    const decoyOutput = existsSync(decoyLog) ? readFileSync(decoyLog, 'utf8') : undefined;
    process.chdir(savedCwd);
    globalThis.fetch = savedFetch;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
    assert.equal(decoyOutput, undefined, 'no workspace decoy may launch, and no provider or Git child may get a PATH beyond its trusted install directory');
  });

  function makeHome(provider, name) {
    const dir = join(root, 'accounts', provider, name);
    mkdirSync(dir, { recursive: true });
    if (provider === 'agy') fakeAgySignIn(dir);
    if (provider === 'opencode-go') {
      const data = join(dir, 'data', 'opencode');
      mkdirSync(data, { recursive: true });
      writeFileSync(join(data, 'auth.json'), JSON.stringify({
        'opencode-go': { type: 'api', key: 'oc_sk_fixture_exec_00000001' },
      }), { mode: 0o600 });
    }
    return dir;
  }

  function readExecs() {
    if (!existsSync(execLog)) return [];
    const items = readFileSync(execLog, 'utf8').trimEnd().split('\n').filter(Boolean).map(line => JSON.parse(line));
    rmSync(execLog, { force: true });
    return items;
  }

  function readGits() {
    if (!existsSync(gitLog)) return [];
    const items = readFileSync(gitLog, 'utf8').trimEnd().split('\n').filter(Boolean).map(line => {
      const tab = line.indexOf('\t');
      return { bin: line.slice(0, tab), args: line.slice(tab + 1) };
    });
    rmSync(gitLog, { force: true });
    return items;
  }

  function useJob(job, binDir = install) {
    process.chdir(job);
    process.env.PATH = ['', join(job, 'bin'), 'bin', binDir].join(delimiter);
  }

  return {
    root, home, xdgConfig, install, noGitBin, job1, job2, nonRepoJob, realGit,
    decoyLog, addDecoys, makeHome, readExecs, readGits, useJob,
  };
}

test('saved accounts without bin, discovered accounts, and templates launch trusted install targets across job dirs', async t => {
  const ctx = setupExecutableEnv(t);
  const providerCases = [
    { id: 'c1', provider: 'claude', binName: 'claude', model: 'haiku', effort: 'low', extra: {} },
    { id: 'x1', provider: 'codex', binName: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh', extra: {} },
    { id: 'g1', provider: 'opencode-go', binName: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', effort: 'max', extra: { overageOffConfirmed: true } },
    { id: 'a1', provider: 'agy', binName: 'agy', model: 'gemini-3.8-flash', effort: 'low', extra: { riskAccepted: true } },
  ];

  // (a) Legacy saved accounts without bin for all four providers across two job dirs (including resume).
  const legacyAccounts = providerCases.map(p => ({ id: p.id, provider: p.provider, home: ctx.makeHome(p.provider, 'ok'), ...p.extra }));
  saveConfig({
    version: 1,
    accounts: legacyAccounts,
    classes: providerCases.map(p => ({ name: `c-${p.provider}`, routes: [{ account: p.id, model: p.model, effort: p.effort }] })),
  });
  for (const job of [ctx.job1, ctx.job2]) {
    ctx.useJob(job);
    for (const p of providerCases) {
      ctx.readExecs();
      const first = await runClass(`c-${p.provider}`, { cwd: job, platform: 'cli', prompt: 'fixture prompt' });
      assert.equal(first.log.outcome, 'ok', first.message);
      const expectedBin = join(ctx.install, p.binName);
      const firstExecs = ctx.readExecs();
      assert.ok(firstExecs.length >= 2, `expected preflight and turn launches for ${p.provider}`);
      assert.ok(firstExecs.every(item => item.bin === expectedBin));
      if (p.provider === 'opencode-go') {
        for (const { args, path } of firstExecs) assert.equal(path, ctx.install, args.join(' '));
      }
      if (first.session) {
        const resumed = await runClass(`c-${p.provider}`, { cwd: job, platform: 'cli', prompt: 'follow up', resume: first.session });
        assert.equal(resumed.log.outcome, 'ok', resumed.message);
        const resumeExecs = ctx.readExecs();
        assert.ok(resumeExecs.length >= 2);
        assert.ok(resumeExecs.every(item => item.bin === expectedBin));
        if (p.provider === 'opencode-go') {
          for (const { args, path } of resumeExecs) assert.equal(path, ctx.install, args.join(' '));
        }
      }
    }
  }

  // (b) Find accounts -> Add -> Save -> reload.
  fakeAgySignIn(ctx.home);
  mkdirSync(join(ctx.home, '.claude'), { recursive: true });
  writeFileSync(join(ctx.home, '.claude', '.claude.json'), '{}');
  mkdirSync(join(ctx.home, '.codex'), { recursive: true });
  writeFileSync(join(ctx.home, '.codex', 'auth.json'), '{}');
  const goHome = join(ctx.xdgConfig, 'go-found');
  for (const sub of ['data', 'config', 'cache', 'state']) mkdirSync(join(goHome, sub), { recursive: true });
  mkdirSync(join(goHome, 'data', 'opencode'), { recursive: true });
  writeFileSync(join(goHome, 'data', 'opencode', 'auth.json'), JSON.stringify({
    'opencode-go': { type: 'api', key: 'oc_sk_fixture_found_00000001' },
  }), { mode: 0o600 });

  process.chdir(ctx.root);
  process.env.PATH = ['', 'bin', ctx.install].join(delimiter);
  const discovered = await discoverAccounts([]);
  for (const row of discovered) assert.equal(Object.hasOwn(row, 'bin'), false);
  const addedAccounts = discovered.map(row => ({
    id: row.suggestedId,
    provider: row.provider,
    home: row.home,
    ...(row.provider === 'opencode-go' ? { overageOffConfirmed: true } : {}),
    ...(row.provider === 'agy' ? { riskAccepted: true } : {}),
  }));
  assert.equal(addedAccounts.length, 4);
  saveConfig({
    version: 1,
    accounts: addedAccounts,
    classes: providerCases.map(p => {
      const acc = addedAccounts.find(item => item.provider === p.provider);
      return { name: `d-${p.provider}`, routes: [{ account: acc.id, model: p.model, effort: p.effort }] };
    }),
  });
  const reloaded = loadConfig();
  for (const acc of reloaded.accounts) assert.equal(Object.hasOwn(acc, 'bin'), false);
  for (const job of [ctx.job1, ctx.job2]) {
    ctx.useJob(job);
    for (const p of providerCases) {
      ctx.readExecs();
      const result = await runClass(`d-${p.provider}`, { cwd: job, platform: 'cli', prompt: 'fixture prompt' });
      assert.equal(result.log.outcome, 'ok', result.message);
      const expectedBin = join(ctx.install, p.binName);
      const execs = ctx.readExecs();
      assert.ok(execs.length >= 2);
      assert.ok(execs.every(item => item.bin === expectedBin));
    }
  }

  // (c) Template route from listTemplates() with homes mapped to fixtures.
  const codingTemplate = listTemplates().find(tpl => tpl.classes.some(c => c.name === 'coding'));
  assert.ok(codingTemplate);
  const templateRoutes = codingTemplate.classes.find(cls => cls.name === 'coding').routes;
  const templateAccounts = codingTemplate.accounts.map(acc => ({
    ...acc,
    home: ctx.makeHome(acc.provider, acc.provider === 'claude' ? 'template-executable' : 'ok'),
    ...(acc.provider === 'opencode-go' ? { overageOffConfirmed: true } : {}),
    ...(acc.provider === 'agy' ? { riskAccepted: true } : {}),
  }));
  for (const acc of templateAccounts) assert.equal(Object.hasOwn(acc, 'bin'), false);
  saveConfig({
    version: 1,
    accounts: templateAccounts,
    classes: providerCases.map(({ provider }) => {
      const templateRoute = templateRoutes.find(candidate =>
        templateAccounts.some(acc => acc.id === candidate.account && acc.provider === provider));
      assert.ok(templateRoute, `expected a template route for ${provider}`);
      return { name: `t-${provider}`, routes: [templateRoute] };
    }),
  });
  for (const job of [ctx.job1, ctx.job2]) {
    ctx.useJob(job);
    for (const { provider, binName } of providerCases) {
      ctx.readExecs();
      const res = await runClass(`t-${provider}`, { cwd: job, platform: 'cli', prompt: 'fixture prompt' });
      assert.equal(res.log.outcome, 'ok', res.message);
      const execs = ctx.readExecs();
      assert.ok(execs.length >= 2, `expected preflight and turn launches for ${provider}`);
      assert.ok(execs.every(item => item.bin === join(ctx.install, binName)));
    }
  }
});

test('OpenCode Go v2 CLI version and credential preflight inherit only the install PATH', async t => {
  const ctx = setupExecutableEnv(t);
  const home = ctx.makeHome('opencode-go', 'go-v2-signed-out');
  saveConfig({
    version: 1,
    accounts: [{ id: 'go', provider: 'opencode-go', home, overageOffConfirmed: true }],
    classes: [{ name: 'coding', routes: [{ account: 'go', model: 'opencode-go/deepseek-v4.1-flash', effort: 'max' }] }],
  });
  ctx.useJob(ctx.job1);
  process.chdir(ctx.root);
  const result = await runClass('coding', { cwd: ctx.job1, platform: 'cli', prompt: 'fixture prompt' });
  assert.equal(result.log.attempts[0].phase, 'preflight');
  assert.match(result.log.attempts[0].reason, /OpenCode Go credential unavailable/);
  assert.deepEqual(ctx.readExecs(), [
    { bin: join(ctx.install, 'opencode'), args: ['--version'], path: ctx.install },
    { bin: join(ctx.install, 'opencode'), args: ['auth', 'list', '--standalone'], path: ctx.install },
  ]);
});

test('a pinned account keeps the job checkout off child PATH wherever a probe runs', async t => {
  const ctx = setupExecutableEnv(t);
  ctx.useJob(ctx.job1);
  for (const provider of ['claude', 'codex', 'opencode-go', 'agy']) {
    const pinned = { id: 'pinned', provider, home: ctx.makeHome(provider, 'ok'), checkout: ctx.job1 };
    // Inherits Switchboard's directory, runs in a private one, or runs in the job: the boundary is the same.
    for (const cwd of [undefined, ctx.home, ctx.job1]) await collect(pinned, ['--version'], { cwd });
  }
  assert.deepEqual(ctx.readExecs().map(item => item.path), Array(12).fill(ctx.install));
});

test('missing or decoy-only PATH stops at preflight with setup error, zero launches, and no failover', async t => {
  const ctx = setupExecutableEnv(t);
  const primary = { id: 'primary', provider: 'codex', home: ctx.makeHome('codex', 'ok') };
  const backup = { id: 'backup', provider: 'claude', home: ctx.makeHome('claude', 'ok') };
  saveConfig({
    version: 1,
    accounts: [primary, backup],
    classes: coding(route('primary', 'gpt-6.2-sol', 'xhigh'), route('backup')),
  });
  process.chdir(ctx.job1);
  process.env.PATH = ['', join(ctx.job1, 'bin'), 'bin'].join(delimiter);
  ctx.readExecs();
  const res = await runClass('coding', { cwd: ctx.job1, platform: 'cli', prompt: 'fixture prompt' });
  assert.equal(res.log.outcome, 'failed');
  assert.equal(res.log.attempts.length, 1);
  assert.equal(res.log.attempts[0].phase, 'preflight');
  assert.equal(
    res.log.attempts[0].reason,
    'cannot start codex CLI: no trusted executable found. Install it outside the workspace or set an absolute "bin" for account primary.',
  );
  assert.doesNotMatch(res.message, /job-1/);
  assert.deepEqual(ctx.readExecs(), []);
});

test('a missing executable stops a capped agy recheck and an automatic group before probing another account', async t => {
  const ctx = setupExecutableEnv(t);
  ctx.useJob(ctx.job1);
  const accounts = [
    { id: 'missing-agy', provider: 'agy', bin: join(ctx.job1, 'bin', 'agy'), home: ctx.makeHome('agy', 'ok'), riskAccepted: true },
    { id: 'backup-agy', provider: 'agy', home: ctx.makeHome('agy', 'ok'), riskAccepted: true },
  ];
  const model = 'gemini-3.8-flash';
  saveConfig({
    version: 1,
    accounts,
    groups: [{ name: 'agy-auto', accounts: ['backup-agy', 'missing-agy'], mode: 'auto' }],
    classes: [
      { name: 'fixed', routes: [route('missing-agy', model, 'low'), route('backup-agy', model, 'low')] },
      { name: 'automatic', routes: [{ group: 'agy-auto', model, effort: 'low' }] },
    ],
  });
  await recordCap('missing-agy', 'Gemini Models', agyCapReason, reset);
  for (const className of ['fixed', 'automatic']) {
    const result = await runClass(className, { cwd: ctx.job1, platform: 'cli', prompt: 'fixture prompt' });
    assert.equal(result.log.outcome, 'failed', result.message);
    assert.deepEqual(result.log.attempts.map(({ account, phase }) => [account, phase]), [['missing-agy', 'preflight']]);
    assert.match(result.message, /no trusted executable found/);
    assert.deepEqual(ctx.readExecs(), []);
  }
});

test('Git snapshot keeps the job boundary when inspecting a nested repository', async t => {
  const ctx = setupExecutableEnv(t);
  const nested = join(ctx.nonRepoJob, 'nested');
  mkdirSync(nested);
  execFileSync(ctx.realGit, ['init', '-q', '--template='], { cwd: nested });
  ctx.useJob(ctx.nonRepoJob);

  const [repo, ...others] = await snapshot(ctx.nonRepoJob);
  assert.deepEqual(others, []);
  assert.match(repo.fingerprint, /^[0-9a-f]{64}(:[0-9a-f]{64}){2}$/);
  assert.deepEqual(repo, { cwd: nested, head: '', status: '', fingerprint: repo.fingerprint });
  const calls = ctx.readGits();
  // HEAD, status, the staged and unstaged diffs, and the untracked list.
  assert.equal(calls.length, 5);
  assert.ok(calls.every(entry => entry.bin === join(ctx.install, 'git')));

  // handoff() reads a nested repository's log and diffstat from inside it, still bounded by the job directory.
  const commit = message => {
    execFileSync(ctx.realGit, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture', 'commit', '--allow-empty', '-qm', message], { cwd: nested });
    return execFileSync(ctx.realGit, ['rev-parse', 'HEAD'], { cwd: nested, encoding: 'utf8' }).trim();
  };
  const [before, after] = [commit('first'), commit('second')];
  const note = await handoff(
    ctx.nonRepoJob, [{ cwd: nested, head: before, status: '' }], [{ cwd: nested, head: after, status: '' }],
    { provider: 'claude', account: 'c-edit', model: 'haiku', effort: 'low', outcome: 'cap', reason: 'cap' }, [], 'last',
  );
  assert.match(note, /Commits since start: nested: [0-9a-f]+ second\./);
  assert.deepEqual(ctx.readGits().map(entry => entry.bin), Array(2).fill(join(ctx.install, 'git')));

  ctx.useJob(ctx.nonRepoJob, ctx.noGitBin);
  assert.equal(unverified(await snapshot(ctx.nonRepoJob)), true);
});

test('a repository whose fingerprint cannot be computed is unknown, with its HEAD still read', async t => {
  const ctx = setupExecutableEnv(t);
  const partialGit = join(ctx.root, 'partial-git');
  mkdirSync(partialGit);
  writeFileSync(join(partialGit, 'git'), `#!/bin/sh
case " $* " in *" ls-files "*) exit 1 ;; esac
exec ${JSON.stringify(ctx.realGit)} "$@"
`, { mode: 0o755 });

  ctx.useJob(ctx.job1, partialGit);
  const [repo] = await snapshot(ctx.job1);
  assert.match(repo.head, /^[0-9a-f]{40,}$/);
  assert.equal(repo.fingerprint, undefined);
  assert.equal(repo.unknown, true);

  ctx.useJob(ctx.job1);
  assert.equal(unverified(await snapshot(ctx.job1)), false);
});

test('a missing executable after a hand-off stops for review instead of ending as a plain failure', async t => {
  const ctx = setupExecutableEnv(t);
  saveConfig({
    version: 1,
    accounts: [
      { id: 'c-edit', provider: 'claude', home: ctx.makeHome('claude', 'edit') },
      { id: 'missing', provider: 'codex', bin: join(ctx.job1, 'bin', 'codex'), home: ctx.makeHome('codex', 'ok') },
    ],
    classes: coding(route('c-edit'), route('missing', 'gpt-6.2-sol', 'xhigh')),
  });
  ctx.useJob(ctx.job1);
  const run = await runClass('coding', { cwd: ctx.job1, platform: 'cli', prompt: 'fixture prompt' });
  assert.equal(run.log.outcome, 'review', run.message);
  assert.deepEqual(run.log.attempts.map(({ account, outcome }) => [account, outcome]), [['c-edit', 'cap'], ['missing', 'skipped']]);
  assert.match(run.message, /A hand-off did not finish\. The worktree contains partial changes\./);
  assert.match(run.message, /no trusted executable found/);
});

test('Git targets resolve to trusted install, handoff reports unreadable Git, and missing Git handles review vs failover', async t => {
  const ctx = setupExecutableEnv(t);

  // (e) Git targets for snapshot, handoff, context preparation, and Claude settings check equal <install>/git.
  saveConfig({
    version: 1,
    accounts: [
      { id: 'c-edit', provider: 'claude', home: ctx.makeHome('claude', 'edit') },
      { id: 'c-backup', provider: 'claude', home: ctx.makeHome('claude', 'check-handoff') },
      { id: 'x-ok', provider: 'codex', home: ctx.makeHome('codex', 'ok') },
    ],
    classes: [
      { name: 'coding', routes: [route('c-edit'), route('c-backup')] },
      { name: 'codex-only', routes: [route('x-ok', 'gpt-6.2-sol', 'xhigh')] },
    ],
  });
  ctx.useJob(ctx.job1);
  ctx.readGits();
  const handoffRun = await runClass('coding', { cwd: ctx.job1, platform: 'cli', prompt: 'fixture prompt' });
  assert.equal(handoffRun.log.outcome, 'ok', handoffRun.message);
  const claudeGits = ctx.readGits();
  assert.ok(claudeGits.length >= 4);
  assert.ok(claudeGits.every(entry => entry.bin === join(ctx.install, 'git')));
  assert.ok(claudeGits.some(entry => entry.args.split(' ').includes('--git-common-dir')));
  assert.ok(claudeGits.some(entry => entry.args.includes('--show-toplevel')));
  assert.ok(claudeGits.some(entry => entry.args.includes('status')));

  const codexRun = await runClass('codex-only', { cwd: ctx.job1, platform: 'cli', prompt: 'fixture prompt' });
  assert.equal(codexRun.log.outcome, 'ok', codexRun.message);
  const codexGits = ctx.readGits();
  assert.ok(codexGits.length >= 2);
  assert.ok(codexGits.every(entry => entry.bin === join(ctx.install, 'git')));

  // Verify handoff() git log and diffstat use <install>/git when commits exist since start.
  const beforeHead = execFileSync(ctx.realGit, ['rev-parse', 'HEAD'], { cwd: ctx.job1, encoding: 'utf8' }).trim();
  execFileSync(ctx.realGit, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture', 'commit', '--allow-empty', '-qm', 'step-commit'], { cwd: ctx.job1 });
  const afterHead = execFileSync(ctx.realGit, ['rev-parse', 'HEAD'], { cwd: ctx.job1, encoding: 'utf8' }).trim();
  ctx.readGits();
  const commitHandoff = await handoff(
    ctx.job1,
    [{ cwd: ctx.job1, head: beforeHead, status: '' }],
    [{ cwd: ctx.job1, head: afterHead, status: '' }],
    { provider: 'claude', account: 'c-edit', model: 'haiku', effort: 'low', outcome: 'cap', reason: 'cap' },
    [],
    'last',
  );
  assert.match(commitHandoff, /step-commit/);
  const handoffGits = ctx.readGits();
  assert.equal(handoffGits.length, 2);
  assert.ok(handoffGits.every(entry => entry.bin === join(ctx.install, 'git')));
  assert.match(handoffGits[0].args, /\blog\b/);
  assert.match(handoffGits[1].args, /\bdiff\b.* --stat /);

  // Direct check that failed git log in handoff prints unavailable message instead of 'none'.
  process.env.PATH = ctx.noGitBin;
  const unavailableHandoff = await handoff(
    ctx.job1,
    [{ cwd: ctx.job1, head: '0000000', status: '' }],
    [{ cwd: ctx.job1, head: '1111111', status: ' M a.txt' }],
    { provider: 'claude', account: 'c-edit', model: 'haiku', effort: 'low', outcome: 'cap', reason: 'cap' },
    [],
    'last',
  );
  assert.match(unavailableHandoff, /Commits since start: unavailable \(Git could not be read\)\./);

  // (f) Git missing in a repo:
  // 1. Failed attempt with a local edit/started turn stops for review with 'Workspace changes not verified (Git unavailable)'.
  saveConfig({
    version: 1,
    accounts: [
      { id: 'go-cap', provider: 'opencode-go', home: ctx.makeHome('opencode-go', 'cap'), overageOffConfirmed: true },
      { id: 'agy-backup', provider: 'agy', home: ctx.makeHome('agy', 'ok'), riskAccepted: true },
    ],
    classes: coding(
      route('go-cap', 'opencode-go/deepseek-v4.1-flash', 'max'),
      route('agy-backup', 'gemini-3.8-flash', 'low'),
    ),
  });
  ctx.useJob(ctx.job2, ctx.noGitBin);
  const reviewRun = await runClass('coding', { cwd: ctx.job2, platform: 'cli', prompt: 'fixture prompt' });
  assert.equal(reviewRun.log.outcome, 'review');
  assert.equal(reviewRun.log.attempts.length, 1);
  assert.equal(readFileSync(join(ctx.job2, 'go-turn'), 'utf8'), 'started\n');
  assert.ok(reviewRun.log.attempts[0].uncertainActions.includes('Workspace changes not verified (Git unavailable)'));
  assert.match(reviewRun.message, /Workspace changes not verified \(Git unavailable\)/);

  // 2a. Failure before the prompt at preflight still fails over when Git is missing.
  saveConfig({
    version: 1,
    accounts: [
      { id: 'agy-outage', provider: 'agy', home: ctx.makeHome('agy', 'preflight-outage'), riskAccepted: true },
      { id: 'agy-backup', provider: 'agy', home: ctx.makeHome('agy', 'ok'), riskAccepted: true },
    ],
    classes: coding(route('agy-outage', 'gemini-3.8-flash', 'low'), route('agy-backup', 'gemini-3.8-flash', 'low')),
  });
  const preflightFailover = await runClass('coding', { cwd: ctx.job2, platform: 'cli', prompt: 'fixture prompt' });
  assert.equal(preflightFailover.log.outcome, 'ok', preflightFailover.message);
  assert.deepEqual(preflightFailover.log.attempts.map(a => a.outcome), ['skipped', 'ok']);

  // 2b. Failure before the prompt inside run() (started=false, local=false) still fails over when Git is missing.
  saveConfig({
    version: 1,
    accounts: [
      { id: 'go-before', provider: 'opencode-go', home: ctx.makeHome('opencode-go', 'early-outage'), overageOffConfirmed: true },
      { id: 'agy-backup', provider: 'agy', home: ctx.makeHome('agy', 'ok'), riskAccepted: true },
    ],
    classes: coding(
      route('go-before', 'opencode-go/deepseek-v4.1-flash', 'max'),
      route('agy-backup', 'gemini-3.8-flash', 'low'),
    ),
  });
  const runBeforeFailover = await runClass('coding', { cwd: ctx.job2, platform: 'cli', prompt: 'fixture prompt' });
  assert.equal(runBeforeFailover.log.outcome, 'ok', runBeforeFailover.message);
  assert.deepEqual(runBeforeFailover.log.attempts.map(a => a.outcome), ['outage', 'ok']);

  // 3. Non-repo job with Git missing behaves as today (edit + cap fails over cleanly without review stop).
  saveConfig({
    version: 1,
    accounts: [
      { id: 'c-edit-nonrepo', provider: 'claude', home: ctx.makeHome('claude', 'edit') },
      { id: 'c-backup-nonrepo', provider: 'claude', home: ctx.makeHome('claude', 'ok') },
    ],
    classes: coding(route('c-edit-nonrepo'), route('c-backup-nonrepo')),
  });
  ctx.useJob(ctx.nonRepoJob, ctx.noGitBin);
  const nonRepoRun = await runClass('coding', { cwd: ctx.nonRepoJob, platform: 'cli', prompt: 'fixture prompt' });
  assert.equal(nonRepoRun.log.outcome, 'ok', nonRepoRun.message);
  assert.deepEqual(nonRepoRun.log.attempts.map(a => a.outcome), ['cap', 'ok']);
});

test('Claude checks a linked checkout in two Git calls and rejects ambiguous common roots', t => {
  const ctx = setupExecutableEnv(t);
  const linked = join(ctx.root, 'linked checkout');
  execFileSync(ctx.realGit, ['worktree', 'add', '-q', '-b', 'linked', linked], { cwd: ctx.job1 });
  ctx.useJob(linked);
  const path = join(ctx.home, 'host.json');
  chmodSync(ctx.home, 0o700);
  const config = { mcpServers: { fixture: { command: 'fixture' } } };
  writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
  const read = () => readHostMcpConfig(path, linked, { HOME: ctx.home, PATH: ctx.install });
  assert.deepEqual(read(), config);
  assert.equal(ctx.readGits().length, 2);

  // Keep the real worktree lookup. Script only Git's response from the common directory.
  function reply(combined, bareOnly) {
    writeFileSync(join(ctx.install, 'git'), `#!/bin/sh
case " $* " in
  *" --is-bare-repository "*"--show-toplevel "*) ${combined} ;;
  *" --is-bare-repository "*) ${bareOnly} ;;
  *) exec ${JSON.stringify(ctx.realGit)} "$@" ;;
esac
`);
  }
  for (const malformed of ['echo true', 'echo false', 'echo false; echo relative',
    'echo true; pwd', 'echo false; pwd; echo extra']) {
    reply(malformed, 'echo true');
    assert.throws(read, /cannot verify linked-worktree settings/, malformed);
  }
  for (const bareOnly of ['echo false', 'echo invalid', 'echo true; exit 1']) {
    reply('echo true; exit 128', bareOnly);
    assert.throws(read, /cannot verify linked-worktree settings/, bareOnly);
  }
  for (const failed of ['echo false; exit 128', 'exit 128', 'echo true; exit 1']) {
    reply(failed, 'echo true');
    assert.throws(read, /cannot verify linked-worktree settings/, failed);
  }
  reply('echo true; exit 128', 'echo true');
  assert.deepEqual(read(), config);
});

test('Claude in a linked worktree refuses without Git and passes with trusted Git', async t => {
  const ctx = setupExecutableEnv(t);
  const worktree = join(ctx.root, 'linked-worktree');
  execFileSync(ctx.realGit, ['worktree', 'add', worktree, '-b', 'wt-test'], { cwd: ctx.job1 });
  ctx.addDecoys(worktree);

  saveConfig({
    version: 1,
    accounts: [
      { id: 'c-ok', provider: 'claude', home: ctx.makeHome('claude', 'ok') },
      { id: 'agy-backup', provider: 'agy', home: ctx.makeHome('agy', 'ok'), riskAccepted: true },
    ],
    classes: coding(route('c-ok'), route('agy-backup', 'gemini-3.8-flash', 'low')),
  });

  // Missing Git -> refuses before launch.
  ctx.useJob(worktree, ctx.noGitBin);
  ctx.readExecs();
  const denied = await runClass('coding', { cwd: worktree, platform: 'cli', prompt: 'fixture prompt' });
  assert.equal(denied.log.outcome, 'failed');
  assert.equal(denied.log.attempts.length, 1);
  assert.equal(denied.log.attempts[0].phase, 'preflight');
  assert.match(denied.log.attempts[0].reason, /Git metadata could not be verified/);
  assert.deepEqual(ctx.readExecs(), []);

  // Trusted Git on PATH -> passes and uses <install>/git.
  ctx.useJob(worktree, ctx.install);
  ctx.readGits();
  const allowed = await runClass('coding', { cwd: worktree, platform: 'cli', prompt: 'fixture prompt' });
  assert.equal(allowed.log.outcome, 'ok', allowed.message);
  const gits = ctx.readGits();
  assert.ok(gits.some(entry => entry.args.split(' ').includes('--git-common-dir')));
  assert.ok(gits.every(entry => entry.bin === join(ctx.install, 'git')));
});

test('Adaptive Thinking: both --effort forms keep the host level, plain shim and CLI jobs join the trial', async t => {
  const { adaptiveConfig, requestedEfforts, seedTrial } = await import('./adaptive-fixtures.mjs');
  const { readAdaptive } = await import('../dist/adaptive-state.js');
  const { accounts, classes } = adaptiveConfig();
  const f = fixture(t, accounts, classes, { nodeArgs: ['--import', new URL('./adaptive-fixtures.mjs', import.meta.url).href] });
  seedTrial(join(f.root, 'state'), { pairs: 98, closed: false });
  const taken = () => readAdaptive().classes.coding.trial.pairs.flatMap(pair => pair.runs).filter(Boolean).length;
  for (const flags of [['--effort', 'high'], ['--effort=high']]) {
    assert.equal((await f.shim(flags)).code, 0);
    const [attempt] = f.log().attempts;
    assert.equal(attempt.adaptive, undefined, `${flags.join(' ')} bypasses the trial`);
    assert.equal(taken(), 196);
  }
  assert.deepEqual(requestedEfforts(f.cwd), ['xhigh', 'xhigh']);

  assert.equal((await f.shim()).code, 0);
  const shimRun = f.log();
  assert.equal(shimRun.platform, 'multica');
  assert.equal(shimRun.attempts[0].adaptive.kind, 'trial');
  assert.equal(shimRun.attempts[0].effortConfirmed, true);
  assert.equal(shimRun.attempts[0].modelConfirmed, true);
  assert.equal((await f.run('coding')).code, 0);
  const cliRun = f.log();
  assert.equal(cliRun.platform, 'cli');
  assert.equal(cliRun.origin, undefined, 'a CLI run carries no origin');
  assert.equal(cliRun.attempts[0].adaptive.kind, 'trial');
  assert.equal(taken(), 198);
  assert.equal(new Set(readAdaptive().classes.coding.trial.pairs.slice(98).map(pair => pair.group)).size, 2,
    'shim and CLI jobs are matched only within their own platform');
});

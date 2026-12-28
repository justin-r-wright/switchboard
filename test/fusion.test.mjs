import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describePanel, loadConfig, orderedRoutes, saveConfig, validateClassToolsDraft, validateConfig } from '../dist/config.js';
import { runClass } from '../dist/router.js';

const bin = provider => fileURLToPath(new URL(`./fake-cli/${provider === 'opencode-go' ? 'opencode' : provider}`, import.meta.url));
const account = (id, provider = 'claude', home = id) => ({ id, provider, home, bin: bin(provider) });
const claude = (id, effort = 'low') => ({ account: id, model: 'haiku', effort });
const codex = id => ({ account: id, model: 'gpt-6.2-sol', effort: 'xhigh' });
const panel = (lead, ...members) => ({ mode: 'panel', lead, members });

function fixture(t, accounts, { routes, fusion, ...rest } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-fusion-test-'));
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = join(root, 'state');
  for (const { home } of accounts) mkdirSync(join(root, 'config', 'switchboard', home), { recursive: true });
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const config = { version: 1, accounts, classes: [{ name: 'coding', routes, ...(fusion && { fusion }) }], ...rest };
  if (routes) saveConfig(config);
  return { root, cwd, config, configPath: join(root, 'config', 'switchboard', 'config.json'), home: id => join(root, 'config', 'switchboard', id) };
}

const jsonl = path => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
const turns = f => jsonl(join(f.cwd, 'fusion.jsonl'));

const allProviders = [account('claude'), account('codex', 'codex'), account('go', 'opencode-go'), account('agy', 'agy')];

test('Panel saves, reloads and turns off, and an old config keeps its bytes', t => {
  const f = fixture(t, allProviders, { routes: [claude('claude'), codex('codex')] });
  const old = readFileSync(f.configPath, 'utf8');
  saveConfig(loadConfig());
  assert.equal(readFileSync(f.configPath, 'utf8'), old);

  const [cls] = f.config.classes;
  const fusion = panel(claude('claude'), claude('claude'), codex('codex'));
  saveConfig({ ...f.config, classes: [{ ...cls, fusion }] });
  assert.deepEqual(loadConfig().classes[0].fusion, fusion);
  saveConfig({ ...loadConfig(), classes: [cls] });
  assert.equal(readFileSync(f.configPath, 'utf8'), old);
});

test('Fusion seats are validated like routes, and only Claude and Codex can be held to read-only', () => {
  const groups = [{ name: 'pair', accounts: ['agy'] }];
  const check = fusion => validateConfig({ version: 1, accounts: allProviders, groups,
    classes: [{ name: 'coding', routes: [claude('claude')], fusion }] });
  const rejects = (fusion, path) => assert.throws(() => check(fusion), error => {
    assert.equal(error.path, `classes[0].fusion${path}`, error.message);
    return true;
  });
  const go = { account: 'go', model: 'opencode-go/example', effort: null };
  const agy = { account: 'agy', model: 'gemini', effort: null };
  const [a, b] = [claude('claude'), codex('codex')];

  for (const lead of [a, b, go, agy, { group: 'pair', model: 'gemini', effort: null }]) {
    check(panel(lead, a, b));
    check(panel(lead, a, a));
    check({ mode: 'review', lead, reviewer: b });
  }
  for (const seat of [go, agy, { group: 'pair', model: 'gemini', effort: null }]) {
    rejects(panel(a, a, seat), '.members[1]');
    rejects({ mode: 'review', lead: a, reviewer: seat }, '.reviewer');
  }
  rejects(null, '');
  rejects({ mode: 'debate', lead: a }, '.mode');
  rejects({ mode: 'panel', lead: a }, '.members');
  rejects(panel(a, a), '.members');
  rejects(panel(a, a, b, b), '.members');
  rejects({ ...panel(a, a, b), judge: a }, '.judge');
  rejects({ ...panel(a, a, b), reviewer: a }, '.reviewer');
  rejects({ mode: 'review', lead: a, reviewer: b, members: [a, b] }, '.members');
  rejects(panel(claude('missing'), a, b), '.lead.account');
  rejects(panel({ ...go, model: 'opencode/pay-as-you-go' }, a, b), '.lead.model');
  rejects(panel(a, { ...a, effort: 3 }, b), '.members[0].effort');
  // The tools preview runs on an unfinished draft, so it ignores Fusion as it ignores routes.
  validateClassToolsDraft({ version: 1, accounts: allProviders, classes: [{ name: 'coding', routes: [], fusion: { mode: 'panel' } }] });
});

test('the lead goes first and an identical saved route is not tried twice', () => {
  const [first, second, third] = [claude('claude'), codex('codex'), claude('claude', 'high')];
  const cls = { name: 'coding', routes: [first, second, third] };
  assert.equal(orderedRoutes(cls), cls.routes);
  assert.deepEqual(orderedRoutes({ ...cls, fusion: panel(second, first, first) }), [second, first, third]);
  assert.deepEqual(orderedRoutes({ ...cls, fusion: panel(claude('claude', 'max'), first, first) }),
    [claude('claude', 'max'), first, second, third]);
  assert.equal(describePanel(cls), undefined);
  assert.equal(describePanel({ ...cls, fusion: panel(first, first, second) }), 'Panel: haiku + gpt-6.2-sol, led by haiku');
});

const readTools = 'Read,Grep,Glob,WebSearch,WebFetch';
const readOnlyRun = (f, extra) => runClass('coding', { prompt: 'fixture prompt', cwd: f.cwd, platform: 'multica', readOnly: true, ...extra });
const withMultica = t => {
  process.env.MULTICA_TOKEN = 'fixture-multica-token';
  t.after(() => { delete process.env.MULTICA_TOKEN; });
};

test('a read-only Claude run gets only the read tools and stops if Claude reports anything more', async t => {
  withMultica(t);
  const f = fixture(t, [account('fusion')], { routes: [claude('fusion')] });
  const resume = { account: 'fusion', provider: 'claude', id: 'earlier', class: 'coding' };
  const { log } = await readOnlyRun(f, { resume });
  assert.equal(log.outcome, 'ok', log.attempts[0].reason);
  const [turn] = turns(f);
  const flag = name => turn.args[turn.args.indexOf(name) + 1];
  assert.equal(flag('--tools'), readTools);
  assert.equal(flag('--allowedTools'), readTools);
  assert.equal(flag('--permission-mode'), 'dontAsk');
  assert.equal(turn.args.includes('--resume'), false);
  assert.equal(turn.args.includes('bypassPermissions'), false);
  assert.deepEqual([turn.multica, turn.servers], [[], []]);

  for (const mode of ['fusion-bash', 'fusion-servers', 'fusion-policy', 'fusion-no-tools']) {
    saveConfig({ ...f.config, accounts: [account('fusion', 'claude', mode)] });
    const { log } = await readOnlyRun(f);
    assert.equal(log.outcome, 'failed', mode);
    assert.deepEqual([log.attempts[0].alarm, log.attempts[0].reason], [true, 'Claude did not confirm read-only limits'], mode);
  }
  assert.equal(turns(f).length, 1);
});

test('a read-only Codex run is sandboxed with a bare home and stops before the turn if Codex reports anything more', async t => {
  withMultica(t);
  const f = fixture(t, [account('fusion', 'codex')], { routes: [codex('fusion')] });
  for (const [name, value] of Object.entries({ 'auth.json': '{}', 'config.toml': 'x = 1', 'AGENTS.md': 'personal' })) {
    writeFileSync(join(f.home('fusion'), name), value);
  }
  mkdirSync(join(f.home('fusion'), 'skills', 'personal'), { recursive: true });
  const resume = { account: 'fusion', provider: 'codex', id: 'earlier', class: 'coding' };
  const { log } = await readOnlyRun(f, { resume });
  assert.equal(log.outcome, 'ok', log.attempts[0].reason);
  const [{ method, params, args, home }] = jsonl(join(f.cwd, 'fusion-threads.jsonl'));
  assert.equal(method, 'thread/start');
  assert.deepEqual([params.sandbox, params.approvalPolicy, params.ephemeral], ['read-only', 'never', true]);
  assert.deepEqual(home, ['auth.json']);
  const disabled = args.filter((_, index) => args[index - 1] === '--disable');
  for (const feature of ['apps', 'plugins', 'remote_plugin', 'hooks', 'memories', 'goals', 'browser_use',
    'browser_use_external', 'computer_use', 'image_generation']) assert.ok(disabled.includes(feature), feature);
  assert.doesNotMatch(args.find(arg => arg.startsWith('shell_environment_policy=')), /MULTICA_/);
  assert.deepEqual(turns(f)[0].multica, []);

  for (const [mode, reason] of [
    ['fusion-servers', 'Codex started a tool server in a read-only turn'],
    ...['fusion-sandbox', 'fusion-network', 'fusion-policy'].map(mode => [mode, 'Codex did not confirm its read-only sandbox']),
  ]) {
    mkdirSync(f.home(mode), { recursive: true });
    saveConfig({ ...f.config, accounts: [account('fusion', 'codex', mode)] });
    const { log } = await readOnlyRun(f);
    assert.deepEqual([log.outcome, log.attempts[0].alarm, log.attempts[0].reason], ['failed', true, reason], mode);
  }
  assert.equal(turns(f).length, 1);

  mkdirSync(f.home('fusion-approvals'), { recursive: true });
  saveConfig({ ...f.config, accounts: [account('fusion', 'codex', 'fusion-approvals')] });
  assert.equal((await readOnlyRun(f)).log.outcome, 'ok');
  const replies = jsonl(join(f.cwd, 'fusion-replies.jsonl')).map(({ result }) => result);
  assert.deepEqual(replies, [{ decision: 'decline' }, { decision: 'decline' }, { decision: 'denied' }, { decision: 'denied' },
    { permissions: {}, scope: 'turn' }, { action: 'decline', content: null, _meta: null }]);
});

test('OpenCode Go and Antigravity refuse a read-only run', async t => {
  const f = fixture(t, allProviders, { routes: [claude('claude')] });
  const { adapters } = await import('../dist/adapters/index.js');
  for (const { provider, ...rest } of allProviders.slice(2)) {
    const result = await adapters[provider].run({ ...rest, provider, overageOffConfirmed: true, riskAccepted: true },
      { account: rest.id, model: 'opencode-go/example', effort: null }, { prompt: 'x', cwd: f.cwd, platform: 'cli', readOnly: true }, () => {});
    assert.equal(result.outcome, 'other');
    assert.match(result.reason, /read-only/);
  }
});

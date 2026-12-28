import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describePanel, loadConfig, orderedRoutes, saveConfig, validateClassToolsDraft, validateConfig } from '../dist/config.js';
import { limits } from '../dist/fusion.js';
import { runClass } from '../dist/router.js';
import { readRuns } from '../dist/state.js';
import { readTimeline } from '../dist/timeline.js';
import { analyticsHistory } from '../dist/ui/analytics.js';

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

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const prompt = 'fixture prompt';
const advice = turn => JSON.parse(turn.prompt.split('\n').at(-1));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (check, ms = 10_000) => {
  for (const deadline = Date.now() + ms; !check();) {
    assert.ok(Date.now() < deadline, 'timed out waiting');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};
const outcomes = log => log.fusion.members.map(member => member.outcome);

/** A Panel class. Each seat's home picks its fake CLI mode. The lead is the last account. */
function team(t, homes, { providers = [], routes, lead = 'fusion' } = {}) {
  const accounts = [...homes.map((home, index) => account(`m${index + 1}`, providers[index] ?? 'claude', home)),
    account('lead', 'claude', lead), account('spare', 'claude', 'fusion-spare')];
  const seat = id => accounts.find(entry => entry.id === id).provider === 'codex' ? codex(id) : claude(id);
  const f = fixture(t, accounts, { routes: routes ?? [claude('lead')], fusion: panel(claude('lead'), seat('m1'), seat('m2')) });
  const events = [];
  const run = extra => runClass('coding', { prompt, cwd: f.cwd, platform: 'cli', ...extra }, { fusion: event => events.push(event) });
  return { ...f, events, run, members: () => turns(f).filter(turn => turn.readOnly), leads: () => turns(f).filter(turn => !turn.readOnly) };
}

test('both members run at once without seeing each other, and the lead gets both answers', async t => {
  const f = team(t, ['fusion-a', 'fusion-b'], { providers: ['claude', 'codex'] });
  // Each member waits until both have started, so this passes only when they overlap.
  writeFileSync(join(f.cwd, 'fusion-barrier'), '2');
  const { log, message } = await f.run();
  assert.equal(log.outcome, 'ok');
  const members = f.members();
  const [lead] = f.leads();
  assert.equal(members.length, 2);
  for (const member of members) {
    assert.ok(member.prompt.startsWith(`${prompt}\n\n[Switchboard Fusion]`));
    assert.doesNotMatch(member.prompt, /answer from/);
  }
  assert.ok(lead.prompt.startsWith(`${prompt}\n\n[Switchboard Fusion]`));
  const byProvider = provider => members.find(member => member.provider === provider).answer;
  assert.deepEqual(advice(lead), [{ adviser: 1, answer: byProvider('claude') }, { adviser: 2, answer: byProvider('codex') }]);
  assert.equal(message, lead.answer);
  assert.deepEqual([log.fusion.mode, log.fusion.result, log.fusion.reason, log.attempts.length], ['panel', 'full', undefined, 1]);
  assert.deepEqual(f.events.map(event => `${event.type} ${event.member}`).sort(), ['end 1', 'end 2', 'start 1', 'start 2']);
});

test('the same account, model and level twice still gives two members', async t => {
  const f = fixture(t, [account('fusion')], { routes: [claude('fusion')], fusion: panel(claude('fusion'), claude('fusion'), claude('fusion')) });
  writeFileSync(join(f.cwd, 'fusion-barrier'), '2');
  const { log } = await runClass('coding', { prompt, cwd: f.cwd, platform: 'cli' });
  assert.deepEqual([log.outcome, log.fusion.result, outcomes(log)], ['ok', 'full', ['ok', 'ok']]);
  const answers = advice(turns(f).at(-1)).map(({ answer }) => answer);
  assert.equal(new Set(answers).size, 2);
});

test('a failed member is left out, and with none left the lead gets the original prompt', async t => {
  await t.test('one capped', async t => {
    const f = team(t, ['cap', 'fusion-b']);
    const { log } = await f.run();
    assert.deepEqual([log.outcome, log.fusion.result, log.fusion.reason, outcomes(log)], ['ok', 'partial', 'Member 1 capped', ['cap', 'ok']]);
    assert.deepEqual(advice(f.leads()[0]).map(({ adviser }) => adviser), [2]);
  });
  await t.test('both failing', async t => {
    const f = team(t, ['cap', 'fusion-empty']);
    const { log } = await f.run();
    assert.deepEqual([log.outcome, log.fusion.result, log.fusion.reason, outcomes(log)],
      ['ok', 'solo', 'Both members unavailable', ['cap', 'other']]);
    assert.equal(f.leads()[0].prompt, prompt);
  });
});

test('a long answer is shortened on a character boundary', async t => {
  const f = team(t, ['fusion-long', 'fusion-b']);
  await f.run();
  const [{ answer }] = advice(f.leads()[0]);
  assert.match(answer, /^é{12288}\n\[Switchboard shortened this answer to 24 KiB\.\]$/);
});

test('a member past its time limit is stopped and recorded', async t => {
  const saved = { ...limits };
  t.after(() => Object.assign(limits, saved));
  Object.assign(limits, { memberMs: 3000, progressMs: 500 });
  const f = team(t, ['fusion-hang', 'fusion-b']);
  const { log } = await f.run();
  assert.deepEqual([log.outcome, log.fusion.result, log.fusion.reason, outcomes(log)],
    ['ok', 'partial', 'Member 1 timed out', ['timeout', 'ok']]);
  assert.equal(log.fusion.members[0].reason, 'No answer within 3s');
  assert.equal(alive(f.members().find(turn => turn.mode === 'fusion-hang').pid), false);
  assert.ok(f.events.some(event => event.type === 'progress' && event.member === 1));
});

test('a capped lead moves to the next saved route with both answers', async t => {
  const f = team(t, ['fusion-a', 'fusion-b'], { lead: 'cap', routes: [claude('lead'), claude('spare')] });
  const { log } = await f.run();
  assert.equal(log.outcome, 'ok');
  assert.deepEqual(log.attempts.map(attempt => [attempt.account, attempt.outcome]), [['lead', 'cap'], ['spare', 'ok']]);
  assert.equal(log.fusion.result, 'full');
  const [lead] = f.leads();
  assert.equal(lead.mode, 'fusion-spare');
  for (const { answer } of f.members()) assert.ok(lead.prompt.includes(answer));
});

test('cancelling while members work stops them and never starts the lead', async t => {
  const f = team(t, ['fusion-hang', 'fusion-hang-2'], { providers: ['claude', 'codex'] });
  writeFileSync(join(f.cwd, 'fusion-barrier'), '3');
  const controller = new AbortController();
  const running = f.run({ signal: controller.signal });
  await until(() => f.members().length === 2);
  controller.abort();
  const { log } = await running;
  assert.equal(log.outcome, 'failed');
  assert.equal(log.cancelled, true);
  assert.deepEqual(log.attempts, []);
  assert.deepEqual(outcomes(log), ['cancelled', 'cancelled']);
  assert.equal(f.leads().length, 0);
  for (const { pid } of f.members()) assert.equal(alive(pid), false);
  assert.equal(f.events.filter(event => event.type === 'end').length, 2);
});

test('the log, timeline and Analytics show each member, and the background stays out of them', async t => {
  const f = team(t, ['fusion-a', 'fusion-b'], { providers: ['claude', 'codex'] });
  const background = 'private issue text';
  let reads = 0;
  await f.run({ background: async () => { reads++; return background; } });
  assert.equal(reads, 1);
  for (const member of f.members()) assert.ok(member.prompt.startsWith(`${prompt}\n\n${background}\n\n[Switchboard Fusion]`));
  assert.ok(!f.leads()[0].prompt.includes(background));

  const [run] = readRuns(1);
  const timeline = readTimeline(run.run);
  assert.doesNotMatch(JSON.stringify([run, timeline]), /private issue text/);
  const events = timeline.events ?? timeline;
  const recorded = events.filter(event => event.type === 'fusion_member').sort((a, b) => a.member - b.member);
  assert.deepEqual(recorded.map(({ account, model, outcome }) => [account, model, outcome]),
    [['m1', 'claude-haiku-example', 'ok'], ['m2', 'gpt-6.2-sol', 'ok']]);
  assert.ok(recorded.every(event => /^member answer from \d+$/.test(event.answer)));
  assert.equal(events.find(event => event.type === 'fusion_end').result, 'full');

  const members = analyticsHistory('today').runs[0].attempts.filter(attempt => attempt.fusion);
  assert.deepEqual(members.map(({ account, model, effort, outcome, tokens }) => [account, model, effort, outcome, tokens.input, tokens.output]),
    [['m1', 'haiku', 'low', 'ok', 100, 20], ['m2', 'gpt-6.2-sol', 'xhigh', 'ok', 200, 40]]);
  assert.ok(members.every(({ started, ended }) => Date.parse(ended) >= Date.parse(started)));

  const { stdout } = await start(t, f, cli, ['log', '--last', '1']).closed;
  assert.match(stdout, /Fusion panel: full/);
  assert.match(stdout, /member 1: claude\/m1\/claude-haiku-example low — ok: completed, \d+s, tokens 100 in, 20 out/);
  assert.match(stdout, /member 2: codex\/m2\/gpt-6\.2-sol xhigh — ok: completed, \d+s, tokens 200 in, 40 out/);

  // A host that asks for no content keeps the answers out as well.
  const { log } = await f.run({ omitContent: true, background: async () => { throw new Error('unreadable'); } });
  assert.doesNotMatch(JSON.stringify([readRuns(1), readTimeline(log.run)]), /answer from|unreadable/);
  assert.match(f.members().at(-1).prompt, /its text wasn't available to you/);
});

/** Starts a built entry point. `shorten` cuts the member limits through a preload. */
function start(t, f, entry, args, { env = {}, shorten } = {}) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('MULTICA_')));
  const preload = join(f.root, 'limits.mjs');
  writeFileSync(preload, `import { limits } from ${JSON.stringify(new URL('../dist/fusion.js', import.meta.url).href)};\n` +
    `Object.assign(limits, ${JSON.stringify(shorten ?? {})});\n`);
  const child = spawn(process.execPath, ['--import', preload, entry, ...args], { cwd: f.cwd, timeout: 25_000, env: { ...inherited, ...env } });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return { child, closed };
}

test('a class without Fusion launches and logs exactly as before', async t => {
  const f = team(t, ['fusion-a', 'fusion-b']);
  const [{ fusion: _fusion, ...plain }] = f.config.classes;
  saveConfig({ ...f.config, classes: [plain] });
  const { log } = await f.run({ background: () => assert.fail('background read without a team') });
  const [turn] = turns(f);
  assert.deepEqual([turns(f).length, turn.prompt, turn.readOnly, 'fusion' in log, f.events.length], [1, prompt, false, false, 0]);
  assert.ok(turn.args.includes('bypassPermissions') && !turn.args.includes('--tools'));
});

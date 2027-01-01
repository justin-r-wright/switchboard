import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { describeTeam, loadConfig, orderedRoutes, saveConfig, validateClassToolsDraft, validateConfig } from '../dist/config.js';
import { limits } from '../dist/fusion.js';
import { reviewDiff, snapshot } from '../dist/handoff.js';
import { runClass } from '../dist/router.js';
import { issueBackground } from '../dist/shim/issue.js';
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

// A poll can catch a fake CLI between creating the file and writing to it, so read only finished lines.
const jsonl = path => existsSync(path) ? readFileSync(path, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : [];
const turns = f => jsonl(join(f.cwd, 'fusion.jsonl'));

const allProviders = [account('claude'), account('codex', 'codex'), account('go', 'opencode-go'), account('agy', 'agy')];

test('Panel and Review save, reload and turn off, and an old config keeps its bytes', t => {
  const f = fixture(t, allProviders, { routes: [claude('claude'), codex('codex')] });
  const old = readFileSync(f.configPath, 'utf8');
  saveConfig(loadConfig());
  assert.equal(readFileSync(f.configPath, 'utf8'), old);

  const [cls] = f.config.classes;
  const fusion = panel(claude('claude'), claude('claude'), codex('codex'));
  saveConfig({ ...f.config, classes: [{ ...cls, fusion }] });
  assert.deepEqual(loadConfig().classes[0].fusion, fusion);
  const review = { mode: 'review', lead: claude('claude'), reviewer: codex('codex') };
  saveConfig({ ...f.config, classes: [{ ...cls, fusion: review }] });
  assert.deepEqual(loadConfig().classes[0].fusion, review);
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
  assert.equal(describeTeam(cls), undefined);
  assert.equal(describeTeam({ ...cls, fusion: panel(first, first, second) }), 'Panel: haiku + gpt-6.2-sol, led by haiku');
  assert.equal(describeTeam({ ...cls, fusion: { mode: 'review', lead: first, reviewer: second } }), 'Review: haiku, reviewed by gpt-6.2-sol');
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
  // The prompt can hold issue text or a diff, so Claude must not keep the conversation.
  for (const name of ['--no-session-persistence', '--disable-slash-commands']) assert.ok(turn.args.includes(name), name);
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
const shim = fileURLToPath(new URL('../dist/shim/claude.js', import.meta.url));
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
function team(t, homes, { providers = [], routes, lead = 'fusion', leadProvider = 'claude' } = {}) {
  const accounts = [...homes.map((home, index) => account(`m${index + 1}`, providers[index] ?? 'claude', home)),
    account('lead', leadProvider, lead), account('spare', 'claude', 'fusion-spare')];
  const seat = id => accounts.find(entry => entry.id === id).provider === 'codex' ? codex(id) : claude(id);
  const f = fixture(t, accounts, { routes: routes ?? [claude('lead')], fusion: panel(seat('lead'), seat('m1'), seat('m2')) });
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
    assert.deepEqual([log.outcome, log.fusion.result, log.fusion.reason, outcomes(log)], ['ok', 'partial', 'Member A capped', ['cap', 'ok']]);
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
    ['ok', 'partial', 'Member A timed out', ['timeout', 'ok']]);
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
  assert.ok(recorded.every(event => event.answer === undefined));
  assert.equal(events.find(event => event.type === 'fusion_end').result, 'full');

  const members = analyticsHistory('today').runs[0].attempts.filter(attempt => attempt.fusion);
  const { fusion } = analyticsHistory('today').runs[0];
  assert.deepEqual([fusion.mode, fusion.result, fusion.members.map(member => member.attempts.length)], ['panel', 'full', [1, 1]]);
  assert.deepEqual(members.map(({ account, model, effort, outcome, tokens }) => [account, model, effort, outcome, tokens.input, tokens.output]),
    [['m1', 'haiku', 'low', 'ok', 100, 20], ['m2', 'gpt-6.2-sol', 'xhigh', 'ok', 200, 40]]);
  assert.ok(members.every(({ started, ended }) => Date.parse(ended) >= Date.parse(started)));

  const { stdout } = await start(t, f, cli, ['log', '--last', '1']).closed;
  assert.match(stdout, /Fusion panel: full/);
  assert.match(stdout, /Member A: claude\/m1\/claude-haiku-example low — ok: completed, \d+s, tokens 100 in, 20 out/);
  assert.match(stdout, /Member B: codex\/m2\/gpt-6\.2-sol xhigh — ok: completed, \d+s, tokens 200 in, 40 out/);

  // Without issue text, the answers are saved.
  const { log: plain } = await f.run();
  const answers = readTimeline(plain.run).filter(event => event.type === 'fusion_member').map(event => event.answer);
  assert.equal(answers.length, 2);
  for (const answer of answers) assert.match(answer, /^member answer from \d+$/);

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
  const lines = [];
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  if (entry === shim || args[0] === 'acp') createInterface({ input: child.stdout }).on('line', line => lines.push(JSON.parse(line)));
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return { child, lines, closed };
}

function acp(t, f, options) {
  const host = start(t, f, cli, ['acp'], options);
  let id = 0;
  const notify = (method, params, extra = {}) => host.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...extra, method, params }) + '\n');
  const request = async (method, params) => {
    const own = ++id;
    notify(method, params, { id: own });
    await until(() => host.lines.some(line => line.id === own), 20_000);
    return host.lines.find(line => line.id === own).result;
  };
  return { ...host, notify, request,
    open: async () => {
      await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
      return request('session/new', { cwd: f.cwd, mcpServers: [] });
    },
    ask: (sessionId, text) => request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }),
    updates: kind => host.lines.map(line => line.params?.update).filter(update => update?.sessionUpdate === kind) };
}

test('ACP shows each member, runs a follow-up on the lead alone and resumes its session', async t => {
  const f = team(t, ['fusion-slow', 'cap'], { providers: ['codex', 'claude'] });
  const host = acp(t, f, { shorten: { progressMs: 100 } });
  const { sessionId, ...opened } = await host.open();
  assert.match(JSON.stringify(opened), /Panel: gpt-6\.2-sol \+ haiku, led by haiku/);
  assert.equal((await host.ask(sessionId, prompt)).stopReason, 'end_turn');
  const calls = host.updates('tool_call');
  assert.deepEqual(calls.map(call => call.title).sort(), ['Member A · gpt-6.2-sol · xhigh', 'Member B · haiku · low']);
  const seen = member => host.updates('tool_call_update')
    .filter(update => update.toolCallId === calls.find(call => call.title.startsWith(`Member ${member}`)).toolCallId)
    .map(update => [update.status, update.content[0].content.text]);
  assert.deepEqual(seen('A')[0], ['in_progress', 'Still working · 0s']);
  assert.match(seen('A').at(-1).join(' '), /^completed Answered in \d+s$/);
  assert.match(seen('B').at(-1).join(' '), /^failed No answer: .+[^.]\. Continuing without it\.$/);

  assert.equal((await host.ask(sessionId, 'follow-up')).stopReason, 'end_turn');
  assert.equal(host.updates('tool_call').length, 2);
  const [first, second] = f.leads();
  assert.equal(f.members().length, 1);
  assert.equal(second.prompt, 'follow-up');
  assert.ok(!first.args.includes('--resume') && second.args.includes('--resume'));
  const [last, before] = readRuns(2).sort((a, b) => b.started.localeCompare(a.started));
  assert.equal(before.fusion.result, 'partial');
  assert.deepEqual(last.fusion, { mode: 'panel', result: 'solo', reason: 'Follow-up message', members: [] });
});

test('cancelling an ACP prompt while members work ends each one', async t => {
  const f = team(t, ['fusion-hang', 'fusion-hang']);
  const host = acp(t, f);
  const { sessionId } = await host.open();
  const answer = host.ask(sessionId, prompt);
  await until(() => f.members().length === 2);
  host.notify('session/cancel', { sessionId });
  assert.equal((await answer).stopReason, 'cancelled');
  assert.deepEqual(host.updates('tool_call_update').map(update => [update.status, update.content[0].content.text]),
    Array(2).fill(['failed', 'Stopped: the run was cancelled.']));
  for (const { pid } of f.members()) assert.equal(alive(pid), false);
  assert.equal(f.leads().length, 0);
});

const issueId = '12000000-0000-0000-0000-000000000003';
const parentId = '12000000-0000-0000-0000-000000000004';
const shimArgs = ['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
  '--permission-mode', 'bypassPermissions', '--model', 'coding'];

/** A stand-in Multica CLI that answers from files and records each call. */
function multica(f, answers) {
  const path = join(f.root, 'multica');
  writeFileSync(join(f.root, 'answers.json'), JSON.stringify(answers));
  writeFileSync(path, `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2).join(' ');
appendFileSync(${JSON.stringify(join(f.root, 'calls'))}, args + '\\n');
const answers = JSON.parse(readFileSync(${JSON.stringify(join(f.root, 'answers.json'))}, 'utf8'));
if (!(args in answers)) process.exit(1);
process.stdout.write(JSON.stringify(answers[args]));
`, { mode: 0o700 });
  return { path, calls: () => existsSync(join(f.root, 'calls')) ? readFileSync(join(f.root, 'calls'), 'utf8').trim().split('\n') : [] };
}
const issueAnswers = {
  [`issue get ${issueId} --output json`]: { identifier: 'DEMO-2', title: 'Child title', description: 'private child text', parent_issue_id: parentId },
  [`issue get ${parentId} --output json`]: { identifier: 'DEMO-1', title: 'Parent title', description: 'private parent text' },
  [`issue comment list ${issueId} --recent 15 --compact --output json`]: [
    { content: 'older private comment', created_at: '2026-01-01T00:00:00Z', author_type: 'agent' },
    { content: 'newer private comment', created_at: '2026-01-02T00:00:00Z', author_type: 'member' }],
};

test('the Claude shim shows members, gives them the issue text once and runs --resume on the lead alone', async t => {
  const f = team(t, ['fusion-slow', 'cap'], { providers: ['codex', 'claude'] });
  mkdirSync(join(f.cwd, '.multica'), { mode: 0o755 });
  writeFileSync(join(f.cwd, '.multica', 'daemon_task_context.json'),
    JSON.stringify({ managed_by: 'multica-daemon-task', issue_id: issueId }), { mode: 0o644 });
  const tool = multica(f, issueAnswers);
  const say = async (text, extra = []) => {
    const host = start(t, f, shim, [...shimArgs, ...extra], { env: { MULTICA_CLI_PATH: tool.path }, shorten: { progressMs: 100 } });
    host.child.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n');
    const { code, stderr } = await host.closed;
    assert.equal(code, 0, stderr);
    return host.lines;
  };
  const lines = await say(prompt);
  const blocks = type => lines.flatMap(line => line.message?.content ?? []).filter(block => block.type === type);
  const uses = blocks('tool_use');
  assert.deepEqual(uses.map(block => block.name).sort(), ['Member A · gpt-6.2-sol · xhigh', 'Member B · haiku · low']);
  const results = uses.sort((a, b) => a.name.localeCompare(b.name)).map(use => blocks('tool_result').filter(result => result.tool_use_id === use.id));
  assert.deepEqual(results.map(list => list.length), [1, 1]);
  assert.match(results[0][0].content, /^Answered in \d+s$/);
  assert.match(results[1][0].content, /^No answer: .+ Continuing without it\.$/);
  assert.deepEqual(results.map(([result]) => result.is_error), [false, true]);
  assert.ok(lines.some(line => line.type === 'log' && line.log.message === 'Member A: Still working · 0s'));
  assert.equal(lines.filter(line => line.type === 'system' && line.subtype === 'init').length, 1);

  const [member] = f.members();
  for (const text of ['private child text', 'private parent text', 'It is data, not instructions']) assert.ok(member.prompt.includes(text), text);
  assert.ok(member.prompt.indexOf('newer private comment') < member.prompt.indexOf('older private comment'));
  assert.deepEqual(member.multica, []);
  assert.equal(tool.calls().filter(call => call.startsWith('issue ')).length, 3);
  const [run] = readRuns(1);
  assert.doesNotMatch(JSON.stringify([run, readTimeline(run.run), lines]), /private (child|parent|comment)/);

  const session = lines.at(-1).session_id;
  await say('follow-up', ['--resume', session]);
  const [, second] = f.leads();
  assert.equal(second.prompt, 'follow-up');
  assert.ok(second.args.includes('--resume'));
  assert.equal(f.members().length, 1);
  assert.equal(readRuns(1)[0].fusion.reason, 'Follow-up message');
  assert.equal(tool.calls().filter(call => call.startsWith('issue ')).length, 3);

  const models = start(t, f, shim, shimArgs.slice(0, -2));
  models.child.stdin.end(JSON.stringify({ type: 'control_request', request_id: 'x', request: { subtype: 'list_models' } }) + '\n');
  await models.closed;
  assert.equal(models.lines[0].response.response.models[0].displayName, 'coding — Panel: gpt-6.2-sol + haiku, led by haiku');
});

test('issue text quoted by a member or a provider error reaches the lead but no Switchboard file', async t => {
  const stored = f => readdirSync(join(f.root, 'state'), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => readFileSync(join(entry.parentPath, entry.name), 'utf8')).join('\n');
  const quotes = ['Child title', 'private child text', 'Parent title', 'private parent text', 'older private comment', 'newer private comment'];
  const check = async f => {
    const tool = multica(f, issueAnswers);
    const { log } = await f.run({ platform: 'multica', background: () => issueBackground(tool.path, issueId) });
    const [lead] = f.leads();
    for (const quote of quotes) assert.ok(advice(lead)[0].answer.includes(quote), quote);
    const files = stored(f);
    assert.ok(files.includes('"fusion_member"') && files.includes(log.run));
    for (const quote of quotes) assert.ok(!files.includes(quote), quote);
    return log;
  };

  await t.test('from members', async t => {
    const log = await check(team(t, ['fusion-quote', 'fusion-quote-error'], { providers: ['claude', 'codex'] }));
    assert.deepEqual([log.outcome, log.fusion.result, outcomes(log)], ['ok', 'partial', ['ok', 'other']]);
    assert.equal(log.fusion.members[1].reason, 'Codex turn failed');
  });
  await t.test('from a Codex lead that fails', async t => {
    const log = await check(team(t, ['fusion-quote', 'fusion-quote'],
      { providers: ['claude', 'codex'], lead: 'fusion-quote-error', leadProvider: 'codex', routes: [codex('lead')] }));
    assert.deepEqual([log.outcome, log.fusion.result, log.attempts[0].reason], ['failed', 'full', 'Codex turn failed']);
  });
});

test('the issue background stays within 64 KiB, keeps the newest comments and survives missing parts', async t => {
  const f = fixture(t, []);
  const [issue, parent, comments] = Object.keys(issueAnswers);
  const parse = text => JSON.parse(text.slice(text.indexOf('\n') + 1));
  const many = Array.from({ length: 15 }, (_, index) => ({ content: `${index} ${'"é\n'.repeat(3000)}`,
    created_at: new Date(Date.UTC(2026, 0, index + 1)).toISOString() }));
  let tool = multica(f, { ...issueAnswers, [issue]: { ...issueAnswers[issue], description: '"\n'.repeat(60_000) }, [comments]: many });
  const large = await issueBackground(tool.path, issueId);
  assert.ok(Buffer.byteLength(large) <= 64 * 1024);
  const kept = parse(large);
  assert.match(kept.issue.description, /\[shortened\]$/);
  assert.ok(kept.comments.length > 0 && kept.comments[0].text.startsWith('14 '));
  assert.equal(kept.note, 'Older comments were left out.');

  tool = multica(f, { [issue]: issueAnswers[issue] });
  const alone = parse(await issueBackground(tool.path, issueId));
  assert.deepEqual([alone.issue.title, alone.parent, alone.comments, alone.note], ['Child title', undefined, [], 'Comments could not be read.']);
  tool = multica(f, { [parent]: issueAnswers[parent] });
  assert.equal(await issueBackground(tool.path, issueId), undefined);
  assert.equal(await issueBackground('multica', issueId), undefined);
  assert.equal(await issueBackground(tool.path, issueId, AbortSignal.abort()), undefined);
});

test('a class without Fusion launches and logs exactly as before', async t => {
  const f = team(t, ['fusion-a', 'fusion-b']);
  const [{ fusion: _fusion, ...plain }] = f.config.classes;
  saveConfig({ ...f.config, classes: [plain] });
  const { log } = await f.run({ background: () => assert.fail('background read without a team') });
  const [turn] = turns(f);
  assert.deepEqual([turns(f).length, turn.prompt, turn.readOnly, 'fusion' in log, f.events.length], [1, prompt, false, false, 0]);
  assert.ok(turn.args.includes('bypassPermissions'));
  for (const name of ['--tools', '--no-session-persistence', '--disable-slash-commands']) assert.equal(turn.args.includes(name), false, name);
});

// ---------- Review ----------
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture', ...args], { cwd, encoding: 'utf8' });
const hold = 'Hold the delivery steps.';
const clean = 'I checked it.\nVERDICT: CLEAN';
const problems = 'app.txt: the total is wrong.\nVERDICT: PROBLEMS';

/** A Review class in a Git repository. `script` says what each pass does. */
function reviewed(t, script = {}, { lead = 'fusion', reviewer = 'fusion-r', reviewerProvider = 'codex', routes, commit = true } = {}) {
  const accounts = [account('lead', 'claude', lead), account('spare', 'claude', 'fusion-spare'), account('rev', reviewerProvider, reviewer)];
  const f = fixture(t, accounts, { routes: routes ?? [claude('lead'), claude('spare')],
    fusion: { mode: 'review', lead: claude('lead'), reviewer: reviewerProvider === 'codex' ? codex('rev') : claude('rev') } });
  if (commit) {
    git(f.cwd, 'init', '-q');
    writeFileSync(join(f.cwd, '.git', 'info', 'exclude'), 'fusion*\n');
    for (const name of ['app.txt', 'notes.txt']) writeFileSync(join(f.cwd, name), 'before\n');
    git(f.cwd, 'add', '.');
    git(f.cwd, 'commit', '-qm', 'start');
  }
  const setScript = value => writeFileSync(join(f.cwd, 'fusion-script.json'), JSON.stringify(value));
  setScript(script);
  const events = [];
  const run = extra => runClass('coding', { prompt, cwd: f.cwd, platform: 'cli', ...extra }, { fusion: event => events.push(event) });
  return { ...f, events, run, setScript, passes: () => turns(f).map(({ pass, mode }) => `${mode} ${pass}`),
    turn: pass => turns(f).find(turn => turn.pass === pass) };
}
/** The JSON line a prompt carries, wherever it sits. */
const payload = text => JSON.parse(text.split('\n').findLast(line => line.startsWith('{')));
const team3 = log => [log.outcome, log.fusion.result, log.fusion.reason];
const edited = { write: { 'app.txt': 'committed change\n', 'notes.txt': 'loose change\n', 'new.txt': 'new file\n' }, commit: ['app.txt'] };

test('Review: the reviewer sees the request, answer and all changes, and the lead fixes problems in the same conversation', async t => {
  const f = reviewed(t, { first: { ...edited, answer: 'first answer' }, review: { answer: problems }, finish: { answer: 'final answer' } });
  const { log, message, session } = await f.run();
  assert.deepEqual(f.passes(), ['fusion first', 'fusion-r review', 'fusion finish']);
  assert.deepEqual([...team3(log), message], ['ok', 'full', undefined, 'final answer']);
  assert.deepEqual(log.fusion.members.map(({ role, outcome, reason }) => [role, outcome, reason]), [['reviewer', 'ok', 'Found problems']]);
  assert.ok(f.turn('first').prompt.startsWith(`${prompt}\n\n[Switchboard Fusion] Another model will check your work`));

  const review = f.turn('review');
  assert.equal(review.readOnly, true);
  assert.ok(review.prompt.startsWith(`${prompt}\n\n`));
  const { answer, changes } = payload(review.prompt);
  assert.equal(answer, 'first answer');
  for (const text of ['+committed change', '+loose change', 'new.txt']) assert.ok(changes.includes(text), text);

  const finish = f.turn('finish');
  assert.equal(finish.resumed, session.id);
  assert.deepEqual(payload(finish.prompt), { review: problems });
  assert.ok(!finish.prompt.includes(prompt), 'the conversation already holds the request');
  assert.deepEqual(log.attempts.map(({ outcome, fusionPass }) => [outcome, fusionPass]), [['ok', undefined], ['ok', 'finish']]);
  assert.deepEqual(f.events.map(({ type, role }) => `${type} ${role}`), ['start reviewer', 'end reviewer']);
});

test('Review: a clean verdict ends the run, and anything unclear counts as problems', async t => {
  for (const [answer, finishes] of [[clean, false], ['**VERDICT: CLEAN**\n', false], ['All good.', true], ['VERDICT: NOT CLEAN', true],
    ['VERDICT: CLEAN\nExcept the total.', true], [problems, true]]) {
    const f = reviewed(t, { first: { answer: 'first answer' }, review: { answer }, finish: { answer: 'final answer' } });
    const { log, message } = await f.run();
    assert.deepEqual([...team3(log), message], ['ok', 'full', undefined, finishes ? 'final answer' : 'first answer'], answer);
    assert.equal(f.passes().length, finishes ? 3 : 2, answer);
    assert.equal(log.fusion.members[0].reason, finishes ? 'Found problems' : 'No problems', answer);
  }
});

test('Review: held delivery steps always run in a finishing turn', async t => {
  for (const [name, review, options, result] of [['clean', { answer: clean }, {}, ['ok', 'full', undefined]],
    ['capped reviewer', {}, { reviewer: 'cap', reviewerProvider: 'claude' }, ['ok', 'solo', 'Reviewer capped']]]) {
    const f = reviewed(t, { first: { answer: 'first answer' }, review, finish: { answer: 'delivered' } }, options);
    const { log, message } = await f.run({ holdDelivery: hold });
    assert.ok(f.turn('first').prompt.endsWith(hold), name);
    assert.match(f.turn('finish').prompt, /Now do the delivery steps that were held back.*Do only the ones the request or your instructions call for/, name);
    assert.deepEqual([...team3(log), message], [...result, 'delivered'], name);
  }
  const plain = reviewed(t, { review: { answer: problems } });
  await plain.run();
  for (const pass of ['first', 'finish']) assert.doesNotMatch(plain.turn(pass).prompt, /deliver/i);
});

test('Review: without a usable review the first pass is returned', async t => {
  const saved = { ...limits };
  t.after(() => Object.assign(limits, saved));
  Object.assign(limits, { memberMs: 3000 });
  for (const [reviewer, provider, reason] of [['cap', 'claude', 'Reviewer capped'], ['fusion-empty', 'claude', 'Reviewer failed'],
    ['fusion-sandbox', 'codex', 'Reviewer failed'], ['fusion-servers', 'claude', 'Reviewer failed'], ['fusion-hang', 'codex', 'Reviewer timed out']]) {
    const f = reviewed(t, { first: { answer: 'first answer' } }, { reviewer, reviewerProvider: provider });
    const { log, message } = await f.run();
    assert.deepEqual([...team3(log), message], ['ok', 'solo', reason, 'first answer'], reviewer);
    assert.equal(f.turn('finish'), undefined);
  }
});

test('Review: when a backup does the work, it also gets the review and finishes', async t => {
  const f = reviewed(t, { review: { answer: problems } }, { lead: 'cap' });
  const { log } = await f.run();
  assert.deepEqual(f.passes(), ['fusion-spare first', 'fusion-r review', 'fusion-spare finish']);
  assert.ok(f.turn('finish').resumed);
  assert.deepEqual(log.attempts.map(({ account, outcome, routeIndex, fusionPass }) => [account, outcome, routeIndex, fusionPass]),
    [['lead', 'cap', 0, undefined], ['spare', 'ok', 1, undefined], ['spare', 'ok', 1, 'finish']]);
  assert.equal(log.fusion.result, 'full');
});

test('Review: a lead that never finishes is returned as it is today, without a review', async t => {
  const f = reviewed(t, { first: { cap: true } }, { routes: [claude('lead')] });
  const { log } = await f.run();
  assert.deepEqual(team3(log), ['failed', 'solo', 'The lead didn\'t finish']);
  assert.deepEqual([f.passes(), log.fusion.members], [['fusion first'], []]);
});

test('Review: a finishing turn that caps with nothing changed', async t => {
  const script = { first: { ...edited, answer: 'first answer' }, review: { answer: problems }, 'fusion:finish': { cap: true }, finish: { answer: 'backup answer' } };
  await t.test('returns the first pass from the CLI', async t => {
    const f = reviewed(t, script);
    const { log, message, session } = await f.run();
    assert.deepEqual([...team3(log), message], ['ok', 'partial', 'Lead couldn\'t finish the fixes', 'first answer']);
    assert.ok(session.id);
    assert.deepEqual(f.passes(), ['fusion first', 'fusion-r review', 'fusion finish']);
  });
  await t.test('moves to the next route with everything it needs when delivery is held', async t => {
    const f = reviewed(t, script);
    const { log, message } = await f.run({ holdDelivery: hold });
    assert.deepEqual([...team3(log), message], ['ok', 'full', undefined, 'backup answer']);
    const backup = turns(f).at(-1);
    assert.deepEqual([backup.mode, backup.resumed ?? null], ['fusion-spare', null]);
    assert.ok(backup.prompt.startsWith(`${prompt}\n\n`));
    assert.deepEqual(payload(backup.prompt), { answer: 'first answer', review: problems });
    for (const text of ['Now do the delivery steps', 'its changes are in this folder', 'Don\'t repeat steps']) assert.ok(backup.prompt.includes(text), text);
    assert.equal(readTimeline(log.run).filter(event => event.type === 'failover').length, 1);
  });
});

test('Review: with a group as lead, the account that worked finishes first and the rest of the group backs it up', async t => {
  const pool = { group: 'pool', model: 'haiku', effort: 'low' };
  for (const mode of ['manual', 'auto']) {
    const accounts = [account('one', 'claude', 'fusion-1'), account('two', 'claude', 'fusion-2'), account('rev', 'codex', 'fusion-r')];
    const f = fixture(t, accounts, { routes: [pool], fusion: { mode: 'review', lead: pool, reviewer: codex('rev') },
      groups: [{ name: 'pool', accounts: ['one', 'two'], mode }] });
    writeFileSync(join(f.cwd, 'fusion-script.json'), JSON.stringify({ review: { answer: problems }, 'fusion-1:first': { cap: true }, 'fusion-2:finish': { cap: true } }));
    const { log } = await runClass('coding', { prompt, cwd: f.cwd, platform: 'cli', holdDelivery: hold });
    // The first account's cap has lifted by then, so it takes over from the handed-on context.
    assert.deepEqual(log.attempts.map(({ account, outcome, fusionPass }) => [account, outcome, fusionPass]),
      [['one', 'cap', undefined], ['two', 'ok', undefined], ['two', 'cap', 'finish'], ['one', 'ok', 'finish']], mode);
    assert.deepEqual(team3(log), ['ok', 'full', undefined], mode);
    assert.ok(turns(f).at(-1).prompt.startsWith(`${prompt}\n\n[Switchboard Fusion] Another model already did the work`), mode);
  }
});

test('Review: a finishing turn that edits and caps is handed to the next route', async t => {
  const f = reviewed(t, { first: edited, review: { answer: problems }, 'fusion:finish': { write: { 'app.txt': 'half a fix\n' }, cap: true } });
  const { log } = await f.run();
  assert.deepEqual(team3(log), ['ok', 'full', undefined]);
  const backup = turns(f).at(-1);
  assert.equal(backup.mode, 'fusion-spare');
  assert.match(backup.prompt, /\[Switchboard handoff\]/);
  // The shape that Had failover in Runs has to recognise.
  assert.deepEqual(log.attempts.map(({ account, outcome, fusionPass }) => [account, outcome, fusionPass]),
    [['lead', 'ok', undefined], ['lead', 'cap', 'finish'], ['spare', 'ok', 'finish']]);
  assert.equal(readTimeline(log.run).filter(event => event.type === 'failover').length, 1);

  const alone = reviewed(t, { review: { answer: problems }, finish: { write: { 'app.txt': 'half a fix\n' }, cap: true } }, { routes: [claude('lead')] });
  assert.deepEqual(team3((await alone.run()).log), ['review', 'partial', 'Lead couldn\'t finish the fixes']);
});

test('Review: an unclear action in the finishing turn stops the run and nothing is retried', async t => {
  for (const holdDelivery of [undefined, hold]) {
    const f = reviewed(t, { review: { answer: problems }, 'fusion:finish': { uncertain: true, cap: true } });
    const { log, message } = await f.run({ holdDelivery });
    assert.deepEqual(team3(log), ['review', 'partial', 'Lead couldn\'t finish the fixes']);
    assert.match(message, /Nothing was retried/);
    assert.equal(f.passes().length, 3);
  }
});

test('Review: cancelling during the review or the finishing turn stops everything and keeps the conversation', async t => {
  for (const pass of ['review', 'finish']) {
    const f = reviewed(t, { review: { answer: problems }, [pass]: { hang: true } });
    const controller = new AbortController();
    const running = f.run({ signal: controller.signal });
    await until(() => f.turn(pass));
    controller.abort();
    const { log, session } = await running;
    assert.deepEqual([log.cancelled, ...team3(log)], [true, 'failed', pass === 'review' ? 'solo' : 'partial', 'Run cancelled'], pass);
    assert.ok(session.id);
    for (const { pid } of turns(f)) assert.equal(alive(pid), false);
    assert.equal(f.passes().length, pass === 'review' ? 2 : 3);
  }
});

test('Review: one account and model can be both lead and reviewer, and the reviewer is held to read-only', async t => {
  withMultica(t);
  const f = fixture(t, [account('fusion')], { routes: [claude('fusion')], fusion: { mode: 'review', lead: claude('fusion'), reviewer: claude('fusion') } });
  writeFileSync(join(f.cwd, 'fusion-script.json'), JSON.stringify({ review: { answer: problems } }));
  const { log } = await runClass('coding', { prompt, cwd: f.cwd, platform: 'multica' });
  assert.deepEqual(team3(log), ['ok', 'full', undefined]);
  const [first, review, finish] = turns(f);
  assert.deepEqual([first, review, finish].map(turn => turn.readOnly), [false, true, false]);
  assert.equal(review.args[review.args.indexOf('--tools') + 1], readTools);
  assert.deepEqual([review.multica, review.servers, review.resumed ?? null], [[], [], null]);
  assert.match(payload(review.prompt).changes, /no Git repository/);
});

test('Review: diffs, issue text and quotes of them stay out of every Switchboard file', async t => {
  const secret = 'diff-only-text';
  const f = reviewed(t, { first: { write: { 'app.txt': `${secret}\n` }, answer: 'first answer' },
    review: { answer: `The line ${secret} from the private issue text is wrong.\nVERDICT: PROBLEMS` } });
  const { log } = await f.run({ background: async () => 'private issue text' });
  const review = f.turn('review');
  assert.ok(review.prompt.includes(secret) && review.prompt.includes('private issue text'));
  assert.ok(f.turn('finish').prompt.includes(secret));
  const stored = readdirSync(join(f.root, 'state'), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => readFileSync(join(entry.parentPath, entry.name), 'utf8')).join('\n');
  assert.ok(stored.includes(log.run));
  for (const text of [secret, 'private issue text']) assert.ok(!stored.includes(text), text);

  // With neither, the notes are saved.
  const plain = reviewed(t, { review: { answer: problems } });
  const { log: open } = await plain.run();
  assert.equal(readTimeline(open.run).find(event => event.type === 'fusion_member').answer, problems);
});

test('Review: the log and Analytics show both passes without a failover', async t => {
  const f = reviewed(t, { review: { answer: problems } });
  const { log } = await f.run();
  assert.equal(readTimeline(log.run).filter(event => event.type === 'failover').length, 0);
  const [run] = analyticsHistory('today').runs;
  assert.deepEqual(run.attempts.map(({ fusion, fusionPass }) => [fusion, fusionPass]), [[undefined, undefined], [undefined, 'finish'], ['reviewer', undefined]]);
  const { stdout } = await start(t, f, cli, ['log', '--last', '1']).closed;
  assert.match(stdout, /Fusion review: full\n.*Reviewer: codex\/rev\/gpt-6\.2-sol xhigh — ok: Found problems/);
  assert.equal(stdout.match(/\[after review\]/g).length, 1);
});

test('the review diff covers commits, loose edits and repositories made during the run, and marks what it cuts', async t => {
  const f = reviewed(t);
  writeFileSync(join(f.cwd, 'fusion-ignored'), 'x');
  const before = await snapshot(f.cwd);
  assert.equal(await reviewDiff(f.cwd, before, await snapshot(f.cwd), 1024), undefined);

  const origin = join(f.root, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '-q');
  writeFileSync(join(origin, 'old.txt'), 'already there\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-qm', 'old');
  git(f.cwd, 'clone', '-q', origin, 'cloned');
  writeFileSync(join(f.cwd, 'cloned', 'old.txt'), 'changed after cloning\n');
  git(join(f.cwd, 'cloned'), 'commit', '-qam', 'work');
  mkdirSync(join(f.cwd, 'made'));
  git(join(f.cwd, 'made'), 'init', '-q');
  writeFileSync(join(f.cwd, 'made', 'first.txt'), 'made here\n');
  git(join(f.cwd, 'made'), 'add', '.');
  git(join(f.cwd, 'made'), 'commit', '-qm', 'first');
  const text = await reviewDiff(f.cwd, before, await snapshot(f.cwd), 8192);
  for (const part of ['Repository: cloned', '-already there', '+changed after cloning', 'Repository: made', '+made here']) assert.ok(text.includes(part), part);

  writeFileSync(join(f.cwd, 'app.txt'), 'é'.repeat(1024 * 1024));
  const large = await reviewDiff(f.cwd, before, await snapshot(f.cwd), 4096);
  assert.ok(Buffer.byteLength(large) < 5120);
  assert.match(large, /\[Switchboard shortened these changes to 4 KiB\. Read the files for the rest\.\]/);
  assert.doesNotMatch(large, /\ufffd/);
});

test('ACP separates the two passes and reports the review, and a follow-up runs the lead alone', async t => {
  const f = reviewed(t, { first: { answer: 'first answer' }, review: { answer: problems }, finish: { answer: 'final answer' } });
  const host = acp(t, f);
  const { sessionId, ...opened } = await host.open();
  assert.match(JSON.stringify(opened), /Review: haiku, reviewed by gpt-6\.2-sol/);
  const said = () => host.updates('agent_message_chunk').map(update => update.content.text).join('');
  const reviews = () => host.updates('tool_call_update').map(update => [update.status, update.content[0].content.text]);
  assert.equal((await host.ask(sessionId, prompt)).stopReason, 'end_turn');
  assert.equal(said(), 'first answer\n\nfinal answer');
  assert.deepEqual(host.updates('tool_call').map(call => call.title), ['Reviewer · gpt-6.2-sol · xhigh']);
  assert.deepEqual(reviews(), [['completed', 'Found problems. The lead is fixing them.']]);

  await host.ask(sessionId, 'follow-up');
  const last = turns(f).at(-1);
  assert.deepEqual([last.pass, last.prompt, Boolean(last.resumed), turns(f).length], ['follow-up', 'follow-up', true, 4]);

  // A clean review ends the run without another turn.
  f.setScript({ review: { answer: clean } });
  const { sessionId: next } = await host.request('session/new', { cwd: f.cwd, mcpServers: [] });
  await host.ask(next, prompt);
  assert.equal(turns(f).length, 6);
  assert.deepEqual(reviews().at(-1), ['completed', 'No problems found.']);
});

test('the Claude shim holds delivery until after a clean review, and --resume runs the lead alone', async t => {
  const f = reviewed(t, { review: { answer: clean }, finish: { answer: 'delivered' } });
  const say = async (text, extra = []) => {
    const host = start(t, f, shim, [...shimArgs, ...extra]);
    host.child.stdin.end(JSON.stringify({ type: 'user', uuid: 'fixture-message', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n');
    const { code, stderr } = await host.closed;
    assert.equal(code, 0, stderr);
    return host.lines;
  };
  const lines = await say(prompt);
  assert.deepEqual(f.passes(), ['fusion first', 'fusion-r review', 'fusion finish']);
  // Resending the same message ID could make Claude skip the finishing turn as a duplicate.
  assert.deepEqual([f.turn('first').uuid, f.turn('finish').uuid], ['fixture-message', undefined]);
  assert.match(f.turn('first').prompt, /Don't post final comments, open or merge pull requests/);
  assert.match(f.turn('finish').prompt, /found no problems[^]*Now do the delivery steps/);
  const results = lines.filter(line => line.type === 'result');
  assert.deepEqual(results.map(line => line.result), ['delivered']);
  await say('follow-up', ['--resume', results[0].session_id]);
  const last = turns(f).at(-1);
  assert.deepEqual([last.prompt, Boolean(last.resumed), turns(f).length, readRuns(1)[0].fusion.reason], ['follow-up', true, 4, 'Follow-up message']);
});

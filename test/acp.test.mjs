import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { readRuns, saveConfig } from '../dist/index.js';
import { readTimeline } from '../dist/timeline.js';
import { assertDiagnostic, assertPrivateDiagnostic, assertSavedDiagnostic, diagnosticNodeArgs, diagnostics, prepareDiagnostic } from './codex-diagnostics-fixtures.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const goUsageStub = fileURLToPath(new URL('./go-usage-stub.mjs', import.meta.url));

function fakeBin(provider) {
  return fileURLToPath(new URL(`./fake-cli/${provider === 'opencode-go' ? 'opencode' : provider}`, import.meta.url));
}

function account(id, provider, mode = 'ok') {
  return { id, provider, home: mode, bin: fakeBin(provider) };
}

function setupEnv(t, accounts, classes) {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-acp-test-'));
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const oldConfig = process.env.XDG_CONFIG_HOME;
  const oldState = process.env.XDG_STATE_HOME;
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = join(root, 'state');
  const cleanups = [];
  t.after(async () => {
    await Promise.all(cleanups.map(fn => fn()));
    if (oldConfig == null) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = oldConfig;
    if (oldState == null) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = oldState;
    rmSync(root, { recursive: true, force: true });
  });
  for (const entry of accounts.filter(a => a.provider === 'codex')) {
    mkdirSync(join(root, 'config', 'switchboard', entry.home), { recursive: true });
  }
  if (classes) saveConfig({ version: 1, accounts, classes });
  return { root, cwd, cleanups };
}

function spawnAcp(envRoot, className, extraEnv = {}, nodeArgs = []) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('MULTICA_')));
  const args = className == null ? [cli, 'acp'] : [cli, 'acp', className];
  const child = spawn(process.execPath, [...nodeArgs, ...args], {
    cwd: envRoot.cwd,
    timeout: 25_000,
    env: { ...inherited, ...extraEnv },
  });

  const rawLines = [];
  const notifications = [];
  const pending = new Map();
  let nextId = 1;
  let stderr = '';

  child.stderr.on('data', chunk => { stderr += chunk; });

  const rl = createInterface({ input: child.stdout });
  rl.on('line', line => {
    rawLines.push(line);
    const parsed = JSON.parse(line);
    assert.equal(parsed.jsonrpc, '2.0');
    if (Object.prototype.hasOwnProperty.call(parsed, 'id') && parsed.id !== undefined) {
      const waiter = pending.get(parsed.id);
      if (waiter) {
        pending.delete(parsed.id);
        waiter(parsed);
      }
    } else {
      notifications.push(parsed);
    }
  });

  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stderr, rawLines }));
  });

  envRoot.cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      await Promise.race([closed, new Promise(r => setTimeout(r, 1000))]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for response to ${method}`));
      }, 15_000);
      pending.set(id, msg => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  function notify(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  function sendRaw(line) {
    child.stdin.write(line + '\n');
  }

  async function close() {
    child.stdin.end();
    return closed;
  }

  return { child, request, notify, sendRaw, notifications, rawLines, close, closed };
}

const headerValue = 'Bearer fixture-opaque-auth';
const envValue = 'fixture-"opaque"-value';
const hostMcp = [
  { name: 'local', command: 'example-mcp', args: ['--stdio'], env: [{ name: 'CUSTOM_SETTING', value: envValue }] },
  { type: 'http', name: 'host', url: 'http://127.0.0.1:3000/mcp', headers: [
    { name: 'Authorization', value: headerValue },
    { name: 'X-Custom', value: 'fixture-opaque-header' },
  ] },
];
const stdioEnv = { CUSTOM_SETTING: envValue };
const httpHeaders = { Authorization: headerValue, 'X-Custom': 'fixture-opaque-header' };

const sendPrompt = (acp, sessionId, prompt = 'Run the fixture tool') => acp.request('session/prompt', {
  sessionId, prompt: [{ type: 'text', text: prompt }],
});

for (const mode of ['turn-unknown-error', 'turn-unknown-error-with-stderr', 'turn-no-error']) {
  test(`ACP persists Codex ${mode} with exact execution metadata`, async t => {
    const model = 'gpt-6.2-sol';
    const effort = 'fixture-xhigh';
    const prompt = 'Private prompt to omit';
    const env = setupEnv(t, [account('codex', 'codex', mode)],
      [{ name: 'coding', routes: [{ account: 'codex', model, effort: 'xhigh' }] }]);
    const acp = spawnAcp(env, 'coding', { FIXTURE_TOKEN: 'synthetic-env-value' });
    const created = await acp.request('session/new', { cwd: env.cwd, mcpServers: [{
      ...hostMcp[1], headers: [
        { name: 'X-Custom', value: 'synthetic-host-value' }, { name: 'X-Model', value: model }, { name: 'X-Effort', value: effort },
      ],
    }] });
    await sendPrompt(acp, created.result.sessionId, prompt);
    const run = readRuns(1)[0];
    const timeline = readTimeline(run.run);
    const end = timeline.find(event => event.type === 'attempt_end');
    for (const attempt of [run.attempts[0], end]) {
      assert.equal(attempt.outcome, 'other');
      if (mode === 'turn-no-error') {
        assert.equal(attempt.reason, 'Codex turn failed without an error');
      } else {
        const prefix = 'Codex turn failed: ';
        // The stderr cause follows the excerpt instead of replacing it.
        const suffix = mode === 'turn-unknown-error-with-stderr' ? '; fatal: cannot parse auth.json: invalid JSON' : '';
        assert.ok(attempt.reason.startsWith(prefix) && attempt.reason.endsWith(suffix));
        const excerpt = attempt.reason.slice(prefix.length, attempt.reason.length - suffix.length);
        assert.match(excerpt, /^Unexpected response ✦ Authorization: \[redacted\] Details: \[redacted\] \[redacted\] \[prompt omitted\]/);
        assert.doesNotMatch(excerpt, /synthetic-(?:turn-token|host-value|env-value)|Private prompt|end of long detail|[\r\n]/);
        assert.ok(excerpt.length <= 512);
        assert.ok(excerpt.endsWith('…'));
      }
      assert.equal(attempt.modelRan, model);
      assert.equal(attempt.effortRan, effort);
    }
    assert.equal(timeline.find(event => event.type === 'attempt_start').model, model);
  });
}

const recordedTurnErrors = JSON.parse(readFileSync(new URL('./fixtures/codex-0.174.0-turn-errors.json', import.meta.url), 'utf8'));
const unknownTurn = { codexErrorInfo: 'other', message: 'Unexpected turn response 51' };
const storeDetails = 'failed reading store\nfatal: auth token=fixture-detail-value rejected';
const authStderr = 'fatal: cannot parse auth.json: synthetic diagnostic';
const turnReplays = [
  { name: 'recorded cyberPolicy error', error: recordedTurnErrors[0].error, reason: recordedTurnErrors[0].reason },
  { name: 'message with an earlier stderr cause', error: unknownTurn, stderr: authStderr,
    reason: 'Codex turn failed: Unexpected turn response 51; fatal: cannot parse auth.json: invalid JSON' },
  { name: 'message with recognized additionalDetails', error: { ...unknownTurn, additionalDetails: storeDetails },
    reason: 'Codex turn failed: Unexpected turn response 51; failed reading store fatal: auth … rejected' },
  { name: 'every source at once', stderr: authStderr,
    error: { ...unknownTurn, additionalDetails: storeDetails, misalignment: { errorType: 'fixture', detailedExplanation: 'Opaque text' } },
    reason: 'Codex turn failed: Unexpected turn response 51; failed reading store fatal: auth … rejected; fatal: cannot parse auth.json: invalid JSON' },
];
for (const replay of turnReplays) for (const via of ['completed', 'notification', 'retried']) {
  test(`ACP keeps every Codex turn-error source: ${replay.name}, delivered as ${via}`, async t => {
    const env = setupEnv(t, [account('codex', 'codex', 'turn-replay')],
      [{ name: 'coding', routes: [{ account: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' }] }]);
    prepareDiagnostic(join(env.root, 'config', 'switchboard', 'turn-replay'), { error: replay.error, stderr: replay.stderr, via });
    const acp = spawnAcp(env, 'coding');
    const created = await acp.request('session/new', { cwd: env.cwd, mcpServers: [] });
    await sendPrompt(acp, created.result.sessionId);
    const run = readRuns(1)[0];
    const end = readTimeline(run.run).find(event => event.type === 'attempt_end');
    for (const attempt of [run.attempts[0], end]) {
      assert.equal(attempt.outcome, 'other');
      assert.equal(attempt.reason, replay.reason);
    }
  });
}

for (const entry of diagnostics) {
  test(`ACP Codex diagnostics keep file values private: ${entry.name}`, async t => {
    const env = setupEnv(t, [account('codex', 'codex', entry.mode)],
      [{ name: 'coding', routes: [{ account: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' }] }]);
    prepareDiagnostic(join(env.root, 'config', 'switchboard', entry.mode), entry);
    const acp = spawnAcp(env, 'coding', {}, diagnosticNodeArgs);
    await acp.request('initialize', { protocolVersion: 1, clientInfo: { name: 'fixture' } });
    const created = await acp.request('session/new', { cwd: env.cwd, mcpServers: [] });
    const sessionId = created.result.sessionId;
    if (entry.method === 'thread/resume') {
      const first = await sendPrompt(acp, sessionId);
      assert.equal(first.result.stopReason, 'end_turn');
    }
    const result = await sendPrompt(acp, sessionId);
    const last = readRuns(1)[0];
    if (entry.outcome === 'accepted') {
      assert.equal(result.result.stopReason, 'end_turn');
    } else {
      assertDiagnostic(result.error.message, entry);
      assertSavedDiagnostic(last.attempts[0], readTimeline(last.run), entry);
    }
    const closed = await acp.close();
    assert.equal(closed.code, 0, closed.stderr);
    assertPrivateDiagnostic({
      ACP: closed.rawLines.join('\n') + closed.stderr,
      'runs.jsonl': readFileSync(join(env.root, 'state', 'switchboard', 'runs.jsonl'), 'utf8'),
      'ACP timeline': readFileSync(join(env.root, 'state', 'switchboard', 'timelines', `${last.run}.jsonl`), 'utf8'),
    }, entry);
  });
}

test('acp: forwards stdio and HTTP MCP to Claude for each turn and isolates sessions', async t => {
  const env = setupEnv(t, [account('c1', 'claude', 'capture-args')],
    [{ name: 'coding', routes: [{ account: 'c1', model: 'haiku', effort: null }] }]);
  const acp = spawnAcp(env);
  const init = await acp.request('initialize', { protocolVersion: 1 });
  assert.deepEqual(init.result.agentCapabilities.mcpCapabilities, { http: true, sse: false });
  const first = await acp.request('session/new', { cwd: env.cwd, mcpServers: hostMcp });
  const second = await acp.request('session/new', { cwd: env.cwd, mcpServers: [] });
  const readArgs = () => JSON.parse(readFileSync(join(env.cwd, 'claude-argv.json'), 'utf8'));
  // The launch policy hands Claude a private snapshot, so the fixture reports the map it loaded.
  const readMcp = () => JSON.parse(readFileSync(join(env.cwd, 'claude-mcp.json'), 'utf8'));

  assert.equal((await sendPrompt(acp, first.result.sessionId)).result.stopReason, 'end_turn');
  const mcp = readMcp();
  assert.doesNotMatch(JSON.stringify(readArgs()), /opaque/);
  assert.deepEqual([mcp.strictCount, mcp.mcpMode, mcp.mcpDirMode], [1, 0o600, 0o700]);
  assert.deepEqual(mcp.mcpMap, { mcpServers: {
    local: { type: 'stdio', command: 'example-mcp', args: ['--stdio'], env: stdioEnv },
    host: { type: 'http', url: hostMcp[1].url, headers: httpHeaders },
  } });

  assert.equal((await sendPrompt(acp, second.result.sessionId)).result.stopReason, 'end_turn');
  assert.deepEqual(readMcp().mcpMap, { mcpServers: {} });
  assert.equal((await sendPrompt(acp, first.result.sessionId)).result.stopReason, 'end_turn');
  assert.ok(readArgs().includes('--resume'));
  assert.deepEqual(readMcp().mcpMap, mcp.mcpMap);
});

test('acp: Claude runs only after its usage check confirms paid usage is off', async t => {
  for (const [mode, refusal] of [
    ['usage-traffic', undefined],
    ['usage-null', 'unreadable'],
    ['extra', 'overage_on'],
    ['spend', 'spend_on'],
  ]) {
    await t.test(mode, async t => {
      const env = setupEnv(t, [account('primary', 'claude', mode), account('fallback', 'codex')], [{
        name: 'operator', routes: [
          { account: 'primary', model: 'haiku', effort: 'low' },
          { account: 'fallback', model: 'gpt-6.2-sol', effort: 'xhigh' },
        ],
      }]);
      mkdirSync(join(env.root, '.claude'));
      const shared = join(env.root, '.claude', 'settings.json');
      writeFileSync(shared, JSON.stringify({ hooks: {} }), { mode: 0o600 });
      const selected = join(env.root, 'config', 'switchboard', mode);
      mkdirSync(selected, { recursive: true });
      symlinkSync(shared, join(selected, 'settings.json'));
      const acp = spawnAcp(env, 'operator', { HOME: env.root, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });
      await acp.request('initialize', { protocolVersion: 1 });
      const { result: { sessionId } } = await acp.request('session/new', { cwd: env.cwd, mcpServers: [] });
      assert.equal((await sendPrompt(acp, sessionId)).result.stopReason, 'end_turn');
      const run = readRuns(1)[0];
      assert.equal(run.platform, 'acp');
      assert.equal(run.class, 'operator');
      assert.deepEqual(run.attempts.map(a => [a.account, a.outcome, a.claudeRefusalKind]), refusal ? [
        ['primary', 'skipped', refusal],
        ['fallback', 'ok', undefined],
      ] : [['primary', 'ok', undefined]]);
      if (mode === 'usage-null') {
        assert.deepEqual(JSON.parse(run.attempts[0].claudeUsageDiagnostic), {
          rate_limits_available: true, rate_limits: null,
        });
      }
    });
  }
});

test('acp: Codex start and resume both receive MCP configuration, and unsupported agy is skipped', async t => {
  const env = setupEnv(t, [
    { id: 'a1', provider: 'agy', home: 'ok', bin: '/nonexistent/unexpected-agy', riskAccepted: true },
    account('x1', 'codex', 'mcp-capture'),
  ], [{ name: 'coding', routes: [
    { account: 'a1', model: 'gemini-test', effort: null },
    { account: 'x1', model: 'gpt-6.2-sol', effort: 'xhigh' },
  ] }, { name: 'agy-only', routes: [{ account: 'a1', model: 'gemini-test', effort: null }] },
  { name: 'codex-only', routes: [{ account: 'x1', model: 'gpt-6.2-sol', effort: 'xhigh' }] }]);
  const acp = spawnAcp(env, 'coding');
  const created = await acp.request('session/new', { cwd: env.cwd, mcpServers: [
    { ...hostMcp[0], type: 'stdio', cwd: env.cwd }, hostMcp[1],
  ] });
  for (let turn = 0; turn < 2; turn++) {
    assert.equal((await sendPrompt(acp, created.result.sessionId)).result.stopReason, 'end_turn');
    assert.deepEqual(readRuns(1)[0].attempts.map(({ provider, outcome, reason }) => [provider, outcome, reason]), [
      ['agy', 'skipped', 'host tools unsupported by this provider'],
      ['codex', 'ok', 'completed'],
    ]);
  }
  const requests = readFileSync(join(env.cwd, 'codex-mcp.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(requests.map(request => request.method), ['thread/start', 'thread/resume']);
  const graceArg = 'mcp_optional_startup_grace_ms=8000';
  for (const { params, argv } of requests) {
    assert.deepEqual(params.config, { model_reasoning_effort: 'xhigh', mcp_servers: {
      local: { command: 'example-mcp', args: ['--stdio'], cwd: env.cwd, env: stdioEnv, required: false },
      host: { url: hostMcp[1].url, http_headers: httpHeaders, required: false },
    } });
    assert.equal(argv[argv.indexOf(graceArg) - 1], '-c');
  }
  const unsupported = spawnAcp(env, 'agy-only');
  const only = await unsupported.request('session/new', { cwd: env.cwd, mcpServers: hostMcp });
  assert.match((await sendPrompt(unsupported, only.result.sessionId)).error.message, /host tools unsupported/);
  const argv = () => readFileSync(join(env.cwd, 'codex-argv.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(argv().map(args => args.includes(graceArg)), [false, true, false, true]);
  const noTools = spawnAcp(env, 'codex-only');
  const plain = await noTools.request('session/new', { cwd: env.cwd, mcpServers: [] });
  assert.equal((await sendPrompt(noTools, plain.result.sessionId)).result.stopReason, 'end_turn');
  assert.deepEqual(argv().slice(4).map(args => args.includes(graceArg)), [false, false]);
  assert.equal(readRuns(1)[0].attempts.at(-1).hostTools, undefined);
});

const hostToolNotice = 'Switchboard: continuing without host (sign-in required). Reconnect it in fixture client to use its tools again.\n\n';
const hostToolFailure = { name: 'host', cause: 'sign-in required' };

function messageChunks(acp) {
  return acp.notifications.map(msg => msg.params.update)
    .filter(update => update.sessionUpdate === 'agent_message_chunk').map(update => update.content.text);
}

for (const mode of ['mcp-startup', 'mcp-startup-late']) {
  test(`acp: Codex continues without an optional host tool (${mode})`, async t => {
    const env = setupEnv(t, [account('x1', 'codex', mode)], [{
      name: 'coding', routes: [{ account: 'x1', model: 'gpt-6.2-sol', effort: 'xhigh' }],
    }]);
    const acp = spawnAcp(env, 'coding');
    await acp.request('initialize', { protocolVersion: 1, clientInfo: { name: 'fixture client' } });
    const session = await acp.request('session/new', { cwd: env.cwd, mcpServers: hostMcp });
    assert.equal((await sendPrompt(acp, session.result.sessionId)).result.stopReason, 'end_turn');
    assert.deepEqual(messageChunks(acp), [hostToolNotice, 'ok']);

    const run = readRuns(1)[0];
    assert.equal(run.attempts.length, 1);
    assert.equal(run.attempts[0].outcome, 'ok');
    assert.deepEqual(run.attempts[0].hostTools, { forwarded: ['local', 'host'], unavailable: [hostToolFailure] });
    const timeline = readTimeline(run.run);
    const start = timeline.find(event => event.type === 'attempt_start');
    const warnings = timeline.filter(event => event.type === 'host_tool_unavailable');
    assert.deepEqual(warnings.map(({ t, ...event }) => event), [{
      type: 'host_tool_unavailable', attempt: start.attempt, ...hostToolFailure, required: false,
    }]);
    assert.ok(timeline.indexOf(warnings[0]) < timeline.findIndex(event => event.type === 'text'));
    assert.ok(!timeline.some(event => event.type === 'error'));
    const artifacts = JSON.stringify({ updates: acp.notifications, run, timeline });
    assert.ok(!artifacts.includes(headerValue) && !artifacts.includes(JSON.stringify(envValue).slice(1, -1)));
    assert.doesNotMatch(artifacts, /codex mcp login/);
  });
}

for (const name of ['host', '*']) {
  test(`acp: requiring host tools with "${name}" prevents starting a turn on either Codex route`, async t => {
    const env = setupEnv(t, ['x1', 'backup'].map(id => account(id, 'codex', 'mcp-startup')), [{
      name: 'coding', requiredHostTools: [name], routes: ['x1', 'backup']
        .map(account => ({ account, model: 'gpt-6.2-sol', effort: 'xhigh' })),
    }]);
    const acp = spawnAcp(env, 'coding');
    const session = await acp.request('session/new', { cwd: env.cwd, mcpServers: hostMcp });
    const response = await sendPrompt(acp, session.result.sessionId);
    assert.equal(response.error?.code, -32000, JSON.stringify(response));
    assert.match(response.error.message, /Host MCP server "host"/);
    assert.ok(!messageChunks(acp).some(text => text.includes('continuing without')));
    const run = readRuns(1)[0];
    assert.deepEqual(run.attempts.map(attempt => [attempt.account, attempt.outcome, attempt.sideEffects]), [
      ['x1', 'outage', 'none'],
      ['backup', 'outage', 'none'],
    ]);
    assert.deepEqual(run.attempts[0].hostTools, {
      forwarded: ['local', 'host'], unavailable: [{ ...hostToolFailure, required: true }],
    });
    assert.equal(readTimeline(run.run).filter(event => event.type === 'host_tool_unavailable').length, 2);
    assert.ok(!existsSync(join(env.cwd, 'codex-turn')));
  });
}

const mcpStartError = diagnostics.find(entry => entry.name === 'T required http MCP answers 401').error;
const mcpResumeError = JSON.parse(readFileSync(
  new URL('./fixtures/codex-0.173.0-mcp-resume-error.json', import.meta.url), 'utf8',
));
const mcpAuthFailures = {
  'thread/start': { error: mcpStartError, recordedName: 'github' },
  'thread/resume': { error: mcpResumeError, recordedName: 'local-mcp-fixture' },
};
const longMcpName = 'a'.repeat(121);

for (const [method, name] of [
  ['thread/start', 'github'],
  ['thread/start', longMcpName],
  ['thread/resume', 'local-mcp-fixture'],
  ['thread/resume', longMcpName],
]) {
  test(`acp: Codex ${method} names the required MCP server (${name.length} characters) and preserves the RPC code`, async t => {
    const env = setupEnv(t, [
      { id: 'a1', provider: 'agy', home: 'ok', bin: '/nonexistent/unexpected-agy', riskAccepted: true },
      account('x1', 'codex', 'diagnostic-replay'),
    ], [{ name: 'coding', requiredHostTools: ['*'], routes: [
      { account: 'a1', model: 'gemini-test', effort: null },
      { account: 'x1', model: 'gpt-6.2-sol', effort: 'xhigh' },
    ] }]);
    const { error, recordedName } = mcpAuthFailures[method];
    const secret = 'opaque-fixture-header-value';
    // The long-name cases also verify that opaque upstream text cannot change the outage reason.
    const message = name === recordedName ? error.message
      : error.message.replace(`${recordedName}: `, `${name}: `) + `; Selected model is at capacity: ${secret}`;
    prepareDiagnostic(join(env.root, 'config', 'switchboard', 'diagnostic-replay'), {
      method, error: { ...error, message },
    });
    const acp = spawnAcp(env, 'coding');
    await acp.request('initialize', { protocolVersion: 1, clientInfo: { name: 'fixture client' } });
    const created = await acp.request('session/new', { cwd: env.cwd, mcpServers: [hostMcp[0], {
      ...hostMcp[1], name,
      headers: [...hostMcp[1].headers, { name: 'X-Option', value: '0' }, { name: 'X-Private', value: secret }],
    }] });
    const session = created.result.sessionId;
    if (method === 'thread/resume') assert.equal((await sendPrompt(acp, session)).result.stopReason, 'end_turn');
    const response = await sendPrompt(acp, session);
    assert.equal(response.error?.code, -32000, JSON.stringify(response));
    const expected = `Codex ${method} failed (JSON-RPC -32603): Host MCP server "${name}" — Auth required. Reconnect this server in the ACP host and retry.`;
    assert.deepEqual(response.error.message.split('\n'), [
      'agy/a1/gemini-test — host tools unsupported by this provider',
      `codex/x1/gpt-6.2-sol — ${expected}`,
    ]);
    const run = readRuns(1)[0];
    const timeline = readTimeline(run.run);
    assert.deepEqual(run.attempts.map(({ outcome }) => outcome), ['skipped', 'outage']);
    assert.equal(run.attempts[1].reason, expected);
    const failure = { name, cause: 'sign-in required', required: true };
    assert.deepEqual(run.attempts[1].hostTools, { forwarded: ['local', name], unavailable: [failure] });
    assert.deepEqual(timeline.filter(event => event.type === 'host_tool_unavailable').map(({ t, ...event }) => event),
      [{ type: 'host_tool_unavailable', attempt: 1, ...failure }]);
    assert.ok(!messageChunks(acp).some(text => text.includes('continuing without')));
    const doctor = JSON.parse(execFileSync(process.execPath, [cli, 'doctor', '--json'], { encoding: 'utf8' }));
    assert.deepEqual(doctor.hostTools, [{ ...failure, host: 'fixture client', lastFailed: run.attempts[1].ended, run: run.run }]);
    assert.equal(timeline.find(event => event.type === 'attempt_end' && event.attempt === 1).reason, expected);
    assert.ok(timeline.find(event => event.type === 'run_end').result.includes(expected));
    for (const artifact of [JSON.stringify(response), JSON.stringify(run), JSON.stringify(timeline)]) {
      assert.ok(!artifact.includes(secret));
    }
  });
}

function prepareGoAuth(env, mode) {
  const auth = join(env.root, 'config', 'switchboard', mode, 'data', 'opencode');
  mkdirSync(auth, { recursive: true });
  writeFileSync(join(auth, 'auth.json'),
    JSON.stringify({ 'opencode-go': { type: 'api', key: 'oc_sk_fixture_test_key_00000001' } }), { mode: 0o600 });
}

for (const major of [1, 2]) {
  test(`acp: OpenCode Go v${major} receives MCP config with its subscription restriction`, async t => {
    const mode = major === 1 ? 'go-mcp-capture' : 'go-v2-mcp-capture';
    const env = setupEnv(t, [{ ...account('g1', 'opencode-go', mode), overageOffConfirmed: true }],
      [{ name: 'coding', routes: [{ account: 'g1', model: 'opencode-go/deepseek-v4.1-flash', effort: 'max' }] }]);
    prepareGoAuth(env, mode);
    const acp = spawnAcp(env, 'coding', {}, ['--import', goUsageStub]);
    const created = await acp.request('session/new', { cwd: env.cwd, mcpServers: hostMcp });
    const turn = await sendPrompt(acp, created.result.sessionId, 'start here');
    assert.equal(turn.result?.stopReason, 'end_turn', JSON.stringify(turn.error));
    const configs = readFileSync(join(env.cwd, 'go-mcp.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    const state = major === 1 ? { enabled: true } : { codemode: false };
    const servers = {
      local: { type: 'local', command: ['example-mcp', '--stdio'], environment: stdioEnv, ...state },
      host: { type: 'remote', url: hostMcp[1].url, headers: httpHeaders, oauth: false, ...state },
    };
    if (major === 1) {
      assert.deepEqual(configs, [{ enabled_providers: ['opencode-go'], mcp: servers }]);
    } else {
      assert.deepEqual(configs, Object.entries(servers).map(([name, config]) => ({ name, config })));
    }
  });
}

function spawnResearchAcp(t, mode, requiredHostTools) {
  const env = setupEnv(t, [
    { ...account('go', 'opencode-go', mode), overageOffConfirmed: true },
    account('codex', 'codex'),
  ], [{ name: 'research', requiredHostTools, routes: [
    { account: 'go', model: 'opencode-go/deepseek-v4.1-flash', effort: 'max' },
    { account: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' },
  ] }]);
  prepareGoAuth(env, mode);
  return { env, acp: spawnAcp(env, 'research', {}, ['--import', goUsageStub]) };
}

test('acp: research falls back from OpenCode Go to Codex when a required host MCP server fails to start', async t => {
  const { env, acp } = spawnResearchAcp(t, 'go-v2-mcp-failed', ['sentry']);
  const session = await acp.request('session/new', { cwd: env.cwd, mcpServers: [hostMcp[0], { ...hostMcp[1], name: 'sentry' }] });
  const response = await sendPrompt(acp, session.result.sessionId, 'start here');
  assert.equal(response.result?.stopReason, 'end_turn', JSON.stringify(response.error));
  assert.ok(messageChunks(acp).includes('ok'));

  const run = readRuns(1)[0];
  const reason = 'OpenCode Go could not connect host MCP server "sentry" (failed to start)';
  assert.equal(run.outcome, 'ok');
  assert.deepEqual(run.attempts.map(attempt => [attempt.provider, attempt.outcome, attempt.reason, attempt.sideEffects]), [
    ['opencode-go', 'outage', reason, 'none'],
    ['codex', 'ok', 'completed', 'none'],
  ]);
  const timeline = readTimeline(run.run);
  const failover = timeline.find(event => event.type === 'failover');
  assert.deepEqual([failover.from, failover.to, failover.reason], ['go', 'codex', reason]);
  assert.doesNotMatch(JSON.stringify({ run, timeline }), /fixture-private-startup-error/);
});

test('acp: research stops for review when OpenCode Go disconnects after a host MCP tool runs', async t => {
  const { env, acp } = spawnResearchAcp(t, 'go-v2-mcp-disconnect');
  const session = await acp.request('session/new', { cwd: env.cwd, mcpServers: [{ ...hostMcp[1], name: 'sentry' }] });
  const response = await sendPrompt(acp, session.result.sessionId, 'start here');
  assert.match(response.error?.message ?? '', /stopped this run for review/);

  const run = readRuns(1)[0];
  assert.equal(run.outcome, 'review');
  assert.deepEqual(run.attempts.map(attempt => [attempt.provider, attempt.outcome, attempt.sideEffects]), [
    ['opencode-go', 'outage', 'uncertain'],
  ]);
  const timeline = readTimeline(run.run);
  assert.ok(timeline.some(event => event.type === 'tool' && event.name === 'mcp__sentry__write_note'));
  assert.ok(timeline.some(event => event.type === 'tool_end' && event.status === 'ok'));
  assert.ok(!existsSync(join(env.cwd, 'codex-turn')));
});

test('acp: rejects invalid MCP and redacts arbitrary header and env values from run records', async t => {
  const env = setupEnv(t, [account('c1', 'claude', 'mcp-echo')],
    [{ name: 'coding', routes: [{ account: 'c1', model: 'haiku', effort: null }] }]);
  const acp = spawnAcp(env, 'coding');
  for (const mcpServers of [{}, [...hostMcp, hostMcp[1]], [{ ...hostMcp[1], type: 'sse' }],
    [{ ...hostMcp[1], headers: [{ name: 'Authorization', value: headerValue + '\r\nX-Evil: injected' }] }]]) {
    const invalid = await acp.request('session/new', { cwd: env.cwd, mcpServers });
    assert.equal(invalid.error.code, -32602);
    assert.doesNotMatch(invalid.error.message, /fixture-opaque/);
  }
  const created = await acp.request('session/new', { cwd: env.cwd, mcpServers: hostMcp });
  const turn = await sendPrompt(acp, created.result.sessionId);
  assert.equal(turn.result?.stopReason, 'end_turn', JSON.stringify(turn.error));
  const run = readRuns(1)[0];
  const timeline = readTimeline(run.run);
  assert.ok(timeline.some(event => event.type === 'tool' && event.name === 'mcp__host__list'));
  assert.ok(timeline.some(event => event.type === 'tool_end' && event.status === 'ok'));
  const logOutput = execFileSync(process.execPath, [cli, 'log', '--last', '1', '--json'], { encoding: 'utf8' });
  for (const persisted of [readFileSync(join(env.root, 'state', 'switchboard', 'runs.jsonl'), 'utf8'),
    JSON.stringify(timeline), logOutput]) {
    for (const secret of ['fixture-opaque-auth', 'fixture-opaque-header', 'opaque']) {
      assert.equal(persisted.includes(secret), false);
    }
  }
  assert.match(JSON.stringify(timeline), /\[redacted\]/);
});

test('acp: initialize, authenticate, session/new, session/prompt, and run log origin', async t => {
  const env = setupEnv(
    t,
    [account('c1', 'claude', 'ok')],
    [{ name: 'coding', routes: [{ account: 'c1', model: 'haiku', effort: null }] }],
  );
  const acp = spawnAcp(env, 'coding');

  const init = await acp.request('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'openbot', title: 'OpenBot', version: '0.1.0' },
  });
  assert.equal(init.result.protocolVersion, 1);
  assert.equal(init.result.agentCapabilities.loadSession, false);
  assert.deepEqual(init.result.authMethods, []);
  assert.equal(init.result.agentInfo.name, 'switchboard');

  const auth = await acp.request('authenticate', {});
  assert.deepEqual(auth.result, {});

  const created = await acp.request('session/new', { cwd: env.cwd, mcpServers: [] });
  assert.match(created.result.sessionId, /^sb_/);

  const beforeUpdates = acp.notifications.length;
  const prompt = await acp.request('session/prompt', {
    sessionId: created.result.sessionId,
    prompt: [
      { type: 'text', text: 'hi' },
      { type: 'image', data: 'ignored' },
      { type: 'resource_link', name: 'spec', uri: 'file:///example' },
    ],
  });
  assert.equal(prompt.result.stopReason, 'end_turn');

  const updates = acp.notifications.slice(beforeUpdates);
  const chunks = updates.filter(u => u.method === 'session/update' && u.params.update.sessionUpdate === 'agent_message_chunk');
  assert.ok(chunks.length >= 1);
  assert.ok(chunks.some(c => c.params.update.content.text.includes('ok')));

  const latest = readRuns(1)[0];
  assert.equal(latest.platform, 'acp');
  assert.equal(latest.origin?.agentName, 'OpenBot');
  assert.equal(latest.outcome, 'ok');

  const done = await acp.close();
  assert.equal(done.code, 0);
  assert.ok(done.rawLines.length >= 4);
  for (const line of done.rawLines) assert.equal(JSON.parse(line).jsonrpc, '2.0');
});

test('acp: falls back to clientInfo.name when title is absent and resumes on second prompt', async t => {
  const env = setupEnv(
    t,
    [account('c1', 'claude', 'capture-args')],
    [{ name: 'coding', routes: [{ account: 'c1', model: 'haiku', effort: null }] }],
  );
  const acp = spawnAcp(env, 'coding');

  await acp.request('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'orca' },
  });
  const created = await acp.request('session/new', { cwd: env.cwd, mcpServers: [] });

  const first = await acp.request('session/prompt', {
    sessionId: created.result.sessionId,
    prompt: [{ type: 'text', text: 'turn one' }],
  });
  assert.equal(first.result.stopReason, 'end_turn');
  const argv1 = JSON.parse(readFileSync(join(env.cwd, 'claude-argv.json'), 'utf8'));
  assert.equal(argv1.includes('--resume'), false);

  const second = await acp.request('session/prompt', {
    sessionId: created.result.sessionId,
    prompt: [{ type: 'text', text: 'turn two' }],
  });
  assert.equal(second.result.stopReason, 'end_turn');
  const argv2 = JSON.parse(readFileSync(join(env.cwd, 'claude-argv.json'), 'utf8'));
  const resumeIdx = argv2.indexOf('--resume');
  assert.ok(resumeIdx >= 0);
  assert.equal(argv2[resumeIdx + 1], 'claude-provider-session');

  const latest = readRuns(1)[0];
  assert.equal(latest.platform, 'acp');
  assert.equal(latest.origin?.agentName, 'orca');

  assert.equal((await acp.close()).code, 0);
});

for (const cancel of [true, false]) {
  test(`acp: Claude retry wait ${cancel ? 'cancels without a second probe' : 'recovers after three seconds'}`, async t => {
    const env = setupEnv(t, [account('first', 'claude', 'policy-ok'), account('backup', 'claude', 'marker')],
      [{ name: 'coding', routes: ['first', 'backup'].map(account => ({ account, model: 'haiku', effort: 'low' })) }]);
    const home = join(env.root, 'config', 'switchboard', 'policy-ok');
    const temp = join(env.root, 'tmp');
    mkdirSync(home, { recursive: true });
    mkdirSync(temp);
    const recovery = join(home, 'usage-recovery');
    const reads = join(home, 'usage-reads');
    writeFileSync(recovery, 'no-allowance');
    const acp = spawnAcp(env, 'coding', { TMPDIR: temp });
    await acp.request('initialize', { protocolVersion: 1 });
    const { result: { sessionId } } = await acp.request('session/new', { cwd: env.cwd, mcpServers: [] });
    const start = performance.now();
    const turn = sendPrompt(acp, sessionId);
    // Wait for the failed probe's private directory to be removed before cancelling.
    while (!existsSync(reads) || readdirSync(temp).some(name => name.startsWith('switchboard-claude-'))) {
      assert.ok(performance.now() - start < 10_000, 'first probe did not finish');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    writeFileSync(recovery, '80');
    const stop = performance.now();
    if (cancel) acp.notify('session/cancel', { sessionId });
    const response = await turn;
    assert.equal(response.result.stopReason, cancel ? 'cancelled' : 'end_turn');
    assert.equal((await acp.close()).code, 0);
    assert.deepEqual(readRuns(1)[0].attempts.map(a => a.account), ['first']);
    assert.equal(readFileSync(reads, 'utf8'), 'read\n'.repeat(cancel ? 1 : 3));
    assert.equal(existsSync(join(home, 'usage-sent-a-turn')), !cancel);
    if (cancel) {
      assert.equal(readFileSync(join(home, 'launches'), 'utf8').trim().split('\n').length, 3);
      assert.ok(performance.now() - stop < 2_000, 'cancellation waited for the retry timer');
    } else {
      assert.ok(performance.now() - start >= 3_000, 'normal retry skipped the pause');
    }
  });
}

test('acp: session/cancel during active prompt returns cancelled and rejects concurrent prompt', async t => {
  const env = setupEnv(
    t,
    [account('x1', 'codex', 'ok')],
    [{ name: 'coding', routes: [{ account: 'x1', model: 'gpt-6.2-sol', effort: null }] }],
  );
  const gate = join(env.root, 'gate');
  mkdirSync(gate);
  const acp = spawnAcp(env, 'coding', { MULTICA_TEST_GATE: gate });

  await acp.request('initialize', { protocolVersion: 1, clientInfo: { name: 'test-host' } });
  const created = await acp.request('session/new', { cwd: env.cwd, mcpServers: [] });
  const sessionId = created.result.sessionId;

  const runningPrompt = acp.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'wait' }],
  });

  const deadline = Date.now() + 10_000;
  while (!existsSync(join(gate, 'provider.json'))) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for gated provider start');
    await new Promise(r => setTimeout(r, 15));
  }

  const concurrent = await acp.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'second' }],
  });
  assert.equal(concurrent.error.code, -32000);
  assert.equal(concurrent.error.message, 'A prompt is already running in this session');

  acp.notify('session/cancel', { sessionId });
  writeFileSync(join(gate, 'release'), '');

  const cancelled = await runningPrompt;
  assert.equal(cancelled.result.stopReason, 'cancelled');
  assert.equal((await acp.close()).code, 0);
});

test('acp: error handling for unknown session, unknown method, invalid cwd, empty prompt, and parse error', async t => {
  const env = setupEnv(
    t,
    [account('c1', 'claude', 'ok')],
    [{ name: 'coding', routes: [{ account: 'c1', model: 'haiku', effort: null }] }],
  );
  const acp = spawnAcp(env, 'coding');

  await acp.request('initialize', { protocolVersion: 1 });

  const badCwd = await acp.request('session/new', { cwd: 'relative/path', mcpServers: [] });
  assert.equal(badCwd.error.code, -32602);

  const missingSession = await acp.request('session/prompt', {
    sessionId: 'sb_missing',
    prompt: [{ type: 'text', text: 'hello' }],
  });
  assert.equal(missingSession.error.code, -32602);

  const created = await acp.request('session/new', { cwd: env.cwd, mcpServers: [] });
  const emptyPrompt = await acp.request('session/prompt', {
    sessionId: created.result.sessionId,
    prompt: [{ type: 'image', data: 'only-image' }],
  });
  assert.equal(emptyPrompt.error.code, -32602);

  const unknownMethod = await acp.request('session/load', { sessionId: created.result.sessionId });
  assert.equal(unknownMethod.error.code, -32601);

  acp.notify('notifications/unknown', {});
  acp.sendRaw('{not valid json');
  const parseErrLine = await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('Timed out waiting for parse error')), 5000);
    const check = () => {
      const match = acp.rawLines.find(line => {
        const msg = JSON.parse(line);
        return msg.error?.code === -32700;
      });
      if (match) {
        clearTimeout(deadline);
        resolve(JSON.parse(match));
      } else {
        setTimeout(check, 20);
      }
    };
    check();
  });
  assert.equal(parseErrLine.id, null);
  assert.equal(parseErrLine.error.code, -32700);

  assert.equal((await acp.close()).code, 0);
});

test('acp: unknown class at startup exits 1 with empty stdout', async t => {
  const env = setupEnv(
    t,
    [account('c1', 'claude', 'ok')],
    [{ name: 'coding', routes: [{ account: 'c1', model: 'haiku', effort: null }] }],
  );
  const child = spawn(process.execPath, [cli, 'acp', 'nosuchclass'], {
    cwd: env.cwd,
    timeout: 10_000,
    env: { ...process.env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.end();
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', exitCode => resolve(exitCode));
  });
  assert.equal(code, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /Unknown Switchboard class: nosuchclass/);
});

test('acp: redacts secrets split across streamed text deltas and tool updates', async t => {
  const env = setupEnv(
    t,
    [account('x1', 'codex', 'split-secret'), account('x2', 'codex', 'tools')],
    [
      { name: 'secret-test', routes: [{ account: 'x1', model: 'gpt-6.2-sol', effort: null }] },
      { name: 'tool-test', routes: [{ account: 'x2', model: 'gpt-6.2-sol', effort: null }] },
    ],
  );

  const acp1 = spawnAcp(env, 'secret-test');
  await acp1.request('initialize', { protocolVersion: 1, clientInfo: { title: 'RedactionHost' } });
  const s1 = await acp1.request('session/new', { cwd: env.cwd, mcpServers: [] });
  const r1 = await acp1.request('session/prompt', {
    sessionId: s1.result.sessionId,
    prompt: [{ type: 'text', text: 'stream secret' }],
  });
  assert.equal(r1.result.stopReason, 'end_turn');
  const done1 = await acp1.close();
  assert.equal(done1.code, 0);

  const rawOutput1 = done1.rawLines.join('\n');
  assert.doesNotMatch(rawOutput1, /fixture-secret-value-12345/);
  assert.doesNotMatch(rawOutput1, /sk_live_1234567890abcdef/);
  const chunkText = acp1.notifications
    .filter(n => n.params?.update?.sessionUpdate === 'agent_message_chunk')
    .map(n => n.params.update.content.text)
    .join('');
  assert.match(chunkText, /\[redacted\]/);

  const acp2 = spawnAcp(env, 'tool-test');
  await acp2.request('initialize', { protocolVersion: 1, clientInfo: { title: 'ToolHost' } });
  const s2 = await acp2.request('session/new', { cwd: env.cwd, mcpServers: [] });
  const r2 = await acp2.request('session/prompt', {
    sessionId: s2.result.sessionId,
    prompt: [{ type: 'text', text: 'run tools' }],
  });
  assert.equal(r2.result.stopReason, 'end_turn');
  const toolCalls = acp2.notifications.filter(n => n.params?.update?.sessionUpdate === 'tool_call');
  const toolUpdates = acp2.notifications.filter(n => n.params?.update?.sessionUpdate === 'tool_call_update');
  assert.ok(toolCalls.length >= 1);
  assert.ok(toolUpdates.some(u => u.params.update.status === 'completed'));
  assert.ok(toolUpdates.some(u => u.params.update.status === 'failed'));
  const done2 = await acp2.close();
  assert.equal(done2.code, 0);
  for (const line of done2.rawLines) assert.equal(JSON.parse(line).jsonrpc, '2.0');
});

test('acp (no class): lists classes in session/new, prefers coding as default, and falls back to first class', async t => {
  const env = setupEnv(
    t,
    [account('c1', 'claude', 'ok'), account('x1', 'codex', 'ok')],
    [
      { name: 'fast', routes: [{ account: 'c1', model: 'haiku', effort: 'low' }] },
      { name: 'coding', routes: [{ account: 'c1', model: 'haiku', effort: 'high' }, { account: 'x1', model: 'gpt-6.2-sol', effort: null }] },
      { name: 'review', routes: [{ account: 'x1', model: 'gpt-6.2-sol', effort: null }] },
    ],
  );
  const acp = spawnAcp(env);
  await acp.request('initialize', { protocolVersion: 1, clientInfo: { title: 'OpenBot' } });

  const created = await acp.request('session/new', { cwd: env.cwd, mcpServers: [] });
  assert.match(created.result.sessionId, /^sb_/);
  assert.equal(created.result.models.currentModelId, 'coding');
  assert.deepEqual(created.result.models.availableModels, [
    { modelId: 'fast', name: 'fast', description: 'haiku (low)', _meta: { supportsReasoningEffort: false } },
    { modelId: 'coding', name: 'coding', description: 'haiku (high), +1 fallback', _meta: { supportsReasoningEffort: false } },
    { modelId: 'review', name: 'review', description: 'gpt-6.2-sol', _meta: { supportsReasoningEffort: false } },
  ]);
  assert.deepEqual(created.result.configOptions, [
    {
      id: 'model',
      name: 'Model',
      description: 'Switchboard model class',
      category: 'model',
      type: 'select',
      currentValue: 'coding',
      options: [
        { value: 'fast', name: 'fast', description: 'haiku (low)' },
        { value: 'coding', name: 'coding', description: 'haiku (high), +1 fallback' },
        { value: 'review', name: 'review', description: 'gpt-6.2-sol' },
      ],
    },
  ]);

  const prompt = await acp.request('session/prompt', {
    sessionId: created.result.sessionId,
    prompt: [{ type: 'text', text: 'default class check' }],
  });
  assert.equal(prompt.result.stopReason, 'end_turn');
  assert.equal(readRuns(1)[0].class, 'coding');
  assert.equal((await acp.close()).code, 0);

  const envNoCoding = setupEnv(
    t,
    [account('c1', 'claude', 'ok')],
    [
      { name: 'review', routes: [{ account: 'c1', model: 'haiku', effort: null }] },
      { name: 'fast', routes: [{ account: 'c1', model: 'haiku', effort: 'low' }] },
    ],
  );
  const acp2 = spawnAcp(envNoCoding);
  await acp2.request('initialize', { protocolVersion: 1, clientInfo: { name: 'zed' } });
  const created2 = await acp2.request('session/new', { cwd: envNoCoding.cwd, mcpServers: [] });
  assert.equal(created2.result.models.currentModelId, 'review');
  assert.equal(created2.result.configOptions[0].currentValue, 'review');
  assert.equal((await acp2.close()).code, 0);
});

test('acp (no class): switches classes via session/set_config_option and session/set_model', async t => {
  const env = setupEnv(
    t,
    [account('c1', 'claude', 'ok'), account('x1', 'codex', 'ok')],
    [
      { name: 'coding', routes: [{ account: 'c1', model: 'haiku', effort: 'high' }] },
      { name: 'fast', routes: [{ account: 'c1', model: 'haiku', effort: 'low' }] },
      { name: 'review', routes: [{ account: 'x1', model: 'gpt-6.2-sol', effort: null }] },
    ],
  );
  const acp = spawnAcp(env);
  await acp.request('initialize', { protocolVersion: 1, clientInfo: { title: 'OpenBot' } });
  const created = await acp.request('session/new', { cwd: env.cwd, mcpServers: [] });
  const sessionId = created.result.sessionId;

  const p1 = await acp.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'first' }],
  });
  assert.equal(p1.result.stopReason, 'end_turn');
  assert.equal(readRuns(1)[0].class, 'coding');

  const setOpt = await acp.request('session/set_config_option', {
    sessionId,
    configId: 'model',
    value: 'fast',
  });
  assert.equal(setOpt.result.configOptions[0].currentValue, 'fast');

  const p2 = await acp.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'second' }],
  });
  assert.equal(p2.result.stopReason, 'end_turn');
  assert.equal(readRuns(1)[0].class, 'fast');

  const setModel = await acp.request('session/set_model', {
    sessionId,
    modelId: 'review',
  });
  assert.deepEqual(setModel.result, {});

  const p3 = await acp.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'third' }],
  });
  assert.equal(p3.result.stopReason, 'end_turn');
  assert.equal(readRuns(1)[0].class, 'review');

  assert.equal((await acp.close()).code, 0);
});

test('acp: rejects unknown class/config option, empty config, and fixed-class changes', async t => {
  const env = setupEnv(
    t,
    [account('c1', 'claude', 'ok')],
    [
      { name: 'coding', routes: [{ account: 'c1', model: 'haiku', effort: null }] },
      { name: 'fast', routes: [{ account: 'c1', model: 'haiku', effort: 'low' }] },
    ],
  );
  const acp = spawnAcp(env);
  await acp.request('initialize', { protocolVersion: 1 });
  const created = await acp.request('session/new', { cwd: env.cwd, mcpServers: [] });
  const sessionId = created.result.sessionId;

  const badOptVal = await acp.request('session/set_config_option', {
    sessionId,
    configId: 'model',
    value: 'nosuchclass',
  });
  assert.equal(badOptVal.error.code, -32602);
  assert.match(badOptVal.error.message, /Unknown Switchboard class: nosuchclass/);

  const badModel = await acp.request('session/set_model', {
    sessionId,
    modelId: 'nosuchclass',
  });
  assert.equal(badModel.error.code, -32602);
  assert.match(badModel.error.message, /Unknown Switchboard class: nosuchclass/);

  const badConfigId = await acp.request('session/set_config_option', {
    sessionId,
    configId: 'thought_level',
    value: 'high',
  });
  assert.equal(badConfigId.error.code, -32602);

  // Unknown class switch must leave the active session class unchanged.
  const promptAfterBad = await acp.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'still coding' }],
  });
  assert.equal(promptAfterBad.result.stopReason, 'end_turn');
  assert.equal(readRuns(1)[0].class, 'coding');
  assert.equal((await acp.close()).code, 0);

  // Legacy fixed-class mode omits models/configOptions and rejects switching to other classes.
  const legacy = spawnAcp(env, 'coding');
  await legacy.request('initialize', { protocolVersion: 1 });
  const legacyCreated = await legacy.request('session/new', { cwd: env.cwd, mcpServers: [] });
  assert.equal(legacyCreated.result.models, undefined);
  assert.equal(legacyCreated.result.configOptions, undefined);

  const sameFixed = await legacy.request('session/set_model', {
    sessionId: legacyCreated.result.sessionId,
    modelId: 'coding',
  });
  assert.deepEqual(sameFixed.result, {});

  const diffFixedModel = await legacy.request('session/set_model', {
    sessionId: legacyCreated.result.sessionId,
    modelId: 'fast',
  });
  assert.equal(diffFixedModel.error.code, -32602);
  assert.match(diffFixedModel.error.message, /Session class is fixed to coding/);

  const diffFixedOpt = await legacy.request('session/set_config_option', {
    sessionId: legacyCreated.result.sessionId,
    configId: 'model',
    value: 'fast',
  });
  assert.equal(diffFixedOpt.error.code, -32602);
  assert.match(diffFixedOpt.error.message, /Session class is fixed to coding/);
  assert.equal((await legacy.close()).code, 0);

  // Missing config at startup exits 1 with empty stdout.
  const noConfigEnv = setupEnv(t, [account('c1', 'claude', 'ok')], undefined);
  const child = spawn(process.execPath, [cli, 'acp'], {
    cwd: noConfigEnv.cwd,
    timeout: 10_000,
    env: { ...process.env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.end();
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', exitCode => resolve(exitCode));
  });
  assert.equal(code, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /No Switchboard classes configured/);
});

test('acp (no class): reflects added and removed classes on the next session', async t => {
  const accounts = [account('c1', 'claude', 'ok')];
  const env = setupEnv(
    t,
    accounts,
    [
      { name: 'coding', routes: [{ account: 'c1', model: 'haiku', effort: null }] },
      { name: 'fast', routes: [{ account: 'c1', model: 'haiku', effort: 'low' }] },
    ],
  );
  const acp = spawnAcp(env);
  await acp.request('initialize', { protocolVersion: 1 });

  const s1 = await acp.request('session/new', { cwd: env.cwd, mcpServers: [] });
  assert.deepEqual(
    s1.result.models.availableModels.map(m => m.modelId),
    ['coding', 'fast'],
  );

  saveConfig({
    version: 1,
    accounts,
    classes: [
      { name: 'coding', routes: [{ account: 'c1', model: 'haiku', effort: null }] },
      { name: 'planning', routes: [{ account: 'c1', model: 'haiku', effort: 'high' }] },
    ],
  });

  const s2 = await acp.request('session/new', { cwd: env.cwd, mcpServers: [] });
  assert.deepEqual(
    s2.result.models.availableModels.map(m => m.modelId),
    ['coding', 'planning'],
  );
  assert.deepEqual(
    s2.result.configOptions[0].options.map(o => o.value),
    ['coding', 'planning'],
  );

  const okSwitch = await acp.request('session/set_config_option', {
    sessionId: s2.result.sessionId,
    configId: 'model',
    value: 'planning',
  });
  assert.equal(okSwitch.result.configOptions[0].currentValue, 'planning');

  const removedSwitch = await acp.request('session/set_model', {
    sessionId: s2.result.sessionId,
    modelId: 'fast',
  });
  assert.equal(removedSwitch.error.code, -32602);
  assert.match(removedSwitch.error.message, /Unknown Switchboard class: fast/);

  assert.equal((await acp.close()).code, 0);
});

test('acp: Adaptive Thinking keeps two jobs from one ACP host apart by local run ID, with no inferred task, agent or issue', async t => {
  const { adaptiveConfig, requestedEfforts, seedTrial, firstPass } = await import('./adaptive-fixtures.mjs');
  const { readAdaptive, recordEvidence, evidenceFor, adaptiveView } = await import('../dist/adaptive-state.js');
  const { accounts, classes } = adaptiveConfig();
  const env = setupEnv(t, accounts, classes);
  // An open trial with no pairs yet, so both ACP jobs land in the first pair of their own group.
  seedTrial(join(env.root, 'state'), { pairs: 0, closed: false });
  // Host-style variables in the environment must not become a task, agent or issue for ACP jobs.
  const acp = spawnAcp(env, 'coding', {
    MULTICA_TASK_ID: 'task-from-env', MULTICA_AGENT_ID: 'agent-from-env', MULTICA_AGENT_NAME: 'Agent From Env',
  }, ['--import', goUsageStub, '--import', new URL('./adaptive-fixtures.mjs', import.meta.url).href]);
  await acp.request('initialize', { protocolVersion: 1, clientInfo: { name: 'openbot', title: 'OpenBot' } });

  const sessions = [];
  for (const text of ['first job', 'second job']) {
    const created = await acp.request('session/new', { cwd: env.cwd, mcpServers: [] });
    const reply = await sendPrompt(acp, created.result.sessionId, text);
    assert.equal(reply.result?.stopReason, 'end_turn', JSON.stringify(reply.error));
    sessions.push(created.result.sessionId);
  }
  assert.notEqual(sessions[0], sessions[1]);

  const [second, first] = readRuns(2);
  assert.notEqual(first.run, second.run, 'each job has its own local run ID');
  for (const run of [first, second]) {
    assert.equal(run.platform, 'acp');
    assert.deepEqual(run.origin, { agentName: 'OpenBot' }, 'only the host name is recorded');
    assert.equal(run.attempts[0].adaptive.kind, 'trial');
    assert.equal(run.attempts[0].adaptive.root, undefined, 'neither job is treated as a rerun of the other');
  }

  const [pair, ...others] = readAdaptive().classes.coding.trial.pairs;
  assert.equal(others.length, 0);
  assert.equal(pair.group, 'acp||small', 'grouped by platform and size only, with no agent ID');
  assert.deepEqual(pair.runs, [first.run, second.run]);
  assert.deepEqual(pair.tasks, [null, null], 'no task key is inferred');
  assert.deepEqual([first, second].map(run => run.attempts[0].adaptive.slot), [0, 1]);
  assert.deepEqual([first, second].map(run => run.attempts[0].adaptive.level), pair.order);
  assert.deepEqual(requestedEfforts(env.cwd), pair.order, 'each job ran once, at its own level');

  // A follow-up turn in the first session resumes it, so it stays out of the trial.
  const followUp = await sendPrompt(acp, sessions[0], 'follow-up');
  assert.equal(followUp.result?.stopReason, 'end_turn');
  const resumed = readRuns(1)[0];
  assert.notEqual(resumed.run, first.run);
  assert.equal(resumed.attempts[0].adaptive, undefined);
  assert.equal(readAdaptive().classes.coding.trial.pairs.flatMap(entry => entry.runs).length, 2);
  assert.equal(requestedEfforts(env.cwd).length, 3);
  assert.equal((await acp.close()).code, 0);

  // Feedback on one run counts for that run alone. The other stays unknown.
  assert.deepEqual(await recordEvidence(firstPass(first.run, 'worked')), { changed: true });
  assert.equal(evidenceFor(first.run).records.length, 1);
  assert.equal(evidenceFor(second.run).records.length, 0);
  const { result } = adaptiveView('coding');
  const arms = [result.candidate, result.saved];
  const firstArm = arms.find(arm => arm.level === first.attempts[0].adaptive.level);
  const secondArm = arms.find(arm => arm.level === second.attempts[0].adaptive.level);
  assert.deepEqual([firstArm.eligible, firstArm.evaluated, firstArm.firstPass, firstArm.unknown], [1, 1, 1, 0]);
  assert.deepEqual([secondArm.eligible, secondArm.evaluated, secondArm.firstPass, secondArm.unknown], [1, 0, 0, 1]);
});

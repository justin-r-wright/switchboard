import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { claudeConfigServers } from '../dist/mcp.js';
import { fakeAgySignIn } from './fixtures/agy.mjs';

const shim = fileURLToPath(new URL('../dist/shim/claude.js', import.meta.url));
const goUsageStub = fileURLToPath(new URL('./go-usage-stub.mjs', import.meta.url));
const models = { claude: 'haiku', codex: 'gpt-6.2-sol', 'opencode-go': 'opencode-go/deepseek-v4.1-flash', agy: 'gemini-3.8-flash' };
const efforts = { claude: null, codex: 'xhigh', 'opencode-go': 'max', agy: 'low' };
const unsupported = 'unsupported by this provider';
const stdio = { command: 'fixture-server', args: ['--stdio'], env: { FIXTURE: 'test-data' }, note: 'informational' };
const http = { type: 'http', url: 'https://fixture.invalid/mcp', headers: { 'X-Fixture': 'synthetic-header' } };
const mixed = {
  local: stdio,
  sentry: http,
  legacy: { type: 'sse', url: 'https://fixture.invalid/events' },
  malformed: { ...http, headers: { 'X-Fixture': 'synthetic\r\nX-Injected: example' } },
};
const jsonFile = path => JSON.parse(readFileSync(path, 'utf8'));
const jsonLines = path => readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse);
const unavailable = (name, cause = unsupported) => ({ name, cause });

function fixture(t, routes, requiredHostTools) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'switchboard-host-mcp-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [cwd, host, config, state, home] = ['work', 'host', 'config/switchboard', 'state/switchboard', 'home']
    .map(path => join(root, path));
  for (const dir of [cwd, host, config, state, home]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const classRoutes = [];
  const accounts = routes.map(([provider, mode], index) => {
    const account = 'fixture-' + index;
    classRoutes.push({ account, model: models[provider], effort: efforts[provider] });
    const opencode = provider === 'opencode-go';
    const bin = fileURLToPath(new URL('./fake-cli/' + (opencode ? 'opencode' : provider), import.meta.url));
    mkdirSync(join(config, mode), { recursive: true });
    if (provider === 'agy') fakeAgySignIn(join(config, mode));
    if (opencode) {
      const auth = join(config, mode, 'data', 'opencode');
      mkdirSync(auth, { recursive: true });
      writeFileSync(join(auth, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: 'fixture-go-key' } }), { mode: 0o600 });
    }
    return { id: account, provider, home: mode, bin, ...(opencode && { overageOffConfirmed: true }),
      ...(provider === 'agy' && { riskAccepted: true }) };
  });
  writeFileSync(join(config, 'config.json'), JSON.stringify({ version: 1, accounts,
    classes: [{ name: 'coding', routes: classRoutes, requiredHostTools }] }), { mode: 0o600 });
  const env = { HOME: home, PATH: process.env.PATH, TMPDIR: root, XDG_CONFIG_HOME: join(root, 'config'),
    XDG_STATE_HOME: join(root, 'state'), MULTICA_AGENT_NAME: 'Fixture agent' };
  function writeConfig(servers = mixed, dir = host) {
    const path = join(dir, 'mcp.json');
    writeFileSync(path, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
    return path;
  }
  async function run(value = writeConfig(), extraEnv, workdir = cwd) {
    const child = spawn(process.execPath, ['--import', goUsageStub, shim, '-p', '--verbose',
      '--input-format', 'stream-json', '--output-format', 'stream-json', '--model', 'coding', '--strict-mcp-config',
      '--mcp-config', value], { env: { ...env, ...extraEnv }, cwd: workdir, timeout: 20_000 });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content: 'start here' } }) + '\n');
    const [code, signal] = await once(child, 'close');
    assert.equal(signal, null, stderr);
    const log = jsonLines(join(state, 'runs.jsonl')).at(-1);
    return { code, stderr, frames: stdout.trim().split('\n').map(JSON.parse), log,
      timeline: join(state, 'timelines', log.run + '.jsonl') };
  }
  return { root, cwd, host, state, env, writeConfig, run };
}

test('host mcp: the Multica shim forwards valid stdio and authenticated HTTP to Codex', async t => {
  const f = fixture(t, [['codex', 'mcp-host-start']]);
  const server = createServer((req, res) => {
    if (req.url !== '/mcp' || req.headers['x-fixture'] !== http.headers['X-Fixture']) return res.writeHead(401).end();
    res.end('http started');
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const local = { command: process.execPath,
    args: ['-e', "if (process.env.FIXTURE === 'test-data') console.log('stdio started')"], env: stdio.env };
  const sentry = { ...http, url: 'http://127.0.0.1:' + server.address().port + '/mcp' };
  const path = f.writeConfig({ ...mixed, local, sentry });
  assert.equal(statSync(f.host).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const { code, stderr, frames, log } = await f.run(path);
  assert.equal(code, 0, stderr);
  assert.equal(frames.at(-1).result, 'both servers started');
  assert.deepEqual(jsonFile(join(f.cwd, 'codex-host-mcp.json')), {
    local: { ...local, required: false },
    sentry: { url: sentry.url, http_headers: sentry.headers, required: false },
  });
  assert.deepEqual(log.attempts[0].hostTools, {
    forwarded: ['local', 'sentry'], unavailable: [unavailable('legacy'), unavailable('malformed')],
  });
});

for (const major of [1, 2]) {
  const goMode = 'go-' + (major === 2 ? 'v2-' : '') + 'mcp-';
  test('host mcp: OpenCode Go v' + major + ' continues after an optional failure', async t => {
    const f = fixture(t, [['opencode-go', goMode + 'failed']]);
    const { code, stderr, log, timeline } = await f.run();
    assert.equal(code, 0, stderr);
    assert.equal(log.outcome, 'ok');
    const config = jsonLines(join(f.cwd, 'go-mcp.jsonl'));
    const flags = major === 1 ? { enabled: true } : { codemode: false };
    const expected = {
      local: { type: 'local', command: [stdio.command, ...stdio.args], environment: stdio.env, ...flags },
      sentry: { type: 'remote', url: http.url, headers: http.headers, oauth: false, ...flags },
    };
    assert.deepEqual(config, major === 1 ? [{ enabled_providers: ['opencode-go'], mcp: expected }]
      : Object.entries(expected).map(([name, config]) => ({ name, config })));
    assert.deepEqual(log.attempts[0].hostTools, { forwarded: ['local', 'sentry'],
      unavailable: [unavailable('sentry', 'failed to start'), unavailable('legacy'), unavailable('malformed')] });
    assert.ok(jsonLines(timeline).some(event => event.type === 'host_tool_unavailable' &&
      event.name === 'sentry' && event.cause === 'failed to start' && event.required === false));
    assert.doesNotMatch(readFileSync(timeline, 'utf8'), /fixture-private-startup-error/);
  });

  test('host mcp: OpenCode Go v' + major + ' reports authentication failures', async t => {
    const f = fixture(t, [['opencode-go', goMode + 'auth']]);
    const { log } = await f.run();
    assert.equal(log.outcome, 'ok');
    assert.deepEqual(log.attempts[0].hostTools.unavailable[0], unavailable('sentry', 'sign-in required'));
  });

  for (const required of ['sentry', '*']) {
    test('host mcp: OpenCode Go v' + major + ' falls back before a turn for requiredHostTools ' + required, async t => {
      const f = fixture(t, [['opencode-go', goMode + 'failed'], ['codex', 'mcp-capture']], [required]);
      const { code, stderr, log } = await f.run();
      assert.equal(code, 0, stderr);
      assert.deepEqual(log.attempts.map(({ provider, outcome }) => [provider, outcome]),
        [['opencode-go', 'outage'], ['codex', 'ok']]);
      assert.deepEqual(log.attempts[0].hostTools.unavailable[0], { ...unavailable('sentry', 'failed to start'), required: true });
      const goTurn = major === 1 ? join(f.cwd, 'go-turn')
        : join(f.root, 'config', 'switchboard', goMode + 'failed', 'data', 'opencode', 'fake-session');
      assert.equal(existsSync(goTurn), false);
      const [thread] = jsonLines(join(f.cwd, 'codex-mcp.jsonl'));
      assert.equal(thread.params.config.mcp_servers.sentry.required, true);
      assert.equal(thread.params.config.mcp_servers.local.required, required === '*');
    });
  }
}

test('host mcp: Claude uses the original host entries even when normalized entries are available', async t => {
  const f = fixture(t, [['claude', 'mcp-snapshot']]);
  const path = f.writeConfig(mixed);
  const { code, stderr, log } = await f.run(path);
  assert.equal(code, 0, stderr);
  assert.deepEqual(readFileSync(join(f.cwd, 'claude-mcp-snapshot.json')), readFileSync(path));
  assert.equal(log.attempts[0].hostTools, undefined);
});

test('host mcp: an untrusted config is refused by Claude and excluded from Codex', async t => {
  const claude = fixture(t, [['claude', 'mcp-snapshot']]);
  const path = claude.writeConfig(mixed, claude.cwd);
  const result = await claude.run(path);
  assert.equal(result.code, 1);
  assert.match(result.frames.at(-1).result, /Claude route policy: nonempty host MCP configs must use inline JSON or a private operator-owned absolute file outside the workspace and any Git checkout/);
  assert.equal(existsSync(join(claude.cwd, 'claude-mcp-snapshot.json')), false);

  const codex = fixture(t, [['codex', 'mcp-capture']]);
  const run = await codex.run(codex.writeConfig(mixed, codex.cwd));
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.log.attempts[0].hostTools, undefined);
  const [thread] = jsonLines(join(codex.cwd, 'codex-mcp.jsonl'));
  assert.equal(thread.params.config.mcp_servers, undefined);
});

test('host mcp: a Multica agy route runs and records every tool as unavailable', async t => {
  const f = fixture(t, [['agy', 'ok'], ['codex', 'mcp-capture']]);
  const { code, stderr, log } = await f.run();
  assert.equal(code, 0, stderr);
  assert.deepEqual(log.attempts.map(({ provider, outcome }) => [provider, outcome]), [['agy', 'ok']]);
  assert.equal(existsSync(join(f.cwd, 'agy-turn')), true);
  assert.deepEqual(log.attempts[0].hostTools, {
    forwarded: [], unavailable: ['legacy', 'malformed', 'local', 'sentry'].map(name => unavailable(name)),
  });
});

for (const required of ['sentry', '*']) {
  test('host mcp: Multica skips agy before a turn for required ' + required, async t => {
    const f = fixture(t, [['agy', 'ok'], ['codex', 'mcp-capture']], [required]);
    const { code, stderr, log, timeline } = await f.run(f.writeConfig({ local: stdio, sentry: http }));
    assert.equal(code, 0, stderr);
    assert.deepEqual(log.attempts.map(a => [a.provider, a.outcome]), [['agy', 'skipped'], ['codex', 'ok']]);
    const [skipped] = log.attempts;
    assert.equal(skipped.reason, 'host tools unsupported by this provider');
    assert.equal(skipped.started, undefined);
    assert.deepEqual(skipped.hostTools.unavailable.map(t => [t.name, Boolean(t.required)]),
      [['local', required === '*'], ['sentry', true]]);
    assert.equal(existsSync(join(f.cwd, 'agy-turn')), false);
    assert.equal(jsonLines(timeline).some(e => e.type === 'preflight' && e.attempt === 0), false);
    const [thread] = jsonLines(join(f.cwd, 'codex-mcp.jsonl'));
    assert.equal(thread.params.config.mcp_servers.sentry.required, true);
    assert.equal(thread.params.config.mcp_servers.local.required, required === '*');
  });
}

test('host mcp: Multica skips an agy auto group without probing when a required entry is unsupported', async t => {
  const f = fixture(t, [['agy', 'ok'], ['agy', 'other']], ['legacy']);
  const path = join(f.env.XDG_CONFIG_HOME, 'switchboard', 'config.json');
  const config = jsonFile(path);
  config.groups = [{ name: 'pair', mode: 'auto', accounts: config.accounts.map(a => a.id) }];
  config.classes[0].routes = [{ group: 'pair', model: models.agy, effort: efforts.agy }];
  writeFileSync(path, JSON.stringify(config));
  const { code, log, timeline, frames } = await f.run(f.writeConfig({ legacy: mixed.legacy }));
  assert.equal(code, 1);
  assert.equal(log.outcome, 'failed');
  assert.deepEqual(log.attempts.map(a => [a.account, a.outcome]), [['fixture-0', 'skipped'], ['fixture-1', 'skipped']]);
  assert.equal(jsonLines(timeline).some(e => e.type === 'auto_order' || e.type === 'preflight'), false);
  assert.match(frames.at(-1).result, /host tools unsupported/);
  assert.equal(existsSync(join(f.cwd, 'agy-turn')), false);
});

for (const [required, servers] of [['*', {}], ['unrelated', { sentry: http }]]) {
  test('host mcp: Multica keeps agy when no supplied host tool matches ' + required, async t => {
    const f = fixture(t, [['agy', 'ok']], [required]);
    const { code, stderr, log } = await f.run(f.writeConfig(servers));
    assert.equal(code, 0, stderr);
    assert.equal(log.attempts[0].outcome, 'ok');
    assert.equal(existsSync(join(f.cwd, 'agy-turn')), true);
  });
}

test('host mcp: provider config retains credentials and run artifacts redact their echoes', async t => {
  const f = fixture(t, [['codex', 'mcp-host-echo']]);
  const [arg, assigned, env, header, url] = ['synthetic-argument-value', 'synthetic-assignment-value',
    'synthetic-environment-value', 'synthetic-header-value', 'https://fixture.invalid/mcp/synthetic-path-value'];
  const path = f.writeConfig({
    local: { command: 'fixture-server', args: ['--token', arg], env: { HELPER_DATA: env } },
    alternate: { command: 'fixture-server', args: ['--api-key=' + assigned] },
    sentry: { type: 'http', url, headers: { 'X-Fixture': header } },
  });
  const result = await f.run(path);
  assert.equal(result.code, 1);
  const config = readFileSync(join(f.cwd, 'codex-host-mcp.json'), 'utf8');
  const log = readFileSync(join(f.state, 'runs.jsonl'), 'utf8');
  const timeline = readFileSync(result.timeline, 'utf8');
  for (const secret of [arg, assigned, env, header, url]) {
    assert.ok(config.includes(secret));
    for (const persisted of [log, timeline, result.stderr]) assert.ok(!persisted.includes(secret));
  }
  assert.match(log, /Startup diagnostic \[redacted\]/);
  assert.match(timeline, /\[redacted\]/);
});

test('host mcp: checkout validation uses an allowlisted Git environment', async t => {
  const f = fixture(t, [['claude', 'mcp-snapshot']], []);
  const nested = join(f.cwd, 'nested');
  const privateDir = join(f.cwd, 'host');
  const other = join(f.root, 'other');
  for (const dir of [nested, privateDir, other]) mkdirSync(dir, { mode: 0o700 });
  for (const dir of [f.cwd, other]) execFileSync('git', ['init', '-q', '--template='], { cwd: dir, env: f.env });
  const config = f.writeConfig({ local: stdio }, privateDir);
  const overrides = { GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other, GIT_COMMON_DIR: join(other, '.git') };
  const clean = await f.run(config, {}, nested);
  const redirected = await f.run(config, overrides, nested);
  assert.equal(clean.code, 1);
  assert.match(clean.frames.at(-1).result, /outside the workspace and any Git checkout/);
  assert.equal(redirected.frames.at(-1).result, clean.frames.at(-1).result);

  const codex = fixture(t, [['codex', 'mcp-capture']]);
  const run = await codex.run(config, overrides, nested);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.log.attempts[0].hostTools, undefined);
  assert.equal(jsonLines(join(nested, 'codex-mcp.jsonl'))[0].params.config.mcp_servers, undefined);

  const processModule = new URL('../dist/adapters/process.js', import.meta.url).href;
  const inherited = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
    'import { gitLookupEnv } from ' + JSON.stringify(processModule) + '; console.log(JSON.stringify(gitLookupEnv()))'],
  { encoding: 'utf8', env: { ...f.env, ...overrides, GIT_CONFIG_COUNT: '0', MULTICA_TOKEN: 'fixture-token' } }));
  const { HOME, PATH, TMPDIR } = f.env;
  assert.deepEqual(inherited, { HOME, PATH, TMPDIR });
});

test('host mcp: entry validation drops only incompatible or malformed entries', () => {
  const definitions = {
    http: { ...http, note: 'ignored' },
    stdio,
    default_stdio: { command: 'fixture-server' },
    default_headers: { type: 'http', url: http.url },
    sse: { type: 'sse', url: http.url },
    ws: { type: 'ws', url: http.url },
    sdk: { type: 'sdk', command: stdio.command },
    helper: { ...http, headersHelper: 'fixture-helper' },
    oauth: { ...http, oauth: {} },
    invalid_url: { ...http, url: 'not a URL' },
    invalid_header: { ...http, headers: { 'X Bad': 'value' } },
    repeated_header: { ...http, headers: { 'X-Token': 'one', 'x-token': 'two' } },
    nul_header: { ...http, headers: { 'X-Token': 'invalid\0' } },
    oversized_header: { ...http, headers: { 'X-Token': 'x'.repeat(8193) } },
    numeric_header: { ...http, headers: { 'X-Token': 42 } },
    invalid_command: { command: 'fixture\0' },
    empty_command: { command: '' },
    invalid_args: { ...stdio, args: [42] },
    nul_args: { ...stdio, args: ['invalid\0'] },
    invalid_env: { ...stdio, env: { 'A=B': 'value' } },
    numeric_env: { ...stdio, env: { VALUE: 42 } },
    nul_env: { ...stdio, env: { VALUE: 'invalid\0' } },
    'invalid name': stdio,
    ['__proto__']: stdio,
    constructor: stdio,
    prototype: stdio,
  };
  const converted = claudeConfigServers({ mcpServers: definitions });
  assert.deepEqual(converted.servers, [
    { name: 'http', ...http },
    { name: 'stdio', type: 'stdio', command: stdio.command, args: stdio.args, env: stdio.env },
    { name: 'default_stdio', type: 'stdio', command: 'fixture-server', args: [], env: {} },
    { name: 'default_headers', type: 'http', url: http.url, headers: {} },
  ]);
  assert.deepEqual(converted.skipped, Object.keys(definitions).slice(4));
});

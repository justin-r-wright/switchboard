import test from 'node:test';
import assert from 'node:assert/strict';
import { uiHeaders } from './ui-access.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { goUsage, opencodeGo, probeOpenCodeGo } from '../dist/adapters/opencode-go.js';
import { saveConfig } from '../dist/config.js';
import { createUiServer } from '../dist/ui/server.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fakeOpencode = fileURLToPath(new URL('./fake-cli/opencode', import.meta.url));
const fakeClaude = fileURLToPath(new URL('./fake-cli/claude', import.meta.url));
const goUsageStub = fileURLToPath(new URL('./go-usage-stub.mjs', import.meta.url));
const usageUrl = 'https://opencode.ai/inference/go/v1/usage';

function isolate(t) {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-go-usage-'));
  const oldConfig = process.env.XDG_CONFIG_HOME;
  const oldState = process.env.XDG_STATE_HOME;
  const oldHome = process.env.HOME;
  process.env.HOME = join(root, 'user-home');
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = join(root, 'state');
  mkdirSync(process.env.HOME, { recursive: true });
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = oldConfig;
    if (oldState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = oldState;
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function writeGoAuth(home, payload) {
  const dir = join(home, 'data', 'opencode');
  mkdirSync(dir, { recursive: true });
  const authPath = join(dir, 'auth.json');
  writeFileSync(authPath, typeof payload === 'string' ? payload : JSON.stringify(payload), { mode: 0o600 });
  return authPath;
}

function stubFetch(t, handler) {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== usageUrl) return originalFetch(input, init);
    return handler(url, init);
  };
}

test('OpenCode v2 discovers Go variants and streams a fresh and resumed turn through authenticated v2 routes', async t => {
  const root = isolate(t);
  const account = { id: 'go', provider: 'opencode-go', home: join(root, 'go-v2'), bin: fakeOpencode, overageOffConfirmed: true };
  writeGoAuth(account.home, { 'opencode-go': { type: 'api', key: 'oc_sk_v2_fixture_only' } });
  stubFetch(t, () => Response.json({ usage: { rolling: { status: 'ok', percent: 20 } } }));
  const route = { account: account.id, model: 'opencode-go/deepseek-v4.1-flash', effort: 'max' };
  assert.deepEqual(await opencodeGo.listModels(account), [{ id: route.model, label: 'DeepSeek v2', cliVersion: '2.4.3', efforts: ['low', 'max'],
    comparison: { exactModel: route.model, ordered: ['low', 'max'], confirmable: false } }]);
  const checked = await opencodeGo.preflight(account, route);
  assert.equal(checked.ok, true);
  assert.equal(checked.cliVersion, '2.4.3');
  assert.equal(checked.comparison.confirmable, false);
  assert.match((await opencodeGo.preflight(account, { ...route, effort: 'medium' })).reason, /unsupported effort medium/);
  assert.equal((await probeOpenCodeGo({ ...account, home: join(root, 'go-v2-signed-out') })).subscription, false);

  const job = { cwd: root, platform: 'cli', prompt: 'start here' };
  const events = [];
  const sessions = [];
  const fresh = await opencodeGo.run(account, route, job, event => events.push(event), id => sessions.push(id));
  assert.equal(fresh.outcome, 'ok', fresh.reason);
  assert.equal(fresh.providerSession, 'ses_v2');
  assert.equal(fresh.modelRan, route.model);
  assert.equal(fresh.effortRan, 'max');
  assert.equal(fresh.finalText, 'fresh answer');
  assert.deepEqual(sessions, ['ses_v2', 'ses_child']);
  assert.deepEqual(events.map(event => event.type), ['tool', 'tool_result', 'text']);
  assert.equal(events[0].tool.name, 'shell');
  assert.deepEqual(events[0].tool.input, { command: 'ls' });
  assert.deepEqual(events[1].result, { id: events[0].tool.id, status: 'completed', output: 'sample.txt', durationMs: 42 });
  assert.equal(events[2].text, 'fresh answer');
  assert.deepEqual(fresh.usage, {
    source: 'final', promptBytes: 10, inputTokens: 12, outputTokens: 8,
    cacheReadTokens: 2, cacheWriteTokens: 3, requestCount: 1,
  });
  const resume = { id: fresh.providerSession, account: account.id, provider: account.provider, class: 'coding' };
  const resumed = await opencodeGo.run(account, route, { ...job, resume, prompt: 'resume here' }, () => {});
  assert.equal(resumed.outcome, 'ok', resumed.reason);
  assert.equal(resumed.providerSession, fresh.providerSession);
  assert.equal(resumed.finalText, 'resumed answer');
  assert.equal(resumed.usage.inputTokens, 12);
});

test('OpenCode v2 guards loopback auth, classifies Go caps, and marks a lost turn stream uncertain', async t => {
  const root = isolate(t);
  const account = { id: 'go', provider: 'opencode-go', bin: fakeOpencode, overageOffConfirmed: true };
  const route = { account: account.id, model: 'opencode-go/deepseek-v4.1-flash', effort: 'max' };
  const job = { cwd: root, platform: 'cli', prompt: 'start here' };
  const results = {};
  for (const mode of ['open-server', 'cap', 'disconnect']) {
    const home = join(root, 'go-v2-' + mode);
    mkdirSync(join(home, 'data', 'opencode'), { recursive: true });
    results[mode] = await opencodeGo.run({ ...account, home }, route, job, () => {});
  }
  assert.match(results['open-server'].reason, /authentication could not be confirmed/);
  assert.equal(results['open-server'].providerSession, undefined);
  assert.equal(results.cap.outcome, 'cap');
  assert.equal(results.cap.capScope, '*');
  assert.ok(Date.parse(results.cap.resetAt) > Date.now());
  assert.equal(results.disconnect.outcome, 'outage');
  assert.equal(results.disconnect.sideEffects, 'uncertain');
});

test('goUsage and probeOpenCodeGo map ok, rate-limited, auth/entitlement errors, timeouts, and malformed payloads without leaking keys', async t => {
  const root = isolate(t);
  const key = 'oc_sk_fixture_secret_key_000001';
  const okHome = join(root, 'ok');
  writeGoAuth(okHome, { 'opencode-go': { type: 'api', key } });
  const account = { id: 'go', provider: 'opencode-go', home: okHome, bin: fakeOpencode, overageOffConfirmed: true };

  // 1. OK response -> 3 windows (remaining = 100 - percent), clamped, exact fetch options
  stubFetch(t, (_url, init) => {
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${key}`);
    assert.ok(init.signal instanceof AbortSignal);
    return Response.json({
      usage: {
        rolling: { status: 'ok', percent: 25, resetsAt: '2038-01-19T03:14:07.000Z' },
        weekly: { status: 'ok', percent: -10, resetsAt: '2038-01-25T00:00:00.000Z' },
        monthly: { status: 'ok', percent: 15, resetsAt: '2038-02-01T00:00:00.000Z' },
      },
    });
  });
  const okUsage = await goUsage(account);
  assert.equal(okUsage.failure, undefined);
  assert.deepEqual(okUsage.windows, [
    { name: 'five_hour', remainingPercent: 75, resetAt: '2038-01-19T03:14:07.000Z' },
    { name: 'weekly', remainingPercent: 100, resetAt: '2038-01-25T00:00:00.000Z' },
    { name: 'monthly', remainingPercent: 85, resetAt: '2038-02-01T00:00:00.000Z' },
  ]);
  const okProbe = await probeOpenCodeGo(account);
  assert.deepEqual(okProbe, { ok: true, windows: okUsage.windows });
  assert.equal(JSON.stringify(okProbe).includes(key), false);

  // 2. Rate-limited meter -> cap with capScope '*' and meter resetsAt; multiple exhausted picks latest reset
  stubFetch(t, () => Response.json({
    usage: {
      rolling: { status: 'rate-limited', percent: 92, resetsAt: '2038-01-19T05:00:00.000Z' },
      weekly: { status: 'ok', percent: 100, resetsAt: '2038-01-25T00:00:00.000Z' },
      monthly: { status: 'ok', percent: 40, resetsAt: '2038-02-01T00:00:00.000Z' },
    },
  }));
  const capped = await probeOpenCodeGo(account);
  assert.deepEqual(capped, {
    ok: false,
    kind: 'cap',
    reason: 'OpenCode Go weekly limit reached',
    resetAt: '2038-01-25T00:00:00.000Z',
    capScope: '*',
    subscription: true,
    windows: [
      { name: 'five_hour', remainingPercent: 0, resetAt: '2038-01-19T05:00:00.000Z' },
      { name: 'weekly', remainingPercent: 0, resetAt: '2038-01-25T00:00:00.000Z' },
      { name: 'monthly', remainingPercent: 60, resetAt: '2038-02-01T00:00:00.000Z' },
    ],
  });
  assert.equal(JSON.stringify(capped).includes(key), false);

  // 3. 401 and 403 -> kind 'other', subscription false, fixed reasons, response body not echoed
  for (const [status, body, reason] of [
    [401, { type: 'error', error: { type: 'AuthError', message: `secret-${key}-echo` } },
      'OpenCode Go key was rejected (HTTP 401). Sign in to OpenCode Go again.'],
    [403, { type: 'error', error: { type: 'EntitlementError', message: 'OpenCode Go subscription required.' } },
      'No active OpenCode Go subscription for this key (HTTP 403).'],
  ]) {
    stubFetch(t, () => Response.json(body, { status }));
    const res = await probeOpenCodeGo(account);
    assert.deepEqual(res, {
      ok: false, kind: 'other', reason, windows: [], subscription: false,
    });
    assert.equal(JSON.stringify(res).includes(key), false);
    assert.equal(JSON.stringify(res).includes('AuthError'), false);
    assert.equal(JSON.stringify(res).includes('EntitlementError'), false);
  }

  // 4. Other HTTP status -> kind 'other', OpenCode Go usage read failed (HTTP <status>)
  stubFetch(t, () => new Response('Teapot detail', { status: 418 }));
  const otherStatus = await probeOpenCodeGo(account);
  assert.deepEqual(otherStatus, {
    ok: false, kind: 'other', reason: 'OpenCode Go usage read failed (HTTP 418)', windows: [], subscription: true,
  });
  assert.equal(JSON.stringify(otherStatus).includes('Teapot'), false);

  // 5. Missing auth.json / malformed auth.json -> no fetch call made, subscription false
  let fetchCalls = 0;
  stubFetch(t, () => {
    fetchCalls++;
    throw new Error('fetch must not be called when key is missing');
  });
  const missingHome = join(root, 'missing-auth');
  mkdirSync(missingHome);
  const badTypeHome = join(root, 'bad-type');
  writeGoAuth(badTypeHome, { 'opencode-go': { type: 'oauth', key } });
  const badKeyHome = join(root, 'bad-key');
  writeGoAuth(badKeyHome, { 'opencode-go': { type: 'api', key: 'bad key with spaces!' } });
  for (const home of [missingHome, badTypeHome, badKeyHome]) {
    const res = await probeOpenCodeGo({ ...account, home });
    assert.deepEqual(res, {
      ok: false,
      kind: 'other',
      reason: 'OpenCode Go key not found for this account. Sign in to OpenCode Go.',
      windows: [],
      subscription: false,
    });
  }
  assert.equal(fetchCalls, 0);

  // 6. Timeout, network error, 429, 5xx, malformed body, empty meters -> outage that names its cause
  const outageCases = [
    [() => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 'timed out after 5 s'],
    [() => Promise.reject(new TypeError(`fetch failed with ${key}`)), 'network error'],
    [() => Promise.reject(new TypeError(`fetch failed with ${key}`, { cause: Object.assign(new Error(key), { code: 'ECONNRESET' }) })),
      'network error (ECONNRESET)'],
    [() => Promise.reject(new TypeError('fetch failed', { cause: { code: `${key} quoted` } })), 'network error'],
    [() => new Response('rate limited', { status: 429 }), 'rate-limited (HTTP 429)'],
    [() => new Response('server error', { status: 503 }), 'HTTP 503 from OpenCode'],
    [() => new Response('x'.repeat(64 * 1024 + 1), { status: 200 }), 'the response was larger than 64 KB'],
    [() => new Response('not json {{', { status: 200 }), 'the response was not valid JSON'],
    [() => Response.json({ usage: {} }), 'the response had no usage windows'],
    [() => Response.json({ unexpected: true }), 'the response had no usage windows'],
  ];
  for (const [responder, cause] of outageCases) {
    stubFetch(t, responder);
    const res = await probeOpenCodeGo(account);
    assert.deepEqual(res, {
      ok: false,
      kind: 'outage',
      reason: `OpenCode Go usage could not be read: ${cause}`,
      windows: [],
      subscription: true,
    });
    assert.equal(JSON.stringify(res).includes(key), false);
  }

  // 7. A caller that cancels the check is told so, not that OpenCode timed out
  const controller = new AbortController();
  stubFetch(t, () => { controller.abort(); return Promise.reject(new DOMException('aborted', 'AbortError')); });
  assert.equal((await goUsage(account, controller.signal)).failure.reason, 'OpenCode Go usage could not be read: the check was cancelled');
});

// Real OpenCode 2.5.1 behaves like this fake: `--version` passes in a removed directory, but
// `auth list` reads its working directory first and exits 1 with ENOENT (uv_cwd).
function cwdSensitiveOpencode(root) {
  const bin = join(root, 'cwd-opencode.mjs');
  writeFileSync(bin, [
    '#!/usr/bin/env node',
    "const args = process.argv.slice(2);",
    "if (args[0] === '--version') console.log('2.5.1');",
    "else if (args[0] === 'auth' && args[1] === 'list') { process.cwd(); console.log('OpenCode Go  API key  stored'); }",
    'else process.exit(2);',
  ].join('\n'));
  chmodSync(bin, 0o700);
  return bin;
}

function enterRemovedDirectory(t, root) {
  const previous = process.cwd();
  const gone = join(root, 'started-here');
  mkdirSync(gone);
  process.chdir(gone);
  rmSync(gone, { recursive: true });
  t.after(() => process.chdir(previous));
}

test('the OpenCode Go check passes after the directory the server started in is removed', async t => {
  const root = isolate(t);
  const account = { id: 'go', provider: 'opencode-go', home: join(root, 'go'), bin: cwdSensitiveOpencode(root), overageOffConfirmed: true };
  writeGoAuth(account.home, { 'opencode-go': { type: 'api', key: 'oc_sk_removed_cwd_000000001' } });
  stubFetch(t, () => Response.json({ usage: { rolling: { status: 'ok', percent: 20 } } }));
  enterRemovedDirectory(t, root);
  // Before the fix every check in this state failed with "OpenCode credential list failed (exit 1)".
  assert.deepEqual(await probeOpenCodeGo(account), { ok: true, windows: [{ name: 'five_hour', remainingPercent: 80, resetAt: undefined }] });
});

test('a failed OpenCode credential list reports the CLI error line, redacted', async t => {
  const root = isolate(t);
  const bin = join(root, 'failing-opencode.mjs');
  writeFileSync(bin, [
    '#!/usr/bin/env node',
    "if (process.argv[2] === '--version') console.log('2.5.1');",
    "else { console.error('node:internal/x:1'); console.error('Error: auth store locked token=oc_sk_leaky_secret_0000001'); console.error('    at main (x.js:1:1)'); process.exit(1); }",
  ].join('\n'));
  chmodSync(bin, 0o700);
  const account = { id: 'go', provider: 'opencode-go', home: join(root, 'go'), bin, overageOffConfirmed: true };
  const res = await probeOpenCodeGo(account);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'OpenCode credential list failed (exit 1): auth store locked token=[redacted]');
});

test('/api/usage keeps why an allowance read failed for the account card', async t => {
  const root = isolate(t);
  const home = join(root, 'go');
  writeGoAuth(home, { 'opencode-go': { type: 'api', key: 'oc_sk_card_reason_00000001' } });
  let status = 503;
  stubFetch(t, () => status === 200 ? Response.json({ usage: { rolling: { status: 'ok', percent: 10 } } })
    : new Response('busy', { status }));
  saveConfig({
    version: 1,
    accounts: [{ id: 'go', provider: 'opencode-go', home, bin: fakeOpencode, overageOffConfirmed: true }],
    classes: [{ name: 'coding', routes: [{ account: 'go', model: 'opencode-go/deepseek-v4.1-flash', effort: 'max' }] }],
  });
  const { server, connectKey } = createUiServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const access = await uiHeaders(origin, connectKey);
  const read = async method => {
    const res = await fetch(origin + '/api/usage', { method, headers: { ...access, Origin: origin } });
    assert.equal(res.status, 200);
    return (await res.json()).accounts[0];
  };
  const failed = await read('POST');
  assert.equal(failed.recovery, 'unknown');
  assert.equal(failed.reason, 'OpenCode Go usage could not be read: HTTP 503 from OpenCode');
  // A later read within the cache window returns the same recorded reason.
  assert.equal((await read('GET')).reason, failed.reason);
  status = 200;
  const recovered = await read('POST');
  assert.equal(recovered.recovery, undefined);
  assert.equal(recovered.reason, undefined);
});

test('opencodeGo.run fills missing cap resetAt from goUsage and ignores goUsage failures', async t => {
  const root = isolate(t);
  const home = join(root, 'go-run-cap');
  const cwd = join(root, 'work');
  mkdirSync(cwd, { recursive: true });
  writeGoAuth(home, { 'opencode-go': { type: 'api', key: 'oc_sk_run_cap_000000000001' } });

  const fakeBin = join(root, 'fake-opencode.mjs');
  writeFileSync(fakeBin, [
    '#!/usr/bin/env node',
    "import { createServer } from 'node:http';",
    "const args = process.argv.slice(2);",
    "if (args[0] === '--version') console.log('1.19.6');",
    "else if (args[0] === 'serve') {",
    "  const auth = 'Basic ' + Buffer.from(`${process.env.OPENCODE_SERVER_USERNAME}:${process.env.OPENCODE_SERVER_PASSWORD}`).toString('base64');",
    '  let sse;',
    '  const server = createServer(async (req, res) => {',
    '    if (req.headers.authorization !== auth) { res.writeHead(401).end(); return; }',
    "    const { pathname } = new URL(req.url, 'http://localhost');",
    "    if (pathname === '/event') { sse = res; res.writeHead(200, { 'content-type': 'text/event-stream' }); sse.write('data: ' + JSON.stringify({ type: 'server.connected', properties: {} }) + '\\n\\n'); }",
    "    else if (pathname.endsWith('/prompt_async')) {",
    '      for await (const _ of req) {}',
    '      res.writeHead(204).end();',
    "      sse.write('data: ' + JSON.stringify({ type: 'session.status', properties: { sessionID: 'ses_cap', status: { type: 'busy' } } }) + '\\n\\n');",
    "      sse.write('data: ' + JSON.stringify({ type: 'session.error', properties: { sessionID: 'ses_cap', error: { name: 'GoUsageLimitError' } } }) + '\\n\\n');",
    '    } else {',
    "      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'ses_cap' }));",
    '    }',
    '  });',
    "  server.listen(0, '127.0.0.1', () => console.log('opencode server listening on http://127.0.0.1:' + server.address().port));",
    '}',
  ].join('\n'));
  chmodSync(fakeBin, 0o700);

  const account = { id: 'go', provider: 'opencode-go', home, bin: fakeBin, overageOffConfirmed: true };
  const route = { account: 'go', model: 'opencode-go/deepseek-v4.1-flash', effort: 'max' };
  const job = { prompt: 'hello', cwd, platform: 'cli' };

  let usageCalls = 0;
  stubFetch(t, () => {
    usageCalls++;
    return Response.json({
      usage: {
        rolling: { status: 'rate-limited', percent: 100, resetsAt: '2038-01-19T05:00:00.000Z' },
        weekly: { status: 'ok', percent: 10, resetsAt: '2038-01-25T00:00:00.000Z' },
      },
    });
  });
  const withReset = await opencodeGo.run(account, route, job, () => {});
  assert.equal(usageCalls, 1);
  assert.equal(withReset.outcome, 'cap');
  assert.equal(withReset.resetAt, '2038-01-19T05:00:00.000Z');

  stubFetch(t, () => Promise.reject(new Error('network down')));
  const withoutReset = await opencodeGo.run(account, route, job, () => {});
  assert.equal(withoutReset.outcome, 'cap');
  assert.equal(withoutReset.resetAt, undefined);
});

test('routing skips rate-limited Go account, records cap until resetsAt, and resumes after reset', async t => {
  const root = isolate(t);
  const goHome = join(root, 'go-ok');
  const claudeHome = join(root, 'claude-ok');
  const cwd = join(root, 'work');
  mkdirSync(goHome, { recursive: true });
  mkdirSync(claudeHome, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeGoAuth(goHome, { 'opencode-go': { type: 'api', key: 'oc_sk_routing_fixture_000001' } });

  saveConfig({
    version: 1,
    accounts: [
      { id: 'go', provider: 'opencode-go', home: goHome, bin: fakeOpencode, overageOffConfirmed: true },
      { id: 'backup', provider: 'claude', home: claudeHome, bin: fakeClaude },
    ],
    classes: [{
      name: 'coding',
      routes: [
        { account: 'go', model: 'opencode-go/deepseek-v4.1-flash', effort: 'max' },
        { account: 'backup', model: 'haiku', effort: 'low' },
      ],
    }],
  });

  const runCli = stubSpec => new Promise((resolve, reject) => {
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('MULTICA_')));
    const child = spawn(process.execPath, ['--import', goUsageStub, cli, 'run', 'coding', '--cwd', cwd, '--', 'hello'], {
      cwd,
      timeout: 15_000,
      env: { ...inherited, SWITCHBOARD_TEST_GO_USAGE: JSON.stringify(stubSpec) },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });

  const resetAt = '2038-01-19T03:14:07.000Z';
  const cappedRun = await runCli({
    status: 200,
    body: {
      usage: {
        rolling: { status: 'rate-limited', percent: 100, resetsAt: resetAt },
        weekly: { status: 'ok', percent: 12, resetsAt: '2038-01-25T00:00:00.000Z' },
        monthly: { status: 'ok', percent: 25, resetsAt: '2038-02-01T00:00:00.000Z' },
      },
    },
  });
  assert.equal(cappedRun.code, 0, cappedRun.stderr);

  const capsPath = join(root, 'state', 'switchboard', 'caps.json');
  const caps = JSON.parse(readFileSync(capsPath, 'utf8'));
  assert.equal(caps['go:*'].until, resetAt);
  assert.equal(caps['go:*'].resetAt, resetAt);

  const runs = readFileSync(join(root, 'state', 'switchboard', 'runs.jsonl'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(runs[0].attempts.map(a => [a.account, a.outcome]), [
    ['go', 'cap'],
    ['backup', 'ok'],
  ]);

  // Simulate the reset time having passed in caps.json and a fresh ok meter reading.
  caps['go:*'].until = '2020-01-01T00:00:00.000Z';
  caps['go:*'].resetAt = '2020-01-01T00:00:00.000Z';
  writeFileSync(capsPath, JSON.stringify(caps, null, 2), { mode: 0o600 });

  const recoveredRun = await runCli({
    status: 200,
    body: {
      usage: {
        rolling: { status: 'ok', percent: 0, resetsAt: '2038-01-20T03:14:07.000Z' },
        weekly: { status: 'ok', percent: 12, resetsAt: '2038-01-25T00:00:00.000Z' },
        monthly: { status: 'ok', percent: 25, resetsAt: '2038-02-01T00:00:00.000Z' },
      },
    },
  });
  assert.equal(recoveredRun.code, 0, recoveredRun.stderr);
  const afterRuns = readFileSync(join(root, 'state', 'switchboard', 'runs.jsonl'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(afterRuns.at(-1).attempts.map(a => [a.account, a.outcome]), [['go', 'ok']]);
});

test('Auto group in /api/usage orders capped Go member after member with quota', async t => {
  const root = isolate(t);
  const cappedHome = join(root, 'go-capped');
  const okHome = join(root, 'go-ok');
  mkdirSync(cappedHome, { recursive: true });
  mkdirSync(okHome, { recursive: true });
  const cappedKey = 'oc_sk_autocap_0000000001';
  const okKey = 'oc_sk_autook_0000000002';
  writeGoAuth(cappedHome, { 'opencode-go': { type: 'api', key: cappedKey } });
  writeGoAuth(okHome, { 'opencode-go': { type: 'api', key: okKey } });

  stubFetch(t, (_url, init) => {
    const auth = new Headers(init?.headers).get('authorization');
    if (auth === `Bearer ${cappedKey}`) {
      return Response.json({
        usage: {
          rolling: { status: 'rate-limited', percent: 100, resetsAt: '2038-01-19T05:00:00.000Z' },
          weekly: { status: 'ok', percent: 10, resetsAt: '2038-01-25T00:00:00.000Z' },
        },
      });
    }
    if (auth === `Bearer ${okKey}`) {
      return Response.json({
        usage: {
          rolling: { status: 'ok', percent: 15, resetsAt: '2038-01-19T04:00:00.000Z' },
          weekly: { status: 'ok', percent: 25, resetsAt: '2038-01-25T00:00:00.000Z' },
        },
      });
    }
    throw new Error('Unexpected Go key in Auto group test');
  });

  saveConfig({
    version: 1,
    accounts: [
      { id: 'go-capped', provider: 'opencode-go', home: cappedHome, bin: fakeOpencode, overageOffConfirmed: true },
      { id: 'go-ok', provider: 'opencode-go', home: okHome, bin: fakeOpencode, overageOffConfirmed: true },
    ],
    groups: [{ name: 'go-pool', accounts: ['go-capped', 'go-ok'], mode: 'auto' }],
    classes: [{ name: 'coding', routes: [{ group: 'go-pool', model: 'opencode-go/deepseek-v4.1-flash', effort: 'max' }] }],
  });

  const { server, connectKey } = createUiServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const access = await uiHeaders(origin, connectKey);
  const res = await fetch(origin + '/api/usage', { headers: access });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.groups, [{ name: 'go-pool', order: ['go-ok', 'go-capped'], reason: 'only_one_with_quota' }]);
  assert.equal(body.accounts.find(a => a.id === 'go-capped').capped, true);
  assert.equal(body.accounts.find(a => a.id === 'go-ok').capped, false);
});

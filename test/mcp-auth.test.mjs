import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createCipheriv, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  applyMcpSignIns, authEntry, oauthResource, readMcpAuthIndex, readTokens, recordMcpServers, sha256, tokenPath, writeTokens,
} from '../dist/mcp-auth.js';
import { refreshTokens } from '../dist/mcp-oauth.js';
import { runProxy } from '../dist/mcp-proxy.js';
import { keychainStore } from '../dist/secret-store.js';
import { atomicJson } from '../dist/storage.js';
import { createUiServer } from '../dist/ui/server.js';
import { startOAuthMcpFixture } from './fixtures/oauth-mcp-server.mjs';
import { uiHeaders } from './ui-access.mjs';

const indexPath = () => join(process.env.XDG_STATE_HOME, 'switchboard/mcp-auth.json');
const http = (url, headers = {}, name = 'echo') => ({ type: 'http', name, url, headers });
const sessionSecret = 'f'.repeat(64);
const requestTimeout = () => AbortSignal.timeout(5000);
const get = (url, options) => fetch(url, { signal: requestTimeout(), ...options });
const mcp = (method, id, params) => ({ jsonrpc: '2.0', method, id, params });
const refreshes = f => f.requests.filter(req => req.path === '/token' && req.body.grant_type === 'refresh_token');
const tokenRequests = f => f.requests.filter(req => req.path === '/token');

function isolated(t, defaultState = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'switchboard-mcp-auth-')));
  const fixtureHome = join(root, 'home');
  const state = defaultState ? join(fixtureHome, '.local', 'state') : join(root, 'state');
  const config = join(root, 'config');
  const before = { HOME: process.env.HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  Object.assign(process.env, { XDG_STATE_HOME: state, XDG_CONFIG_HOME: config });
  if (defaultState) {
    process.env.HOME = fixtureHome;
    delete process.env.XDG_STATE_HOME;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const keys = new Map();
  const keyHistory = [];
  const store = {
    async getKey(id) { return keys.get(id); },
    async setKey(id, key) { keys.set(id, key); keyHistory.push(key.toString('hex')); },
    async deleteKey(id) { keys.delete(id); },
  };
  return { root, state, config, keys, keyHistory, store };
}

async function setup(t, { defaultState = false, ...options } = {}) {
  const state = isolated(t, defaultState);
  const fixture = await startOAuthMcpFixture(options);
  t.after(fixture.close);
  const server = createUiServer({ secret: sessionSecret, mcpAuth: { store: state.store, fetch } }).server;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const ui = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(ui, (await import('../dist/ui/access.js')).uiAccess(sessionSecret).connectKey);
  const api = (path, body) => get(ui + '/api/mcp-auth' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const start = () => api('/sign-in', { resource: fixture.resource });
  const pair = async () => {
    const response = await start();
    assert.equal(response.status, 200, await response.clone().text());
    const view = await response.json();
    const grant = await get(view.authorizeUrl, { redirect: 'manual' });
    assert.equal(grant.status, 302);
    return { view, callback: new URL(grant.headers.get('location')) };
  };
  const signIn = async () => {
    const { callback, view } = await pair();
    const response = await get(callback);
    assert.equal(response.status, 200, await response.text());
    return view;
  };
  await recordMcpServers([http(fixture.resource)], 'multica');
  return { ...state, ...fixture, ui, api, start, pair, signIn, key: () => state.keys.get(sha256(fixture.resource)),
    get access() { return fixture.access; }, get refresh() { return fixture.refresh; } };
}

function launchProxy(t, fixture, options = {}) {
  const stdout = new PassThrough(), stdin = new PassThrough(), stderr = new PassThrough();
  let diagnostics = '', output = '';
  stderr.setEncoding('utf8').on('data', chunk => { diagnostics += chunk; });
  stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  const waiting = new Map();
  const reader = createInterface({ input: stdout });
  reader.on('line', line => {
    const message = JSON.parse(line);
    const resolve = waiting.get(message.id);
    if (resolve) { waiting.delete(message.id); resolve(message); }
  });
  const env = { NODE_TLS_REJECT_UNAUTHORIZED: '1', NODE_OPTIONS: '', HTTPS_PROXY: '', NODE_EXTRA_CA_CERTS: '' };
  const run = runProxy({ stdin, stdout, stderr, url: fixture.resource, name: 'echo', store: fixture.store, fetch, env, ...options });
  t.after(async () => { stdin.end(); await run; reader.close(); });
  let nextId = 0;
  const send = (method, params) => {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const alarm = setTimeout(() => reject(new Error('Proxy response missing: ' + method + ': ' + diagnostics)), 3500);
      waiting.set(id, message => { clearTimeout(alarm); resolve(message); });
      stdin.write(JSON.stringify(mcp(method, id, params)) + '\n');
    });
  };
  function notify(method) { stdin.write(JSON.stringify(mcp(method)) + '\n'); }
  function echo() { return send('tools/call', { name: 'echo', arguments: { text: 'fixture echo' } }); }
  return { send, notify, echo, output: () => output, diagnostics: () => diagnostics };
}

async function ready(proxy) {
  assert.equal((await proxy.send('initialize')).result?.protocolVersion, '2025-11-25');
  proxy.notify('notifications/initialized');
}
const echoed = result => assert.equal(result.result?.content[0].text, 'fixture echo', JSON.stringify(result));

function captureStdio(t) {
  const written = [];
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write;
    t.mock.method(stream, 'write', function (chunk, ...args) {
      written.push(String(chunk));
      return original.call(this, chunk, ...args);
    });
  }
  return () => written.join('');
}

function noSecrets(dirs, secrets) {
  for (const dir of dirs) {
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      const data = readFileSync(path, 'utf8');
      for (const secret of secrets) assert.equal(data.includes(secret), false, 'secret in ' + entry.name);
    }
  }
}

test('mcp auth canonicalizes eligible endpoints and preserves pre-authenticated entries', () => {
  assert.equal(oauthResource(http('HTTPS://X.TEST:443/mcp/')), 'https://x.test/mcp');
  assert.equal(oauthResource(http('http://127.0.0.1:1234/mcp')), 'http://127.0.0.1:1234/mcp');
  for (const target of ['http://x.test/mcp', 'https://x.test/mcp?q=1', 'https://x.test/mcp#', 'https://a@x.test/mcp']) {
    assert.equal(oauthResource(http(target)), undefined);
  }
  assert.equal(oauthResource(http('https://x.test/mcp', { AuThOriZaTion: 'Bearer fixture' })), undefined);
});

test('mcp auth explicitly passes the Switchboard state root to the proxy', async t => {
  for (const defaultState of [true, false]) await t.test(defaultState ? 'default state' : 'configured state', t => {
    const { state } = isolated(t, defaultState);
    const resource = 'https://fixture.invalid/mcp';
    const index = { v: 1, servers: [{ resource, names: ['echo'], hosts: ['multica'],
      lastSeen: '2026-01-01T00:00:00.000Z', status: 'signed-in' }] };
    const [proxy] = applyMcpSignIns([http(resource)], index).servers;
    assert.equal(proxy.type, 'stdio');
    assert.equal(proxy.env.XDG_STATE_HOME, state);
  });
});

test('mcp auth discovery, confidential client, callback guard, and no stored OAuth secrets', async t => {
  const stdio = captureStdio(t);
  const f = await setup(t, { clientAuth: 'client_secret_basic', prm: 'trailing' });
  assert.equal((await get(f.ui + '/api/mcp-auth')).status, 401);
  assert.equal((await f.api('/sign-in', { resource: f.resource + '/' })).status, 404);
  const { callback, view } = await f.pair();
  assert.equal(view.issuer, f.issuer);
  assert.equal(view.resource, f.resource);
  assert.equal(view.scope, 'challenge_scope offline_access');
  const authorize = new URL(view.authorizeUrl);
  assert.equal(authorize.searchParams.get('provider'), 'fixture');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorize.searchParams.get('resource'), f.resource + '/');
  assert.match(authorize.searchParams.get('state'), /^[\w-]{43}$/);
  callback.searchParams.set('resource', 'https://untrusted.invalid/');
  callback.searchParams.set('redirect_uri', 'https://untrusted.invalid/');
  callback.searchParams.set('token_endpoint', 'https://untrusted.invalid/');
  const invalidHost = request(callback, { headers: { Host: 'untrusted.invalid' } });
  invalidHost.end();
  const [bad] = await once(invalidHost, 'response');
  bad.resume();
  assert.equal(bad.statusCode, 403);
  const both = await Promise.all([get(callback), get(callback)]);
  assert.deepEqual(both.map(res => res.status).sort(), [200, 400]);
  const winner = both.find(res => res.ok);
  assert.match(winner.headers.get('content-security-policy'), /base-uri 'none'; form-action 'none'; frame-ancestors 'none'/);
  assert.equal(winner.headers.get('cache-control'), 'no-store');
  assert.equal(winner.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(tokenRequests(f).length, 1);
  const [{ body }] = tokenRequests(f);
  assert.equal(body.resource, f.resource + '/');
  assert.equal(body.redirect_uri, f.ui + '/oauth/callback');
  assert.equal((await get(callback)).status, 400);
  assert.equal(authEntry(f.resource).status, 'signed-in');
  assert.equal((await (await f.api('')).json()).servers[0].scope, 'granted_scope');
  assert.ok(readTokens(f.resource, f.key()).clientSecret);
  const doctor = execFileSync(process.execPath, ['dist/cli.js', 'doctor', '--json'], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(doctor).mcpSignIns, [{ resource: f.resource, names: ['echo'], status: 'signed-in' }]);
  const secrets = [...f.secrets, ...f.keyHistory, 'synthetic-private-token-response'];
  for (const secret of secrets) assert.ok(!doctor.includes(secret) && !stdio().includes(secret));
  noSecrets([f.state], secrets);
});

test('mcp auth exchanges, reloads and refreshes colon-delimited tokens', async t => {
  const f = await setup(t, { formatToken: token => 'user:grant:' + token });
  await f.signIn();
  const key = f.key();
  const original = readTokens(f.resource, key);
  assert.equal(original.accessToken, f.access);
  assert.equal(original.refreshToken, f.refresh);

  const proxy = launchProxy(t, f);
  await ready(proxy);
  echoed(await proxy.echo());

  const refreshed = await refreshTokens(f.resource, original.accessToken, f.store, fetch);
  assert.equal(refreshed.status, 'ok');
  const [refreshRequest] = refreshes(f);
  assert.equal(refreshRequest.body.refresh_token, original.refreshToken);
  assert.notEqual(f.access, original.accessToken);
  assert.notEqual(f.refresh, original.refreshToken);
  const rotated = readTokens(f.resource, key);
  assert.equal(rotated.accessToken, f.access);
  assert.equal(rotated.refreshToken, f.refresh);
  echoed(await proxy.echo());
  assert.equal(refreshes(f).length, 1);
});

test('mcp auth rejects malformed tokens during exchange, refresh and reload', async t => {
  const invalidTokens = {
    'empty': '',
    'CR': 'token\r',
    'LF': 'token\n',
    'NUL': 'to\0ken',
    'tab': 'to\tken',
    'DEL': 'to\x7fken',
    'space': 'to ken',
    'non-ASCII': 'tok\u00e9n',
    'over limit': 'x'.repeat(16 * 1024 + 1),
  };
  for (const [label, invalid] of Object.entries(invalidTokens)) {
    for (const [kind, field] of [['access-token', 'accessToken'], ['refresh-token', 'refreshToken']]) {
      await t.test(kind + ' with ' + label, async t => {
        const formatToken = (token, prefix) => prefix === kind ? invalid : token;
        const f = await setup(t, { formatToken });
        const { callback } = await f.pair();
        const response = await get(callback);
        assert.equal(response.status, 400);
        assert.match(await response.text(), /invalid_token_response/);
        assert.equal(existsSync(tokenPath(f.resource)), false);

        delete f.options.formatToken;
        await f.signIn();
        const key = f.key();
        const original = readTokens(f.resource, key);
        f.options.formatToken = formatToken;
        const refreshed = await refreshTokens(f.resource, original.accessToken, f.store, fetch);
        assert.deepEqual(refreshed, { status: 'transient' });
        assert.equal(refreshes(f).length, 1);
        assert.deepEqual(readTokens(f.resource, key), original);

        writeTokens({ ...original, [field]: invalid }, key);
        assert.throws(() => readTokens(f.resource, key), { message: 'Invalid token file' });
      });
    }
  }
});

test('mcp auth rejects unknown, expired, failed and wrong-issuer callbacks without token exchange', async t => {
  const stdio = captureStdio(t);
  const f = await setup(t);
  assert.equal((await get(f.ui + '/oauth/callback?state=' + 'a'.repeat(43))).status, 400);
  const wrong = (await f.pair()).callback;
  wrong.searchParams.set('iss', 'https://other.invalid');
  assert.match(await (await get(wrong)).text(), /iss_mismatch/);
  const denied = (await f.pair()).callback;
  denied.searchParams.set('error', 'access_denied');
  denied.searchParams.set('error_description', '<script>synthetic-error-description</script>');
  const page = await (await get(denied)).text();
  assert.match(page, /access_denied/);
  assert.doesNotMatch(page, /script|synthetic-error-description/);
  assert.equal((await get(denied)).status, 400);
  const expired = (await f.pair()).callback;
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 600_001);
  const response = await get(expired);
  assert.equal(response.status, 400);
  assert.match(await response.text(), /expired/);
  assert.equal(tokenRequests(f).length, 0);
  const secrets = [...f.secrets, 'synthetic-error-description'];
  for (const secret of secrets) assert.ok(!stdio().includes(secret));
  noSecrets([f.state], secrets);
});

test('mcp auth refuses discovery before registration', async t => {
  for (const [options, error, unsupported] of [
    [{ prm: 'wrong' }, 'resource_mismatch', true], [{ prm: 'origin' }, 'resource_mismatch', true],
    [{ prm: 'child' }, 'resource_mismatch', true], [{ wrongIssuer: true }, 'issuer_mismatch'],
    [{ noPkce: true }, 'no_pkce'], [{ noRegistration: true }, 'no_registration', true],
    [{ crossOrigin: true }, 'no_metadata'],
  ]) await t.test(JSON.stringify(options), async t => {
    const f = await setup(t, options);
    const response = await f.start();
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error });
    assert.equal(f.requests.some(req => req.path === '/register'), false);
    assert.equal(f.keys.size, 0);
    assert.equal(authEntry(f.resource).status, unsupported ? 'unsupported' : 'unknown');
  });
});

test('mcp auth probes step-up scope without credentials', async t => {
  const f = await setup(t, { probeScope: true });
  assert.equal((await (await f.api('')).json()).probing, true);
  for (let attempt = 0; attempt < 50 && authEntry(f.resource).status === 'unknown'; attempt++) await delay(10);
  const row = authEntry(f.resource);
  assert.equal(row.status, 'needs-sign-in');
  assert.equal(row.stepUpScope, 'step_up');
  assert.equal(f.requests[0].headers.authorization, undefined);
  assert.equal((await (await f.start()).json()).scope, 'step_up offline_access');
});

test('mcp auth refuses unsafe env in Settings and in the built proxy', async t => {
  const f = await setup(t);
  const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  try {
    const response = await f.start();
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'unsafe_environment', variable: 'NODE_TLS_REJECT_UNAUTHORIZED' });
    assert.equal((await (await f.api('')).json()).probing, false);
  } finally {
    if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before;
  }
  for (const [variable, value] of Object.entries({ NODE_TLS_REJECT_UNAUTHORIZED: '0', HTTPS_PROXY: f.origin, NODE_EXTRA_CA_CERTS: '/dev/null' })) {
    const child = spawn(process.execPath, ['dist/mcp-proxy.js'], {
      env: { [variable]: value, SWITCHBOARD_MCP_URL: f.resource, SWITCHBOARD_MCP_NAME: 'echo' }, timeout: 3000,
    });
    const out = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.resume();
    child.stdin.end(JSON.stringify(mcp('initialize', 1)) + '\n');
    assert.deepEqual(await once(child, 'close'), [0, null]);
    const reply = JSON.parse(Buffer.concat(out).toString());
    assert.equal(reply.error.code, -32000);
    assert.match(reply.error.message, new RegExp(variable));
  }
  assert.equal(f.requests.length, 0);
});

test('mcp proxy round-trips JSON and SSE, filters headers, and recovers an expired session', async t => {
  for (const sse of [false, true]) await t.test(sse ? 'SSE' : 'JSON', async t => {
    const f = await setup(t, { sse, expireSession: sse });
    await f.signIn();
    const original = http(f.resource + '/', { 'mcp-session-id': 'evil', 'content-type': 'text/plain', cookie: 'x=1', 'x-custom': 'ok' });
    const [entry] = applyMcpSignIns([original], readMcpAuthIndex()).servers;
    assert.equal(entry.env.SWITCHBOARD_MCP_URL, f.resource);
    assert.equal(entry.env.SWITCHBOARD_MCP_HEADERS, '{"x-custom":"ok"}');
    const keys = ['SWITCHBOARD_MCP_URL', 'SWITCHBOARD_MCP_NAME', 'SWITCHBOARD_MCP_HEADERS', 'HOME', 'XDG_STATE_HOME',
      'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS', 'NODE_USE_ENV_PROXY', 'SSL_CERT_FILE',
      'SSL_CERT_DIR', 'OPENSSL_CONF', 'HOSTALIASES', 'LOCALDOMAIN', 'RES_OPTIONS',
      'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
    assert.deepEqual(Object.keys(entry.env).sort(), keys.sort());
    assert.equal(entry.env.NODE_TLS_REJECT_UNAUTHORIZED, '1');
    const proxy = launchProxy(t, f, { headers: entry.env.SWITCHBOARD_MCP_HEADERS, env: entry.env });
    await ready(proxy);
    assert.equal((await proxy.send('tools/list')).result.tools[0].name, 'echo');
    echoed(await proxy.echo());
    const calls = f.requests.filter(req => req.body?.method === 'tools/call');
    assert.equal(calls.length, sse ? 2 : 1);
    for (const call of calls) {
      assert.equal(call.path, '/mcp');
      assert.equal(call.headers.authorization, 'Bearer ' + f.access);
      assert.equal(call.headers['x-custom'], 'ok');
      assert.equal(call.headers['content-type'], 'application/json');
      assert.match(call.headers['mcp-session-id'], /^fixture-session-/);
      assert.equal(call.headers['mcp-protocol-version'], '2025-11-25');
      assert.equal(call.headers.cookie, undefined);
    }
    if (sse) assert.notEqual(calls[0].headers['mcp-session-id'], calls[1].headers['mcp-session-id']);
    assert.ok(!proxy.output().includes(f.access) && !proxy.diagnostics().includes(f.access));
  });
});

test('mcp proxy rejects an invalid session id and never sends it back', async t => {
  const f = await setup(t, { invalidSession: true });
  await f.signIn();
  const proxy = launchProxy(t, f);
  const initialization = await proxy.send('initialize');
  assert.equal(initialization.error.code, -32000);
  assert.match(initialization.error.message, /invalid session/);
  await proxy.echo();
  assert.ok(f.requests.every(req => !req.headers['mcp-session-id']));
});

test('mcp proxy refreshes short-lived credentials once across overlapping clients', async t => {
  const f = await setup(t, { expiresIn: 2, clientAuth: 'client_secret_post', prm: 'trailing' });
  await f.signIn();
  const one = launchProxy(t, f), two = launchProxy(t, f);
  await Promise.all([ready(one), ready(two)]);
  const original = f.refresh;
  const tokens = readTokens(f.resource, f.key());
  await delay(Math.max(0, tokens.expiresAt - Date.now()) + 25);
  const results = await Promise.all([one.echo(), two.echo()]);
  results.forEach(echoed);
  assert.equal(refreshes(f).length, 1);
  assert.equal(readTokens(f.resource, f.key()).refreshToken, f.refresh);
  assert.notEqual(f.refresh, original);
});

test('mcp proxy stops after permanent refresh failure or a rejection of refreshed credentials', async t => {
  for (const opts of [{ refreshFail: 'permanent' }, { rejectBearer: true }]) await t.test(JSON.stringify(opts), async t => {
    const f = await setup(t, opts);
    await f.signIn();
    const proxy = launchProxy(t, f);
    await ready(proxy);
    if (opts.refreshFail) f.options.rejectBearer = true;
    const result = await proxy.echo();
    assert.equal(result.error.code, -32001);
    assert.match(result.error.message, /sign in again/);
    assert.equal(authEntry(f.resource).status, 'sign-in-again');
    assert.equal(authEntry(f.resource).lastError, 'refresh_failed');
    assert.equal(f.keys.size, 0);
    assert.equal(existsSync(tokenPath(f.resource)), false);
    for (let attempt = 0; attempt < 3; attempt++) assert.equal((await proxy.echo()).error.code, -32001);
    assert.equal(refreshes(f).length, 1);
  });
});

test('mcp auth sign-out revokes when possible and immediately stops running proxies', async t => {
  for (const revokeFail of [false, true]) await t.test(revokeFail ? 'failed revoke' : 'successful revoke', async t => {
    const f = await setup(t, { revokeFail, clientAuth: 'client_secret_post' });
    await f.signIn();
    const proxy = launchProxy(t, f);
    await ready(proxy);
    echoed(await proxy.echo());
    const response = await f.api('/sign-out', { resource: f.resource });
    assert.deepEqual(await response.json(), { status: 'needs-sign-in', revoked: !revokeFail });
    const requests = f.requests.length;
    assert.equal((await proxy.echo()).error.code, -32001);
    assert.equal((await refreshTokens(f.resource, f.access, f.store, fetch)).status, 'signed-out');
    assert.equal(f.requests.length, requests);
    assert.deepEqual(f.requests.filter(req => req.path === '/revoke').map(req => req.body.token_type_hint),
      ['refresh_token', 'access_token']);
    assert.equal(authEntry(f.resource).status, 'needs-sign-in');
    assert.equal(f.keys.size, 0);
    assert.equal(existsSync(tokenPath(f.resource)), false);
    const original = http(f.resource);
    assert.equal(applyMcpSignIns([original], readMcpAuthIndex()).servers[0], original);
    noSecrets([f.state], [...f.secrets, ...f.keyHistory, 'synthetic-private-token-response']);
  });
});

test('mcp auth signs out while a refresh is rotating credentials', async t => {
  const gate = Promise.withResolvers();
  const f = await setup(t, { refreshGate: gate.promise, rejectBearer: true });
  await f.signIn();
  const proxy = launchProxy(t, f);
  await ready(proxy);
  const call = proxy.echo();
  let end;
  try {
    for (let i = 0; i < 50 && !refreshes(f).length; i++) await delay(10);
    assert.equal(refreshes(f).length, 1);
    end = f.api('/sign-out', { resource: f.resource });
    for (let i = 0; i < 50 && authEntry(f.resource)?.status === 'signed-in'; i++) await delay(10);
    assert.equal(authEntry(f.resource).status, 'needs-sign-in');
  } finally { gate.resolve(); }
  assert.equal((await call).error.code, -32001);
  assert.deepEqual(await (await end).json(), { status: 'needs-sign-in', revoked: true });
  assert.equal(f.requests.filter(req => req.path === '/revoke')[0].body.token, f.refresh);
  assert.equal(f.keys.size, 0);
  assert.equal(authEntry(f.resource).status, 'needs-sign-in');
});

test('mcp auth sign-out reports a conflict when a sign-in finishes first', async t => {
  const f = await setup(t);
  await f.signIn();
  const { callback } = await f.pair();
  const storing = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const setKey = f.store.setKey;
  t.mock.method(f.store, 'setKey', async (id, key) => {
    storing.resolve();
    await finish.promise;
    await setKey(id, key);
  });
  const signIn = get(callback);
  await Promise.race([storing.promise, signIn.then(() => assert.fail('Callback finished before writing its key'))]);

  let signOut;
  try {
    signOut = f.api('/sign-out', { resource: f.resource });
    for (let i = 0; i < 50 && authEntry(f.resource)?.status === 'signed-in'; i++) await delay(10);
    assert.equal(authEntry(f.resource).status, 'needs-sign-in');
  } finally { finish.resolve(); }

  assert.equal((await signIn).status, 200);
  const result = await signOut;
  assert.equal(result.status, 409);
  assert.deepEqual(await result.json(), { error: 'sign_out_conflict', status: 'signed-in', revoked: false });
  assert.equal((await (await f.api('')).json()).servers[0].status, 'signed-in');
  assert.equal(readTokens(f.resource, f.key()).accessToken, f.access);
  assert.equal(f.requests.some(req => req.path === '/revoke'), false);

  const retry = await f.api('/sign-out', { resource: f.resource });
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { status: 'needs-sign-in', revoked: true });
});

test('mcp proxy backs off a transient refresh and records a valid step-up challenge', async t => {
  await t.test('refresh backoff', async t => {
    const f = await setup(t, { refreshFail: 'transient', rejectBearer: true });
    await f.signIn();
    const proxy = launchProxy(t, f);
    await ready(proxy);
    assert.equal((await proxy.echo()).error.code, -32001);
    assert.equal((await proxy.echo()).error.code, -32001);
    assert.equal(refreshes(f).length, 1);
    assert.equal(authEntry(f.resource).status, 'signed-in');
    assert.ok(readTokens(f.resource, f.key()));
  });
  await t.test('step-up', async t => {
    const f = await setup(t, { requireMoreScope: true });
    await f.signIn();
    const proxy = launchProxy(t, f);
    await ready(proxy);
    const result = await proxy.echo();
    assert.equal(result.error.code, -32001);
    assert.match(result.error.message, /needs more access/);
    assert.equal(authEntry(f.resource).status, 'sign-in-again');
    assert.equal(authEntry(f.resource).stepUpScope, 'step_up');
    assert.equal((await (await f.start()).json()).scope, 'step_up offline_access');
  });
});

test('mcp auth preserves credentials when reading the token file fails temporarily', async t => {
  const f = await setup(t);
  await f.signIn();
  const path = tokenPath(f.resource);
  const saved = readFileSync(path);
  const key = f.key();
  const open = fs.openSync;
  let failure = 'EMFILE';
  const stub = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === path && failure) throw Object.assign(new Error('fixture token read failed'), { code: failure });
    return open(file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });

  const proxy = launchProxy(t, f);
  // Each upstream request fails while the same saved credentials remain available for retry.
  for (const code of ['EMFILE', 'EIO', 'EACCES']) {
    failure = code;
    const result = await proxy.send('initialize');
    failure = undefined;
    assert.equal(existsSync(path), true, code);
    assert.deepEqual(f.key(), key);
    assert.equal(authEntry(f.resource).status, 'signed-in');
    assert.deepEqual(readFileSync(path), saved);
    assert.equal(result.error?.code, -32000, code);
  }
  await ready(proxy);
  echoed(await proxy.echo());

  atomicJson(indexPath(), { v: 1, servers: [] });
  failure = 'EIO';
  const list = await f.api('');
  failure = undefined;
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).servers, []);
  assert.deepEqual(readFileSync(path), saved);
  assert.deepEqual(f.key(), key);
  assert.equal((await (await f.api('')).json()).servers[0].status, 'signed-in');
});

test('mcp proxy invalidates unsafe and tampered token envelopes', async t => {
  for (const variant of ['symlink', 'mode', 'unreadable wrong owner', 'json', 'moved', 'inner']) await t.test(variant, async t => {
    const f = await setup(t);
    await f.signIn();
    const path = tokenPath(f.resource);
    if (variant === 'symlink') {
      renameSync(path, path + '.good');
      symlinkSync(path + '.good', path);
    } else if (variant === 'mode') {
      chmodSync(path, 0o644);
    } else if (variant === 'unreadable wrong owner') {
      const { openSync, lstatSync } = fs;
      const open = t.mock.method(fs, 'openSync', (file, ...args) => {
        if (file === path) throw Object.assign(new Error('fixture access denied'), { code: 'EACCES' });
        return openSync(file, ...args);
      });
      const stat = t.mock.method(fs, 'lstatSync', (file, ...args) => {
        const info = lstatSync(file, ...args);
        if (file === path && info) info.uid = process.getuid() + 1;
        return info;
      });
      syncBuiltinESMExports();
      t.after(() => { open.mock.restore(); stat.mock.restore(); syncBuiltinESMExports(); });
    } else if (variant === 'json') {
      writeFileSync(path, 'invalid json');
    } else if (variant === 'moved') {
      const other = f.origin + '/other';
      await recordMcpServers([http(other, {}, 'other')], 'acp');
      const index = readMcpAuthIndex();
      authEntry(other, index).status = 'signed-in';
      atomicJson(indexPath(), index);
      const otherKey = randomBytes(32);
      await f.store.setKey(sha256(other), otherKey);
      renameSync(path, tokenPath(other));
      const proxy = launchProxy(t, f, { url: other });
      assert.equal((await proxy.send('initialize')).error.code, -32001);
      assert.equal(authEntry(other).lastError, 'token_file_invalid');
      assert.equal(f.key().length, 32);
      assert.equal(existsSync(tokenPath(other)), false);
      return;
    } else {
      const tokens = readTokens(f.resource, f.key());
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', f.key(), iv);
      cipher.setAAD(Buffer.from('switchboard.mcp-oauth:v1:' + f.resource));
      const data = Buffer.concat([cipher.update(JSON.stringify({ ...tokens, resource: f.origin })), cipher.final()]);
      atomicJson(path, { v: 1, resource: f.resource, iv: iv.toString('base64'), data: data.toString('base64'),
        tag: cipher.getAuthTag().toString('base64') });
    }
    const proxy = launchProxy(t, f);
    assert.equal((await proxy.send('initialize')).error.code, -32001);
    assert.equal(authEntry(f.resource).status, 'sign-in-again');
    assert.equal(authEntry(f.resource).lastError, 'token_file_invalid');
    assert.equal(existsSync(path), false);
    assert.equal(f.keys.size, 0);
  });
});

test('mcp auth preserves a full index and restores an orphaned credential', async t => {
  const f = await setup(t);
  await f.signIn();
  const original = readMcpAuthIndex();
  const rows = Array.from({ length: 49 }, (_, i) => ({ ...original.servers[0], issuer: undefined, resource: `https://server-${i}.invalid/mcp` }));
  atomicJson(indexPath(), { v: 1, servers: [...original.servers, ...rows] });
  const newServer = http('https://fresh.invalid/mcp');
  const index = await recordMcpServers([newServer], 'cli');
  assert.equal(index.servers.length, 50);
  assert.equal(applyMcpSignIns([newServer], index).servers[0], newServer);
  assert.equal((await (await f.api('')).json()).full, true);
  atomicJson(indexPath(), { v: 1, servers: rows });
  assert.equal((await (await f.api('')).json()).servers.find(row => row.resource === f.resource).status, 'signed-in');
  assert.equal((await f.api('/sign-out', { resource: f.resource })).status, 200);
  assert.equal(existsSync(tokenPath(f.resource)), false);
  assert.equal(f.keys.size, 0);
  for (const malformed of ['symlink', 'json']) {
    if (malformed === 'symlink') {
      renameSync(indexPath(), indexPath() + '.good');
      symlinkSync(indexPath() + '.good', indexPath());
    } else {
      rmSync(indexPath());
      writeFileSync(indexPath(), 'invalid json', { mode: 0o600 });
    }
    assert.deepEqual(readMcpAuthIndex().servers, []);
    assert.equal(applyMcpSignIns([newServer], readMcpAuthIndex()).servers[0], newServer);
  }
});

test('secret store isolates arguments, environment, stderr, and child lifetime', async t => {
  const f = await setup(t);
  await f.signIn();
  const dir = join(f.root, 'security');
  mkdirSync(dir);
  const helper = join(dir, 'security.mjs');
  const script = readFileSync(new URL('./fixtures/fake-security.mjs', import.meta.url), 'utf8')
    .replace('#!/usr/bin/env node', '#!' + process.execPath);
  writeFileSync(helper, script, { mode: 0o700 });
  chmodSync(helper, 0o700);
  writeFileSync(join(dir, 'mode'), 'normal');
  const store = keychainStore({ securityPath: helper });
  const id = sha256(f.resource);
  assert.equal(await store.getKey(id), undefined);
  await store.setKey(id, f.key());
  assert.deepEqual(await store.getKey(id), f.key());
  await store.deleteKey(id);
  assert.equal(await store.getKey(id), undefined);
  await store.setKey(id, f.key());
  writeFileSync(join(dir, 'mode'), 'hang');
  const pidPath = join(dir, 'pid');
  const timeoutMs = 500;
  const timedStore = keychainStore({ securityPath: helper, timeoutMs });
  const realTimeout = setTimeout;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const expired = assert.rejects(timedStore.getKey(id), { code: 'keychain_unavailable' });
  const deadline = performance.now() + 15_000;
  let pid;
  try {
    while (performance.now() < deadline) {
      pid = existsSync(pidPath) && Number(readFileSync(pidPath, 'utf8'));
      if (pid > 1) break;
      await new Promise(resolve => realTimeout(resolve, 10));
    }
    t.mock.timers.tick(timeoutMs);
    await expired;
  } finally {
    t.mock.timers.reset();
  }
  assert.ok(pid > 1, 'the fake Keychain helper reached its hang before the deadline');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });

  writeFileSync(join(dir, 'mode'), 'malformed');
  await assert.rejects(store.getKey(id), { code: 'keychain_unavailable' });
  const proxy = launchProxy(t, f, { store });
  const result = await proxy.send('initialize');
  assert.equal(result.error.code, -32001);
  assert.equal(authEntry(f.resource).lastError, 'keychain_unavailable');
  assert.equal(authEntry(f.resource).status, 'signed-in');
  assert.ok(!proxy.output().includes(f.key().toString('hex')));
  assert.ok(!proxy.diagnostics().includes(f.key().toString('hex')));
});

async function shimRun(f, routes, requiredHostTools) {
  const cwd = join(f.root, 'work'), host = join(f.root, 'host'), config = join(f.config, 'switchboard');
  for (const dir of [cwd, host, config]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const settings = join(host, 'mcp.json');
  const classRoutes = [];
  const accounts = routes.map(([provider, home], index) => {
    const go = provider === 'opencode-go';
    const id = 'fixture-' + index;
    const route = provider === 'claude' ? { model: 'haiku', effort: null }
      : go ? { model: 'opencode-go/deepseek-v4.1-flash', effort: 'max' } : { model: 'gpt-6.2-sol', effort: 'xhigh' };
    classRoutes.push({ account: id, ...route });
    mkdirSync(join(config, home), { recursive: true });
    if (go) {
      const auth = join(config, home, 'data/opencode');
      mkdirSync(auth, { recursive: true });
      writeFileSync(join(auth, 'auth.json'), '{"opencode-go":{"type":"api","key":"fixture-go-key"}}', { mode: 0o600 });
    }
    return { id, provider, home, bin: resolve('test/fake-cli', go ? 'opencode' : provider), ...(go && { overageOffConfirmed: true }) };
  });
  atomicJson(join(config, 'config.json'), { version: 1, accounts, classes: [{ name: 'coding', routes: classRoutes, requiredHostTools }] });
  writeFileSync(settings, JSON.stringify({ mcpServers: { echo: { type: 'http', url: f.resource + '/' } } }), { mode: 0o600 });
  const child = spawn(process.execPath, ['--import', resolve('test/go-usage-stub.mjs'), resolve('dist/shim/claude.js'), '-p',
    '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--model', 'coding', '--strict-mcp-config',
    '--mcp-config', settings], { cwd, env: { ...process.env, TMPDIR: f.root }, timeout: 15_000 });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content: 'fixture task' } }) + '\n');
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null);
  const output = stdout.trim().split('\n').map(JSON.parse);
  const log = readFileSync(join(f.state, 'switchboard/runs.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).at(-1);
  return { code, output, stderr, cwd, log };
}

test('mcp auth withholds optional tools on Claude, Codex, and OpenCode and stops required runs', async t => {
  const f = await setup(t);
  const index = readMcpAuthIndex();
  authEntry(f.resource, index).status = 'sign-in-again';
  atomicJson(indexPath(), index);
  for (const [provider, mode, artifact] of [
    ['claude', 'mcp-snapshot', 'claude-mcp-snapshot.json'], ['codex', 'mcp-capture', 'codex-mcp.jsonl'],
    ['opencode-go', 'go-mcp-capture', 'go-mcp.jsonl'],
  ]) {
    const { code, log, cwd, stderr } = await shimRun(f, [[provider, mode]]);
    assert.equal(code, 0, stderr);
    assert.equal(log.outcome, 'ok');
    assert.doesNotMatch(readFileSync(join(cwd, artifact), 'utf8'), /"echo"/);
    if (provider !== 'claude') assert.deepEqual(log.attempts[0].hostTools.unavailable,
      [{ name: 'echo', cause: 'sign-in required' }]);
  }
  for (const required of ['echo', '*']) {
    const { code, log, output } = await shimRun(f, [['claude', 'mcp-snapshot'], ['codex', 'mcp-capture']], [required]);
    assert.equal(code, 1);
    assert.equal(log.outcome, 'failed');
    assert.deepEqual(log.attempts, []);
    assert.match(JSON.stringify(output), /echo needs you to sign in again/);
  }
});

test('mcp proxy loads the Switchboard sign-in under OpenCode account state', async t => {
  for (const defaultState of [true, false]) await t.test(defaultState ? 'default state' : 'configured state', async t => {
    const f = await setup(t, { defaultState });
    await f.signIn();
    const keys = Object.fromEntries([...f.keys].map(([id, key]) => [id, key.toString('hex')]));
    atomicJson(join(f.state, '..', 'fixture-keys.json'), keys);
    const { code, stderr, output } = await shimRun(f, [['opencode-go', 'go-mcp-oauth']]);
    assert.equal(code, 0, stderr + '\n' + JSON.stringify(output));
    const calls = f.requests.filter(req => req.body?.method === 'tools/call');
    assert.deepEqual(calls.map(req => req.body.params.arguments.text), ['opencode fixture']);
    assert.equal(calls[0].headers.authorization, 'Bearer ' + f.access);
  });
});

test('mcp auth survives Codex to OpenCode failover without disclosing OAuth credentials', async t => {
  const f = await setup(t, { clientAuth: 'client_secret_basic' });
  await f.signIn();
  atomicJson(join(f.root, 'fixture-keys.json'), Object.fromEntries([...f.keys].map(([id, key]) => [id, key.toString('hex')])));
  const { code, log, cwd, stderr, output } = await shimRun(f, [['codex', 'mcp-host-oauth-cap'], ['opencode-go', 'go-mcp-oauth']]);
  assert.equal(code, 0, stderr + '\n' + JSON.stringify(output));
  assert.deepEqual(log.attempts.map(({ provider, outcome }) => [provider, outcome]),
    [['codex', 'cap'], ['opencode-go', 'ok']]);
  const calls = f.requests.filter(req => req.body?.method === 'tools/call');
  assert.deepEqual(calls.map(req => req.body.params.arguments.text), ['codex fixture', 'opencode fixture']);
  assert.notEqual(calls[0].headers['mcp-session-id'], calls[1].headers['mcp-session-id']);
  assert.ok(calls.every(req => req.headers.authorization === 'Bearer ' + f.access && req.path === '/mcp'));
  const secrets = [...f.secrets, ...f.keyHistory, 'synthetic-private-token-response'];
  for (const secret of secrets) assert.ok(!stderr.includes(secret) && !JSON.stringify(output).includes(secret));
  noSecrets([f.state, f.config, cwd], secrets);
});

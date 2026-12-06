import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { saveConfig } from '../dist/config.js';
import { recordMcpServers, updateAuthEntry } from '../dist/mcp-auth.js';
import { storeKeyCredential } from '../dist/mcp-keys.js';
import { runProxy } from '../dist/mcp-proxy.js';
import { createUiServer } from '../dist/ui/server.js';
import { startGatewayMcpFixture } from './fixtures/gateway-mcp-server.mjs';
import { startOAuthMcpFixture } from './fixtures/oauth-mcp-server.mjs';
import { uiHeaders } from './ui-access.mjs';

const mcp = (method, id, params = {}) => ({
  jsonrpc: '2.0',
  ...(id === undefined ? {} : { id }),
  method,
  ...(id === undefined ? {} : { params }),
});

function isolatedState(t) {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-gateway-apps-'));
  const home = join(root, 'home');
  const config = join(root, 'config');
  const state = join(root, 'state');
  for (const dir of [home, config, state]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const before = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: config, XDG_STATE_HOME: state });
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const keys = new Map();
  const store = {
    async getKey(id) { return keys.get(id); },
    async setKey(id, key) { keys.set(id, key); },
    async deleteKey(id) { keys.delete(id); },
  };
  return { root, keys, store };
}

function launchProxy(t, resource, store, options = {}) {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const stderr = new PassThrough();
  let diagnostics = '';
  stderr.setEncoding('utf8').on('data', chunk => { diagnostics += chunk; });
  const waiting = new Map();
  const reader = createInterface({ input: stdout });
  reader.on('line', line => {
    const message = JSON.parse(line);
    const resolve = waiting.get(message.id);
    if (resolve) { waiting.delete(message.id); resolve(message); }
  });
  const env = { NODE_TLS_REJECT_UNAUTHORIZED: '1', NODE_OPTIONS: '', HTTPS_PROXY: '', NODE_EXTRA_CA_CERTS: '' };
  const run = runProxy({
    stdin, stdout, stderr, url: resource, name: 'gw', store, credential: 'none', fetch, env, ...options,
  });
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
  const notify = method => { stdin.write(JSON.stringify(mcp(method)) + '\n'); };
  return { send, notify, diagnostics: () => diagnostics };
}

async function startSettings(t, store, options = {}) {
  const opts = typeof options === 'function' ? { now: options } : options;
  const { server, connectKey } = createUiServer({
    mcpAuth: {
      store,
      keys: store,
      fetch: opts.fetch ?? fetch,
      lookup: opts.lookup,
      now: opts.now ?? (() => Date.now()),
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(origin, connectKey);
  const api = (path, payload, method = 'POST') => fetch(origin + '/api/' + path, {
    method: payload === undefined ? 'GET' : method,
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(5000),
  });
  const save = async config => {
    const { revision } = await (await api('config')).json();
    const res = await api('config', { config, revision }, 'PUT');
    assert.equal(res.status, 200, await res.clone().text());
  };
  return { origin, api, save };
}

test('proxy filter strips disallowed tools and surfaces when apps is set, and rejects invalid app lists before connecting', async t => {
  const { store } = isolatedState(t);
  const fixture = await startGatewayMcpFixture({ nextCursor: 'page-2' });
  t.after(fixture.close);

  const proxy = launchProxy(t, fixture.resource, store, { apps: ['alpha', 'beta'] });
  const init = await proxy.send('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  });
  assert.deepEqual(Object.keys(init.result.capabilities), ['tools']);
  assert.equal(init.result.instructions, 'Gateway instructions for alpha, beta, gamma.');
  proxy.notify('notifications/initialized');

  const listed = await proxy.send('tools/list', {});
  assert.deepEqual(listed.result.tools.map(tool => tool.name), ['alpha_one', 'alpha_two', 'beta_one']);
  assert.equal(listed.result.nextCursor, 'page-2');

  const okCall = await proxy.send('tools/call', { name: 'alpha_one', arguments: { x: 1 } });
  assert.equal(JSON.parse(okCall.result.content[0].text).called, 'alpha_one');

  for (const blocked of ['gamma_one', 'gw_call_read']) {
    const res = await proxy.send('tools/call', { name: blocked, arguments: {} });
    assert.equal(res.error.code, -32602);
    assert.equal(res.error.message, `gw: tool ${blocked} is not enabled for this class`);
  }
  assert.equal(fixture.requests.filter(req => req.body?.method === 'tools/call').length, 1);

  for (const method of ['resources/list', 'prompts/list', 'completion/complete']) {
    const res = await proxy.send(method, {});
    assert.equal(res.error.code, -32601);
  }
  assert.equal(fixture.requests.some(req => ['resources/list', 'prompts/list', 'completion/complete'].includes(req.body?.method)), false);

  // Bad SWITCHBOARD_MCP_APPS values fail every request and send nothing to the fixture.
  for (const bad of [[], [''], ['alpha', ''], ['Al_pha'], Array.from({ length: 31 }, (_, i) => `app-${i}`)]) {
    const beforeCount = fixture.requests.length;
    const badProxy = launchProxy(t, fixture.resource, store, { apps: bad });
    const res = await badProxy.send('initialize', {});
    assert.equal(res.error.code, -32000);
    assert.match(res.error.message, /invalid app filter/);
    assert.equal(fixture.requests.length, beforeCount);
  }

  // Subprocess CLI entry reads SWITCHBOARD_MCP_APPS and SWITCHBOARD_MCP_AUTH=none.
  async function spawnProxy(appsEnv, requests) {
    const child = spawn(process.execPath, [resolve('dist/mcp-proxy.js')], {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        XDG_STATE_HOME: process.env.XDG_STATE_HOME,
        SWITCHBOARD_MCP_URL: fixture.resource,
        SWITCHBOARD_MCP_NAME: 'gw',
        SWITCHBOARD_MCP_AUTH: 'none',
        SWITCHBOARD_MCP_APPS: appsEnv,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out = [];
    const rl = createInterface({ input: child.stdout });
    rl.on('line', line => out.push(JSON.parse(line)));
    for (const req of requests) child.stdin.write(JSON.stringify(req) + '\n');
    child.stdin.end();
    const [code] = await once(child, 'close');
    rl.close();
    assert.equal(code, 0);
    return out;
  }

  const cliReplies = await spawnProxy('alpha', [
    mcp('initialize', 1, { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'cli', version: '1' } }),
    mcp('notifications/initialized'),
    mcp('tools/list', 2, {}),
    mcp('tools/call', 3, { name: 'beta_one', arguments: {} }),
  ]);
  const listReply = cliReplies.find(r => r.id === 2);
  const callReply = cliReplies.find(r => r.id === 3);
  assert.deepEqual(listReply.result.tools.map(t => t.name), ['alpha_one', 'alpha_two']);
  assert.equal(callReply.error.code, -32602);

  const beforeEmpty = fixture.requests.length;
  const badCliReplies = await spawnProxy('', [mcp('initialize', 1, {})]);
  assert.equal(badCliReplies[0].error.code, -32000);
  assert.equal(fixture.requests.length, beforeEmpty);
});

test('GET /api/gateway-apps discovers apps, enforces auth/caching/same-origin links, and projects usedBy', async t => {
  const { store } = isolatedState(t);
  let clock = 1_000_000;
  const gwOrigin = 'https://gw.example';
  const gwResource = `${gwOrigin}/mcp`;

  const gw = await startGatewayMcpFixture({
    keyHeader: 'x-api-key',
    keyValue: 'synthetic-gateway-key',
    apps: () => [
      { id: ' alpha ', name: 'Padded Alpha', description: 'Fixture app', available: true },
      { id: 'alpha', name: 'Alpha', description: 'Alpha workspace', available: true },
      { id: 'beta', name: 'Beta', description: 'Beta analytics', available: true },
      {
        id: 'gamma',
        name: 'Gamma',
        description: 'Gamma integration',
        available: false,
        reason: `Setup at ${gwOrigin}/connect/gamma?from=switchboard`,
      },
      {
        id: 'delta',
        name: 'Delta',
        description: 'Delta',
        available: false,
        reason: `Cross origin https://other.example.test/connect/${'x'} and same ${gwOrigin}/ignored`,
      },
      {
        id: 'http-link',
        name: 'HttpLink',
        description: 'HTTP setup link',
        available: false,
        reason: 'Setup at http://gw.example/connect/http-link',
      },
      { id: 'gw', name: 'Self', description: 'Matches prefix', available: true },
      { id: 'Bad_Id', name: 'Bad', description: 'Invalid app id', available: true },
      { id: 'empty', name: 'Empty', description: 'No listed tools', available: true },
    ],
  });
  t.after(gw.close);

  const ui = await startSettings(t, store, {
    now: () => clock,
    lookup: async () => [{ address: '127.0.0.1' }],
    fetch: (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(gwOrigin)) {
        const rewritten = gw.origin + url.slice(gwOrigin.length);
        return fetch(input instanceof Request ? new Request(rewritten, input) : rewritten, init);
      }
      return fetch(input, init);
    },
  });

  const plain = await startOAuthMcpFixture({ open: true });
  t.after(plain.close);

  const signedOut = await startGatewayMcpFixture({ token: 'never-sent' });
  t.after(signedOut.close);

  // Require auth cookie + browser proof.
  const unauth = await fetch(ui.origin + '/api/gateway-apps');
  assert.equal(unauth.status, 401);

  const baseConfig = {
    version: 1,
    accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
    toolServers: [
      { name: 'gw', type: 'http', url: gwResource },
      { name: 'plain', type: 'http', url: plain.resource },
      { name: 'locked', type: 'http', url: signedOut.resource },
      { name: 'local', type: 'stdio', command: 'fixture-tool' },
    ],
    toolSets: [{ name: 'marketing', servers: ['gw/alpha'] }],
    classes: [
      { name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }], tools: [{ set: 'marketing' }] },
      { name: 'review', routes: [{ account: 'fixture', model: 'haiku', effort: null }], tools: [{ server: 'gw/beta' }] },
    ],
  };
  await ui.save(baseConfig);

  await recordMcpServers([{ type: 'http', name: 'gw', url: gwResource, headers: {} }], 'switchboard');
  await updateAuthEntry(gwResource, row => { row.auth = 'key'; row.status = 'needs-sign-in'; });
  await storeKeyCredential(
    { v: 1, kind: 'key', resource: gwResource, header: 'x-api-key', scheme: null, value: 'synthetic-gateway-key', savedAt: clock },
    store,
    async () => {},
  );
  await recordMcpServers([{ type: 'http', name: 'plain', url: plain.resource, headers: {} }], 'switchboard');
  await updateAuthEntry(plain.resource, row => { row.status = 'open'; });
  await recordMcpServers([{ type: 'http', name: 'locked', url: signedOut.resource, headers: {} }], 'switchboard');
  await updateAuthEntry(signedOut.resource, row => { row.status = 'needs-sign-in'; });

  const firstRes = await ui.api('gateway-apps');
  assert.equal(firstRes.status, 200);
  const first = await firstRes.json();
  assert.deepEqual(first.servers.map(s => [s.name, s.state]), [
    ['gw', 'ok'],
    ['plain', 'not-gateway'],
    ['locked', 'sign-in required'],
  ]);
  assert.equal(signedOut.requests.length, 0);
  assert.equal(plain.requests.some(req => req.body?.method === 'tools/call'), false);

  const gwRow = first.servers[0];
  assert.deepEqual(gwRow.gateway, { prefix: 'gw', tools: 3, otherTools: 0 });
  const paddedAlpha = gwRow.apps.find(app => app.name === 'Padded Alpha');
  assert.equal(paddedAlpha.id, 'alpha');
  assert.equal(paddedAlpha.ref, null);
  assert.equal(paddedAlpha.tools, 0);
  assert.equal(paddedAlpha.status, 'no-tools');
  assert.deepEqual(paddedAlpha.usedBy, { classes: [], sets: [] });

  const byName = Object.fromEntries(gwRow.apps.map(app => [app.name, app]));
  assert.equal(byName.Alpha.status, 'connected');
  assert.equal(byName.Alpha.tools, 2);
  assert.equal(byName.Alpha.ref, 'gw/alpha');
  assert.deepEqual(byName.Alpha.usedBy, { classes: ['coding'], sets: ['marketing'] });

  assert.equal(byName.Beta.status, 'connected');
  assert.equal(byName.Beta.tools, 1);
  assert.deepEqual(byName.Beta.usedBy, { classes: ['review'], sets: [] });

  assert.equal(byName.Gamma.status, 'needs-setup');
  assert.equal(byName.Gamma.connectUrl, `${gwOrigin}/connect/gamma?from=switchboard`);
  assert.equal(byName.Delta.connectUrl, undefined);
  assert.equal(byName.HttpLink.connectUrl, undefined);
  assert.equal(byName.Self.ref, null);
  assert.equal(byName.Bad.ref, null);
  assert.equal(byName.Empty.status, 'no-tools');
  assert.equal(byName.Empty.tools, 0);

  // Cached within 10 minutes: no new fixture requests.
  const countAfterFirst = gw.requests.length;
  clock += 9 * 60_000;
  const cachedRes = await ui.api('gateway-apps');
  assert.equal(cachedRes.status, 200);
  assert.equal(gw.requests.length, countAfterFirst);

  // ?refresh=1 forces a new request.
  const refreshRes = await ui.api('gateway-apps?refresh=1');
  assert.equal(refreshRes.status, 200);
  assert.ok(gw.requests.length > countAfterFirst);

  // TTL expiry also refreshes automatically.
  const countAfterRefresh = gw.requests.length;
  clock += 11 * 60_000;
  assert.equal((await ui.api('gateway-apps')).status, 200);
  assert.ok(gw.requests.length > countAfterRefresh);

  // Sign-out invalidates the cache immediately.
  await ui.api('mcp-auth/sign-out', { resource: gwResource });
  const afterSignOut = await (await ui.api('gateway-apps')).json();
  assert.equal(afterSignOut.servers[0].state, 'sign-in required');

  // Re-entering key via API invalidates and restores ok state.
  const countBeforeKey = gw.requests.length;
  const keyRes = await ui.api('mcp-auth/key', { resource: gwResource, header: 'x-api-key', value: 'synthetic-gateway-key' });
  assert.equal(keyRes.status, 200);
  const afterKey = await (await ui.api('gateway-apps')).json();
  assert.equal(afterKey.servers[0].state, 'ok');
  assert.ok(gw.requests.length > countBeforeKey);
});

test('gateway discovery supports text JSON fallback, counts otherTools, and surfaces errors without caching', async t => {
  const { store } = isolatedState(t);
  const ui = await startSettings(t, store);
  const textGw = await startGatewayMcpFixture({
    listAppsFormat: 'text',
    tools: [
      { name: 'gw_list_apps', inputSchema: { type: 'object', properties: {} } },
      { name: 'gw_search_tools', inputSchema: { type: 'object', properties: {} } },
      { name: 'alpha_one', inputSchema: { type: 'object', properties: {} } },
      { name: 'misc_helper', inputSchema: { type: 'object', properties: {} } },
    ],
  });
  t.after(textGw.close);
  const broken = await startGatewayMcpFixture({ toolsListError: 'upstream unavailable' });
  t.after(broken.close);

  await recordMcpServers([{ type: 'http', name: 'text', url: textGw.resource, headers: {} }], 'switchboard');
  await updateAuthEntry(textGw.resource, row => { row.status = 'open'; });
  await recordMcpServers([{ type: 'http', name: 'broken', url: broken.resource, headers: {} }], 'switchboard');
  await updateAuthEntry(broken.resource, row => { row.status = 'open'; });

  await ui.save({
    version: 1,
    accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
    toolServers: [
      { name: 'text', type: 'http', url: textGw.resource },
      { name: 'broken', type: 'http', url: broken.resource },
    ],
    classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }] }],
  });

  const first = await (await ui.api('gateway-apps')).json();
  assert.equal(first.servers[0].state, 'ok');
  assert.deepEqual(first.servers[0].gateway, { prefix: 'gw', tools: 2, otherTools: 1 });
  assert.equal(first.servers[1].state, 'error');
  assert.match(first.servers[1].error, /upstream unavailable/);

  // Errors are not cached, so a second call retries the broken server.
  const brokenCalls = broken.requests.length;
  await ui.api('gateway-apps');
  assert.ok(broken.requests.length > brokenCalls);
});

test('gateway detection rejects ambiguous prefixes, required inputs, non-readonly or destructive list_apps', async t => {
  const { store } = isolatedState(t);
  const ui = await startSettings(t, store);
  const cases = [
    [
      { name: 'a_list_apps', inputSchema: { type: 'object', properties: {} } },
      { name: 'a_search_tools', inputSchema: { type: 'object', properties: {} } },
      { name: 'b_list_apps', inputSchema: { type: 'object', properties: {} } },
      { name: 'b_search_tools', inputSchema: { type: 'object', properties: {} } },
    ],
    [
      { name: 'gw_list_apps', inputSchema: { type: 'object', required: ['scope'], properties: { scope: { type: 'string' } } } },
      { name: 'gw_search_tools', inputSchema: { type: 'object', properties: {} } },
    ],
    [
      { name: 'gw_list_apps', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false } },
      { name: 'gw_search_tools', inputSchema: { type: 'object', properties: {} } },
    ],
    [
      { name: 'gw_list_apps', inputSchema: { type: 'object', properties: {} }, annotations: { destructiveHint: true } },
      { name: 'gw_search_tools', inputSchema: { type: 'object', properties: {} } },
    ],
  ];

  const fixtures = [];
  for (const [index, tools] of cases.entries()) {
    const fixture = await startGatewayMcpFixture({ tools });
    t.after(fixture.close);
    fixtures.push({ name: `srv${index}`, fixture });
    await recordMcpServers([{ type: 'http', name: `srv${index}`, url: fixture.resource, headers: {} }], 'switchboard');
    await updateAuthEntry(fixture.resource, row => { row.status = 'open'; });
  }

  await ui.save({
    version: 1,
    accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
    toolServers: fixtures.map(({ name, fixture }) => ({ name, type: 'http', url: fixture.resource })),
    classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }] }],
  });

  const body = await (await ui.api('gateway-apps')).json();
  for (const [index, { fixture }] of fixtures.entries()) {
    assert.equal(body.servers[index].state, 'not-gateway');
    assert.equal(fixture.requests.some(req => req.body?.method === 'tools/call'), false);
  }
});

test('gateway discovery omits http connectUrl even on loopback servers', async t => {
  const { store } = isolatedState(t);
  const ui = await startSettings(t, store);
  const gw = await startGatewayMcpFixture();
  t.after(gw.close);

  await recordMcpServers([{ type: 'http', name: 'gw', url: gw.resource, headers: {} }], 'switchboard');
  await updateAuthEntry(gw.resource, row => { row.status = 'open'; });
  await ui.save({
    version: 1,
    accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
    toolServers: [{ name: 'gw', type: 'http', url: gw.resource }],
    classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }] }],
  });

  const body = await (await ui.api('gateway-apps')).json();
  assert.equal(body.servers[0].state, 'ok');
  const gamma = body.servers[0].apps.find(app => app.id === 'gamma');
  assert.equal(gamma.status, 'needs-setup');
  assert.equal(gamma.connectUrl, undefined);
});

test('gateway discovery keeps at most one in-flight listing per resource across URL changes', async t => {
  const { store } = isolatedState(t);
  const gw1 = await startGatewayMcpFixture();
  t.after(gw1.close);
  const gw2 = await startGatewayMcpFixture();
  t.after(gw2.close);

  let initCalls = 0;
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  let notifyFirstStarted;
  const firstStarted = new Promise(resolve => { notifyFirstStarted = resolve; });

  const ui = await startSettings(t, store, {
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      if (url === gw1.resource && body?.method === 'initialize') {
        initCalls++;
        if (initCalls === 1) {
          notifyFirstStarted();
          await firstGate;
        }
      }
      return fetch(input, init);
    },
  });

  await recordMcpServers([
    { type: 'http', name: 'gw', url: gw1.resource, headers: {} },
    { type: 'http', name: 'gw2', url: gw2.resource, headers: {} },
  ], 'switchboard');
  await updateAuthEntry(gw1.resource, row => { row.status = 'open'; });
  await updateAuthEntry(gw2.resource, row => { row.status = 'open'; });

  const configWith = url => ({
    version: 1,
    accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
    toolServers: [{ name: 'gw', type: 'http', url }],
    classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }] }],
  });

  await ui.save(configWith(gw1.resource));
  const firstReq = ui.api('gateway-apps');
  await firstStarted;
  assert.equal(initCalls, 1);

  await ui.save(configWith(gw2.resource));
  await ui.save(configWith(gw1.resource));

  const secondReq = ui.api('gateway-apps?refresh=1');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(initCalls, 1);

  releaseFirst();
  const [res1, res2] = await Promise.all([firstReq, secondReq]);
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  assert.equal((await res1.json()).servers[0].state, 'ok');
  assert.equal((await res2.json()).servers[0].state, 'ok');
  assert.equal(initCalls, 2);
});

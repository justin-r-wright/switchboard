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
import { authEntry, recordMcpServers, updateAuthEntry } from '../dist/mcp-auth.js';
import { storeKeyCredential } from '../dist/mcp-keys.js';
import { runProxy } from '../dist/mcp-proxy.js';
import { createUiServer } from '../dist/ui/server.js';
import { startGatewayMcpFixture } from './fixtures/gateway-mcp-server.mjs';
import { startOAuthMcpFixture } from './fixtures/oauth-mcp-server.mjs';
import {
  catalogReplyScenarios,
  detectionScenarios,
  healthyPages,
  listingScenarios,
  SCRIPTED_RESOURCE,
  scriptedServer,
} from './fixtures/scripted-mcp-server.mjs';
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
  const received = [];
  const reader = createInterface({ input: stdout });
  reader.on('line', line => {
    const message = JSON.parse(line);
    received.push(message);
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
  return { send, notify, received, diagnostics: () => diagnostics };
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
      ...(opts.discoveryTimeoutMs === undefined ? {} : { discoveryTimeoutMs: opts.discoveryTimeoutMs }),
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
  const save = async ({ accounts, ...settings }) => {
    // Saving a primary starts a catalog read even when the test only opens Apps.
    const config = { ...settings, accounts: accounts.map(account => ({ ...account, bin: resolve('test/fake-cli/claude') })) };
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
    [
      { name: '_list_apps', inputSchema: { type: 'object', properties: {} } },
      { name: '_search_tools', inputSchema: { type: 'object', properties: {} } },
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

test('proxy filter never passes gateway tools or unlisted names', async t => {
  const { store } = isolatedState(t);
  const initParams = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } };
  const assertClientOnlyReplies = (received, expectedIds) => {
    const allowedIds = new Set(expectedIds);
    for (const msg of received) {
      if (Object.hasOwn(msg, 'id')) {
        assert.equal(typeof msg.id, 'number');
        assert.ok(allowedIds.has(msg.id), `unexpected reply id ${String(msg.id)}`);
      } else {
        assert.equal(typeof msg.method, 'string');
      }
    }
  };

  // 1. Hand-written gw/gw on the default fixture: zero tools, gw_call_read blocked.
  {
    const gw = await startGatewayMcpFixture();
    t.after(gw.close);
    const proxy = launchProxy(t, gw.resource, store, { apps: ['gw'] });
    await proxy.send('initialize', initParams);
    proxy.notify('notifications/initialized');
    const listed = await proxy.send('tools/list', {});
    assert.deepEqual(listed.result.tools, []);
    const blocked = await proxy.send('tools/call', { name: 'gw_call_read', arguments: {} });
    assert.equal(blocked.error.code, -32602);
    assert.equal(blocked.error.message, 'gw: tool gw_call_read is not enabled for this class');
    assert.equal(gw.requests.some(req => req.body?.method === 'tools/call'), false);
    assert.ok(gw.requests.some(req => typeof req.body?.id === 'string' && req.body.id.startsWith('switchboard-list-')));
    assertClientOnlyReplies(proxy.received, [1, 2, 3]);
  }

  // 2. Prefix my_gw with app my: only my_one passes, my_gw_call_read blocked.
  {
    const tools = [
      { name: 'my_gw_list_apps', inputSchema: { type: 'object', properties: {} } },
      { name: 'my_gw_search_tools', inputSchema: { type: 'object', properties: {} } },
      { name: 'my_gw_call_read', inputSchema: { type: 'object', properties: {} } },
      { name: 'my_one', inputSchema: { type: 'object', properties: {} } },
    ];
    const gw = await startGatewayMcpFixture({ prefix: 'my_gw', tools });
    t.after(gw.close);
    const proxy = launchProxy(t, gw.resource, store, { apps: ['my'] });
    await proxy.send('initialize', initParams);
    proxy.notify('notifications/initialized');
    const listed = await proxy.send('tools/list', {});
    assert.deepEqual(listed.result.tools.map(tool => tool.name), ['my_one']);
    const blocked = await proxy.send('tools/call', { name: 'my_gw_call_read', arguments: {} });
    assert.equal(blocked.error.code, -32602);
    assert.equal(gw.requests.some(req => req.body?.method === 'tools/call'), false);
    assertClientOnlyReplies(proxy.received, [1, 2, 3]);
  }

  // 3. Split gateway pair across pages (pageSize: 2): client page 1 returns only my_one.
  {
    const tools = [
      { name: 'my_gw_call_read', inputSchema: { type: 'object', properties: {} } },
      { name: 'my_one', inputSchema: { type: 'object', properties: {} } },
      { name: 'my_gw_list_apps', inputSchema: { type: 'object', properties: {} } },
      { name: 'my_gw_search_tools', inputSchema: { type: 'object', properties: {} } },
    ];
    const gw = await startGatewayMcpFixture({ prefix: 'my_gw', pageSize: 2, tools });
    t.after(gw.close);
    const proxy = launchProxy(t, gw.resource, store, { apps: ['my'] });
    await proxy.send('initialize', initParams);
    proxy.notify('notifications/initialized');
    const page1 = await proxy.send('tools/list', {});
    assert.deepEqual(page1.result.tools.map(tool => tool.name), ['my_one']);
    assert.equal(page1.result.nextCursor, '2');
    const page2 = await proxy.send('tools/list', { cursor: page1.result.nextCursor });
    assert.deepEqual(page2.result.tools, []);
    assertClientOnlyReplies(proxy.received, [1, 2, 3]);
  }

  // 4. Unlisted tool matching picked prefix (alpha_hidden) is blocked with -32602.
  {
    const gw = await startGatewayMcpFixture();
    t.after(gw.close);
    const proxy = launchProxy(t, gw.resource, store, { apps: ['alpha'] });
    await proxy.send('initialize', initParams);
    proxy.notify('notifications/initialized');
    const blocked = await proxy.send('tools/call', { name: 'alpha_hidden', arguments: {} });
    assert.equal(blocked.error.code, -32602);
    assert.equal(gw.requests.some(req => req.body?.method === 'tools/call'), false);
    assertClientOnlyReplies(proxy.received, [1, 2]);
  }

  // 5. Upstream tools/list failure fails closed on tools/call with -32000 and never forwards.
  {
    const gw = await startGatewayMcpFixture({ toolsListError: 'upstream unavailable' });
    t.after(gw.close);
    const proxy = launchProxy(t, gw.resource, store, { apps: ['alpha'] });
    await proxy.send('initialize', initParams);
    proxy.notify('notifications/initialized');
    const failed = await proxy.send('tools/call', { name: 'alpha_one', arguments: {} });
    assert.equal(failed.error.code, -32000);
    assert.equal(failed.error.message, "gw: couldn't list tools for this class's app filter");
    assert.equal(gw.requests.some(req => req.body?.method === 'tools/call'), false);
    assertClientOnlyReplies(proxy.received, [1, 2]);
  }

  // 6. 11-page fixture fails closed on tools/list with -32000 and never requests page 11.
  {
    const tools = Array.from({ length: 11 }, (_, i) => ({
      name: `alpha_${i}`, inputSchema: { type: 'object', properties: {} },
    }));
    const gw = await startGatewayMcpFixture({ pageSize: 1, tools });
    t.after(gw.close);
    const proxy = launchProxy(t, gw.resource, store, { apps: ['alpha'] });
    await proxy.send('initialize', initParams);
    proxy.notify('notifications/initialized');
    const failed = await proxy.send('tools/list', {});
    assert.equal(failed.error.code, -32000);
    assert.equal(failed.error.message, "gw: couldn't list tools for this class's app filter");
    const listReqs = gw.requests.filter(req => req.body?.method === 'tools/list');
    assert.equal(listReqs.length, 10);
    assert.equal(listReqs.some(req => req.body?.params?.cursor === '10'), false);
    assertClientOnlyReplies(proxy.received, [1, 2]);
  }
});

test('gateway app rows follow the decision table', async t => {
  const gwOrigin = 'https://gw.example';
  const gwResource = `${gwOrigin}/mcp`;
  const tool = name => ({ name, inputSchema: { type: 'object', properties: {} } });
  const defaultGwTools = [
    { name: 'gw_list_apps', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    { name: 'gw_search_tools', inputSchema: { type: 'object', properties: {} } },
    { name: 'gw_call_read', inputSchema: { type: 'object', properties: {} } },
  ];
  const secretLikeId = ['sk', 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4'].join('-');
  const secretQueryToken = ['abc', '12345', 'def'].join('');
  const usedByConfig = reviewTools => ({
    version: 1,
    accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
    toolServers: [{ name: 'gw', type: 'http', url: gwResource }],
    toolSets: [{ name: 'everything', servers: ['gw'] }],
    classes: [
      { name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }], tools: [{ set: 'everything' }] },
      { name: 'review', routes: [{ account: 'fixture', model: 'haiku', effort: null }], tools: reviewTools },
    ],
  });
  const baseRow = (overrides = {}) => ({
    id: 'alpha',
    ref: 'gw/alpha',
    name: 'Alpha',
    description: 'Alpha desc',
    status: 'no-tools',
    tools: 0,
    usedBy: { classes: [], sets: [] },
    ...overrides,
  });

  const cases = [
    {
      rule: 'A1',
      apps: [null, 'alpha', ['alpha'], { id: 42, name: 'N', description: 'd' }, { id: 'beta', name: 'Beta', description: 'd' }],
      tools: [...defaultGwTools, tool('beta_one')],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [baseRow({ id: 'beta', ref: 'gw/beta', name: 'Beta', description: 'd', status: 'connected', tools: 1 })],
    },
    {
      rule: 'A2',
      apps: [
        { id: 'bad-tools', name: 'T', description: 'd', tools: '3' },
        { id: 'bad-avail', name: 'T', description: 'd', available: 'false' },
        { id: 'bad-reason', name: 'T', description: 'd', reason: 5 },
        { id: 'beta', name: 'Beta', description: 'd' },
      ],
      tools: [...defaultGwTools, tool('bad-tools_one'), tool('beta_one')],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 1 },
      expectedApps: [baseRow({ id: 'beta', ref: 'gw/beta', name: 'Beta', description: 'd', status: 'connected', tools: 1 })],
    },
    {
      rule: 'A3',
      apps: [
        { id: 'bad-name', name: 5, description: 'd' },
        { id: 'bad-desc', name: 'N', description: 5 },
        { id: 'beta', name: 'Beta', description: 'd' },
      ],
      tools: [...defaultGwTools, tool('beta_one')],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [baseRow({ id: 'beta', ref: 'gw/beta', name: 'Beta', description: 'd', status: 'connected', tools: 1 })],
    },
    {
      rule: 'A4',
      apps: [{ id: 'alpha', name: null, description: null, tools: null, available: null, reason: null }],
      tools: [...defaultGwTools, tool('alpha_one')],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [baseRow({ name: 'alpha', description: '', status: 'connected', tools: 1 })],
    },
    {
      rule: 'A5',
      apps: [{ id: 'alpha' }, { id: 'beta', name: '   ', description: 'kept' }],
      tools: [...defaultGwTools],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [
        baseRow({ name: 'alpha', description: '' }),
        baseRow({ id: 'beta', ref: 'gw/beta', name: 'beta', description: 'kept' }),
      ],
    },
    {
      rule: 'A6',
      apps: [{ id: '' }, { id: '   ' }, { id: '\u0007\u202e' }, { id: 'alpha', name: 'Alpha', description: 'd' }],
      tools: [...defaultGwTools],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [baseRow({ description: 'd' })],
    },
    {
      rule: 'A7',
      apps: [
        { id: 'alpha', name: 'First', description: 'd1' },
        { id: 'alpha', name: 'Second', description: 'd2' },
      ],
      tools: [...defaultGwTools, tool('alpha_one')],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [baseRow({ name: 'First', description: 'd1', status: 'connected', tools: 1 })],
    },
    {
      rule: 'A8',
      apps: [
        ...Array.from({ length: 10 }, () => ({})),
        ...Array.from({ length: 105 }, (_, i) => ({ id: `app-${i}`, name: `App ${i}`, description: 'd' })),
      ],
      tools: [...defaultGwTools, tool('app-0_one'), tool('app-100_one')],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 1 },
      expectedApps: Array.from({ length: 100 }, (_, i) => baseRow({
        id: `app-${i}`,
        ref: `gw/app-${i}`,
        name: `App ${i}`,
        description: 'd',
        status: i === 0 ? 'connected' : 'no-tools',
        tools: i === 0 ? 1 : 0,
      })),
    },
    {
      rule: 'A9',
      apps: [{ id: 'alpha', name: 'Alpha', description: 'd', tools: 99, url: 'https://gw.example/apps/alpha', extra: true }],
      tools: [...defaultGwTools, tool('alpha_one')],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [baseRow({ description: 'd', status: 'connected', tools: 1 })],
    },
    {
      rule: 'B1',
      apps: [{
        id: 'a'.repeat(120),
        name: '   ',
        description: 'd'.repeat(400),
        available: false,
        reason: `api_key=${secretQueryToken} ` + 'r'.repeat(400),
      }],
      tools: [...defaultGwTools],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [baseRow({
        id: 'a'.repeat(120),
        ref: null,
        name: 'a'.repeat(80),
        description: 'd'.repeat(300),
        status: 'needs-setup',
        tools: 0,
        reason: ('api_key=[redacted] ' + 'r'.repeat(400)).slice(0, 300),
      })],
    },
    {
      rule: 'B2',
      apps: [{ id: 'al\u0000pha'.padEnd(200, 'x'), name: 'Shown', description: '' }],
      tools: [...defaultGwTools, tool('al\u0000pha'.padEnd(200, 'x') + '_one')],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [baseRow({
        id: ('alpha' + 'x'.repeat(200)).slice(0, 128),
        ref: null,
        name: 'Shown',
        description: '',
        status: 'connected',
        tools: 1,
      })],
    },
    {
      rule: 'B3',
      apps: [
        { id: ' alpha ', name: 'Padded', description: '' },
        { id: 'alpha', name: 'Exact', description: '' },
      ],
      tools: [...defaultGwTools, tool('alpha_one')],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [
        baseRow({ id: 'alpha', ref: null, name: 'Padded', description: '', status: 'no-tools', tools: 0 }),
        baseRow({ id: 'alpha', ref: 'gw/alpha', name: 'Exact', description: '', status: 'connected', tools: 1 }),
      ],
    },
    {
      rule: 'C1',
      apps: [{ id: 'alpha', name: 'Alpha', description: '' }],
      tools: [...defaultGwTools, tool('alpha_one'), tool('alpha_two')],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [baseRow({ description: '', status: 'connected', tools: 2 })],
    },
    {
      rule: 'C2',
      apps: [
        { id: 'gamma', name: 'Gamma', description: '', available: false },
        { id: 'alpha', name: 'Alpha', description: '', available: true },
        { id: 'empty', name: 'Empty', description: '' },
      ],
      tools: [...defaultGwTools, tool('gamma_one'), tool('alpha_one')],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [
        baseRow({ id: 'gamma', ref: 'gw/gamma', name: 'Gamma', description: '', status: 'needs-setup', tools: 1 }),
        baseRow({ description: '', status: 'connected', tools: 1 }),
        baseRow({ id: 'empty', ref: 'gw/empty', name: 'Empty', description: '', status: 'no-tools', tools: 0 }),
      ],
    },
    {
      rule: 'C3',
      apps: [{ id: 'gw', name: 'Gateway', description: '' }],
      tools: [...defaultGwTools],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [baseRow({ id: 'gw', ref: null, name: 'Gateway', description: '', status: 'connected', tools: 3 })],
    },
    {
      rule: 'C4',
      apps: [
        { id: 'alpha', name: 'Alpha', description: '' },
        { id: 'alpha_beta', name: 'AlphaBeta', description: '' },
      ],
      tools: [...defaultGwTools, tool('alpha_one'), tool('alpha_beta_one')],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [
        baseRow({ id: 'alpha', ref: null, name: 'Alpha', description: '', status: 'connected', tools: 2 }),
        baseRow({ id: 'alpha_beta', ref: null, name: 'AlphaBeta', description: '', status: 'connected', tools: 1 }),
      ],
    },
    {
      rule: 'C5',
      apps: [{ id: 'alpha', name: 'Alpha', description: '' }],
      tools: [...defaultGwTools, tool('alpha_one'), tool('alpha_one')],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [baseRow({ description: '', status: 'connected', tools: 1 })],
    },
    {
      rule: 'D1',
      apps: [{ id: 'a-1', name: 'A1', description: '' }],
      tools: [...defaultGwTools, tool('a-1_one')],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [baseRow({ id: 'a-1', ref: 'gw/a-1', name: 'A1', description: '', status: 'connected', tools: 1 })],
    },
    {
      rule: 'D2',
      apps: [
        { id: 'Alpha', name: 'Upper', description: '' },
        { id: 'Bad_Id', name: 'Under', description: '' },
        { id: 'a/b', name: 'Slash', description: '' },
        { id: 'a'.repeat(65), name: 'Long', description: '' },
        { id: 'gw', name: 'Prefix', description: '' },
      ],
      tools: [...defaultGwTools, tool('Alpha_1'), tool('Bad_Id_1'), tool('a/b_1'), tool('a'.repeat(65) + '_1')],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [
        baseRow({ id: 'Alpha', ref: null, name: 'Upper', description: '', status: 'connected', tools: 1 }),
        baseRow({ id: 'Bad_Id', ref: null, name: 'Under', description: '', status: 'connected', tools: 1 }),
        baseRow({ id: 'a/b', ref: null, name: 'Slash', description: '', status: 'connected', tools: 1 }),
        baseRow({ id: 'a'.repeat(65), ref: null, name: 'Long', description: '', status: 'connected', tools: 1 }),
        baseRow({ id: 'gw', ref: null, name: 'Prefix', description: '', status: 'connected', tools: 3 }),
      ],
    },
    {
      rule: 'D3',
      apps: [{ id: secretLikeId, name: 'SecretId', description: '' }],
      tools: [...defaultGwTools, tool(`${secretLikeId}_one`)],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [baseRow({ id: '[redacted]', ref: null, name: 'SecretId', description: '', status: 'connected', tools: 1 })],
    },
    {
      rule: 'D4',
      apps: [
        { id: 'my', name: 'My', description: '' },
        { id: 'my_sub', name: 'MySub', description: '' },
      ],
      prefix: 'my_gw',
      tools: [
        { name: 'my_gw_list_apps', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
        { name: 'my_gw_search_tools', inputSchema: { type: 'object', properties: {} } },
        { name: 'my_gw_call_read', inputSchema: { type: 'object', properties: {} } },
        tool('my_one'),
        tool('my_sub_one'),
      ],
      expectedGateway: { prefix: 'my_gw', tools: 3, otherTools: 0 },
      expectedApps: [
        baseRow({ id: 'my', ref: null, name: 'My', description: '', status: 'connected', tools: 5 }),
        baseRow({ id: 'my_sub', ref: null, name: 'MySub', description: '', status: 'connected', tools: 1 }),
      ],
    },
    {
      rule: 'E1',
      apps: [
        { id: 'a', name: 'A', description: '', available: false, reason: 'Cross https://other.example/x then https://gw.example/connect' },
        { id: 'b', name: 'B', description: '', available: false, reason: 'Old http://gw.example/a new https://gw.example/b' },
      ],
      tools: [...defaultGwTools],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [
        baseRow({ id: 'a', ref: 'gw/a', name: 'A', description: '', status: 'needs-setup', reason: 'Cross https://other.example/x then https://gw.example/connect' }),
        baseRow({ id: 'b', ref: 'gw/b', name: 'B', description: '', status: 'needs-setup', reason: 'Old http://gw.example/a new https://gw.example/b', connectUrl: `${gwOrigin}/b` }),
      ],
    },
    {
      rule: 'E2',
      apps: [{ id: 'alpha', name: 'Alpha', description: '', reason: `Docs at ${gwOrigin}/docs` }],
      tools: [...defaultGwTools, tool('alpha_one')],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [baseRow({ description: '', status: 'connected', tools: 1, reason: `Docs at ${gwOrigin}/docs`, connectUrl: `${gwOrigin}/docs` })],
    },
    {
      rule: 'E3',
      apps: [{
        id: 'gamma',
        name: 'Gamma',
        description: '',
        available: false,
        reason: 'x'.repeat(320) + ` [Open](HTTPS://GW.EXAMPLE/connect/gamma).`,
      }],
      tools: [...defaultGwTools],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [baseRow({
        id: 'gamma',
        ref: 'gw/gamma',
        name: 'Gamma',
        description: '',
        status: 'needs-setup',
        reason: 'x'.repeat(300),
        connectUrl: `${gwOrigin}/connect/gamma`,
      })],
    },
    {
      rule: 'E4',
      apps: [{
        id: 'gamma',
        name: 'Gamma',
        description: '',
        available: false,
        reason: `Open ${gwOrigin}/apps?from=ui#gamma`,
      }],
      tools: [...defaultGwTools],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [baseRow({
        id: 'gamma',
        ref: 'gw/gamma',
        name: 'Gamma',
        description: '',
        status: 'needs-setup',
        reason: `Open ${gwOrigin}/apps?from=ui#gamma`,
        connectUrl: `${gwOrigin}/apps?from=ui#gamma`,
      })],
    },
    {
      rule: 'E5',
      apps: [
        { id: 'r1', name: 'Redacted', description: '', available: false, reason: `Open ${gwOrigin}/connect?token=${secretQueryToken}` },
        { id: 'r2', name: 'Userinfo', description: '', available: false, reason: 'Open https://user:pw@gw.example/connect' },
        { id: 'r3', name: 'Backslash', description: '', available: false, reason: 'Open https://gw.example\\@evil.example/connect' },
        { id: 'r4', name: 'TooLong', description: '', available: false, reason: `Open ${gwOrigin}/` + 'a'.repeat(2100) },
      ],
      tools: [...defaultGwTools],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [
        baseRow({ id: 'r1', ref: 'gw/r1', name: 'Redacted', description: '', status: 'needs-setup', reason: `Open ${gwOrigin}/connect?token=[redacted]` }),
        baseRow({ id: 'r2', ref: 'gw/r2', name: 'Userinfo', description: '', status: 'needs-setup', reason: 'Open https://[redacted]@gw.example/connect' }),
        baseRow({ id: 'r3', ref: 'gw/r3', name: 'Backslash', description: '', status: 'needs-setup', reason: 'Open https://gw.example\\@evil.example/connect' }),
        baseRow({ id: 'r4', ref: 'gw/r4', name: 'TooLong', description: '', status: 'needs-setup', reason: (`Open ${gwOrigin}/` + 'a'.repeat(300)).slice(0, 300) }),
      ],
    },
    {
      rule: 'F1',
      apps: [{ id: 'alpha', name: 'Alpha', description: '' }],
      tools: [...defaultGwTools, tool('gw_extra'), tool('alpha_one')],
      expectedGateway: { prefix: 'gw', tools: 4, otherTools: 0 },
      expectedApps: [baseRow({ description: '', status: 'connected', tools: 1 })],
    },
    {
      rule: 'F2',
      apps: [{ id: 'Bad_Id', name: 'Bad', description: '' }, { id: 'alpha', name: 'Alpha', description: '' }],
      tools: [...defaultGwTools, tool('Bad_Id_one'), tool('alpha_one'), tool('unrelated_one'), tool('plain')],
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 2 },
      expectedApps: [
        baseRow({ id: 'Bad_Id', ref: null, name: 'Bad', description: '', status: 'connected', tools: 1 }),
        baseRow({ description: '', status: 'connected', tools: 1 }),
      ],
    },
    {
      rule: 'F3',
      apps: [{ id: 'Bad_Id', name: 'Bad', description: '' }, { id: 'gw', name: 'Self', description: '' }],
      tools: [...defaultGwTools, tool('Bad_Id_one')],
      config: usedByConfig([{ server: 'gw/gw' }]),
      expectedGateway: { prefix: 'gw', tools: 3, otherTools: 0 },
      expectedApps: [
        baseRow({ id: 'Bad_Id', ref: null, name: 'Bad', description: '', status: 'connected', tools: 1, usedBy: { classes: ['coding'], sets: ['everything'] } }),
        baseRow({ id: 'gw', ref: null, name: 'Self', description: '', status: 'connected', tools: 3, usedBy: { classes: ['coding', 'review'], sets: ['everything'] } }),
      ],
    },
    {
      rule: 'F4',
      apps: [{ id: 'alpha', name: 'Alpha', description: '' }],
      tools: [
        { name: `${secretLikeId}_list_apps`, inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
        { name: `${secretLikeId}_search_tools`, inputSchema: { type: 'object', properties: {} } },
        tool('alpha_one'),
      ],
      prefix: secretLikeId,
      expectedGateway: { prefix: '[redacted]', tools: 2, otherTools: 0 },
      expectedApps: [baseRow({ description: '', status: 'connected', tools: 1 })],
    },
  ];

  for (const tc of cases) {
    await t.test(tc.rule, async t2 => {
      const { store } = isolatedState(t2);
      const gw = await startGatewayMcpFixture({
        ...(tc.prefix ? { prefix: tc.prefix } : {}),
        tools: tc.tools,
        apps: () => tc.apps,
      });
      t2.after(gw.close);
      const ui = await startSettings(t2, store, {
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
      await recordMcpServers([{ type: 'http', name: 'gw', url: gwResource, headers: {} }], 'switchboard');
      await updateAuthEntry(gwResource, row => { row.status = 'open'; });
      await ui.save(tc.config ?? {
        version: 1,
        accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
        toolServers: [{ name: 'gw', type: 'http', url: gwResource }],
        classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }] }],
      });
      const res = await ui.api('gateway-apps');
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.servers[0].state, 'ok');
      assert.deepEqual(body.servers[0].gateway, tc.expectedGateway);
      assert.deepEqual(body.servers[0].apps, tc.expectedApps);
    });
  }

  // E1 (http:// server URL) never gets a connectUrl.
  await t.test('E1-http-server', async t2 => {
    const { store } = isolatedState(t2);
    const gw = await startGatewayMcpFixture({
      tools: defaultGwTools,
      apps: origin => [{ id: 'gamma', name: 'Gamma', description: '', available: false, reason: `Open ${origin}/connect` }],
    });
    t2.after(gw.close);
    const ui = await startSettings(t2, store);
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
    assert.deepEqual(body.servers[0].gateway, { prefix: 'gw', tools: 3, otherTools: 0 });
    assert.deepEqual(body.servers[0].apps, [{
      id: 'gamma',
      ref: 'gw/gamma',
      name: 'Gamma',
      description: '',
      status: 'needs-setup',
      tools: 0,
      reason: `Open ${gw.origin}/connect`,
      usedBy: { classes: [], sets: [] },
    }]);
  });
});

test('gateway discovery expires cache at exactly 10 minutes', async t => {
  const { store } = isolatedState(t);
  let clock = 5_000_000;
  const gw = await startGatewayMcpFixture();
  t.after(gw.close);
  const plain = await startOAuthMcpFixture({ open: true });
  t.after(plain.close);

  const ui = await startSettings(t, store, () => clock);
  await recordMcpServers([
    { type: 'http', name: 'gw', url: gw.resource, headers: {} },
    { type: 'http', name: 'plain', url: plain.resource, headers: {} },
  ], 'switchboard');
  await updateAuthEntry(gw.resource, row => { row.status = 'open'; });
  await updateAuthEntry(plain.resource, row => { row.status = 'open'; });
  await ui.save({
    version: 1,
    accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
    toolServers: [
      { name: 'gw', type: 'http', url: gw.resource },
      { name: 'plain', type: 'http', url: plain.resource },
    ],
    classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }] }],
  });

  const first = await (await ui.api('gateway-apps')).json();
  assert.deepEqual(first.servers.map(s => [s.name, s.state]), [['gw', 'ok'], ['plain', 'not-gateway']]);
  const gwAfterFirst = gw.requests.length;
  const plainAfterFirst = plain.requests.length;

  // 9 min 59 s: served from cache for both ok and not-gateway.
  clock += 9 * 60_000 + 59_000;
  assert.equal((await ui.api('gateway-apps')).status, 200);
  assert.equal(gw.requests.length, gwAfterFirst);
  assert.equal(plain.requests.length, plainAfterFirst);

  // Exactly 10 min: cache expired, lists again.
  clock += 1000;
  assert.equal((await ui.api('gateway-apps')).status, 200);
  assert.ok(gw.requests.length > gwAfterFirst);
  assert.ok(plain.requests.length > plainAfterFirst);
});

test('gateway discovery enforces 10-page and 1,000-tool caps and handles missing tools array', async t => {
  const { store } = isolatedState(t);

  // 11-page fixture: gateway pair sits on page 10 and page 11 -> capped at 10 pages, reads as not-gateway.
  const elevenPagesTools = [
    ...Array.from({ length: 9 }, (_, i) => ({ name: `alpha_${i}`, inputSchema: { type: 'object', properties: {} } })),
    { name: 'gw_list_apps', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    { name: 'gw_search_tools', inputSchema: { type: 'object', properties: {} } },
  ];
  const paged = await startGatewayMcpFixture({ pageSize: 1, tools: elevenPagesTools });
  t.after(paged.close);

  // 1,001-tool fixture: gateway pair at positions 1,000 and 1,001 -> search_tools past 1,000 cap -> not-gateway.
  const manyTools = [
    ...Array.from({ length: 999 }, (_, i) => ({ name: `alpha_${i}`, inputSchema: { type: 'object', properties: {} } })),
    { name: 'gw_list_apps', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    { name: 'gw_search_tools', inputSchema: { type: 'object', properties: {} } },
  ];
  const crowded = await startGatewayMcpFixture({ tools: manyTools });
  t.after(crowded.close);

  // Server returning tools/list without a tools array -> not-gateway.
  const malformed = await startGatewayMcpFixture();
  t.after(malformed.close);

  // Server returning a valid page 1 with gw_list_apps + gw_search_tools, then page 2 without a tools array -> not-gateway.
  const malformedPage2 = await startGatewayMcpFixture({ pageSize: 2 });
  t.after(malformedPage2.close);
  let malformedPage2SawCursor2 = false;

  const ui = await startSettings(t, store, {
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      if (url === malformed.resource && body?.method === 'tools/list') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === malformedPage2.resource && body?.method === 'tools/list' && body?.params?.cursor === '2') {
        malformedPage2SawCursor2 = true;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return fetch(input, init);
    },
  });

  for (const [name, srv] of [['paged', paged], ['crowded', crowded], ['malformed', malformed], ['malformed-page2', malformedPage2]]) {
    await recordMcpServers([{ type: 'http', name, url: srv.resource, headers: {} }], 'switchboard');
    await updateAuthEntry(srv.resource, row => { row.status = 'open'; });
  }
  await ui.save({
    version: 1,
    accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
    toolServers: [
      { name: 'paged', type: 'http', url: paged.resource },
      { name: 'crowded', type: 'http', url: crowded.resource },
      { name: 'malformed', type: 'http', url: malformed.resource },
      { name: 'malformed-page2', type: 'http', url: malformedPage2.resource },
    ],
    classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }] }],
  });

  const body = await (await ui.api('gateway-apps')).json();
  assert.deepEqual(body.servers.map(s => [s.name, s.state]), [
    ['paged', 'not-gateway'],
    ['crowded', 'not-gateway'],
    ['malformed', 'not-gateway'],
    ['malformed-page2', 'not-gateway'],
  ]);
  assert.deepEqual(Object.keys(body.servers.find(s => s.name === 'malformed-page2')).sort(), ['listedAt', 'name', 'resource', 'state']);
  assert.equal(malformedPage2SawCursor2, true);
  assert.equal(paged.requests.filter(req => req.body?.method === 'tools/list').length, 10);
  assert.equal(paged.requests.some(req => req.body?.method === 'tools/call'), false);
  assert.equal(crowded.requests.some(req => req.body?.method === 'tools/call'), false);
  assert.equal(malformed.requests.some(req => req.body?.method === 'tools/call'), false);
  assert.equal(malformedPage2.requests.filter(req => req.body?.method === 'tools/list').length, 1);
  assert.equal(malformedPage2.requests.some(req => req.body?.method === 'tools/call'), false);
});

test('gateway discovery runs at most 4 listings at once', async t => {
  const { store } = isolatedState(t);
  const fixtures = [];
  for (let i = 0; i < 5; i++) {
    const gw = await startGatewayMcpFixture();
    t.after(gw.close);
    fixtures.push(gw);
    await recordMcpServers([{ type: 'http', name: `gw${i}`, url: gw.resource, headers: {} }], 'switchboard');
    await updateAuthEntry(gw.resource, row => { row.status = 'open'; });
  }

  const within = (promise, ms, what) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(what + ' timed out')), ms);
        timer.unref();
      }),
    ]).finally(() => clearTimeout(timer));
  };

  let started = 0;
  let completed = 0;
  let active = 0;
  let maxActive = 0;
  const gates = [];
  let notifyFourStarted;
  const fourStarted = new Promise(resolve => { notifyFourStarted = resolve; });
  let notifyFifthStarted;
  const fifthStarted = new Promise(resolve => { notifyFifthStarted = resolve; });

  const ui = await startSettings(t, store, {
    fetch: async (input, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      if (body?.method === 'initialize') {
        started++;
        active++;
        if (active > maxActive) maxActive = active;
        await new Promise(resolve => {
          gates.push(resolve);
          if (started === 4) notifyFourStarted();
          if (started === 5) notifyFifthStarted();
        });
      }
      const response = await fetch(input, init);
      if (body?.method === 'tools/call') {
        completed++;
        active--;
      }
      return response;
    },
  });

  await ui.save({
    version: 1,
    accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
    toolServers: fixtures.map((gw, i) => ({ name: `gw${i}`, type: 'http', url: gw.resource })),
    classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }] }],
  });

  const req = ui.api('gateway-apps');
  req.catch(() => {});
  try {
    await within(fourStarted, 5000, 'first four gateway listings');
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(started, 4);
    assert.equal(gates.length, 4);
    assert.equal(active, 4);
    assert.equal(maxActive, 4);
    assert.equal(completed, 0);

    // Releasing one lets that listing finish and then lets the 5th start while keeping maxActive at 4.
    gates.shift()();
    await within(fifthStarted, 5000, 'fifth gateway listing');
    assert.equal(started, 5);
    assert.equal(completed, 1);
    assert.equal(gates.length, 4);
    assert.equal(active, 4);
    assert.equal(maxActive, 4);
  } finally {
    while (gates.length) gates.shift()();
  }

  const res = await req;
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.servers.length, 5);
  assert.ok(body.servers.every(s => s.state === 'ok'));
  assert.equal(completed, 5);
  assert.equal(active, 0);
  assert.equal(maxActive, 4);
});

test('gateway discovery reports exact state shapes and errors when signed-in credential is missing', async t => {
  const { store } = isolatedState(t);
  const okGw = await startGatewayMcpFixture();
  t.after(okGw.close);
  const plain = await startOAuthMcpFixture({ open: true });
  t.after(plain.close);
  const errGw = await startGatewayMcpFixture({ toolsListError: 'failed with token=abc12345secret' });
  t.after(errGw.close);
  const isErrGw = await startGatewayMcpFixture({ listAppsError: 'boom' });
  t.after(isErrGw.close);
  const unindexed = await startGatewayMcpFixture();
  t.after(unindexed.close);
  const missingOauth = await startGatewayMcpFixture();
  t.after(missingOauth.close);
  const missingKey = await startGatewayMcpFixture();
  t.after(missingKey.close);

  await recordMcpServers([
    { type: 'http', name: 'ok', url: okGw.resource, headers: {} },
    { type: 'http', name: 'plain', url: plain.resource, headers: {} },
    { type: 'http', name: 'err', url: errGw.resource, headers: {} },
    { type: 'http', name: 'is-err', url: isErrGw.resource, headers: {} },
    { type: 'http', name: 'missing-oauth', url: missingOauth.resource, headers: {} },
    { type: 'http', name: 'missing-key', url: missingKey.resource, headers: {} },
  ], 'switchboard');
  await updateAuthEntry(okGw.resource, row => { row.status = 'open'; });
  await updateAuthEntry(plain.resource, row => { row.status = 'open'; });
  await updateAuthEntry(errGw.resource, row => { row.status = 'open'; });
  await updateAuthEntry(isErrGw.resource, row => { row.status = 'open'; });
  await updateAuthEntry(missingOauth.resource, row => { row.status = 'signed-in'; row.auth = 'oauth'; });
  await updateAuthEntry(missingKey.resource, row => { row.status = 'signed-in'; row.auth = 'key'; });

  const ui = await startSettings(t, store);
  await ui.save({
    version: 1,
    accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
    toolServers: [
      { name: 'ok', type: 'http', url: okGw.resource },
      { name: 'plain', type: 'http', url: plain.resource },
      { name: 'err', type: 'http', url: errGw.resource },
      { name: 'is-err', type: 'http', url: isErrGw.resource },
      { name: 'unindexed', type: 'http', url: unindexed.resource },
      { name: 'missing-oauth', type: 'http', url: missingOauth.resource },
      { name: 'missing-key', type: 'http', url: missingKey.resource },
    ],
    classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }] }],
  });

  const body = await (await ui.api('gateway-apps')).json();
  const [sOk, sPlain, sErr, sIsErr, sUnindexed, sMissingOauth, sMissingKey] = body.servers;
  assert.deepEqual(Object.keys(sOk).sort(), ['apps', 'gateway', 'listedAt', 'name', 'resource', 'state']);
  assert.deepEqual(Object.keys(sPlain).sort(), ['listedAt', 'name', 'resource', 'state']);
  assert.deepEqual(Object.keys(sErr).sort(), ['error', 'listedAt', 'name', 'resource', 'state']);
  assert.deepEqual(Object.keys(sIsErr).sort(), ['error', 'listedAt', 'name', 'resource', 'state']);
  assert.deepEqual(Object.keys(sUnindexed).sort(), ['name', 'resource', 'state']);
  assert.equal(sOk.state, 'ok');
  assert.equal(sPlain.state, 'not-gateway');
  assert.equal(sErr.state, 'error');
  assert.match(sErr.error, /token=\[redacted\]/);
  assert.equal(sErr.error.includes('abc12345secret'), false);
  assert.equal(sIsErr.state, 'error');
  assert.equal(sUnindexed.state, 'sign-in required');
  assert.equal(sMissingOauth.state, 'error');
  assert.equal(sMissingKey.state, 'error');
  assert.equal(unindexed.requests.length, 0);
  assert.equal(missingOauth.requests.length, 0);
  assert.equal(missingKey.requests.length, 0);

  const okCalls = okGw.requests.filter(req => req.body?.method === 'tools/call');
  assert.equal(okCalls.length, 1);
  assert.equal(okCalls[0].body.params.name, 'gw_list_apps');
  assert.deepEqual(okCalls[0].body.params.arguments, {});
});

test('discovery and the run proxy agree on every listing', async t => {
  const { store } = isolatedState(t);
  let current = scriptedServer({ pages: healthyPages() });
  const ui = await startSettings(t, store, {
    lookup: async () => [{ address: '127.0.0.1' }],
    fetch: (input, init) => current.fetch(input, init),
  });
  await recordMcpServers([{ type: 'http', name: 'gw', url: SCRIPTED_RESOURCE, headers: {} }], 'switchboard');
  await updateAuthEntry(SCRIPTED_RESOURCE, row => { row.status = 'open'; });
  await ui.save({
    version: 1,
    accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
    toolServers: [{ name: 'gw', type: 'http', url: SCRIPTED_RESOURCE }],
    classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }] }],
  });

  const within = (promise, ms, what) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(what + ' timed out')), ms).unref()),
  ]);

  async function runDiscovery(scenario) {
    current = scriptedServer(scenario);
    await updateAuthEntry(SCRIPTED_RESOURCE, row => { row.status = 'open'; });
    const response = await ui.api('gateway-apps?refresh=1');
    assert.equal(response.status, 200);
    const view = (await response.json()).servers?.[0] ?? {};
    const alpha = view.apps?.find(app => app.id === 'alpha');
    return {
      state: view.state,
      ...(view.error ? { error: view.error } : {}),
      alpha: alpha && { ref: alpha.ref, tools: alpha.tools, status: alpha.status },
      lists: current.log.filter(entry => entry.kind === 'list').length,
      listIds: [...new Set(current.log.filter(entry => entry.kind === 'list').map(entry => entry.idType))].join(','),
      listRequests: current.log.filter(entry => entry.kind === 'list').map(entry => entry.body),
      calls: current.log.filter(entry => entry.kind === 'call').map(entry => entry.name),
      authRow: authEntry(SCRIPTED_RESOURCE)?.status,
    };
  }

  async function runFilteredProxy(scenario) {
    const server = scriptedServer(scenario);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    stderr.resume();
    const done = runProxy({
      stdin, stdout, stderr, url: SCRIPTED_RESOURCE, name: 'gw', apps: ['alpha'], store, keys: store, credential: 'none',
      fetch: server.fetch, env: {},
    });
    const rl = createInterface({ input: stdout });
    const lines = rl[Symbol.asyncIterator]();
    const received = [];
    let serial = 0;
    const request = async (method, params) => {
      const id = ++serial;
      stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      for (;;) {
        const line = await within(lines.next(), 20_000, method);
        if (line.done) throw new Error('proxy closed');
        const message = JSON.parse(line.value);
        received.push(message);
        if (message.id === id && !Object.hasOwn(message, 'method')) return message;
      }
    };
    try {
      await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const names = [];
      const seen = new Set();
      let cursor;
      let listError;
      for (let page = 0; page < 40; page++) {
        const reply = await request('tools/list', cursor === undefined ? {} : { cursor });
        for (const tool of Array.isArray(reply.result?.tools) ? reply.result.tools : []) names.push(tool?.name);
        if (reply.error && typeof reply.error === 'object') { listError = reply.error; break; }
        const next = reply.result?.nextCursor;
        if (typeof next !== 'string' || !next || seen.has(next)) break;
        seen.add(next);
        cursor = next;
      }
      const ownListRequests = server.log.filter(entry => entry.kind === 'list' && entry.own).map(entry => entry.body);
      const call = await request('tools/call', { name: 'alpha_one', arguments: {} });
      const gatewayCall = await request('tools/call', { name: 'gw_call_read', arguments: {} });
      return {
        listed: !listError,
        ...(listError ? { listError: `${listError.code} ${listError.message}` } : {}),
        names,
        call: call.error ? call.error.code : 'ok',
        gatewayCall: gatewayCall.error ? gatewayCall.error.code : 'ok',
        longestOwnListing: server.log.filter(entry => entry.kind === 'list' && entry.own)
          .reduce((runs, entry) => { if (entry.first) runs.push(0); runs[runs.length - 1]++; return runs; }, [0])
          .reduce((most, run) => Math.max(most, run), 0),
        upstreamCalls: server.log.filter(entry => entry.kind === 'call').map(entry => entry.name),
        ownListIds: [...new Set(server.log.filter(entry => entry.kind === 'list' && entry.own).map(entry => entry.idType))].join(','),
        ownListRequests,
        privateReplies: received.filter(message => typeof message.id === 'string').length,
      };
    } finally {
      stdin.end();
      await within(done, 10_000, 'proxy shutdown').catch(() => {});
      rl.close();
    }
  }

  const scenarios = listingScenarios();
  assert.equal(scenarios.length, 255);
  for (const scenario of scenarios) {
    const label = `[${scenario.family}] ${scenario.id}`;
    const d = await runDiscovery(scenario);
    const p = await runFilteredProxy(scenario);
    const offered = d.state === 'ok' && Boolean(d.alpha?.ref);
    const passed = [...new Set(p.names)];

    // I3: nothing leaks.
    assert.ok(p.names.every(name => typeof name === 'string' && name.startsWith('alpha_')), `${label}: leaked tool name`);
    assert.notEqual(p.gatewayCall, 'ok', `${label}: gateway tool call succeeded`);
    assert.ok(p.upstreamCalls.every(name => String(name).startsWith('alpha_')), `${label}: upstream call leaked`);
    assert.equal(p.privateReplies, 0, `${label}: switchboard-list reply reached client`);

    // I1 & I2: no dead pick, same count.
    if (offered) {
      assert.equal(p.listed, true, `${label}: I1 dead pick`);
      assert.equal(d.alpha.tools, passed.length, `${label}: I2 count mismatch`);
      if (passed.includes('alpha_one')) assert.equal(p.call, 'ok', `${label}: alpha_one call failed`);
    }

    assert.ok(d.lists <= 10 && p.longestOwnListing <= 10, `${label}: exceeded 10 pages`);
    if (d.state !== 'ok' && d.state !== 'error') assert.equal(d.calls.length, 0, `${label}: called tool without gateway`);
    assert.ok(d.calls.every(name => name === 'gw_list_apps') && d.calls.length <= 1, `${label}: unexpected tools/call`);
    if (d.lists > 0) assert.equal(d.listIds, 'string', `${label}: discovery sent non-string list id`);
    if (p.ownListIds) assert.equal(p.ownListIds, 'string', `${label}: proxy sent non-string list id`);
    assert.deepEqual(d.listRequests, p.ownListRequests, `${label}: discovery and run proxy sent different tools/list requests`);
    for (const req of d.listRequests) {
      assert.equal(req.jsonrpc, '2.0', `${label}: unexpected jsonrpc`);
      assert.equal(req.method, 'tools/list', `${label}: unexpected method`);
      assert.match(String(req.id), /^switchboard-list-(?:[1-9]|10)$/, `${label}: unexpected list id ${req.id}`);
    }
    assert.equal(d.authRow, 'open', `${label}: auth row mutated`);

    // L10 & L11 outcomes.
    assert.equal(d.state, scenario.want.discovery, `${label}: discovery state`);
    assert.equal(p.listed ? 'ok' : 'fail', scenario.want.proxy, `${label}: proxy listed`);
    if (scenario.want.discovery === 'ok' && scenario.want.alpha !== undefined) {
      assert.equal(d.alpha?.tools, scenario.want.alpha, `${label}: alpha tool count`);
    }
    if (scenario.want.lists !== undefined) assert.equal(d.lists, scenario.want.lists, `${label}: discovery list requests`);
    if (!p.listed && scenario.want.proxy === 'fail') {
      assert.match(p.listError, /^-32000 gw: couldn't list tools for this class's app filter$/, `${label}: proxy error`);
    }
    if (!p.listed) assert.equal(p.call, -32000, `${label}: tools/call after failed listing`);
  }
});

test('gateway detection follows the decision table', async t => {
  const { store } = isolatedState(t);
  let current = scriptedServer({ pages: healthyPages() });
  const ui = await startSettings(t, store, {
    lookup: async () => [{ address: '127.0.0.1' }],
    fetch: (input, init) => current.fetch(input, init),
  });
  await recordMcpServers([{ type: 'http', name: 'gw', url: SCRIPTED_RESOURCE, headers: {} }], 'switchboard');
  await updateAuthEntry(SCRIPTED_RESOURCE, row => { row.status = 'open'; });
  await ui.save({
    version: 1,
    accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
    toolServers: [{ name: 'gw', type: 'http', url: SCRIPTED_RESOURCE }],
    classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }] }],
  });

  const scenarios = detectionScenarios();
  assert.equal(scenarios.length, 32);
  for (const scenario of scenarios) {
    current = scriptedServer(scenario);
    const res = await ui.api('gateway-apps?refresh=1');
    assert.equal(res.status, 200);
    const view = (await res.json()).servers[0];
    const calls = current.log.filter(entry => entry.kind === 'call').map(entry => entry.name);
    assert.equal(view.state, scenario.want.discovery, scenario.id);
    if (scenario.want.discovery === 'ok') {
      const alpha = view.apps?.find(app => app.id === 'alpha');
      assert.equal(alpha?.tools, scenario.want.alpha, scenario.id);
      assert.deepEqual(calls, ['gw_list_apps'], scenario.id);
    } else {
      assert.deepEqual(calls, [], scenario.id);
    }
  }
});

test('gateway catalog reply follows the decision table', async t => {
  const { store } = isolatedState(t);
  let current = scriptedServer({ pages: healthyPages() });
  const ui = await startSettings(t, store, {
    lookup: async () => [{ address: '127.0.0.1' }],
    fetch: (input, init) => current.fetch(input, init),
  });
  await recordMcpServers([{ type: 'http', name: 'gw', url: SCRIPTED_RESOURCE, headers: {} }], 'switchboard');
  await updateAuthEntry(SCRIPTED_RESOURCE, row => { row.status = 'open'; });
  await ui.save({
    version: 1,
    accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
    toolServers: [{ name: 'gw', type: 'http', url: SCRIPTED_RESOURCE }],
    classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }] }],
  });

  const scenarios = catalogReplyScenarios();
  assert.equal(scenarios.length, 25);
  for (const scenario of scenarios) {
    current = scriptedServer(scenario);
    const res = await ui.api('gateway-apps?refresh=1');
    assert.equal(res.status, 200);
    const view = (await res.json()).servers[0];
    assert.equal(view.state, scenario.want.discovery, scenario.id);
    if (scenario.want.discovery === 'ok') {
      assert.equal(view.apps?.length, scenario.want.rows, scenario.id);
      if (scenario.want.alpha !== undefined) {
        assert.equal(view.apps.find(app => app.id === 'alpha')?.tools, scenario.want.alpha, scenario.id);
      }
    } else {
      assert.equal(typeof view.error, 'string', scenario.id);
      assert.ok(view.error.length > 0, scenario.id);
      if (scenario.want.error) assert.equal(view.error, scenario.want.error, scenario.id);
    }
  }
});

test('gateway discovery gives up after its time budget', async t => {
  const { store } = isolatedState(t);
  let current = scriptedServer({ pages: healthyPages() });
  const ui = await startSettings(t, store, {
    discoveryTimeoutMs: 150,
    lookup: async () => [{ address: '127.0.0.1' }],
    fetch: (input, init) => current.fetch(input, init),
  });
  await recordMcpServers([{ type: 'http', name: 'gw', url: SCRIPTED_RESOURCE, headers: {} }], 'switchboard');
  await updateAuthEntry(SCRIPTED_RESOURCE, row => { row.status = 'open'; });
  await ui.save({
    version: 1,
    accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
    toolServers: [{ name: 'gw', type: 'http', url: SCRIPTED_RESOURCE }],
    classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }] }],
  });

  const hungCases = [
    { name: 'initialize never answers', scenario: { pages: healthyPages(), initHang: true }, lists: 0, calls: 0 },
    { name: 'tools/list page 1 never answers', scenario: { pages: [{ hang: true }] }, lists: 1, calls: 0 },
    { name: 'tools/list page 2 never answers', scenario: { pages: [{ ...healthyPages()[0], next: 'c1' }, { hang: true }] }, lists: 2, calls: 0 },
    { name: 'gw_list_apps never answers', scenario: { pages: healthyPages(), catalogHang: true }, lists: 1, calls: 1 },
  ];

  for (const hc of hungCases) {
    current = scriptedServer(hc.scenario);
    const first = (await (await ui.api('gateway-apps?refresh=1')).json()).servers[0];
    assert.equal(first.state, 'error', hc.name);
    assert.equal(typeof first.error, 'string', hc.name);
    assert.ok(first.error.length > 0, hc.name);
    assert.equal(typeof first.listedAt, 'string', hc.name);
    assert.equal(current.log.filter(entry => entry.kind === 'list').length, hc.lists, hc.name);
    assert.equal(current.log.filter(entry => entry.kind === 'call').length, hc.calls, hc.name);

    // Timeout errors are not cached: the next call without ?refresh=1 lists again.
    current = scriptedServer({ pages: healthyPages() });
    const again = (await (await ui.api('gateway-apps')).json()).servers[0];
    assert.equal(again.state, 'ok', hc.name);
    assert.equal(current.log.filter(entry => entry.kind === 'list').length, 1, hc.name);
  }
});

test('discovery and the run proxy send identical L1 switchboard-list-<n> request IDs across listings', async t => {
  const { store } = isolatedState(t);
  const gw = await startGatewayMcpFixture({ pageSize: 4 });
  t.after(gw.close);

  const ui = await startSettings(t, store);
  await recordMcpServers([{ type: 'http', name: 'gw', url: gw.resource, headers: {} }], 'switchboard');
  await updateAuthEntry(gw.resource, row => { row.status = 'open'; });
  await ui.save({
    version: 1,
    accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
    toolServers: [{ name: 'gw', type: 'http', url: gw.resource }],
    classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }] }],
  });

  const res = await ui.api('gateway-apps?refresh=1');
  assert.equal(res.status, 200);
  const expectedRequests = [
    { jsonrpc: '2.0', id: 'switchboard-list-1', method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 'switchboard-list-2', method: 'tools/list', params: { cursor: '4' } },
  ];
  const discoveryRequests = gw.requests.filter(r => r.body?.method === 'tools/list').map(r => r.body);
  assert.deepEqual(discoveryRequests, expectedRequests);

  const proxy = launchProxy(t, gw.resource, store, { apps: ['alpha'] });
  await proxy.send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  proxy.notify('notifications/initialized');

  const beforeFirst = gw.requests.length;
  const firstList = await proxy.send('tools/list', {});
  assert.deepEqual(firstList.result.tools.map(tool => tool.name), ['alpha_one']);
  const firstOwnRequests = gw.requests
    .slice(beforeFirst)
    .filter(r => r.body?.method === 'tools/list' && typeof r.body?.id === 'string')
    .map(r => r.body);
  assert.deepEqual(firstOwnRequests, expectedRequests);
  assert.deepEqual(firstOwnRequests, discoveryRequests);

  const beforeSecond = gw.requests.length;
  const secondList = await proxy.send('tools/list', {});
  assert.deepEqual(secondList.result.tools.map(tool => tool.name), ['alpha_one']);
  const secondOwnRequests = gw.requests
    .slice(beforeSecond)
    .filter(r => r.body?.method === 'tools/list' && typeof r.body?.id === 'string')
    .map(r => r.body);
  assert.deepEqual(secondOwnRequests, expectedRequests);
  assert.equal(proxy.received.some(message => typeof message.id === 'string'), false);
});

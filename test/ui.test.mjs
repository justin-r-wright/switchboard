import test from 'node:test';
import assert from 'node:assert/strict';
import { connectUi, uiHeaders } from './ui-access.mjs';
import { startOAuthMcpFixture } from './fixtures/oauth-mcp-server.mjs';
import { fakeAgySignIn } from './fixtures/agy.mjs';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import vm from 'node:vm';
import { createUiServer, defaultUiPort, startUi } from '../dist/ui/server.js';
import { analyticsHistory } from '../dist/ui/analytics.js';
import { hosts as hostDefinitions } from '../dist/hosts.js';
import { routeStatus, saveConfig, validateConfig } from '../dist/index.js';
import { claudeAllowance } from '../dist/adapters/claude.js';
import { runClass } from '../dist/router.js';
import { appendRun, readRuns, recordCap, statePath } from '../dist/state.js';
import { recordMcpServers, updateAuthEntry } from '../dist/mcp-auth.js';
import { openTimeline, publishProviderLog, readTimeline, retention } from '../dist/timeline.js';

const goUsageStub = fileURLToPath(new URL('./go-usage-stub.mjs', import.meta.url));

function stubGoUsageFetch(t, payload = {
  usage: {
    rolling: { status: 'ok', percent: 10, resetsAt: '2038-01-19T03:14:07.000Z' },
    weekly: { status: 'ok', percent: 20, resetsAt: '2038-01-25T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 30, resetsAt: '2038-02-01T00:00:00.000Z' },
  },
}) {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== 'https://opencode.ai/inference/go/v1/usage') return originalFetch(input, init);
    return Response.json(payload);
  };
}

function isolate(t) {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-ui-test-'));
  const variables = {
    HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state'),
    CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', XDG_DATA_HOME: '',
    PATH: [fileURLToPath(new URL('./fake-cli/', import.meta.url)), process.env.PATH].join(delimiter),
  };
  for (const [key, value] of Object.entries(variables)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('settings require a browser cookie and a loopback Origin for mutations', async t => {
  isolate(t);
  const { server, connectKey } = createUiServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  assert.equal(server.address().address, '127.0.0.1');

  const denied = await fetch(origin);
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get('Content-Type'), /^text\/plain/);
  assert.match(await denied.text(), /Run switchboard ui/);
  assert.equal(denied.headers.has('Access-Control-Allow-Origin'), false);
  const wrongHost = await new Promise((resolve, reject) => {
    const req = request(origin, { headers: { Host: `example.invalid:${port}` } }, response => {
      response.resume();
      resolve(response);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(wrongHost.statusCode, 403);
  assert.equal(wrongHost.headers['access-control-allow-origin'], undefined);

  const connect = await fetch(`${origin}/connect`);
  const connectCode = (await connect.text()).match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.doesNotMatch(connectCode, new RegExp(connectKey));
  assert.ok(connect.headers.get('Content-Security-Policy').includes(
    `script-src 'sha256-${createHash('sha256').update(connectCode).digest('base64')}'`,
  ));
  assert.equal((await connectUi(origin, connectKey, { Origin: 'http://foreign.invalid' })).status, 403);
  assert.equal((await connectUi(origin, 'wrong')).status, 401);
  const redeemed = await connectUi(origin, connectKey);
  assert.equal(redeemed.status, 200);
  const cookie = redeemed.headers.get('Set-Cookie');
  assert.match(cookie, /; HttpOnly; SameSite=Strict;/);
  assert.doesNotMatch(cookie, new RegExp(connectKey));
  const access = await uiHeaders(origin, connectKey);
  assert.equal(access.Cookie, cookie.split(';')[0]);
  const page = await fetch(origin, { headers: access });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.doesNotMatch(html, new RegExp(connectKey));
  const csp = page.headers.get('Content-Security-Policy');
  assert.match(csp, /frame-ancestors 'none'/);
  for (const tag of ['script', 'style']) {
    const markup = html.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))[1];
    assert.ok(csp.includes(`${tag}-src 'sha256-${createHash('sha256').update(markup).digest('base64')}'`));
  }
  assert.equal((await fetch(origin + '/api/config', { headers: { Origin: origin } })).status, 401);
  assert.equal((await fetch(origin + '/api/config', { headers: { Origin: origin, Cookie: access.Cookie } })).status, 401);
  assert.equal((await fetch(origin + '/api/config', { headers: { ...access, Cookie: '' } })).status, 401);
  assert.equal((await fetch(origin + '/api/config', { headers: { Authorization: 'Bearer ' + connectKey } })).status, 401);
  assert.equal((await fetch(origin + '/api/config?token=' + connectKey)).status, 401);

  for (const [method, path] of [
    ['POST', 'account-check'], ['POST', 'account-sign-in'], ['POST', 'discover'],
    ['POST', 'route-status'], ['POST', 'usage'], ['POST', 'cli-versions'],
    ['POST', 'cli-update'], ['POST', 'cli-update-cancel'], ['POST', 'cli-dismiss'], ['POST', 'ui-stop'],
    ['PUT', 'config'], ['DELETE', 'config'],
  ]) {
    const send = headers => fetch(origin + '/api/' + path, { method, headers });
    assert.equal((await send({ ...access, Origin: 'http://foreign.invalid' })).status, 403, path);
    assert.equal((await send({ Cookie: access.Cookie })).status, 403, path);
    assert.equal((await send({ Origin: origin })).status, 401, path);
  }
  assert.equal((await fetch(origin + '/api/usage', {
    method: 'POST', headers: { ...access, Origin: `http://localhost:${port}` },
  })).status, 200);
  const requestApi = (route, options = {}) => fetch(origin + '/api/' + route, {
    ...options, headers: { ...access, ...options.headers },
  });
  const config = await requestApi('config');
  assert.equal(config.status, 200);
  assert.equal(config.headers.has('Access-Control-Allow-Origin'), false);
  const snapshot = await config.json();
  assert.deepEqual(snapshot.config.accounts, []);
  const templates = await (await requestApi('templates')).json();
  assert.equal(templates.length, 9);
  for (const template of templates) {
    assert.equal(typeof template.purpose, 'string');
    assert.ok(template.purpose.length > 0);
    assert.equal(template.classes[0].purpose, undefined);
  }

  const account = { id: 'go', provider: 'opencode-go', home: 'go' };
  const next = { version: 1, accounts: [account], classes: [
    { name: 'coding', routes: [{ account: 'go', model: 'opencode/zen', effort: null }] },
  ] };
  const save = body => requestApi('config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body });
  const invalid = await save(JSON.stringify({ config: next, revision: snapshot.revision }));
  assert.equal(invalid.status, 422);
  assert.equal((await invalid.json()).field, 'classes[0].routes[0].model');

  next.classes[0].routes[0].model = 'opencode-go/example';
  const validBody = JSON.stringify({ config: next, revision: snapshot.revision });
  assert.equal((await save(validBody)).status, 200);
  assert.equal((await save(validBody)).status, 409);
  assert.equal((await save(' '.repeat(1024 * 1024 + 1))).status, 413);
  assert.deepEqual((await (await requestApi('config')).json()).config, next);
  assert.equal(statSync(join(process.env.XDG_CONFIG_HOME, 'switchboard', 'config.json')).mode & 0o777, 0o600);

  const status = await requestApi('route-status', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accounts: [account], selected: next.classes[0] }),
  });
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), [{ state: 'not-usable', reason: 'overage attestation missing', tick: true }]);
});

test('oversized drafts reliably return 413 for both Content-Length and chunked uploads', async t => {
  isolate(t);
  const { server, connectKey } = createUiServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const access = await uiHeaders(origin, connectKey);
  const oversized = ' '.repeat(1024 * 1024 + 1);
  for (let i = 0; i < 20; i++) {
    const response = await fetch(origin + '/api/config', {
      method: 'PUT',
      headers: { ...access, 'Content-Type': 'application/json' },
      body: oversized,
    });
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), { error: 'Draft is too large' });
  }
  const chunked = await new Promise((resolve, reject) => {
    const req = request(origin + '/api/config', {
      method: 'PUT',
      headers: {
        ...access,
        'Content-Type': 'application/json',
        'Transfer-Encoding': 'chunked',
      },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        try {
          resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('error', () => {});
    for (let i = 0; i < 17; i++) req.write(' '.repeat(65536));
    req.end();
  });
  assert.equal(chunked.status, 413);
  assert.deepEqual(chunked.body, { error: 'Draft is too large' });
  const followUp = await fetch(origin + '/api/config', { headers: access });
  assert.equal(followUp.status, 200);
});

test('discovery is authenticated, validates draft accounts, and only probes scanned folders', async t => {
  const root = isolate(t);
  const scanned = join(process.env.HOME, '.claude');
  const unscanned = join(root, 'unscanned');
  for (const directory of [scanned, unscanned]) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, '.claude.json'), '');
  }
  const { server, connectKey } = createUiServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const access = await uiHeaders(origin, connectKey);
  const discover = (accounts, cookie = access.Cookie, contentType = 'application/json') => fetch(origin + '/api/discover', {
    method: 'POST', headers: { ...access, 'Content-Type': contentType, Cookie: cookie },
    body: JSON.stringify({ accounts }),
  });
  assert.equal((await discover([], '')).status, 401);
  assert.equal((await discover([], access.Cookie, 'text/plain')).status, 415);
  for (const shape of [null, {}, [null], [{ id: 'wrong', provider: 'unknown', home: '~' }],
    [{ id: 'wrong', provider: 'codex', home: '~', provides: [1] }]]) {
    const invalid = await discover(shape);
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: 'Invalid accounts' });
  }
  const accounts = [{ id: 'claude', provider: 'claude', home: unscanned, bin: '/unavailable' }];
  const responses = await Promise.all([discover(accounts), discover(accounts)]);
  const result = responses.find(response => response.status === 200);
  const limited = responses.find(response => response.status === 429);
  assert.ok(result && limited, 'one simultaneous discovery gets the busy response');
  assert.equal(limited.headers.get('Retry-After'), '2');
  assert.deepEqual(await limited.json(), { error: 'Already finding accounts.' });
  const found = await result.json();
  const claude = found.filter(account => account.provider === 'claude');
  assert.deepEqual(claude.map(({ home, suggestedId, check }) => [home, suggestedId, check.usable]), [
    ['~/.claude', 'claude-2', true],
  ]);
  assert.equal(existsSync(join(process.env.XDG_CONFIG_HOME, 'switchboard/config.json')), false);
  const match = await discover([{ ...accounts[0], home: '~/.claude', bin: { ignored: true } }]);
  assert.equal(match.status, 200);
  assert.deepEqual((await match.json()).find(account => account.provider === 'claude'),
    { provider: 'claude', home: '~/.claude', suggestedId: 'claude', configuredAs: 'claude' });
});

test('settings reads capabilities from each provider without probing a CLI or changing the draft', async t => {
  const root = isolate(t);
  const path = (provider, file) => join(root, provider, file);
  for (const directory of ['codex', 'claude', 'opencode-go/config/opencode', 'agy/.gemini/config']) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  const codexFile = path('codex', 'config.toml');
  const toml = [
    'instructions = """', '[mcp_servers.ego-browser]', '"""',
    '# [mcp_servers.chrome]',
    "[mcp_servers.'cua-driver'] # a real MCP declaration",
    'command = "fixture # cmd"',
    '[mcp_servers.playwright]', 'enabled = false # switched off in Codex',
    '[mcp_servers.playwright.env]', 'SECRET = "fixture secret"',
  ].join('\n');
  writeFileSync(codexFile, toml);
  writeFileSync(path('claude', 'settings.json'), '{"mcpServers":{"puppeteer":{"command":"fixture"}}}');
  writeFileSync(path('claude', '.claude.json'), '{"mcpServers":{"chrome":{"command":"fixture"}}}');
  writeFileSync(path('opencode-go', 'config/opencode/opencode.json'), '{"mcp":{"playwright":{"type":"local"}}}');
  writeFileSync(path('opencode-go', 'config/opencode/opencode.jsonc'), [
    '{ // provider comment', '"mcp": {',
    '"playwright": { "enabled": false },',
    '"browser-use": { "url": "https://example.invalid/tool" },', '},', '}',
  ].join('\n'));
  const agyFile = path('agy', '.gemini/config/mcp_config.json');
  writeFileSync(agyFile, '{"mcpServers":{"computer-use":{"command":"fixture"}}}');
  const accounts = ['codex', 'claude', 'opencode-go', 'agy'].map(provider =>
    ({ id: provider, provider, home: path(provider, ''), bin: '/unavailable' }));
  const cls = { name: 'pilot', requires: ['browser', 'gpu'], routes: [
    { account: 'codex', model: 'gpt-6.2-sol', effort: null },
  ] };
  const { server, connectKey } = createUiServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const access = await uiHeaders(origin, connectKey);
  const check = async (selected, draftAccounts = accounts) => {
    const response = await fetch(origin + '/api/route-status', {
      method: 'POST', headers: { ...access, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accounts: draftAccounts, selected, includeCapabilities: true }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const result = await check(cls);
  assert.deepEqual(result.capabilities.map(([, report]) => [report.source, report.detected[0], report.unreadable]), [
    ['Codex config', { name: 'browser', servers: ['cua-driver'] }, false],
    ['Claude settings', { name: 'browser', servers: ['puppeteer', 'chrome'] }, false],
    ['OpenCode config', { name: 'browser', servers: ['browser-use'] }, false],
    ['Antigravity config', { name: 'browser', servers: ['computer-use'] }, false],
  ]);
  assert.deepEqual(result.routes[0].missingCapabilities, ['gpu']);
  assert.doesNotMatch(JSON.stringify(result), /fixture|example\.invalid|SECRET/);

  accounts[0].provides = ['gpu'];
  accounts[0].disabledCapabilities = ['browser'];
  assert.deepEqual((await check(cls)).routes[0].missingCapabilities, ['browser']);
  delete accounts[0].disabledCapabilities;
  assert.deepEqual((await check(cls)).routes, [{ state: 'unchecked' }]);
  assert.equal(readFileSync(codexFile, 'utf8'), toml);
  assert.equal(existsSync(join(process.env.XDG_CONFIG_HOME, 'switchboard/config.json')), false);

  writeFileSync(agyFile, 'invalid');
  rmSync(codexFile);
  const refreshed = new Map((await check()).capabilities);
  assert.deepEqual(refreshed.get('agy'), { source: 'Antigravity config', detected: [], unreadable: true });
  assert.deepEqual(refreshed.get('codex'), { source: 'Codex config', detected: [], unreadable: false });
});

test('route status shares router guards and ignores usage windows for other models', async t => {
  isolate(t);
  const claude = { id: 'claude', provider: 'claude', home: 'claude' };
  const agy = { id: 'agy', provider: 'agy', home: 'agy' };
  const cls = { name: 'coding', routes: [
    { account: 'claude', model: 'claude-fable-5-2', effort: 'high' },
    { account: 'claude', model: 'claude-opus-5-5', effort: 'high' },
    { account: 'agy', model: 'gemini-example', effort: 'high' },
  ] };
  saveConfig({ version: 1, accounts: [claude, agy], classes: [cls] });
  const resetAt = '2038-01-19T03:14:07.000Z';
  const { windows } = claudeAllowance({ rate_limits: {
    five_hour: { utilization: 8, resets_at: resetAt },
    seven_day: { utilization: 60, resets_at: resetAt },
    model_scoped: [{ display_name: 'Fable', utilization: 100, resets_at: resetAt }],
  } }, '');
  const report = { accounts: [{ id: 'claude', provider: 'claude', usable: true, windows }] };
  await recordCap('claude', 'claude-fable-5-2', 'Fable window exhausted', resetAt);
  const [fable, opus, gemini] = routeStatus(cls, report);
  assert.deepEqual(fable, {
    state: 'capped', modelOnly: true, window: 'Fable', reason: 'Fable window exhausted', resetAt,
  });
  const withoutFableUsage = { accounts: [{ ...report.accounts[0], windows: windows.filter(window => !window.appliesTo) }] };
  assert.deepEqual(routeStatus(cls, withoutFableUsage)[0], {
    state: 'capped', modelOnly: true, window: undefined, reason: 'Fable window exhausted', resetAt,
  });
  assert.deepEqual(opus, { state: 'ready', percentLeft: 40, window: 'seven_day', resetAt });
  assert.equal(gemini.tick, true);
  assert.equal(routeStatus({ ...cls, requires: ['browser'] }, report)[1].state, 'skipped');
  await recordCap('claude', '*', 'Account window exhausted', resetAt);
  await recordCap('@agy', 'blocked', 'Provider blocked');
  assert.deepEqual(routeStatus(cls, report).map(status => status.state), ['capped', 'capped', 'blocked']);
});

async function startUiApi(t) {
  const { server, connectKey } = createUiServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const access = await uiHeaders(origin, connectKey);
  return (path, method = 'GET', authenticated = true, data) => fetch(origin + '/api/' + path, {
    method,
    headers: {
      Connection: 'close', // Each request closes its socket when the response completes.
      ...(authenticated ? access : { Origin: access.Origin }),
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
}

async function readStatus(request) {
  const response = await request;
  await response.arrayBuffer();
  return response.status;
}

test('priority group validation reports the same fields in config and over HTTP', async t => {
  isolate(t);
  const api = await startUiApi(t);
  const { revision } = await (await api('config')).json();
  const config = {
    version: 1,
    accounts: [
      { id: 'a', provider: 'claude', home: 'a' },
      { id: 'b', provider: 'claude', home: 'b' },
      { id: 'go-a', provider: 'opencode-go', home: 'go' },
    ],
    groups: [{ name: 'g', accounts: ['a', 'b'] }],
    classes: [{ name: 'coding', routes: [{ group: 'g', model: 'haiku', effort: 'high' }] }],
  };
  const cases = [
    ['groups', draft => { draft.groups = {}; }],
    ['groups[0].name', draft => { draft.groups[0].name = 'bad name'; }],
    ['groups[0].name', draft => { draft.groups[0].name = 'a'; }],
    ['groups[1].name', draft => { draft.groups.push({ ...draft.groups[0] }); }],
    ['groups[0].accounts', draft => { draft.groups[0].accounts = []; }],
    ['groups[0].accounts', draft => { draft.groups[0].accounts = ['missing']; }],
    ['groups[0].accounts', draft => { draft.groups[0].accounts = ['a', 'a']; }],
    ['groups[0].accounts', draft => { draft.groups[0].accounts = ['a', 'go-a']; }],
    ['groups[0].mode', draft => { draft.groups[0].mode = 'fast'; }],
    ['classes[0].routes[0].group', (_draft, route) => { route.group = 'missing'; }],
    ['classes[0].routes[0]', (_draft, route) => { route.account = 'a'; }],
    ['classes[0].routes[0]', (_draft, route) => { delete route.group; }],
    ['classes[0].routes[0].effort', (_draft, route) => { route.effort = 'bad effort'; }],
    ['classes[0].routes[0].model', (draft, route) => {
      draft.groups[0].accounts = ['go-a'];
      route.model = 'opencode/zen';
    }],
  ];
  for (const [field, change] of cases) {
    const draft = structuredClone(config);
    change(draft, draft.classes[0].routes[0]);
    assert.throws(() => validateConfig(draft), { path: field });
    const response = await api('config', 'PUT', true, { config: draft, revision });
    assert.equal(response.status, 400, field);
    assert.equal((await response.json()).field, field);
  }
  const saved = await api('config', 'PUT', true, { config, revision });
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).config, config);
});

test('Manual and auto group draft status and usage share cached member readings', async t => {
  isolate(t);
  const accounts = [
    { id: 'a', provider: 'claude', home: '~/usage-demo' },
    { id: 'b', provider: 'claude', home: '~/usage-soon' },
  ];
  for (const account of accounts) mkdirSync(join(process.env.HOME, account.home.slice(2)), { recursive: true });
  const groups = [
    { name: 'g', accounts: ['a', 'b'] },
    { name: 'h', accounts: ['a', 'b'], mode: 'auto' },
  ];
  const selected = { name: 'coding', routes: [
    { group: 'g', model: 'haiku', effort: 'high' },
    { account: 'b', model: 'haiku', effort: 'high' },
  ] };
  saveConfig({ version: 1, accounts, groups, classes: [selected] });
  const api = await startUiApi(t);
  const reading = await (await api('usage')).json();
  assert.deepEqual(reading.groups, ['g', 'h'].map(name => ({
    name, order: ['b', 'a'], reason: 'soonest_reset',
  })));
  assert.deepEqual(reading.accounts[0].windows.map(window => [window.name, window.remainingPercent]),
    [['five_hour', 65], ['seven_day', 28], ['seven_day_opus', 50]]);
  const status = async mode => {
    const draft = { accounts, selected, groups: [{ ...groups[0], mode }] };
    const result = await api('route-status', 'POST', true, draft);
    assert.equal(result.status, 200);
    const routes = await result.json();
    assert.equal(routes.length, selected.routes.length);
    assert.equal(routes[1].state, 'ready');
    return routes[0];
  };
  assert.equal((await api('route-status', 'POST', true, {
    accounts, selected, groups: [{ ...groups[0], mode: 'fast' }],
  })).status, 400);
  assert.equal((await api('route-status', 'POST', true, {
    accounts, selected, groups: [{ ...groups[0], accounts: [7] }],
  })).status, 400);
  const manual = await status('manual');
  assert.deepEqual(manual.members.map(member => member.account), ['a', 'b']);
  assert.equal(manual.account, 'a');
  assert.equal(manual.percentLeft, 28);
  assert.equal(manual.auto, undefined);
  const auto = await status('auto');
  assert.deepEqual(auto.members.map(member => member.account), ['b', 'a']);
  assert.equal(auto.account, 'b');
  assert.equal(auto.auto, 'soonest_reset');

  await recordCap('a', '*', 'Account window exhausted', '2038-01-19T03:14:07.000Z');
  const capped = await status('manual');
  assert.deepEqual(capped.members.map(member => [member.account, member.state]), [['a', 'capped'], ['b', 'ready']]);
  assert.equal(capped.account, 'b');
  assert.equal(capped.state, 'ready');
  assert.deepEqual(await (await api('usage')).json(), reading);
  for (const account of accounts) {
    assert.equal(readFileSync(join(process.env.HOME, account.home.slice(2), 'usage-reads'), 'utf8'), 'read\n');
  }
});

test('usage coalesces cached reads and retains the last capped snapshot after a scoped refresh fails', async t => {
  const root = isolate(t);
  const home = join(root, 'usage-fixture');
  const second = join(root, 'other', 'usage-fixture');
  fakeAgySignIn(home);
  fakeAgySignIn(second);
  mkdirSync(join(root, 'go', 'data', 'opencode'), { recursive: true });
  writeFileSync(
    join(root, 'go', 'data', 'opencode', 'auth.json'),
    JSON.stringify({ 'opencode-go': { type: 'api', key: 'oc_sk_ui_fixture_0000000001' } }),
    { mode: 0o600 },
  );
  stubGoUsageFetch(t);
  saveConfig({ version: 1, classes: [], accounts: [
    { provider: 'agy', id: 'agy', home, riskAccepted: true },
    { provider: 'agy', id: 'second', home: second, riskAccepted: true },
    { provider: 'claude', id: 'missing', home: join(root, 'signed-out') },
    { provider: 'opencode-go', id: 'go', home: join(root, 'go') },
  ] });
  const api = await startUiApi(t);
  const get = async (path, method) => (await api(path, method)).json();
  assert.equal((await api('usage', 'POST', false)).status, 401);
  const [initial, simultaneous] = await Promise.all([get('usage'), get('usage')]);
  assert.deepEqual(simultaneous, initial);
  const [reading, , missing, go] = initial.accounts;
  assert.equal(reading.poolCapped, true);
  assert.equal(reading.unavailable, false);
  assert.equal(reading.windows[0].remainingPercent, 0);
  assert.equal(missing.unavailable, true);
  assert.equal(missing.updatedAt, undefined);
  assert.equal(go.unsupported, undefined);
  assert.equal(go.unavailable, false);
  assert.deepEqual(go.windows, [
    { name: 'five_hour', remainingPercent: 90, resetAt: '2038-01-19T03:14:07.000Z' },
    { name: 'weekly', remainingPercent: 80, resetAt: '2038-01-25T00:00:00.000Z' },
    { name: 'monthly', remainingPercent: 70, resetAt: '2038-02-01T00:00:00.000Z' },
  ]);
  assert.deepEqual(await get('usage'), initial);
  assert.equal(readFileSync(join(home, 'usage-reads'), 'utf8'), 'read\n');

  writeFileSync(join(home, 'usage-offline'), '');
  const stale = await get('usage?account=agy', 'POST');
  assert.equal(stale.accounts[0].unavailable, true);
  assert.equal(stale.accounts[0].poolCapped, true);
  assert.equal(stale.accounts[0].updatedAt, reading.updatedAt);
  assert.deepEqual(stale.accounts[0].windows, reading.windows);
  assert.equal(readFileSync(join(second, 'usage-reads'), 'utf8'), 'read\n');
  assert.equal((await api('usage?account=unknown', 'POST')).status, 404);

  rmSync(join(home, 'usage-offline'));
  assert.equal((await get('usage?account=agy', 'POST')).accounts[0].unavailable, false);
  assert.equal(existsSync(join(home, 'usage-sent-a-turn')), false);
  assert.equal(existsSync(join(second, 'usage-sent-a-turn')), false);
  saveConfig({ version: 1, classes: [], accounts: [{ provider: 'claude', id: 'agy', home: join(root, 'signed-out') }] });
  const [changed] = (await get('usage')).accounts;
  assert.equal(changed.unavailable, true);
  assert.deepEqual(changed.windows, []);
  assert.equal(changed.updatedAt, undefined);
});

test('a capped route reuses the fresh usage check from settings across CLI processes', async t => {
  const root = isolate(t);
  const home = join(root, 'codex-cap-recheck');
  mkdirSync(home);
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    ordinaryUsageAllowed: true, rateLimits: { limitId: 'codex', primary: { usedPercent: 100 } },
  }), { mode: 0o600 });
  saveConfig({ version: 1, accounts: [
    { id: 'codex', provider: 'codex', home },
    { id: 'backup', provider: 'claude', home: join(root, 'ok') },
  ], classes: [{ name: 'coding', routes: [
    { account: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' },
    { account: 'backup', model: 'haiku', effort: 'low' },
  ] }] });
  await recordCap('codex', '*', 'Codex ordinary usage limit reached', '2038-01-19T03:14:07.000Z');

  const { line } = await launchUiCli(t, ['--port', String(await freePort())], root);
  const url = new URL(line);
  const headers = await uiHeaders(url.origin, url.hash.slice(1));
  const refreshed = await fetch(`${url.origin}/api/usage?account=codex`, { method: 'POST', headers });
  assert.equal(refreshed.status, 200);
  const [codex] = (await refreshed.json()).accounts;
  assert.equal(codex.capped, true);
  assert.equal(codex.windows[0].remainingPercent, 0);
  const reads = () => readFileSync(join(root, 'codex-usage-reads'), 'utf8');
  assert.equal(reads(), 'read\n');

  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  for (let count = 0; count < 2; count++) {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, 'run', 'coding', '--', 'fixture prompt'],
      { cwd: root, timeout: 15_000 });
    assert.equal(stdout.trim(), 'ok');
    assert.deepEqual(readRuns(1)[0].attempts.map(({ account, outcome }) => [account, outcome]),
      [['codex', 'skipped'], ['backup', 'ok']]);
  }
  assert.equal(reads(), 'read\n');
});

test('Analytics range and buckets use Pacific midnight and stay correct across both DST transitions', t => {
  isolate(t);
  const spring = analyticsHistory('today', undefined, Date.parse('2026-03-08T18:00:00Z'));
  const fall = analyticsHistory('today', undefined, Date.parse('2026-11-01T18:00:00Z'));
  assert.equal(new Date(spring.start).toISOString(), '2026-03-08T08:00:00.000Z');
  assert.equal(new Date(spring.buckets[0].end).toISOString(), '2026-03-08T11:00:00.000Z');
  assert.equal(new Date(spring.end).toISOString(), '2026-03-09T07:00:00.000Z');
  assert.equal(new Date(fall.start).toISOString(), '2026-11-01T07:00:00.000Z');
  assert.equal(new Date(fall.buckets[0].end).toISOString(), '2026-11-01T12:00:00.000Z');
  assert.equal(new Date(fall.end).toISOString(), '2026-11-02T08:00:00.000Z');
  const rollover = analyticsHistory('today', undefined, Date.parse('2026-11-25T00:10:00Z'));
  assert.equal(new Date(rollover.start).toISOString(), '2026-11-24T08:00:00.000Z');
});

test('Analytics reads beyond recent completions and returns only overlapping runs in a cap inspection', async t => {
  isolate(t);
  const now = Date.now();
  const iso = minutes => new Date(now + minutes * 60_000).toISOString();
  const attempt = { provider: 'agy', model: 'gemini-test', account: 'agy', outcome: 'ok', effort: null };
  const run = (id, start, end, attempts = [attempt]) => ({
    run: id, class: 'coding', platform: 'cli', started: iso(start), ended: iso(end), outcome: 'ok', attempts,
  });
  const records = [
    run('r_older', -49, -41),
    run('r_overlapping', -50, -20),
    run('r_cap', -25, -10, [{ ...attempt, outcome: 'cap', handoffText: 'private handoff', apiKeySource: 'private auth' }]),
    ...Array.from({ length: 52 }, (_, i) => run('r_recent-' + i, -8, -1)),
  ];
  mkdirSync(statePath(''), { recursive: true });
  writeFileSync(statePath('runs.jsonl'), records.map(JSON.stringify).join('\n') + '\n', { mode: 0o600 });
  const api = await startUiApi(t);
  assert.equal(await readStatus(api('analytics', 'GET', false)), 401);
  assert.equal(await readStatus(api('analytics?period=all')), 400);
  assert.equal(await readStatus(api('analytics?capRun=r_older')), 404);
  const period = await (await api('analytics?period=week')).json();
  assert.equal(period.runs.length, 55);
  assert.equal(period.earliest, Date.parse(iso(-50)));
  const cap = await (await api('analytics?capRun=r_cap')).json();
  assert.equal(cap.start, Date.parse(iso(-40)));
  assert.equal(cap.end, Date.parse(iso(-10)));
  assert.equal(cap.capBasis, 'run_end');
  assert.deepEqual(cap.runs.map(item => item.run), ['r_cap', 'r_overlapping']);
  assert.equal(cap.runs[0].attempts[0].handoffText, undefined);
  assert.equal(cap.runs[0].attempts[0].apiKeySource, undefined);
});

test('Analytics cap inspection anchors on the cap attempt, preflight start, or run end fallback', async t => {
  isolate(t);
  const now = Date.now();
  const iso = minutes => new Date(now + minutes * 60_000).toISOString();
  const codexOk = (start, end) => ({
    provider: 'codex', model: 'gpt-5', account: 'codex', outcome: 'ok', effort: null,
    started: iso(start), ended: iso(end),
  });
  const records = [
    {
      run: 'r_before_cap', class: 'coding', platform: 'cli',
      started: iso(-45), ended: iso(-35), outcome: 'ok',
      attempts: [{ provider: 'agy', model: 'gemini-test', account: 'agy', outcome: 'ok', effort: null, started: iso(-45), ended: iso(-35) }],
    },
    {
      run: 'r_switched', class: 'coding', platform: 'cli',
      started: iso(-30), ended: iso(-6), outcome: 'ok',
      attempts: [
        { provider: 'agy', model: 'gemini-test', account: 'agy', outcome: 'cap', effort: null, started: iso(-30), ended: iso(-20) },
        codexOk(-20, -6),
      ],
    },
    {
      run: 'r_after_cap', class: 'coding', platform: 'cli',
      started: iso(-18), ended: iso(-8), outcome: 'ok',
      attempts: [codexOk(-18, -8)],
    },
    {
      run: 'r_preflight', class: 'coding', platform: 'cli',
      started: iso(-20), ended: iso(-8), outcome: 'ok',
      attempts: [
        { provider: 'agy', model: 'gemini-test', account: 'agy', outcome: 'cap', phase: 'preflight', effort: null },
        codexOk(-20, -8),
      ],
    },
  ];
  mkdirSync(statePath(''), { recursive: true });
  writeFileSync(statePath('runs.jsonl'), records.map(JSON.stringify).join('\n') + '\n', { mode: 0o600 });
  const api = await startUiApi(t);
  assert.equal(await readStatus(api('analytics?capRun=r_switched&capAttempt=abc')), 400);
  assert.equal(await readStatus(api('analytics?capAttempt=0')), 400);
  assert.equal(await readStatus(api('analytics?capRun=r_switched&capAttempt=1')), 404);

  const switched = await (await api('analytics?capRun=r_switched&capAttempt=0')).json();
  assert.equal(switched.start, Date.parse(iso(-50)));
  assert.equal(switched.end, Date.parse(iso(-20)));
  assert.equal(switched.capBasis, 'cap');
  assert.deepEqual(switched.runs.map(item => item.run), ['r_switched', 'r_before_cap']);

  const preflight = await (await api('analytics?capRun=r_preflight&capAttempt=0')).json();
  assert.equal(preflight.start, Date.parse(iso(-50)));
  assert.equal(preflight.end, Date.parse(iso(-20)));
  assert.equal(preflight.capBasis, 'cap');
  assert.equal(preflight.runs.some(item => item.run === 'r_preflight'), true);
  assert.equal(preflight.runs.some(item => item.run === 'r_after_cap'), false);
});

function loadUi({ fetch, timers, globals } = {}) {
  const html = readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1].replace(/\nvoid connect\(\);\s*$/, '');
  const nodes = new Map();
  function FakeNode(tag = '') {
    this.tag = tag;
    this.attrs = {};
    this.children = [];
    this.events = new Map();
    const classes = new Set();
    this.classList = {
      add: value => classes.add(value), remove: value => classes.delete(value),
      contains: value => classes.has(value),
      toggle: (value, force) => force ? classes.add(value) : classes.delete(value),
    };
  }
  FakeNode.prototype = {
    get id() { return this.attrs.id; },
    set id(value) { this.setAttribute('id', value); },
    get className() { return this.classes; },
    set className(value) {
      this.classes = value;
      for (const name of String(value).split(/\s+/).filter(Boolean)) this.classList.add(name);
    },
    get isConnected() {
      for (let node = this; node; node = node.parent) {
        if (node === body || (node.attrs.id && nodes.get(node.attrs.id) === node)) return true;
      }
      return false;
    },
    get dataset() {
      return {
        usageAge: this.attrs['data-usage-age'],
        prefix: this.attrs['data-prefix'],
        cliTool: this.attrs['data-cli-tool'],
        cliWait: this.attrs['data-cli-wait'],
        tab: this.attrs['data-tab'],
      };
    },
    addEventListener(type, action, options) {
      if (!this.events.has(type)) this.events.set(type, []);
      const handler = options?.once ? event => {
        const list = this.events.get(type);
        const index = list?.indexOf(handler) ?? -1;
        if (index !== -1) list.splice(index, 1);
        action(event);
      } : action;
      this.events.get(type).push(handler);
    },
    dispatch(type, event = {}) {
      for (const action of [...(this.events.get(type) ?? [])]) action({ preventDefault() {}, currentTarget: this, ...event });
    },
    setAttribute(key, value) { this.attrs[key] = String(value); },
    getAttribute(key) { return this.attrs[key] ?? null; },
    removeAttribute(key) { delete this.attrs[key]; },
    replaceChildren(...items) {
      for (const child of this.children) if (child instanceof FakeNode) child.parent = undefined;
      this.children = items;
      for (const child of items) if (child instanceof FakeNode) child.parent = this;
    },
    replaceWith(node) {
      if (!this.parent) return;
      const parent = this.parent;
      parent.replaceChildren(...parent.children.map(child => child === this ? node : child));
    },
    append(...items) {
      this.children.push(...items);
      for (const child of items) if (child instanceof FakeNode) child.parent = this;
    },
    prepend(...items) {
      this.children.unshift(...items);
      for (const child of items) if (child instanceof FakeNode) child.parent = this;
    },
    closest(selector) {
      if (!selector.startsWith('.')) return null;
      const cls = selector.slice(1);
      for (let node = this; node; node = node.parent) {
        if (node.classList?.contains(cls)) return node;
      }
      return null;
    },
    querySelector() { return null; },
    querySelectorAll(selector) {
      if (!selector.startsWith('.')) return [];
      const cls = selector.slice(1);
      const found = [];
      const visit = node => {
        for (const child of node.children) {
          if (!(child instanceof FakeNode)) continue;
          if (child.classList.contains(cls)) found.push(child);
          visit(child);
        }
      };
      visit(this);
      return found;
    },
    contains(node) { return this === node || this.children.some(child => child instanceof FakeNode && child.contains(node)); },
    matches(selector) {
      if (selector === ':focus-visible') return Boolean(this.focusVisible);
      if (selector === '.cli-row[aria-busy=true] > .ib') {
        return this.classList.contains('ib') && this.parent?.classList.contains('cli-row') &&
          this.parent?.getAttribute('aria-busy') === 'true';
      }
      return false;
    },
    focus() {
      document.activeElement = this;
      this.dispatch('focus');
    },
    showModal() { this.open = true; },
    close() { this.open = false; this.dispatch('close'); },
  };
  const stubNode = tag => new FakeNode(tag);
  const findInTree = (root, id) => {
    if (root.attrs.id === id) return root;
    for (const child of root.children) {
      if (!(child instanceof FakeNode)) continue;
      const hit = findInTree(child, id);
      if (hit) return hit;
    }
    return null;
  };
  const byId = id => {
    for (const root of [body, ...nodes.values()]) {
      const hit = findInTree(root, id);
      if (hit) return hit;
    }
    if ((id.startsWith('cli-') && id !== 'cli-updates') ||
        id.endsWith('-gw-retry') || id.endsWith('-gw-apps-heading') ||
        id === 'retry-class-gateway-apps' || id === 'retry-set-gateway-apps') return null;
    if (!nodes.has(id)) {
      const node = stubNode('div');
      node.setAttribute('id', id);
      nodes.set(id, node);
    }
    return nodes.get(id);
  };
  const withAttribute = (root, name) => root.children.flatMap(child => child instanceof FakeNode
    ? [...(child.getAttribute(name) === null ? [] : [child]), ...withAttribute(child, name)] : []);
  const body = stubNode('body');
  const document = Object.assign(stubNode('document'), {
    body, getElementById: byId, querySelector: () => null,
    querySelectorAll: selector => selector === '[data-usage-age]'
      ? [...nodes.values()].filter(node => node.getAttribute('data-usage-age') !== null)
      : selector === '[data-cli-wait]' ? [...nodes.values()].flatMap(node => withAttribute(node, 'data-cli-wait')) : [],
    createElement: tag => stubNode(tag), createElementNS: (_ns, tag) => stubNode(tag),
    activeElement: body, hidden: false,
    ...globals?.document,
  });
  const context = {
    console, Intl, Date, Math, Number, String, Boolean, Array, Object, Map, Set, WeakMap, WeakSet,
    JSON, RegExp, Error, Promise, URL, URLSearchParams, encodeURIComponent, structuredClone, fetch,
    performance: { now: () => Date.now() },
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {}, requestAnimationFrame: () => 0,
    ...timers, Node: FakeNode, document,
    window: { addEventListener() {}, scrollY: 0, scrollTo() {}, ...globals?.window },
    location: { href: 'http://127.0.0.1/', pathname: '/' },
    history: { replaceState() {} },
    localStorage: { getItem: () => null },
    ...globals?.extra,
  };
  vm.createContext(context);
  vm.runInContext(script, context);
  return { byId, document, evaluate: code => vm.runInContext(code, context) };
}

const nodeText = node => typeof node === 'string' ? node
  : node?.textContent ?? (node?.children ? node.children.map(nodeText).join(' ').replace(/\s+/g, ' ').trim() : '');

test('Runs maps Claude refusal kinds to user-facing messages and preserves older reasons', () => {
  const { evaluate } = loadUi();
  const expected = {
    overage_on: ['Usage credits on', 'Usage credits are on. Turn them off to use this account.'],
    spend_on: ['Usage credits on', 'Usage credits can still be charged. Turn them off to use this account.'],
    unreadable: ['Can’t confirm', 'Couldn’t confirm usage credits are off. Nothing to change; rechecks next run.'],
    signed_out: ['Not signed in', 'Not signed in. Sign in from Terminal to use this account.'],
    identity_mismatch: ['Sign in again', 'Sign-in doesn’t match this account’s subscription. Sign in again.'],
    usage_cap: ['Capped', 'This Claude account has reached its usage limit.'],
    route_policy: ['Route blocked', 'Switchboard blocked this Claude route.'],
  };
  for (const [kind, [short, long]] of Object.entries(expected)) {
    const attempt = JSON.stringify({ claudeRefusalKind: kind, reason: 'Check Claude usage settings' });
    assert.equal(evaluate(`attemptReason(${attempt})`), short);
    assert.equal(evaluate(`attemptReason(${attempt}, true)`), long);
  }
  assert.equal(evaluate('attemptReason({ reason: "old reason" }, true)'), 'old reason');
  assert.equal(evaluate('attemptReason({ claudeRefusalKind: "future_kind", reason: "raw reason" })'), 'Route blocked');
});

test('Runs displays the same recorded policy reason with or without a timeline', () => {
  const settings = { source: 'shared_account', key: 'hooks', path: '~/.claude/settings.json' };
  const shared = 'Switchboard read the account’s hooks entry in ~/.claude/settings.json as a project setting.';
  const generic = 'Route blocked · Switchboard blocked this Claude route.';
  const cases = [
    ['route_policy', settings, shared],
    ['route_policy', { source: 'project', key: 'mcpServers', path: '.claude/settings.local.json' },
      'Switchboard skipped this account because the project defines mcpServers in .claude/settings.local.json.'],
    ['route_policy', { ...settings, source: 'project' },
      'Switchboard skipped this account because the project defines hooks in ~/.claude/settings.json.'],
    ['route_policy', { source: 'project', key: 'unrecognizedKey', path: '/private/fixture/settings.json' },
      'A project setting blocked this account.'],
    ['route_policy', { ...settings, path: '/private/fixture/settings.json' }, generic],
    ['unknown_kind', settings, generic],
    [undefined, undefined, generic],
  ];
  for (const [kind, detail, expected] of cases) {
    const cap = { provider: 'claude', account: 'capped-fixture', model: 'haiku', outcome: 'cap', claudeRefusalKind: 'usage_cap' };
    const skipped = { provider: 'claude', account: 'blocked-fixture', model: 'haiku', outcome: 'skipped',
      phase: 'preflight', reason: 'Legacy hooks and MCP string with /private/fixture/private-command',
      claudeRefusalKind: kind, claudeSettingsRefusal: detail };
    const success = { provider: 'codex', account: 'winner-fixture', model: 'gpt-6.2-sol', effort: 'high', outcome: 'ok' };
    const run = { run: 'r_fixture', outcome: 'ok', class: 'coding', attempts: [cap, skipped, success] };
    const events = run.attempts.flatMap((attempt, index) => [
      { type: 'attempt_start', attempt: index, ...attempt },
      { type: 'preflight', attempt: index, ok: index === 2, ...attempt },
      { type: 'attempt_end', attempt: index, ...attempt },
    ]);
    const { evaluate } = loadUi({ globals: { extra: { run, events } } });
    evaluate('draft = { accounts: [] }');
    const normalize = text => text.replace(/\s+\.(?=\s|$)/g, '.').replace(/\s+/g, ' ').trim();
    for (const [tree, groups] of [
      [evaluate('renderTimeline(run, { events })'), nodes => nodes.find(node => node.className === 'tlist').children],
      [evaluate('missingTimeline(run)'), nodes => nodes.find(node => node.getAttribute('role') === 'table').children.slice(1)],
    ]) {
      const attempts = groups(tree);
      assert.equal(attempts.length, 3);
      assert.match(nodeText(attempts[0]), /capped-fixture.*This Claude account has reached its usage limit/);
      assert.ok(normalize(nodeText(attempts[1])).includes(expected), nodeText(attempts[1]));
      assert.match(nodeText(attempts[2]), /winner-fixture/);
      assert.doesNotMatch(attempts.map(nodeText).join(' '), /private-command|unrecognizedKey|private\/fixture/);
    }
  }
});

test('Runs attributes a successful result only to its recorded winning attempt', () => {
  const { evaluate } = loadUi();
  function row(outcome, attempt) {
    const run = { run: 'r_result', class: 'coding', outcome, started: '2026-01-01T00:00:00Z',
      ended: '2026-01-01T00:01:00Z', attempts: [attempt] };
    return nodeText(evaluate(`runRow(${JSON.stringify(run)})`));
  }
  const attempt = { outcome: 'ok', account: 'fixture', model: 'fixture-model', effort: 'low' };
  for (const [provider, name] of [['codex', 'Codex'], ['claude', 'Claude Code'], ['opencode-go', 'OpenCode Go']]) {
    assert.match(row('ok', { ...attempt, provider }), new RegExp(`Completed on ${name}.*fixture-model`));
  }
  assert.doesNotMatch(row('ok', attempt), /Completed on/);
  assert.doesNotMatch(row('ok', { ...attempt, outcome: 'skipped', provider: 'claude' }), /Completed on/);
  assert.match(row('failed', { ...attempt, provider: 'codex' }), /failed.*No route completed/);
  assert.match(row('review', { ...attempt, provider: 'codex' }), /review.*Stopped for review/);
});

test('Accounts renders the generic blocked message for an unrecognized Claude run refusal', async () => {
  const id = 'claude-fixture';
  const { evaluate, byId } = loadUi({
    timers: { setTimeout: () => 0 },
    fetch: async () => ({
      ok: true,
      json: async () => ({ revision: 'fixture', accounts: [{
        id, lastAt: 2000, runRefusal: { kind: 'future_kind', skipped: 1, firstAt: 1000, lastAt: 2000 },
      }] }),
    }),
  });
  evaluate(`
    saved = { version: 1, accounts: [{ id: '${id}', provider: 'claude', home: 'fixture' }], classes: [] };
    draft = structuredClone(saved);
    revision = 'fixture';
    pane = 'accounts';
  `);

  await evaluate('readClaudeRunChecks()');
  assert.equal(nodeText(byId('account-status-' + id)), 'Blocked');
  assert.equal(nodeText(byId('account-reason-' + id)), 'Route blocked');
  assert.match(nodeText(byId('account-card-' + id)), /Switchboard blocked this Claude route\./);
});

test('Check again keeps a run refusal until the next passing run refreshes the Accounts card', async () => {
  const id = 'claude-fixture';
  const revision = 'fixture';
  const runRefusal = {
    kind: 'unreadable', skipped: 2, firstAt: 1000, lastAt: 2000, diagnostic: '{"latest_run":true}',
  };
  let checks = [{ id, lastAt: 2000, runRefusal }];
  let doctor = { id, usable: false, checkedAt: 4000, startedAt: 3000, windows: [],
    claudeRefusalKind: 'unreadable', claudeUsageDiagnostic: '{"doctor_only":true}', reason: 'Check Claude usage settings' };
  const { evaluate, byId } = loadUi({
    timers: { setTimeout: () => 0 },
    fetch: async endpoint => {
      const payloads = {
        '/api/claude-refusals': { revision, accounts: checks },
        '/api/account-check': { revision, accounts: [doctor] },
        '/api/route-status': { routes: [], capabilities: [] },
      };
      assert.ok(payloads[endpoint], endpoint);
      return { ok: true, json: async () => payloads[endpoint] };
    },
  });
  evaluate(`
    saved = { version: 1, accounts: [{ id: '${id}', provider: 'claude', home: 'fixture' }], classes: [] };
    draft = structuredClone(saved);
    revision = '${revision}';
    pane = 'accounts';
  `);
  const card = () => nodeText(byId('account-card-' + id));
  await evaluate('readClaudeRunChecks()');
  assert.match(card(), /You don’t need to change anything/);
  assert.equal(byId('account-refusal-count').hidden, true);

  await evaluate('checkAccounts(draft.accounts[0])');
  assert.match(card(), /last checked/);
  assert.match(card(), /"latest_run": true/);
  assert.doesNotMatch(card(), /doctor_only|Check Claude usage settings/);
  assert.match(byId('announcer').textContent, /Couldn’t confirm usage credits are off. Nothing to change./);

  checks = [{ id, lastAt: 5000, runRefusal: { ...runRefusal, kind: 'overage_on', lastAt: 5000 } }];
  await evaluate('readClaudeRunChecks()');
  const resetAt = '2026-12-03T18:00:00Z';
  doctor = { id, usable: false, checkedAt: 7000, startedAt: 6000, windows: [], overageGuard: 'ok',
    claudeRefusalKind: 'usage_cap', failedResetAt: resetAt };
  await evaluate('checkAccounts(draft.accounts[0])');
  assert.match(card(), /Usage credits are on/);
  assert.match(card(), /✕ Usage credits on/);
  assert.match(card(), /last checked/);
  const capResult = 'Capped · resets ' + evaluate(`nowLabel('${resetAt}')`);
  assert.ok(card().includes(capResult));
  assert.equal(nodeText(byId('account-status-' + id)), 'Usage credits on');
  assert.equal(byId('account-refusal-count').textContent, 1);
  assert.equal(byId('announcer').textContent, id + ' · Usage credits are on · ' + capResult);

  doctor = { id, usable: false, checkedAt: 9000, startedAt: 8000, windows: [], overageGuard: 'blocked',
    claudeRefusalKind: 'route_policy', reason: 'Raw policy refusal' };
  await evaluate('checkAccounts(draft.accounts[0])');
  assert.match(card(), /Usage credits are on/);
  assert.match(card(), /✕ Usage credits on/);
  assert.match(card(), /Open Usage settings/);
  assert.ok(card().includes('last checked ' + evaluate('nowLabel(9000)')));
  assert.match(card(), /Route blocked/);
  assert.doesNotMatch(card(), /Capped|Raw policy refusal/);
  assert.equal(nodeText(byId('account-status-' + id)), 'Usage credits on');
  assert.equal(byId('account-refusal-count').textContent, 1);
  assert.equal(byId('announcer').textContent, id + ' · Usage credits are on · Route blocked');

  doctor = { id, usable: true, checkedAt: 11000, startedAt: 10000, windows: [], overageGuard: 'ok' };
  await evaluate('checkAccounts(draft.accounts[0])');
  assert.match(card(), /Usage credits are on/);
  assert.match(card(), /✓ Check passed .* · next run confirms/);
  assert.doesNotMatch(card(), /Capped|Route blocked/);
  assert.equal(byId('account-refusal-count').textContent, 1);
  assert.equal(byId('announcer').textContent, id + ' · Check passed. The next run confirms.');

  const details = { source: 'shared_account', key: 'hooks', path: '~/.claude/settings.json',
    context: { host: 'openbot', agentName: 'Fixture Agent', className: 'operator' } };
  checks = [{ id, lastAt: 12000, runRefusal: { ...runRefusal, kind: 'route_policy', settings: details, lastAt: 12000 } }];
  await evaluate('readClaudeRunChecks()');
  assert.match(card(), /Account hooks read as project hooks.*~\/.claude\/settings.json.*Keep your Claude hooks/);
  assert.match(card(), /let queued turns finish.*Quit and reopen OpenBot.*Start a new Fixture Agent turn with Switchboard\/operator/);

  doctor = { ...doctor, startedAt: 13000, checkedAt: 14000 };
  await evaluate('checkAccounts(draft.accounts[0])');
  assert.match(card(), /Account hooks read as project hooks/);
  assert.match(card(), /✓ Check passed .* · next run confirms/);
  assert.equal(nodeText(byId('account-status-' + id)), 'Blocked');
  assert.equal(byId('announcer').textContent, id + ' · Check passed. The next run confirms.');

  checks = [{ id, lastAt: 15000 }];
  await evaluate('readClaudeRunChecks()');
  assert.match(card(), /✓ Usage credits off/);
  assert.doesNotMatch(card(), /Usage credits are on|Account hooks read as project hooks|next run confirms/);
  assert.equal(byId('account-refusal-count').hidden, true);
});

test('provider usage recovery', async t => {
  const root = isolate(t);
  const ids = ['work-alpha', 'work-beta'];
  const accounts = ids.map(id => ({ id, provider: 'claude', home: join(root, id) }));
  for (const account of accounts) mkdirSync(account.home);
  const state = (index, value) => writeFileSync(join(accounts[index].home, 'usage-recovery'), value);
  state(0, '65');
  state(1, 'unverified');
  saveConfig({ version: 1, classes: [], accounts });
  const api = await startUiApi(t);
  const snapshot = await (await api('config')).json();
  let now = Date.parse('2026-12-02T18:12:00Z');
  t.mock.method(Date, 'now', () => now);
  const { accounts: [verified] } = await (await api('usage?account=work-alpha', 'POST')).json();
  assert.equal(verified.updatedAt, now);
  assert.equal(verified.windows[0].remainingPercent, 65);
  const calls = [];
  const ui = loadUi({
    timers: { setTimeout: () => 0, clearTimeout: () => {} },
    globals: { extra: { snapshot } },
    fetch: (url, { method }) => {
      const path = url.slice('/api/'.length);
      const pending = api(path, method).then(async response => {
        const report = await response.json();
        return { ok: response.ok, status: response.status, json: async () => report };
      });
      calls.push({ path, method, pending });
      return pending;
    },
  });
  ui.evaluate('acceptConfig(snapshot); openUsage("", "usage-button")');
  const panel = ui.byId('panel');
  const nodes = node => [node, ...(node?.children ?? []).flatMap(nodes)];
  const card = index => nodes(panel).find(node => node?.attrs?.['aria-labelledby'] === `usage-name-${ids[index]}`);
  const control = (index, name) => nodes(card(index)).find(node => node?.tag === 'button' && nodeText(node) === name);
  const time = index => nodes(card(index)).find(node => node?.tag === 'time')?.getAttribute('datetime');
  const activate = node => { node.focus(); node.dispatch('click'); };
  const lastRead = async () => {
    const report = await (await calls.at(-1).pending).json();
    await new Promise(resolve => setImmediate(resolve));
    return report.accounts;
  };

  assert.match(nodeText(panel), /Checking allowance…/);
  state(0, 'signed-out');
  now += 60_000;
  await ui.evaluate('readUsage(true)');
  const [, unverified] = await lastRead();
  assert.equal(unverified.recovery, 'extra_usage_unverified');
  assert.equal(unverified.attemptedAt, now);
  assert.deepEqual(unverified.windows, []);
  assert.equal(unverified.updatedAt, undefined);

  now += 60_000;
  activate(ui.byId('refresh-usage'));
  const [signedOut, failedAgain] = await lastRead();
  assert.equal(signedOut.recovery, 'sign_in');
  assert.equal(signedOut.reason, undefined); // Sign-in and Extra Usage cards keep their own instructions.
  assert.equal(signedOut.attemptedAt, now);
  assert.equal(signedOut.updatedAt, verified.updatedAt);
  assert.deepEqual(signedOut.windows, verified.windows);
  assert.equal(failedAgain.attemptedAt, now);
  assert.deepEqual(failedAgain.windows, []);
  assert.match(nodeText(card(0)), /Not signed in.*Sign in to read.*Last verified · 2 min ago.*65% left/);
  assert.equal(time(0), new Date(verified.updatedAt).toISOString());
  const cachedMeter = nodes(card(0)).find(node => node?.tag === 'progress');
  assert.match(cachedMeter.className, /cached/);
  assert.equal(cachedMeter.getAttribute('aria-label'), 'work-alpha 5-hour remaining at last verified reading');
  assert.match(nodeText(card(1)), /Extra Usage unverified.*Couldn’t verify whether Extra Usage is off.*Claude → Settings → Usage.*No successful read/);
  assert.doesNotMatch(nodeText(card(1)), /%|Resets|Extra Usage on/);
  assert.equal(time(1), undefined);
  assert.ok(control(0, 'View activity →'));
  assert.ok(control(1, 'View activity →'));

  activate(control(0, 'Sign-in instructions')); // Enter and Space use the native button's click.
  assert.match(nodeText(ui.document.activeElement), /Sign in from Terminal/);
  assert.equal(nodes(card(0)).find(node => node?.tag === 'pre').children[0], signedOut.signIn.command);
  assert.match(signedOut.signIn.command, /^CLAUDE_CONFIG_DIR='[^']+\/work-alpha' claude$/);
  assert.match(nodeText(card(0)), /enter \/login and choose your subscription/);
  assert.equal(control(1, 'Sign-in instructions'), undefined);
  activate(control(0, 'Hide sign-in instructions'));
  assert.equal(ui.document.activeElement, control(0, 'Sign-in instructions'));
  activate(control(0, 'Sign-in instructions'));
  activate(control(0, 'Back to usage'));
  assert.equal(ui.document.activeElement, control(0, 'Sign-in instructions'));

  const before = calls.length;
  const betaReads = readFileSync(join(accounts[1].home, 'usage-reads'), 'utf8');
  state(0, '54');
  now += 60_000;
  activate(control(0, 'Check again'));
  assert.equal(ui.document.activeElement, control(0, 'Checking…'));
  assert.match(nodeText(card(0)), /65% left/);
  control(0, 'Checking…').dispatch('click');
  assert.equal(calls.length, before + 1);
  assert.deepEqual([calls.at(-1).path, calls.at(-1).method], ['usage?account=work-alpha', 'POST']);
  const [restored, sibling] = await lastRead();
  assert.equal(restored.recovery, undefined);
  assert.equal(restored.attemptedAt, undefined);
  assert.equal(restored.updatedAt, now);
  assert.equal(time(0), new Date(now).toISOString());
  assert.match(nodeText(card(0)), /54% left.*Updated just now/);
  assert.doesNotMatch(nodeText(card(0)), /Not signed in|Check again|Last verified/);
  assert.equal(ui.document.activeElement.tag, 'summary');
  assert.equal(nodeText(ui.document.activeElement), 'Updated just now');
  assert.equal(nodeText(ui.byId('announcer')), 'work-alpha: usage updated.');
  assert.deepEqual(sibling, failedAgain);
  assert.equal(readFileSync(join(accounts[1].home, 'usage-reads'), 'utf8'), betaReads);

  state(1, 'no-allowance');
  now += 60_000;
  activate(control(1, 'Check again'));
  const [, missing] = await lastRead();
  assert.equal(missing.recovery, 'unknown');
  assert.equal(missing.updatedAt, undefined);
  assert.deepEqual(missing.windows, []);
  assert.match(nodeText(card(1)), /Allowance unavailable.*No successful read/);
  assert.doesNotMatch(nodeText(card(1)), /Not signed in|Extra Usage/);
  // The card names why the read failed, not only that it did.
  assert.equal(missing.reason, 'Claude Code returned no subscription usage data');
  assert.match(nodeText(card(1)), /Couldn’t read the Claude Code allowance\. Last error: Claude Code returned no subscription usage data/);
  // A failed Check again speaks the same reason, not only the chip.
  assert.equal(nodeText(ui.byId('announcer')),
    'work-beta: Allowance unavailable. Last error: Claude Code returned no subscription usage data.');
  // The card drops a reason's "<provider> usage could not be read: " prefix, which repeats the cause line.
  const shown = reason => ui.evaluate(`usageReasonText('opencode-go', ${JSON.stringify(reason)})`);
  assert.equal(shown('OpenCode Go usage could not be read: timed out after 5 s'), 'timed out after 5 s');
  assert.equal(shown('opencode auth list failed (exit 1): uv_cwd'), 'opencode auth list failed (exit 1): uv_cwd');
  assert.equal(ui.evaluate(`usageReasonText('claude', 'OpenCode Go usage could not be read: x')`), 'OpenCode Go usage could not be read: x');
  const { accounts: [unavailable] } = await (await api('account-check', 'POST', true, {
    account: ids[1], revision: snapshot.revision,
  })).json();
  assert.equal(unavailable.reason, 'Claude Code returned no subscription usage data');
  assert.equal(unavailable.subscription, true);
  assert.equal(unavailable.usable, false);
  assert.equal(unavailable.overageGuard, 'unknown');

  state(1, 'unknown');
  now += 60_000;
  activate(control(1, 'Check again'));
  const [, unknown] = await lastRead();
  assert.equal(unknown.recovery, 'unknown');
  assert.equal(time(1), new Date(now).toISOString());
  assert.match(nodeText(card(1)), /Allowance unavailable.*Couldn’t read the Claude Code allowance.*Last attempted · just now/);
  // A reason that already ends a sentence isn't given a second full stop.
  assert.equal(nodeText(ui.byId('announcer')), 'work-beta: Allowance unavailable. Last error: ' +
    'Claude route policy: the CLI did not confirm get_usage. Check the selected CLI and sign-in.');
  assert.doesNotMatch(JSON.stringify(unknown) + nodeText(card(1)), /synthetic-private-usage-marker|Not signed in|Extra Usage/);

  state(1, 'paid');
  now += 60_000;
  activate(control(1, 'Check again'));
  const [, paid] = await lastRead();
  assert.equal(paid.recovery, 'paid_usage_enabled');
  assert.deepEqual(paid.windows, []);
  assert.match(nodeText(card(1)), /Extra Usage on.*Turn off Extra Usage in Claude → Settings → Usage.*Switchboard has blocked this account/);
  assert.equal(nodeText(ui.byId('announcer')), 'work-beta: Extra Usage on.');
  const { accounts: [guarded] } = await (await api('account-check', 'POST', true, {
    account: ids[1], revision: snapshot.revision,
  })).json();
  assert.equal(guarded.overageGuard, 'blocked');
  assert.equal(guarded.usable, false);

  state(1, '0');
  now += 60_000;
  activate(control(1, 'Check again'));
  const [unchanged, firstSuccess] = await lastRead();
  assert.deepEqual(unchanged, restored);
  assert.equal(firstSuccess.recovery, undefined);
  assert.equal(firstSuccess.updatedAt, now);
  assert.equal(time(1), new Date(now).toISOString());
  assert.match(nodeText(card(1)), /Capped.*0% left.*Updated just now/);
  assert.doesNotMatch(nodeText(card(1)), /Extra Usage on|Check again|No successful read/);
  for (const account of accounts) assert.equal(existsSync(join(account.home, 'usage-sent-a-turn')), false);
});

function loadAnalyticsUi() {
  const { evaluate } = loadUi();
  const loaded = evaluate('({ selectedAnalytics, analyticsRuns, analyticsTokens, analytics })');
  return {
    analytics: loaded.analytics,
    selectedAnalytics: frame => structuredClone(loaded.selectedAnalytics(frame)),
    analyticsElapsedLabels: rows => {
      const [, header, ...runRows] = loaded.analyticsRuns(rows, 0).children;
      return [nodeText(header.children[3]), ...runRows.map(row => row.children[3].attrs['data-label'])];
    },
    analyticsTokensText: (attempts, frame) => nodeText(loaded.analyticsTokens(attempts, frame)),
    analyticsTokenCells: (attempts, frame) => {
      const section = loaded.analyticsTokens(attempts, frame);
      const grid = section.children[1];
      return grid?.tag === 'div' ? grid.children.map(cell => cell.children.map(nodeText)) : [];
    },
  };
}

const usageMinute = 60_000;
const usageFixtureTime = Date.parse('2026-07-21T20:00:00Z');
const usageFixtures = [
  { id: 'claude-a', provider: 'claude', windows: [
    { name: 'five_hour', remainingPercent: 65, resetAt: '2026-07-21T23:00:00Z' },
    { name: 'seven_day', remainingPercent: 28 },
    { name: 'seven_day_opus', remainingPercent: 50, appliesTo: { family: 'opus' } },
  ] },
  { id: 'claude-b', provider: 'claude', windows: [{ name: 'seven_day', remainingPercent: 60 }] },
  { id: 'codex-a', provider: 'codex', windows: [{ name: 'codex primary', remainingPercent: 95 }] },
  { id: 'agy-a', provider: 'agy', poolCapped: true, windows: [
    { name: 'Claude and GPT models quota', remainingPercent: 0, appliesTo: { pool: 'Claude and GPT models' } },
    { name: 'Gemini models quota', remainingPercent: 100, appliesTo: { pool: 'Gemini models' } },
  ] },
  { id: 'go-a', provider: 'opencode-go', windows: [
    { name: 'five_hour', remainingPercent: 70 },
    { name: 'weekly', remainingPercent: 45 },
    { name: 'monthly', remainingPercent: 85 },
  ] },
];

function usageDialUi(t, fixtures = usageFixtures, groups = []) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: usageFixtureTime });
  const calls = [];
  const accounts = fixtures.map(({ id, provider }) => ({ id, provider, home: '~/' + id }));
  let response = () => ({ revision: 'r1', accounts: fixtures.map(fixture => ({
    updatedAt: fixture.windows.length ? Date.now() : undefined, ...fixture,
  })) });
  const ui = loadUi({
    timers: { setInterval },
    globals: { extra: { matchMedia: () => ({ matches: false }) } },
    fetch: async (url, { method }) => {
      let payload;
      let status = 200;
      switch (url) {
        case '/api/config': payload = { revision: 'r1', config: { accounts, classes: [], groups } }; break;
        case '/api/doctor': payload = { revision: 'r1', accounts: [] }; break;
        case '/api/runs':
        case '/api/templates': payload = []; break;
        case '/api/cli-versions': payload = { tools: [], checkedAt: new Date().toISOString() }; break;
        case '/api/usage':
          calls.push(method);
          try { payload = await response(); } catch { status = 500; payload = { error: 'Fixture unavailable' }; }
          break;
        default: throw new Error('Unexpected request ' + url);
      }
      return { ok: status === 200, status, json: async () => payload };
    },
  });
  const { byId, document, evaluate } = ui;
  const dial = byId('usage-button');
  const wrap = byId('usage-dial-wrap');
  const pop = byId('usage-pop');
  const body = byId('usage-pop-body');
  const refresh = byId('usage-pop-refresh');
  const age = byId('usage-pop-age');
  wrap.append(dial, pop);
  pop.append(body, refresh, age);
  evaluate("setupPage = () => el('div'); checkRoutes = () => {};");
  return {
    ...ui, calls, dial, wrap, pop, body, refresh, age,
    rings: () => byId('usage-rings').children,
    start: () => evaluate('connect()'),
    response: next => { response = next; },
    advance: async ms => {
      t.mock.timers.tick(ms);
      await new Promise(resolve => setImmediate(resolve));
    },
    visible: value => {
      document.hidden = !value;
      document.dispatch('visibilitychange');
    },
  };
}

test('group members and the dial prioritize all-models windows without changing Auto order or its reset', async t => {
  const shortReset = '2026-07-21T23:00:00Z';
  const weeklyReset = '2026-07-23T19:00:00Z';
  const familyReset = '2026-07-25T19:00:00Z';
  const window = (name, remainingPercent, resetAt, appliesTo) => ({ name, remainingPercent, resetAt, appliesTo });
  const fable = (percent, resetAt) => window('seven_day_fable', percent, resetAt, { family: 'fable' });
  const fixtures = [
    { id: 'weekly-only', windows: [fable(92, familyReset), window('seven_day', 94, weeklyReset)] },
    { id: 'both-windows', windows: [window('seven_day', 56, weeklyReset), fable(85, weeklyReset),
      window('five_hour', 84, shortReset)] },
    { id: 'partly-capped', poolCapped: true, windows: [window('five_hour', 90, shortReset), fable(0, familyReset)] },
    { id: 'scope-only', windows: [window('seven_day_opus', 34, familyReset, { family: 'opus' }), fable(0, familyReset)] },
  ].map(fixture => ({ provider: 'claude', ...fixture }));
  const ui = usageDialUi(t, fixtures, [{ name: 'fixture', mode: 'auto', accounts: fixtures.map(({ id }) => id) }]);
  await ui.start();
  ui.byId('group-select-0').dispatch('click');

  const members = ui.byId('group-accounts');
  const [first, second, third, fourth] = members.children;
  assert.match(nodeText(first), /both-windows.*Auto pick/);
  assert.match(nodeText(second), /weekly-only/);
  assert.match(nodeText(third), /partly-capped/);
  assert.match(nodeText(fourth), /scope-only/);
  const assertMeter = (member, account, label, percent, reset) => {
    const [meter] = findNodes(member, node => hasClass(node, 'meter'));
    const [heading, bar, time] = meter.children;
    assert.match(nodeText(heading), new RegExp(`^${label}.*${percent}% left$`));
    assert.equal(bar.getAttribute('value'), String(percent));
    assert.match(bar.getAttribute('aria-label'), new RegExp(`^${account} ${label}`));
    assert.equal(time.getAttribute('title'), reset);
    return meter;
  };
  const both = assertMeter(first, 'both-windows', '5-hour', 84, 'Tue, Jul 21, 2026, 4:00 PM PDT');
  const bothDetails = findNodes(both, node => hasClass(node, 'group-window-details'));
  assert.deepEqual(bothDetails.map(nodeText), ['7-day 56%', 'Fable 85%']);
  const weekly = assertMeter(second, 'weekly-only', '7-day', 94, 'Thu, Jul 23, 2026, 12:00 PM PDT');
  assert.match(nodeText(weekly), /Fable 92%/);
  const partly = assertMeter(third, 'partly-capped', '5-hour', 90, 'Tue, Jul 21, 2026, 4:00 PM PDT');
  assert.match(nodeText(partly), /Fable 0%.*Capped/);
  assert.match(nodeText(assertMeter(fourth, 'scope-only', 'Fable', 0, 'Sat, Jul 25, 2026, 12:00 PM PDT')), /Capped/);

  const [banner] = findNodes(ui.byId('panel'), node => hasClass(node, 'pick'));
  assert.match(nodeText(banner), /both-windows first.*resets soonest.*Thu 12:00 PM PDT.*84% left/);
  const dialLabel = ui.dial.getAttribute('aria-label');
  assert.match(dialLabel, /weekly-only 94% left.*both-windows 84% left.*partly-capped 90% left.*Fable.*capped/i);
  assert.match(dialLabel, /scope-only Fable 0% left.*capped/i);
  assert.deepEqual(ui.rings().map(ring => ring.getAttribute('stroke-dasharray')).filter(Boolean), ['94 100', '84 100', '90 100']);
  assert.equal(ui.dial.classList.contains('scoped-cap'), true);
  assert.match(nodeText(ui.body), /partly-capped.*7-day Fable · Capped 0%/);
});

test('a secondary all-models cap marks the card and dial capped even with 5-hour quota', async t => {
  const fixtures = [
    { id: 'weekly-capped', provider: 'claude', windows: [
      { name: 'five_hour', remainingPercent: 40, resetAt: '2026-07-21T23:00:00Z' },
      { name: 'seven_day', remainingPercent: 0, resetAt: '2026-07-23T19:00:00Z' },
    ] },
    { id: 'available', provider: 'claude', windows: [{ name: 'five_hour', remainingPercent: 50 }] },
  ];
  const ui = usageDialUi(t, fixtures, [{ name: 'fixture', accounts: fixtures.map(({ id }) => id) }]);
  await ui.start();
  ui.byId('group-select-0').dispatch('click');

  const card = ui.byId('member-0-row');
  const [name] = findNodes(card, node => hasClass(node, 'who'));
  assert.match(nodeText(name), /weekly-capped Capped · Thu 12:00 PM PDT/);
  assert.equal(hasClass(card, 'next'), false);
  assert.equal(hasClass(ui.byId('member-1-row'), 'next'), true);
  const [meter] = findNodes(card, node => hasClass(node, 'meter'));
  assert.match(nodeText(meter), /5-hour 40% left.*7-day 0% · Capped/);
  const [, bar] = meter.children;
  assert.equal(bar.getAttribute('value'), '40');
  assert.equal(hasClass(bar, 'cached'), true);
  assert.equal(bar.getAttribute('aria-label'), 'weekly-capped 5-hour remaining');
  assert.match(ui.dial.getAttribute('aria-label'), /weekly-capped capped, available 50% left/);
  assert.deepEqual(ui.rings().map(ring => ring.getAttribute('class')), ['trk', 'cap', 'trk', 'arc']);
  assert.match(nodeText(ui.body), /weekly-capped Capped 5-hour 40%.*7-day 0%/);
});

test('usage dial prefers Weekly to other windows and names a model-only limit', async t => {
  const ui = usageDialUi(t, [
    { id: 'weekly', provider: 'opencode-go', windows: [
      { name: 'monthly', remainingPercent: 20 }, { name: 'weekly', remainingPercent: 70 },
    ] },
    { id: 'monthly', provider: 'opencode-go', windows: [{ name: 'monthly', remainingPercent: 40 }] },
    { id: 'model', provider: 'codex', windows: [
      { name: 'unavailable', appliesTo: { model: 'unknown' } },
      { name: 'example primary', remainingPercent: 81, appliesTo: { model: 'example' } },
      { name: 'example secondary', remainingPercent: 55, appliesTo: { model: 'example' } },
    ] },
  ]);
  await ui.start();
  assert.equal(ui.dial.getAttribute('aria-label'), 'Usage: weekly 70% left, monthly 40% left, model example 55% left');
});

test('usage dial shares the initial GET across the header and Usage view and draws the demo rings', async t => {
  const ui = usageDialUi(t);
  await ui.start();
  assert.deepEqual(ui.calls, ['GET']);
  assert.equal(ui.dial.getAttribute('aria-label'),
    'Usage: claude-a 65% left, claude-b 60% left, codex-a 95% left, agy-a Claude and GPT models 0% left (capped), go-a 70% left');
  assert.equal(ui.byId('usage-more').textContent, '+1');
  assert.deepEqual(ui.rings().map(ring => [ring.attrs.class, ring.attrs.r, ring.attrs['stroke-dasharray']]), [
    ['trk', '15', undefined], ['arc', '15', '65 100'], ['trk', '11.5', undefined], ['arc', '11.5', '60 100'],
    ['trk', '8', undefined], ['cap', '8', undefined], ['trk', '4.5', undefined], ['arc', '4.5', '70 100'],
  ]);
  assert.match(nodeText(ui.body), /claude-a 5-hour 65% Resets 4:00 PM PDT 7-day 28% Reset time unknown 7-day Opus 50%/);
  assert.match(nodeText(ui.body), /agy-a Pool capped Claude and GPT models quota · Capped 0% .*Gemini models quota 100%/);
  assert.match(nodeText(ui.body), /go-a 5-hour 70% .*Weekly 45% .*Monthly 85%/);
  ui.dial.dispatch('click');
  assert.equal(ui.dial.getAttribute('aria-pressed'), 'true');
  assert.match(nodeText(ui.byId('panel')), /Provider usage/);
  ui.dial.dispatch('click');
  assert.equal(ui.dial.getAttribute('aria-pressed'), 'false');
  assert.equal(ui.document.activeElement, ui.dial);
  assert.deepEqual(ui.calls, ['GET']);
});

test('usage dial responds to mouse and keyboard focus and Escape restores focus from Refresh', async t => {
  const ui = usageDialUi(t);
  await ui.start();
  const open = () => ui.pop.classList.contains('open');
  ui.wrap.dispatch('pointerenter', { pointerType: 'touch' });
  await ui.advance(250);
  assert.equal(open(), false);
  ui.wrap.dispatch('pointerenter', { pointerType: 'mouse' });
  await ui.advance(249);
  assert.equal(open(), false);
  await ui.advance(1);
  assert.equal(open(), true);
  ui.wrap.dispatch('pointerleave', { pointerType: 'mouse' });
  await ui.advance(149);
  assert.equal(open(), true);
  await ui.advance(1);
  assert.equal(open(), false);
  ui.dial.focusVisible = true;
  ui.dial.focus();
  assert.equal(open(), true);
  ui.refresh.focus();
  ui.document.dispatch('keydown', { key: 'Escape' });
  assert.equal(open(), false);
  assert.equal(ui.pop.inert, true);
  assert.equal(ui.document.activeElement, ui.dial);
  await ui.advance(250);
  assert.equal(open(), false);
  assert.deepEqual(ui.calls, ['GET']);
});

test('usage dial polls no more than once per ten visible minutes and catches up once after a hidden interval', async t => {
  const ui = usageDialUi(t);
  await ui.start();
  await ui.advance(10 * usageMinute - 1);
  assert.deepEqual(ui.calls, ['GET']);
  await ui.advance(1);
  assert.deepEqual(ui.calls, ['GET', 'GET']);
  ui.visible(false);
  await ui.advance(20 * usageMinute);
  assert.deepEqual(ui.calls, ['GET', 'GET']);
  assert.equal(ui.dial.classList.contains('stale'), true);
  ui.visible(true);
  await ui.advance(0);
  assert.deepEqual(ui.calls, ['GET', 'GET', 'GET']);
  assert.equal(ui.dial.classList.contains('stale'), false);
  ui.visible(false);
  ui.visible(true);
  await ui.advance(0);
  assert.equal(ui.calls.length, 3);
});

test('usage Refresh coalesces clicks, retains the oldest values on failure, and updates both views on success', async t => {
  const fixtures = usageFixtures.map(account => account.id === 'claude-b'
    ? { ...account, updatedAt: usageFixtureTime - 18 * usageMinute } : account);
  const ui = usageDialUi(t, fixtures);
  await ui.start();
  assert.equal(ui.dial.classList.contains('stale'), true);
  assert.equal(ui.age.textContent, 'Updated 18 min ago');
  ui.response(() => { throw new Error('Fixture unavailable'); });
  ui.refresh.dispatch('click');
  ui.refresh.dispatch('click');
  await ui.advance(0);
  assert.deepEqual(ui.calls, ['GET', 'POST']);
  assert.equal(ui.dial.classList.contains('failed'), true);
  assert.equal(ui.rings()[1].attrs['stroke-dasharray'], '65 100');
  assert.equal(ui.age.textContent, "Couldn't refresh · Updated 18 min ago");
  ui.dial.dispatch('click');
  ui.response(() => ({ revision: 'r1', accounts: usageFixtures.map(({ windows, ...account }) => ({
    ...account, updatedAt: Date.now(), windows: account.id === 'claude-a'
      ? [{ name: 'five_hour', remainingPercent: 19 }] : windows,
  })) }));
  ui.refresh.dispatch('click');
  await ui.advance(0);
  assert.deepEqual(ui.calls, ['GET', 'POST', 'POST']);
  assert.equal(ui.dial.classList.contains('stale'), false);
  assert.equal(ui.dial.classList.contains('failed'), false);
  assert.equal(ui.rings()[1].attrs.class, 'arc warn');
  assert.equal(ui.age.textContent, 'Updated just now');
  assert.match(nodeText(ui.byId('panel')), /19% left/);
  const walk = node => node?.children?.flatMap(child => [child, ...walk(child)]) ?? [];
  walk(ui.byId('panel')).find(node => node.id === 'refresh-usage').dispatch('click');
  await ui.advance(0);
  assert.deepEqual(ui.calls, ['GET', 'POST', 'POST', 'POST']);
});

test('usage dial handles first read, unknown windows, and overflow in saved account order', async t => {
  const fixtures = [
    ...usageFixtures,
    { id: 'codex-b', provider: 'codex', windows: [{ name: 'codex primary', remainingPercent: 20 }, { name: 'codex secondary' }] },
    { id: 'claude-c', provider: 'claude', unavailable: true, windows: [] },
  ];
  const ui = usageDialUi(t, fixtures);
  const { promise, resolve } = Promise.withResolvers();
  ui.response(() => promise);
  const reading = ui.start();
  await ui.advance(0);
  assert.equal(ui.dial.getAttribute('aria-busy'), 'true');
  assert.equal(ui.rings().length, 4);
  assert.equal(ui.age.textContent, 'Reading usage…');
  assert.equal(ui.refresh.getAttribute('aria-disabled'), 'true');
  resolve({ revision: 'r1', accounts: fixtures });
  await reading;
  assert.equal(ui.byId('usage-more').textContent, '+3');
  assert.deepEqual(ui.rings().map(ring => ring.attrs['stroke-dasharray']).filter(Boolean), ['65 100', '60 100', '20 100']);
  assert.match(ui.dial.getAttribute('aria-label'), /codex-a 95% left.*agy-a Claude and GPT models 0% left \(capped\).*go-a 70% left.*claude-c couldn't read/);
  assert.match(nodeText(ui.body), /Secondary Unknown Reset time unknown claude-c Couldn't read usage/);
});

test('usage dial with no reporting accounts renders a single empty track and hides Refresh', async t => {
  const ui = usageDialUi(t, []);
  await ui.start();
  assert.equal(ui.dial.getAttribute('aria-label'), 'Usage: no accounts');
  assert.equal(ui.rings().length, 1);
  assert.match(nodeText(ui.body), /No accounts yet/);
  assert.equal(ui.byId('usage-pop-foot').hidden, true);
});

test('CLI notice polls an accepted update and presents the full failed result with its target version', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const codex = {
    tool: 'codex', provider: 'codex', method: 'npm', installed: '1.0.0', latest: '1.1.0',
    behind: true, canUpdate: true, status: 'idle', updateCommand: 'codex update',
  };
  const fullOutput = 'fake update error: permission denied\n<detail>more output</detail>';
  const calls = [];
  const ui = loadUi({
    fetch: async (url, { method, body }) => {
      calls.push([method, url, body && JSON.parse(body)]);
      if (url === '/api/cli-update') return { ok: true, status: 202, json: async () => ({ tool: 'codex' }) };
      const failed = {
        ...codex, status: 'failed', result: { from: '1.0.0', to: '1.0.0', code: 1, output: fullOutput },
      };
      return { ok: true, status: 200, json: async () => ({
        checkedAt: new Date().toISOString(), tools: [calls.length === 1 ? codex : failed],
      }) };
    },
  });
  const row = () => ui.byId('cli-updates').children[0].children[1].children[0];
  const clickUpdate = () => row().children.find(node => node.id === 'cli-act-codex').dispatch('click');
  const flush = () => new Promise(resolve => setImmediate(resolve));

  await ui.evaluate('readCliVersions()');
  clickUpdate();
  await flush();
  assert.equal(row().attrs['aria-busy'], 'true');
  assert.match(nodeText(row()), /New runs wait Updating…/);
  t.mock.timers.tick(1999);
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(calls, [
    ['GET', '/api/cli-versions', undefined],
    ['POST', '/api/cli-update', { tool: 'codex', confirmActive: false, confirmMajor: false }],
    ['GET', '/api/cli-versions', undefined],
  ]);
  assert.match(nodeText(row()), /1\.0\.0 → 1\.1\.0 Update failed exit 1 Retry/);
  assert.equal(row().children.at(-1).children.at(-1).children[1].textContent, fullOutput);
  t.mock.timers.tick(2000);
  assert.equal(calls.length, 3);
});

test('A failed Homebrew update names the untrusted tap and copies the trust command', async () => {
  const output = '■  Homebrew could not install OpenCode\n│\n│  Error: Refusing to load formula example/tools/opencode-v2 from untrusted tap example/tools.';
  const failed = (tool, provider, result) => ({
    tool, provider, method: 'brew', installed: '2.5.1', latest: '2.6.4', behind: true, canUpdate: true,
    status: 'failed', updateCommand: `${tool} upgrade`, result: { from: '2.5.1', to: '2.5.1', code: 1, output, ...result },
  });
  const copied = [];
  const ui = loadUi({
    fetch: async () => ({ ok: true, status: 200, json: async () => ({
      checkedAt: new Date().toISOString(),
      tools: [
        failed('opencode', 'opencode-go', {
          reason: 'Refusing to load formula example/tools/opencode-v2 from untrusted tap example/tools.',
          trust: { tap: 'example/tools', command: 'brew trust example/tools' },
        }),
        failed('codex', 'codex', { reason: 'No such file or directory @ rb_sysopen' }),
      ],
    }) }),
    globals: { extra: { navigator: { clipboard: { writeText: async text => { copied.push(text); } } } } },
  });
  await ui.evaluate('readCliVersions()');
  const rows = ui.byId('cli-updates').children[0].children[1].children;
  assert.match(nodeText(rows[0]), /2\.5\.1 → 2\.6\.4 Update failed Homebrew doesn't trust example\/tools Retry/);
  assert.match(nodeText(rows[0]), /Switchboard won't change what Homebrew trusts\. If you trust example\/tools ?, run this in Terminal, then click Retry ?\./);
  // The tap shows in code style in the row note and in the trust hint (JRWP-1189).
  const find = (node, test) => node?.children?.flatMap(child => [...(test(child) ? [child] : []), ...find(child, test)]) ?? [];
  const codes = find(rows[0], node => node.tag === 'code').map(nodeText);
  assert.deepEqual(codes, ['example/tools', 'example/tools']);
  // Long failure text is cut to two lines in the note; the full text stays in the title.
  const why = find(rows[0], node => node.className === 'cli-why');
  assert.deepEqual(why.map(node => node.attrs.title), ["Homebrew doesn't trust example/tools"]);
  assert.deepEqual(find(rows[1], node => node.className === 'cli-why').map(node => node.attrs.title),
    ['No such file or directory @ rb_sysopen']);
  // The log marks the start of the first line holding "Error:", so it can open there; the text is unchanged.
  const log = find(rows[0], node => node.className === 'cli-log sign-in-command')[0];
  const pre = log.children.find(node => node.tag === 'pre');
  assert.deepEqual(pre.children.map(node => typeof node === 'string' ? node : node.className), [
    '■  Homebrew could not install OpenCode\n│\n', 'cli-err',
    '│  Error: Refusing to load formula example/tools/opencode-v2 from untrusted tap example/tools.']);
  assert.equal(pre.children.filter(node => typeof node === 'string').join(''), output);
  const copy = ui.byId('cli-trust-opencode');
  assert.equal(copy.attrs['aria-label'], 'Copy brew trust example/tools');
  copy.dispatch('click');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(copied, ['brew trust example/tools']);
  ui.byId('cli-copy-opencode').dispatch('click');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(copied, ['brew trust example/tools', output]);
  assert.match(nodeText(rows[1]), /Update failed No such file or directory @ rb_sysopen Retry/);
  assert.equal(ui.byId('cli-trust-codex'), null);
});

test('CLI Update all runs sequentially with mixed results, leaves a busy CLI waiting, and excludes major rows', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const baseTools = [
    { tool: 'claude', provider: 'claude', method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true, status: 'idle', updateCommand: 'claude update' },
    { tool: 'codex', provider: 'codex', method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true, status: 'idle', updateCommand: 'codex update' },
    { tool: 'opencode', provider: 'opencode-go', method: 'brew', installed: '1.0.0', latest: '2.0.0', behind: true, major: true, canUpdate: false, status: 'idle', updateCommand: 'opencode upgrade' },
    { tool: 'agy', provider: 'agy', method: 'self', installed: '1.0.0', canUpdate: true, status: 'idle', updateCommand: 'agy update', error: 'Self-update failed' },
  ];
  let tools = structuredClone(baseTools);
  const calls = [];
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const ui = loadUi({
    fetch: async (url, { method, body }) => {
      const parsed = body && JSON.parse(body);
      calls.push([method, url, parsed]);
      if (url === '/api/cli-versions') {
        return { ok: true, status: 200, json: async () => ({ checkedAt: new Date().toISOString(), tools: structuredClone(tools) }) };
      }
      if (url === '/api/cli-update') {
        if (parsed.tool === 'agy') {
          const waiting = { since: new Date().toISOString() };
          const activeRuns = [{ run: 'r1', class: 'coding', provider: 'agy', account: 'agy-a', started: new Date().toISOString() }];
          tools = tools.map(row => row.tool === 'agy' ? { ...row, status: 'waiting', waiting, activeRuns } : row);
          return { ok: true, status: 202, json: async () => ({ tool: 'agy', waiting, activeRuns }) };
        }
        tools = tools.map(row => row.tool === parsed.tool ? { ...row, status: 'updating' } : row);
        return { ok: true, status: 202, json: async () => ({ tool: parsed.tool }) };
      }
      throw new Error('Unexpected ' + url);
    },
  });
  const head = () => ui.byId('cli-updates').children[0].children[0];
  const rows = () => ui.byId('cli-updates').children[0].children[1].children;
  const row = id => rows().find(node => node.dataset.cliTool === id);
  const allBtn = () => ui.byId('cli-all');

  await ui.evaluate('readCliVersions()');
  assert.deepEqual(head().children.map(node => node.id ?? node.tag), ['cli-updates-title', 'span', 'cli-check', 'cli-all']);
  assert.equal(allBtn().children[0], 'Update all (3)');
  assert.equal(allBtn().className, 'btn sm pri');
  assert.equal(allBtn().attrs['aria-label'], 'Update all 3 CLIs');
  assert.equal(allBtn().attrs.title, 'Updates Claude Code, Codex and Antigravity, one at a time. Any with Switchboard runs wait until those finish. Skips untested major updates.');
  assert.equal(
    row('opencode').children[3].children[0].attrs.title,
    "Switchboard hasn't been tested with this major version yet, so it won't run this update for you.",
  );
  assert.match(nodeText(row('opencode')), /Major Not yet tested with Switchboard\. Update manually when ready: opencode upgrade Copy/);

  allBtn().focus();
  allBtn().dispatch('click');
  await flush();

  // Step 1: Claude updating, Codex and Antigravity queued, OpenCode Go untouched, focus stays on #cli-all.
  assert.equal(ui.document.activeElement.id, 'cli-all');
  assert.equal(allBtn().children[0], 'Updating 1 of 3…');
  assert.equal(allBtn().attrs['aria-disabled'], 'true');
  assert.equal(row('claude').attrs['aria-busy'], 'true');
  assert.match(nodeText(row('codex')), /Queued/);
  assert.equal(ui.byId('cli-act-codex'), null);
  assert.ok(ui.byId('cli-x-codex'));
  assert.match(nodeText(row('agy')), /Queued/);
  assert.equal(ui.byId('cli-act-agy'), null);
  assert.equal(ui.byId('cli-act-opencode').children[0], 'Copy');
  assert.deepEqual(calls.filter(([, url]) => url === '/api/cli-update').map(([,, b]) => b.tool), ['claude']);

  // Finish Claude -> Codex POSTs only after Claude's GET reports done.
  tools = tools.map(r => r.tool === 'claude' ? {
    ...r, installed: '1.1.0', behind: false, canUpdate: false, status: 'done',
    result: { from: '1.0.0', to: '1.1.0', code: 0, output: 'Updated', finishedAt: '2026-12-01T00:00:01Z' },
  } : r);
  t.mock.timers.tick(2000);
  await flush();
  await flush();
  assert.equal(allBtn().children[0], 'Updating 2 of 3…');
  assert.match(nodeText(row('claude')), /1\.0\.0 → 1\.1\.0 Updated/);
  assert.equal(row('codex').attrs['aria-busy'], 'true');
  assert.deepEqual(calls.filter(([, url]) => url === '/api/cli-update').map(([,, b]) => b.tool), ['claude', 'codex']);

  // Fail Codex -> Antigravity is busy, so it waits and the batch ends without waiting for it.
  tools = tools.map(r => r.tool === 'codex' ? {
    ...r, status: 'failed',
    result: { from: '1.0.0', to: '1.0.0', code: 1, output: 'fake update error', finishedAt: '2026-12-01T00:00:02Z' },
  } : r);
  t.mock.timers.tick(2000);
  await flush();
  await flush();

  // The summary counts it, Update all (1) leaves it out, and focus stays put.
  assert.equal(allBtn().children[0], 'Update all (1)');
  assert.equal(allBtn().attrs['aria-disabled'], undefined);
  assert.equal(ui.document.activeElement.id, 'cli-all');
  assert.match(nodeText(row('codex')), /1\.0\.0 → 1\.1\.0 Update failed exit 1 Retry/);
  assert.match(nodeText(row('agy')), /1\.0\.0 Waiting for 1 Switchboard run Cancel Update now$/);
  assert.equal(ui.byId('dialog').open, undefined);
  assert.equal(ui.byId('toast').hidden, false);
  assert.equal(nodeText(ui.byId('toast')), '1 updated · 1 failed · 1 waiting · 1 left for manual update');
  assert.equal(ui.byId('announcer').textContent, '1 updated · 1 failed · 1 waiting · 1 left for manual update');
  assert.deepEqual(calls.filter(([, url]) => url === '/api/cli-update').map(([,, body]) => body),
    ['claude', 'codex', 'agy'].map(tool => ({ tool, whenIdle: true, confirmMajor: false })));
});

test('CLI batch locks row Retry/Update mid-batch, excludes dismissed rows, and supports tested majors via canUpdate', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let tools = [
    { tool: 'codex', provider: 'codex', method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true, status: 'idle', updateCommand: 'codex update' },
    { tool: 'claude', provider: 'claude', method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true, status: 'idle', updateCommand: 'claude update' },
    { tool: 'opencode', provider: 'opencode-go', method: 'brew', installed: '1.19.6', latest: '2.4.3', behind: true, major: true, tested: true, canUpdate: true, status: 'idle', updateCommand: 'opencode upgrade --major' },
    { tool: 'agy', provider: 'agy', method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true, dismissed: true, status: 'idle', updateCommand: 'agy update' },
  ];
  const posts = [];
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const ui = loadUi({
    fetch: async (url, { body }) => {
      const parsed = body && JSON.parse(body);
      if (url === '/api/cli-versions') {
        return { ok: true, status: 200, json: async () => ({ checkedAt: new Date().toISOString(), tools: structuredClone(tools) }) };
      }
      if (url === '/api/cli-dismiss') {
        tools = tools.map(r => r.tool === parsed.tool ? { ...r, dismissed: true } : r);
        return { ok: true, status: 200, json: async () => ({ dismissed: true }) };
      }
      if (url === '/api/cli-update') {
        posts.push(parsed.tool);
        if (parsed.tool === 'claude') {
          tools = tools.map(r => r.tool === 'claude' ? { ...r, status: 'updating' } : r);
          return { ok: true, status: 202, json: async () => ({ tool: 'claude' }) };
        }
        return { ok: false, status: 400, json: async () => ({ error: 'Mirror temporarily unavailable.' }) };
      }
      throw new Error('Unexpected ' + url);
    },
  });

  await ui.evaluate('readCliVersions()');
  // Dismissed agy is excluded; tested major opencode (canUpdate: true) is included.
  assert.equal(ui.byId('cli-all').children[0], 'Update all (3)');
  assert.equal(ui.byId('cli-all').attrs.title, 'Updates Codex, Claude Code and OpenCode Go, one at a time. Any with Switchboard runs wait until those finish. Skips untested major updates.');

  ui.byId('cli-all').focus();
  ui.byId('cli-all').dispatch('click');
  assert.match(nodeText(ui.byId('dialog')), /Update all 3 CLIs\?.*Includes a major update: OpenCode Go 1\.19\.6 → 2\.4\.3\./);
  assert.deepEqual(posts, []);
  ui.byId('dialog').children[0].children.at(-1).children.at(-1).dispatch('click');
  await flush();

  // Codex got a 400 POST error -> post-failed with no output box; Claude is updating; OpenCode is queued.
  assert.deepEqual(posts, ['codex', 'claude']);
  const codexRow = ui.byId('cli-updates').children[0].children[1].children.find(n => n.dataset.cliTool === 'codex');
  assert.match(nodeText(codexRow), /Update failed Mirror temporarily unavailable\. Retry/);
  assert.equal(codexRow.children.at(-1).tag, 'button');
  // Retry on Codex is locked while batch runs, and clicking it sends no POST.
  const retry = ui.byId('cli-act-codex');
  assert.equal(retry.attrs['aria-disabled'], 'true');
  assert.equal(retry.attrs.title, 'Wait for Update all to finish.');
  retry.dispatch('click');
  await flush();
  assert.deepEqual(posts, ['codex', 'claude']);

  // Dismiss queued OpenCode Go mid-batch -> toast shows, total drops from 3 to 2, OpenCode is never POSTed.
  ui.byId('cli-x-opencode').dispatch('click');
  await flush();
  assert.equal(ui.byId('cli-all').children[0], 'Updating 2 of 2…');
  assert.equal(nodeText(ui.byId('toast')), 'Hidden until the next OpenCode Go release.');

  // Finish Claude as already up to date (from === to) -> per-row toast suppressed, end toast counts 1 up to date · 1 failed, focus moves to #cli-check when #cli-all disappears? (codex is post-failed so Update all (1) stays; let's verify!).
  tools = tools.map(r => r.tool === 'claude' ? {
    ...r, installed: '1.0.0', behind: false, canUpdate: false, status: 'done',
    result: { from: '1.0.0', to: '1.0.0', code: 0, output: 'Already up to date', finishedAt: '2026-12-01T00:00:02Z' },
  } : r);
  t.mock.timers.tick(2000);
  await flush();
  await flush();
  assert.deepEqual(posts, ['codex', 'claude']);
  assert.equal(nodeText(ui.byId('toast')), '1 up to date · 1 failed');
  assert.equal(ui.byId('cli-all').children[0], 'Update all (1)');
  assert.equal(ui.byId('cli-act-codex').attrs['aria-disabled'], undefined);
});

test('tested OpenCode major asks for explicit confirmation for a row and for Update all', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const opencode = { tool: 'opencode', provider: 'opencode-go', method: 'brew', installed: '1.19.6', latest: '2.4.3',
    behind: true, major: true, tested: true, canUpdate: true, status: 'idle', updateCommand: 'opencode upgrade --major' };
  const claude = { tool: 'claude', provider: 'claude', method: 'npm', installed: '1.0.0', latest: '2.0.0',
    behind: true, major: true, tested: false, canUpdate: false, status: 'idle', updateCommand: 'claude update' };
  const posts = [];
  const ui = loadUi({
    fetch: async (url, { body }) => {
      if (url === '/api/cli-versions') return { ok: true, status: 200, json: async () => ({ tools: [opencode, claude] }) };
      const parsed = JSON.parse(body);
      posts.push(parsed);
      if (posts.length <= 2) {
        return { ok: false, status: 409, json: async () => ({ activeRuns: [{ class: 'coding', started: '2026-12-01T00:00:00Z' }] }) };
      }
      return { ok: false, status: 400, json: async () => ({ error: 'Fixture update failure' }) };
    },
  });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const dialog = () => ui.byId('dialog');
  const buttons = () => dialog().children[0].children.at(-1).children;
  await ui.evaluate('readCliVersions()');
  const row = ui.byId('cli-act-opencode').parent;
  assert.match(nodeText(row), /Major Tested with Switchboard Update/);
  assert.equal(ui.byId('cli-act-claude').children[0], 'Copy');
  assert.equal(ui.byId('cli-all').children[0], 'Update all (1)');
  ui.byId('cli-act-opencode').dispatch('click');
  assert.match(nodeText(dialog()), /Update OpenCode Go to 2\.4\.3\?.*1\.19\.6 → 2\.4\.3.*OpenCode Go 2\.x/);
  assert.equal(ui.document.activeElement, buttons()[0]);
  buttons()[0].dispatch('click');
  assert.deepEqual(posts, []);
  ui.byId('cli-act-opencode').dispatch('click');
  buttons()[1].dispatch('click');
  await flush();
  assert.match(nodeText(dialog()), /When should OpenCode Go update\?/);
  buttons()[1].dispatch('click');
  await flush();
  buttons()[0].dispatch('click');
  ui.byId('cli-all').dispatch('click');
  assert.match(nodeText(dialog()), /Update all 1 CLI\?.*Includes a major update: OpenCode Go 1\.19\.6 → 2\.4\.3/);
  assert.equal(posts.length, 2);
  buttons()[1].dispatch('click');
  await flush();
  assert.deepEqual(posts, [{ confirmActive: false }, { confirmActive: true }, { whenIdle: true }]
    .map(choice => ({ tool: 'opencode', ...choice, confirmMajor: true })));
});

test('CLI Update all hides when no eligible rows exist, blocks during single update, and moves focus to Check on finish', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let tools = [
    { tool: 'opencode', provider: 'opencode-go', method: 'brew', installed: '1.0.0', latest: '2.0.0', behind: true, major: true, canUpdate: false, status: 'idle', updateCommand: 'opencode upgrade' },
    { tool: 'agy', provider: 'agy', method: 'self', installed: '1.0.0', canUpdate: false, status: 'idle', updateCommand: 'agy update', error: 'Lookup failed' },
  ];
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const ui = loadUi({
    fetch: async (url, { body }) => {
      const parsed = body && JSON.parse(body);
      if (url === '/api/cli-versions') {
        return { ok: true, status: 200, json: async () => ({ checkedAt: new Date().toISOString(), tools: structuredClone(tools) }) };
      }
      if (url === '/api/cli-update') {
        tools = tools.map(r => r.tool === parsed.tool ? { ...r, status: 'updating' } : r);
        return { ok: true, status: 202, json: async () => ({ tool: parsed.tool }) };
      }
      throw new Error('Unexpected ' + url);
    },
  });

  await ui.evaluate('readCliVersions()');
  assert.equal(ui.byId('cli-all'), null);

  // Add one updating row and one eligible row -> Update all is Blocked.
  tools = [
    { tool: 'claude', provider: 'claude', method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true, status: 'updating', updateCommand: 'claude update' },
    { tool: 'codex', provider: 'codex', method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true, status: 'idle', updateCommand: 'codex update' },
  ];
  await ui.evaluate('readCliVersions(true)');
  assert.equal(ui.byId('cli-all').attrs['aria-disabled'], 'true');
  assert.equal(ui.byId('cli-all').attrs.title, 'Wait for the Claude Code update to finish.');

  // When only Codex remains and finishes via Update all, #cli-all disappears and focus moves to #cli-check.
  tools = [
    { tool: 'codex', provider: 'codex', method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true, status: 'idle', updateCommand: 'codex update' },
  ];
  await ui.evaluate('readCliVersions(true)');
  ui.byId('cli-all').focus();
  ui.byId('cli-all').dispatch('click');
  await flush();
  tools = [{
    ...tools[0], installed: '1.1.0', behind: false, canUpdate: false, status: 'done',
    result: { from: '1.0.0', to: '1.1.0', code: 0, output: 'Updated', finishedAt: '2026-12-01T00:00:03Z' },
  }];
  t.mock.timers.tick(2000);
  await flush();
  await flush();
  assert.equal(ui.byId('cli-all'), null);
  assert.equal(ui.document.activeElement.id, 'cli-check');
});

test('CLI Update all handles 409 already-updating and stops immediately on 401 expiry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let tools = [
    { tool: 'claude', provider: 'claude', method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true, status: 'idle', updateCommand: 'claude update' },
    { tool: 'codex', provider: 'codex', method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true, status: 'idle', updateCommand: 'codex update' },
    { tool: 'agy', provider: 'agy', method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true, status: 'idle', updateCommand: 'agy update' },
  ];
  const posts = [];
  let expireNextPoll = false;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const ui = loadUi({
    fetch: async (url, { body }) => {
      const parsed = body && JSON.parse(body);
      if (url === '/api/cli-versions') {
        if (expireNextPoll) return { ok: false, status: 401, json: async () => ({ error: 'This link has expired' }) };
        return { ok: true, status: 200, json: async () => ({ checkedAt: new Date().toISOString(), tools: structuredClone(tools) }) };
      }
      if (url === '/api/cli-update') {
        posts.push(parsed.tool);
        if (parsed.tool === 'claude') return { ok: false, status: 409, json: async () => ({ error: 'A CLI update is already running for this provider' }) };
        tools = tools.map(r => r.tool === parsed.tool ? { ...r, status: 'updating' } : r);
        return { ok: true, status: 202, json: async () => ({ tool: parsed.tool }) };
      }
      throw new Error('Unexpected ' + url);
    },
  });

  await ui.evaluate('readCliVersions()');
  ui.byId('cli-all').dispatch('click');
  await flush();
  const claudeRow = ui.byId('cli-updates').children[0].children[1].children[0];
  assert.match(nodeText(claudeRow), /Skipped Update already running Update/);
  assert.equal(ui.byId('cli-act-claude').attrs['aria-disabled'], 'true');
  assert.equal(ui.byId('cli-act-claude').attrs.title, 'Wait for Update all to finish.');
  assert.deepEqual(posts, ['claude', 'codex']);

  // Expire on poll while Codex is updating -> batch stops without posting Antigravity or showing end toast.
  expireNextPoll = true;
  t.mock.timers.tick(2000);
  await flush();
  await flush();
  assert.deepEqual(posts, ['claude', 'codex']);
  assert.equal(ui.byId('cli-updates').children.length, 0);
  assert.equal(ui.byId('toast').children.length, 0);
  assert.notEqual(ui.byId('toast').hidden, false);
});

test('CLI Update all blocks immediately while a single-row update POST is still in flight', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
  };
  const flush = () => new Promise(resolve => setImmediate(resolve));

  // Part 1: 3 eligible rows + 1 major; hold Codex POST until 202 resolves.
  let tools = [
    { tool: 'claude', provider: 'claude', method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true, status: 'idle', updateCommand: 'claude update' },
    { tool: 'codex', provider: 'codex', method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true, status: 'idle', updateCommand: 'codex update' },
    { tool: 'opencode', provider: 'opencode-go', method: 'brew', installed: '1.0.0', latest: '2.0.0', behind: true, major: true, canUpdate: false, status: 'idle', updateCommand: 'opencode upgrade' },
    { tool: 'agy', provider: 'agy', method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true, status: 'idle', updateCommand: 'agy update' },
  ];
  let posts = [];
  let heldPost;
  const ui = loadUi({
    fetch: async (url, { body }) => {
      const parsed = body && JSON.parse(body);
      if (url === '/api/cli-versions') {
        return { ok: true, status: 200, json: async () => ({ checkedAt: new Date().toISOString(), tools: structuredClone(tools) }) };
      }
      if (url === '/api/cli-update') {
        posts.push(parsed.tool);
        const wait = deferred();
        heldPost = wait;
        const response = await wait.promise;
        if (response.status === 202) {
          tools = tools.map(r => r.tool === parsed.tool ? { ...r, status: 'updating' } : r);
          return { ok: true, status: 202, json: async () => ({ tool: parsed.tool }) };
        }
        return { ok: false, status: response.status, json: async () => response.data };
      }
      throw new Error('Unexpected ' + url);
    },
  });

  await ui.evaluate('readCliVersions()');
  assert.equal(ui.byId('cli-all').children[0], 'Update all (3)');
  assert.equal(ui.byId('cli-all').attrs['aria-disabled'], undefined);

  ui.byId('cli-act-codex').dispatch('click');
  await flush();

  // While Codex POST is held: Update all is immediately blocked, count excludes Codex, and Check preserves the lock.
  assert.equal(ui.byId('cli-all').children[0], 'Update all (2)');
  assert.equal(ui.byId('cli-all').attrs['aria-disabled'], 'true');
  assert.equal(ui.byId('cli-all').attrs['aria-label'], 'Update all 2 CLIs');
  assert.equal(ui.byId('cli-all').attrs.title, 'Wait for the Codex update to finish.');

  ui.byId('cli-all').dispatch('click');
  await ui.evaluate('updateAllClis()');
  await flush();
  assert.deepEqual(posts, ['codex']);

  await ui.evaluate('readCliVersions(true)');
  assert.equal(ui.byId('cli-all').children[0], 'Update all (2)');
  assert.equal(ui.byId('cli-all').attrs['aria-disabled'], 'true');
  assert.equal(ui.byId('cli-all').attrs.title, 'Wait for the Codex update to finish.');

  // Resolving 202 transitions Codex row to updating and keeps Update all blocked.
  heldPost.resolve({ status: 202 });
  await flush();
  const codexRow = ui.byId('cli-updates').children[0].children[1].children.find(n => n.dataset.cliTool === 'codex');
  assert.equal(codexRow.attrs['aria-busy'], 'true');
  assert.equal(ui.byId('cli-all').children[0], 'Update all (2)');
  assert.equal(ui.byId('cli-all').attrs['aria-disabled'], 'true');
  assert.equal(ui.byId('cli-all').attrs.title, 'Wait for the Codex update to finish.');
  assert.deepEqual(posts, ['codex']);

  // Part 2: Held single update returning 409 activeRuns restores Update all and opens the confirm dialog.
  tools = [
    { tool: 'claude', provider: 'claude', method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true, status: 'idle', updateCommand: 'claude update' },
    { tool: 'agy', provider: 'agy', method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true, status: 'idle', updateCommand: 'agy update' },
  ];
  await ui.evaluate('readCliVersions(true)');
  assert.equal(ui.byId('cli-all').children[0], 'Update all (2)');
  assert.equal(ui.byId('cli-all').attrs['aria-disabled'], undefined);

  ui.byId('cli-act-agy').dispatch('click');
  await flush();
  assert.equal(ui.byId('cli-all').children[0], 'Update all (1)');
  assert.equal(ui.byId('cli-all').attrs['aria-disabled'], 'true');
  assert.equal(ui.byId('cli-all').attrs.title, 'Wait for the Antigravity update to finish.');

  heldPost.resolve({
    status: 409,
    data: { activeRuns: [{ run: 'r1', class: 'coding', provider: 'agy', account: 'agy-a', started: new Date().toISOString() }] },
  });
  await flush();
  assert.equal(ui.byId('cli-all').children[0], 'Update all (2)');
  assert.equal(ui.byId('cli-all').attrs['aria-disabled'], undefined);
  assert.equal(ui.byId('dialog').open, true);
  assert.match(nodeText(ui.byId('dialog')), /When should Antigravity update\?/);
  ui.byId('dialog').close();

  // Part 3: Sole eligible row hides Update all while held and restores it on 400 error.
  tools = [
    { tool: 'codex', provider: 'codex', method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, canUpdate: true, status: 'idle', updateCommand: 'codex update' },
  ];
  await ui.evaluate('readCliVersions(true)');
  assert.equal(ui.byId('cli-all').children[0], 'Update all (1)');

  ui.byId('cli-act-codex').dispatch('click');
  await flush();
  assert.equal(ui.byId('cli-all'), null);

  heldPost.resolve({ status: 400, data: { error: 'Temporary failure' } });
  await flush();
  assert.equal(ui.byId('cli-all').children[0], 'Update all (1)');
  assert.equal(ui.byId('cli-all').attrs['aria-disabled'], undefined);
});

// A page against a stand-in server that holds updates the way the real one does. Tests change `server.tools` and
// step the clock; `poll` runs the page's own timer, so nothing here clicks Check.
function waitingCli(t, tools, answers = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-30T12:00:00Z') });
  const server = { tools: structuredClone(tools), posts: [], reads: 0 };
  const set = (id, change) => { server.tools = server.tools.map(row => row.tool === id ? { ...row, ...change } : row); };
  const reply = (status, data) => ({ ok: status < 400, status, json: async () => structuredClone(data) });
  const ui = loadUi({
    fetch: async (url, { body }) => {
      const data = body && JSON.parse(body);
      const endpoint = url.replace('/api/', '');
      if (endpoint === 'cli-versions') {
        server.reads++;
        const failure = answers[endpoint]?.();
        if (failure) return reply(...failure);
        return reply(200, { checkedAt: '2026-12-30T11:55:00Z', tools: server.tools });
      }
      server.posts.push([endpoint, data]);
      const answer = answers[endpoint]?.(data);
      if (answer) return reply(...answer);
      const row = server.tools.find(row => row.tool === data.tool);
      if (endpoint === 'cli-update-cancel') {
        if (row.status !== 'waiting') return reply(409, { error: 'This CLI has no waiting update.' });
        set(data.tool, { status: row.earlier ? 'failed' : 'idle', waiting: undefined, result: row.earlier });
        return reply(200, { cancelled: true });
      }
      if (row.activeRuns.length && data.whenIdle) {
        const waiting = { since: new Date().toISOString() };
        set(data.tool, { status: 'waiting', waiting, result: undefined, earlier: row.result });
        return reply(202, { tool: data.tool, waiting, activeRuns: row.activeRuns });
      }
      if (row.activeRuns.length && !data.confirmActive) return reply(409, { activeRuns: row.activeRuns });
      set(data.tool, { status: 'updating', waiting: undefined });
      return reply(202, { tool: data.tool });
    },
  });
  const settle = async () => { for (let turn = 0; turn < 4; turn++) await new Promise(resolve => setImmediate(resolve)); };
  const step = async ms => { t.mock.timers.tick(ms); await settle(); };
  const row = id => ui.byId('cli-updates').children[0]?.children[1].children.find(node => node.dataset.cliTool === id);
  const click = async id => { ui.byId(id).focus(); ui.byId(id).dispatch('click'); await settle(); };
  const dialog = () => ui.byId('dialog');
  const choices = () => dialog().children[0].children.at(-1).children;
  const press = async index => { choices()[index].dispatch('click'); await settle(); };
  const said = () => ui.byId('announcer').textContent;
  const toasted = () => ui.byId('toast').hidden === false ? nodeText(ui.byId('toast')) : undefined;
  return { ui, server, set, settle, step, row, click, dialog, choices, press, said, toasted };
}

const cliFixture = (tool, provider, change = {}) => ({
  tool, provider, method: 'npm', installed: '1.0.0', latest: '1.1.0', behind: true, major: false, canUpdate: true,
  status: 'idle', activeRuns: [], updateCommand: `${tool} update`, ...change,
});
const cliRun = (run, provider, cls = 'coding') => ({
  run, pid: 1, class: cls, started: '2026-12-30T11:22:00Z', provider, account: `${provider}-fixture`,
});
const cliDone = (from, to, finishedAt) => ({ from, to, code: 0, output: 'Updated', finishedAt });

test('CLI busy dialog offers to wait, and the waiting row counts runs and time without being rebuilt', async t => {
  const page = waitingCli(t, [cliFixture('claude', 'claude', { activeRuns: [cliRun('a', 'claude'), cliRun('b', 'claude', 'review')] })]);
  await page.ui.evaluate('readCliVersions()');
  await page.click('cli-act-claude');
  assert.match(nodeText(page.dialog()), new RegExp('^When should Claude Code update\\? 2 Switchboard runs are using Claude Code\\. ' +
    'coding .*Started 38 min ago review .*Started 38 min ago ' +
    'When runs finish Starts by itself\\. You can close this page\\. Now Current runs keep going\\. New ones wait\\. ' +
    'Only runs started by Switchboard are listed\\. Cancel Update anyway Update when runs finish$'));
  assert.deepEqual(page.choices().map(node => node.className), ['btn', 'btn', 'btn pri']);
  assert.equal(page.ui.document.activeElement, page.choices()[0]);

  await page.press(2);
  assert.deepEqual(page.server.posts.at(-1), ['cli-update', { tool: 'claude', whenIdle: true, confirmMajor: false }]);
  assert.match(nodeText(page.row('claude')), /1\.0\.0 → 1\.1\.0 Waiting for 2 Switchboard runs Cancel Update now$/);
  assert.equal(page.said(), 'Claude Code will update when its Switchboard runs finish.');
  assert.equal(page.toasted(), undefined);
  assert.equal(page.ui.document.activeElement.id, 'cli-act-claude');
  assert.equal(page.ui.document.activeElement.attrs['aria-label'], 'Cancel the waiting Claude Code update');
  assert.equal(page.ui.byId('cli-x-claude'), null);
  assert.equal(page.ui.byId('cli-all'), null);

  // A poll that changes nothing leaves the buttons in place, so a press that spans it still lands.
  const pressed = page.ui.byId('cli-now-claude');
  const reads = page.server.reads;
  await page.step(4999);
  assert.equal(page.server.reads, reads);
  await page.step(1);
  assert.equal(page.server.reads, reads + 1);
  page.set('claude', { activeRuns: [cliRun('a', 'claude'), cliRun('c', 'claude')] });
  await page.step(5000);
  assert.equal(page.ui.byId('cli-now-claude'), pressed);

  // The time still counts up in the row that wasn't rebuilt.
  await page.step(12 * 60_000);
  page.ui.evaluate('updateAges()');
  assert.match(nodeText(page.row('claude')), /Waiting 12 min for 2 Switchboard runs/);
  assert.equal(page.ui.byId('cli-now-claude'), pressed);
  await page.step(110 * 60_000);
  page.ui.evaluate('updateAges()');
  assert.match(nodeText(page.row('claude')), /Waiting 2 hr for/);

  // A run ending shows within one poll, and focus stays on the same control.
  page.set('claude', { activeRuns: [cliRun('a', 'claude')] });
  await page.step(5000);
  assert.match(nodeText(page.row('claude')), /for 1 Switchboard run Cancel/);
  assert.equal(page.ui.document.activeElement, page.ui.byId('cli-act-claude'));
  page.set('claude', { activeRuns: [] });
  await page.step(5000);
  assert.match(nodeText(page.row('claude')), /1\.1\.0 Starting soon No Switchboard runs Cancel Update now$/);
  assert.equal(page.said(), 'Claude Code will update when its Switchboard runs finish.');
});

test('CLI waiting update moves to updating and updated by itself and announces each step', async t => {
  const page = waitingCli(t, [
    cliFixture('claude:one', 'claude', { activeRuns: [cliRun('a', 'claude')] }),
    cliFixture('claude:two', 'claude', { behind: false, canUpdate: false, installed: '1.1.0' }),
  ]);
  await page.ui.evaluate('readCliVersions()');
  await page.click('cli-act-claude:one');
  assert.match(nodeText(page.dialog()), /When should Claude Code \(one\) update\? 1 Switchboard run is using Claude Code\./);
  await page.press(2);
  assert.equal(page.said(), 'Claude Code (one) will update when its Switchboard runs finish.');
  page.ui.byId('cli-now-claude:one').focus();

  page.set('claude:one', { status: 'updating', waiting: undefined, activeRuns: [] });
  await page.step(5000);
  assert.equal(page.row('claude:one').attrs['aria-busy'], 'true');
  assert.equal(page.said(), 'Updating Claude Code (one).');
  assert.equal(page.ui.document.activeElement.id, 'cli-act-claude:one');

  const result = cliDone('1.0.0', '1.1.0', '2026-12-30T12:01:00Z');
  page.set('claude:one', { status: 'done', installed: '1.1.0', behind: false, canUpdate: false, result });
  await page.step(2000);
  assert.match(nodeText(page.row('claude:one')), /1\.0\.0 → 1\.1\.0 Updated/);
  assert.equal(page.said(), 'Claude Code (one) updated to 1.1.0.');
  assert.equal(page.ui.document.activeElement.id, 'cli-x-claude:one');
  assert.equal(page.toasted(), undefined);
  const { reads } = page.server;
  await page.step(20_000);
  assert.equal(page.server.reads, reads);
});

test('CLI waiting update that finishes between polls still announces its result', async t => {
  const waiting = { since: '2026-12-30T11:48:00Z' };
  const page = waitingCli(t, [cliFixture('claude', 'claude', { status: 'waiting', waiting }), cliFixture('codex', 'codex', { status: 'waiting', waiting })]);
  await page.ui.evaluate('readCliVersions()');
  assert.match(nodeText(page.row('claude')), /Starting soon/);
  const failed = { from: '1.0.0', to: '1.0.0', code: 1, output: 'fake update error', finishedAt: '2026-12-30T12:00:02Z' };
  page.set('claude', { status: 'done', waiting: undefined, installed: '1.1.0', behind: false, canUpdate: false,
    result: cliDone('1.0.0', '1.1.0', '2026-12-30T12:00:03Z') });
  page.set('codex', { status: 'failed', waiting: undefined, result: failed });
  await page.step(5000);
  assert.equal(page.said(), 'Claude Code updated to 1.1.0. Codex update failed.');
  assert.match(nodeText(page.row('codex')), /Update failed exit 1 Retry ✕ codex update Copy output fake update error/);
});

test('CLI cancel ends the wait and brings back an earlier failure, or says when it is too late', async t => {
  const result = { from: '1.0.0', to: '1.0.0', code: 1, output: 'fake update error', finishedAt: '2026-12-30T11:00:00Z' };
  const runs = [cliRun('a', 'claude')];
  const page = waitingCli(t, [
    cliFixture('claude', 'claude', { activeRuns: runs }),
    cliFixture('codex', 'codex', { activeRuns: [cliRun('b', 'codex')], status: 'failed', result }),
  ]);
  await page.ui.evaluate('readCliVersions()');
  for (const id of ['claude', 'codex']) {
    await page.click(`cli-act-${id}`);
    await page.press(2);
    assert.match(nodeText(page.row(id)), /Waiting for 1 Switchboard run/);
    assert.doesNotMatch(nodeText(page.row(id)), /Update failed/);
    await page.click(`cli-act-${id}`);
    assert.deepEqual(page.server.posts.at(-1), ['cli-update-cancel', { tool: id }]);
    assert.equal(page.ui.document.activeElement.id, `cli-act-${id}`);
    assert.ok(page.ui.byId(`cli-x-${id}`));
  }
  assert.match(nodeText(page.row('claude')), /1\.1\.0 Update ✕$/);
  assert.match(nodeText(page.row('codex')), /Update failed exit 1 Retry/);
  // The old failure coming back isn't news.
  assert.equal(page.said(), 'Codex update cancelled.');
  assert.equal(page.toasted(), undefined);
  const { reads } = page.server;
  await page.step(20_000);
  assert.equal(page.server.reads, reads);

  // Cancelled in another tab: the row goes back without announcing the old failure again.
  await page.click('cli-act-codex');
  await page.press(2);
  page.set('codex', { status: 'failed', waiting: undefined, result });
  await page.step(5000);
  assert.match(nodeText(page.row('codex')), /Update failed exit 1 Retry/);
  assert.equal(page.said(), 'Codex will update when its Switchboard runs finish.');
  assert.equal(page.toasted(), undefined);

  await page.click('cli-act-claude');
  await page.press(2);
  page.set('claude', { status: 'updating', waiting: undefined, activeRuns: [] });
  await page.click('cli-act-claude');
  assert.equal(page.toasted(), 'Too late to cancel. The Claude Code update has started.');
  assert.equal(page.row('claude').attrs['aria-busy'], 'true');
  assert.equal(page.said(), page.toasted());
});

test('CLI late cancel says the update started only when the refresh shows it', async t => {
  const waiting = { since: '2026-12-30T11:34:00Z' };
  const failed = finishedAt => ({ from: '1.0.0', to: '1.0.0', code: 1, output: 'fake update error', finishedAt });
  const gone = 'The Claude Code update is no longer waiting.';
  const late = 'Too late to cancel. The Claude Code update has started.';
  // [what the refresh shows, the toast, the announcement, the row]
  const cases = [
    // Cancelled in another tab, with and without an earlier failure to go back to.
    [{ status: 'idle' }, gone, gone, /1\.1\.0 Update ✕$/],
    [{ status: 'failed', result: failed('2026-12-30T11:00:00Z') }, gone, gone, /Update failed exit 1 Retry/],
    [{ status: 'updating' }, late, late, /New runs wait Updating…/],
    [{ status: 'failed', result: failed('2026-12-30T11:59:59Z') }, late, 'Claude Code update failed.', /Update failed exit 1 Retry/],
    // The refresh already gives a better reason.
    [{ status: 'idle', latest: '2.0.0', major: true, canUpdate: false },
      ...Array(2).fill('Claude Code stopped waiting. 2.0.0 is a major update.'), /Major Not yet tested/],
  ];
  const page = waitingCli(t, [cliFixture('claude', 'claude')]);
  for (const [change, toasted, said, row] of cases) {
    page.server.tools = [cliFixture('claude', 'claude', { status: 'waiting', waiting })];
    await page.ui.evaluate('readCliVersions()');
    page.server.tools = [cliFixture('claude', 'claude', change)];
    await page.click('cli-act-claude');
    assert.deepEqual(page.server.posts.at(-1), ['cli-update-cancel', { tool: 'claude' }]);
    assert.equal(page.toasted(), toasted);
    assert.equal(page.said(), said);
    assert.match(nodeText(page.row('claude')), row);
  }
});

test('CLI late cancel makes no claim about the update when the refresh fails', async t => {
  let fail = false;
  const page = waitingCli(t, [cliFixture('claude', 'claude', { status: 'waiting', waiting: { since: '2026-12-30T11:34:00Z' } })],
    { 'cli-versions': () => fail && [500, { error: 'Fixture failure' }] });
  await page.ui.evaluate('readCliVersions()');
  page.set('claude', { status: 'updating', waiting: undefined });
  fail = true;
  await page.click('cli-act-claude');
  assert.equal(page.toasted(), 'The Claude Code update is no longer waiting.');
  assert.equal(page.said(), page.toasted());
  assert.equal(page.row('claude').attrs['aria-busy'], undefined);
  // The next poll settles the row.
  fail = false;
  await page.step(5000);
  assert.equal(page.row('claude').attrs['aria-busy'], 'true');
  assert.equal(page.said(), 'Updating Claude Code.');
});

test('CLI dialogs count a starting run apart from the runs using the CLI', async t => {
  const starting = run => ({ run, pid: 1, class: 'coding', started: '2026-12-30T11:59:00Z' });
  const using = [cliRun('a', 'claude'), cliRun('b', 'claude')];
  const cases = [
    [[using[0], starting('s')], '1 Switchboard run is using Claude Code. 1 more is starting.'],
    [[...using, starting('s'), starting('t')], '2 Switchboard runs are using Claude Code. 2 more are starting.'],
    [[starting('s')], '1 Switchboard run is starting.'],
    [[starting('s'), starting('t')], '2 Switchboard runs are starting.'],
    [using, '2 Switchboard runs are using Claude Code.'],
  ];
  const page = waitingCli(t, [cliFixture('claude', 'claude')]);
  const summary = () => nodeText(page.ui.byId('cli-run-summary'));
  for (const [activeRuns, text] of cases) {
    page.server.tools = [cliFixture('claude', 'claude', { activeRuns })];
    await page.ui.evaluate('readCliVersions()');
    await page.click('cli-act-claude');
    assert.equal(summary(), text);
    await page.press(2);
    await page.click('cli-now-claude');
    assert.equal(summary(), text);
    await page.press(0);
  }
});

test('CLI Update now stays live, confirms only what it shows, and keeps the wait when a run just started', async t => {
  const run = cliRun('a', 'claude');
  let late = false;
  const page = waitingCli(t, [cliFixture('claude', 'claude', { activeRuns: [run] })], {
    'cli-update': () => {
      if (!late) return;
      late = false;
      return [409, { activeRuns: [cliRun('late', 'claude', 'planning')] }];
    },
  });
  await page.ui.evaluate('readCliVersions()');
  await page.click('cli-act-claude');
  await page.press(2);

  const posts = page.server.posts.length;
  await page.click('cli-now-claude');
  assert.equal(page.server.posts.length, posts);
  const shown = () => page.dialog().children[0].children.filter(node => !node.hidden).map(nodeText);
  assert.deepEqual(shown().filter((_, index) => index !== 2), [
    'Update Claude Code now?', '1 Switchboard run is using Claude Code.',
    'Current runs keep going. New ones wait until it finishes.', 'Only runs started by Switchboard are listed.',
    'Keep waiting Update anyway']);
  const [keep, confirm] = page.choices();
  assert.equal(page.ui.document.activeElement, keep);

  // The last run ends while the dialog is open.
  page.set('claude', { activeRuns: [] });
  confirm.focus();
  await page.step(5000);
  assert.deepEqual(shown(), ['Update Claude Code now?', 'No Switchboard runs are using Claude Code.',
    'New runs wait until it finishes.', 'Keep waiting Update now']);
  assert.equal(page.choices()[1], confirm);
  assert.equal(page.ui.document.activeElement, confirm);

  // A run started a moment ago: the server refuses, so the dialog comes back with that run.
  late = true;
  page.set('claude', { activeRuns: [cliRun('late', 'claude', 'planning')] });
  await page.press(1);
  assert.deepEqual(page.server.posts.at(-1), ['cli-update', { tool: 'claude', confirmActive: false, confirmMajor: false }]);
  assert.equal(page.dialog().open, true);
  assert.match(shown().join(' '), /1 Switchboard run is using Claude Code\. planning .* Keep waiting Update anyway$/);
  assert.match(nodeText(page.row('claude')), /for 1 Switchboard run/);
  await page.press(1);
  assert.deepEqual(page.server.posts.at(-1), ['cli-update', { tool: 'claude', confirmActive: true, confirmMajor: false }]);
  assert.equal(page.dialog().open, false);
  assert.equal(page.row('claude').attrs['aria-busy'], 'true');
  assert.equal(page.said(), 'Updating Claude Code.');

  // It closes by itself once the row stops waiting, and focus goes to the row.
  page.set('claude', { status: 'waiting', waiting: { since: '2026-12-30T11:59:00Z' } });
  await page.step(2000);
  await page.click('cli-now-claude');
  assert.equal(page.dialog().open, true);
  page.set('claude', { status: 'updating', waiting: undefined });
  await page.step(5000);
  assert.equal(page.dialog().open, false);
  assert.equal(page.ui.document.activeElement.id, 'cli-act-claude');
});

test('CLI major is confirmed once before the wait, and again only for Update now', async t => {
  const page = waitingCli(t, [cliFixture('opencode', 'opencode-go', { installed: '1.19.6', latest: '2.4.3', major: true, tested: true,
    activeRuns: [cliRun('a', 'opencode-go', 'planning')] })]);
  await page.ui.evaluate('readCliVersions()');
  await page.click('cli-act-opencode');
  assert.match(nodeText(page.dialog()), /Update OpenCode Go to 2\.4\.3\? This is a major update/);
  assert.deepEqual(page.server.posts, []);
  await page.press(1);
  assert.match(nodeText(page.dialog()), /When should OpenCode Go update\?/);
  await page.press(2);
  assert.deepEqual(page.server.posts.at(-1), ['cli-update', { tool: 'opencode', whenIdle: true, confirmMajor: true }]);
  assert.match(nodeText(page.row('opencode')), /1\.19\.6 → 2\.4\.3 Waiting for 1 Switchboard run Major Cancel Update now$/);

  await page.click('cli-now-opencode');
  assert.match(nodeText(page.dialog()), new RegExp('^Update OpenCode Go now\\? Major 1\\.19\\.6 → 2\\.4\\.3 ' +
    "Tested with Switchboard\\. Switchboard can't roll it back\\. 1 Switchboard run is using OpenCode Go\\."));
  assert.equal(page.dialog().getAttribute('aria-describedby'), 'cli-now-major cli-run-summary');
  await page.press(0);
  assert.equal(page.ui.document.activeElement.id, 'cli-now-opencode');
  await page.click('cli-now-opencode');
  await page.press(1);
  assert.deepEqual(page.server.posts.at(-1), ['cli-update', { tool: 'opencode', confirmActive: true, confirmMajor: true }]);

  // It installs without asking again.
  page.set('opencode', { status: 'done', installed: '2.4.3', behind: false, major: false, canUpdate: false,
    result: cliDone('1.19.6', '2.4.3', '2026-12-30T12:05:00Z') });
  await page.step(2000);
  assert.equal(page.dialog().open, false);
  assert.equal(page.said(), 'OpenCode Go updated to 2.4.3.');
});

test('CLI waiting row says when the version check fails or another CLI is updating', async t => {
  const waiting = { since: '2026-12-30T11:34:00Z' };
  const error = 'Lookup failed <b>registry.npmjs.org</b>';
  const page = waitingCli(t, [
    cliFixture('claude', 'claude', { status: 'waiting', waiting, latest: undefined, behind: false, canUpdate: false, error }),
    cliFixture('codex', 'codex', { status: 'waiting', waiting, installed: undefined, behind: false, canUpdate: false, error }),
    // Antigravity always carries an error after a failed self-update, and can still update.
    cliFixture('agy', 'agy', { method: 'self', status: 'waiting', waiting, latest: undefined, behind: false, error: 'Self-update failed' }),
  ]);
  await page.ui.evaluate('readCliVersions()');
  for (const [id, version] of [['claude', '1\\.0\\.0'], ['codex', '—']]) {
    assert.match(nodeText(page.row(id)), new RegExp(`${version} Waiting 26 min Couldn't check the version\\. Trying again\\. Cancel Update now$`));
    const now = page.ui.byId(`cli-now-${id}`);
    assert.equal(now.attrs['aria-disabled'], 'true');
    assert.equal(now.attrs.title, 'Available once the version check works.');
    now.dispatch('click');
    assert.equal(page.dialog().open, undefined);
  }
  const [chip, why] = page.row('claude').children[3].children;
  assert.equal(chip.className, 'chip todo');
  assert.equal(why.attrs.title, error);
  assert.match(nodeText(page.row('agy')), /1\.0\.0 Starting soon No Switchboard runs/);
  assert.equal(page.ui.byId('cli-now-agy').attrs['aria-disabled'], undefined);

  page.set('codex', { status: 'updating', waiting: undefined, installed: '1.0.0', behind: true, canUpdate: true, error: undefined });
  await page.step(5000);
  assert.match(nodeText(page.row('agy')), /Waiting 26 min for the Codex update to finish Cancel Update now$/);
  assert.equal(page.ui.byId('cli-now-agy').attrs['aria-disabled'], undefined);
});

test('CLI wait that ends without an update says why only when the page can tell', async t => {
  const waiting = { since: '2026-12-30T11:34:00Z' };
  const page = waitingCli(t, [
    cliFixture('claude', 'claude', { status: 'waiting', waiting }),
    cliFixture('codex', 'codex', { status: 'waiting', waiting }),
    cliFixture('opencode', 'opencode-go', { status: 'waiting', waiting, installed: '1.19.6', latest: '2.4.3', major: true, tested: true }),
  ]);
  await page.ui.evaluate('readCliVersions()');
  // A confirmed major cancelled elsewhere: its major didn't change, so no reason is given.
  page.set('opencode', { status: 'idle', waiting: undefined });
  await page.step(5000);
  assert.equal(page.toasted(), undefined);
  assert.equal(page.said(), undefined);

  // A failed check and a new major both arrive while Claude waits.
  page.set('claude', { latest: undefined, behind: false, canUpdate: false, error: 'Lookup failed' });
  await page.step(5000);
  page.set('claude', { latest: '2.0.0', behind: true, major: true, error: undefined });
  await page.step(5000);
  assert.match(nodeText(page.row('claude')), /1\.0\.0 → 2\.0\.0 .*Major Cancel Update now$/);
  assert.match(page.ui.byId('cli-now-claude').attrs.title, /hasn't been tested with this major version yet/);
  page.set('claude', { status: 'idle', waiting: undefined });
  await page.step(5000);
  assert.equal(page.toasted(), 'Claude Code stopped waiting. 2.0.0 is a major update.');
  assert.equal(page.said(), page.toasted());

  page.set('codex', { status: 'idle', waiting: undefined, installed: '1.1.0', behind: false, canUpdate: false });
  await page.step(5000);
  assert.equal(page.toasted(), 'Codex is already up to date (1.1.0).');
  assert.equal(page.said(), page.toasted());
});

test('CLI wait ended by a new tested major says so, though the row can still update', async t => {
  const waiting = { since: '2026-12-30T11:34:00Z' };
  const page = waitingCli(t, [
    cliFixture('opencode', 'opencode-go', { status: 'waiting', waiting, installed: '1.19.6', latest: '1.20.0' }),
    cliFixture('claude', 'claude', { status: 'waiting', waiting }),
    cliFixture('agy', 'agy', { method: 'self', status: 'waiting', waiting, latest: undefined, behind: false, error: 'Self-update failed' }),
  ]);
  await page.ui.evaluate('readCliVersions()');
  // A minor update and a failed self-update cancelled elsewhere can still update too, and give no reason.
  page.set('claude', { status: 'idle', waiting: undefined });
  page.set('agy', { status: 'idle', waiting: undefined });
  await page.step(5000);
  assert.equal(page.toasted(), undefined);
  assert.equal(page.said(), undefined);

  page.set('opencode', { status: 'idle', waiting: undefined, latest: '2.4.3', major: true, tested: true });
  await page.step(5000);
  assert.equal(page.toasted(), 'OpenCode Go stopped waiting. 2.4.3 is a major update.');
  assert.equal(page.said(), page.toasted());
  assert.match(nodeText(page.row('opencode')), /1\.19\.6 → 2\.4\.3 Major Tested with Switchboard Update ✕$/);
});

test('CLI Update all leaves waiting CLIs to finish by themselves, and Cancel works while it runs', async t => {
  const page = waitingCli(t, [
    cliFixture('claude', 'claude', { activeRuns: [cliRun('a', 'claude')] }),
    cliFixture('codex', 'codex', { activeRuns: [cliRun('b', 'codex')] }),
    cliFixture('agy', 'agy'),
  ]);
  await page.ui.evaluate('readCliVersions()');
  await page.click('cli-all');
  assert.deepEqual(page.server.posts.map(([, { tool }]) => tool), ['claude', 'codex', 'agy']);
  assert.match(nodeText(page.row('claude')), /Waiting for 1 Switchboard run/);
  assert.equal(page.row('agy').attrs['aria-busy'], 'true');
  const now = page.ui.byId('cli-now-claude');
  assert.equal(now.attrs['aria-disabled'], 'true');
  assert.equal(now.attrs.title, 'Wait for Update all to finish.');

  await page.click('cli-act-codex');
  assert.deepEqual(page.server.posts.at(-1), ['cli-update-cancel', { tool: 'codex' }]);
  assert.match(nodeText(page.row('codex')), /1\.1\.0 Update ✕$/);

  page.set('agy', { status: 'done', installed: '1.1.0', behind: false, canUpdate: false, result: cliDone('1.0.0', '1.1.0', '2026-12-30T12:01:00Z') });
  await page.step(2000);
  assert.equal(page.toasted(), '1 updated · 1 waiting');
  assert.equal(page.said(), '1 updated · 1 waiting');
  assert.equal(page.ui.byId('cli-all').children[0], 'Update all (1)');
  assert.equal(page.ui.byId('cli-now-claude').attrs['aria-disabled'], undefined);
});

test('Analytics records provider switch when preflight outage skips primary and fallback completes', async t => {
  const root = isolate(t);
  const agyHome = join(root, 'preflight-outage');
  const claudeHome = join(root, 'ok');
  fakeAgySignIn(agyHome);
  mkdirSync(claudeHome);
  saveConfig({
    version: 1,
    accounts: [
      { id: 'agy', provider: 'agy', home: agyHome, riskAccepted: true, bin: fileURLToPath(new URL('./fake-cli/agy', import.meta.url)) },
      { id: 'claude', provider: 'claude', home: claudeHome, bin: fileURLToPath(new URL('./fake-cli/claude', import.meta.url)) },
    ],
    classes: [{
      name: 'coding',
      routes: [
        { account: 'agy', model: 'gemini-test', effort: null },
        { account: 'claude', model: 'haiku', effort: 'low' },
      ],
    }],
  });

  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'run', 'coding', '--', 'Synthetic preflight outage fallback'], {
    cwd: root, encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);

  const [run] = readRuns(1);
  assert.equal(run.outcome, 'ok');
  assert.deepEqual(run.attempts.map(a => ({ provider: a.provider, phase: a.phase, outcome: a.outcome, reason: a.reason })), [
    { provider: 'agy', phase: 'preflight', outcome: 'skipped', reason: 'UNAVAILABLE' },
    { provider: 'claude', phase: undefined, outcome: 'ok', reason: 'completed' },
  ]);

  const timeline = readTimeline(run.run);
  const failover = timeline.find(event => event.type === 'failover');
  assert.equal(failover?.outcome, 'skipped');
  assert.equal(failover?.reason, 'UNAVAILABLE');

  const api = await startUiApi(t);
  const frame = await (await api('analytics?period=today')).json();
  const listed = await (await api('runs')).json();
  for (const row of [frame.runs[0], listed[0]]) {
    assert.deepEqual(row.attempts.map(a => a.routeIndex), [0, 1]);
    assert.ok(row.attempts.every(a => !('routeKey' in a)));
  }
  const { selectedAnalytics, analytics } = loadAnalyticsUi();

  analytics.provider = '';
  const overview = selectedAnalytics(frame);
  assert.equal(overview.rows.length, 1);
  assert.equal(overview.rows[0].attempts.length, 1);
  assert.equal(overview.events.filter(event => event.kind === 'cap').length, 0);
  assert.deepEqual(overview.events.map(({ kind, label, boundary }) => ({ kind, label, boundary })), [
    { kind: 'switch', label: 'Antigravity → Claude Code', boundary: 'attempt_start' },
  ]);

  analytics.provider = 'agy';
  const agyView = selectedAnalytics(frame);
  assert.equal(agyView.rows.length, 0);
  assert.deepEqual(agyView.events.map(({ kind, label }) => ({ kind, label })), [
    { kind: 'switch', label: 'Antigravity → Claude Code' },
  ]);

  analytics.provider = 'claude';
  const claudeView = selectedAnalytics(frame);
  assert.equal(claudeView.rows.length, 1);
  assert.equal(claudeView.rows[0].attempts.length, 1);
  assert.deepEqual(claudeView.events.map(({ kind, label }) => ({ kind, label })), [
    { kind: 'switch', label: 'Antigravity → Claude Code' },
  ]);
});

test('Analytics counts time that Fusion members share once and never calls them a provider switch', () => {
  const at = minute => new Date(Date.parse('2026-03-02T10:00:00Z') + minute * 60_000).toISOString();
  const attempt = (provider, from, to, fusion) => ({ provider, account: provider, model: 'm', outcome: 'ok', reason: 'completed',
    started: at(from), ended: at(to), fusion });
  const frame = { from: at(-60), to: at(60), caps: [], runs: [{ run: 'r_fusion', class: 'coding', platform: 'cli', outcome: 'ok',
    started: at(0), ended: at(10), attempts: [attempt('claude', 5, 10), attempt('claude', 0, 5, 'member'), attempt('claude', 0, 4, 'member'),
      attempt('codex', 0, 3, 'member')] }] };
  const { selectedAnalytics, analytics } = loadAnalyticsUi();
  for (const [provider, minutes, attempts] of [['', 10, 4], ['claude', 10, 3], ['codex', 3, 1]]) {
    analytics.provider = provider;
    const { rows, events } = selectedAnalytics(frame);
    assert.deepEqual([rows[0].elapsed / 60_000, rows[0].attempts.length, events], [minutes, attempts, []], provider || 'all');
  }
});

test('Analytics reports token categories and coverage across providers, capped attempts, and retained timelines', async t => {
  const root = isolate(t);
  const agyHome = join(root, 'agy', 'usage-final');
  const goHome = join(root, 'go', 'usage');
  const claudeCappedHome = join(root, 'claude-capped', 'usage-capped');
  const claudeOkHome = join(root, 'claude-ok', 'ok');
  for (const dir of [agyHome, goHome, claudeCappedHome, claudeOkHome]) mkdirSync(dir, { recursive: true });
  fakeAgySignIn(agyHome);
  mkdirSync(join(goHome, 'data', 'opencode'), { recursive: true });
  writeFileSync(
    join(goHome, 'data', 'opencode', 'auth.json'),
    JSON.stringify({ 'opencode-go': { type: 'api', key: 'oc_sk_ui_analytics_000001' } }),
    { mode: 0o600 },
  );
  saveConfig({
    version: 1,
    accounts: [
      { id: 'agy-final', provider: 'agy', home: agyHome, riskAccepted: true, bin: fileURLToPath(new URL('./fake-cli/agy', import.meta.url)) },
      { id: 'go-usage', provider: 'opencode-go', home: goHome, overageOffConfirmed: true, bin: fileURLToPath(new URL('./fake-cli/opencode', import.meta.url)) },
      { id: 'claude-capped', provider: 'claude', home: claudeCappedHome, bin: fileURLToPath(new URL('./fake-cli/claude', import.meta.url)) },
      { id: 'claude-ok', provider: 'claude', home: claudeOkHome, bin: fileURLToPath(new URL('./fake-cli/claude', import.meta.url)) },
    ],
    classes: [
      { name: 'agy-run', routes: [{ account: 'agy-final', model: 'gemini-test', effort: null }] },
      { name: 'go-run', routes: [{ account: 'go-usage', model: 'opencode-go/deepseek-v4.1-flash', effort: 'max' }] },
      {
        name: 'claude-run',
        routes: [
          { account: 'claude-capped', model: 'haiku', effort: 'low' },
          { account: 'claude-ok', model: 'haiku', effort: 'low' },
        ],
      },
    ],
  });

  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  for (const cls of ['agy-run', 'go-run', 'claude-run']) {
    const result = spawnSync(process.execPath, ['--import', goUsageStub, cli, 'run', cls, '--', 'fixture prompt'], {
      cwd: root, encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(result.status, 0, `${cls}: ${result.stderr}`);
  }

  const expectedTokens = frame => frame.runs.flatMap(run => run.attempts.map(attempt => ({
    class: run.class, account: attempt.account, outcome: attempt.outcome, tokens: attempt.tokens,
  })));
  const assertAllAndClaude = frame => {
    assert.equal(frame.runs.length, 3);
    const actual = expectedTokens(frame);
    const byAccount = Object.fromEntries(actual.map(item => [item.account, item]));
    assert.deepEqual(byAccount['agy-final'].tokens, { input: 30, output: 9, cacheRead: 0 });
    assert.deepEqual(byAccount['go-usage'].tokens, { input: 14, output: 11, cacheRead: 2 });
    assert.equal(byAccount['claude-capped'].outcome, 'cap');
    assert.deepEqual(byAccount['claude-capped'].tokens, { input: 15, output: 12, cacheRead: 90 });
    assert.equal(byAccount['claude-ok'].outcome, 'ok');
    assert.equal(byAccount['claude-ok'].tokens, undefined);

    const { selectedAnalytics, analyticsTokensText, analyticsTokenCells, analytics } = loadAnalyticsUi();
    analytics.provider = '';
    const overview = selectedAnalytics(frame);
    const allAttempts = overview.rows.flatMap(row => row.attempts);
    assert.equal(allAttempts.length, 4);
    assert.match(analyticsTokensText(allAttempts, frame), /Reported tokens 3 of 4 attempts/);
    assert.deepEqual(analyticsTokenCells(allAttempts, frame), [
      ['Input', '59', '3 of 4 attempts'],
      ['Output', '32', '3 of 4 attempts'],
      ['Cache reads', '92', '3 of 4 attempts'],
      ['Cache writes', 'Not reported', '0 of 4 attempts'],
    ]);

    analytics.provider = 'claude';
    const claudeView = selectedAnalytics(frame);
    const claudeAttempts = claudeView.rows.flatMap(row => row.attempts);
    assert.equal(claudeAttempts.length, 2);
    assert.match(analyticsTokensText(claudeAttempts, frame), /Reported tokens 1 of 2 attempts/);
    assert.deepEqual(analyticsTokenCells(claudeAttempts, frame), [
      ['Input', '15', '1 of 2 attempts'],
      ['Output', '12', '1 of 2 attempts'],
      ['Cache reads', '90', '1 of 2 attempts'],
      ['Cache writes', 'Not reported', '0 of 2 attempts'],
    ]);
  };

  const api = await startUiApi(t);
  assertAllAndClaude(await (await api('analytics?period=today')).json());

  // Runs recorded before attempt.tokens was populated still recover tokens from retained timeline usage events.
  const runsPath = statePath('runs.jsonl');
  const originalRuns = readFileSync(runsPath, 'utf8');
  const legacyRuns = originalRuns.trim().split('\n').map(line => {
    const run = JSON.parse(line);
    return JSON.stringify({
      ...run,
      attempts: run.attempts.map(({ tokens: _tokens, ...attempt }) => attempt),
    });
  }).join('\n') + '\n';
  writeFileSync(runsPath, legacyRuns, { mode: 0o600 });
  assertAllAndClaude(await (await api('analytics?period=today')).json());

  // Runs whose timelines have expired still retain tokens from runs.jsonl.
  writeFileSync(runsPath, originalRuns, { mode: 0o600 });
  rmSync(statePath('timelines'), { recursive: true, force: true });
  assertAllAndClaude(await (await api('analytics?period=today')).json());
});

test('Analytics switch attribution handles skipped intermediate, same-provider, and multiple leading skips', () => {
  const { selectedAnalytics, analytics } = loadAnalyticsUi();
  analytics.provider = '';
  analytics.capRun = undefined;
  const now = Date.now();
  const iso = minutes => new Date(now + minutes * 60_000).toISOString();
  const makeFrame = runs => ({ start: now - 3600_000, end: now + 60_000, runs });
  const ok = (provider, account, start = -10, end = -5) => ({
    provider, account, model: 'm', outcome: 'ok', effort: null, started: iso(start), ended: iso(end),
  });
  const skipped = (provider, account, reason = 'UNAVAILABLE') => ({
    provider, account, model: 'm', outcome: 'skipped', phase: 'preflight', effort: null, reason,
  });
  const capped = (provider, account, start = -15, end = -10) => ({
    provider, account, model: 'm', outcome: 'cap', effort: null, started: iso(start), ended: iso(end),
  });

  const midSkip = selectedAnalytics(makeFrame([{
    run: 'r_mid', class: 'coding', platform: 'cli', started: iso(-15), ended: iso(-5), outcome: 'ok',
    attempts: [capped('claude', 'c1'), skipped('agy', 'a1'), ok('codex', 'x1')],
  }]));
  assert.deepEqual(midSkip.events.filter(e => e.kind === 'switch').map(e => e.label), ['Claude Code → Codex']);

  const sameProviderAfterSkip = selectedAnalytics(makeFrame([{
    run: 'r_same_after_skip', class: 'coding', platform: 'cli', started: iso(-15), ended: iso(-5), outcome: 'ok',
    attempts: [capped('claude', 'c1'), skipped('agy', 'a1'), ok('claude', 'c2')],
  }]));
  assert.deepEqual(sameProviderAfterSkip.events.filter(e => e.kind === 'switch'), []);

  const sameProviderPreflight = selectedAnalytics(makeFrame([{
    run: 'r_same_preflight', class: 'coding', platform: 'cli', started: iso(-15), ended: iso(-5), outcome: 'ok',
    attempts: [skipped('agy', 'a1'), ok('agy', 'a2')],
  }]));
  assert.deepEqual(sameProviderPreflight.events.filter(e => e.kind === 'switch'), []);

  const multiLeadingSkip = selectedAnalytics(makeFrame([{
    run: 'r_multi_lead', class: 'coding', platform: 'cli', started: iso(-15), ended: iso(-5), outcome: 'ok',
    attempts: [skipped('agy', 'a1'), skipped('agy', 'a2'), ok('claude', 'c1')],
  }]));
  assert.deepEqual(multiLeadingSkip.events.filter(e => e.kind === 'switch').map(e => e.label), ['Antigravity → Claude Code']);
});

function analyticsTotals(ui, frame) {
  const { rows, events } = ui.selectedAnalytics(frame);
  const attempts = rows.flatMap(row => row.attempts);
  const totals = {
    runs: rows.length, attempts: attempts.length,
    minutes: rows.reduce((sum, row) => sum + (row.elapsed ?? 0), 0) / 60_000,
    caps: events.filter(event => event.kind === 'cap').length,
    switches: events.filter(event => event.kind === 'switch').length,
  };
  for (const label of ['Input', 'Output', 'Cache reads', 'Cache writes']) totals[label] = totals[label + ' attempts'] = 0;
  for (const [label, value, coverage] of ui.analyticsTokenCells(attempts, frame)) {
    totals[label] = value === 'Not reported' ? 0 : Number(value.replace(/,/g, ''));
    totals[label + ' attempts'] = Number(coverage.split(' ')[0]);
  }
  return totals;
}

test('Analytics days add up to their week for every total, across Pacific midnight and both DST changes', t => {
  isolate(t);
  const ui = loadAnalyticsUi();
  const at = (provider, started, ended, outcome, tokens) => ({
    provider, account: provider, model: 'm', effort: null, outcome, ...(started && { started, ended }), tokens,
  });
  const run = (id, started, ended, attempts) => ({ run: id, class: 'coding', platform: 'cli', started, ended, outcome: 'ok', attempts });
  const pacificDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' });
  const weeks = [{
    now: '2026-11-24T20:00:00Z',
    runs: [
      // 11:55 PM Nov 23 -> 12:05 AM Nov 24 PST, the Verifier's case.
      run('r_single', '2026-11-24T07:55:00Z', '2026-11-24T08:05:00Z',
        [at('codex', '2026-11-24T07:55:00Z', '2026-11-24T08:05:00Z', 'ok', { input: 101, output: 17, cacheRead: 0, cacheWrite: 8 })]),
      // Antigravity caps before midnight and Claude finishes after it.
      run('r_straddle', '2026-11-21T07:50:00Z', '2026-11-21T08:20:00Z', [
        at('agy', '2026-11-21T07:50:00Z', '2026-11-21T07:58:00Z', 'cap', { input: 50, output: 5 }),
        at('claude', '2026-11-21T08:05:00Z', '2026-11-21T08:20:00Z', 'ok', { input: 40, output: 4, cacheRead: 100, cacheWrite: 10 }),
      ]),
      // An older run without attempt timing.
      run('r_untimed', '2026-11-23T07:40:00Z', '2026-11-23T08:10:00Z', [at('agy', undefined, undefined, 'ok', { input: 7 })]),
    ],
    owners: { r_single: '2026-11-23', r_straddle: '2026-11-20', r_untimed: '2026-11-22' },
    week: { runs: 3, attempts: 4, minutes: 70, caps: 1, switches: 1, Input: 198, 'Input attempts': 4, Output: 26, 'Output attempts': 3,
      'Cache reads': 100, 'Cache reads attempts': 2, 'Cache writes': 18, 'Cache writes attempts': 2 },
  }, {
    now: '2026-11-03T20:00:00Z',
    runs: [
      run('r_pdt_midnight', '2026-11-01T06:50:00Z', '2026-11-01T07:10:00Z', [at('codex', '2026-11-01T06:50:00Z', '2026-11-01T07:10:00Z', 'ok', { input: 11 })]),
      // 1:30 AM PDT -> 1:20 AM PST, through the repeated hour.
      run('r_repeated_hour', '2026-11-01T08:30:00Z', '2026-11-01T09:20:00Z', [at('claude', '2026-11-01T08:30:00Z', '2026-11-01T09:20:00Z', 'ok', { input: 12 })]),
      run('r_pst_midnight', '2026-11-02T07:50:00Z', '2026-11-02T08:10:00Z', [
        at('agy', '2026-11-02T07:50:00Z', '2026-11-02T07:55:00Z', 'cap', { input: 13 }),
        at('codex', '2026-11-02T08:01:00Z', '2026-11-02T08:10:00Z', 'ok', { input: 14, cacheWrite: 1 }),
      ]),
    ],
    owners: { r_pdt_midnight: '2026-10-31', r_repeated_hour: '2026-11-01', r_pst_midnight: '2026-11-01' },
    week: { runs: 3, attempts: 4, minutes: 90, caps: 1, switches: 1, Input: 50, 'Input attempts': 4, Output: 0, 'Output attempts': 0,
      'Cache reads': 0, 'Cache reads attempts': 0, 'Cache writes': 1, 'Cache writes attempts': 1 },
  }, {
    now: '2026-03-10T19:00:00Z',
    runs: [
      run('r_pst_midnight', '2026-03-08T07:50:00Z', '2026-03-08T08:10:00Z', [at('codex', '2026-03-08T07:50:00Z', '2026-03-08T08:10:00Z', 'ok', { input: 21 })]),
      // 1:50 AM PST -> 3:10 AM PDT, across the skipped hour.
      run('r_skipped_hour', '2026-03-08T09:50:00Z', '2026-03-08T10:10:00Z', [at('claude', '2026-03-08T09:50:00Z', '2026-03-08T10:10:00Z', 'ok', { input: 22 })]),
      run('r_pdt_midnight', '2026-03-09T06:50:00Z', '2026-03-09T07:10:00Z', [
        at('agy', '2026-03-09T06:50:00Z', '2026-03-09T06:58:00Z', 'cap', { input: 23 }),
        at('claude', '2026-03-09T07:01:00Z', '2026-03-09T07:10:00Z', 'ok', { input: 24, cacheRead: 5 }),
      ]),
    ],
    owners: { r_pst_midnight: '2026-03-07', r_skipped_hour: '2026-03-08', r_pdt_midnight: '2026-03-08' },
    week: { runs: 3, attempts: 4, minutes: 60, caps: 1, switches: 1, Input: 90, 'Input attempts': 4, Output: 0, 'Output attempts': 0,
      'Cache reads': 5, 'Cache reads attempts': 1, 'Cache writes': 0, 'Cache writes attempts': 0 },
  }];
  mkdirSync(statePath(''), { recursive: true });
  for (const { now, runs, owners, week } of weeks) {
    writeFileSync(statePath('runs.jsonl'), runs.map(item => JSON.stringify(item)).join('\n') + '\n', { mode: 0o600 });
    const weekFrame = analyticsHistory('week', undefined, Date.parse(now));
    const days = Array.from({ length: 7 }, (_, back) => analyticsHistory('today', undefined, Date.parse(now) - back * 86_400_000));
    for (const day of days) {
      const date = pacificDate.format(day.start);
      assert.deepEqual(day.runs.map(item => item.run).sort(),
        Object.keys(owners).filter(id => owners[id] === date).sort(), `${date} owns the runs that started on it`);
    }
    for (const provider of ['', 'agy', 'claude', 'codex']) {
      ui.analytics.provider = provider;
      const weekly = analyticsTotals(ui, weekFrame);
      const summed = days.map(day => analyticsTotals(ui, day))
        .reduce((sum, day) => Object.fromEntries(Object.entries(sum).map(([key, value]) => [key, value + day[key]])));
      assert.deepEqual(summed, weekly, `${now} · ${provider || 'all providers'}: the 7 days add up to the week`);
      if (!provider) assert.deepEqual(weekly, week, `${now}: weekly totals`);
    }
  }

  // Yesterday owns the whole 11:55 PM run, and Today does not see it.
  writeFileSync(statePath('runs.jsonl'), JSON.stringify(weeks[0].runs[0]) + '\n', { mode: 0o600 });
  ui.analytics.provider = 'codex';
  assert.deepEqual(analyticsTotals(ui, analyticsHistory('yesterday', undefined, Date.parse(weeks[0].now))), {
    runs: 1, attempts: 1, minutes: 10, caps: 0, switches: 0, Input: 101, 'Input attempts': 1, Output: 17, 'Output attempts': 1,
    'Cache reads': 0, 'Cache reads attempts': 1, 'Cache writes': 8, 'Cache writes attempts': 1,
  });
  assert.equal(analyticsTotals(ui, analyticsHistory('today', undefined, Date.parse(weeks[0].now))).runs, 0);
});

test('Analytics cap window clips time but counts full tokens for the attempts it shows', t => {
  isolate(t);
  const ui = loadAnalyticsUi();
  const at = (provider, start, end, outcome, input) => ({
    provider, account: provider, model: 'm', effort: null, outcome,
    started: `2026-11-24T${start}:00Z`, ended: `2026-11-24T${end}:00Z`, tokens: { input },
  });
  const run = (id, attempts) => ({ run: id, class: 'coding', platform: 'cli', outcome: 'ok', attempts,
    started: attempts[0].started, ended: attempts.at(-1).ended });
  mkdirSync(statePath(''), { recursive: true });
  writeFileSync(statePath('runs.jsonl'), [
    run('r_before', [at('claude', '22:30', '23:00', 'ok', 40)]),
    run('r_cap', [at('agy', '22:50', '23:20', 'cap', 30), at('codex', '23:20', '23:34', 'ok', 20)]),
    run('r_after', [at('agy', '23:05', '23:25', 'ok', 50)]),
  ].map(item => JSON.stringify(item)).join('\n') + '\n', { mode: 0o600 });
  const frame = analyticsHistory('today', 'r_cap', Date.parse('2026-11-24T23:40:00Z'), 0);
  ui.analytics.provider = '';
  ui.analytics.capRun = 'r_cap';
  ui.analytics.capAttempt = 0;
  // 10 + 30 + 15 minutes inside 22:50-23:20 UTC. The Codex attempt starts at the cap, so only its switch is in the window.
  assert.deepEqual(analyticsTotals(ui, frame), {
    runs: 3, attempts: 3, minutes: 55, caps: 1, switches: 1, Input: 120, 'Input attempts': 3, Output: 0, 'Output attempts': 0,
    'Cache reads': 0, 'Cache reads attempts': 0, 'Cache writes': 0, 'Cache writes attempts': 0,
  });
  const { rows } = ui.selectedAnalytics(frame);
  assert.match(ui.analyticsTokensText(rows.flatMap(row => row.attempts), frame), /Full totals for the attempts active in this window/);
  assert.deepEqual(ui.analyticsElapsedLabels(rows), Array(4).fill('Elapsed in window'));
  ui.analytics.capRun = undefined;
  ui.analytics.capAttempt = undefined;
  assert.deepEqual(ui.analyticsElapsedLabels(rows), Array(4).fill('Elapsed'));
});

async function historyApi(t) {
  const { server, connectKey } = createUiServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const access = await uiHeaders(base, connectKey);
  const api = path => fetch(base + path, { headers: access });
  return { base, api };
}

test('run history API authenticates the session and returns sorted, redacted history', async t => {
  isolate(t);
  const route = { provider: 'agy', account: 'agy', model: 'gemini-test', effort: 'low',
    outcome: 'ok', reason: 'done', apiKeySource: 'private-auth-source', handoffText: 'private handoff' };
  const run = 'r_b';
  const agent = { agentName: 'Fixture Agent' };
  const common = { class: 'coding', platform: 'multica', outcome: 'ok', attempts: [route] };
  await appendRun({ ...common, run, origin: agent, started: '2026-01-01T12:00:00Z', ended: '2026-01-01T12:10:00Z' });
  await appendRun({ ...common, run: 'r_a', started: '2026-01-01T11:00:00Z', ended: '2026-01-01T12:20:00Z' });
  const timeline = openTimeline(run, '');
  timeline.record({ type: 'run_start', v: 1, run, class: 'coding', platform: 'multica', origin: agent });
  timeline.record({ type: 'run_end', outcome: 'ok', result: 'done' });
  timeline.close();
  const current = openTimeline('r_a', '');
  const usage = { type: 'usage', attempt: 0, account: 'agy', source: 'partial', outputTokens: 0 };
  current.record({ type: 'run_start', v: 2, run: 'r_a', class: 'coding', platform: 'multica' });
  current.record(usage);
  current.record({ type: 'attempt_end', attempt: 0, outcome: 'ok', reason: 'done' });
  current.close();

  const { base, api } = await historyApi(t);
  for (const endpoint of ['timeline', 'log']) {
    assert.equal((await fetch(`${base}/${endpoint}?run=${run}`)).status, 401);
    const invalid = await api(`/${endpoint}?run=../x`);
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: 'Invalid run' });
    const missing = await api(`/${endpoint}?run=r_missing`);
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: 'No timeline kept for this run' });
  }
  const runs = await api('/runs');
  assert.equal(runs.status, 200);
  const entries = await runs.json();
  assert.deepEqual(entries.map(entry => entry.run), [run, 'r_a']);
  assert.deepEqual(entries[0].origin, agent);
  assert.deepEqual(entries[0].attempts, [{
    provider: 'agy', account: 'agy', model: 'gemini-test', effort: 'low', outcome: 'ok', reason: 'done',
  }]);

  const withoutLog = await api(`/timeline?run=${run}`);
  assert.equal(withoutLog.status, 200);
  const { events, rawLog } = await withoutLog.json();
  assert.equal(rawLog, false);
  assert.deepEqual(events.map(event => event.type), ['run_start', 'run_end']);
  assert.equal(events[0].v, 1);
  assert.deepEqual(events[0].origin, agent);
  const v2 = await (await api('/timeline?run=r_a')).json();
  assert.equal(v2.events[0].v, 2);
  const { t: _time, ...recorded } = v2.events[1];
  assert.deepEqual(recorded, usage);

  const tail = '\nBearer SyntheticTokenOnlyForTesting\n';
  const logPath = statePath(`agy-${run}.log`);
  writeFileSync(logPath, 'OLD\n' + 'x'.repeat(retention.logBytes - tail.length) + tail, { mode: 0o600 });
  assert.deepEqual(await (await api(`/timeline?run=${run}`)).json(), { events, rawLog: true });
  const raw = await api(`/log?run=${run}`);
  assert.equal(raw.status, 200);
  assert.deepEqual(await raw.json(), {
    text: 'OLD\n' + 'x'.repeat(retention.logBytes - tail.length) + '\n[token omitted]\n', truncated: true,
  });
});

test('timeline redacts OAuth values in embedded tool JSON before writing and serving it', async t => {
  isolate(t);
  const run = 'r_embedded-oauth';
  const oauth = 'synthetic-opaque-value';
  const content = JSON.stringify({ access_token: oauth, label: 'example' });
  const timeline = openTimeline(run, '');
  timeline.report(0, { type: 'tool', tool: { name: 'Write', input: { file_path: 'example.json', content } } });
  timeline.close();

  const { api } = await historyApi(t);
  const response = await api(`/timeline?run=${run}`);
  assert.equal(response.status, 200);
  const { events } = await response.json();
  const stored = readFileSync(statePath(`timelines/${run}.jsonl`), 'utf8');
  assert.equal(stored.includes(oauth), false);
  assert.equal(events[0].summary, 'example.json');
  assert.deepEqual(JSON.parse(JSON.parse(events[0].input).content), {
    access_token: '[token omitted]', label: 'example',
  });
});

test('Claude hashes primary and late child session IDs on disk and over authenticated HTTP', async t => {
  const root = isolate(t);
  const primary = '69f0a838-ed0b-47a9-b370-4f10e48eae53';
  const child = '0d213cbb-950f-472f-b55f-bbd9502eae7a';
  const requestId = '92343f3b-22ad-4a29-ac61-8064ee84cec1';
  const hash = id => createHash('sha256').update(id).digest('hex');
  const prompt = 'Verification only café 🧪';
  saveConfig({ version: 1, accounts: [{
    id: 'claude', provider: 'claude', home: join(root, 'usage-private'),
    bin: fileURLToPath(new URL('./fake-cli/claude', import.meta.url)),
  }], classes: [{ name: 'coding', routes: [{ account: 'claude', model: 'haiku', effort: 'low' }] }] });
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'run', 'coding', '--', prompt], {
    cwd: root, encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const { run } = readRuns(1)[0];
  const path = statePath(`timelines/${run}.jsonl`);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const { base, api } = await historyApi(t);
  assert.equal((await fetch(`${base}/timeline?run=${run}`)).status, 401);
  const response = await api(`/timeline?run=${run}`);
  assert.equal(response.status, 200);
  const stored = readFileSync(path, 'utf8');
  const served = await response.text();
  for (const value of [stored, served]) {
    for (const raw of [primary, child, prompt]) assert.equal(value.includes(raw), false);
  }
  for (const events of [stored.trim().split('\n').map(line => JSON.parse(line)), JSON.parse(served).events]) {
    const start = events.find(event => event.type === 'tool');
    const end = events.find(event => event.type === 'tool_end');
    assert.equal(start.id, `read-${hash(primary)}`);
    assert.equal(end.id, start.id);
    assert.ok(Number.isFinite(end.ms) && end.ms >= 0);
    assert.deepEqual(JSON.parse(end.output), {
      session_id: hash(primary), status: `Child ${hash(child)} is done`, request_id: requestId,
    });
    const usage = events.find(event => event.type === 'usage');
    assert.equal(events[events.indexOf(usage) + 1].type, 'attempt_end');
    assert.equal(usage.sessionHash, hash(primary));
    assert.equal(usage.outputTokens, 16);
    assert.equal(usage.cacheWriteTokens, 0);
    assert.equal(usage.cacheReadTokens, undefined);
    assert.equal(usage.requestCount, 2);
    assert.deepEqual(usage.requestIds, [requestId]);
  }
});

test('Antigravity session IDs are hashed in stored and served run telemetry', async t => {
  const root = isolate(t);
  fakeAgySignIn(join(root, 'usage-private'));
  const parent = '781a3967-41cd-4893-a2d9-753834d6e2fb';
  const child = '047eaa5c-f418-441d-bc7e-f5ec3e774a40';
  const parentHash = createHash('sha256').update(parent).digest('hex');
  const childHash = createHash('sha256').update(child).digest('hex');
  const prompt = 'Verification only café 🧪';
  saveConfig({ version: 1, accounts: [{
    id: 'agy', provider: 'agy', home: join(root, 'usage-private'), riskAccepted: true,
    bin: fileURLToPath(new URL('./fake-cli/agy', import.meta.url)),
  }], classes: [{ name: 'coding', routes: [{ account: 'agy', model: 'gemini-test', effort: null }] }] });
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'run', 'coding', '--', prompt], {
    cwd: root, encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const { run } = readRuns(1)[0];
  const timelinePath = statePath(`timelines/${run}.jsonl`);
  const logPath = statePath(`agy-${run}.log`);
  const { base, api } = await historyApi(t);
  for (const [endpoint, file] of [['timeline', timelinePath], ['log', logPath]]) {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal((await fetch(`${base}/${endpoint}?run=${run}`)).status, 401);
    const response = await api(`/${endpoint}?run=${run}`);
    assert.equal(response.status, 200);
    const body = await response.text();
    for (const value of [readFileSync(file, 'utf8'), body]) {
      assert.equal(value.includes(parent), false, `raw parent in ${endpoint}`);
      assert.equal(value.includes(child), false, `raw child in ${endpoint}`);
      assert.equal(value.includes(prompt), false, `prompt in ${endpoint}`);
      assert.ok(value.includes(parentHash), `parent hash in ${endpoint}`);
      assert.ok(value.includes(childHash), `child hash in ${endpoint}`);
    }
    if (endpoint === 'timeline') {
      const { events } = JSON.parse(body);
      const usage = events.find(event => event.type === 'usage');
      assert.equal(usage.sessionHash, parentHash);
      assert.equal(usage.promptBytes, 28);
      assert.equal(usage.requestCount, 3);
      assert.deepEqual(usage.requestIds, ['req_gy_1', 'req_gy_2']);
      const outputs = events.filter(event => event.type === 'tool_end').map(event => JSON.parse(event.output));
      assert.equal(outputs[0].conversation_id, parentHash);
      assert.equal(outputs[0].description, `parent ${parentHash} finished`);
      assert.equal(outputs[0].note, `child ${childHash} queued`);
      assert.deepEqual(outputs[1], [{ role: 'reviewer', conversation: childHash }]);
    } else {
      assert.ok(JSON.parse(body).text.includes(`child ${childHash} finished`));
    }
  }
});

test('the history API hashes labelled Antigravity conversation IDs in retained files', async t => {
  isolate(t);
  const run = 'r_old-conversation';
  const sessionId = '4bdcc0a5-5253-419a-859f-9b02706103af';
  const hash = createHash('sha256').update(sessionId).digest('hex');
  const timeline = openTimeline(run, '');
  timeline.close();
  const output = JSON.stringify({ embedded: JSON.stringify({ conversation_id: sessionId, unrelated: 'notes.txt' }) });
  writeFileSync(statePath(`timelines/${run}.jsonl`), JSON.stringify({ type: 'tool_end', output }) + '\n');
  writeFileSync(statePath(`agy-${run}.log`), `conversationID=${sessionId}\nfinished\n`);

  const { api } = await historyApi(t);
  const { events } = await (await api(`/timeline?run=${run}`)).json();
  assert.deepEqual(JSON.parse(JSON.parse(events[0].output).embedded), { conversation_id: hash, unrelated: 'notes.txt' });
  const log = await (await api(`/log?run=${run}`)).json();
  assert.deepEqual(log, { text: `conversationID=${hash}\nfinished\n`, truncated: false });
});

test('the provider log API retains the redaction marker for a bearer token across the tail boundary', async t => {
  isolate(t);
  const run = 'r_partial-log';
  const nextLine = 'provider finished\n';
  const tailBytes = retention.logBytes - nextLine.length - 1;
  mkdirSync(statePath(''), { recursive: true });
  writeFileSync(statePath(`agy-${run}.log`), `Bearer ${'x'.repeat(tailBytes + 32)}\n${nextLine}`, { mode: 0o600 });

  const { api } = await historyApi(t);
  const response = await api(`/log?run=${run}`);
  assert.equal(response.status, 200);
  const { text, truncated } = await response.json();
  assert.equal(truncated, true);
  assert.equal(text, `[token omitted]\n${nextLine}`);
});

test('the provider log tail starts at a UTF-8 character boundary', async t => {
  isolate(t);
  mkdirSync(statePath(''), { recursive: true });
  const end = 'x'.repeat(retention.logBytes - 1) + '\n';
  writeFileSync(statePath('agy-r_utf8.log'), `previous line\n🙂${end.slice(1)}`);
  const { api } = await historyApi(t);
  const { text, truncated } = await (await api('/log?run=r_utf8')).json();
  assert.equal(truncated, true);
  assert.equal(text === end.slice(1), true);
});

test('agy log reads and publication redact complete secrets before cutting the tail', async t => {
  isolate(t);
  mkdirSync(statePath(''), { recursive: true });
  const { api } = await historyApi(t);
  const nextLine = 'provider finished\n';
  const prefix = 'earlier ordinary line\n'.repeat(1000);
  const prompt = 'synthetic multiline\nrun prompt';
  const cases = [
    ['pem', '-----BEGIN RSA PRIVATE KEY-----\nkeyFragmentOne\nkeyFragmentTwo\n-----END RSA PRIVATE KEY-----\n', 38, /keyFragment|END RSA PRIVATE KEY/],
    ['bearer', 'Authorization: Bearer ' + 'fakeBearerChunk'.repeat(40) + '\n', 100, /fakeBearerChunk/],
    ['oauth', '{"access_token":"' + 'fakeOauthChunk\\\"'.repeat(40_000) + '\nlastOauthFragment","label":"safe"}\n', 500_000, /fakeOauthChunk|lastOauthFragment/],
  ];

  for (const [name, secret, offset, forbidden] of cases) {
    for (const publish of [false, true]) {
      const run = `r_${name}-${publish ? 'published' : 'legacy'}`;
      const path = statePath(`agy-${run}.log`);
      const pending = statePath(`agy-${run}.pending.log`);
      const end = publish ? `\n${prompt}\n${nextLine}` : `\n${nextLine}`;
      const overlap = publish ? retention.reserveBytes : 0;
      const pad = retention.logBytes + overlap - (secret.length - offset) - end.length;
      writeFileSync(publish ? pending : path, prefix + secret + 'x'.repeat(pad) + end, { mode: 0o600 });
      if (publish) {
        publishProviderLog(run, prompt);
        assert.equal(existsSync(pending), false);
        assert.equal((statSync(path).mode & 0o777), 0o600);
        const stored = readFileSync(path, 'utf8');
        assert.equal(forbidden.test(stored), false, `${name} in published file`);
        assert.equal(stored.includes(prompt), false);
        assert.equal(stored.endsWith(nextLine), true);
      }
      const response = await api(`/log?run=${run}`);
      assert.equal(response.status, 200);
      const { text, truncated } = await response.json();
      assert.equal(forbidden.test(text), false, `${name} in API response`);
      assert.equal(text.endsWith(nextLine), true);
      assert.equal(truncated, true);
      assert.ok(Buffer.byteLength(text) <= retention.logBytes);
      if (publish) assert.equal(text.includes(prompt), false);
    }
  }
});

test('agy log omits oversized, undecodable and previously cut input and keeps serving', async t => {
  isolate(t);
  mkdirSync(statePath(''), { recursive: true });
  const { api } = await historyApi(t);
  const omission = 'Switchboard: provider log omitted because it could not be safely redacted\n';
  const legacy = statePath('agy-r_legacy.log');
  writeFileSync(legacy, 'Switchboard: earlier provider log omitted\nlegacy secret suffix\n');

  for (const [name, contents] of [
    ['oversized', 'ordinary heading\n'],
    ['invalid', Buffer.from([0xff, 0xfe, 0x0a])],
  ]) {
    for (const publish of [false, true]) {
      const run = `r_${name}-${publish ? 'published' : 'raw'}`;
      const path = statePath(`agy-${run}.log`);
      const input = publish ? statePath(`agy-${run}.pending.log`) : path;
      writeFileSync(input, contents, { mode: 0o600 });
      if (name === 'oversized') truncateSync(input, 16 * 1024 ** 2 + 1);
      if (publish) {
        publishProviderLog(run, 'fixture prompt');
        assert.equal(readFileSync(path, 'utf8'), omission);
      }
      const response = await api(`/log?run=${run}`);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.text === omission, true, `${name} (${publish ? 'published' : 'raw'})`);
      assert.equal(body.truncated, true);
    }
  }
  assert.deepEqual(await (await api('/log?run=r_legacy')).json(), { text: omission, truncated: true });

  const healthy = statePath('agy-r_healthy.log');
  writeFileSync(healthy, 'a fresh log\n');
  symlinkSync(healthy, statePath('agy-r_symlink.log'));
  assert.equal((await api('/log?run=r_symlink')).status, 404);
  assert.deepEqual(await (await api('/log?run=r_healthy')).json(), { text: 'a fresh log\n', truncated: false });
});

async function recoveryServer(t, accounts) {
  const root = isolate(t);
  process.env.XDG_CONFIG_HOME = join(root, 'home', '.config');
  saveConfig({ version: 1, accounts, classes: [] });
  const { server, connectKey } = createUiServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/';
  const access = await uiHeaders(url, connectKey);
  const requestApi = (endpoint, body, cookie = access.Cookie) => fetch(url + endpoint, {
    method: body ? 'POST' : 'GET',
    headers: { ...access, Cookie: cookie, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const { revision } = await (await requestApi('config')).json();
  return { root, requestApi, revision };
}

test('loopback Claude refusal state tracks run preflights independently from doctor', async t => {
  const account = { id: 'billing', provider: 'claude', home: '~/usage-demo',
    bin: fileURLToPath(new URL('./fake-cli/claude', import.meta.url)) };
  const { root, requestApi } = await recoveryServer(t, [account]);
  const home = join(root, 'home', 'usage-demo');
  mkdirSync(home, { recursive: true });
  const setting = join(home, 'usage-recovery');
  writeFileSync(setting, 'unverified');
  saveConfig({ version: 1, accounts: [account], classes: [
    { name: 'coding', routes: [{ account: account.id, model: 'haiku', effort: 'low' }] },
  ] });
  const read = async () => (await (await requestApi('claude-refusals')).json()).accounts;
  const run = () => runClass('coding', { platform: 'cli', cwd: root, prompt: 'Reply with ok' });
  assert.equal((await requestApi('claude-refusals', undefined, 'invalid')).status, 401);
  assert.deepEqual(await read(), []);

  const refused = await run();
  assert.equal(refused.log.attempts[0].claudeRefusalKind, 'unreadable');
  const [first] = await read();
  assert.equal(first.runRefusal.kind, 'unreadable');
  assert.equal(first.runRefusal.skipped, 1);
  assert.equal(first.runRefusal.diagnostic, refused.log.attempts[0].claudeUsageDiagnostic);
  assert.doesNotMatch(JSON.stringify(first), /fixture\.invalid/);
  writeFileSync(setting, 'paid');
  await run();
  const [second] = await read();
  assert.equal(second.runRefusal.kind, 'overage_on');
  assert.equal(second.runRefusal.firstAt, first.runRefusal.firstAt);
  assert.equal(second.runRefusal.skipped, 2);
  assert.match(second.runRefusal.diagnostic, /"is_enabled":true/);

  writeFileSync(setting, '88');
  const { revision } = await (await requestApi('config')).json();
  const { accounts } = await (await requestApi('account-check', { account: account.id, revision })).json();
  assert.equal(accounts[0].usable, true);
  assert.deepEqual(await read(), [second]);

  assert.equal((await run()).log.attempts[0].outcome, 'ok');
  const [cleared] = await read();
  assert.equal(cleared.runRefusal, undefined);
  assert.ok(cleared.lastAt >= second.lastAt);
});

test('loopback Accounts and Runs retain safe project setting evidence from the affected attempt', async t => {
  const account = { id: 'project-fixture', provider: 'claude', home: '~/account',
    bin: fileURLToPath(new URL('./fake-cli/claude', import.meta.url)) };
  const { root, requestApi } = await recoveryServer(t, [account]);
  const work = join(root, 'workspace');
  const home = join(root, 'home');
  mkdirSync(join(home, 'account'), { recursive: true });
  mkdirSync(join(work, '.claude'), { recursive: true });
  mkdirSync(join(home, '.claude'));
  saveConfig({ version: 1, accounts: [account], classes: [
    { name: 'coding', routes: [{ account: account.id, model: 'haiku', effort: 'low' }] },
  ] });
  writeFileSync(join(work, '.claude', 'settings.local.json'), '{"mcpServers":{"private-fixture-command":{}}}');
  writeFileSync(join(home, '.claude', 'settings.json'), '{"hooks":{}}');
  const run = cwd => runClass('coding', { platform: 'cli', cwd, prompt: 'Reply with ok' });
  const accountState = async () => (await (await requestApi('claude-refusals')).json()).accounts[0]?.runRefusal;
  const history = async id => (await (await requestApi('runs')).json()).find(row => row.run === id).attempts[0];

  const project = (await run(work)).log;
  const projectEvidence = { source: 'project', key: 'mcpServers', path: '.claude/settings.local.json' };
  assert.deepEqual((await accountState()).settings, projectEvidence);
  assert.deepEqual((await history(project.run)).claudeSettingsRefusal, projectEvidence);
  assert.doesNotMatch(JSON.stringify(await history(project.run)), /private-fixture-command/);
  const homeProject = (await run(home)).log;
  assert.deepEqual((await history(homeProject.run)).claudeSettingsRefusal,
    { source: 'project', key: 'hooks', path: '.claude/settings.json' });

  const { revision } = await (await requestApi('config')).json();
  const { accounts } = await (await requestApi('account-check', { account: account.id, revision })).json();
  assert.equal(accounts[0].usable, true);
  assert.equal((await accountState()).settings.key, 'hooks');
  rmSync(join(work, '.claude', 'settings.local.json'));
  assert.equal((await run(work)).log.outcome, 'ok');
  assert.equal(await accountState(), undefined);
  assert.deepEqual((await history(project.run)).claudeSettingsRefusal, projectEvidence);
});

test('Claude account cards show checked launcher paths or fall back to the saved directory', async t => {
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  const profiles = [
    ['primary', 'studio-signed-out'],
    ['secondary', 'lab-signed-out'],
    ['shadowed', 'shadowed-signed-out'],
    ['claude-lab-signed-out', 'missing-signed-out'],
    ['different', 'different-signed-out'],
  ];
  const { root, requestApi } = await recoveryServer(t, profiles.map(([id, profile]) => ({
    id, provider: 'claude', home: join('~', '.claude-' + profile),
  })));
  const bin = join(root, 'home', "operator's bin");
  const earlierBin = join(root, 'earlier-bin');
  const checkout = join(root, 'checkout');
  const checkoutBin = join(checkout, 'bin');
  const checkoutCwd = join(checkout, 'src');
  for (const dir of [bin, earlierBin, checkoutBin, checkoutCwd]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(checkout, '.git'), 'fixture checkout');
  process.chdir(checkoutCwd);
  process.env.PATH = [checkoutBin, earlierBin, bin, process.env.PATH].join(delimiter);
  for (const [dir, name, target] of [
    [bin, 'studio-signed-out', 'studio-signed-out'],
    [bin, 'lab-signed-out', 'lab-signed-out'],
    [checkoutBin, 'lab-signed-out', 'studio-signed-out'],
    [bin, 'shadowed-signed-out', 'shadowed-signed-out'],
    [earlierBin, 'shadowed-signed-out', 'studio-signed-out'],
    [bin, 'different-signed-out', 'studio-signed-out'],
  ]) {
    writeFileSync(join(dir, `claude-${name}`),
      `#!/bin/sh\nCLAUDE_CONFIG_DIR="$HOME/.claude-${target}" exec claude "$@"\n`, { mode: 0o700 });
  }

  const { config } = await (await requestApi('config')).json();
  const report = await (await requestApi('doctor')).json();
  const { accounts } = report;
  const quotedBin = join(root, 'home', `operator'"'"'s bin`);
  assert.deepEqual(accounts.map(({ signIn }) => signIn.command), [
    `'${quotedBin}/claude-studio-signed-out'`,
    `'${quotedBin}/claude-lab-signed-out'`,
    'CLAUDE_CONFIG_DIR="$HOME/.claude-shadowed-signed-out" claude',
    'CLAUDE_CONFIG_DIR="$HOME/.claude-missing-signed-out" claude',
    'CLAUDE_CONFIG_DIR="$HOME/.claude-different-signed-out" claude',
  ]);
  const { evaluate } = loadUi({ globals: { extra: { config, report } } });
  evaluate('saved = config; draft = structuredClone(config); doctorReport = report');
  const text = node => typeof node === 'string' ? node : node.children.map(text).join('');
  for (const [index, { id, signIn }] of accounts.entries()) {
    const card = evaluate(`accountCard(draft.accounts[${index}], ${index})`);
    const recovery = card.children.find(node => node?.className === 'account-recovery');
    assert.ok(recovery, 'the signed-out account shows recovery instructions');
    const steps = recovery.children.find(node => node?.className === 'refusal-steps');
    if (index < 2) {
      assert.ok(steps, 'recognized launchers show an ordered list');
      assert.equal(steps.tag, 'ol');
      assert.deepEqual(steps.children.map(step => text(step.children[0])), [
        `Open Terminal and run ${signIn.command}.`,
        'Enter /login and choose that subscription, then click Check again.',
      ]);
      assert.doesNotMatch(text(recovery), /CLAUDE_CONFIG_DIR|\/status|auth status/);
    } else {
      assert.equal(steps, undefined);
      const command = recovery.children.find(node => node?.className === 'sign-in-command');
      assert.equal(text(command.children.find(node => node?.tag === 'pre')), signIn.command);
      assert.match(text(recovery), /In Claude, enter \/login and choose your subscription\. Keep Extra Usage off\./);
    }
    const actions = card.children.find(node => node?.className === 'row account-actions');
    const retry = actions.children.find(node => node.getAttribute('aria-label') === `Check again for ${id}`);
    assert.equal(retry.getAttribute('aria-disabled'), 'false');
  }
});

test('saved account checks return provider-specific sign-in instructions and keep setup, API-key and error states distinct', async t => {
  const accounts = [
    { id: 'claude', provider: 'claude', home: '~/.config/claude-signed-out' },
    { id: 'codex', provider: 'codex', home: '~/codex-signed-out' },
    { id: 'agy', provider: 'agy', home: 'agy-signed-out' },
    { id: 'go', provider: 'opencode-go', home: '~/go-from-store' },
    { id: 'other', provider: 'codex', home: '~/api-key' },
    { id: 'broken', provider: 'claude', home: '~/broken', bin: '/missing/claude' },
    { id: 'setup', provider: 'agy', home: '~/agy-available' },
  ];
  const { root, requestApi, revision } = await recoveryServer(t, accounts);
  fakeAgySignIn(join(root, 'home', 'agy-available'));
  const { accounts: checked } = await (await requestApi('doctor')).json();
  assert.deepEqual(checked.slice(0, 4).map(({ signIn }) => signIn.reason + ' ' + signIn.folder + '.'), [
    'No Claude Code sign-in in ~/.config/claude-signed-out.',
    'No ChatGPT sign-in in ~/codex-signed-out.',
    'No Antigravity sign-in in ~/.config/switchboard/agy-signed-out.',
    'No OpenCode Go sign-in in ~/go-from-store.',
  ]);
  assert.deepEqual(checked.slice(0, 3).map(({ signIn }) => signIn.command), [
    'CLAUDE_CONFIG_DIR="$HOME/.config/claude-signed-out" claude',
    'CODEX_HOME="$HOME/codex-signed-out" codex login',
    'HOME="$HOME/.config/switchboard/agy-signed-out" agy',
  ]);
  assert.equal(checked[3].signIn.command.split('\n').length, 3);
  assert.match(checked[3].signIn.command, /^go_account="\$HOME\/go-from-store"/);
  assert.equal(checked[3].reuse, undefined);
  assert.match(checked[4].reason, /API key detected/);
  assert.equal(checked[4].signIn, undefined);
  assert.equal(checked[5].signIn, undefined);
  assert.match(checked[5].reason, /cannot start CLI/);
  assert.equal(checked[6].subscription, true);
  assert.equal(checked[6].usable, false);
  assert.equal(checked[6].reason, 'agy risk not accepted');

  const recheck = await requestApi('account-check', { account: 'go', revision });
  assert.equal(recheck.status, 200);
  assert.deepEqual((await recheck.json()).accounts.map(row => row.id), ['go']);
  assert.equal((await requestApi('account-check', { account: 'go', revision: 'stale' })).status, 409);
  assert.equal((await requestApi('account-check', { account: 'unsaved', revision })).status, 404);
});

test('confirmed Go reuse copies exactly one entry with private permissions and rejects stale or mismatched destinations', async t => {
  stubGoUsageFetch(t);
  const go = { id: 'go', provider: 'opencode-go', home: '~/.config/go-from-store', overageOffConfirmed: true };
  const { root, requestApi, revision } = await recoveryServer(t, [
    go, { ...go, id: 'alias' }, { ...go, id: 'new', home: '~/go-signed-out' }, { ...go, id: 'linked', home: '~/go-linked-signed-out' },
  ]);
  const h = join(root, 'home');
  const source = join(h, '.local/share/opencode/auth.json');
  const destination = join(h, '.config/go-from-store/data/opencode/auth.json');
  const newDestination = join(h, 'go-signed-out/data/opencode/auth.json');
  const entry = { type: 'api', key: 'synthetic-go-key' };
  const other = { type: 'oauth', access: 'synthetic-other-key', refresh: 'synthetic-refresh', expires: 1 };
  const original = { 'opencode-go': entry, other };
  const existing = { another: { type: 'api', key: 'synthetic-dest-key' } };
  for (const parent of [join(h, '.local/share/opencode'), join(h, '.config/go-from-store/data/opencode'), join(h, 'go-linked-signed-out')]) {
    mkdirSync(parent, { recursive: true });
  }
  symlinkSync(join(h, '.local/share'), join(h, 'go-linked-signed-out/data'));
  // A discovery result should also expose the offer for a matched, configured folder.
  for (const dir of ['config', 'cache', 'state']) mkdirSync(join(h, '.config/go-from-store', dir));
  writeFileSync(source, JSON.stringify(original), { mode: 0o640 });
  writeFileSync(destination, JSON.stringify(existing), { mode: 0o644 });
  const check = async (account = 'go') => {
    const response = await requestApi('account-check', { account, revision });
    assert.equal(response.status, 200);
    const raw = await response.text();
    assert.doesNotMatch(raw, /synthetic-(?:go|other|refresh|dest|changed)-/);
    return JSON.parse(raw).accounts[0];
  };
  const offer = (await check()).reuse;
  assert.equal(offer.from, '~/.local/share/opencode/auth.json');
  assert.equal(offer.to, '~/.config/go-from-store/data/opencode/auth.json');
  assert.equal((await check('linked')).reuse, undefined);

  const found = await requestApi('discover', { accounts: [go] });
  assert.equal(found.status, 200);
  const discovered = await found.text();
  assert.doesNotMatch(discovered, /synthetic-/);
  assert.deepEqual(JSON.parse(discovered).find(row => row.configuredAs === 'go').reuse, offer);

  const copy = (data, authorization) => requestApi('account-sign-in', { account: 'go', revision, proof: offer.proof, ...data }, authorization);
  assert.equal((await copy({ confirmed: true }, '')).status, 401);
  assert.equal((await copy({ confirmed: false })).status, 400);
  assert.equal((await copy({ confirmed: true, revision: 'stale' })).status, 409);
  assert.equal((await copy({ confirmed: true, proof: 'unissued' })).status, 409);
  assert.equal((await copy({ confirmed: true, account: 'alias' })).status, 409);
  assert.deepEqual(JSON.parse(readFileSync(destination, 'utf8')), existing);

  writeFileSync(source, JSON.stringify({ ...original, 'opencode-go': { ...entry, key: 'synthetic-changed-key' } }));
  const stale = await copy({ confirmed: true });
  assert.equal(stale.status, 409);
  assert.doesNotMatch(await stale.text(), /synthetic-/);
  writeFileSync(source, JSON.stringify(original));
  const own = { ...existing, 'opencode-go': { ...entry, key: 'synthetic-dest-key' } };
  writeFileSync(destination, JSON.stringify(own));
  assert.equal((await copy({ confirmed: true })).status, 409);
  assert.deepEqual(JSON.parse(readFileSync(destination, 'utf8')), own);
  assert.equal((await check()).reuse, undefined);

  writeFileSync(destination, JSON.stringify(existing));
  const results = await Promise.all([copy({ confirmed: true }), copy({ confirmed: true })]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  assert.deepEqual(await results.find(response => response.ok).json(), { copied: true });
  assert.deepEqual(JSON.parse(readFileSync(destination, 'utf8')), { ...existing, 'opencode-go': entry });
  assert.equal(statSync(destination).mode & 0o777, 0o600);
  assert.equal(readFileSync(source, 'utf8'), JSON.stringify(original));
  assert.equal(statSync(source).mode & 0o777, 0o640);
  assert.equal((await check()).usable, true);

  const fresh = (await check('new')).reuse;
  assert.equal(existsSync(newDestination), false);
  assert.equal((await copy({ account: 'new', confirmed: true, proof: fresh.proof })).status, 200);
  assert.deepEqual(JSON.parse(readFileSync(newDestination, 'utf8')), { 'opencode-go': entry });
  assert.equal(statSync(newDestination).mode & 0o777, 0o600);
  assert.doesNotMatch(await (await requestApi('runs')).text(), /synthetic-/);
});

async function freePort() {
  const probe = createNetServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function probePortFree(port) {
  const probe = createNetServer();
  return new Promise((resolve, reject) => {
    probe.once('error', error => {
      if (error.code === 'EADDRINUSE') resolve(false);
      else reject(error);
    });
    probe.listen(port, '127.0.0.1', () => {
      probe.close(error => (error ? reject(error) : resolve(true)));
    });
  });
}

async function launchUiCli(t, args, cwd) {
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const child = spawn(process.execPath, [cli, 'ui', ...args], {
    cwd, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit').catch(() => {});
  let stdout = '';
  let stderr = '';
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await exited;
    }
  };
  t.after(stop);
  const line = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for switchboard ui output. stdout=${stdout} stderr=${stderr}`));
    }, 10_000);
    timer.unref();
    const onStdout = chunk => {
      stdout += chunk.toString('utf8');
      const newline = stdout.indexOf('\n');
      if (newline !== -1) {
        cleanup();
        child.stdout.resume();
        child.stderr.resume();
        resolve(stdout.slice(0, newline).trim());
      }
    };
    const onStderr = chunk => {
      stderr += chunk.toString('utf8');
    };
    const onExit = (code, signal) => {
      cleanup();
      reject(new Error(`switchboard ui exited early (${code ?? signal}): ${stderr}`));
    };
    const onError = error => {
      cleanup();
      reject(error);
    };
    function cleanup() {
      clearTimeout(timer);
      child.stdout.off('data', onStdout);
      child.stderr.off('data', onStderr);
      child.off('exit', onExit);
      child.off('error', onError);
    }
    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    child.once('exit', onExit);
    child.once('error', onError);
  });
  return { child, line, stop };
}

const runUiCli = (args, env = process.env) => promisify(execFile)(process.execPath, [
  fileURLToPath(new URL('../dist/cli.js', import.meta.url)), 'ui', ...args,
], { env, timeout: 10_000 });

test('switchboard ui reconnects to the same listener and the browser cookie survives stop and restart', async t => {
  const root = isolate(t);
  const port = await freePort();
  const args = ['--port', String(port)];
  const origin = `http://127.0.0.1:${port}`;
  const first = await launchUiCli(t, args);
  const link = new URL(first.line);
  assert.equal(link.origin, origin);
  assert.equal(link.pathname, '/connect');
  assert.equal(link.search, '');
  assert.match(link.hash, /^#[0-9a-f]{64}$/);
  const stateFile = join(statePath('ui'), `${port}.json`);
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);
  assert.equal(statSync(statePath('ui')).mode & 0o777, 0o700);

  const { stdout } = await runUiCli(args);
  assert.equal(stdout.trim(), first.line);
  const access = await uiHeaders(origin, new URL(stdout.trim()).hash.slice(1));
  assert.equal((await fetch(origin, { headers: access })).status, 200);
  assert.equal((await fetch(origin)).status, 401);

  await assert.rejects(runUiCli(['--stop', ...args], {
    ...process.env, XDG_STATE_HOME: join(root, 'another-state'),
  }), /No Switchboard settings server/);
  assert.equal(first.child.exitCode, null);
  assert.equal((await fetch(origin + '/api/config', { headers: access })).status, 200);

  const stopped = once(first.child, 'exit');
  await runUiCli(['--stop', ...args]);
  assert.deepEqual(await stopped, [0, null]);
  assert.equal(await probePortFree(port), true);

  chmodSync(stateFile, 0o644);
  await assert.rejects(runUiCli(args), /regular 0600 state file/);
  chmodSync(stateFile, 0o600);
  const second = await launchUiCli(t, [`--port=${port}`]);
  assert.equal(second.line, first.line);
  assert.equal((await fetch(origin, { headers: access })).status, 200);
  assert.equal((await fetch(origin + '/api/config', { headers: access })).status, 200);
  const stoppedAgain = once(second.child, 'exit');
  await runUiCli([`--port=${port}`, '--stop']);
  assert.deepEqual(await stoppedAgain, [0, null]);
});

test('switchboard ui uses the fixed default port across restarts', async t => {
  isolate(t);
  assert.equal(defaultUiPort, 24719);
  if (await probePortFree(defaultUiPort)) {
    const first = await launchUiCli(t, []);
    assert.equal(new URL(first.line).origin, `http://127.0.0.1:${defaultUiPort}`);
    const stopped = once(first.child, 'exit');
    await runUiCli(['--stop']);
    assert.deepEqual(await stopped, [0, null]);
    const second = await launchUiCli(t, []);
    assert.equal(second.line, first.line);
    await second.stop();
  } else {
    await assert.rejects(runUiCli([]), { message: new RegExp(`Port ${defaultUiPort} is already in use.*--port`) });
  }
});

test('switchboard ui refuses to reconnect to or stop an unrelated listener', async t => {
  isolate(t);
  const port = await freePort();
  const args = ['--port', String(port)];
  const first = await launchUiCli(t, args);
  const stopped = once(first.child, 'exit');
  await runUiCli(['--stop', ...args]);
  await stopped;

  const requests = [];
  const other = createServer((req, res) => {
    requests.push([req.url, req.headers.authorization]);
    res.writeHead(204, { 'Switchboard-Instance': 'a'.repeat(64), 'Switchboard-Proof': 'b'.repeat(64) }).end();
  });
  other.listen(port, '127.0.0.1');
  await once(other, 'listening');
  t.after(() => new Promise(resolve => other.close(resolve)));

  await assert.rejects(runUiCli(args), { message: /Port \d+ is already in use.*--port/ });
  await assert.rejects(runUiCli(['--stop', ...args]), /No Switchboard settings server/);
  assert.equal(other.listening, true);
  assert.equal(requests.length, 2);
  for (const [path, authorization] of requests) {
    assert.equal(path, '/api/ui-instance');
    assert.match(authorization, /^Switchboard [0-9a-f]{64}\.[0-9a-f]{64}$/);
    assert.ok(!authorization.includes(new URL(first.line).hash.slice(1)));
  }
  assert.notEqual(requests[0][1], requests[1][1]);
  for (const badPort of [0, -1, 65536, 3000.5, Number.NaN]) {
    await assert.rejects(() => startUi({ port: badPort }), /Invalid port/);
  }
});

test('switchboard ui rejects invalid --port values and unexpected arguments', t => {
  isolate(t);
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  for (const args of [
    ['--port'],
    ['--port='],
    ['--port', '0'],
    ['--port', '-1'],
    ['--port', '65536'],
    ['--port', 'abc'],
    ['--port', '3000.5'],
    ['--port', '08080'],
    ['--port=99999'],
  ]) {
    const result = spawnSync(process.execPath, [cli, 'ui', ...args], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 1, `expected exit 1 for ${args.join(' ')}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Invalid --port value/);
  }
  for (const args of [['--unknown'], ['--stop', '--stop'], ['24719'], ['--port', '24719', 'extra']]) {
    const result = spawnSync(process.execPath, [cli, 'ui', ...args], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 1, `expected exit 1 for ${args.join(' ')}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /switchboard ui \[--port N\]/);
  }
});

function findNodes(root, predicate, found = []) {
  if (!root || typeof root === 'string') return found;
  if (predicate(root)) found.push(root);
  for (const child of root.children ?? []) findNodes(child, predicate, found);
  return found;
}

function hasClass(node, name) {
  return Boolean(node?.classList?.contains(name) || String(node?.className ?? '').split(/\s+/).includes(name));
}

function connectUiHarness(t, { hostsResponse, doctorWarnings, narrow = false, clipboardReject = false,
  signInsFetch, gatewayAppsFetch, classToolsFetch, browserOpen, extra = {}, mockClock = true } = {}) {
  if (mockClock) t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.parse('2026-11-30T20:00:00Z') });
  const copied = [];
  const selectedNodes = [];
  const timeouts = new Set();
  const intervals = new Set();
  let hostsCallCount = 0;
  let hostsHandler = hostsResponse ?? (() => ({
    binaries: {
      switchboard: { path: '/opt/bin/switchboard', onPath: true },
      switchboardClaude: { path: '/opt/bin/switchboard-claude', onPath: true },
    },
    path: "/opt/bin:/tmp/it's/bin",
    classes: ['review', 'coding', 'fast'],
    hosts: hostDefinitions.map(host => ({
      ...host,
      status: host.id === 'openbot'
        ? { state: 'connected', entryName: '<img src=x onerror=1>' }
        : host.id === 'multica'
          ? { state: 'used', lastUsed: '2026-11-30T19:00:00.000Z' }
          : host.id === 'orca-chat'
            ? { state: 'not-detected' }
            : { state: 'cant-check' },
    })),
  }));

  const ui = loadUi({
    timers: {
      setTimeout: (...args) => {
        const timer = setTimeout(...args);
        timeouts.add(timer);
        return timer;
      },
      setInterval: (...args) => {
        const timer = setInterval(...args);
        intervals.add(timer);
        return timer;
      },
    },
    fetch: async (url, options) => {
      if (url.startsWith('/api/mcp-auth') && signInsFetch) return signInsFetch(url, options);
      if (url.startsWith('/api/gateway-apps') && gatewayAppsFetch) return gatewayAppsFetch(url, options);
      if (['/api/config', '/api/class-tools'].includes(url) && classToolsFetch) return classToolsFetch(url, options);
      if (url === '/api/hosts') {
        hostsCallCount++;
        const res = await hostsHandler(hostsCallCount);
        const status = res?.status ?? 200;
        const body = res?.body ?? res;
        return { ok: status >= 200 && status < 300, status, json: async () => body };
      }
      const payloads = {
        '/api/config': { revision: 'r1', config: { accounts: [], classes: [{ name: 'coding', routes: [] }] } },
        '/api/doctor': { revision: 'r1', accounts: [], hostBuildWarnings: doctorWarnings },
        '/api/runs': [],
        '/api/templates': [],
        '/api/cli-versions': { tools: [], checkedAt: '2026-11-30T20:00:00.000Z' },
        '/api/usage': { revision: 'r1', accounts: [] },
        '/api/mcp-auth': { supported: false, probing: false, full: false, servers: [] },
        '/api/gateway-apps': { servers: [] },
        '/api/class-tools': { oauthSupported: false, catalog: [], classes: [] },
      };
      return { ok: true, status: 200, json: async () => payloads[url] ?? {} };
    },
    globals: {
      document: {
        createRange: () => {
          let target;
          return {
            selectNodeContents(node) { target = node; },
            get target() { return target; },
          };
        },
      },
      window: {
        open: browserOpen,
        getSelection: () => ({
          removeAllRanges() {},
          addRange(range) { selectedNodes.push(range.target); },
        }),
      },
      extra: {
        navigator: {
          clipboard: {
            writeText: async text => {
              if (clipboardReject) throw new Error('denied');
              copied.push(text);
            },
          },
        },
        matchMedia: query => ({ matches: narrow && query === '(max-width:640px)' }),
        ...extra,
      },
    },
  });

  t.after(() => {
    ui.evaluate('signIns.close(); clearTimeout(toastTimer);');
    for (const timer of timeouts) clearTimeout(timer);
    for (const timer of intervals) clearInterval(timer);
  });
  ui.byId('tab-classes').setAttribute('data-tab', 'classes');
  ui.evaluate('setupPage = () => el("div"); checkRoutes = () => {}; updateRouteCard = () => {};');
  return {
    ...ui,
    copied,
    selectedNodes,
    setHostsHandler: next => { hostsHandler = next; },
    hostsCalls: () => hostsCallCount,
    flush: () => new Promise(resolve => setImmediate(resolve)),
  };
}

test('Connect apps renders ordered hosts, substitutes tokens, escapes quotes, and avoids innerHTML', async t => {
  const ui = connectUiHarness(t);
  await ui.evaluate('connect()');

  ui.byId('connect-button').dispatch('click');
  await ui.flush();

  const panel = ui.byId('panel');
  assert.ok(hasClass(panel.children[0], 'insights'));
  assert.ok(hasClass(panel.children[0], 'connect-page'));
  assert.equal(ui.byId('connect-button').getAttribute('aria-pressed'), 'true');
  assert.equal(panel.getAttribute('role'), 'region');
  assert.equal(panel.getAttribute('aria-labelledby'), 'connect-heading');
  assert.equal(ui.document.activeElement?.id, 'connect-heading');

  const hostButtons = ['openbot', 'multica', 'orca-chat', 'orca-scm'].map(id => ui.byId(`host-select-${id}`));
  assert.deepEqual(hostButtons.map(btn => nodeText(btn.children[0])), [
    'OpenBot', 'Multica', 'Orca chat', 'Orca Source Control AI',
  ]);
  assert.equal(hostButtons[0].getAttribute('aria-current'), 'true');

  // Entry name with HTML markup renders as plain text, with zero <img> elements created.
  assert.equal(findNodes(panel, node => node.tag === 'img').length, 0);
  assert.ok(nodeText(panel).includes('<img src=x onerror=1>'));

  // Copying OpenBot Command copies binaries.switchboard.path and shows toast.
  const copyCommandBtn = findNodes(panel, node => node.tag === 'button' && node.getAttribute('aria-label') === 'Copy Command')[0];
  assert.ok(copyCommandBtn);
  copyCommandBtn.dispatch('click');
  await ui.flush();
  assert.equal(ui.copied.at(-1), '/opt/bin/switchboard');
  assert.equal(nodeText(ui.byId('toast')), 'Command copied.');

  // No page-level #host-class selector, and OpenBot has no class chooser.
  assert.equal(findNodes(panel, node => node.id === 'host-class').length, 0);
  assert.equal(findNodes(panel, node => node.tag === 'select').length, 0);

  // Per-step class chooser defaults to coding; switching to fast updates Orca SCM, Orca chat, and Multica commands.
  ui.byId('host-select-orca-scm').dispatch('click');
  assert.ok(nodeText(panel).includes('Not verified'));
  assert.ok(nodeText(panel).includes("Can't check"));
  const scmSelect = findNodes(panel, node => node.tag === 'select')[0];
  assert.ok(scmSelect);
  assert.ok(scmSelect.children.find(opt => opt.attrs.value === 'coding')?.attrs.selected === '');
  scmSelect.dispatch('change', { target: { value: 'fast' } });
  assert.equal(nodeText(ui.byId('announcer')), 'Commands now use fast.');
  const scmCopyBtn = findNodes(panel, node => node.tag === 'button' && node.getAttribute('aria-label') === 'Copy Custom command')[0];
  scmCopyBtn.dispatch('click');
  await ui.flush();
  assert.equal(ui.copied.at(-1), '/opt/bin/switchboard run fast -- {prompt}');

  // Orca chat script code-block copy escapes single quotes in PATH and uses .ln/.w wrapping.
  ui.byId('host-select-orca-chat').dispatch('click');
  const chatSelect = findNodes(panel, node => node.tag === 'select')[0];
  assert.ok(chatSelect.children.find(opt => opt.attrs.value === 'fast')?.attrs.selected === '');
  const pre = findNodes(panel, node => node.tag === 'pre')[0];
  const lineSpans = pre.children.filter(child => hasClass(child, 'ln'));
  assert.equal(lineSpans.length, 5);
  assert.ok(findNodes(pre, node => hasClass(node, 'w')).length > 0);

  const scriptCopyBtn = findNodes(panel, node => node.tag === 'button' && node.getAttribute('aria-label') === 'Copy step 2 script')[0];
  scriptCopyBtn.dispatch('click');
  await ui.flush();
  assert.match(ui.copied.at(-1), /export PATH='\/opt\/bin:\/tmp\/it'\\''s\/bin'/);
  assert.match(ui.copied.at(-1), /exec '\/opt\/bin\/switchboard' acp fast/);
  assert.doesNotMatch(ui.copied.at(-1), /\{\{/);

  // Multica shows the chooser only on step 3 and uses "Copy undo step N command" aria-label on undo.
  ui.byId('host-select-multica').dispatch('click');
  const multicaSelects = findNodes(panel, node => node.tag === 'select');
  assert.equal(multicaSelects.length, 1);
  assert.ok(multicaSelects[0].children.find(opt => opt.attrs.value === 'fast')?.attrs.selected === '');
  const undoCopyBtn = findNodes(panel, node => node.tag === 'button' && node.getAttribute('aria-label') === 'Copy undo step 1 command')[0];
  assert.ok(undoCopyBtn);
});

test('settings shows doctor build warnings and clears them when app status refreshes', async t => {
  const warning = 'OpenBot (PID 123) is running outdated Switchboard build 12345678. Current build is 87654321.';
  let hostBuildWarnings = [warning];
  const ui = connectUiHarness(t, {
    doctorWarnings: [warning],
    hostsResponse: () => ({
      hostBuildWarnings, binaries: { switchboard: { path: '/opt/bin/switchboard', onPath: true } },
      classes: ['coding'], hosts: hostDefinitions.map(host => ({ ...host, status: { state: 'not-detected' } })),
    }),
  });
  await ui.evaluate('connect()');
  const region = ui.byId('host-build-warnings');
  assert.equal(region.children.length, 1);
  assert.equal(region.children[0].getAttribute('role'), 'status');
  assert.ok(hasClass(region.children[0], 'banner') && hasClass(region.children[0], 'warn'));
  assert.equal(nodeText(region), warning);

  ui.byId('connect-button').dispatch('click');
  await ui.flush();
  hostBuildWarnings = [];
  ui.byId('refresh-hosts').dispatch('click');
  await ui.flush();
  assert.equal(region.children.length, 0);
});

test('Connect apps shows host tool failures and removes the warning after recovery', async t => {
  const optional = { name: 'posthog', cause: 'sign-in required', required: false,
    lastFailed: '2026-11-30T19:46:00Z', run: 'r_optional' };
  const required = { name: '<server-name>', cause: 'HTTP 403', required: true,
    lastFailed: 'invalid', run: 'r_required' };
  let statuses = { openbot: [optional], 'orca-chat': [{ ...optional, name: 'orca-tool' }] };
  const ui = connectUiHarness(t, {
    signInsFetch: async () => Response.json({ supported: true, probing: false, full: false, servers: [{
      resource: 'https://tools.example/mcp', host: 'tools.example', names: ['posthog'],
      hosts: ['acp'], status: 'needs-sign-in',
    }] }),
    hostsResponse: () => ({
      binaries: { switchboard: { path: '/opt/bin/switchboard', onPath: true } },
      path: '/opt/bin',
      classes: ['coding'],
      hosts: hostDefinitions.map(host => ({
        ...host, status: { state: 'not-detected', unavailableTools: statuses[host.id] },
      })),
    }),
  });
  await ui.evaluate('connect()');
  ui.byId('connect-button').dispatch('click');
  await ui.flush();

  const panel = ui.byId('panel');
  const rows = () => findNodes(panel, node => hasClass(node, 'htool'));
  const badges = id => findNodes(ui.byId('host-select-' + id), node => hasClass(node, 'badge'));
  assert.equal(rows().length, 1);
  assert.match(nodeText(rows()[0]), /posthog.*14 min ago.*sign-in required.*The route continued without it/);
  const time = findNodes(rows()[0], node => node.tag === 'time')[0];
  assert.equal(time.getAttribute('datetime'), optional.lastFailed);
  assert.match(time.getAttribute('title'), /^Last failed .*11:46 AM PST$/);
  assert.match(nodeText(panel), /Sign in under Sign-ins\s*, then start a new turn/);
  assert.match(nodeText(rows()[0]), /Sign in →/);
  assert.equal(badges('openbot')[0].getAttribute('title'), '1 tool unavailable');
  assert.ok(hasClass(badges('openbot')[0], 'warn'));
  assert.doesNotMatch(nodeText(panel), /Open run →|orca-tool/);
  findNodes(rows()[0], node => node.getAttribute('aria-label') === 'Find the sign-in for posthog')[0].dispatch('click');
  await ui.flush();
  assert.equal(nodeText(ui.document.activeElement), 'tools.example');
  ui.byId('host-select-openbot').dispatch('click');

  statuses.openbot = [optional, required];
  ui.byId('refresh-hosts').dispatch('click');
  await ui.flush();
  assert.equal(rows().length, 2);
  assert.match(nodeText(rows()[0]), /<server-name> Required.*The route could not start the turn/);
  assert.ok(hasClass(rows()[0], 'req'));
  assert.equal(findNodes(rows()[0], node => node.tag === 'time').length, 0);
  assert.equal(badges('openbot')[0].getAttribute('title'), '2 tools unavailable');
  assert.equal(hasClass(badges('openbot')[0], 'warn'), false);
  assert.match(nodeText(panel), /Reconnect in OpenBot → Marketplace → Apps/);

  statuses.openbot = [];
  ui.byId('refresh-hosts').dispatch('click');
  await ui.flush();
  assert.equal(rows().length, 0);
  assert.equal(badges('openbot').length, 0);
  assert.doesNotMatch(nodeText(panel), /Unavailable tools/);
  ui.byId('host-select-orca-chat').dispatch('click');
  assert.match(nodeText(rows()[0]), /orca-tool/);
  assert.match(nodeText(panel), /Sign in under Sign-ins\s*, then start a new turn/);
});

test('Connect apps drives the fixture OAuth flow and keeps its secrets out of the page', async t => {
  isolate(t);
  const fixture = await startOAuthMcpFixture({ revokeFail: true, closeConnections: true });
  t.after(fixture.close);
  const keys = new Map();
  const { server, connectKey } = createUiServer({ mcpAuth: { store: {
    async getKey(id) { return keys.get(id); },
    async setKey(id, key) { keys.set(id, key); },
    async deleteKey(id) { keys.delete(id); },
  } } });
  // End pooled HTTP connections with the response, before the fixture is torn down.
  server.maxRequestsPerSocket = 1;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(origin, connectKey);
  const api = (path, options) => fetch(origin + path, { ...options, headers: { ...options?.headers, ...headers } });
  await recordMcpServers([{ name: 'fixture', type: 'http', url: fixture.resource }], 'multica');
  for (let attempt = 0; attempt < 30; attempt++) {
    const { probing } = await (await api('/api/mcp-auth')).json();
    if (!probing) break;
    await new Promise(resolve => setTimeout(resolve, 15));
  }

  const opened = [], authorizations = [], storage = [], logs = [];
  let browserResponse;
  const ui = connectUiHarness(t, {
    mockClock: false,
    signInsFetch: async (path, options) => {
      const response = await api(path, options);
      if (path.endsWith('/sign-in') && response.ok) authorizations.push((await response.clone().json()).authorizeUrl);
      return response;
    },
    browserOpen: (...args) => { opened.push(args); browserResponse = fetch(args[0]); },
    extra: {
      localStorage: { getItem: () => null, setItem: (...values) => storage.push(values) },
      sessionStorage: { getItem: () => null, setItem: (...values) => storage.push(values) },
      console: { log: (...args) => logs.push(args), warn: (...args) => logs.push(args), error: (...args) => logs.push(args) },
    },
  });
  const panel = ui.byId('panel');
  const button = (label, root = panel) => findNodes(root, node => node.tag === 'button' && nodeText(node) === label)[0];
  const card = () => findNodes(panel, node => hasClass(node, 'reach'))[0];
  const settled = async predicate => {
    for (let tries = 0; tries < 500; tries++) {
      if (predicate()) return;
      await delay(10);
    }
    assert.fail('Expected sign-in UI state did not appear: ' + nodeText(panel));
  };
  const privateValuesAbsent = () => {
    const dom = JSON.stringify(findNodes(panel, () => true).map(node => [node.attrs, nodeText(node)]));
    for (const value of [...fixture.secrets, ...authorizations, ...authorizations.map(url => new URL(url).searchParams.get('state'))]) {
      assert.equal(dom.includes(value), false, 'OAuth material must stay out of the DOM');
      assert.equal(JSON.stringify([storage, logs]).includes(value), false, 'OAuth material must stay out of storage and console');
    }
  };
  await ui.evaluate('connect()');
  ui.byId('connect-button').dispatch('click');
  await ui.evaluate('signIns.load()');
  ui.byId('host-select-sign-ins').dispatch('click');
  await ui.evaluate('signIns.load()');
  button('Sign in').dispatch('click');
  await settled(card);
  assert.equal(opened.length, 0);
  assert.equal(ui.document.activeElement.tag, 'h3');
  assert.match(nodeText(card()).replaceAll(' ', ''), new RegExp(fixture.resource + '.*challenge_scope'));
  assert.match(nodeText(card()).replaceAll(' ', ''), new RegExp(fixture.issuer));
  privateValuesAbsent();
  card().dispatch('keydown', { key: 'Escape' });
  assert.equal(opened.length, 0);
  assert.equal(card(), undefined);
  assert.equal(ui.document.activeElement, button('Sign in'));

  button('Sign in').dispatch('click');
  await settled(card);
  button('Continue in browser ↗', card()).dispatch('click');
  assert.deepEqual(opened, [[authorizations[1], '_blank', 'noopener,noreferrer']]);
  assert.match(nodeText(panel), /Signing in….*0:00 \/ 10:00/);
  assert.equal(ui.document.activeElement, button('Stop waiting'));
  privateValuesAbsent();
  const callback = await browserResponse;
  assert.equal(callback.status, 200);
  assert.match(await callback.text(), /Signed in to/);
  await settled(() => button('Sign out'));
  assert.match(nodeText(panel), /Signed in.*granted_scope/);
  privateValuesAbsent();

  button('Sign out').dispatch('click');
  assert.match(nodeText(card()), /Used by.*Multica.*Runs of these classes and apps lose this server/);
  button('Sign out', card()).dispatch('click');
  await settled(() => button('Sign in'));
  assert.match(nodeText(panel), /Signed out\. The server didn't confirm it cancelled the old access/);
  assert.ok(fixture.requests.some(request => request.path === '/revoke'));
  privateValuesAbsent();
  await ui.evaluate('signIns.load()');
});

test('Connect apps handles probe, capacity, platform, reach and sign-in errors', async t => {
  const server = { resource: 'https://tools.example/mcp', host: 'tools.example', names: ['example'],
    hosts: ['multica', 'acp', 'switchboard'], status: 'needs-sign-in',
    usedBy: { classes: ['coding', 'review'], sets: ['Engineering'] } };
  let view, pending, failLoad = false, variable = 'NODE_TLS_REJECT_UNAUTHORIZED', reads = 0;
  let opened = 0;
  const ui = connectUiHarness(t, {
    narrow: true, browserOpen: () => opened++,
    signInsFetch: async path => {
      if (path.endsWith('/sign-in')) return Response.json({ error: 'unsafe_environment', variable }, { status: 400 });
      if (path.endsWith('/sign-out')) {
        server.scope = 'renewed_scope';
        return Response.json({ error: 'sign_out_conflict', status: 'signed-in', revoked: false }, { status: 409 });
      }
      reads++;
      if (!view) await new Promise(resolve => { pending = resolve; });
      return failLoad ? Response.json({ error: 'PRIVATE_UPSTREAM_TEXT' }, { status: 500 }) : Response.json(view);
    },
  });
  const panel = ui.byId('panel');
  const button = label => findNodes(panel, node => node.tag === 'button' && nodeText(node) === label)[0];
  await ui.evaluate('connect()');
  ui.byId('connect-button').dispatch('click');
  ui.byId('host-select-sign-ins').dispatch('click');
  assert.equal(findNodes(panel, node => hasClass(node, 'mcp-detail'))[0].getAttribute('aria-busy'), 'true');
  assert.equal(findNodes(panel, node => node.id === 'host-select-sign-ins')[0].getAttribute('aria-current'), 'true');
  view = { supported: true, probing: true, full: true, servers: [server, {
    resource: 'https://second.example/mcp', host: 'second.example', names: ['second'], hosts: ['cli'],
    status: 'sign-in-again', lastError: 'refresh_failed',
  }] };
  pending();
  await ui.evaluate('signIns.load()');
  assert.match(nodeText(panel), /Checking servers…/);
  assert.match(nodeText(panel), /The list is full/);
  assert.ok(button('Sign in again'));
  assert.equal(findNodes(panel, node => hasClass(node, 'pri') && node.tag === 'button').length, 1);
  const before = reads;
  view.probing = false;
  t.mock.timers.tick(2000);
  await ui.flush();
  assert.equal(reads, before + 1);
  assert.doesNotMatch(nodeText(panel), /Checking servers…/);

  button('Sign in').dispatch('click');
  await ui.flush();
  assert.match(nodeText(panel), /Switchboard won't connect while NODE_TLS_REJECT_UNAUTHORIZED is set in its environment/);
  assert.equal(opened, 0);
  variable = 'PRIVATE_UPSTREAM_TEXT';
  button('Sign in').dispatch('click');
  await ui.flush();
  assert.doesNotMatch(nodeText(panel), /PRIVATE_UPSTREAM_TEXT/);

  server.status = 'signed-in';
  server.issuer = 'https://login.example/common/v2.0';
  server.scope = 'https://tools.example/drive.readonly';
  await ui.evaluate('signIns.load(true)');
  assert.match(nodeText(panel), /Used by.*Multica.*OpenBot.*Classes.*coding.*review.*SET Engineering/);
  button('Sign out').dispatch('click');
  const card = findNodes(panel, node => hasClass(node, 'reach'))[0];
  assert.match(nodeText(card), /Used by.*Multica.*OpenBot.*Classes.*coding.*review.*SET Engineering/);
  const segments = findNodes(card, node => hasClass(node, 'url-piece')).map(nodeText);
  assert.ok(segments.includes('v2.0'));
  assert.ok(segments.includes('drive.readonly'));
  button('Cancel').dispatch('click');
  assert.equal(ui.document.activeElement, button('Sign out'));

  const beforeConflict = reads;
  button('Sign out').dispatch('click');
  button('Sign out', findNodes(panel, node => hasClass(node, 'reach'))[0]).dispatch('click');
  await ui.flush();
  assert.match(nodeText(panel), /A sign-in just finished\. Try signing out again\./);
  assert.match(nodeText(panel), /Signed in.*renewed_scope/);
  assert.equal(reads, beforeConflict + 1);

  view = { supported: false, probing: false, full: false, servers: [server] };
  await ui.evaluate('signIns.load(true)');
  assert.match(nodeText(panel), /Sign-ins work on macOS only for now/);
  assert.equal(findNodes(panel, node => hasClass(node, 'srv')).length, 0);
  view = { ...view, supported: true, servers: [] };
  await ui.evaluate('signIns.load(true)');
  assert.match(nodeText(panel), /No sign-ins yet/);
  failLoad = true;
  await ui.evaluate('signIns.load(true)');
  assert.match(nodeText(panel), /Couldn't load sign-ins/);
  assert.doesNotMatch(nodeText(panel), /PRIVATE_UPSTREAM_TEXT/);
  failLoad = false;
  button('Try again').dispatch('click');
  await ui.flush();
  assert.match(nodeText(panel), /No sign-ins yet/);
});

test('Connect apps waits on one server and expires the browser action', async t => {
  const makeServer = (host, status) => ({
    host, status, resource: 'https://' + host + '/mcp', names: [host], hosts: ['multica'],
  });
  const servers = [makeServer('first.example', 'needs-sign-in'), makeServer('second.example', 'needs-sign-in'),
    makeServer('signed.example', 'signed-in')];
  const opened = [];
  let preparations = 0;
  const ui = connectUiHarness(t, {
    browserOpen: (...args) => opened.push(args),
    signInsFetch: async (path, options) => {
      if (path.endsWith('/sign-in')) {
        preparations++;
        return Response.json({ ...JSON.parse(options.body), issuer: 'https://issuer.example',
          authorizeUrl: 'https://issuer.example/authorize?state=synthetic-test' });
      }
      return Response.json({ supported: true, probing: false, full: false, servers });
    },
  });
  const panel = ui.byId('panel');
  const buttons = label => findNodes(panel, node => node.tag === 'button' && nodeText(node) === label);
  await ui.evaluate('connect()');
  ui.byId('connect-button').dispatch('click');
  ui.byId('host-select-sign-ins').dispatch('click');
  await ui.evaluate('signIns.load()');
  buttons('Sign in')[0].dispatch('click');
  await ui.flush();
  buttons('Cancel')[0].dispatch('click');
  assert.equal(opened.length, 0);
  buttons('Sign in')[0].dispatch('click');
  await ui.flush();
  buttons('Continue in browser ↗')[0].dispatch('click');
  const blocked = buttons('Sign in')[0];
  assert.equal(blocked.getAttribute('aria-disabled'), 'true');
  assert.equal(blocked.getAttribute('title'), 'Finish or stop the sign-in for first.example first.');
  blocked.dispatch('click');
  assert.equal(preparations, 2);
  assert.notEqual(buttons('Sign out')[0].getAttribute('aria-disabled'), 'true');
  const reopen = buttons('Reopen sign-in tab')[0];
  reopen.dispatch('click');
  assert.deepEqual(opened[0], opened[1]);
  buttons('Stop waiting')[0].dispatch('click');
  assert.match(nodeText(panel), /Stopped waiting/);
  reopen.dispatch('click');
  assert.equal(opened.length, 2);

  buttons('Sign in')[0].dispatch('click');
  await ui.flush();
  buttons('Continue in browser ↗')[0].dispatch('click');
  t.mock.timers.tick(600_000);
  assert.match(nodeText(panel), /No sign-in finished within 10 minutes/);
  assert.equal(buttons('Reopen sign-in tab').length, 0);
  assert.equal(ui.document.activeElement.getAttribute('tabindex'), '-1');
});

test('Runs and Analytics render host tool failures within the recorded attempt', () => {
  const { evaluate } = loadUi();
  const run = { run: 'r_host_tools', class: 'coding', started: '2026-11-30T19:46:00Z',
    attempts: Array.from({ length: 2 }, () => ({ account: 'codex', provider: 'codex', model: 'codex-model' })) };
  for (const required of [false, true]) {
    const start = attempt => ({ type: 'attempt_start', attempt, ...run.attempts[attempt] });
    const events = [start(0), { type: 'attempt_end', attempt: 0, outcome: 'cap' }, start(1),
      { type: 'host_tool_unavailable', attempt: 1, name: 'posthog', cause: 'sign-in required', required },
      required ? { type: 'error', attempt: 1, message: 'The required server failed' }
        : { type: 'text', attempt: 1, text: 'Finished the task' }];
    const list = evaluate(`renderTimeline(${JSON.stringify(run)}, { events: ${JSON.stringify(events)} })`)
      .find(node => hasClass(node, 'tlist'));
    const steps = findNodes(list, node => hasClass(node, 'steps'));
    assert.equal(steps[0].children.length, 0);
    assert.equal(steps[1].children.length, 2);
    assert.match(nodeText(steps[1].children[0]), required
      ? /Required host tool failed posthog · sign-in required/
      : /Continued without posthog · sign-in required/);
    assert.ok(hasClass(steps[1].children[0].children[0], required ? 'err' : 'warn'));
    assert.match(nodeText(steps[1].children[1]), required ? /Provider error/ : /Finished the task/);

    const page = evaluate(`analyticsDetail = ${JSON.stringify({ run, events })}; analyticsRunPage()`);
    const timeline = findNodes(page, node => hasClass(node, 'insight-timeline'))[0];
    assert.match(nodeText(timeline.children[3]), required
      ? /Required host tool failed · posthog sign-in required · Codex could not start the turn/
      : /Host tool unavailable · posthog sign-in required · continued without it/);
  }
});

test('Connect apps handles copy failure fallback, edge states, and narrow-width focus flow', async t => {
  await t.test('copy failure selects value node and shows fallback toast', async st => {
    const copyFailUi = connectUiHarness(st, { clipboardReject: true });
    await copyFailUi.evaluate('connect()');
    copyFailUi.byId('connect-button').dispatch('click');
    await copyFailUi.flush();
    const cmdBtn = findNodes(copyFailUi.byId('panel'), node => node.getAttribute('aria-label') === 'Copy Command')[0];
    cmdBtn.dispatch('click');
    await copyFailUi.flush();
    assert.equal(copyFailUi.selectedNodes.length, 1);
    assert.ok(hasClass(copyFailUi.selectedNodes[0], 'val'));
    assert.equal(nodeText(copyFailUi.byId('toast')), "Couldn't copy. The text is selected, so press ⌘C or Ctrl+C.");
  });

  await t.test('first-load skeleton, error retry, no-classes banner, and off-PATH warnings', async st => {
    let resolveInitial;
    const edgeUi = connectUiHarness(st, {
      hostsResponse: () => new Promise(resolve => { resolveInitial = resolve; }),
    });
    await edgeUi.evaluate('connect()');
    edgeUi.byId('connect-button').dispatch('click');
    assert.ok(hasClass(edgeUi.byId('panel').children[0], 'insights'));
    assert.ok(hasClass(edgeUi.byId('panel').children[0], 'connect-page'));
    assert.equal(edgeUi.byId('refresh-hosts').getAttribute('aria-disabled'), 'true');
    assert.equal(nodeText(edgeUi.byId('refresh-hosts')), 'Refreshing…');
    assert.equal(findNodes(edgeUi.byId('panel'), node => node.id === 'host-class').length, 0);
    assert.equal(findNodes(edgeUi.byId('panel'), node => node.getAttribute('aria-busy') === 'true').length, 1);

    resolveInitial({ status: 500, body: { error: 'Server error' } });
    await edgeUi.flush();
    assert.ok(hasClass(edgeUi.byId('panel').children[0], 'insights'));
    assert.ok(hasClass(edgeUi.byId('panel').children[0], 'connect-page'));
    assert.ok(nodeText(edgeUi.byId('panel')).includes("Couldn't load setup steps. Server error"));
    assert.equal(findNodes(edgeUi.byId('panel'), node => node.id === 'refresh-hosts').length, 0);
    assert.ok(edgeUi.byId('retry-hosts'));

    edgeUi.setHostsHandler(() => ({
      binaries: {
        switchboard: { path: '/dev/dist/cli.js', onPath: false },
        switchboardClaude: { path: '/dev/dist/shim/claude.js', onPath: false },
      },
      path: '/usr/bin',
      classes: [],
      hosts: hostDefinitions.map(host => ({ ...host, status: { state: 'not-detected' } })),
    }));
    edgeUi.byId('retry-hosts').dispatch('click');
    await edgeUi.flush();
    assert.ok(hasClass(edgeUi.byId('panel').children[0], 'insights'));
    assert.ok(hasClass(edgeUi.byId('panel').children[0], 'connect-page'));
    assert.equal(findNodes(edgeUi.byId('panel'), node => node.id === 'host-class').length, 0);
    assert.ok(!nodeText(edgeUi.byId('panel')).includes('Add a class in Classes first.'));
    assert.ok(nodeText(edgeUi.byId('panel')).includes("switchboard isn't on your PATH"));
    edgeUi.byId('host-select-multica').dispatch('click');
    assert.ok(nodeText(edgeUi.byId('panel')).includes("switchboard-claude isn't on your PATH"));
    assert.ok(nodeText(edgeUi.byId('panel')).includes('<class>'));
    assert.ok(nodeText(edgeUi.byId('panel')).includes('Add a class in Classes first.'));
    edgeUi.byId('connect-add-class').dispatch('click');
    assert.equal(edgeUi.evaluate('Boolean(connectView)'), false);
    assert.equal(edgeUi.evaluate('pane'), 'classes');
  });

  await t.test('narrow width list -> detail -> back focus flow and close focus restore', async st => {
    const narrowUi = connectUiHarness(st, { narrow: true });
    await narrowUi.evaluate('connect()');
    narrowUi.byId('connect-button').dispatch('click');
    await narrowUi.flush();
    assert.equal(findNodes(narrowUi.byId('panel'), node => hasClass(node, 'list-view')).length, 1);
    narrowUi.byId('host-select-multica').dispatch('click');
    assert.equal(findNodes(narrowUi.byId('panel'), node => hasClass(node, 'list-view')).length, 0);
    assert.equal(narrowUi.document.activeElement?.id, 'host-name');
    narrowUi.byId('back-hosts').dispatch('click');
    assert.equal(findNodes(narrowUi.byId('panel'), node => hasClass(node, 'list-view')).length, 1);
    assert.equal(narrowUi.document.activeElement?.id, 'host-select-multica');
    narrowUi.byId('connect-button').dispatch('click');
    assert.equal(narrowUi.document.activeElement?.id, 'connect-button');
  });
});

test('Classes shares fixture OAuth sign-in, validates URLs and keeps credentials out of settings', async t => {
  isolate(t);
  const fixture = await startOAuthMcpFixture({ closeConnections: true });
  t.after(fixture.close);
  const keys = new Map();
  const { server, connectKey } = createUiServer({ mcpAuth: { store: {
    async getKey(id) { return keys.get(id); },
    async setKey(id, key) { keys.set(id, key); },
    async deleteKey(id) { keys.delete(id); },
  } } });
  server.maxRequestsPerSocket = 1;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(origin, connectKey);
  const api = (path, options) => fetch(origin + path, { ...options, headers: { ...options?.headers, ...headers } });
  const original = { name: 'fixture', type: 'http', url: 'https://original.example.test/mcp' };
  saveConfig({
    version: 1,
    accounts: [{ id: 'claude-a', provider: 'claude', home: 'fixture' }],
    toolServers: [original],
    classes: ['first', 'second'].map(name => ({ name, routes: [{ account: 'claude-a', model: 'haiku', effort: null }] })),
  });
  const seen = { name: 'host-tool', type: 'http', url: 'https://host.example.test/mcp' };
  await recordMcpServers([seen], 'multica');
  await updateAuthEntry(seen.url, row => { row.status = 'unsupported'; });

  const authorizations = [], opened = [], storage = [], logs = [];
  let browserResponse;
  const ui = connectUiHarness(t, {
    mockClock: false, narrow: true, classToolsFetch: api,
    signInsFetch: async (path, options) => {
      const response = await api(path, options);
      if (path.endsWith('/sign-in') && response.ok) authorizations.push((await response.clone().json()).authorizeUrl);
      return response;
    },
    browserOpen: (...args) => { opened.push(args); browserResponse = fetch(args[0]); },
    extra: {
      localStorage: { getItem: () => null, setItem: (...values) => storage.push(values) },
      sessionStorage: { getItem: () => null, setItem: (...values) => storage.push(values) },
      console: { log: (...args) => logs.push(args), warn: (...args) => logs.push(args), error: (...args) => logs.push(args) },
    },
  });
  const harness = classToolsHarness(ui);
  const { click, fill, waitFor, text, row, find } = harness;
  const privateValuesAbsent = () => {
    const dom = JSON.stringify(findNodes(ui.byId('panel'), () => true).map(node => [node.attrs, nodeText(node)]));
    for (const secret of [...fixture.secrets, ...authorizations, ...authorizations.map(url => new URL(url).searchParams.get('state'))]) {
      assert.equal(dom.includes(secret), false);
      assert.equal(JSON.stringify([storage, logs]).includes(secret), false);
    }
  };

  await ui.evaluate('connect()');
  click('class-select-0');
  assert.equal(find('class-tools').getAttribute('aria-busy'), 'true');
  await waitFor(() => /No tools yet/.test(text()));
  click('add-class-tool');
  assert.match(text(), /Seen in Multica as host-tool/);
  assert.equal(ui.document.activeElement.id, 'tool-search');
  fill('tool-search', 'host-tool');
  ui.byId('tool-search').dispatch('keydown', { key: 'Enter' });
  assert.match(nodeText(row('host-tool')), /Not saved yet/);
  assert.equal(ui.evaluate('draft.classes[0].tools[0].server'), seen.name);

  click('add-class-tool');
  fill('tool-search', 'fixture');
  find('tool-search').dispatch('keydown', { key: 'Enter' });
  const fixtureActions = find('class-tool-fixture-actions');
  click(fixtureActions.id);
  findNodes(fixtureActions.parent, node => node.tag === 'button' && nodeText(node) === 'Edit…')[0].dispatch('click');
  fill('tool-form-url', fixture.resource + '?q=synthetic');
  await waitFor(() => find('tool-form-url').getAttribute('aria-invalid') === 'true');
  assert.match(nodeText(find('tool-form-url-error')), /no \?query/);
  await ui.evaluate('persist()');
  assert.match(nodeText(ui.byId('savebar')), /Use an https address/);
  assert.deepEqual((await (await api('/api/config')).json()).config.toolServers, [original]);
  assert.deepEqual(fixture.requests, []);

  fill('tool-form-url', fixture.resource + '/');
  await waitFor(() => !find('tool-form-submit').disabled);
  find('tool-form-submit').parent.parent.dispatch('submit');
  await waitFor(() => /Check the address/.test(text()));
  assert.equal(ui.document.activeElement.id, 'tool-picker-heading');
  assert.match(text(), /trailing \/ dropped/);
  assert.ok(findNodes(find('class-tools'), node => hasClass(node, 'canon-dd'))
    .some(node => nodeText(node).replaceAll(' ', '') === fixture.resource));
  harness.clickLabel('Cancel');
  assert.equal(ui.evaluate('draft.toolServers.length'), 2);
  await waitFor(() => !find('tool-form-submit').disabled);
  find('tool-form-submit').parent.parent.dispatch('submit');
  harness.clickLabel('Apply');
  await waitFor(() => /Not saved yet.*Save to sign in/.test(nodeText(row('fixture'))));
  assert.deepEqual(fixture.requests, []);

  await ui.evaluate('persist()');
  await waitFor(() => find('class-tool-fixture-action'));
  click('class-tool-fixture-action');
  await waitFor(() => find('class-tool-fixture-reach'));
  const reach = findNodes(row('fixture'), node => hasClass(node, 'reach'))[0];
  const reachText = nodeText(reach).replaceAll(' ', '');
  assert.ok(reachText.includes(fixture.resource));
  assert.ok(reachText.includes(fixture.issuer));
  assert.ok(reachText.includes('challenge_scope'));
  assert.match(nodeText(reach), /Used by.*Classes.*first/);
  assert.equal(opened.length, 0);
  privateValuesAbsent();
  click('class-tool-fixture-confirm');
  assert.deepEqual(opened, [[authorizations[0], '_blank', 'noopener,noreferrer']]);
  const callback = await browserResponse;
  assert.equal(callback.status, 200);
  assert.match(await callback.text(), /Signed in to/);
  await waitFor(() => /Signed in/.test(nodeText(row('fixture'))));
  assert.equal(nodeText(ui.byId('toast')), '✓ Signed in to ' + new URL(fixture.resource).host);
  privateValuesAbsent();

  click('class-select-1');
  click('add-class-tool');
  fill('tool-search', 'fixture');
  ui.byId('tool-search').dispatch('keydown', { key: 'Enter' });
  assert.match(nodeText(row('fixture')), /Signed in/);
  assert.equal(opened.length, 1);

  click('class-tool-fixture-actions');
  harness.clickLabel('Remove from second');
  assert.equal(row('fixture'), undefined);
  assert.match(nodeText(ui.byId('toast')), /Removed fixture. Its sign-in stays/);
  assert.equal((await (await api('/api/mcp-auth')).json()).servers.find(server =>
    server.resource === fixture.resource).status, 'signed-in');
  privateValuesAbsent();

  ui.evaluate(`draft.toolServers.find(server => server.name === 'host-tool').headers = { "X-Fixture": "synthetic-header-value" };`);
  await ui.evaluate('persist()');
  assert.match(nodeText(row('host-tool')), /Keys don't go in the config\. Add this server with Add a tool/);
  assert.doesNotMatch(text(), /synthetic-header-value|stores no secrets/);
  assert.equal((await (await api('/api/config')).json()).config.toolServers.find(server => server.name === seen.name).headers, undefined);
});

function classToolsHarness(ui) {
  const panel = ui.byId('panel');
  const find = id => findNodes(panel, node => node.id === id)[0];
  const waitFor = async (condition, description = 'Expected class tools state') => {
    for (let attempt = 0; attempt < 650; attempt++) {
      if (condition()) return;
      await delay(10);
    }
    assert.fail(description + ': ' + nodeText(panel));
  };
  return {
    find, waitFor, text: () => nodeText(find('class-tools')), row: name => find('class-tool-' + name),
    click(id) { assert.ok(find(id), 'missing ' + id); find(id).dispatch('click'); },
    clickLabel(label) {
      const button = findNodes(panel, node => node.tag === 'button' && nodeText(node) === label)[0];
      assert.ok(button, 'missing ' + label);
      button.dispatch('click');
    },
    fill(id, value) {
      const field = find(id);
      assert.ok(field, 'missing ' + id);
      field.value = value;
      field.dispatch('input', { target: field });
    },
  };
}

test('Classes explains route, collision and command status and confirms each command change before writing', async t => {
  const root = isolate(t);
  const checkout = join(root, 'checkout');
  mkdirSync(join(checkout, '.git'), { recursive: true });
  const { server, connectKey } = createUiServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(origin, connectKey);
  const api = (path, options) => fetch(origin + path, { ...options, headers: { ...options?.headers, ...headers } });
  saveConfig({
    version: 1,
    accounts: [
      { id: 'agy-a', provider: 'agy', home: 'fixture' },
      { id: 'claude-a', provider: 'claude', home: 'fixture' },
    ],
    toolServers: [{ name: 'collision', type: 'http', url: 'https://class.example.test/mcp' },
      { name: 'missing', type: 'stdio', command: 'this-command-does-not-exist', cwd: checkout,
        args: ['--output-dir', '/tmp/report-file.json', 'mcp-server-fetch'] }],
    toolSets: [{ name: 'bundle', servers: ['missing'] }],
    classes: [{ name: 'coding', tools: [{ set: 'bundle' }, { server: 'collision' }],
      routes: [
        { account: 'claude-a', model: 'haiku', effort: null },
        { account: 'agy-a', model: 'gemini', effort: null },
      ] }],
  });
  await recordMcpServers([{ name: 'collision', type: 'http', url: 'https://app.example.test/mcp' }], 'acp');
  await recordMcpServers([{ name: 'collision', type: 'http', url: 'https://class.example.test/mcp' }], 'switchboard');
  for (const url of ['https://class.example.test/mcp', 'https://app.example.test/mcp']) {
    await updateAuthEntry(url, row => { row.status = 'unsupported'; });
  }
  await appendRun({ run: 'run-class-tools-ui', started: new Date().toISOString(), platform: 'acp', class: 'coding', outcome: 'ok',
    tools: { host: ['host-missed', 'host-ran'], class: ['collision', 'missing'],
      withheld: [{ name: 'collision', cause: 'name conflict' }] },
    attempts: [
      { provider: 'claude', outcome: 'error', hostTools: { forwarded: ['host-missed', 'host-ran'],
        unavailable: [{ name: 'host-missed', cause: 'failed to start' }] } },
      { provider: 'agy', outcome: 'ok', hostTools: { forwarded: ['host-missed', 'host-ran'],
        unavailable: [{ name: 'host-missed', cause: 'unsupported by this provider' },
          { name: 'host-ran', cause: 'unsupported by this provider' }] } },
    ] });
  let fail = true;
  const ui = connectUiHarness(t, { mockClock: false, classToolsFetch: async (path, options) => {
    if (path !== '/api/class-tools') return api(path, options);
    if (fail) return Response.json({ error: 'untrusted error' }, { status: 500 });
    const response = await api(path, options);
    if (!response.ok) return response;
    return Response.json({ ...await response.json(), oauthSupported: false });
  } });
  const { click, clickLabel, fill, waitFor, row, text, find } = classToolsHarness(ui);
  const saveArea = ui.byId('tool-save-check');
  const save = () => ui.evaluate('persist()');
  await ui.evaluate('connect()');
  await waitFor(() => /Couldn't load tools/.test(text()));
  assert.match(text(), /Not checked/);
  assert.doesNotMatch(text(), /untrusted error/);
  fail = false;
  click('retry-class-tools');
  await waitFor(() => /Name conflict/.test(text()));
  assert.match(text(), /Sign-ins work on macOS only for now. Open and command tools still work/);
  assert.match(nodeText(row('collision')), /Name conflict.*Last run: name conflict.*OpenBot.*Happened on the last run/);
  for (const address of ['https://class.example.test/mcp', 'https://app.example.test/mcp']) {
    assert.ok(nodeText(row('collision')).replaceAll(' ', '').includes(address));
  }
  for (const name of ['collision', 'missing']) {
    assert.ok(findNodes(row(name), node => hasClass(node, 'rstrip'))[0].getAttribute('aria-label').includes(`agy routes run without ${name}`));
  }
  const bundle = find('class-set-0-toggle');
  assert.match(nodeText(bundle), /SET bundle/);
  assert.equal(bundle.getAttribute('aria-expanded'), 'true');
  assert.equal(bundle.getAttribute('aria-disabled'), 'true');
  const commandPieces = node => findNodes(node, part => hasClass(part, 'url-piece')).map(nodeText);
  const expectedCommand = ['this-command-does-not-exist', '--output-dir', '/', 'tmp/', 'report-file.json', 'mcp-server-fetch'];
  assert.deepEqual(commandPieces(findNodes(row('missing'), node => hasClass(node, 'target'))[0]), expectedCommand);
  const folder = findNodes(row('missing'), node => hasClass(node, 'cmdline'))[0];
  assert.equal(nodeText(folder).replaceAll(' ', ''), checkout);
  assert.match(nodeText(row('missing')), /Switchboard can't find this command.*In a Git checkout/);
  assert.match(text(), /host-missed.*didn't run.*host-ran.*not on agy/);
  assert.equal(findNodes(find('class-tools'), node => hasClass(node, 'hollow')).length, 2);

  ui.evaluate("draft.classes[0].tools.push({ server: 'missing-ref' }); render();");
  await waitFor(() => /missing-ref isn't in the tool list anymore/.test(text()));
  const invalid = findNodes(find('class-tools'), node => hasClass(node, 'bad'))[0];
  const marker = findNodes(invalid, node => hasClass(node, 'mk'))[0];
  assert.equal(nodeText(marker), '✕');
  assert.ok(hasClass(marker, 'err'));
  findNodes(invalid, node => node.tag === 'button' && nodeText(node) === 'Remove')[0].dispatch('click');
  await waitFor(() => !/missing-ref isn't in the tool list anymore/.test(text()));

  click('add-class-tool');
  const search = find('tool-search');
  assert.equal(search.getAttribute('role'), 'combobox');
  assert.ok(findNodes(search.parent, node => node.tag === 'svg' && node.getAttribute('aria-hidden') === 'true').length);
  const missingOption = findNodes(find('tool-picker-list'), node => hasClass(node, 'pk-opt') && !hasClass(node, 'set') && nodeText(node).includes('missing'))[0];
  assert.deepEqual(commandPieces(missingOption), expectedCommand);
  click('class-tool-missing-actions');
  clickLabel('Edit…');
  fill('tool-form-command', 'echo');
  fill('tool-form-cwd', '');
  fill('tool-form-args', 'first\n--flag');
  await waitFor(() => !find('tool-form-submit').disabled);
  assert.match(text(), /Runs \/.*echo.*Private Switchboard folder/);
  find('tool-form-submit').parent.parent.dispatch('submit');
  await save();
  assert.match(nodeText(saveArea), /Check 1 command.*Command changed.*first.*--flag.*Arguments are saved in plain text/);
  const changeChip = label => findNodes(saveArea, node => hasClass(node, 'chip') && nodeText(node) === label)[0];
  assert.ok(hasClass(changeChip('Command changed'), 'acc') && hasClass(changeChip('Command changed'), 'nodot'));
  findNodes(saveArea, node => node.tag === 'button' && nodeText(node) === 'Cancel')[0].dispatch('click');
  assert.equal((await (await api('/api/config')).json()).config.toolServers.length, 2);
  assert.equal(ui.document.activeElement.id, 'save-config');

  await save();
  findNodes(saveArea, node => node.tag === 'button' && nodeText(node) === 'Save')[0].dispatch('click');
  await waitFor(() => ui.evaluate('!isDirty()'));
  if (find('class-set-0-toggle').getAttribute('aria-expanded') === 'false') click('class-set-0-toggle');
  await waitFor(() => /Local command/.test(nodeText(row('missing'))));
  assert.deepEqual((await (await api('/api/config')).json()).config.toolServers.at(-1).args, ['first', '--flag']);
  const command = findNodes(row('missing'), node => hasClass(node, 'target'))[0];
  assert.match(nodeText(command), /^\/.*echo first --flag$/);

  click('class-tool-missing-actions');
  clickLabel('Edit…');
  fill('tool-form-args', 'second');
  await waitFor(() => !find('tool-form-submit').disabled);
  find('tool-form-submit').parent.parent.dispatch('submit');
  await save();
  assert.match(nodeText(saveArea), /Args changed.*second.*Arguments are saved in plain text/);
  assert.ok(hasClass(changeChip('Args changed'), 'acc') && hasClass(changeChip('Args changed'), 'nodot'));
  findNodes(saveArea, node => node.id === 'tool-save-heading')[0].parent.dispatch('keydown', { key: 'Escape' });
  assert.equal((await (await api('/api/config')).json()).config.toolServers.at(-1).args[0], 'first');
});

test('Tool set assignment explains the class limit only for a full class', async t => {
  const toolServers = Array.from({ length: 30 }, (_, index) => ({
    name: 'tool-' + index, type: 'stdio', command: 'echo',
  }));
  const refs = toolServers.map(({ name }) => ({ server: name }));
  const config = {
    version: 1,
    accounts: [],
    classes: [
      { name: 'review', routes: [], tools: refs.slice(0, 29) },
      { name: 'research', routes: [], tools: refs },
    ],
    toolServers,
    toolSets: [{ name: 'marketing', servers: ['tool-0'] }],
  };
  const ui = connectUiHarness(t, { classToolsFetch: async path => Response.json(path === '/api/config'
    ? { revision: 'r1', config }
    : { oauthSupported: false, catalog: [], classes: [] }) });
  const { find, click } = classToolsHarness(ui);
  await ui.evaluate('connect()');
  click('set-select-0');
  click('set-add-class');

  const menu = find('set-add-class').parent;
  const choice = name => findNodes(menu, node => node.tag === 'button' && nodeText(node) === name)[0];
  const limit = 'A class can list up to 30 tools and sets.';
  assert.equal(choice('review').getAttribute('disabled'), null);
  assert.equal(choice('review').getAttribute('title'), null);
  assert.equal(choice('research').getAttribute('disabled'), '');
  assert.equal(choice('research').getAttribute('title'), limit);
  assert.deepEqual(findNodes(menu, node => hasClass(node, 'disabled-reason')).map(nodeText), [limit]);
});

test('Tool sets preview shared changes, preserve direct assignments and reuse sign-in', async t => {
  const root = isolate(t);
  const fixture = await startOAuthMcpFixture({ closeConnections: true });
  t.after(fixture.close);
  const keys = new Map();
  const { server, connectKey } = createUiServer({ mcpAuth: { store: {
    async getKey(id) { return keys.get(id); },
    async setKey(id, key) { keys.set(id, key); },
    async deleteKey(id) { keys.delete(id); },
  } } });
  server.maxRequestsPerSocket = 1;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(origin, connectKey);
  const api = (path, options) => fetch(origin + path, { ...options, headers: { ...options?.headers, ...headers } });
  const configFile = join(root, 'config', 'switchboard', 'config.json');
  const config = () => JSON.parse(readFileSync(configFile, 'utf8'));
  saveConfig({ version: 1,
    accounts: [{ id: 'claude-a', provider: 'claude', home: 'fixture' },
      { id: 'agy-a', provider: 'agy', home: 'agy-fixture', riskAccepted: true }],
    classes: ['review', 'research', 'design'].map(name => ({ name,
      routes: [{ account: 'claude-a', model: 'haiku', effort: null },
        ...(name === 'review' ? [{ account: 'agy-a', model: 'gemini-test', effort: null }] : [])] })),
    toolServers: [
      { name: 'openseo', type: 'http', url: fixture.resource },
      { name: 'posthog', type: 'stdio', command: 'echo' },
      { name: 'github', type: 'stdio', command: 'echo' },
    ],
  });

  let browserResponse;
  let saveResponseGate;
  const authorization = [];
  const storage = [];
  const ui = connectUiHarness(t, {
    mockClock: false, narrow: true,
    classToolsFetch: async (path, options) => {
      const response = await api(path, options);
      if (path === '/api/config' && options?.method === 'PUT') await saveResponseGate;
      return response;
    },
    signInsFetch: async (path, options) => {
      const response = await api(path, options);
      if (path.endsWith('/sign-in') && response.ok) authorization.push((await response.clone().json()).authorizeUrl);
      return response;
    },
    browserOpen: url => { browserResponse = fetch(url); },
    extra: { localStorage: { getItem: () => null, setItem: (...values) => storage.push(values) },
      sessionStorage: { getItem: () => null, setItem: (...values) => storage.push(values) } },
  });
  const h = classToolsHarness(ui);
  const { find, click, fill, clickLabel, waitFor, row } = h;
  const panel = ui.byId('panel');
  const sheet = ui.byId('tool-save-check');
  const reviewRows = () => findNodes(sheet, node => hasClass(node, 'cx-row')).map(node => nodeText(findNodes(node,
    child => hasClass(child, 'sr-only'))[0]));
  const sheetClick = label => findNodes(sheet, node => node.tag === 'button' && nodeText(node) === label)[0].dispatch('click');
  const add = (trigger, search) => {
    click(trigger);
    fill('tool-search', search);
    find('tool-search').dispatch('keydown', { key: 'Enter' });
  };
  const removeMember = name => {
    const id = 'set-tool-' + name + '-actions';
    click(id);
    findNodes(find(id).parent, node => node.tag === 'button' && nodeText(node) === 'Remove from set')[0].dispatch('click');
  };

  await ui.evaluate('connect()');
  assert.match(nodeText(panel), /Tool sets.*None yet/);
  click('new-tool-set');
  assert.match(nodeText(find('tool-set-editor')), /Not in any class yet.*0 \/ 30.*No tools yet/);
  fill('set-name', 'openseo');
  assert.equal(find('set-name').getAttribute('aria-invalid'), 'true');
  assert.match(nodeText(find('set-name-message')), /Another tool or set is already called openseo/);
  await ui.evaluate('persist()');
  assert.match(nodeText(ui.byId('savebar')), /Can’t save: 1 problem\b/);
  assert.equal(nodeText(ui.byId('announcer')), 'Can’t save: 1 problem');
  assert.equal(ui.evaluate(`errors.set('synthetic-extra', 'x'); const text = saveProblemsText(); errors.delete('synthetic-extra'); text`),
    'Can’t save: 2 problems');
  assert.equal(config().toolSets, undefined);
  fill('set-name', 'marketing');
  add('add-set-tool', 'openseo');
  add('add-set-tool', 'posthog');
  find('set-tool-posthog-handle').dispatch('keydown', { key: 'ArrowUp', altKey: true });
  assert.match(nodeText(ui.byId('announcer')), /posthog moved to 1 of 2/);
  find('set-tool-posthog-handle').dispatch('keydown', { key: 'ArrowDown', altKey: true });

  click('set-add-class');
  clickLabel('review');
  click('back-sets');
  click('class-select-1');
  add('add-class-tool', 'marketing');
  await ui.evaluate('persist()');
  assert.deepEqual(reviewRows().map(text => text.match(/^\w+ gains openseo, .*posthog, command\.$/)?.[0].split(' ')[0]),
    ['review', 'research']);
  assert.equal(config().toolSets, undefined);
  sheetClick('Save');
  await waitFor(() => !panel.inert && config().toolSets?.length === 1);
  assert.deepEqual(config().toolSets, [{ name: 'marketing', servers: ['openseo', 'posthog'] }]);
  assert.deepEqual(config().classes.slice(0, 2).map(cls => cls.tools), [[{ set: 'marketing' }], [{ set: 'marketing' }]]);
  click('set-select-0');
  await waitFor(() => find('set-tool-openseo-action'));
  click('set-tool-openseo-action');
  await waitFor(() => find('set-tool-openseo-confirm'));
  click('set-tool-openseo-confirm');
  assert.equal((await browserResponse).status, 200);
  await waitFor(() => /Signed in/.test(nodeText(find('set-tool-openseo'))));

  click('class-select-2');
  add('add-class-tool', 'marketing');
  click('set-select-0');
  click('set-tool-posthog-actions');
  findNodes(find('set-tool-posthog-actions').parent, node => node.tag === 'button' && nodeText(node) === 'Edit…')[0].dispatch('click');
  fill('tool-form-args', '--fixture');
  await waitFor(() => !find('tool-form-submit').disabled);
  find('tool-form-submit').parent.parent.dispatch('submit');
  await ui.evaluate('persist()');
  assert.deepEqual(reviewRows(), ['design gains openseo, signed in. posthog, command.']);
  assert.match(nodeText(sheet), /Classes that change.*Commands.*Args changed.*plain text/);
  sheetClick('Save');
  await waitFor(() => !panel.inert && config().classes[2].tools?.length === 1);
  click('class-select-2');
  const bundle = () => find('class-set-0-toggle');
  await waitFor(() => bundle()?.getAttribute('aria-expanded') === 'false');
  click('class-set-0-toggle');
  assert.match(nodeText(row('openseo')), /Signed in/);

  click('class-select-1');
  add('add-class-tool', 'openseo');
  if (bundle().getAttribute('aria-expanded') !== 'true') click('class-set-0-toggle');
  assert.equal(findNodes(panel, node => node.id === 'class-tool-openseo').length, 1);
  assert.match(nodeText(row('openseo')), /SET marketing.*Direct/);
  const tie = findNodes(panel, node => hasClass(node, 'go'))[0];
  assert.match(tie.getAttribute('aria-label'), /from set marketing above/);
  tie.dispatch('click');
  assert.equal(ui.document.activeElement.id, 'class-tool-openseo-title');
  await ui.evaluate('persist()');
  assert.deepEqual(config().classes[1].tools, [{ set: 'marketing' }, { server: 'openseo' }]);

  click('set-select-0');
  assert.equal(nodeText(find('set-feeds-heading').parent), 'Feeds 3 classes');
  click('set-actions');
  openDelete();
  const researchChip = findNodes(find('tool-set-editor'), node => hasClass(node, 'lose') && nodeText(node) === 'research −1')[0];
  assert.equal(researchChip.getAttribute('title'), 'research loses posthog. Keeps openseo (listed directly).');
  assert.equal(researchChip.getAttribute('aria-label'), researchChip.getAttribute('title'));
  click('set-delete-cancel');
  removeMember('openseo');
  assert.equal(ui.document.activeElement.id, 'set-tool-openseo-undo');
  assert.match(nodeText(find('tool-set-editor')), /1 \/ 30.*openseo.*Leaves when you save/);
  assert.doesNotMatch(find('set-feed-1').getAttribute('aria-label'), /loses/);
  click('set-tool-openseo-undo');
  assert.equal(ui.document.activeElement.id, 'set-tool-openseo-actions');
  removeMember('openseo');
  add('add-set-tool', 'github');
  assert.equal(find('set-feed-0').getAttribute('aria-label'),
    "review: gains github, loses openseo. agy-a runs without this set's tools. Open review.");
  const beforeMixedReview = readFileSync(configFile, 'utf8');
  await ui.evaluate('persist()');
  assert.deepEqual(reviewRows(), [
    'review gains github, command. Loses openseo.',
    'research gains github, command.',
    'design gains github, command. Loses openseo.',
  ]);
  sheetClick('Cancel');
  assert.equal(readFileSync(configFile, 'utf8'), beforeMixedReview);
  removeMember('github');
  click('class-select-1');
  assert.match(h.text(), /Leaves the set · still runs from Direct/);
  assert.match(nodeText(row('openseo')), /Direct/);

  const unchanged = readFileSync(configFile, 'utf8');
  await ui.evaluate('persist()');
  assert.deepEqual(reviewRows(), ['review loses openseo.', 'design loses openseo.']);
  sheetClick('Cancel');
  assert.equal(readFileSync(configFile, 'utf8'), unchanged);
  assert.match(h.text(), /Leaves the set/);
  await ui.evaluate('persist()');
  const { promise, resolve: releaseSaveResponse } = Promise.withResolvers();
  saveResponseGate = promise;
  sheetClick('Save');
  try {
    await waitFor(() => config().toolSets[0].servers.length === 1, 'Waiting for the updated tool set on disk');
    assert.equal(panel.inert, true);
    assert.match(h.text(), /Leaves the set/);
  } finally {
    releaseSaveResponse();
    saveResponseGate = undefined;
  }
  await waitFor(() => !panel.inert, 'Waiting for Settings to finish saving the tool set');
  assert.match(nodeText(row('openseo')), /Direct/);
  assert.doesNotMatch(h.text(), /Leaves the set/);

  click('set-select-0');
  click('set-actions');
  openDelete();
  assert.equal(ui.document.activeElement.id, 'set-delete-cancel');
  assert.deepEqual(findNodes(find('tool-set-editor'), node => hasClass(node, 'lose')).map(nodeText),
    ['review −1', 'research −1', 'design −1']);
  click('set-delete-confirm');
  await ui.evaluate('persist()');
  assert.deepEqual(reviewRows(), ['review loses posthog.', 'research loses posthog.', 'design loses posthog.']);
  sheetClick('Save');
  await waitFor(() => !panel.inert && config().toolSets.length === 0);
  assert.deepEqual(config().classes.map(cls => cls.tools), [[], [{ server: 'openseo' }], []]);
  const dom = JSON.stringify(findNodes(panel, () => true).map(node => [node.attrs, nodeText(node)]));
  for (const secret of [...fixture.secrets, ...authorization, ...authorization.map(url => new URL(url).searchParams.get('state'))]) {
    assert.ok(!dom.includes(secret));
    assert.ok(!JSON.stringify(storage).includes(secret));
  }

  click('class-select-0');
  add('add-class-tool', 'openseo');
  add('add-class-tool', 'posthog');
  await ui.evaluate('persist()');
  click('make-class-tool-set');
  find('make-set-confirm').parent.parent.dispatch('submit');
  await ui.evaluate('persist()');
  assert.equal(reviewRows().length, 0);
  assert.deepEqual(config().classes[0].tools, [{ set: 'review-tools' }]);
  assert.deepEqual(config().toolSets[0].servers, ['openseo', 'posthog']);
  click('set-select-0');
  fill('set-name', 'engineering');
  await ui.evaluate('persist()');
  assert.equal(reviewRows().length, 0);
  assert.deepEqual(config().classes[0].tools, [{ set: 'engineering' }]);
  assert.equal(config().toolSets[0].name, 'engineering');

  function openDelete() {
    const menu = find('set-actions').parent;
    findNodes(menu, node => node.tag === 'button' && nodeText(node) === 'Delete set')[0].dispatch('click');
  }
});

test('Connect apps Sign-ins lists gateway apps, splits whole vs single-app Used by, and keeps full Sign out reach', async t => {
  const gwUrl = 'https://gw.example/mcp';
  const cfg = {
    accounts: [],
    toolServers: [{ name: 'gw', type: 'http', url: gwUrl }],
    toolSets: [{ name: 'research', servers: ['gw/gamma'] }],
    classes: [
      { name: 'marketing', routes: [], tools: [{ server: 'gw' }] },
      { name: 'coding', routes: [], tools: [{ server: 'gw/alpha' }, { server: 'gw/beta' }, { set: 'research' }] },
    ],
  };
  let gwMode = 'ok';
  let cfgRev = 1;
  let currentCfg = structuredClone(cfg);
  const gwPayload = () => {
    if (gwMode === 'error') return { status: 500, body: { error: 'Gateway error' } };
    if (gwMode === 'server-error') {
      return {
        status: 200,
        body: {
          servers: [{ name: 'gw', resource: gwUrl, state: 'error', error: 'The gateway timed out.' }],
        },
      };
    }
    if (gwMode === 'sign-in-required') {
      return {
        status: 200,
        body: {
          servers: [{ name: 'gw', resource: gwUrl, state: 'sign-in required' }],
        },
      };
    }
    if (gwMode === 'many') {
      const apps = Array.from({ length: 10 }, (_, idx) => ({
        id: `app-${idx + 1}`,
        ref: `gw/app-${idx + 1}`,
        name: `App ${idx + 1}`,
        description: `App ${idx + 1} desc`,
        status: idx === 2 ? 'needs-setup' : 'connected',
        tools: idx === 2 ? 0 : idx + 1,
        ...(idx === 2 ? { connectUrl: 'https://gw.example/connect/app-3' } : {}),
        usedBy: { classes: [], sets: [] },
      }));
      return {
        status: 200,
        body: {
          servers: [{
            name: 'gw', resource: gwUrl, state: 'ok', listedAt: '2026-11-30T19:58:00.000Z',
            gateway: { prefix: 'gw', tools: 4, otherTools: 0 }, apps,
          }],
        },
      };
    }
    if (gwMode === 'edge-rows') {
      return {
        status: 200,
        body: {
          servers: [{
            name: 'gw', resource: gwUrl, state: 'ok', listedAt: '2026-11-30T19:58:00.000Z',
            gateway: { prefix: 'gw', tools: 4, otherTools: 0 },
            apps: [
              { id: 'alpha', ref: 'gw/alpha', name: 'Alpha', description: 'Alpha records', status: 'connected', tools: 2, usedBy: { classes: ['coding', 'marketing'], sets: [] } },
              { id: ' alpha ', ref: null, name: 'Padded Alpha', description: 'Whole server only', status: 'connected', tools: 1, usedBy: { classes: ['marketing'], sets: [] } },
              { id: 'delta', ref: 'gw/delta', name: 'Delta', description: 'No tools yet', status: 'no-tools', tools: 0, usedBy: { classes: ['marketing'], sets: [] } },
            ],
          }],
        },
      };
    }
    return {
      status: 200,
      body: {
        servers: [{
          name: 'gw', resource: gwUrl, state: 'ok', listedAt: '2026-11-30T19:58:00.000Z',
          gateway: { prefix: 'gw', tools: 4, otherTools: 0 },
          apps: [
            { id: 'alpha', ref: 'gw/alpha', name: 'Alpha', description: 'Search Alpha', status: 'connected', tools: 2, usedBy: { classes: ['coding', 'marketing'], sets: [] } },
            { id: 'beta', ref: 'gw/beta', name: 'Beta Docs', description: 'Edit Beta', status: 'connected', tools: 5, usedBy: { classes: ['coding', 'marketing'], sets: [] } },
            { id: 'gamma', ref: 'gw/gamma', name: 'Gamma', description: 'Gamma tickets', status: 'needs-setup', tools: 0, reason: 'Connect your Gamma account at the gateway.', connectUrl: 'https://gw.example/connect/gamma', usedBy: { classes: ['coding', 'marketing'], sets: ['research'] } },
          ],
        }],
      },
    };
  };

  const ui = connectUiHarness(t, {
    classToolsFetch: async url => ({ ok: true, status: 200, json: async () => url === '/api/config' ? { revision: 'r' + cfgRev, config: currentCfg } : { oauthSupported: true, catalog: [], classes: [] } }),
    signInsFetch: async () => ({
      ok: true, status: 200,
      json: async () => ({
        supported: true, probing: false, full: false,
        servers: [{
          resource: gwUrl, host: 'gw.example', names: ['gw', 'seo'], hosts: ['multica', 'switchboard'],
          status: gwMode === 'sign-in-required' ? 'needs-sign-in' : 'signed-in',
          auth: 'oauth', issuer: 'https://gw.example', scope: 'mcp:read mcp:write',
          signedInAt: '2026-11-30T19:00:00.000Z',
          usedBy: {
            classes: currentCfg.classes.map(c => c.name),
            sets: currentCfg.toolSets.map(s => s.name),
          },
        }],
      }),
    }),
    gatewayAppsFetch: async () => {
      const res = gwPayload();
      return { ok: res.status === 200, status: res.status, json: async () => res.body };
    },
  });

  await ui.evaluate('connect()');
  ui.byId('connect-button').dispatch('click');
  await ui.flush();
  ui.byId('host-select-sign-ins').dispatch('click');
  await ui.flush();

  const panel = ui.byId('panel');
  assert.equal(findNodes(panel, node => node.id === 'host-class').length, 0);
  // Single row per URL with secondary host name chip.
  const rows = findNodes(panel, node => node.tag === 'li' && hasClass(node, 'srv'));
  assert.equal(rows.length, 1);
  assert.ok(nodeText(rows[0]).includes('gw.example'));
  assert.ok(nodeText(rows[0]).includes('seo'));

  // Apps panel header, child rows, Set up link, gateway note, and zero edit controls.
  const appsSection = findNodes(panel, node => hasClass(node, 'gw-apps'))[0];
  assert.ok(appsSection);
  assert.match(nodeText(appsSection), /Apps\s+3 apps · 1 needs setup/);
  assert.match(nodeText(appsSection), /4 gateway tools come only with the whole server\. They can reach every app\./);
  const appRows = findNodes(appsSection, node => hasClass(node, 'gw-app'));
  assert.equal(appRows.length, 3);
  assert.equal(findNodes(appsSection, node => node.tag === 'input' && node.attrs.type === 'checkbox').length, 0);
  assert.match(nodeText(appRows[0]), /Alpha.*Connected.*2 tools.*coding/);
  assert.match(nodeText(appRows[1]), /Beta Docs\s*beta.*Connected.*5 tools.*coding/);
  assert.match(nodeText(appRows[2]), /Gamma.*Needs setup.*0 tools.*coding.*SET research/);
  // Whole-server class 'marketing' is NOT repeated on app rows.
  for (const r of appRows) assert.equal(nodeText(r).includes('marketing'), false);
  // Sign-in row Used by lists ONLY whole-server class 'marketing' (not coding or SET research).
  const usesRow = findNodes(rows[0], node => hasClass(node, 'uses'))[0];
  assert.match(nodeText(usesRow), /marketing/);
  assert.equal(nodeText(usesRow).includes('coding'), false);
  assert.equal(nodeText(usesRow).includes('research'), false);

  const setupLink = findNodes(appRows[2], node => node.tag === 'a')[0];
  assert.equal(setupLink.attrs.href, 'https://gw.example/connect/gamma');
  assert.equal(setupLink.attrs.target, '_blank');
  assert.equal(setupLink.attrs.rel, 'noopener noreferrer');
  assert.equal(setupLink.getAttribute('aria-label'), 'Set up Gamma (opens in a new tab)');

  // Design Lead Build Rule #1: Sign out confirmation keeps the FULL usedBy list (marketing, coding, SET research).
  ui.byId('mcp-row-1-action').dispatch('click');
  const reach = findNodes(panel, node => hasClass(node, 'reach'))[0];
  assert.ok(reach);
  assert.match(nodeText(reach), /marketing.*coding.*SET research/);
  findNodes(reach, node => node.tag === 'button' && nodeText(node) === 'Cancel')[0].dispatch('click');

  // Error after cached list keeps existing rows, marks Listed warn-t, shows Retry, and recovers on Retry.
  gwMode = 'server-error';
  ui.byId('refresh-sign-ins').dispatch('click');
  await ui.flush();
  const errApps = findNodes(panel, node => hasClass(node, 'gw-apps'))[0];
  assert.match(nodeText(errApps), /Couldn't list gw's apps\. The gateway timed out\./);
  assert.equal(findNodes(errApps, node => hasClass(node, 'gw-app')).length, 3);
  assert.ok(findNodes(errApps, node => hasClass(node, 'warn-t')).length >= 1);
  // Failed Retry keeps focus on Retry.
  ui.byId('mcp-row-1-gw-retry').focus();
  ui.byId('mcp-row-1-gw-retry').dispatch('click');
  await ui.flush();
  assert.equal(ui.document.activeElement?.id, 'mcp-row-1-gw-retry');
  assert.ok(panel.contains(ui.document.activeElement));
  // Successful Retry removes the banner and moves focus to the server's Apps heading.
  gwMode = 'ok';
  ui.byId('mcp-row-1-gw-retry').focus();
  ui.byId('mcp-row-1-gw-retry').dispatch('click');
  await ui.flush();
  assert.equal(nodeText(ui.byId('announcer')), 'Refreshed. gw lists 3 apps.');
  assert.equal(ui.document.activeElement?.id, 'mcp-row-1-gw-apps-heading');
  assert.equal(ui.document.activeElement?.tag, 'h4');
  assert.equal(ui.document.activeElement?.attrs.tabindex, '-1');
  assert.ok(panel.contains(ui.document.activeElement));

  // Edge rows: duplicate-id padded " alpha " next to "alpha" and ref: null -> "Whole server only".
  gwMode = 'edge-rows';
  ui.byId('refresh-sign-ins').dispatch('click');
  await ui.flush();
  const edgeRows = findNodes(panel, node => hasClass(node, 'gw-app'));
  assert.equal(edgeRows.length, 5); // 3 listed + 2 unlisted picks (beta, gamma)
  assert.match(nodeText(edgeRows[1]), /Padded Alpha.*Whole server only/);
  assert.match(nodeText(edgeRows[2]), /Delta.*No tools.*Not picked/);
  const unlistedText = edgeRows.slice(3).map(nodeText);
  assert.ok(unlistedText.some(t => /beta.*Not listed/.test(t)));
  assert.ok(unlistedText.some(t => /gamma.*Not listed/.test(t)));

  // >8 apps shows 8 and "Show all 13" (10 listed + 3 unlisted config refs), expanding reveals all 13.
  gwMode = 'many';
  ui.byId('refresh-sign-ins').dispatch('click');
  await ui.flush();
  assert.equal(findNodes(panel, node => hasClass(node, 'gw-app')).length, 8);
  const showAllBtn = findNodes(panel, node => hasClass(node, 'gw-more'))[0];
  assert.equal(nodeText(showAllBtn), 'Show all 13');
  showAllBtn.dispatch('click');
  assert.equal(findNodes(panel, node => hasClass(node, 'gw-app')).length, 13);

  // "Single apps only" when no class takes whole gw.
  cfgRev++;
  currentCfg = {
    accounts: [],
    toolServers: [{ name: 'gw', type: 'http', url: gwUrl }],
    toolSets: [{ name: 'research', servers: ['gw/gamma'] }],
    classes: [{ name: 'coding', routes: [], tools: [{ server: 'gw/alpha' }] }],
  };
  await ui.evaluate('readConfig()');
  gwMode = 'ok';
  ui.byId('refresh-sign-ins').dispatch('click');
  await ui.flush();
  assert.match(nodeText(findNodes(panel, node => hasClass(node, 'uses'))[0]), /Single apps only/);

  // "Choose in Classes →" opens the Classes tab on the first class using gw and focuses #class-tools-heading.
  const chooseLink = findNodes(panel, node => hasClass(node, 'go') && nodeText(node).includes('Choose in Classes'))[0];
  chooseLink.dispatch('click', { preventDefault() {} });
  await ui.flush();
  assert.equal(ui.evaluate('Boolean(connectView)'), false);
  assert.equal(ui.evaluate('pane'), 'classes');
  assert.equal(ui.evaluate('selected?.name'), 'coding');
  assert.equal(ui.document.activeElement?.id, 'class-tools-heading');

  // Error with no cache still shows single-app picks from config ("Can't list").
  await ui.evaluate('gatewayApps.reset()');
  gwMode = 'error';
  ui.byId('connect-button').dispatch('click');
  await ui.flush();
  ui.byId('host-select-sign-ins').dispatch('click');
  await ui.flush();
  const fallbackPanel = findNodes(panel, node => hasClass(node, 'gw-apps'))[0];
  assert.match(nodeText(fallbackPanel), /2 picked/);
  assert.match(nodeText(fallbackPanel), /alpha.*Can't list.*coding/);
  // Uncached error Retry keeps focus when failing and moves focus to Apps heading when recovering.
  ui.byId('mcp-row-1-gw-retry').focus();
  ui.byId('mcp-row-1-gw-retry').dispatch('click');
  await ui.flush();
  assert.equal(ui.document.activeElement?.id, 'mcp-row-1-gw-retry');
  gwMode = 'ok';
  ui.byId('mcp-row-1-gw-retry').focus();
  ui.byId('mcp-row-1-gw-retry').dispatch('click');
  await ui.flush();
  assert.equal(ui.document.activeElement?.id, 'mcp-row-1-gw-apps-heading');
  assert.ok(panel.contains(ui.document.activeElement));

  // Losing sign-in replaces the cached listing with the prompt and saved picks.
  gwMode = 'sign-in-required';
  ui.byId('refresh-sign-ins').dispatch('click');
  await ui.flush();
  const signInPicksPanel = findNodes(panel, node => hasClass(node, 'gw-apps'))[0];
  assert.ok(signInPicksPanel);
  assert.match(nodeText(signInPicksPanel), /2 picked.*Sign in to gw first to list its apps\./);
  assert.equal(findNodes(signInPicksPanel, node => hasClass(node, 'banner')).length, 0);
  const signInPickRows = findNodes(signInPicksPanel, node => hasClass(node, 'gw-app'));
  assert.equal(signInPickRows.length, 2);
  assert.match(nodeText(signInPickRows[0]), /alpha.*Can't list/);
  assert.match(nodeText(signInPickRows[1]), /gamma.*Can't list/);
  assert.match(nodeText(ui.byId('mcp-row-1-action')), /Sign in/);

  // Sign-in required without saved single-app picks shows the single-line prompt.
  cfgRev++;
  currentCfg = {
    accounts: [],
    toolServers: [{ name: 'gw', type: 'http', url: gwUrl }],
    toolSets: [],
    classes: [{ name: 'coding', routes: [], tools: [{ server: 'gw' }] }],
  };
  await ui.evaluate('readConfig()');
  ui.byId('refresh-sign-ins').dispatch('click');
  await ui.flush();
  const signInLinePanel = findNodes(panel, node => hasClass(node, 'gw-apps'))[0];
  assert.match(nodeText(signInLinePanel), /Sign in to gw first to list its apps\./);
  assert.equal(findNodes(signInLinePanel, node => hasClass(node, 'gw-app')).length, 0);
});

test('Swapping a direct gateway pick to an app explains when a set still grants the whole gateway', async t => {
  isolate(t);
  const api = await startUiApi(t);
  const gwUrl = 'https://gw.example/mcp';
  const config = {
    version: 1,
    accounts: [{ id: 'claude-a', provider: 'claude', home: 'fixture' }],
    toolServers: [{ name: 'gw', type: 'http', url: gwUrl }],
    toolSets: [{ name: 'whole-gateway', servers: ['gw'] }],
    classes: [{ name: 'marketing', routes: [{ account: 'claude-a', model: 'haiku', effort: null }],
      tools: [{ server: 'gw' }, { set: 'whole-gateway' }] }],
  };
  saveConfig(config);

  const ui = connectUiHarness(t, {
    mockClock: false,
    classToolsFetch: (url, options) => api(url.slice('/api/'.length), options.method, true,
      options.body ? JSON.parse(options.body) : undefined),
    gatewayAppsFetch: async () => ({
      ok: true, status: 200, json: async () => ({ servers: [{ name: 'gw', resource: gwUrl, state: 'ok',
        gateway: { prefix: 'gw', tools: 4, otherTools: 0 },
        apps: [{ id: 'alpha', name: 'Alpha', ref: 'gw/alpha', status: 'connected', tools: 2 }],
      }] }),
    }),
  });
  const { click, find, waitFor } = classToolsHarness(ui);
  await ui.evaluate('connect()');
  click('class-select-0');
  click('add-class-tool');
  const alpha = () => findNodes(find('tool-picker-list'), node =>
    node.getAttribute('aria-label')?.startsWith('alpha, app of gw'))[0];
  await waitFor(alpha);
  const preview = alpha().getAttribute('aria-label');
  alpha().dispatch('click');
  assert.match(nodeText(find('tool-picker-message')), /marketing still gets all of gw through set whole-gateway\. Not saved yet\./);
  assert.match(preview, /Whole gw stays through set whole-gateway/);

  await ui.evaluate('persist()');
  const confirm = findNodes(ui.byId('tool-save-check'), node => node.tag === 'button' && nodeText(node) === 'Save')[0];
  if (confirm) confirm.dispatch('click');
  await waitFor(() => !ui.byId('panel').inert);
  const { config: stored } = await (await api('config')).json();
  assert.deepEqual(stored.classes[0].tools, [{ server: 'gw/alpha' }, { set: 'whole-gateway' }]);
  assert.deepEqual(stored.toolSets, config.toolSets);
  const { classes } = await (await api('class-tools', 'POST', true, { config: stored })).json();
  const [tool] = classes[0].tools;
  assert.equal(tool.name, 'gw');
  assert.equal(tool.apps, undefined);
});

test('Classes and Set editor pick per-app gateway refs, swap whole/per-app, rename/delete, handle errors, and show last run', async t => {
  const root = isolate(t);
  const { server, connectKey } = createUiServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(origin, connectKey);
  const api = (path, options) => fetch(origin + path, { ...options, headers: { ...options?.headers, ...headers } });
  const gwUrl = 'https://gw.example/mcp';
  saveConfig({
    version: 1,
    accounts: [{ id: 'claude-a', provider: 'claude', home: 'fixture' }],
    toolServers: [{ name: 'gw', type: 'http', url: gwUrl }],
    classes: [
      { name: 'coding', routes: [{ account: 'claude-a', model: 'haiku', effort: null }] },
      { name: 'marketing', routes: [{ account: 'claude-a', model: 'haiku', effort: null }], tools: [{ server: 'gw' }] },
    ],
  });
  await recordMcpServers([{ name: 'gw', type: 'http', url: gwUrl }], 'switchboard');
  await updateAuthEntry(gwUrl, row => { row.status = 'signed-in'; });

  let gwFail = false;
  let gwName = 'gw';
  const renamedCatalog = Promise.withResolvers();
  t.after(renamedCatalog.resolve);
  const config = () => JSON.parse(readFileSync(join(root, 'config', 'switchboard', 'config.json'), 'utf8'));
  const gwAppsResponse = () => gwFail
    ? { ok: false, status: 500, json: async () => ({ error: 'Gateway timed out.' }) }
    : {
      ok: true,
      status: 200,
      json: async () => ({
        servers: [{
          name: gwName, resource: gwUrl, state: 'ok', listedAt: '2026-11-30T19:58:00.000Z',
          gateway: { prefix: 'gw', tools: 4, otherTools: 0 },
          apps: [
            { id: 'alpha', ref: `${gwName}/alpha`, name: 'Alpha', description: 'Alpha', status: 'connected', tools: 2, usedBy: { classes: [], sets: [] } },
            { id: 'beta', ref: `${gwName}/beta`, name: 'Beta Docs', description: 'Beta', status: 'connected', tools: 5, usedBy: { classes: [], sets: [] } },
            { id: 'gamma', ref: `${gwName}/gamma`, name: 'Gamma', description: 'Gamma', status: 'needs-setup', tools: 0, connectUrl: 'https://gw.example/connect/gamma', usedBy: { classes: [], sets: [] } },
          ],
        }],
      }),
    };

  const ui = connectUiHarness(t, {
    mockClock: false,
    classToolsFetch: async (url, options) => {
      const response = await api(url, options);
      if (url === '/api/class-tools' && response.ok) {
        const body = await response.json();
        // Let the save review finish, then keep the renamed server's sign-in status pending.
        if (config().toolServers?.[0]?.name === 'gw2') await renamedCatalog.promise;
        for (const srv of body.catalog ?? []) if (srv.url === gwUrl) srv.status = 'signed-in';
        const coding = body.classes.find(c => c.class === 'coding');
        if (coding) {
          coding.lastRun = {
            run: 'run-1', started: new Date(Date.now() - 4 * 60_000).toISOString(),
            platform: 'multica', providers: ['claude'], host: ['seo', 'files'],
            replaced: [], apps: [{ name: gwName, apps: ['alpha', 'beta'] }], narrowed: ['seo'], unavailable: [],
          };
        }
        return { ok: true, status: 200, json: async () => body };
      }
      return response;
    },
    gatewayAppsFetch: gwAppsResponse,
  });
  const h = classToolsHarness(ui);
  const { click, fill, waitFor, text, find } = h;

  await ui.evaluate('connect()');
  await ui.flush();
  click('class-select-0');
  await waitFor(() => /No tools yet/.test(text()));
  await ui.evaluate('gatewayApps.load()');
  await ui.flush();

  // Last-run strip shows gw alpha · beta and narrowed seo -> this class.
  assert.match(text(), /gw\s+alpha · beta.*seo\s+this class.*files/);
  const repNode = findNodes(find('class-tools'), node => hasClass(node, 'hl-rep'))[0];
  assert.equal(repNode.getAttribute('title'), 'Dropped because coding picks single apps of gw.');

  // Pick alpha and beta of gw (not gamma) via picker and save.
  click('add-class-tool');
  const opts = findNodes(find('tool-picker-list'), node => node.getAttribute('role') === 'option');
  assert.match(nodeText(opts[0]), /gw · whole server.*3 apps \+ 4 gateway tools/);
  assert.match(nodeText(opts[1]), /alpha.*Connected · 2 tools/);
  assert.match(nodeText(opts[2]), /beta Beta Docs.*Connected · 5 tools/);
  assert.match(nodeText(opts[3]), /gamma.*Needs setup · 0 tools/);
  opts[1].dispatch('click');
  click('add-class-tool');
  findNodes(find('tool-picker-list'), node => node.getAttribute('role') === 'option')[2].dispatch('click');
  await ui.evaluate('persist()');
  await waitFor(() => !ui.byId('panel').inert && config().classes[0].tools?.length === 2);
  assert.deepEqual(config().classes[0].tools, [{ server: 'gw/alpha' }, { server: 'gw/beta' }]);

  // Reload config & confirm rows render gw · alpha and gw · beta.
  await ui.evaluate('connect()');
  await waitFor(() => find('class-tool-gw-beta') &&
    /gw · (?:app )?alpha.*Connected.*2 tools/.test(nodeText(find('class-tool-gw-alpha'))), 'Saved gateway apps are connected');

  // Swap: picking whole gw parent swaps alpha + beta -> whole gw, keeps picker open, shows swap message.
  click('add-class-tool');
  const parentOpt = findNodes(find('tool-picker-list'), node => node.getAttribute('role') === 'option')[0];
  assert.match(nodeText(parentOpt), /⇄\s*Replaces alpha, beta/);
  parentOpt.dispatch('click');
  assert.ok(find('tool-picker-list'));
  assert.match(nodeText(find('tool-picker-message')), /⇄ coding now gets all of gw: 3 apps and 4 gateway tools\. Not saved yet\./);
  assert.deepEqual(structuredClone(ui.evaluate('draft.classes[0].tools')), [{ server: 'gw' }]);
  assert.ok(hasClass(find('class-tool-gw'), 'lit'));

  // Swap back: picking child alpha while whole gw is set swaps gw -> gw/alpha and keeps picker open.
  const alphaSwapOpt = findNodes(find('tool-picker-list'), node => node.getAttribute('role') === 'option')[1];
  assert.match(nodeText(alphaSwapOpt), /⇄\s*Replaces whole gw/);
  alphaSwapOpt.dispatch('click');
  assert.ok(find('tool-picker-list'));
  assert.match(nodeText(find('tool-picker-message')), /⇄ coding now gets only alpha from gw, without the other apps or the 4 gateway tools\. Not saved yet\./);
  assert.deepEqual(structuredClone(ui.evaluate('draft.classes[0].tools')), [{ server: 'gw/alpha' }]);
  await ui.evaluate('persist()');
  await waitFor(() => !ui.byId('panel').inert && config().classes[0].tools?.[0]?.server === 'gw/alpha');

  // Set editor saves gw/alpha and gw/gamma, and class using set shows "2 tools · 1 needs setup".
  click('new-tool-set');
  fill('set-name', 'research');
  click('add-set-tool');
  findNodes(find('tool-picker-list'), node => node.getAttribute('role') === 'option')[1].dispatch('click');
  click('add-set-tool');
  findNodes(find('tool-picker-list'), node => node.getAttribute('role') === 'option')[3].dispatch('click');
  assert.match(nodeText(find('set-tool-gw-gamma')), /Needs setup.*0 tools.*Set up ↗/);
  await ui.evaluate('persist()');
  await waitFor(() => !ui.byId('panel').inert && config().toolSets?.length === 1);
  assert.deepEqual(config().toolSets, [{ name: 'research', servers: ['gw/alpha', 'gw/gamma'] }]);

  click('class-select-0');
  click('add-class-tool');
  findNodes(find('tool-picker-list'), node => node.getAttribute('role') === 'option')[0].dispatch('click');
  const persistWithReview = async () => {
    await ui.evaluate('persist()');
    const confirmBtn = findNodes(ui.byId('tool-save-check'), node => node.tag === 'button' && nodeText(node) === 'Save')[0];
    if (confirmBtn) confirmBtn.dispatch('click');
  };
  await persistWithReview();
  await waitFor(() => !ui.byId('panel').inert && config().classes[0].tools?.some(r => r.set === 'research'));
  assert.match(nodeText(find('class-set-0')), /2 tools · 1 needs setup/);
  assert.match(nodeText(find('class-tools')), /2 tools · 1 needs setup/);

  // Rename gw -> gw2 rewrites gw/alpha and gw/gamma in classes and sets; saves cleanly.
  const gwActions = find('class-tool-gw-alpha-actions');
  gwActions.dispatch('click');
  findNodes(gwActions.parent, node => node.tag === 'button' && nodeText(node) === 'Rename gw…')[0].dispatch('click');
  fill('tool-form-name', 'gw2');
  await waitFor(() => !find('tool-form-submit').disabled);
  find('tool-form-submit').parent.parent.dispatch('submit');
  assert.deepEqual(structuredClone(ui.evaluate('draft.classes[0].tools')), [{ server: 'gw2/alpha' }, { set: 'research' }]);
  assert.deepEqual(structuredClone(ui.evaluate('draft.toolSets[0].servers')), ['gw2/alpha', 'gw2/gamma']);
  gwName = 'gw2';
  await persistWithReview();
  await waitFor(() => !ui.byId('panel').inert && config().toolServers?.[0]?.name === 'gw2');
  assert.deepEqual(config().classes[0].tools, [{ server: 'gw2/alpha' }, { set: 'research' }]);
  assert.deepEqual(config().toolSets, [{ name: 'research', servers: ['gw2/alpha', 'gw2/gamma'] }]);

  // A failed refresh from Connect apps preserves picks, while Classes stops using cached discovery.
  ui.byId('connect-button').dispatch('click');
  await ui.flush();
  ui.byId('host-select-sign-ins').dispatch('click');
  await ui.flush();
  gwFail = true;
  ui.byId('refresh-sign-ins').dispatch('click');
  await ui.flush();
  ui.byId('connect-button').dispatch('click');
  click('class-select-0');
  await ui.flush();
  assert.match(text(), /Couldn't list gw2's apps\. Showing your picks\./);
  assert.ok(find('retry-class-gateway-apps'));
  const alphaRow = () => find('class-tool-gw2-alpha');
  assert.match(nodeText(alphaRow()), /gw2\/\s*alpha.*(?:Checking…|Not checked).*Can't list apps/);

  renamedCatalog.resolve();
  await waitFor(() => /Signed in/.test(nodeText(alphaRow())), 'Renamed gateway sign-in is confirmed');
  const failedRow = alphaRow();
  assert.ok(failedRow);
  assert.ok(hasClass(failedRow, 'unk'));
  assert.match(nodeText(failedRow), /gw2\/\s*alpha.*Signed in.*Can't list apps/);
  const strip = findNodes(failedRow, node => hasClass(node, 'rstrip'))[0];
  assert.ok(strip && !hasClass(strip, 'held'));
  assert.match(nodeText(find('class-set-0')), /2 tools/);
  assert.doesNotMatch(nodeText(find('class-set-0')), /needs setup/);
  click('add-class-tool');
  const pickerText = nodeText(find('tool-picker-list'));
  assert.match(pickerText, /gw2.*Can't list apps/);
  assert.doesNotMatch(pickerText, /Connected|Needs setup|Set up ↗/);
  find('tool-search').dispatch('keydown', { key: 'Escape', preventDefault() {} });

  // Classes Retry keeps focus on Retry when failing, and moves focus to #class-tools-heading on success.
  find('retry-class-gateway-apps').focus();
  click('retry-class-gateway-apps');
  await ui.flush();
  assert.equal(ui.document.activeElement?.id, 'retry-class-gateway-apps');
  assert.ok(ui.byId('panel').contains(ui.document.activeElement));
  gwFail = false;
  click('retry-class-gateway-apps');
  await ui.flush();
  assert.equal(ui.document.activeElement?.id, 'class-tools-heading');
  assert.ok(ui.byId('panel').contains(ui.document.activeElement));

  // Set editor Retry keeps focus on Retry when failing, and moves focus to #set-members-heading on success.
  gwFail = true;
  await ui.evaluate('gatewayApps.load({ refresh: true })');
  await ui.flush();
  click('set-select-0');
  await ui.flush();
  assert.ok(find('retry-set-gateway-apps'));
  assert.match(nodeText(find('set-tool-gw2-gamma')), /gw2\/\s*gamma.*Can't list apps/);
  assert.doesNotMatch(nodeText(find('set-tool-gw2-gamma')), /Needs setup|Set up ↗/);
  find('retry-set-gateway-apps').focus();
  click('retry-set-gateway-apps');
  await ui.flush();
  assert.equal(ui.document.activeElement?.id, 'retry-set-gateway-apps');
  assert.ok(ui.byId('panel').contains(ui.document.activeElement));
  gwFail = false;
  click('retry-set-gateway-apps');
  await ui.flush();
  assert.equal(ui.document.activeElement?.id, 'set-members-heading');
  assert.ok(ui.byId('panel').contains(ui.document.activeElement));
  click('class-select-0');
  await ui.flush();

  // Deleting a referenced server prompts for confirmation, removes class & set refs (with Undo), and saves cleanly.
  click('add-class-tool');
  const delBtn = findNodes(find('tool-picker-list'), node => hasClass(node, 'pk-delete'))[0];
  assert.ok(delBtn);
  assert.equal(delBtn.getAttribute('aria-label'), 'Delete server gw2');
  delBtn.dispatch('click');
  assert.equal(ui.byId('dialog').open, true);
  assert.match(nodeText(ui.byId('dialog')), /Delete server gw2\?.*coding.*marketing.*set research.*Not saved yet\./);
  findNodes(ui.byId('dialog'), node => node.tag === 'button' && nodeText(node) === 'Cancel')[0].dispatch('click');
  assert.equal(ui.byId('dialog').open, false);
  assert.equal(ui.evaluate('draft.toolServers.length'), 1);

  findNodes(find('tool-picker-list'), node => hasClass(node, 'pk-delete'))[0].dispatch('click');
  assert.equal(ui.byId('dialog').open, true);
  findNodes(ui.byId('dialog'), node => node.tag === 'button' && nodeText(node) === 'Delete')[0].dispatch('click');
  assert.equal(ui.byId('dialog').open, false);
  assert.equal(ui.evaluate('draft.toolServers.length'), 0);
  assert.deepEqual(structuredClone(ui.evaluate('draft.classes[0].tools')), [{ set: 'research' }]);
  assert.deepEqual(structuredClone(ui.evaluate('draft.classes[1].tools')), []);
  assert.deepEqual(structuredClone(ui.evaluate('draft.toolSets[0].servers')), []);

  // Toast Undo restores the server and all removed class & set refs.
  findNodes(ui.byId('toast'), node => node.tag === 'button' && nodeText(node) === 'Undo')[0].dispatch('click');
  assert.equal(ui.evaluate('draft.toolServers.length'), 1);
  assert.deepEqual(structuredClone(ui.evaluate('draft.classes[0].tools')), [{ server: 'gw2/alpha' }, { set: 'research' }]);
  assert.deepEqual(structuredClone(ui.evaluate('draft.classes[1].tools')), [{ server: 'gw2' }]);
  assert.deepEqual(structuredClone(ui.evaluate('draft.toolSets[0].servers')), ['gw2/alpha', 'gw2/gamma']);

  // Confirm delete again and save cleanly.
  findNodes(find('tool-picker-list'), node => hasClass(node, 'pk-delete'))[0].dispatch('click');
  findNodes(ui.byId('dialog'), node => node.tag === 'button' && nodeText(node) === 'Delete')[0].dispatch('click');
  await persistWithReview();
  await waitFor(() => !ui.byId('panel').inert && config().toolServers?.length === 0);
  assert.deepEqual(config().classes[0].tools, [{ set: 'research' }]);
  assert.deepEqual(config().classes[1].tools ?? [], []);
  assert.deepEqual(config().toolSets, [{ name: 'research', servers: [] }]);

  // Deleting an unused saved server still deletes immediately without opening #dialog.
  ui.evaluate('draft.toolServers.push({ name: "unused-srv", type: "http", url: "https://unused.example/mcp" });');
  click('class-select-1');
  click('class-select-0');
  click('add-class-tool');
  const unusedDelBtn = findNodes(find('tool-picker-list'), node => hasClass(node, 'pk-delete'))[0];
  assert.ok(unusedDelBtn);
  assert.equal(unusedDelBtn.getAttribute('aria-label'), 'Delete unused server unused-srv');
  unusedDelBtn.dispatch('click');
  assert.equal(ui.byId('dialog').open, false);
  assert.equal(ui.evaluate('draft.toolServers.length'), 0);
});

test('a save keeps only populated model lists that still offer the saved models of unchanged accounts', () => {
  const ui = loadUi({ fetch: () => new Promise(() => {}), timers: { setTimeout: () => 0, clearTimeout: () => {} } });
  const account = id => ({ id, provider: 'claude', home: `home-${id}` });
  const config = (model = 'haiku', homeB = 'home-b') => ({
    version: 1,
    accounts: [account('a'), { ...account('b'), home: homeB }, account('c'), account('d'), account('e'), account('f')],
    classes: [
      { name: 'coding', routes: [{ account: 'a', model, effort: 'high' }, { account: 'b', model: 'haiku', effort: 'low' }] },
      { name: 'review', routes: [{ account: 'c', model: 'haiku', effort: 'low' }, { account: 'd', model: 'haiku', effort: 'low' },
        { account: 'e', model: 'opus', effort: 'low' }] },
    ],
  });
  const kept = () => ui.evaluate('[...catalog.keys()].sort().join(",")');
  const models = JSON.stringify([{ id: 'haiku', label: 'Haiku' }, { id: 'sonnet', label: 'Sonnet' }]);
  const fill = () => ui.evaluate(`catalog.clear();
    catalog.set('a', { loading: false, models: ${models} });
    catalog.set('b', { loading: false, models: ${models} });
    catalog.set('c', { loading: false, models: [] });
    catalog.set('d', { loading: false, error: 'Model list unavailable' });
    catalog.set('e', { loading: false, models: ${models} });
    catalog.set('f', { loading: true });
    catalog.set('gone', { loading: false, models: ${models} });`);

  ui.evaluate(`acceptConfig({ revision: 'r1', config: ${JSON.stringify(config())} })`);
  fill();
  // A class save: a and b stay. c came back empty, d failed, e lacks a saved model, f is still loading, gone was removed.
  ui.evaluate(`acceptConfig({ revision: 'r2', config: ${JSON.stringify(config('sonnet'))} })`);
  assert.equal(kept(), 'a,b');

  // A changed account loads again, and so does a list that lacks the newly saved model.
  fill();
  ui.evaluate(`acceptConfig({ revision: 'r3', config: ${JSON.stringify(config('opus', 'home-b2'))} })`);
  assert.equal(kept(), '');
});

test('Automatic opt-in and route controls require authentication, confirmation and current revisions', async t => {
  isolate(t);
  const { adaptiveConfig, makeCodexHomes } = await import('./adaptive-fixtures.mjs');
  const config = adaptiveConfig({ effort: 'high' });
  saveConfig(config);
  makeCodexHomes(process.env.XDG_CONFIG_HOME, config);
  const call = await startUiApi(t);
  await readStatus(call('models?account=codex'));
  await readStatus(call('doctor'));
  const view = async () => (await call('adaptive?class=coding')).json();
  const put = (data, auth = true) => readStatus(call('adaptive', 'PUT', auth, data));
  const { revision, configRevision } = await view();
  const request = { class: 'coding', action: 'mode', mode: 'automatic', revision, configRevision, confirm: true };
  assert.equal(await put(request, false), 401);
  assert.equal(await put({ ...request, confirm: false }), 400);
  assert.equal(await put({ ...request, evidence: '0'.repeat(16) }), 409);
  assert.equal(await put(request), 200);
  const v = await view();
  const pin = { class: 'coding', action: 'policy', policy: 'pin', configRevision, revision: v.revision,
    levels: ['high', 'medium'], catalogRevision: v.eligibility.catalogRevision, routeIndex: 0, confirm: true };
  assert.equal(await put(pin, false), 401);
  assert.equal(await put({ ...pin, routeIndex: undefined }), 400);
  assert.equal(await put({ ...pin, levels: ['medium', 'high'] }), 400);
  assert.equal(await put({ ...pin, catalogRevision: '0'.repeat(64) }), 409);
  assert.equal(await put(pin), 200);
  assert.equal(await put(pin), 409);
  assert.deepEqual((await view()).automatic.pinned, pin.levels);
});

function fusionUi() {
  const ui = loadUi({ fetch: () => new Promise(() => {}), timers: { setTimeout: () => 0, clearTimeout: () => {} } });
  const account = (id, provider) => ({ id, provider, home: `home-${id}` });
  const config = { version: 1,
    accounts: [account('claude-a', 'claude'), account('claude-b', 'claude'), account('codex-a', 'codex'), account('go-a', 'opencode-go')],
    groups: [{ name: 'pool', accounts: ['claude-a', 'claude-b'] }],
    classes: [
      { name: 'coding', routes: [{ account: 'claude-a', model: 'haiku', effort: 'high' }, { account: 'claude-b', model: 'haiku', effort: 'high' },
        { account: 'codex-a', model: 'sol', effort: 'high' }], tools: [{ server: 'github' }] },
      { name: 'research', routes: [{ account: 'go-a', model: 'opencode-go/glm', effort: 'high' }] },
      { name: 'empty', routes: [] },
    ] };
  ui.evaluate(`acceptConfig({ revision: 'r1', config: ${JSON.stringify(config)} }); checkRoutes = () => {}; updateRouteCard = () => {}; render = () => {}; slideRoutes = () => {};
    selected = draft.classes[0]; var one = draft.classes[0], go = draft.classes[1];`);
  return { ...ui, json: code => JSON.parse(ui.evaluate(`JSON.stringify(${code})`) ?? 'null') };
}

test('turning on Panel fills the team from the routes, and turning it off and on again changes nothing', () => {
  const { evaluate, json } = fusionUi();
  evaluate('setFusion(one, "panel")');
  assert.deepEqual(json('one.fusion'), { mode: 'panel', lead: { account: 'claude-a', model: 'haiku', effort: 'high' },
    members: [{ account: 'claude-a', model: 'haiku', effort: 'high' }, { account: 'codex-a', model: 'sol', effort: 'high' }] });
  // Seats are copies, so editing one never changes a saved route.
  evaluate('one.fusion.members[0].model = "opus"');
  assert.equal(json('one.routes[0].model'), 'haiku');
  evaluate('setFusion(one, "off")');
  assert.equal(json('isDirty()'), false);
  evaluate('setFusion(one, "panel")');
  assert.equal(json('one.fusion.members[0].model'), 'opus');

  // OpenCode Go can lead but can't be a member, so both members wait for a choice.
  evaluate('setFusion(go, "panel")');
  assert.deepEqual(json('[go.fusion.lead.account, go.fusion.members.map(seat => seat.account)]'), ['go-a', ['', '']]);
  assert.match(nodeText(evaluate('fusionSection(draft.classes[2], "classes[2]")')), /Add a route first\./);
  evaluate('setFusion(go, "off"); draft.accounts = draft.accounts.filter(account => account.provider === "opencode-go")');
  assert.match(nodeText(evaluate('fusionSection(go, "classes[1]")')), /needs? a Claude or Codex account/);
});

test('turning on Review picks a reviewer from another provider, and switching modes keeps the lead', () => {
  const { evaluate, json } = fusionUi();
  evaluate('setFusion(one, "review")');
  assert.deepEqual(json('one.fusion'), { mode: 'review', lead: { account: 'claude-a', model: 'haiku', effort: 'high' },
    reviewer: { account: 'codex-a', model: 'sol', effort: 'high' } });
  evaluate('one.fusion.lead.model = "opus"; one.fusion.reviewer.effort = "low"; setFusion(one, "panel")');
  assert.deepEqual(json('[one.fusion.mode, one.fusion.lead.model, one.fusion.members.map(seat => seat.account)]'), ['panel', 'opus', ['claude-a', 'codex-a']]);
  evaluate('one.fusion.lead.effort = "max"; setFusion(one, "off"); setFusion(one, "review")');
  assert.deepEqual(json('[one.fusion.lead, one.fusion.reviewer.effort]'), [{ account: 'claude-a', model: 'opus', effort: 'max' }, 'low']);
  assert.deepEqual(json('one.routes[0]'), { account: 'claude-a', model: 'haiku', effort: 'high' });

  // With one provider the reviewer is the first usable route, and with none it waits for a choice.
  evaluate('one.routes.pop(); one.fusion = undefined; keptTeams.delete(one); setFusion(one, "review"); setFusion(go, "review")');
  assert.equal(json('one.fusion.reviewer.account'), 'claude-a');
  assert.deepEqual(json('[go.fusion.lead.account, go.fusion.reviewer.account]'), ['go-a', '']);
  evaluate('validateDraft()');
  assert.deepEqual(json('[...errors.keys()].filter(key => key.includes("fusion"))'), ['classes[1].fusion.reviewer.account']);
  const section = nodeText(evaluate('fusionSection(one, "classes[0]", el("button"))'));
  assert.match(section, /2–3 turns.*In Multica it’s always 3.*The reviewer can read files.*a reviewer checks it.*Work.*Problems/s);
  evaluate(`seatStatuses.set(one.fusion.reviewer, { state: 'capped' })`);
  assert.match(nodeText(evaluate('teamDiagram(one, "classes[0]")')), /No review for now/);
});

test('one route or the lead is Next, and the lead is not tried twice', () => {
  const { evaluate, json } = fusionUi();
  evaluate('setFusion(one, "panel")');
  const next = (lead, ...routes) => {
    evaluate(`statuses = ${JSON.stringify(routes.map(state => ({ state })))}; if (one.fusion) seatStatuses.set(one.fusion.lead, { state: '${lead}' })`);
    return json('nextRoute(one)');
  };
  assert.deepEqual(json('one.routes.map(route => isLead(one, route))'), [true, false, false]);
  assert.equal(next('ready', 'ready', 'ready', 'ready'), -1);
  assert.equal(next('capped', 'capped', 'ready', 'ready'), 1);
  assert.equal(next('capped', 'capped', 'capped', 'ready'), 2);
  assert.equal(next('capped', 'capped', 'capped', 'capped'), -1);
  // The same account at another level is a real backup.
  evaluate('one.routes[0].effort = "low"');
  assert.equal(next('capped', 'ready', 'ready', 'ready'), 0);
  evaluate('one.fusion = undefined');
  assert.equal(next('ready', 'ready', 'ready', 'ready'), 0);
});

test('with Fusion on, the class page shows the team first and the saved routes under it as backups', () => {
  const { evaluate, json, byId } = fusionUi();
  const page = () => nodeText(evaluate('classEditor(one)'));
  const off = page();
  assert.match(off, /Routes tried in order.*if capped or down.*\+ Add fallback.*Fusion/s);
  assert.doesNotMatch(off, /Backups|Add backup/);

  evaluate('setFusion(one, "panel")');
  assert.equal(byId('announcer').textContent, 'Panel on. 2 saved routes back up the lead. Save to keep it.');
  const on = page();
  assert.match(on, /Fusion.*Member A.*Member B.*Lead.*Backups stay on standby unless the lead is capped or down.*\+ Add backup.*Tools/s);
  assert.doesNotMatch(on, /Routes tried|Add fallback|if capped or down/);
  // The route that matches the lead has no number, and a backup that's also on the team says so.
  assert.deepEqual(json('one.routes.map((_, index) => backupNumber(one, index) ?? null)'), [null, 1, 2]);
  assert.deepEqual(json('one.routes.map(route => teamJob(one, route) ?? null)'), [null, null, 'Member B']);
  assert.match(on, /codex-a.*also Member B/s);
  evaluate(`statuses = ['capped', 'capped', 'ready'].map(state => ({ state })); seatStatuses.set(one.fusion.lead, { state: 'capped' })`);
  assert.match(nodeText(evaluate('teamDiagram(one, "classes[0]")')), /Backup 2 leads for now/);

  evaluate('moveRoute(one, 1, 2, "handle")');
  assert.equal(byId('announcer').textContent, 'Backup moved to 2 of 2');
  evaluate('setFusion(one, "review")');
  assert.doesNotMatch(byId('announcer').textContent, /backup/, 'switching mode moves nothing');
  evaluate('setFusion(one, "off")');
  assert.match(page(), /Routes tried in order/);
});

test('Backups says none, without a cord, until there is a backup besides the lead’s own route', () => {
  const { evaluate, byId } = fusionUi();
  const section = () => evaluate('fusionSection(one, "classes[0]", el("button"))');
  const cord = () => !hasClass(section(), 'alone');
  evaluate('one.routes.splice(1); setFusion(one, "panel")');
  assert.doesNotMatch(byId('announcer').textContent, /backup/);
  assert.match(nodeText(section()), /Backups none/);
  assert.equal(cord(), false);
  evaluate('one.routes.push({ account: "", model: "", effort: null })');
  assert.match(nodeText(section()), /Backups stay on standby/);
  assert.equal(cord(), true);
  evaluate('one.routes = []; validateDraft()');
  assert.equal(cord(), false);
  assert.match(nodeText(section()), /Backups none A class needs at least one saved route, even with Fusion on\. It can be the same as the lead\..*Add at least one route\./s);
  // Fusion off never carries it.
  evaluate('one.fusion = undefined');
  assert.equal(cord(), true);
});

test('turning Fusion on counts only the saved routes that back up the lead', () => {
  const turnOn = (lead, routes) => {
    const { evaluate, byId } = fusionUi();
    evaluate(`one.routes.splice(${routes}); keptTeams.set(one, { lead: { account: 'claude-a', model: '${lead}', effort: 'high' } }); setFusion(one, 'panel')`);
    return byId('announcer').textContent.replace(/ (Save to keep it|Choose .*)\.$/, '');
  };
  assert.equal(turnOn('haiku', 3), 'Panel on. 2 saved routes back up the lead.');
  assert.equal(turnOn('haiku', 2), 'Panel on. 1 saved route backs up the lead.');
  assert.equal(turnOn('haiku', 1), 'Panel on.');
  assert.equal(turnOn('opus', 3), 'Panel on. Your saved routes are now the lead’s backups.');
  assert.equal(turnOn('opus', 1), 'Panel on. Your saved route is now the lead’s backup.');
});

test('the announcer is a plain live region, so Orca doesn’t drop a message sent while the page redraws', () => {
  const page = readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
  const [announcer] = page.match(/<div id="announcer"[^>]*>/);
  assert.match(announcer, / aria-live="polite" aria-atomic="true"/);
  assert.doesNotMatch(announcer, / role=/);
});

test('removing and restoring the route that matches the lead doesn’t call it a backup', () => {
  const { evaluate, byId } = fusionUi();
  evaluate('matchMedia = () => ({ matches: false })');
  const removal = index => {
    evaluate(`openRoute = one.routes[${index}]; var card = routeCard(one, one.routes[${index}], ${index}, 'classes[0]')`);
    const card = evaluate('card');
    const [cross] = findNodes(card, node => node.id === `route-${index}-remove`);
    const [remove] = findNodes(card, node => node.tag === 'button' && /^Remove (backup|saved route|route)$/.test(nodeText(node)));
    const words = [cross.getAttribute('title'), nodeText(remove)];
    remove.dispatch('click');
    words.push(nodeText(byId('toast')).split(' · ')[0]);
    assert.equal(byId('announcer').textContent, words.at(-1), 'the removal is spoken too');
    evaluate('undoRoute()');
    return [...words, byId('announcer').textContent];
  };
  assert.deepEqual(removal(0), ['Remove route (Delete)', 'Remove route', 'Route 1 removed', 'Route 1 restored']);
  evaluate('setFusion(one, "panel")');
  assert.deepEqual(removal(0), ['Remove saved route (Delete)', 'Remove saved route', 'Saved route removed', 'Saved route restored']);
  assert.deepEqual(removal(1), ['Remove backup (Delete)', 'Remove backup', 'Backup removed', 'Backup restored']);
});

test('a skipped-route notice counts backups apart from the lead', () => {
  const { evaluate } = fusionUi();
  const line = (...indexes) => evaluate(`skippedLine(one, ${JSON.stringify(indexes)}.map(index => one.routes[index]))`);
  assert.equal(line(0), '1 route skipped.');
  assert.equal(line(0, 1), '2 routes skipped.');
  evaluate('setFusion(one, "panel")');
  assert.equal(line(1), '1 backup skipped.');
  assert.equal(line(1, 2), '2 backups skipped.');
  assert.equal(line(0), 'The lead is skipped.');
  assert.equal(line(0, 0), 'The lead is skipped.');
  assert.equal(line(0, 1), 'The lead and 1 backup are skipped.');
});

test('an empty Fusion seat blocks saving, and deleting a group leaves its seat on the group’s first account', () => {
  const { evaluate, json } = fusionUi();
  evaluate('setFusion(go, "panel"); validateDraft()');
  assert.deepEqual(json('[...errors.keys()].filter(key => key.includes("fusion"))').map(key => key.replace(/\.(account|group)$/, '')),
    ['classes[1].fusion.members[0]', 'classes[1].fusion.members[1]']);
  evaluate('go.fusion.members = [{ group: "pool", model: "haiku", effort: "high" }, { account: "codex-a", model: "", effort: null }]; validateDraft()');
  assert.deepEqual(json('[...errors.keys()].filter(key => key.includes("fusion"))'), ['classes[1].fusion.members[1].model']);
  assert.deepEqual(json('groupClasses(draft.groups[0]).map(cls => cls.name)'), ['research']);
  evaluate(`var told; confirmDelete = (_title, message, _trigger, remove) => { told = [message].flat(9).filter(Boolean).join(''); remove(); };
    deleteGroup(draft.groups[0], groupClasses(draft.groups[0]), ['claude-b', 'claude-a'])`);
  assert.match(evaluate('told'), /Fusion uses claude-a in its place\./);
  assert.deepEqual(json('go.fusion.members[0]'), { model: 'haiku', effort: 'high', account: 'claude-a' });
});

test('Panel and Review say when the whole team is out, even if a saved route can take over', () => {
  const { evaluate, json } = fusionUi();
  const line = states => {
    evaluate(`teamSeats(one.fusion).forEach(({ seat }, index) => seatStatuses.set(seat, { state: ${JSON.stringify(states)}[index] }))`);
    return nodeText(evaluate('fusionLine(one)')[0]);
  };
  evaluate('setFusion(one, "panel")');
  assert.equal(line(['capped', 'ready', 'capped']), 'Two models answer separately. The lead compares them, then does the job.');
  assert.equal(line(['capped', 'capped', 'ready']), 'Both members are out, so the lead works alone for now.');
  assert.equal(line(['capped', 'capped', 'unchecked']), 'Both members are out, so the lead works alone for now.');
  assert.equal(line(['capped', 'capped', 'capped']), 'The whole team is out for now.');
  // A saved route isn't on the team, so the line stays true. The lead's card names the route that takes over.
  evaluate(`statuses = ['capped', 'ready', 'capped'].map(state => ({ state }))`);
  assert.equal(json('nextRoute(one)'), 1);
  assert.equal(nodeText(evaluate('fusionLine(one)')[0]), 'The whole team is out for now.');
  assert.match(nodeText(evaluate('teamDiagram(one, "classes[0]")')), /Backup 1 leads for now/);

  evaluate('setFusion(one, "review")');
  assert.match(line(['ready', 'capped']), /^The lead does the work, a reviewer checks it/);
  assert.match(line(['capped', 'ready']), /^The lead does the work, a reviewer checks it/);
  assert.equal(line(['capped', 'capped']), 'The whole team is out for now.');
});

test('Had failover shows a finishing turn that caps and hands off, but not the lead’s routine second turn', () => {
  const { evaluate } = loadUi();
  const attempt = (account, outcome, fusionPass) => ({ provider: 'claude', account, outcome, fusionPass });
  const failedOver = (...attempts) => evaluate(`hadFailover(${JSON.stringify({ attempts })})`);
  const [worked, finished] = [attempt('lead', 'ok'), attempt('lead', 'ok', 'finish')];
  const capped = attempt('lead', 'cap', 'finish');
  // Without Fusion, any second attempt is a failover.
  assert.equal(failedOver(worked), false);
  assert.equal(failedOver(attempt('lead', 'cap'), attempt('spare', 'ok')), true);
  assert.equal(failedOver(attempt('lead', 'skipped'), attempt('spare', 'other')), true);
  // A review, whether or not the lead could finish the fixes.
  assert.equal(failedOver(worked, finished), false);
  assert.equal(failedOver(worked, capped), false);
  // A backup in the finishing turn, or in the first one.
  assert.equal(failedOver(worked, capped, attempt('spare', 'ok', 'finish')), true);
  assert.equal(failedOver(attempt('lead', 'cap'), attempt('spare', 'ok'), attempt('spare', 'ok', 'finish')), true);
  assert.equal(failedOver(), false);
});

test('A Review run cancelled during the review says the lead finished its turn, and every other run keeps its wording', () => {
  const { evaluate } = loadUi();
  const attempt = (outcome, extra) => ({ provider: 'claude', account: 'claude-a', model: 'opus', effort: 'high', outcome, reason: outcome, ...extra });
  const backup = outcome => attempt(outcome, { account: 'codex-a', provider: 'codex', routeIndex: 1 });
  const member = (role, outcome) => ({ role, outcome, reason: outcome, started: '2026-01-01T00:00:20Z', ended: '2026-01-01T00:00:30Z', attempts: [] });
  const review = (...members) => ({ mode: 'review', result: 'solo', reason: 'Run cancelled', members });
  const stopped = member('reviewer', 'cancelled');
  const seen = (attempts, fusion, extra) => {
    const run = JSON.stringify({ run: 'r_stop', class: 'coding', outcome: 'failed', cancelled: true, started: '2026-01-01T00:00:00Z',
      ended: '2026-01-01T00:01:00Z', attempts, fusion, ...extra });
    return { row: nodeText(evaluate(`runRow(${run})`)), team: fusion?.members.length ? nodeText(evaluate(`teamBlock(${run})`)) : '',
      spoken: fusion ? evaluate(`teamPath(${run}).getAttribute('aria-label')`) : '' };
  };

  const during = seen([attempt('ok')], review(stopped));
  assert.match(during.row, /The lead finished its turn\. The review stopped early\./);
  assert.doesNotMatch(during.row, /No route completed/);
  assert.match(during.team, /Lead.*Turn complete.*Reviewer.*Stopped/s);
  assert.doesNotMatch(during.team, /Completed/);
  assert.equal(during.spoken, 'Lead turn complete, Reviewer stopped');

  const panel = { mode: 'panel', result: 'solo', reason: 'Run cancelled', members: [member('member', 'ok'), member('member', 'cancelled')] };
  for (const [name, attempts, fusion, extra] of [
    ['cancelled before the lead started', [], review()],
    ['cancelled before the lead finished', [attempt('other')], review()],
    ['cancelled in the finishing turn', [attempt('ok'), attempt('other', { fusionPass: 'finish' })], review(member('reviewer', 'ok'))],
    ['failed without a cancel', [attempt('ok'), attempt('other', { fusionPass: 'finish' })], review(member('reviewer', 'timeout')), { cancelled: undefined }],
    ['a backup did the work', [attempt('cap'), backup('ok')], review(stopped)],
    ['cancelled Panel run', [], panel],
    ['cancelled run without Fusion', [attempt('ok')]],
    ['failed run without Fusion', [attempt('other')], undefined, { cancelled: undefined }],
  ]) {
    const { row, team, spoken } = seen(attempts, fusion, extra);
    assert.match(row, /No route completed/, name);
    assert.doesNotMatch(row + team + spoken, /finished its turn|turn complete/i, name);
  }
  assert.match(seen([attempt('cap'), backup('ok')], review(stopped)).team, /Lead.*Capped.*Backup.*Completed/s);
  assert.match(seen([attempt('ok')], review(stopped), { outcome: 'review' }).row, /Stopped for review/);
  const finished = seen([attempt('ok')], review(member('reviewer', 'ok')), { outcome: 'ok', cancelled: undefined });
  assert.match(finished.row, /claude-a · opus/);
  assert.match(finished.team, /Lead.*Completed/s);
});

test('Runs and Analytics show a Fusion run as a team', () => {
  const { evaluate } = loadUi();
  const at = second => new Date(Date.parse('2026-01-01T00:00:00Z') + second * 1000).toISOString();
  const attempt = (provider, model, from, to, outcome = 'ok') => ({ provider, account: provider + '-a', model, effort: 'high', outcome,
    reason: outcome, started: at(from), ended: at(to), tokens: { input: 1000, output: 100 } });
  const claude = (from, to, outcome) => attempt('claude', 'opus', from, to, outcome);
  const codex = (from, to, outcome) => attempt('codex', 'astra', from, to, outcome);
  const member = (item, outcome = item.outcome) => ({ role: 'member', outcome, reason: outcome, started: item.started, ended: item.ended, attempts: [item] });
  const run = (result, reason, members, attempts) => JSON.stringify({ run: 'r_team', class: 'coding', outcome: 'ok', started: at(0), ended: at(60),
    attempts, fusion: { mode: 'panel', result, reason, members } });
  const partial = run('partial', 'Member B capped', [member(claude(0, 20)), member(codex(0, 5, 'cap'))], [claude(20, 60)]);
  const row = nodeText(evaluate(`runRow(${partial})`));
  assert.match(row, /Panel.*Partial.*Member B capped/);
  const block = nodeText(evaluate(`teamBlock(${partial}, [{ type: 'fusion_member', member: 1, role: 'member', outcome: 'ok', answer: 'Clear the timer first.' }])`));
  assert.match(block, /Member A.*20s.*Answered.*Member B.*5s.*Capped.*Lead.*40s.*Completed.*Member A’s answer.*Clear the timer first\./s);
  assert.doesNotMatch(block, /Member B’s answer|didn’t save/);
  // Someone who finished without a saved answer gets a reason. A capped member, or an expired timeline, doesn't.
  const team = (item, ...events) => nodeText(evaluate(`teamBlock(${item}, ${JSON.stringify(events.map(event => ({ type: 'fusion_member', member: 1, ...event })))})`));
  const answered = { role: 'member', outcome: 'ok' };
  assert.equal(team(partial, answered, { ...answered, member: 2 }).match(/Switchboard didn’t save the panel’s answers because they could quote the issue\./g).length, 1);
  assert.doesNotMatch(team(partial, { role: 'member', outcome: 'cap' }), /didn’t save/);
  assert.doesNotMatch(team(partial), /didn’t save/);
  const names = item => evaluate(`teamNames(${item}, attempt => attempt.model)`);
  assert.equal(names(partial), 'opus + astra, led by opus');
  // An arrow appears only when a backup took over from the lead.
  assert.equal(names(run('full', undefined, [member(claude(0, 20)), member(codex(0, 5))], [claude(20, 30, 'cap'), codex(30, 60)])),
    'opus + astra, led by opus → astra');
  assert.equal(names(run('solo', 'Follow-up message', [], [claude(0, 60)])), 'opus');

  // The lead's two turns share a row, before and after the review.
  const again = item => ({ ...item, fusionPass: 'finish' });
  const reviewer = { role: 'reviewer', outcome: 'ok', reason: 'Found problems', started: at(20), ended: at(30), attempts: [codex(20, 30)] };
  const review = attempts => JSON.stringify({ ...JSON.parse(run('full', undefined, [reviewer], attempts)), fusion: { mode: 'review', result: 'full', members: [reviewer] } });
  const full = review([claude(0, 20), again(claude(30, 60))]);
  assert.match(nodeText(evaluate(`teamBlock(${full}, [{ type: 'fusion_member', member: 1, role: 'reviewer', outcome: 'ok', answer: 'Wrong total.' }])`)),
    /Lead.*50s.*Completed.*Reviewer.*10s.*Found problems.*Reviewer’s notes.*Wrong total\./s);
  const reviewed = { role: 'reviewer', outcome: 'ok' };
  assert.match(team(full, reviewed), /Switchboard didn’t save these notes because they could quote your changes or the issue\./);
  assert.doesNotMatch(team(full, { ...reviewed, outcome: 'timeout' }), /didn’t save/);
  const notes = team(full, { ...reviewed, answer: 'Wrong total.\n**VERDICT: PROBLEMS**' });
  assert.match(notes, /Wrong total\./);
  assert.doesNotMatch(notes, /VERDICT|didn’t save/);
  assert.match(team(full, { ...reviewed, answer: 'Wrong total.\nVERDICT: MOSTLY CLEAN' }), /VERDICT: MOSTLY CLEAN/, 'an unclear verdict stays');
  assert.equal(evaluate(`teamPath(${full}).getAttribute('aria-label')`), 'Lead completed, Reviewer found problems');
  assert.equal(names(full), 'opus, reviewed by astra');
  const backup = review([claude(0, 20), again(claude(30, 40, 'cap')), { ...again(codex(40, 60)), routeIndex: 1 }]);
  assert.equal(evaluate(`teamPath(${backup}).getAttribute('aria-label')`), 'Lead capped, Reviewer found problems, Backup completed');
  assert.match(nodeText(evaluate(`runRow(${backup})`)), /codex-a · astra/, 'Ran on names whoever finished');
  const unreviewed = JSON.parse(review([claude(0, 20)]));
  Object.assign(unreviewed.fusion, { result: 'solo', members: [{ ...reviewer, outcome: 'cap', reason: 'capped' }] });
  assert.equal(names(JSON.stringify(unreviewed)), 'opus', 'a reviewer that capped reviewed nothing');

  // Someone stopped by a cancelled run didn't fail, so their badge is grey like "Stopped" in the open run.
  const badges = item => {
    const found = [];
    const visit = node => { if (/^at /.test(node?.className ?? '')) found.push(node.className); node?.children?.forEach(visit); };
    visit(evaluate(`teamPath(${item})`));
    return found;
  };
  const cancel = item => JSON.stringify({ ...JSON.parse(item), outcome: 'failed', cancelled: true });
  // Members are only joined to a lead that started.
  const wires = item => {
    let count = 0;
    const visit = node => { if (/^w( |$)/.test(node?.className ?? '')) count++; node?.children?.forEach(visit); };
    visit(evaluate(`teamPath(${item})`));
    return count;
  };
  assert.equal(wires(cancel(run('solo', 'Run cancelled', [member(claude(0, 20)), member(codex(0, 5, 'other'), 'cancelled')], []))), 0);
  assert.equal(wires(partial), 1);
  assert.deepEqual(badges(cancel(run('solo', 'Run cancelled', [member(claude(0, 20)), member(codex(0, 5, 'other'), 'cancelled')], []))), ['at ok', 'at stop']);
  assert.deepEqual(badges(cancel(run('full', undefined, [member(claude(0, 20)), member(codex(0, 5))], [claude(20, 30, 'other')]))), ['at ok', 'at ok', 'at stop']);
  assert.deepEqual(badges(run('partial', 'Member B failed', [member(claude(0, 20)), member(codex(0, 5, 'other'))], [claude(20, 60)])), ['at ok', 'at other', 'at ok']);
});

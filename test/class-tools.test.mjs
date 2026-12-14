import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fakeAgySignIn } from './fixtures/agy.mjs';
import { setTimeout as delay } from 'node:timers/promises';

import { appReferences, classToolsView, defaultToolCwd, mergeRunTools, resolveClassTools, toolReferences } from '../dist/class-tools.js';
import { loadConfig, saveConfig, splitToolRef, validateClassToolsDraft, validateConfig } from '../dist/config.js';
import { authEntry, readTokens, recordMcpServers, sha256, tokenPath, updateAuthEntry } from '../dist/mcp-auth.js';
import { readRuns, statePath } from '../dist/state.js';
import { atomicJson } from '../dist/storage.js';
import { readTimeline } from '../dist/timeline.js';
import { createUiServer } from '../dist/ui/server.js';
import { startOAuthMcpFixture } from './fixtures/oauth-mcp-server.mjs';
import { uiHeaders } from './ui-access.mjs';

const http = (name, url = 'https://' + name + '.example.test/mcp') => ({ name, type: 'http', url });
const stdio = (name, options = {}) => ({ name, type: 'stdio', command: 'fixture-tool', ...options });
const base = (tools, toolServers, toolSets) => ({
  version: 1,
  accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
  classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }], tools }],
  toolServers, toolSets,
});
const configFixture = () => base([{ set: 'marketing' }, { server: 'search' }, { server: 'docs' }],
  [http('search', 'HTTPS://SEARCH.EXAMPLE.TEST:443/mcp/'), http('analytics'), stdio('docs')],
  [{ name: 'marketing', servers: ['search', 'analytics'] }]);
const jsonFile = path => JSON.parse(readFileSync(path, 'utf8'));
const jsonLines = path => readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse);

test('class tools validate optional version 1 config and report precise rejection paths', () => {
  const original = JSON.parse(JSON.stringify(base()));
  assert.deepEqual(validateConfig(original), original);
  assert.deepEqual(validateConfig(configFixture()), configFixture());
  const invalid = [
    ['toolServers', cfg => { cfg.toolServers = Array(31).fill(http('a')); }],
    ['toolSets', cfg => { cfg.toolSets = Array(21).fill({ name: 'a', servers: [] }); }],
    ['toolSets[0].servers', cfg => { cfg.toolSets[0].servers = Array(31).fill('search'); }],
    ['classes[0].tools', cfg => { cfg.classes[0].tools = Array(31).fill({ server: 'search' }); }],
    ['toolServers[1].name', cfg => { cfg.toolServers[1].name = 'search'; }, /duplicate identifier/],
    ['toolSets[0].name', cfg => { cfg.toolSets[0].name = 'search'; }, /duplicate identifier/],
    ['toolSets[1].name', cfg => { cfg.toolSets.push(cfg.toolSets[0]); }, /duplicate identifier/],
    ['toolServers[0].type', cfg => { cfg.toolServers[0].type = 'sse'; }],
    ['toolServers[0].headers', cfg => { cfg.toolServers[0].headers = {}; }, /add keys in Switchboard → Connect apps, not in config/],
    ['toolServers[2].env', cfg => { cfg.toolServers[2].env = {}; }, /add keys in Switchboard → Connect apps, not in config/],
    ['toolServers[2].extra', cfg => { cfg.toolServers[2].extra = ''; }, /add keys in Switchboard → Connect apps, not in config/],
    ['toolServers[2].args', cfg => { cfg.toolServers[2].args = Array(65).fill(''); }],
    ['toolSets[0].servers[1]', cfg => { cfg.toolSets[0].servers[1] = 'missing'; }, /unknown server missing/],
    ['toolSets[0].servers[1]', cfg => { cfg.toolSets[0].servers[1] = 'search'; }, /duplicate identifier/],
    ['classes[0].tools[0]', cfg => { cfg.classes[0].tools[0].server = 'search'; }, /exactly one/],
    ['classes[0].tools[0]', cfg => { cfg.classes[0].tools[0] = {}; }, /exactly one/],
    ['classes[0].tools[0].set', cfg => { cfg.classes[0].tools[0].set = 'missing'; }, /unknown set missing/],
    ['classes[0].tools[1].server', cfg => { cfg.classes[0].tools[1].server = 'missing'; }, /unknown server missing/],
    ['classes[0].tools[2]', cfg => { cfg.classes[0].tools[2].server = 'search'; }, /duplicate identifier/],
  ];
  for (const name of ['', 'a.b', 'x\n', 'a'.repeat(65), '__proto__', 'constructor', 'prototype']) {
    invalid.push(['toolServers[0].name', cfg => { cfg.toolServers[0].name = name; }]);
  }
  for (const url of ['not a URL', 'http://remote.example.test/mcp', 'https://u:p@example.test/mcp',
    'https://example.test/mcp?', 'https://example.test/mcp#', 'https://example.test/' + 'a'.repeat(2049)]) {
    invalid.push(['toolServers[0].url', cfg => { cfg.toolServers[0].url = url; }, /expected an https URL/]);
  }
  for (const command of ['', './local', 'bin/tool', 'a\0b', 'tool\n']) {
    invalid.push(['toolServers[2].command', cfg => { cfg.toolServers[2].command = command; }]);
  }
  for (const cwd of ['relative', '/folder/../tool', '/fold\0er']) {
    invalid.push(['toolServers[2].cwd', cfg => { cfg.toolServers[2].cwd = cwd; }]);
  }
  for (const arg of [3, 'a'.repeat(4097), 'a\0b']) {
    invalid.push(['toolServers[2].args[0]', cfg => { cfg.toolServers[2].args = [arg]; }]);
  }
  for (const [path, edit, message] of invalid) {
    const cfg = configFixture();
    edit(cfg);
    assert.throws(() => validateConfig(cfg), error => error.path === path && (!message || message.test(error.message)), path);
  }
});

test('class tools expand in order, keep every source, and merge safely with host tools', () => {
  const cfg = validateConfig(configFixture());
  const [search, analytics, docs] = resolveClassTools(cfg, cfg.classes[0]);
  assert.deepEqual([search, analytics, docs], [
    { server: { ...http('search'), headers: {} }, from: [{ kind: 'set', set: 'marketing' }, { kind: 'direct' }] },
    { server: { ...http('analytics'), headers: {} }, from: [{ kind: 'set', set: 'marketing' }] },
    { server: { ...stdio('docs'), args: [], env: {}, cwd: defaultToolCwd() }, from: [{ kind: 'direct' }] },
  ]);
  const host = { ...http('search', search.server.url + '/'), headers: { Authorization: 'Bearer fixture' } };
  const sibling = { ...http('other'), headers: {} };
  const merge = (status, original = host) => mergeRunTools([original, sibling], [], [search, docs], () => status === undefined ? undefined : { status });
  const replaced = merge('signed-in');
  assert.deepEqual(replaced.servers, [sibling, search.server, docs.server]);
  assert.deepEqual(replaced.classServers, [search.server, docs.server]);
  assert.deepEqual(replaced.record.replaced, ['search']);
  for (const [status, original, cause] of [
    ['needs-sign-in', host, 'sign-in required'],
    ['sign-in-again', host, 'sign-in required'],
    ['open', host, 'name conflict'],
    ['unknown', host, 'name conflict'],
    ['unsupported', host, 'name conflict'],
    ['signed-in', { ...host, url: sibling.url }, 'name conflict'],
  ]) {
    const result = merge(status, original);
    assert.deepEqual(result.servers, [original, sibling, docs.server]);
    assert.deepEqual(result.record.withheld, [{ name: 'search', cause }]);
    assert.equal(result.record.replaced, undefined);
  }
  for (const original of [{ ...docs.server, env: { KEY: 'fixture' } }, { ...docs.server, cwd: undefined }]) {
    assert.deepEqual(mergeRunTools([original], [], [docs], () => undefined).servers, [original]);
    assert.deepEqual(mergeRunTools([original], [], [docs], () => undefined).record.withheld,
      [{ name: 'docs', cause: 'name conflict' }]);
  }
  assert.deepEqual(mergeRunTools([docs.server], [], [docs], () => undefined).record.replaced, ['docs']);
  assert.deepEqual(mergeRunTools(undefined, ['search'], [search], () => ({ status: 'signed-in' })).record.withheld,
    [{ name: 'search', cause: 'name conflict' }]);
});

const models = { claude: 'haiku', codex: 'gpt-6.2-sol', 'opencode-go': 'opencode-go/deepseek-v4.1-flash', agy: 'gemini-3.8-flash' };
const efforts = { claude: null, codex: 'xhigh', 'opencode-go': 'max', agy: 'low' };

function isolated(t, routes = [['claude', 'mcp-snapshot']]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'switchboard-class-tools-')));
  const cwd = join(root, 'work');
  const host = join(root, 'host');
  const config = join(root, 'config');
  const home = join(root, 'home');
  for (const path of [cwd, host, config, home]) mkdirSync(path, { mode: 0o700 });
  const env = { XDG_CONFIG_HOME: config, XDG_STATE_HOME: join(root, 'state') };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const draft = base([]);
  draft.accounts = routes.map(([provider, mode], i) => {
    const opencode = provider === 'opencode-go';
    const account = { id: 'fixture-' + i, provider, home: mode, bin: resolve('test/fake-cli', opencode ? 'opencode' : provider),
      ...(opencode && { overageOffConfirmed: true }), ...(provider === 'agy' && { riskAccepted: true }) };
    const accountDir = join(config, 'switchboard', mode);
    mkdirSync(accountDir, { recursive: true });
    if (provider === 'agy') fakeAgySignIn(accountDir);
    if (opencode) atomicJson(join(accountDir, 'data/opencode/auth.json'), { 'opencode-go': { type: 'api', key: 'fixture-go-key' } });
    return account;
  });
  draft.classes[0].routes = draft.accounts.map(({ id, provider }) => ({ account: id, model: models[provider], effort: efforts[provider] }));
  const childEnv = { ...env, HOME: home, PATH: process.env.PATH, TMPDIR: root };
  const settings = join(host, 'mcp.json');
  const child = (entry, args, extraEnv) => spawn(process.execPath,
    ['--import', resolve('test/go-usage-stub.mjs'), resolve(entry), ...args],
    { cwd, env: { ...childEnv, ...extraEnv }, timeout: 20_000 });
  const cli = (...args) => execFileSync(process.execPath, [resolve('dist/cli.js'), ...args], { cwd, env: childEnv, encoding: 'utf8', timeout: 10000 });
  async function shim({ name = 'coding', hostTools, inline = false, path = childEnv.PATH } = {}) {
    const extra = [];
    if (hostTools) {
      const source = typeof hostTools === 'string' ? hostTools : JSON.stringify({ mcpServers: hostTools });
      if (!inline) writeFileSync(settings, source, { mode: 0o600 });
      extra.push('--strict-mcp-config', '--mcp-config', inline ? source : settings);
    }
    const proc = child('dist/shim/claude.js',
      ['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--model', name, ...extra],
      { PATH: path });
    let stdout = '', stderr = '';
    proc.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    proc.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    proc.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content: 'start here' } }) + '\n');
    const [code, signal] = await once(proc, 'close');
    assert.equal(signal, null, stderr);
    const log = readRuns(1)[0];
    return { code, stdout, stderr, log, timeline: readTimeline(log.run) };
  }
  return { root, cwd, draft, child, cli, shim };
}

async function settings(t) {
  const keys = new Map();
  const store = {
    async setKey(id, key) { keys.set(id, key); },
    async getKey(id) { return keys.get(id); },
    async deleteKey(id) { keys.delete(id); },
  };
  const fixtureFetch = (url, options) => {
    assert.equal(new URL(url).hostname, '127.0.0.1', 'only fixture URLs may be fetched');
    return fetch(url, options);
  };
  const { server, connectKey } = createUiServer({ mcpAuth: { store, fetch: fixtureFetch } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(origin, connectKey);
  const api = (path, payload, method = 'POST') => fetch(origin + '/api/' + path, {
    method: payload === undefined ? 'GET' : method,
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload), signal: AbortSignal.timeout(5000),
  });
  async function save(config) {
    const { revision } = await (await api('config')).json();
    const response = await api('config', { config, revision }, 'PUT');
    assert.equal(response.status, 200, await response.clone().text());
  }
  async function signIn(resource) {
    const response = await api('mcp-auth/sign-in', { resource });
    assert.equal(response.status, 200, await response.clone().text());
    const { authorizeUrl } = await response.json();
    const grant = await fetch(authorizeUrl, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
    assert.equal(grant.status, 302);
    assert.equal((await fetch(grant.headers.get('location'), { signal: AbortSignal.timeout(5000) })).status, 200);
  }
  return { api, keys, origin, save, signIn };
}

const setTools = (draft, servers) => {
  draft.toolServers = servers;
  draft.classes[0].tools = servers.map(({ name }) => ({ server: name }));
};

for (const major of [1, 2]) {
  test('class tools reach Codex, OpenCode Go v' + major + ', and Claude on fallback with an isolated stdio cwd', async t => {
    const go = (major === 1 ? 'go-mcp' : 'go-v2-mcp') + '-class-cap';
    const f = isolated(t, [['codex', 'mcp-host-class-cap'], ['opencode-go', go], ['claude', 'mcp-class-snapshot']]);
    const trusted = join(f.root, 'bin');
    const untrusted = join(f.cwd, 'node_modules/.bin');
    mkdirSync(trusted);
    mkdirSync(untrusted, { recursive: true });
    const cdRecords = join(f.root, 'tool-cwds');
    const marker = join(f.cwd, 'workspace-tool-ran');
    writeFileSync(join(trusted, 'fixture-tool'), '#!/bin/sh\n/bin/pwd -P >> "$1"\n', { mode: 0o700 });
    writeFileSync(join(untrusted, 'fixture-tool'), '#!/bin/sh\n/usr/bin/touch ' + marker + '\n', { mode: 0o700 });
    writeFileSync(join(f.cwd, 'package.json'), '{}');
    writeFileSync(join(f.cwd, '.npmrc'), 'ignore-scripts=true\n');
    const gw = http('gw', 'https://gw.example.test/mcp');
    f.draft.toolServers = [http('search'), stdio('docs', { args: [cdRecords] }), gw];
    f.draft.classes[0].tools = [{ server: 'search' }, { server: 'docs' }, { server: 'gw/alpha' }];
    saveConfig(f.draft);
    await recordMcpServers([{ ...gw, headers: {} }], 'switchboard');
    await updateAuthEntry(gw.url, entry => { entry.status = 'signed-in'; entry.auth = 'oauth'; });
    assert.deepEqual(loadConfig(), JSON.parse(JSON.stringify(f.draft)));
    const local = String.raw`"loc\u0061l" : { "command" : "host-fixture", "args" : [ "\u0061" ],
      "env" : { "HOST_NOTE" : "opaque value" }, "privateField" : { "order" : [2, 1], "text" : "},\"{" } }`;
    const legacy = `"legacy" : { "type" : "sse", "url" : "https://host.example.test/events" }`;
    const raw = `{ "mcpServers" : { ${local}, ${legacy} } }`;
    const run = await f.shim({ hostTools: raw, path: [untrusted, trusted, process.env.PATH].join(':') });
    assert.equal(run.code, 0, run.stderr + '\n' + run.stdout);
    assert.deepEqual(run.log.attempts.map(({ provider, outcome }) => [provider, outcome]),
      [['codex', 'cap'], ['opencode-go', 'cap'], ['claude', 'ok']]);
    const codex = jsonFile(join(f.cwd, 'codex-host-mcp.json'));
    const goRecords = jsonLines(join(f.cwd, 'go-mcp.jsonl'));
    const goMcp = major === 1 ? goRecords[0].mcp : Object.fromEntries(goRecords.map(row => [row.name, row.config]));
    const claudeSnapshot = readFileSync(join(f.cwd, 'claude-mcp-snapshot.json'));
    const claude = JSON.parse(claudeSnapshot).mcpServers;
    for (const config of [codex, goMcp, claude]) {
      assert.deepEqual(Object.keys(config).filter(name => name !== 'legacy'), ['local', 'search', 'docs', 'gw']);
      assert.equal(config.search.url, f.draft.toolServers[0].url);
      assert.equal(config.gw.url, undefined);
      const gwEnv = config.gw.env ?? config.gw.environment;
      assert.equal(gwEnv.SWITCHBOARD_MCP_APPS, 'alpha');
      assert.equal(gwEnv.SWITCHBOARD_MCP_URL, gw.url);
    }
    assert.ok(!JSON.stringify({ codex, goMcp, claude }).includes('"url":"' + gw.url));
    assert.ok(claudeSnapshot.includes(Buffer.from(local)), 'Claude rewrote the local host entry bytes');
    assert.ok(claudeSnapshot.includes(Buffer.from(legacy)), 'Claude rewrote the skipped host entry bytes');
    const dir = realpathSync(defaultToolCwd());
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.deepEqual(readFileSync(cdRecords, 'utf8').trim().split('\n'), [dir, dir, dir]);
    assert.equal(existsSync(marker), false);
    assert.deepEqual(run.log.tools, {
      host: ['local', 'legacy'], class: ['search', 'docs', 'gw'], apps: [{ name: 'gw', apps: ['alpha'] }],
    });
    for (const artifact of [JSON.stringify(run.log), JSON.stringify(run.timeline), run.stderr, f.cli('doctor', '--json')]) {
      for (const secret of [f.draft.toolServers[0].url, gw.url, cdRecords, dir, 'fixture-tool', 'opaque value']) {
        assert.equal(artifact.includes(secret), false, 'tool details in diagnostics');
      }
    }
    assert.match(f.cli('log', '--last', '1'), /class tools: search, docs, gw \(apps gw: alpha\)/);

    // An explicit folder is carried through the Claude wrapper as well.
    if (major === 1) {
      const explicit = join(f.root, 'explicit');
      mkdirSync(explicit);
      f.draft.classes[0].routes = f.draft.classes[0].routes.slice(-1);
      f.draft.toolServers[1].cwd = explicit;
      saveConfig(f.draft);
      assert.equal((await f.shim({ path: [untrusted, trusted, process.env.PATH].join(':') })).code, 0);
      assert.equal(readFileSync(cdRecords, 'utf8').trim().split('\n').at(-1), explicit);
    }
  });
}

test('class tools preserve raw skipped Claude entries and replace a signed-in same-target entry', async t => {
  const f = isolated(t);
  setTools(f.draft, [http('search')]);
  f.draft.classes[0].requiredHostTools = ['search'];
  saveConfig(f.draft);
  const legacy = { type: 'sse', url: 'https://legacy.example.test/events' };
  const run = await f.shim({ hostTools: { search: legacy } });
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(jsonFile(join(f.cwd, 'claude-mcp-snapshot.json')).mcpServers, { search: legacy });
  assert.deepEqual(run.log.tools.withheld, [{ name: 'search', cause: 'name conflict' }]);
  assert.ok(run.timeline.some(event => event.type === 'host_tool_unavailable' && event.source === 'class' &&
    event.name === 'search' && event.cause === 'name conflict'));

  const [search] = f.draft.toolServers;
  await recordMcpServers([{ ...search, headers: {} }], 'multica');
  await updateAuthEntry(search.url, entry => { entry.status = 'signed-in'; });
  const hostSearch = `"search" : { "type" : "http", "url" : ${JSON.stringify(search.url + '/')},
    "headers" : { "Authorization" : "Bearer fixture" } }`;
  const neighbor = String.raw`"neighbor" : { "command" : "host-fixture", "args" : [ "\u0061" ] }`;
  const raw = `{ "mcpServers" : { ${hostSearch}, ${neighbor} } }`;
  const replaced = await f.shim({ hostTools: raw, inline: true });
  assert.equal(replaced.code, 0, replaced.stderr);
  assert.deepEqual(replaced.log.tools.replaced, ['search']);
  const snapshot = readFileSync(join(f.cwd, 'claude-mcp-snapshot.json'));
  const providerConfig = JSON.parse(snapshot).mcpServers;
  assert.ok(snapshot.includes(Buffer.from(neighbor)), 'Claude rewrote the neighboring host entry bytes');
  assert.ok(!snapshot.includes(Buffer.from('Bearer fixture')), 'Claude copied the replaced host credentials');
  assert.equal(providerConfig.search.env.SWITCHBOARD_MCP_URL, search.url);
  assert.equal(providerConfig.search.env.SWITCHBOARD_MCP_HEADERS, undefined);
});

test('class tools redact command, cwd, arguments and URL from a provider failure', async t => {
  const f = isolated(t, [['codex', 'mcp-host-class-echo']]);
  const secret = 'fixture-opaque-argument-value';
  const command = join(f.root, 'private-command');
  const url = 'https://class-fixture.example.test/mcp';
  const folder = join(f.root, 'tool-folder');
  setTools(f.draft, [http('search', url), stdio('docs', { command, cwd: folder, args: ['--api-key=' + secret] })]);
  saveConfig(f.draft);
  const run = await f.shim();
  assert.notEqual(run.code, 0);
  const snapshot = jsonFile(join(f.cwd, 'codex-host-mcp.json'));
  assert.deepEqual(snapshot.docs.args, ['--api-key=' + secret]);
  assert.match(run.log.attempts[0].reason, /\[redacted\]/);
  const artifacts = [readFileSync(statePath('runs.jsonl'), 'utf8'), JSON.stringify(run.timeline), run.stderr, run.stdout,
    f.cli('doctor', '--json')];
  for (const value of [secret, command, url, folder]) assert.ok(artifacts.every(artifact => !artifact.includes(value)));
});

test('class tools refuse an unusable default directory without disclosing its path', async t => {
  const f = isolated(t);
  setTools(f.draft, [stdio('docs')]);
  saveConfig(f.draft);
  mkdirSync(statePath('.'), { recursive: true, mode: 0o700 });
  writeFileSync(defaultToolCwd(), 'not a directory');
  const run = await f.shim();
  assert.equal(run.code, 1);
  assert.deepEqual(run.log.attempts, []);
  assert.match(run.stdout, /could not use its private folder/);
  assert.ok(!JSON.stringify(run).includes(defaultToolCwd()));
});

test('class tools gates known sign-ins before any attempt when required, and records optional withholding', async t => {
  const f = isolated(t);
  const search = http('search');
  setTools(f.draft, [search]);
  await recordMcpServers([{ ...search, headers: {} }], 'multica');
  await updateAuthEntry(search.url, entry => { entry.status = 'sign-in-again'; });
  for (const name of ['search', '*']) {
    f.draft.classes[0].requiredHostTools = [name];
    saveConfig(f.draft);
    const run = await f.shim();
    assert.equal(run.code, 1);
    assert.deepEqual(run.log.attempts, []);
    assert.match(run.stdout, /search needs you to sign in in Switchboard/);
  }
  delete f.draft.classes[0].requiredHostTools;
  saveConfig(f.draft);
  const run = await f.shim();
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.log.tools.withheld, [{ name: 'search', cause: 'sign-in required' }]);
  assert.ok(run.timeline.some(event => event.type === 'host_tool_unavailable' && event.source === 'class' &&
    event.name === 'search' && event.cause === 'sign-in required' && !event.required));
});

test('class tools allow ordinary and automatic agy routes and skip agy for required class tools', async t => {
  const f = isolated(t, [['agy', 'ok'], ['agy', 'backup'], ['claude', 'mcp-snapshot']]);
  setTools(f.draft, [http('search')]);
  const [first, , fallback] = f.draft.classes[0].routes;
  f.draft.groups = [{ name: 'auto-agy', mode: 'auto', accounts: ['fixture-0', 'fixture-1'] }];
  const automatic = { group: 'auto-agy', model: first.model, effort: first.effort };
  for (const primary of [first, automatic]) {
    f.draft.classes[0].routes = [primary, fallback];
    saveConfig(f.draft);
    const attempted = await f.shim();
    assert.deepEqual(attempted.log.attempts.map(({ provider, outcome }) => [provider, outcome]), [['agy', 'ok']]);
    assert.deepEqual(attempted.log.tools.skipped, [{ name: 'search', provider: 'agy', cause: 'unsupported by this provider' }]);
    assert.equal(attempted.timeline.some(event => event.type === 'auto_order'), primary === automatic);
  }
  f.draft.classes[0].routes = [first, fallback];
  f.draft.classes[0].requiredHostTools = ['*'];
  saveConfig(f.draft);
  const required = await f.shim();
  assert.deepEqual(required.log.attempts.map(({ provider, outcome, reason }) => [provider, outcome, reason]),
    [['agy', 'skipped', 'required tools unsupported by this provider'], ['claude', 'ok', required.log.attempts[1].reason]]);
});

async function acpRun(f, hostTools = []) {
  const child = f.child('dist/cli.js', ['acp', 'coding']);
  const close = once(child, 'close');
  const messages = [];
  const lines = createInterface({ input: child.stdout });
  const replies = new Map();
  lines.on('line', line => {
    const data = JSON.parse(line);
    if (data.id !== undefined) replies.get(data.id)?.(data);
    else if (data.method === 'session/update' && data.params.update.sessionUpdate === 'agent_message_chunk') {
      messages.push(data.params.update.content.text);
    }
  });
  let index = 0;
  function call(method, params) {
    const id = ++index;
    return new Promise((reply, reject) => {
      const timer = setTimeout(() => reject(new Error(method + ' timed out')), 5000);
      replies.set(id, result => { clearTimeout(timer); replies.delete(id); reply(result); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  try {
    await call('initialize', { protocolVersion: 1, clientInfo: { name: 'fixture client' } });
    const { result, error } = await call('session/new', { cwd: f.cwd, mcpServers: hostTools });
    assert.ok(result, JSON.stringify(error));
    const response = await call('session/prompt', { sessionId: result.sessionId, prompt: [{ type: 'text', text: 'start here' }] });
    assert.equal(response.result?.stopReason, 'end_turn', JSON.stringify(response));
    return { messages, log: readRuns(1)[0] };
  } finally {
    child.stdin.end();
    await close;
  }
}

test('class tools notify OpenBot once for missing sign-in, and keep conflicts quiet', async t => {
  const f = isolated(t, [['agy', 'ok'], ['codex', 'mcp-capture']]);
  const search = http('search');
  const other = http('collision');
  setTools(f.draft, [search, other]);
  saveConfig(f.draft);
  await recordMcpServers([{ ...search, headers: {} }], 'acp');
  await updateAuthEntry(search.url, row => { row.status = 'needs-sign-in'; });
  const host = { ...http('collision', 'https://host.example.test/mcp'), headers: [] };
  const { messages, log } = await acpRun(f, [host]);
  assert.deepEqual(log.attempts.map(({ reason }) => reason)[0], 'host tools unsupported by this provider');
  assert.deepEqual(messages.filter(message => message.includes('continuing without')), [
    'Switchboard: continuing without search (sign-in required). Sign in to it in Switchboard → Connect apps.\n\n',
  ]);
  assert.deepEqual(log.tools.withheld, [
    { name: 'search', cause: 'sign-in required' }, { name: 'collision', cause: 'name conflict' },
  ]);
});

test('class tools API shows the draft and saved index with no requests to draft-only URLs', async t => {
  const f = isolated(t, [['agy', 'ok']]);
  const oauth = await startOAuthMcpFixture();
  t.after(oauth.close);
  const ui = await settings(t);
  const seen = { ...http('seen', 'https://host.example.test/mcp'), headers: {} };
  await recordMcpServers([seen], 'multica');
  const draft = f.draft;
  draft.toolServers = [http('seen', oauth.resource + '/'), stdio('local', { command: process.execPath }),
    stdio('in-repo', { command: 'fixture-nonexistent', cwd: f.cwd })];
  execFileSync('git', ['init', '-q', f.cwd]);
  draft.toolSets = [{ name: 'bundle', servers: ['seen', 'local'] }];
  draft.classes[0].tools = [{ set: 'bundle' }, { server: 'seen' }, { server: 'in-repo' }];

  const forbidden = await fetch(ui.origin + '/api/class-tools', {
    method: 'POST', headers: { Origin: ui.origin, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(forbidden.status, 401);
  const wrong = await ui.api('class-tools', { config: { ...draft, toolServers: [{ ...draft.toolServers[0], headers: {} }] } });
  assert.equal(wrong.status, 400);
  assert.equal((await wrong.json()).field, 'toolServers[0].headers');
  const { revision } = await (await ui.api('config')).json();
  const unfinished = structuredClone(draft);
  unfinished.classes[0].routes = [];
  assert.equal((await ui.api('class-tools', { config: unfinished })).status, 200);
  assert.equal((await ui.api('config', { revision, config: unfinished }, 'PUT')).status, 422);
  const badSave = await ui.api('config', { revision, config: { ...draft, toolServers: [http('seen', oauth.resource + '?q=1')] } }, 'PUT');
  assert.equal(badSave.status, 400);
  assert.equal((await badSave.json()).field, 'toolServers[0].url');
  for (let repeat = 0; repeat < 3; repeat++) {
    const response = await ui.api('class-tools', { config: draft });
    assert.equal(response.status, 200, await response.clone().text());
    const { catalog, classes, oauthSupported } = await response.json();
    assert.equal(oauthSupported, true);
    assert.deepEqual(catalog.map(({ name, saved, inDraft, status }) => ({ name, saved, inDraft, status })), [
      { name: 'seen', saved: false, inDraft: true, status: 'unknown' },
      { name: 'local', saved: false, inDraft: true, status: 'local' },
      { name: 'in-repo', saved: false, inDraft: true, status: 'local' },
      { name: 'seen', saved: false, inDraft: false, status: 'unknown' },
    ]);
    assert.deepEqual(catalog.at(-1).seenAs, ['seen']);
    assert.deepEqual(catalog.at(-1).hosts, ['multica']);
    assert.equal(catalog[0].url, oauth.resource);
    assert.equal(catalog[1].resolvedCommand, realpathSync(process.execPath));
    assert.equal(catalog[1].cwd, defaultToolCwd());
    assert.equal(catalog[1].cwdDefault, true);
    assert.equal(catalog[2].resolvedCommand, null);
    assert.equal(catalog[2].inCheckout.cwd, true);
    assert.deepEqual(classes[0].tools[0], {
      name: 'seen', status: 'unknown', from: [{ kind: 'set', set: 'bundle' }, { kind: 'direct' }],
      warnings: [{ provider: 'agy', cause: 'unsupported by this provider' }],
      conflict: { hostUrls: [seen.url], lastRun: false },
    });
    assert.equal((await ui.api('mcp-auth')).status, 200);
  }
  assert.equal((await (await ui.api('mcp-auth/sign-in', { resource: oauth.resource })).json()).error, 'unknown_server');
  assert.deepEqual(oauth.requests, []);

  await ui.save(draft);
  assert.deepEqual(oauth.requests, []);
  assert.deepEqual(authEntry(oauth.resource).hosts, ['switchboard']);
  assert.equal((await ui.api('mcp-auth')).status, 200);
  for (let attempt = 0; !oauth.requests.length && attempt < 100; attempt++) await delay(10);
  assert.equal(oauth.requests[0]?.body?.method, 'initialize');
  await ui.signIn(oauth.resource);
  assert.equal(authEntry(oauth.resource).status, 'signed-in');
});

test('class tools share a sign-in across classes and fallback and retain the token after removal', async t => {
  const f = isolated(t, [['codex', 'mcp-host-oauth-cap'], ['opencode-go', 'go-mcp-oauth']]);
  const oauth = await startOAuthMcpFixture();
  t.after(oauth.close);
  const ui = await settings(t);
  f.draft.toolServers = [http('echo', oauth.resource + '/')];
  f.draft.toolSets = [{ name: 'marketing', servers: ['echo'] }];
  f.draft.classes[0].tools = [{ set: 'marketing' }];
  f.draft.classes.push({ name: 'analysis', routes: f.draft.classes[0].routes.slice(1), tools: [{ server: 'echo' }] });
  await ui.save(f.draft);
  await ui.signIn(oauth.resource);
  atomicJson(join(f.root, 'fixture-keys.json'), Object.fromEntries([...ui.keys].map(([id, key]) => [id, key.toString('hex')])));
  const signedInView = async () => (await (await ui.api('mcp-auth')).json()).servers.find(row => row.resource === oauth.resource);
  const usedBy = { classes: ['analysis', 'coding'], sets: ['marketing'] };
  assert.deepEqual((await signedInView()).usedBy, usedBy);
  const without = { ...f.draft, toolServers: [], toolSets: [], classes: f.draft.classes.map(cls => ({ ...cls, tools: [] })) };
  assert.equal((await ui.api('class-tools', { config: without })).status, 200);
  assert.deepEqual((await signedInView()).usedBy, usedBy);

  const first = await f.shim();
  assert.equal(first.code, 0, first.stderr + '\n' + first.stdout);
  assert.deepEqual(first.log.attempts.map(({ provider, outcome }) => [provider, outcome]), [['codex', 'cap'], ['opencode-go', 'ok']]);
  const codex = jsonFile(join(f.cwd, 'codex-host-mcp.json')).echo;
  assert.equal(codex.env.SWITCHBOARD_MCP_URL, oauth.resource);
  const second = await f.shim({ name: 'analysis' });
  assert.equal(second.code, 0, second.stderr + '\n' + second.stdout);
  const go = jsonLines(join(f.cwd, 'go-mcp.jsonl'));
  assert.equal(go.length, 2);
  assert.ok(go.every(row => row.mcp.echo.environment.SWITCHBOARD_MCP_URL === oauth.resource));
  const calls = oauth.requests.filter(req => req.body?.method === 'tools/call');
  assert.deepEqual(calls.map(req => req.body.params.arguments.text), ['codex fixture', 'opencode fixture', 'opencode fixture']);
  assert.equal(new Set(calls.map(req => req.headers['mcp-session-id'])).size, 3);
  assert.ok(calls.every(req => req.headers.authorization === 'Bearer ' + oauth.access));
  const file = tokenPath(oauth.resource);
  assert.equal(readdirSync(join(statePath('mcp-auth'), 'tokens')).length, 1);
  for (const run of [first, second]) {
    assert.deepEqual(run.log.tools, { host: [], class: ['echo'] });
    const artifacts = JSON.stringify(run);
    for (const secret of [oauth.resource, ...oauth.secrets]) assert.ok(!artifacts.includes(secret));
  }
  assert.ok(!f.cli('doctor', '--json').includes(oauth.resource));

  await ui.save(without);
  assert.deepEqual(authEntry(oauth.resource).hosts, []);
  const newHosts = Object.fromEntries(Array.from({ length: 54 }, (_, i) => {
    const { name, ...server } = http('entry-' + i);
    return [name, server];
  }));
  // Use an actual run to populate the host index past capacity.
  const overflow = await f.shim({ hostTools: newHosts, name: 'analysis' });
  assert.deepEqual(overflow.log.tools.host, Object.keys(newHosts));
  assert.equal(jsonFile(statePath('mcp-auth.json')).servers.length, 50);
  const retained = await signedInView();
  assert.equal(retained.status, 'signed-in');
  assert.deepEqual(retained.usedBy, { classes: [], sets: [] });
  const id = sha256(oauth.resource);
  assert.equal(readTokens(oauth.resource, ui.keys.get(id)).accessToken, oauth.access);
  const response = await ui.api('mcp-auth/sign-out', { resource: oauth.resource });
  assert.equal(response.status, 200);
  assert.equal(existsSync(file), false);
  assert.equal(ui.keys.has(id), false);
});

test('class tools list class startup failures and host-only failures with their own sources', async t => {
  const f = isolated(t, [['opencode-go', 'go-mcp-failed']]);
  setTools(f.draft, [http('sentry')]);
  saveConfig(f.draft);
  const run = await f.shim({ hostTools: { legacy: { type: 'sse', url: 'https://legacy.example.test/events' } } });
  assert.equal(run.code, 0, run.stderr);
  assert.ok(run.timeline.some(event => event.type === 'host_tool_unavailable' && event.name === 'sentry' && event.source === 'class'));
  assert.deepEqual(JSON.parse(f.cli('doctor', '--json')).hostTools, []);
  const ui = await settings(t);
  const { classes } = await (await ui.api('class-tools', { config: f.draft })).json();
  assert.deepEqual(classes[0].lastRun, { run: run.log.run, started: run.log.started,
    platform: 'multica', providers: ['opencode-go'], host: ['legacy'], replaced: [], unavailable: [
    { name: 'sentry', cause: 'failed to start', provider: 'opencode-go', source: 'class' },
    { name: 'legacy', cause: 'unsupported by this provider', provider: 'opencode-go', source: 'host' },
  ] });
});

test('per-app server/app refs validate cleanly and resolve union, whole-server override, and references', () => {
  assert.deepEqual(splitToolRef('gw'), { server: 'gw' });
  assert.deepEqual(splitToolRef('gw/alpha'), { server: 'gw', app: 'alpha' });
  assert.deepEqual(splitToolRef('gw/a/b'), { server: 'gw', app: 'a/b' });

  const cfg = base(
    [{ set: 'bundle' }, { server: 'gw/alpha' }, { server: 'gw/alpha-2' }],
    [http('gw', 'https://gw.example.test/mcp'), stdio('local')],
    [{ name: 'bundle', servers: ['gw/beta', 'gw/alpha'] }],
  );
  cfg.classes.push({ name: 'whole', routes: [{ account: 'fixture', model: 'haiku', effort: null }], tools: [{ server: 'gw' }] });
  assert.deepEqual(validateConfig(cfg), cfg);
  assert.deepEqual(validateClassToolsDraft(cfg), cfg);

  const selfRefCfg = base(
    [{ set: 'bundle' }, { server: 'gw/gw' }],
    [http('gw', 'https://gw.example.test/mcp')],
    [{ name: 'bundle', servers: ['gw/gw'] }],
  );
  assert.deepEqual(validateConfig(selfRefCfg), selfRefCfg);
  assert.deepEqual(validateClassToolsDraft(selfRefCfg), selfRefCfg);

  const invalid = [
    ['classes[0].tools[1].server', c => { c.classes[0].tools[1].server = 'nope/alpha'; }, /unknown server nope/],
    ['toolSets[0].servers[0]', c => { c.toolSets[0].servers[0] = 'nope/alpha'; }, /unknown server nope/],
    ['classes[0].tools[1].server', c => { c.classes[0].tools[1].server = 'local/alpha'; }, /per-app tools need an HTTP tool server/],
    ['toolSets[0].servers[0]', c => { c.toolSets[0].servers[0] = 'local/alpha'; }, /per-app tools need an HTTP tool server/],
    ['classes[0].tools[1].server', c => { c.classes[0].tools[1].server = 'gw/Al_pha'; }, /app ids use lowercase letters, digits and dashes/],
    ['toolSets[0].servers[0]', c => { c.toolSets[0].servers[0] = 'gw/Al_pha'; }, /app ids use lowercase letters, digits and dashes/],
    ['classes[0].tools[1].server', c => { c.classes[0].tools[1].server = 'gw/a/b'; }, /at most one \//],
    ['toolSets[0].servers[0]', c => { c.toolSets[0].servers[0] = 'gw/a/b'; }, /at most one \//],
    ['classes[0].tools[1].server', c => { c.classes[0].tools[1].server = 'gw/'; }, /app ids use lowercase letters, digits and dashes/],
  ];
  for (const [path, edit, message] of invalid) {
    for (const validator of [validateConfig, validateClassToolsDraft]) {
      const clone = structuredClone(cfg);
      edit(clone);
      assert.throws(() => validator(clone), error => error.path === path && message.test(error.message), path);
    }
  }

  const parsed = validateConfig(cfg);
  const [resolved] = resolveClassTools(parsed, parsed.classes[0]);
  assert.deepEqual(resolved.apps, ['alpha', 'alpha-2', 'beta']);
  assert.deepEqual(resolved.from, [{ kind: 'set', set: 'bundle' }, { kind: 'direct' }]);

  const withWhole = structuredClone(parsed);
  withWhole.classes[0].tools.push({ server: 'gw' });
  const [wholeResolved] = resolveClassTools(withWhole, withWhole.classes[0]);
  assert.equal(wholeResolved.apps, undefined);

  assert.deepEqual(toolReferences(parsed, new Set(['gw'])), { classes: ['coding', 'whole'], sets: ['bundle'] });
  assert.deepEqual(appReferences(parsed, 'gw', 'alpha'), { classes: ['coding', 'whole'], sets: ['bundle'] });
  assert.deepEqual(appReferences(parsed, 'gw', 'beta'), { classes: ['coding', 'whole'], sets: ['bundle'] });
  assert.deepEqual(appReferences(parsed, 'gw', 'gamma'), { classes: ['whole'], sets: [] });
});

test('per-app tools fail closed when unsigned, drop host copies across providers, and keep whole-server behavior', async t => {
  const gw = http('gw', 'https://gw.example.test/mcp');
  const hostCopy = { ...http('seo', gw.url + '/'), headers: { Authorization: 'Bearer host-secret' } };

  for (const status of ['needs-sign-in', 'unknown', undefined]) {
    const f = isolated(t, [['codex', 'mcp-host-class-cap'], ['opencode-go', 'go-v2-mcp-class-cap'], ['claude', 'mcp-snapshot']]);
    const docsDir = join(f.root, 'bin');
    mkdirSync(docsDir);
    writeFileSync(join(docsDir, 'fixture-tool'), '#!/bin/sh\ntrue\n', { mode: 0o700 });
    f.draft.toolServers = [stdio('docs'), gw];
    f.draft.classes[0].tools = [{ server: 'docs' }, { server: 'gw/alpha' }];
    saveConfig(f.draft);
    if (status !== undefined) {
      await recordMcpServers([{ ...gw, headers: {} }], 'switchboard');
      await updateAuthEntry(gw.url, entry => { entry.status = status; });
    }
    const run = await f.shim({ hostTools: { seo: { type: 'http', url: gw.url } }, path: [docsDir, process.env.PATH].join(':') });
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(run.log.tools.withheld, [{ name: 'gw', cause: 'sign-in required' }]);
    assert.deepEqual(run.log.tools.narrowed, ['seo']);
    const codex = jsonFile(join(f.cwd, 'codex-host-mcp.json'));
    const goRecords = jsonLines(join(f.cwd, 'go-mcp.jsonl'));
    const goMcp = Object.fromEntries(goRecords.map(row => [row.name, row.config]));
    const claude = jsonFile(join(f.cwd, 'claude-mcp-snapshot.json')).mcpServers;
    for (const config of [codex, goMcp, claude]) {
      assert.equal(config.gw, undefined);
      assert.equal(config.seo, undefined);
    }

    f.draft.classes[0].requiredHostTools = ['gw'];
    saveConfig(f.draft);
    const failed = await f.shim({ hostTools: { seo: { type: 'http', url: gw.url } }, path: [docsDir, process.env.PATH].join(':') });
    assert.equal(failed.code, 1);
    assert.deepEqual(failed.log.attempts, []);
    assert.match(failed.stdout, /gw needs you to sign in in Switchboard/);
  }

  for (const major of [1, 2]) {
    const go = (major === 1 ? 'go-mcp' : 'go-v2-mcp') + '-class-cap';
    const f = isolated(t, [['codex', 'mcp-host-class-cap'], ['opencode-go', go], ['claude', 'mcp-class-snapshot']]);
    const docsDir = join(f.root, 'bin');
    mkdirSync(docsDir);
    writeFileSync(join(docsDir, 'fixture-tool'), '#!/bin/sh\ntrue\n', { mode: 0o700 });
    f.draft.toolServers = [stdio('docs'), gw];
    f.draft.classes[0].tools = [{ server: 'docs' }, { server: 'gw/alpha' }, { server: 'gw/beta' }];
    f.draft.classes[0].requiredHostTools = ['seo'];
    saveConfig(f.draft);
    await recordMcpServers([{ ...gw, headers: {} }], 'switchboard');
    await updateAuthEntry(gw.url, entry => { entry.status = 'signed-in'; entry.auth = 'key'; });

    const run = await f.shim({
      hostTools: { seo: { type: 'http', url: gw.url, headers: hostCopy.headers }, local: { command: 'host-fixture' } },
      path: [docsDir, process.env.PATH].join(':'),
    });
    assert.equal(run.code, 0, run.stderr + '\n' + run.stdout);
    assert.deepEqual(run.log.tools.apps, [{ name: 'gw', apps: ['alpha', 'beta'] }]);
    assert.deepEqual(run.log.tools.narrowed, ['seo']);
    const codex = jsonFile(join(f.cwd, 'codex-host-mcp.json'));
    const goRecords = jsonLines(join(f.cwd, 'go-mcp.jsonl'));
    const goMcp = major === 1 ? goRecords[0].mcp : Object.fromEntries(goRecords.map(row => [row.name, row.config]));
    const claude = jsonFile(join(f.cwd, 'claude-mcp-snapshot.json')).mcpServers;
    for (const config of [codex, goMcp, claude]) {
      assert.equal(config.seo, undefined);
      const gwEnv = config.gw.env ?? config.gw.environment;
      assert.equal(gwEnv.SWITCHBOARD_MCP_APPS, 'alpha,beta');
      assert.equal(gwEnv.SWITCHBOARD_MCP_AUTH, 'key');
      assert.ok(config.local);
    }
    const logText = f.cli('log', '--last', '1');
    assert.match(logText, /apps gw: alpha, beta/);
    assert.match(logText, /narrowed host seo/);
  }

  // Whole-server regression: host copy seo stays present when class uses whole gw.
  const whole = isolated(t, [['claude', 'mcp-snapshot']]);
  whole.draft.toolServers = [gw];
  whole.draft.classes[0].tools = [{ server: 'gw' }];
  saveConfig(whole.draft);
  await recordMcpServers([{ ...gw, headers: {} }], 'switchboard');
  await updateAuthEntry(gw.url, entry => { entry.status = 'signed-in'; });
  const wholeRun = await whole.shim({ hostTools: { seo: { type: 'http', url: gw.url } } });
  assert.equal(wholeRun.code, 0, wholeRun.stderr);
  assert.equal(wholeRun.log.tools.narrowed, undefined);
  const wholeClaude = jsonFile(join(whole.cwd, 'claude-mcp-snapshot.json')).mcpServers;
  assert.equal(wholeClaude.seo.env.SWITCHBOARD_MCP_URL, gw.url);
  assert.equal(wholeClaude.seo.env.SWITCHBOARD_MCP_APPS, undefined);
  assert.equal(wholeClaude.gw.env.SWITCHBOARD_MCP_URL, gw.url);
  assert.equal(wholeClaude.gw.env.SWITCHBOARD_MCP_APPS, undefined);

  // classToolsView surfaces apps, hostCopies, and lastRun.apps / lastRun.narrowed.
  const entries = [
    { resource: gw.url, names: ['gw', 'seo'], hosts: ['switchboard', 'multica'], lastSeen: new Date().toISOString(), status: 'signed-in', auth: 'oauth' },
  ];
  const cfg = validateConfig({
    version: 1,
    accounts: [{ id: 'fixture', home: 'ok', provider: 'claude' }],
    toolServers: [gw],
    classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'haiku', effort: null }], tools: [{ server: 'gw/alpha' }] }],
  });
  const view = classToolsView(cfg, cfg, entries, [wholeRun.log, {
    ...wholeRun.log,
    tools: { host: ['seo'], class: ['gw'], apps: [{ name: 'gw', apps: ['alpha'] }], narrowed: ['seo'] },
  }].slice(1), true);
  assert.deepEqual(view.classes[0].tools[0].apps, ['alpha']);
  assert.deepEqual(view.classes[0].tools[0].hostCopies, ['seo']);
  assert.deepEqual(view.classes[0].lastRun.apps, [{ name: 'gw', apps: ['alpha'] }]);
  assert.deepEqual(view.classes[0].lastRun.narrowed, ['seo']);
});

test('Claude drops SSE host copies for per-app gateway tools', async t => {
  const f = isolated(t);
  const gw = http('gw');
  f.draft.toolServers = [gw];
  f.draft.classes[0].tools = [{ server: 'gw/alpha' }];
  saveConfig(f.draft);
  await recordMcpServers([{ ...gw, headers: {} }], 'switchboard');
  await updateAuthEntry(gw.url, entry => { entry.status = 'open'; });

  const unrelated = { type: 'sse', url: new URL('/other', gw.url).href };
  const hostTools = { seo: { type: 'sse', url: gw.url + '/' }, unrelated };
  const snapshot = () => jsonFile(join(f.cwd, 'claude-mcp-snapshot.json')).mcpServers;

  const run = await f.shim({ hostTools });
  assert.equal(run.code, 0, run.stderr);
  const servers = snapshot();
  assert.equal(servers.seo, undefined);
  assert.deepEqual(servers.unrelated, unrelated);
  assert.equal(servers.gw?.type, 'stdio');
  assert.equal(servers.gw.env.SWITCHBOARD_MCP_APPS, 'alpha');
  assert.equal(servers.gw.env.SWITCHBOARD_MCP_AUTH, 'none');

  await updateAuthEntry(gw.url, entry => { entry.status = 'needs-sign-in'; });
  const withheld = await f.shim({ hostTools });
  assert.equal(withheld.code, 0, withheld.stderr);
  assert.deepEqual(snapshot(), { unrelated });
});

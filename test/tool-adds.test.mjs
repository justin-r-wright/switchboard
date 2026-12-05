import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { configPath, saveConfig, settingsSnapshot } from '../dist/config.js';
import { applyMcpSignIns, authEntry, recordMcpServers, recoverOrphanTokens, sha256, storeSignIn,
  syncClassMcpServers, tokenPath, updateAuthEntry, withServerLock } from '../dist/mcp-auth.js';
import { keyPath, loadKeyCredential } from '../dist/mcp-keys.js';
import { addressClass } from '../dist/mcp-network.js';
import { runProxy } from '../dist/mcp-proxy.js';
import { runClass } from '../dist/router.js';
import { keychainStore } from '../dist/secret-store.js';
import { statePath } from '../dist/state.js';
import { atomicJson } from '../dist/storage.js';
import { checkToolAdd, listToolAdds, prepareToolAdd, sweepStagedCredentials } from '../dist/tool-adds.js';
import { uiAccess } from '../dist/ui/access.js';
import { createUiServer } from '../dist/ui/server.js';
import { startOAuthMcpFixture } from './fixtures/oauth-mcp-server.mjs';
import { uiHeaders } from './ui-access.mjs';

const key = 'fixture-key-value-01';
const secret = 'f'.repeat(64);
const base = { version: 1, accounts: [{ id: 'fake', provider: 'claude', home: 'fake', bin: resolve('test/fake-cli/claude') }],
  classes: [{ name: 'coding', routes: [{ account: 'fake', model: 'haiku', effort: 'low' }] }] };
const mcp = (url, name = 'echo', headers = {}) => ({ type: 'http', name, url, headers });
const tools = '/api/tool-adds';
const goodInitialize = () => Response.json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-11-25', capabilities: {} } });

async function setup(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-tool-adds-'));
  for (const [key, value] of Object.entries({ XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state') })) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
  }
  const mode = join(root, 'mode');
  const binary = join(root, 'security');
  // Use the current Node executable while the real store passes only HOME and PATH.
  writeFileSync(binary, readFileSync(new URL('fixtures/fake-security.mjs', import.meta.url), 'utf8')
    .replace('#!/usr/bin/env node', '#!' + process.execPath), { mode: 0o700 });
  writeFileSync(mode, 'normal');
  let now = Date.now();
  const store = keychainStore({ securityPath: binary });
  const keys = keychainStore({ securityPath: binary, service: 'switchboard.mcp-key' });
  const deps = { store, keys, now: () => now, ...options };
  saveConfig(base);
  const server = createUiServer({ secret, mcpAuth: deps }).server;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); rmSync(root, { recursive: true, force: true }); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(origin, uiAccess(secret).connectKey);
  const call = async (path, body, { method = body === undefined ? 'GET' : 'POST', auth = headers } = {}) => {
    const response = await fetch(origin + path, {
      method, headers: { Origin: origin, ...auth, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    return { status: response.status, data: await response.json() };
  };
  const ok = async (...args) => {
    const { status, data } = await call(...args);
    assert.equal(status, 200, JSON.stringify(data));
    return data;
  };
  const prepare = (input, options) => ok(tools, { input, ...options });
  const check = (add, options = { allowPrivate: true }) => ok(`${tools}/${add.id}/check`, options);
  const applyBody = (add, fields) => ({
    name: add.candidate.name, targets: { classes: ['coding'], sets: ['Research'] },
    revision: settingsSnapshot().revision, digest: add.digest, confirmed: true, ...fields,
  });
  const apply = (add, fields) => call(`${tools}/${add.id}/apply`, applyBody(add, fields));
  const setKey = (add, options) => call(`${tools}/${add.id}/key`, { value: key, ...options });
  const dismiss = add => ok(`${tools}/${add.id}/dismiss`, {});
  const fixture = async options => {
    const server = await startOAuthMcpFixture(options);
    t.after(server.close);
    return server;
  };
  const signIn = async add => {
    const result = await ok(`${tools}/${add.id}/sign-in`, { resource: 'https://unrelated.test/mcp' });
    const grant = await fetch(result.authorizeUrl, { redirect: 'manual' });
    assert.equal(grant.status, 302);
    const callback = await fetch(grant.headers.get('location'));
    assert.equal(callback.status, 200, await callback.text());
    return listToolAdds(deps).find(row => row.id === add.id);
  };
  return { root, mode, deps, headers, call, ok, prepare, check, apply, applyBody, setKey, dismiss, fixture, signIn,
    advance: ms => { now += ms; } };
}

test('Prepare has no network activity and Check classifies the MCP fixtures', async t => {
  let lookups = 0;
  const e = await setup(t, { lookup: async () => { lookups++; return [{ address: '127.0.0.1' }]; } });
  for (const [options, status, auth, error, count] of [
    [{}, 'needs-sign-in', 'oauth'],
    [{ open: true }, 'ready', 'open', undefined, 3],
    [{ open: true, pages: 2, sse: true }, 'ready', 'open', undefined, 6],
    [{ keyHeader: 'Authorization', keyValue: 'Bearer ' + key }, 'needs-key', 'key'],
    [{ challengeNoPrm: true }, 'needs-key', 'key'],
    [{ redirect: true }, 'failed', undefined, 'redirect'],
    [{ html: true }, 'failed', undefined, 'not_mcp'],
    [{ jsonNotMcp: true }, 'failed', undefined, 'not_mcp'],
  ]) {
    const fixture = await e.fixture(options);
    const prepared = await e.prepare(fixture.resource + '/', { origin: 'cli' });
    assert.equal(prepared.origin, 'ui');
    assert.equal(prepared.candidate.url, fixture.resource);
    assert.equal(prepared.status, 'needs-check');
    assert.equal(fixture.requests.length, 0);
    const checked = await e.check(prepared);
    assert.equal(checked.status, status);
    assert.equal(checked.auth, auth);
    assert.equal(checked.error, error);
    if (count) assert.equal(checked.tools.length, count);
    if (auth !== 'oauth' && auth !== 'key') assert.equal(authEntry(fixture.resource), undefined);
    if (auth === 'oauth') assert.deepEqual(
      (({ auth, staged, status, hosts }) => ({ auth, staged, status, hosts }))(authEntry(fixture.resource)),
      { auth: 'oauth', staged: true, status: 'needs-sign-in', hosts: [] },
    );
  }
  const closed = await e.fixture({ open: true });
  await closed.close();
  assert.equal((await e.check(await e.prepare(closed.resource))).error, 'unreachable');
  await e.prepare('https://unresolved.test/mcp');
  assert.equal(lookups, 0);
});

test('Address policy covers origins, embedded IPv4, confirmation, metadata and unsafe environment', async t => {
  const attempts = [];
  const answers = new Map([['meta.test', '169.254.169.254'], ['internal.test', '10.0.0.1'],
    ['mixed.test', '::ffff:169.254.1.1'], ['zone.test', 'fe80::1%en0'], ['teredo.test', '2001:0:4136:e378:8000:63bf:3fff:fdd2'],
    ['local-nat64.test', '64:ff9b:1::a00:1'], ['localhost', '127.0.0.1'], ['as.test', '10.0.0.2']]);
  const e = await setup(t, {
    lookup: async host => [{ address: answers.get(host) ?? '203.0.113.5' }],
    fetch: async (url, init) => {
      attempts.push(String(url));
      if (String(url).includes('oauth.test')) {
        if (String(url).endsWith('/mcp')) return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="https://oauth.test/prm"' } });
        return Response.json({ resource: 'https://oauth.test/mcp', authorization_servers: ['https://as.test'] });
      }
      const request = JSON.parse(init.body);
      if (request.method === 'initialize') return goodInitialize();
      if (request.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: request.id, result: { tools: [] } });
      return new Response(null, { status: 202 });
    },
  });
  for (const [address, classification] of [
    ['[::1]', 'private'], ['[fe80::1]', 'blocked'], ['::ffff:127.0.0.1', 'private'], ['64:ff9b::a9fe:a9fe', 'blocked'],
    ['2002:a00:100::', 'private'], ['::ffff:203.0.113.5', 'public'], ['2002:cb00:7105::', 'public'], ['255.255.255.255', 'blocked'],
  ]) assert.equal(addressClass(address), classification, address);

  for (const host of ['meta.test', '169.254.169.254', 'mixed.test', 'zone.test', 'teredo.test', 'local-nat64.test', '[fe80::1]']) {
    for (const origin of ['ui', 'cli', 'mcp', 'chat']) {
      if (['cli', 'mcp'].includes(origin) && ['169.254.169.254', '[fe80::1]'].includes(host)) {
        await assert.rejects(prepareToolAdd(`https://${host}/mcp`, { origin }, e.deps), { code: 'private_address' });
        continue;
      }
      const add = await prepareToolAdd(`https://${host}/mcp`, { origin }, e.deps);
      const checked = add.status === 'failed' ? add : await checkToolAdd(add.id, true, e.deps);
      assert.equal(checked.error, 'private_address', `${origin} ${host}`);
      assert.equal(authEntry(add.candidate.url), undefined);
      await e.dismiss(checked);
    }
  }
  for (const host of ['localhost', '[::1]', 'internal.test', '10.0.0.1']) {
    for (const origin of ['cli', 'mcp']) {
      if (host !== 'internal.test') {
        await assert.rejects(prepareToolAdd(`https://${host}/mcp`, { origin }, e.deps), { code: 'private_address' });
        continue;
      }
      const add = await prepareToolAdd(`https://${host}/mcp`, { origin }, e.deps);
      assert.equal((add.status === 'failed' ? add : await checkToolAdd(add.id, true, e.deps)).error, 'private_address');
    }
    const add = await e.prepare(`https://${host}/mcp`);
    const waiting = await e.check(add, {});
    assert.equal(waiting.status, 'needs-check');
    assert.equal(waiting.network, 'private');
    assert.equal(attempts.length, 0);
    assert.equal((await e.check(waiting)).status, 'ready');
    attempts.length = 0;
  }
  for (const kind of ['registry', 'host-config']) {
    const add = await prepareToolAdd('fixture', { origin: 'cli' }, { ...e.deps, resolveName: () => ({ candidates: [{
      candidate: mcp('https://internal.test/mcp'), source: { kind, label: 'Fixture' },
    }] }) });
    const result = await e.check(add, {});
    assert.equal(result.status, kind === 'registry' ? 'failed' : 'needs-check');
    assert.equal(attempts.length, 0);
    const confirmed = kind === 'registry' ? result : await e.check(result);
    assert.equal(confirmed.status, kind === 'registry' ? 'failed' : 'ready');
    attempts.length = 0;
  }
  assert.equal((await e.check(await e.prepare('https://oauth.test/mcp'), {})).error, 'private_address');
  assert.equal(attempts.some(url => url.includes('as.test')), false);
  assert.equal(authEntry('https://oauth.test/mcp'), undefined);
  const proxy = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = 'http://proxy.invalid';
  try {
    attempts.length = 0;
    assert.equal((await e.check(await e.prepare('https://public.test/mcp'), {})).error, 'unsafe_environment');
    assert.equal(attempts.length, 0);
  } finally { if (proxy === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = proxy; }
});

test('Staged OAuth signs in via its add and survives index pruning', async t => {
  const e = await setup(t);
  const f = await e.fixture();
  const add = await e.prepare(f.resource);
  const signInPath = `${tools}/${add.id}/sign-in`;
  assert.equal((await e.call(signInPath, {})).status, 400);
  await e.check(add);
  await recordMcpServers(Array.from({ length: 55 }, (_, i) => mcp(`https://server-${i}.test/mcp`, `tool-${i}`)), 'cli');
  await syncClassMcpServers(() => []);
  await updateAuthEntry(f.resource, row => { row.names.push('alias'); });
  assert.equal(authEntry(f.resource).staged, true);
  assert.equal(authEntry(f.resource).auth, 'oauth');
  const ready = await e.signIn(add);
  assert.equal(ready.status, 'ready');
  assert.deepEqual(ready.tools.map(tool => tool.name), ['echo']);
  assert.equal(authEntry(f.resource).status, 'signed-in');
  assert.equal((await e.apply(ready)).status, 200);
  assert.equal(authEntry(f.resource).staged, undefined);
  await e.ok('/api/mcp-auth');
  assert.equal(authEntry(f.resource).status, 'signed-in');
});

test('Key validation proves MCP, uses a separate encrypted store, and redacts echoed keys', async t => {
  const e = await setup(t);
  const f = await e.fixture({ keyHeader: 'X-Api-Key', keyValue: key, echoKey: true });
  const staged = await e.check(await e.prepare(f.resource));
  assert.equal(staged.status, 'needs-key');
  const keychain = join(e.root, 'fixture-mcp-key-' + sha256(f.resource));
  for (const [options, error] of [
    [{ value: 'bad!' }, 'invalid_input'], [{ value: 'wrong-key-value' }, 'key_rejected'],
    ...['X-HTTP-Method-Override', 'Cookie', 'X-Forwarded-For', 'Sec-Test', 'Proxy-Test'].map(header => [{ header }, 'invalid_input']),
  ]) {
    const result = await e.setKey(staged, { header: 'X-Api-Key', ...options });
    assert.deepEqual(result, { status: 400, data: { error } });
    assert.equal(existsSync(keychain), false);
    assert.equal(existsSync(keyPath(f.resource)), false);
  }
  for (const option of ['html', 'jsonNotMcp']) {
    const bad = await e.fixture({ keyHeader: 'X-Api-Key', keyValue: key, [option]: true });
    const add = await e.check(await e.prepare(bad.resource));
    assert.equal(add.status, 'needs-key');
    assert.deepEqual(await e.setKey(add, { header: 'X-Api-Key' }), { status: 400, data: { error: 'not_mcp' } });
    assert.equal(existsSync(keyPath(bad.resource)), false);
  }
  writeFileSync(join(e.root, 'block-target'), keyPath(f.resource));
  writeFileSync(e.mode, 'block-write');
  assert.equal((await e.setKey(staged, { header: 'X-Api-Key' })).status, 500);
  assert.equal(existsSync(keychain), false);
  rmSync(keyPath(f.resource), { recursive: true });
  writeFileSync(e.mode, 'normal');
  const { status, data } = await e.setKey(staged, { header: 'X-Api-Key', scheme: null });
  assert.equal(status, 200);
  assert.equal(data.status, 'ready');
  assert.equal(data.tools[0].description, 'Echoed [redacted]');
  assert.equal(statSync(keyPath(f.resource)).mode & 0o777, 0o600);
  assert.equal(existsSync(keychain), true);
  assert.ok(f.requests.some(req => req.headers['x-api-key'] === key));
  for (const file of [keyPath(f.resource), configPath(), statePath('tool-adds.json'), statePath('mcp-auth.json')]) {
    assert.equal(readFileSync(file, 'utf8').includes(key), false);
  }
  assert.equal(JSON.stringify(data).includes(key), false);
  assert.equal((await e.apply(data)).status, 200);
  const rows = await e.ok('/api/mcp-auth');
  const row = rows.servers.find(row => row.resource === f.resource);
  assert.equal(row.auth, 'key');
  assert.deepEqual(row.keyHint, { header: 'x-api-key', scheme: null });
  assert.equal(JSON.stringify(row).includes(key), false);
  await updateAuthEntry(f.resource, entry => { delete entry.keyScheme; });
  assert.deepEqual((await e.ok('/api/mcp-auth')).servers.find(item => item.resource === f.resource).keyHint, row.keyHint);
  assert.equal((await e.call('/api/mcp-auth/key', { resource: f.resource, header: 'X-Api-Key', value: key })).status, 200);
  await e.ok('/api/mcp-auth/sign-out', { resource: f.resource });
  assert.equal(existsSync(keychain), false);
  assert.equal(existsSync(keyPath(f.resource)), false);
  assert.equal(authEntry(f.resource).status, 'needs-sign-in');
});

test('Key files reject swaps and symlinks, and OAuth and key credentials cannot coexist', async t => {
  const e = await setup(t);
  const a = await e.fixture({ keyHeader: 'Authorization', keyValue: 'Bearer ' + key });
  const b = await e.fixture({ keyHeader: 'Authorization', keyValue: 'Bearer ' + key });
  const oauth = await e.fixture();
  for (const f of [a, b]) assert.equal((await e.setKey(await e.check(await e.prepare(f.resource)))).status, 200);
  const oid = await e.check(await e.prepare(oauth.resource));
  await e.signIn(oid);
  assert.equal((await e.call('/api/mcp-auth/key', { resource: oauth.resource, value: key })).status, 404);
  assert.equal((await e.call('/api/mcp-auth/key', { resource: 'https://missing.test', value: key })).status, 404);
  await assert.rejects(storeSignIn({ resource: a.resource }, e.deps.store), /Sign out first/);
  // Simulate a stale key card after another sign-in won. A token file wins even if the index field is inconsistent.
  const card = await e.check(await e.prepare(a.resource));
  await updateAuthEntry(a.resource, row => { row.auth = 'oauth'; delete row.keyHeader; });
  assert.equal((await e.setKey(card)).status, 409);
  await updateAuthEntry(a.resource, row => { row.auth = 'key'; row.keyHeader = 'authorization'; });
  copyFileSync(tokenPath(oauth.resource), tokenPath(a.resource));
  assert.equal((await e.setKey(card)).status, 409);
  rmSync(tokenPath(a.resource));
  copyFileSync(keyPath(b.resource), keyPath(a.resource));
  assert.equal(await withServerLock(a.resource, () => loadKeyCredential(a.resource, e.deps.keys)), undefined);
  assert.equal(authEntry(a.resource).lastError, 'token_file_invalid');
  assert.equal(authEntry(a.resource).status, 'needs-sign-in');
  assert.equal(existsSync(keyPath(a.resource)), false);
  symlinkSync(keyPath(b.resource), keyPath(a.resource));
  assert.equal(await withServerLock(a.resource, () => loadKeyCredential(a.resource, e.deps.keys)), undefined);
  assert.equal(existsSync(keyPath(a.resource)), false);
  assert.equal(existsSync(keyPath(b.resource)), true);
  // The key index kind also blocks OAuth when its credential file is missing.
  await assert.rejects(storeSignIn({ resource: a.resource }, e.deps.store), /Sign out first/);
});

test('Secret-shaped intake is refused before writing and names include pending adds and the auth index', async t => {
  const e = await setup(t, { lookup: async () => [{ address: '203.0.113.5' }],
    fetch: async (_, init) => JSON.parse(init.body).method === 'initialize' ? goodInitialize() : new Response(null, { status: 202 }) });
  const first = await e.prepare('https://mcp.linear.test/mcp');
  const before = readFileSync(statePath('tool-adds.json'), 'utf8');
  for (const credential of ['sk-' + 'a'.repeat(20), 'ghp_' + 'B'.repeat(36), 'Bearer abcdefgh12345678',
    'glpat-' + 'c'.repeat(20), '-----BEGIN OPENSSH PRIVATE KEY-----', 'pypi-' + 'x'.repeat(12)]) {
    const { status, data } = await e.call(tools, { input: `foo "${credential}"` });
    assert.equal(status, 400);
    assert.deepEqual(data, { error: 'invalid_input', reason: 'secret' });
    assert.equal(JSON.stringify(data).includes(credential), false);
  }
  await assert.rejects(prepareToolAdd('https://example.test/mcp',
    { origin: 'cli', note: 'Bearer abcdefgh12345678' }, e.deps), { code: 'invalid_note' });
  assert.equal(readFileSync(statePath('tool-adds.json'), 'utf8'), before);
  const second = await e.prepare('https://api.linear.example/mcp');
  assert.equal(first.candidate.name, 'linear');
  assert.equal(second.candidate.name, 'linear-2');
  assert.equal(second.renamedFrom, 'linear');

  await recordMcpServers([mcp('https://another.test/mcp', 'linear')], 'cli');
  await assert.rejects(prepareToolAdd('https://not-linear.test/mcp', { origin: 'cli', name: 'linear' }, e.deps),
    { status: 409, code: 'name_taken' });
  const shadow = await e.check(await e.prepare('https://not-linear.test/mcp', { name: 'linear' }), {});
  assert.deepEqual(shadow.shadows, { name: 'linear', source: 'Connect apps' });
  assert.equal((await e.apply(shadow)).data.error, 'name_taken');
  assert.equal((await e.apply(shadow, { allowShadow: true })).status, 200);
  const hex = 'a9'.repeat(32);
  assert.equal((await e.prepare('docker run img@sha256:' + hex)).runner.pinned, true);
});

test('Local commands enforce fixed runner forms and agent restrictions without launching a child', async t => {
  const e = await setup(t);
  const marker = join(e.root, 'ran');
  const executable = join(e.root, 'fixture');
  writeFileSync(executable, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o700 });
  for (const input of ['npx -y sample', 'npx -y "--call=echo fixture"', 'npx -y --package=sample@1.0.0 sample',
    'bunx sample@1.0.0', 'uvx --from sample==1.0.0', 'uvx --from sample==1.0.0 --with other==1.0.0 sample',
    "sh -c 'echo fixture'", 'docker run fixture', 'python /tmp/fixture.py', 'node --eval=fixture', 'a | b']) {
    await assert.rejects(prepareToolAdd(input, { origin: 'cli' }, e.deps), { status: 400, code: 'invalid_input' }, input);
  }
  for (const [input, args, kind, pinned] of [
    ['npx -y sample@1.0.0', ['-y', '--', 'sample@1.0.0'], 'package', true],
    ['uvx --from sample==1.0.0 sample', ['--from', 'sample==1.0.0', '--', 'sample'], 'package', true],
    ['uvx sample==1.0.0 --port 3000', ['--', 'sample==1.0.0', '--port', '3000'], 'package', true],
    [`"${executable}" --stdio`, ['--stdio'], 'program', false],
  ]) {
    const add = await prepareToolAdd(input, { origin: 'cli' }, e.deps);
    assert.equal(add.status, 'ready');
    assert.deepEqual(add.candidate.args, args);
    assert.equal(add.runner.kind, kind);
    assert.equal(add.runner.pinned, pinned);
    assert.equal((await e.apply(add)).data.error, 'not_trusted');
  }
  for (const [input, kind] of [["sh -c 'echo fixture'", 'shell'], ['docker run fixture:1', 'container'],
    ['npx -y "--call=echo fixture"', 'shell'], ['npx -y @scope/pkg', 'package'], ['python /tmp/fixture.py', 'program']]) {
    const add = await e.prepare(input);
    assert.equal(add.status, 'ready');
    assert.equal(add.runner.kind, kind);
    if (kind === 'package') assert.deepEqual(add.candidate.args, ['-y', '--', '@scope/pkg']);
    if (input.includes('--call=')) assert.deepEqual(add.candidate.args, ['-y', '--call=echo fixture']);
  }
  assert.equal(existsSync(marker), false);

  const resolverSource = { kind: 'registry', label: 'Fixture' };
  const resolved = candidate => prepareToolAdd('fixture', { origin: 'mcp' }, {
    ...e.deps, resolveName: () => ({ candidates: [{ source: resolverSource, candidate }] }),
  });
  for (const args of [['-y', '--', '--call=fixture@1.0.0'], ['-y', 'fixture']]) {
    const add = await resolved({ type: 'stdio', name: 'fixture', command: 'npx', args });
    assert.equal(add.error, 'unsupported');
    assert.equal(add.runner, undefined);
  }
  for (const url of ['http://public.test/mcp', 'https://public.test/mcp?k=1', 'https://u:p@public.test/mcp']) {
    assert.equal((await resolved(mcp(url))).error, 'unsupported');
  }
});

test('Apply checks digest, trust, catalog reuse, config limits, revision and PUT overlap', async t => {
  const e = await setup(t);
  const add = await e.prepare('/bin/example --stdio');
  assert.equal((await e.apply(add, { revision: 'old', trustedPackage: true })).data.error, 'config_changed');
  assert.equal((await e.apply(add, { confirmed: false, trustedPackage: true })).status, 400);
  const body = e.applyBody(add, { trustedPackage: true });
  const rows = JSON.parse(readFileSync(statePath('tool-adds.json'), 'utf8'));
  rows[0].candidate.args = ['--other'];
  atomicJson(statePath('tool-adds.json'), rows);
  assert.equal((await e.call(`${tools}/${add.id}/apply`, body)).data.error, 'add_changed');

  const choices = await prepareToolAdd('fixture', { origin: 'cli' }, { ...e.deps, resolveName: () => ({ candidates:
    ['one', 'two'].map(name => ({ candidate: { name, type: 'stdio', command: name, args: [] },
      source: { kind: 'host-config', label: 'Fixture' } })),
  }) });
  const chosen = await e.ok(`${tools}/${choices.id}/choose`, { choice: 1 });
  assert.equal(chosen.candidate.command, 'two');
  assert.equal((await e.apply(chosen, { digest: choices.digest, trustedPackage: true })).data.error, 'add_changed');

  const other = await e.prepare('/bin/other --stdio');
  const sameRevision = settingsSnapshot().revision;
  const results = await Promise.all([other, chosen].map(add =>
    e.apply(add, { revision: sameRevision, trustedPackage: true })));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const saved = settingsSnapshot().config;
  assert.equal(saved.toolServers.length, 1);
  assert.deepEqual(saved.classes[0].tools, [{ server: saved.toolServers[0].name }]);
  assert.deepEqual(saved.toolSets, [{ name: 'Research', servers: [saved.toolServers[0].name] }]);

  const overlap = await e.prepare('/bin/overlap --stdio');
  const snapshot = settingsSnapshot();
  const [apply, put] = await Promise.all([
    e.apply(overlap, { trustedPackage: true, revision: snapshot.revision }),
    e.call('/api/config', { config: { ...snapshot.config, toolSets: [...snapshot.config.toolSets,
      { name: 'SavedByPut', servers: [] }] }, revision: snapshot.revision }, { method: 'PUT' }),
  ]);
  assert.deepEqual([apply.status, put.status].sort(), [200, 409]);
  assert.equal(settingsSnapshot().config.toolSets.some(set => set.name === 'SavedByPut'), put.status === 200);
  assert.equal(settingsSnapshot().config.toolServers.some(server => server.name === 'overlap'), apply.status === 200);

  saveConfig({ ...base, toolServers: [mcp('https://saved.test/mcp', 'existing')].map(({ headers, ...server }) => server) });
  const reused = await e.prepare('https://saved.test/mcp');
  assert.equal(reused.status, 'ready');
  assert.equal(reused.candidate.name, 'existing');
  assert.equal((await e.apply(reused)).status, 200);
  assert.equal(settingsSnapshot().config.toolServers.length, 1);
  const fresh = await e.prepare('/bin/additional');
  assert.equal((await e.apply(fresh, { trustedPackage: true, targets: { sets: ['existing'], classes: [] } })).data.error, 'name_taken');
  saveConfig({ ...base, toolServers: Array.from({ length: 30 }, (_, i) => ({ type: 'http', name: `fixture${i}`, url: `https://fixture-${i}.test/mcp` })) });
  assert.match((await e.apply(fresh, { trustedPackage: true })).data.message, /at most 30/);
});

test('Runtime routes a saved key through the proxy and reports a rejected grant', async t => {
  const e = await setup(t);
  const options = { keyHeader: 'X-Api-Key', keyValue: key };
  const f = await e.fixture(options);
  const { data: ready } = await e.setKey(await e.check(await e.prepare(f.resource)), { header: 'X-Api-Key' });
  assert.equal((await e.apply(ready)).status, 200);
  const index = { v: 1, servers: [authEntry(f.resource)] };
  const { servers } = applyMcpSignIns([mcp(f.resource, ready.candidate.name, { 'X-API-KEY': 'discard-me' })], index);
  assert.equal(servers[0].type, 'stdio');
  assert.equal(JSON.stringify(servers).includes(key), false);
  assert.equal(JSON.stringify(servers).includes('discard-me'), false);
  assert.equal(JSON.stringify(applyMcpSignIns([mcp(f.resource, 'fixture', { 'x-api-key': key })], index)).includes(key), false);

  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  let diagnostics = '';
  stderr.on('data', chunk => { diagnostics += chunk; });
  const output = createInterface({ input: stdout });
  const responses = output[Symbol.asyncIterator]();
  const proxy = runProxy({ stdin, stdout, stderr, url: f.resource, name: ready.candidate.name, credential: 'key',
    headers: { 'x-api-key': 'discard-me', 'x-custom': 'preserved' }, store: e.deps.store, keys: e.deps.keys, fetch, env: {} });
  t.after(async () => { stdin.end(); await proxy; output.close(); });
  const reply = async (id, method) => {
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method }) + '\n');
    return JSON.parse((await responses.next()).value);
  };
  const init = await reply(1, 'initialize');
  assert.equal(init.result.protocolVersion, '2025-11-25');
  assert.equal(f.requests.at(-1).headers['x-api-key'], key);
  assert.equal(f.requests.at(-1).headers['x-custom'], 'preserved');
  options.keyValue = 'a-different-key';
  const denied = await reply(2, 'tools/list');
  assert.match(denied.error.message, /needs its key re-entered/);
  assert.equal(authEntry(f.resource).status, 'sign-in-again');
  assert.equal(authEntry(f.resource).lastError, 'key_rejected');
  assert.equal(JSON.stringify([init, denied, diagnostics]).includes(key), false);
  saveConfig({ ...settingsSnapshot().config,
    classes: [{ ...settingsSnapshot().config.classes[0], requiredHostTools: [ready.candidate.name] }] });
  const run = await runClass('coding', { platform: 'cli', prompt: 'test', cwd: e.root });
  assert.match(run.message, /needs its key re-entered/);
});

test('Cleanup keeps shared or saved credentials, retries deletes, and recovers orphan key files', async t => {
  const e = await setup(t);
  const f = await e.fixture();
  const one = await e.check(await e.prepare(f.resource));
  const two = await e.prepare(f.resource);
  await e.signIn(one);
  await e.dismiss(one);
  assert.equal(existsSync(tokenPath(f.resource)), true);
  await e.dismiss(two);
  assert.equal(existsSync(tokenPath(f.resource)), false);
  assert.equal(authEntry(f.resource), undefined);
  assert.equal(f.requests.some(request => request.path === '/revoke'), false); // Loopback revocation is refused.

  const saved = await e.fixture({ keyHeader: 'Authorization', keyValue: 'Bearer ' + key });
  const { data: ready } = await e.setKey(await e.check(await e.prepare(saved.resource)));
  assert.equal(ready.status, 'ready');
  const spare = await e.prepare(saved.resource);
  assert.equal((await e.apply(ready)).status, 200);
  await e.dismiss(spare);
  assert.equal(existsSync(keyPath(saved.resource)), true);
  assert.equal(authEntry(saved.resource).staged, undefined);

  const expired = await e.fixture({ keyHeader: 'Authorization', keyValue: 'Bearer ' + key });
  await e.setKey(await e.check(await e.prepare(expired.resource)));
  writeFileSync(e.mode, 'fail-delete');
  e.advance(24 * 60 * 60_000 + 1);
  assert.equal(await sweepStagedCredentials(e.deps.now(), e.deps), 1);
  assert.equal((await e.ok(tools)).cleanupFailed, 1);
  assert.equal(authEntry(expired.resource).staged, true);
  writeFileSync(e.mode, 'normal');
  assert.equal(await sweepStagedCredentials(e.deps.now(), e.deps), 0);
  assert.equal(authEntry(expired.resource), undefined);
  assert.equal(existsSync(keyPath(expired.resource)), false);

  const orphan = 'https://orphan.test/mcp';
  const entry = 'https://oauth-entry.test/mcp';
  await recordMcpServers([mcp(entry)], 'cli');
  for (const url of [orphan, entry]) {
    copyFileSync(keyPath(saved.resource), keyPath(url));
    await e.deps.keys.setKey(sha256(url), Buffer.alloc(32, 1));
  }
  atomicJson(tokenPath(saved.resource), { legacy: true });
  await e.deps.store.setKey(sha256(saved.resource), Buffer.alloc(32, 2));
  await recoverOrphanTokens(e.deps.store, e.deps.keys);
  assert.equal(existsSync(tokenPath(saved.resource)), false);
  assert.equal(await e.deps.store.getKey(sha256(saved.resource)), undefined);
  for (const url of [orphan, entry]) {
    assert.equal(existsSync(keyPath(url)), false);
    assert.equal(await e.deps.keys.getKey(sha256(url)), undefined);
  }
  assert.equal(readFileSync(keyPath(saved.resource), 'utf8').includes(key), false);
});

test('Settings access, request caps, waiting limit and private store validation', async t => {
  const e = await setup(t);
  const missingCookie = { 'Switchboard-Browser-Proof': e.headers['Switchboard-Browser-Proof'] };
  const missingProof = { Cookie: e.headers.Cookie };
  const valid = await e.prepare('/bin/example');
  const requestPaths = [
    [tools], [tools, {}],
    ...['choose', 'check', 'sign-in', 'key', 'apply', 'dismiss'].map(action => [`${tools}/${valid.id}/${action}`, {}]),
    ['/api/mcp-auth/key', {}],
  ];
  for (const [path, body] of requestPaths) {
    for (const auth of [{}, missingCookie, missingProof]) assert.equal((await e.call(path, body, { auth })).status, 401);
  }
  assert.equal((await e.call(tools, { input: 'z'.repeat(1024 ** 2) })).status, 413);
  assert.equal((await e.call(`${tools}/bad-id/check`, {})).status, 404);
  for (let i = 1; i < 20; i++) await e.prepare(`/bin/tool-${i}`);
  assert.equal((await e.call(tools, { input: '/bin/over-limit' })).data.error, 'limit');
  const store = statePath('tool-adds.json');
  const stored = JSON.parse(readFileSync(store, 'utf8'));
  atomicJson(store, [null, { status: 'ready' }, ...stored]);
  assert.equal((await e.ok(tools)).adds.length, 20);
  chmodSync(store, 0o644);
  assert.equal((await e.call(tools)).status, 500);
  const other = join(e.root, 'other');
  writeFileSync(other, '[]', { mode: 0o600 });
  rmSync(store);
  symlinkSync(other, store);
  assert.equal((await e.call(tools)).status, 500);
  assert.equal(readFileSync(other, 'utf8'), '[]');
  assert.ok(readdirSync(statePath('')).includes('tool-adds.json'));
});

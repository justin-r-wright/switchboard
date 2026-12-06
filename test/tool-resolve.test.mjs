import assert from 'node:assert/strict';
import { mkdirSync, statSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { recordMcpServers, stageAuthEntry } from '../dist/mcp-auth.js';
import { listToolAdds, prepareToolAdd, checkToolAdd, applyToolAdd } from '../dist/tool-adds.js';
import { settingsSnapshot } from '../dist/config.js';
import { resolveToolName } from '../dist/tool-resolve.js';
import { statePath } from '../dist/state.js';
import { discoveryFixture, fixtureLookup, registryRecord, remote } from './fixtures/tool-discovery.mjs';

const named = (name, deps) => prepareToolAdd({ kind: 'name', name }, { origin: 'cli' }, deps);
const http = (name, url) => ({ name, type: 'http', url, headers: {} });
const noNetwork = { lookup: async () => assert.fail('unexpected lookup'), fetch: async () => assert.fail('unexpected fetch') };
const registry = (...servers) => ({ fetch: async () => Response.json({ servers }), lookup: fixtureLookup });

test('a normalized name stops at the catalog, run index, or first matching host tier', async t => {
  const f = discoveryFixture(t, { codex: true });
  f.useEnv();
  f.config.toolServers = [{ type: 'http', name: 'posthog', url: 'https://catalog.example/mcp' }];
  f.write(f.configPath, f.config);
  await recordMcpServers([http('linear', 'https://runs.example/mcp')], 'multica');
  await recordMcpServers([http('codex-fallback', 'https://acp.example/mcp')], 'acp');
  for (const [name, label, url] of [
    ['Post-Hog MCP', 'Already in Switchboard', 'https://catalog.example/mcp'],
    ['linear_server', 'Seen in Multica runs', 'https://runs.example/mcp'],
    ['Codex Fallback', 'Seen in OpenBot runs', 'https://acp.example/mcp'],
    ['from_codex', 'Codex (codex-a)', 'https://codex.example/mcp'],
    ['OpenCodeRemote', 'OpenCode', 'https://opencode.example/mcp'],
  ]) {
    const result = await resolveToolName(name, noNetwork);
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.candidates.map(row => [row.source.label, row.candidate.url]), [[label, url]]);
  }
  const local = await named('open-code-local', noNetwork);
  assert.deepEqual(local.candidate.args, ['--stdio']);
  assert.equal(local.status, 'ready');
  assert.equal((await named('codex-env', noNetwork)).error, 'needs_env');
  const fromIndex = await named('linear', noNetwork);
  const checked = await checkToolAdd(fromIndex.id, undefined, {
    lookup: fixtureLookup,
    fetch: async (_, request) => Response.json({ jsonrpc: '2.0', id: JSON.parse(request.body).id, result: {} }),
  });
  assert.equal(checked.status, 'ready');
  const applied = await applyToolAdd(checked.id, {
    name: checked.candidate.name, confirmed: true, digest: checked.digest, revision: settingsSnapshot().revision,
    targets: { classes: [], sets: [] },
  });
  assert.equal(applied.add.status, 'added');
  assert.equal(settingsSnapshot().config.toolServers.at(-1).url, 'https://runs.example/mcp');
});

test('host header and env values stay out of candidates and state', async t => {
  const f = discoveryFixture(t);
  f.useEnv();
  const add = await named('single-header', noNetwork);
  assert.deepEqual(add.keyHint, { header: 'Authorization', scheme: 'Bearer' });
  assert.equal(add.candidate.url, 'https://fixture.example/mcp');
  for (const name of ['multiple-headers', 'managed-header', 'env-local', 'env-remote']) {
    const failed = await named(name, noNetwork);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'needs_env');
    assert.equal(failed.candidate, undefined);
  }
  for (const name of ['unencrypted', 'query-token']) assert.equal((await named(name, noNetwork)).error, 'unsupported');
  const local = await named('custom-runner', noNetwork);
  assert.equal(local.runner.kind, 'shell');
  assert.deepEqual(local.candidate.args, ['--package=fixture@1.0.0', 'fixture']);
  const state = readFileSync(statePath('tool-adds.json'), 'utf8');
  assert.doesNotMatch(state, /synthetic-host-header|fixture-first|fixture-second|fixture-cookie|FIXTURE_TOKEN|synthetic-env-value|API_URL|token=abc/);
});

test('registry candidates use active, latest records and public, canonical remote URLs', async t => {
  const f = discoveryFixture(t, { hosts: false });
  f.useEnv();
  const data = [
    registryRecord({ name: 'example.org/fixture', remotes: [remote('https://remote.example/mcp/')] }),
    registryRecord({ name: 'example.com/fixture', remotes: [remote('https://deprecated.example/mcp')] }, 'deprecated'),
    registryRecord({ name: 'example.net/fixture', remotes: [remote('https://old.example/mcp')] }, 'active', false),
    registryRecord({ name: 'example.info/notfixture', remotes: [remote('https://not-exact.example/mcp')] }),
    registryRecord({ name: 'example.dev/fixture', remotes: [remote('https://127.0.0.1/mcp'), remote('https://example.dev/{id}')] }),
    { server: { name: 'example.dev/fixture', _meta: registryRecord({})._meta, remotes: [remote('https://unverified.example/mcp')] } },
  ];
  const requests = [];
  const { fetch } = registry(...data);
  const deps = { lookup: fixtureLookup, fetch: async (input, options) => {
    requests.push([String(input), options.method, options.redirect]);
    return fetch();
  } };
  const add = await named('fixture Server', deps);
  assert.equal(add.status, 'needs-check');
  assert.equal(add.candidate.url, 'https://remote.example/mcp');
  assert.deepEqual(requests, [['https://registry.modelcontextprotocol.io/v0.1/servers?search=fixture&version=latest&limit=30', 'GET', 'error']]);
  const checked = await checkToolAdd(add.id, true, {
    lookup: async () => [{ address: '10.0.0.1' }], fetch: noNetwork.fetch,
  });
  assert.equal(checked.error, 'private_address');
});

test('the registry fails closed on private DNS, redirects, non-JSON and overlarge responses', async t => {
  const f = discoveryFixture(t, { hosts: false });
  f.useEnv();
  let requests = 0;
  const result = await resolveToolName('fixture', {
    lookup: async () => [{ address: '10.0.0.1' }], fetch: async () => { requests++; throw Error('Unexpected request'); },
  });
  assert.equal(requests, 0);
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.diagnostics, ['Skipped MCP Registry: could not read its server list']);
  for (const response of [
    new Response(null, { status: 302, headers: { location: 'https://other.example' } }),
    new Response('untrusted registry output'),
    Response.json({ servers: [], padding: 'x'.repeat(256 * 1024) }),
  ]) {
    const result = await resolveToolName('fixture', { lookup: fixtureLookup, fetch: async () => response });
    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.diagnostics, ['Skipped MCP Registry: could not read its server list']);
  }
});

test('registry packages have exact pinned argv or an explanatory failure', async t => {
  const f = discoveryFixture(t, { hosts: false });
  f.useEnv();
  const npm = { registryType: 'npm', transport: { type: 'stdio' }, identifier: '@fixture/entry', version: '1.0.0' };
  const resolve = (pkg, remotes) => named('fixture', registry(registryRecord({ name: 'com.example/fixture', packages: [pkg], remotes })));
  const node = await resolve({ ...npm, runtimeArguments: [{ value: '--optional', isRequired: false }] });
  assert.equal(node.status, 'ready');
  assert.deepEqual(node.candidate.args, ['-y', '--', '@fixture/entry@1.0.0']);
  assert.deepEqual(node.runner, { kind: 'package', target: '@fixture/entry@1.0.0', pinned: true });
  const python = await resolve({ ...npm, registryType: 'pypi', identifier: 'Fixture_MCP', registryBaseUrl: 'https://pypi.org' });
  assert.deepEqual([python.candidate.command, ...python.candidate.args], ['uvx', '--', 'Fixture_MCP==1.0.0']);
  for (const changes of [
    { environmentVariables: [{ name: 'EXAMPLE', isRequired: true }] },
    { packageArguments: [{ value: 'fixture', isRequired: true }] },
    { runtimeArguments: [{ isRequired: true }] },
    { runtimeHint: { isRequired: true } },
  ]) assert.equal((await resolve({ ...npm, ...changes })).error, 'needs_env');
  assert.equal((await resolve({ ...npm, version: 'latest' })).status, 'not-found');
  for (const changes of [
    ...['--call=fixture', '-c', 'https://fixture.example/pkg.tgz', 'file:/tmp/fixture'].map(identifier => ({ identifier })),
    { registryBaseUrl: 'https://registry.fixture.example' },
  ]) {
    const add = await resolve({ ...npm, ...changes });
    assert.equal(add.error, 'unsupported');
    assert.equal(add.runner, undefined);
    assert.equal(add.candidate, undefined);
  }
  const prefersRemote = await resolve(npm, [remote('https://good.example/mcp', [{ name: 'X-Key', isSecret: true }])]);
  assert.equal(prefersRemote.status, 'needs-check');
  assert.deepEqual(prefersRemote.keyHint, { header: 'X-Key', scheme: null });
  const fallback = await resolve(npm, [remote('https://localhost/mcp')]);
  assert.equal(fallback.candidate.command, 'npx');
  const managed = await named('fixture', registry(registryRecord({ name: 'com.example/fixture',
    remotes: [remote('https://good.example/mcp', [{ name: 'Sec-Fetch-Site', isSecret: true }])] })));
  assert.equal(managed.error, 'needs_env');
});

test('Claude plugin reads stay contained and stop after 200 installation entries', async t => {
  const f = discoveryFixture(t);
  f.useEnv();
  const plugins = join(f.claudeHome, 'plugins');
  const file = join(plugins, 'installed_plugins.json');
  const outside = join(f.root, 'outside');
  f.write(join(outside, '.mcp.json'), { mcpServers: { escaped: { type: 'http', url: 'https://escape.example/mcp' } } });
  symlinkSync(outside, join(plugins, 'linked'));
  mkdirSync(join(plugins, 'inside'));
  symlinkSync(join(outside, '.mcp.json'), join(plugins, 'inside', '.mcp.json'));
  f.write(join(plugins, 'manifest', '.claude-plugin', 'plugin.json'), { mcpServers: 'relative.json' });
  f.write(join(plugins, 'manifest', 'relative.json'), { manifest: { type: 'http', url: 'https://manifest.example/mcp' } });
  f.write(file, { plugins: {
    redirect: [{ installPath: join(plugins, 'linked') }, { installPath: plugins + '/../../outside' }],
    inside: [{ installPath: join(plugins, 'inside') }],
    manifest: [{ installPath: join(plugins, 'manifest') }],
  } });
  assert.equal((await named('escaped', registry())).status, 'not-found');
  assert.equal((await named('manifest', noNetwork)).candidate.url, 'https://manifest.example/mcp');

  const instances = Array.from({ length: 201 }, (_, i) => {
    const folder = join(plugins, 'test-' + i);
    f.write(join(folder, '.mcp.json'), { ['at-' + i]: { type: 'http', url: 'https://bounded.example/mcp' } });
    return { installPath: folder };
  });
  f.write(file, { plugins: { fixture: instances } });
  assert.equal((await named('at-199', noNetwork)).status, 'needs-check');
  const capped = await resolveToolName('at-200', registry());
  assert.deepEqual(capped.candidates, []);
  assert.deepEqual(capped.diagnostics, ['Stopped reading Claude Code plugins: 200 entry limit']);
});

test('host file and total-byte caps withhold file contents and keep remaining tiers usable', async t => {
  const f = discoveryFixture(t);
  f.useEnv();
  const large = join(f.claudeHome, '.claude.json');
  writeFileSync(large, 'fixture-file-canary'.repeat(80_000));
  const tooLarge = await resolveToolName('posthog', noNetwork);
  assert.equal(tooLarge.candidates[0].candidate.url, 'https://mcp.posthog.com/mcp');
  assert.deepEqual(tooLarge.diagnostics, ['Skipped Claude Code: could not read its config']);
  const plugins = join(f.claudeHome, 'plugins');
  const installed = Array.from({ length: 9 }, (_, i) => {
    const folder = join(plugins, 'large-' + i);
    f.write(join(folder, '.mcp.json'), { mcpServers: {
      ['item-' + i]: { type: 'http', url: 'https://large.example/mcp', description: 'x'.repeat(1000 * 1024) },
    } });
    return { installPath: folder };
  });
  f.write(join(plugins, 'installed_plugins.json'), { plugins: { fixture: installed } });
  assert.ok(statSync(join(installed[0].installPath, '.mcp.json')).size < 1024 ** 2);
  const total = await resolveToolName('item-8', registry());
  assert.deepEqual(total.candidates, []);
  assert.deepEqual(total.diagnostics, ['Skipped Claude Code: could not read its config', 'Stopped reading host configs: 8 MiB limit']);
});

test('an unreadable, non-JSON or oversized Codex MCP list adds a fixed diagnostic and skips Codex', async t => {
  const f = discoveryFixture(t, { codex: true });
  f.useEnv();
  const list = join(f.codexHome, 'mcp-list.json');
  for (const stdout of ['fixture-codex-canary', 'x'.repeat(1024 ** 2 + 1), undefined]) {
    if (stdout === undefined) f.write(join(f.codexHome, 'mcp-list-error'), {});
    else writeFileSync(list, stdout);
    const result = await resolveToolName('posthog', noNetwork);
    assert.equal(result.candidates[0].source.label, 'Claude Code plugin posthog@fixture-market');
    assert.deepEqual(result.diagnostics, ['Skipped Codex: could not read its MCP list']);
  }
});

test('staged index names reserve their names without resolving as trusted sources', async t => {
  const f = discoveryFixture(t, { hosts: false });
  f.useEnv();
  await stageAuthEntry('https://internal.example/mcp', 'linear', 'key');
  assert.equal((await named('linear', registry())).status, 'not-found');
  const shadow = await prepareToolAdd('https://mcp.linear.example/mcp', { origin: 'mcp' }, noNetwork);
  assert.equal(shadow.candidate.name, 'linear-2');
  assert.equal(shadow.renamedFrom, 'linear');
  assert.equal(listToolAdds().length, 2);
});

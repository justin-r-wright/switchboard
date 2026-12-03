import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findBinary, hostMarkdown, hosts, hostStatuses } from '../dist/hosts.js';
import { saveConfig } from '../dist/index.js';
import { appendRun } from '../dist/state.js';
import { createUiServer } from '../dist/ui/server.js';

function isolate(t) {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-hosts-test-'));
  const variables = {
    HOME: join(root, 'home'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_STATE_HOME: join(root, 'state'),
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

function setEnv(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

test('docs/hosts.md generated regions stay in sync with src/hosts.ts', () => {
  const docsPath = fileURLToPath(new URL('../docs/hosts.md', import.meta.url));
  let markdown = readFileSync(docsPath, 'utf8');
  const byId = new Map(hosts.map(host => [host.id, host]));

  if (process.env.UPDATE_HOSTS_DOC === '1') {
    const updated = markdown.replace(
      /<!-- generated:host ([a-z0-9-]+) -->[\s\S]*?<!-- \/generated:host \1 -->/g,
      (full, id) => {
        const host = byId.get(id);
        return host ? `<!-- generated:host ${id} -->\n${hostMarkdown(host)}\n<!-- /generated:host ${id} -->` : full;
      },
    );
    if (updated !== markdown) {
      writeFileSync(docsPath, updated, 'utf8');
      markdown = updated;
    }
  }

  const startMarkers = [...markdown.matchAll(/<!-- generated:host ([^\s>]+) -->/g)].map(match => match[1]);
  const endMarkers = [...markdown.matchAll(/<!-- \/generated:host ([^\s>]+) -->/g)].map(match => match[1]);
  assert.deepEqual(startMarkers, endMarkers, 'mismatched generated:host start/end markers in docs/hosts.md');
  for (const id of startMarkers) {
    assert.ok(byId.has(id), `unknown generated:host region "${id}" in docs/hosts.md`);
  }

  const regions = new Map();
  for (const match of markdown.matchAll(/<!-- generated:host ([a-z0-9-]+) -->([\s\S]*?)<!-- \/generated:host \1 -->/g)) {
    const id = match[1];
    assert.equal(regions.has(id), false, `duplicate generated:host region "${id}" in docs/hosts.md`);
    regions.set(id, match[2]);
  }

  for (const host of hosts) {
    assert.ok(regions.has(host.id), `missing generated:host region for ${host.id} in docs/hosts.md`);
    assert.equal(
      regions.get(host.id),
      `\n${hostMarkdown(host)}\n`,
      `docs/hosts.md is out of sync with src/hosts.ts for ${host.id}. Run: UPDATE_HOSTS_DOC=1 node --test test/hosts.test.mjs`,
    );
  }
});

test('findBinary resolves @justin-r-wright/switchboard on PATH and skips unrelated switchboard-router', t => {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-bin-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const routerPkg = join(root, 'router-pkg');
  mkdirSync(join(routerPkg, 'dist'), { recursive: true });
  writeFileSync(join(routerPkg, 'package.json'), JSON.stringify({ name: 'switchboard-router' }));
  writeFileSync(join(routerPkg, 'dist', 'cli.js'), '');

  const sbPkg = join(root, 'sb-pkg');
  mkdirSync(join(sbPkg, 'dist', 'shim'), { recursive: true });
  writeFileSync(join(sbPkg, 'package.json'), JSON.stringify({ name: '@justin-r-wright/switchboard' }));
  writeFileSync(join(sbPkg, 'dist', 'cli.js'), '');
  writeFileSync(join(sbPkg, 'dist', 'shim', 'claude.js'), '');

  const earlierBin = join(root, 'earlier-bin');
  const realBin = join(root, 'bin');
  mkdirSync(earlierBin, { recursive: true });
  mkdirSync(realBin, { recursive: true });
  symlinkSync(join(routerPkg, 'dist', 'cli.js'), join(earlierBin, 'switchboard'));
  symlinkSync(join(sbPkg, 'dist', 'cli.js'), join(realBin, 'switchboard'));
  symlinkSync(join(sbPkg, 'dist', 'shim', 'claude.js'), join(realBin, 'switchboard-claude'));

  setEnv(t, 'PATH', [earlierBin, realBin].join(delimiter));
  assert.deepEqual(findBinary('switchboard'), { path: join(realBin, 'switchboard'), onPath: true });
  assert.deepEqual(findBinary('switchboard-claude'), { path: join(realBin, 'switchboard-claude'), onPath: true });

  setEnv(t, 'PATH', '');
  const fallbackSb = findBinary('switchboard');
  assert.equal(fallbackSb.onPath, false);
  assert.ok(fallbackSb.path.endsWith(join('dist', 'cli.js')));
  const fallbackClaude = findBinary('switchboard-claude');
  assert.equal(fallbackClaude.onPath, false);
  assert.ok(fallbackClaude.path.endsWith(join('dist', 'shim', 'claude.js')));
});

test('findBinary returns managed launchers from PATH and from a managed build off PATH', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'switchboard-managed-bin-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const install = join(root, 'install');
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const bin = join(install, 'bin');
  const build = execFileSync(process.execPath, [
    join(repo, 'scripts', 'activate-gateway.mjs'), '--from', repo, '--prefix', install,
  ], { encoding: 'utf8', timeout: 10_000 }).trim();
  const expected = onPath => ['switchboard', 'switchboard-claude'].map(name => ({ path: join(bin, name), onPath }));

  setEnv(t, 'PATH', bin);
  assert.deepEqual([findBinary('switchboard'), findBinary('switchboard-claude')], expected(true));
  const managed = pathToFileURL(join(install, 'releases', build, 'dist', 'hosts.js')).href;
  const output = execFileSync(process.execPath, ['--input-type=module', '--eval', `
    import { findBinary } from ${JSON.stringify(managed)};
    console.log(JSON.stringify([findBinary('switchboard'), findBinary('switchboard-claude')]));
  `], { env: { PATH: '' }, encoding: 'utf8', timeout: 5000 });
  assert.deepEqual(JSON.parse(output), expected(false));
});

test('hostStatuses reads OpenBot custom-agents.json read-only without leaking secrets', { skip: process.platform !== 'darwin' }, async t => {
  const root = isolate(t);
  const openbotDir = join(root, 'home', 'Library', 'Application Support', 'OpenBot');
  const agentsPath = join(openbotDir, 'custom-agents.json');

  assert.equal(hostStatuses().openbot.state, 'not-detected');

  mkdirSync(openbotDir, { recursive: true });
  writeFileSync(agentsPath, JSON.stringify({ version: 1, agents: [] }));
  assert.equal(hostStatuses().openbot.state, 'not-detected');

  const payload = JSON.stringify({
    version: 1,
    agents: [
      { id: 'other', name: 'Other', command: 'other-bin', args: [], envNames: ['SECRET_KEY'], secret: 'SENTINEL-SECRET' },
      { id: 'sb', name: 'Switchboard\u0007', command: '/x/switchboard', args: ['acp'], envNames: ['PATH'], secret: 'SENTINEL-SECRET' },
    ],
  });
  writeFileSync(agentsPath, payload, { mode: 0o644 });
  const beforeBytes = readFileSync(agentsPath);
  const beforeStat = statSync(agentsPath);

  saveConfig({
    version: 1,
    accounts: [{ id: 'claude-a', provider: 'claude', home: '~/claude-a' }],
    classes: [{ name: 'coding', routes: [{ account: 'claude-a', model: 'sonnet', effort: null }] }],
  });

  const { server, launchToken } = createUiServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { token } = await (await fetch(`${origin}/api/session`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${launchToken}` },
  })).json();

  const res = await fetch(`${origin}/api/hosts`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const rawBody = await res.text();
  assert.equal(rawBody.includes('SENTINEL-SECRET'), false);
  assert.equal(rawBody.includes('envNames'), false);
  const body = JSON.parse(rawBody);
  assert.deepEqual(body.hosts.find(host => host.id === 'openbot').status, {
    state: 'connected',
    entryName: 'Switchboard',
  });

  assert.deepEqual(readFileSync(agentsPath), beforeBytes);
  const afterStat = statSync(agentsPath);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  assert.equal(afterStat.mode, beforeStat.mode);

  writeFileSync(agentsPath, '{not json');
  assert.equal(hostStatuses().openbot.state, 'cant-check');
});

test('hostStatuses derives lastUsed and used/cant-check states from runs.jsonl', async t => {
  isolate(t);
  await appendRun({
    run: 'r-openbot-old', class: 'coding', platform: 'acp',
    origin: { agentName: 'OpenBot' },
    started: '2026-11-30T10:00:00.000Z', ended: '2026-11-30T10:01:00.000Z',
    outcome: 'ok', attempts: [],
  });
  await appendRun({
    run: 'r-openbot-new', class: 'coding', platform: 'acp',
    origin: { agentName: 'OpenBot' },
    started: '2026-11-30T12:00:00.000Z', ended: '2026-11-30T12:01:00.000Z',
    outcome: 'ok', attempts: [],
  });
  await appendRun({
    run: 'r-orca', class: 'coding', platform: 'acp',
    origin: { agentName: 'orca' },
    started: '2026-11-30T11:30:00.000Z', ended: '2026-11-30T11:31:00.000Z',
    outcome: 'ok', attempts: [],
  });
  await appendRun({
    run: 'r-multica-old', class: 'coding', platform: 'multica',
    started: '2026-11-30T09:00:00.000Z', ended: '2026-11-30T09:01:00.000Z',
    outcome: 'ok', attempts: [],
  });
  await appendRun({
    run: 'r-multica-new', class: 'coding', platform: 'multica',
    started: '2026-11-30T13:00:00.000Z', ended: '2026-11-30T13:01:00.000Z',
    outcome: 'ok', attempts: [],
  });
  await appendRun({
    run: 'r-cli', class: 'coding', platform: 'cli',
    started: '2026-11-30T14:00:00.000Z', ended: '2026-11-30T14:01:00.000Z',
    outcome: 'ok', attempts: [],
  });

  const statuses = hostStatuses();
  assert.equal(statuses.openbot.lastUsed, '2026-11-30T12:00:00.000Z');
  assert.ok(!Object.hasOwn(statuses.openbot, 'unavailableTools'));
  assert.deepEqual(statuses.multica, { state: 'used', lastUsed: '2026-11-30T13:00:00.000Z' });
  assert.deepEqual(statuses['orca-chat'], { state: 'used', lastUsed: '2026-11-30T11:30:00.000Z' });
  assert.deepEqual(statuses['orca-scm'], { state: 'cant-check' });
});

test('hostStatuses reports unavailable MCP tools for the ACP host that forwarded them', async t => {
  isolate(t);
  const started = '2026-12-01T10:00:00.000Z';
  const ended = '2026-12-01T10:00:01.000Z';
  const name = 'posthog';
  const cause = 'sign-in required';
  for (const [run, host, required] of [['r_openbot', 'OpenBot', false], ['r_orca', 'Orca', true]]) {
    await appendRun({
      run, class: 'coding', platform: 'acp', started, ended, origin: { agentName: host },
      outcome: required ? 'failed' : 'ok', attempts: [{
        provider: 'codex', account: 'fixture', model: 'test', effort: null, started, ended,
        reason: 'test fixture', outcome: required ? 'other' : 'ok',
        hostTools: { forwarded: [name], unavailable: [{ name, cause, ...(required ? { required: true } : {}) }] },
      }],
    });
  }
  const statuses = hostStatuses();
  assert.deepEqual(statuses.openbot.unavailableTools, [
    { name, host: 'OpenBot', cause, required: false, lastFailed: ended, run: 'r_openbot' },
  ]);
  assert.deepEqual(statuses['orca-chat'].unavailableTools, [
    { name, host: 'Orca', cause, required: true, lastFailed: ended, run: 'r_orca' },
  ]);
  assert.ok(!Object.hasOwn(statuses.multica, 'unavailableTools'));
});

test('GET /api/hosts requires a session token and returns binaries, path, classes, and ordered hosts', async t => {
  isolate(t);
  saveConfig({
    version: 1,
    accounts: [{ id: 'claude-a', provider: 'claude', home: '~/claude-a' }],
    classes: [
      { name: 'coding', routes: [{ account: 'claude-a', model: 'sonnet', effort: null }] },
      { name: 'fast', routes: [{ account: 'claude-a', model: 'haiku', effort: null }] },
    ],
  });

  const { server, launchToken } = createUiServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;

  assert.equal((await fetch(`${origin}/api/hosts`)).status, 401);

  const { token } = await (await fetch(`${origin}/api/session`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${launchToken}` },
  })).json();
  const res = await fetch(`${origin}/api/hosts`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const data = await res.json();

  assert.equal(typeof data.binaries.switchboard.path, 'string');
  assert.equal(typeof data.binaries.switchboard.onPath, 'boolean');
  assert.equal(typeof data.binaries.switchboardClaude.path, 'string');
  assert.equal(typeof data.binaries.switchboardClaude.onPath, 'boolean');
  assert.equal(data.path, process.env.PATH ?? '');
  assert.deepEqual(data.classes, ['coding', 'fast']);
  assert.deepEqual(data.hosts.map(host => host.id), ['openbot', 'multica', 'orca-chat', 'orca-scm']);
  for (const host of data.hosts) {
    assert.ok(Array.isArray(host.setup) && host.setup.length > 0);
    assert.ok(Array.isArray(host.undo) && host.undo.length > 0);
    assert.ok(host.status && typeof host.status.state === 'string');
  }
  assert.ok(JSON.stringify(data.hosts).includes('{{switchboard}}'));
  assert.ok(JSON.stringify(data.hosts).includes('{{class}}'));
});

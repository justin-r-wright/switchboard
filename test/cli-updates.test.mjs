import assert from 'node:assert/strict';
import { uiHeaders } from './ui-access.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { fakeAgySignIn } from './fixtures/agy.mjs';
import { brewFailure, detectMethod, lookupLatest, plainTerminalText } from '../dist/cli-versions.js';
import { saveConfig } from '../dist/config.js';
import { runClass } from '../dist/router.js';
import { activeRuns, appendRun, statePath } from '../dist/state.js';
import { atomicJson } from '../dist/storage.js';
import { createUiServer } from '../dist/ui/server.js';

const fakeBin = fileURLToPath(new URL('./fake-cli/', import.meta.url));
const fakeProvider = new URL('./fake-cli/provider.mjs', import.meta.url).href;
const deadPid = 0x7fffffff;
const servers = [];
const stop = server => new Promise(resolve => server.close(resolve));

function isolate(t) {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-cli-updates-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  const variables = {
    HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state'),
    PATH: [fakeBin, bin].join(delimiter), MULTICA_TEST_GATE: undefined,
  };
  const previous = Object.fromEntries(Object.keys(variables).map(key => [key, process.env[key]]));
  function apply(env) {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  apply(variables);
  t.after(async () => {
    // Stop the servers first: their update loop must never see the real state directory.
    await Promise.all(servers.splice(0).map(stop));
    apply(previous);
    rmSync(root, { recursive: true, force: true });
  });
  function account(id, provider, mode = id, bin) {
    const home = join(root, 'accounts', id, mode);
    mkdirSync(home, { recursive: true });
    if (provider === 'claude') writeFileSync(join(home, 'cli-version'), '1.0.0');
    if (provider === 'agy') fakeAgySignIn(home);
    return { id, provider, home, ...(bin && { bin }) };
  }
  return { root, account };
}

async function serve(t, latest, cliIdle) {
  const { server, connectKey } = createUiServer({ latest, cliIdle });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const access = await uiHeaders(origin, connectKey);
  function request(route, method = 'GET', body, authorized = true) {
    return fetch(origin + '/api/' + route, {
      method,
      headers: { ...(authorized ? access : { Origin: access.Origin }), ...(body && { 'Content-Type': 'application/json' }) },
      body: JSON.stringify(body),
    });
  }
  async function versions(method) {
    const response = await request('cli-versions', method);
    assert.equal(response.status, 200);
    return response.json();
  }
  return { request, versions, stop: () => stop(server) };
}

async function until(read, ready = Boolean) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = await read();
    if (ready(value)) return value;
    assert.ok(Date.now() < deadline, 'Timed out waiting for the fake CLI');
    await delay(20);
  }
}

test('CLI update method recognizes supported install paths and rejects unsafe names', () => {
  assert.deepEqual(detectMethod('/usr/lib/node_modules/@openai/codex/bin/codex.js', 'codex'), { method: 'npm', name: '@openai/codex' });
  assert.deepEqual(detectMethod('/opt/homebrew/Cellar/opencode/1.19.6/bin/opencode', 'opencode-go'), { method: 'brew', name: 'opencode' });
  assert.deepEqual(detectMethod('/opt/homebrew/Caskroom/codex/0.12.0/codex', 'codex'), { method: 'brew-cask', name: 'codex' });
  assert.deepEqual(detectMethod('/opt/fixture/.local/share/claude/versions/2.1.331', 'claude'), { method: 'claude-native', name: '@anthropic-ai/claude-code' });
  for (const path of ['/usr/lib/node_modules/not%2fsafe/index.js', '/Cellar/../1.0.0/tool', '/usr/lib/node_modules/@scope/index.js']) {
    assert.deepEqual(detectMethod(path, 'claude'), { method: 'unknown' });
  }
  assert.deepEqual(detectMethod('/opt/homebrew/Cellar/agy/1.0.0/bin/agy', 'agy'), { method: 'self' });
});

test('CLI latest lookup uses bounded official endpoints and the isolated agy updater status', async t => {
  const { account } = isolate(t);
  const values = [
    ['https://registry.npmjs.org/-/package/%40openai%2Fcodex/dist-tags', { latest: '1.4.2' }],
    ['https://formulae.brew.sh/api/formula/opencode.json', { versions: { stable: '1.4.3' } }],
    ['https://raw.githubusercontent.com/anomalyco/homebrew-tap/master/opencode-v2.rb', 'class OpencodeV2 < Formula\n  version "2.4.3"\nend'],
    ['https://formulae.brew.sh/api/cask/codex.json', { version: '1.4.4' }],
  ];
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, options) => {
    const [expected, data] = values.shift();
    assert.equal(url, expected);
    assert.equal(options.redirect, 'manual');
    assert.ok(options.signal instanceof AbortSignal);
    return typeof data === 'string' ? new Response(data) : Response.json(data);
  };
  assert.deepEqual(await lookupLatest({ bin: '/lib/node_modules/@openai/codex/bin/codex', provider: 'codex' }), { method: 'npm', latest: '1.4.2' });
  assert.deepEqual(await lookupLatest({ bin: '/Cellar/opencode/1.0.0/bin/opencode', provider: 'opencode-go' }), { method: 'brew', latest: '1.4.3' });
  assert.deepEqual(await lookupLatest({ bin: '/Cellar/opencode-v2/2.4.3/bin/opencode', provider: 'opencode-go' }), { method: 'brew', latest: '2.4.3' });
  assert.deepEqual(await lookupLatest({ bin: '/Caskroom/codex/1.0.0/codex', provider: 'codex' }), { method: 'brew-cask', latest: '1.4.4' });
  assert.equal(values.length, 0);
  globalThis.fetch = async () => new Response(' '.repeat(1024 * 1024 + 1));
  await assert.rejects(lookupLatest({ bin: '/lib/node_modules/codex/index.js', provider: 'codex' }),
    { message: 'registry.npmjs.org sent more than 1 MB for the update check. Switchboard may need an update.' });
  globalThis.fetch = async () => Response.json({ beta: '1.5.0' });
  await assert.rejects(lookupLatest({ bin: '/lib/node_modules/codex/index.js', provider: 'codex' }),
    { message: "registry.npmjs.org didn't return a version for the update check. Switchboard may need an update." });
  globalThis.fetch = async () => new Response('class OpencodeV2 < Formula\nend');
  await assert.rejects(lookupLatest({ bin: '/Cellar/opencode-v2/2.4.3/bin/opencode', provider: 'opencode-go' }),
    { message: "raw.githubusercontent.com didn't return a version for the update check. Switchboard may need an update." });

  const agy = account('agy', 'agy');
  const tool = { account: agy, bin: '/bin/fixture', provider: 'agy' };
  assert.deepEqual(await lookupLatest(tool), { method: 'self', selfStatus: undefined });
  const dir = join(agy.home, '.gemini', 'antigravity-cli', 'updater');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'update_status.json'), JSON.stringify({ success: false, message: 'fixture error' }));
  assert.deepEqual(await lookupLatest(tool), { method: 'self', selfStatus: { success: false, message: 'fixture error' } });
});

test('CLI latest lookup follows same-site redirects, including a moved OpenCode tap', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const moved = (location, status = 301) => new Response(null, { status, headers: { Location: location } });
  const routes = new Map([
    ['https://raw.githubusercontent.com/anomalyco/homebrew-tap/master/opencode-v2.rb',
      () => moved('https://raw.githubusercontent.com/anomalyco/homebrew-tap-renamed/master/opencode-v2.rb')],
    ['https://raw.githubusercontent.com/anomalyco/homebrew-tap-renamed/master/opencode-v2.rb',
      () => new Response('class OpencodeV2 < Formula\n  version "2.6.0"\nend')],
    ['https://formulae.brew.sh/api/formula/opencode.json', () => moved('/api/formula/opencode-ai.json', 308)],
    ['https://formulae.brew.sh/api/formula/opencode-ai.json', () => Response.json({ versions: { stable: '1.9.0' } })],
  ]);
  const requested = [];
  globalThis.fetch = async (url, options) => {
    requested.push(url);
    assert.equal(options.redirect, 'manual');
    return routes.get(url)?.() ?? new Response(null, { status: 404 });
  };
  assert.deepEqual(await lookupLatest({ bin: '/Cellar/opencode-v2/2.4.3/bin/opencode', provider: 'opencode-go' }), { method: 'brew', latest: '2.6.0' });
  assert.deepEqual(await lookupLatest({ bin: '/Cellar/opencode/1.0.0/bin/opencode', provider: 'opencode-go' }), { method: 'brew', latest: '1.9.0' });
  assert.equal(requested.length, 4);

  const opencode = { bin: '/Cellar/opencode/1.0.0/bin/opencode', provider: 'opencode-go' };
  for (const location of ['https://example.com/opencode.json', 'http://formulae.brew.sh/api/formula/opencode.json']) {
    routes.set('https://formulae.brew.sh/api/formula/opencode.json', () => moved(location));
    await assert.rejects(lookupLatest(opencode),
      { message: "formulae.brew.sh redirected the update check to an address Switchboard won't follow." });
  }
  routes.set('https://formulae.brew.sh/api/formula/opencode.json', () => new Response(null, { status: 302 }));
  await assert.rejects(lookupLatest(opencode), { message: 'formulae.brew.sh sent a redirect without a valid address.' });
  routes.set('https://formulae.brew.sh/api/formula/opencode.json', () => moved('/api/formula/opencode.json'));
  await assert.rejects(lookupLatest(opencode), { message: 'formulae.brew.sh redirected the update check too many times.' });
});

test('CLI latest lookup names the real cause when a check fails', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const claude = { bin: '/fixture/.local/share/claude/versions/2.1.0', provider: 'claude' };
  const failWith = cause => { globalThis.fetch = async () => { throw new TypeError('fetch failed', { cause }); }; };
  const certificate = Object.assign(new Error('unable to get local issuer certificate'), { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' });
  failWith(certificate);
  await assert.rejects(lookupLatest(claude), {
    message: "Couldn't verify the certificate for registry.npmjs.org (UNABLE_TO_GET_ISSUER_CERT_LOCALLY). " +
      "Check your proxy and any SSL_CERT_FILE in Switchboard's environment, then restart Switchboard.",
  });
  failWith(Object.assign(new Error('getaddrinfo ENOTFOUND registry.npmjs.org'), { code: 'ENOTFOUND' }));
  await assert.rejects(lookupLatest(claude), { message: "Couldn't find registry.npmjs.org. Check your internet connection." });
  failWith(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
  await assert.rejects(lookupLatest(claude),
    { message: "Couldn't connect to registry.npmjs.org (ECONNREFUSED). Check your internet connection or proxy." });
  failWith(new Error('other side closed'));
  await assert.rejects(lookupLatest(claude), { message: "Couldn't reach registry.npmjs.org: other side closed. Check your internet connection or proxy." });
  globalThis.fetch = async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
  await assert.rejects(lookupLatest(claude), { message: "registry.npmjs.org didn't answer within 5 seconds. Try again later." });
  globalThis.fetch = async () => new Response('missing', { status: 404 });
  await assert.rejects(lookupLatest(claude), { message: 'registry.npmjs.org returned HTTP 404. Switchboard may need an update.' });
  globalThis.fetch = async () => new Response('slow down', { status: 429 });
  await assert.rejects(lookupLatest(claude), { message: 'registry.npmjs.org returned HTTP 429. Try again later.' });
  globalThis.fetch = async () => new Response('busy', { status: 503 });
  await assert.rejects(lookupLatest(claude), { message: 'registry.npmjs.org returned HTTP 503. Try again later.' });
});

test('CLI versions shows the named cause on the settings card', async t => {
  const { account } = isolate(t);
  saveConfig({ version: 1, classes: [], accounts: [account('codex', 'codex')] });
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:')) return originalFetch(url, options);
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }) });
  };
  const { versions } = await serve(t, tool => lookupLatest({ ...tool, bin: '/lib/node_modules/@openai/codex/bin/codex' }));
  const [codex] = (await versions('POST')).tools;
  assert.equal(codex.installed, '1.0.0');
  assert.equal(codex.latest, undefined);
  assert.equal(codex.error, "Couldn't find registry.npmjs.org. Check your internet connection.");
});

test('Switchboard treats an empty SSL_CERT_FILE or SSL_CERT_DIR as unset', () => {
  const cli = new URL('../dist/cli.js', import.meta.url).href;
  const script = `await import(${JSON.stringify(cli)}); ` +
    "console.log(JSON.stringify(['SSL_CERT_FILE', 'SSL_CERT_DIR', 'SSL_CERT_KEEP'].map(name => process.env[name] ?? null)))";
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script, '--', 'switchboard', '--version'], {
    env: { ...process.env, SSL_CERT_FILE: '', SSL_CERT_DIR: '', SSL_CERT_KEEP: '' }, encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(output.trim().split('\n').at(-1)), [null, null, '']);
  const kept = execFileSync(process.execPath, ['--input-type=module', '-e', script, '--', 'switchboard', '--version'], {
    env: { ...process.env, SSL_CERT_FILE: '/fixture/cert.pem', SSL_CERT_DIR: '/fixture/certs' }, encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(kept.trim().split('\n').at(-1)).slice(0, 2), ['/fixture/cert.pem', '/fixture/certs']);
});

test('CLI versions deduplicate realpaths, cache lookups and flag only eligible updates', async t => {
  const { root, account } = isolate(t);
  const symlink = join(root, 'claude-alias');
  symlinkSync(join(fakeBin, 'claude'), symlink);
  saveConfig({ version: 1, classes: [], accounts: [
    account('first', 'claude'), account('shared', 'claude', 'shared', symlink),
    account('go', 'opencode-go'), account('codex', 'codex'), account('agy', 'agy'),
  ] });
  const releases = {
    claude: { method: 'npm', latest: '1.10.0' },
    'opencode-go': { method: 'brew', latest: '3.0.0' },
    codex: { method: 'unknown' },
    agy: { method: 'self', selfStatus: { success: false, message: 'Automatic update failed' } },
  };
  let checked = 0;
  const { request, versions } = await serve(t, async ({ provider }) => {
    checked++;
    return releases[provider];
  });
  assert.equal((await request('cli-versions', 'GET', undefined, false)).status, 401);
  assert.equal((await request('cli-versions', 'POST', undefined, false)).status, 401);
  assert.equal((await request('cli-update', 'POST', { tool: 'claude' }, false)).status, 401);
  assert.equal((await request('cli-dismiss', 'POST', { tool: 'claude', version: '1.10.0' }, false)).status, 401);
  const [{ tools, checkedAt }] = await Promise.all([versions(), versions()]);
  assert.equal(checked, 4);
  assert.ok(Number.isFinite(Date.parse(checkedAt)));
  assert.deepEqual(tools.map(({ tool, method, installed, behind, major, canUpdate }) =>
    [tool, method, installed, behind, major, canUpdate]), [
    ['claude', 'npm', '1.0.0', true, false, true],
    ['opencode', 'brew', '1.0.0', true, true, false],
    ['codex', 'unknown', '1.0.0', false, false, false],
    ['agy', 'self', '1.0.0', false, false, true],
  ]);
  assert.equal(tools[1].updateCommand, 'opencode upgrade');
  assert.equal(tools[3].error, 'Automatic update failed');
  for (const tool of ['opencode', 'codex', '../claude']) {
    assert.equal((await request('cli-update', 'POST', { tool })).status, 400);
  }
  assert.equal((await request('cli-update', 'POST', { tool: 'claude', confirmActive: 'true' })).status, 400);
  assert.equal(checked, 4);
  releases.codex = { method: 'npm', latest: '2.0.0-rc.1' };
  const forced = await versions('POST');
  assert.equal(checked, 8);
  const codex = forced.tools.find(row => row.tool === 'codex');
  assert.equal(codex.behind, false);
  assert.equal(codex.major, true);
  assert.equal(codex.canUpdate, false);
});

test('CLI update moves an installed prerelease to its matching stable release', async t => {
  const { account } = isolate(t);
  const codex = account('codex', 'codex');
  writeFileSync(join(codex.home, 'cli-version'), '1.2.3-beta.1+build.5');
  writeFileSync(join(codex.home, 'cli-next'), '1.2.3');
  saveConfig({ version: 1, classes: [], accounts: [codex] });
  const { request, versions } = await serve(t, async () => ({ method: 'npm', latest: '1.2.3' }));

  const [row] = (await versions()).tools;
  assert.equal(row.installed, '1.2.3-beta.1+build.5');
  assert.equal(row.behind, true);
  assert.equal(row.major, false);
  assert.equal(row.canUpdate, true);
  assert.equal((await request('cli-update', 'POST', { tool: 'codex' })).status, 202);
  const done = await until(async () => (await versions()).tools[0], row => row.status === 'done');
  assert.deepEqual([done.result.from, done.result.to], ['1.2.3-beta.1+build.5', '1.2.3']);
  assert.equal(done.canUpdate, false);

  writeFileSync(join(codex.home, 'cli-version'), '1.2.3+build.6');
  const [stable] = (await versions('POST')).tools;
  assert.equal(stable.installed, '1.2.3+build.6');
  assert.equal(stable.behind, false);
});

test('CLI tool IDs distinguish multiple installs of one provider', async t => {
  const { root, account } = isolate(t);
  const another = join(root, 'claude');
  writeFileSync(another, `#!/usr/bin/env node\nimport '${fakeProvider}';\n`, { mode: 0o755 });
  saveConfig({ version: 1, classes: [], accounts: [
    account('first', 'claude'), account('other', 'claude', 'other', another),
    account('shared', 'claude', 'shared', another),
  ] });
  const { versions } = await serve(t, async () => ({ method: 'unknown' }));
  assert.deepEqual((await versions()).tools.map(row => row.tool), ['claude:first', 'claude:other']);
});

test('CLI major upgrade command runs the selected custom executable with shell quoting', async t => {
  const { root, account } = isolate(t);
  const custom = join(root, "other's $cli");
  writeFileSync(custom, '#!/bin/sh\ncase "$1" in\n  --version) echo 1.0.0 ;;\n  *) echo "selected CLI: $*" ;;\nesac\n', { mode: 0o755 });
  const first = account('first', 'claude');
  saveConfig({ version: 1, classes: [], accounts: [first, account('other', 'claude', 'other', custom)] });
  const { versions } = await serve(t, async () => ({ method: 'npm', latest: '2.0.0' }));

  const [defaultRow, customRow] = (await versions()).tools;
  assert.equal(defaultRow.updateCommand, 'claude update');
  assert.equal(customRow.tool, 'claude:other');
  assert.equal(customRow.major, true);
  assert.equal(customRow.canUpdate, false);
  assert.equal(execFileSync('/bin/sh', ['-c', customRow.updateCommand], {
    encoding: 'utf8', env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: first.home },
  }), 'selected CLI: update\n');
});

test('CLI update requires confirmation for active runs and concurrently accepts just one update', async t => {
  const { root, account } = isolate(t);
  const claude = account('claude', 'claude');
  saveConfig({ version: 1, classes: [], accounts: [claude] });
  const started = new Date().toISOString();
  const run = { run: 'running', pid: process.pid, class: 'coding', provider: 'claude', account: claude.id, started };
  const pending = { run: 'pending', pid: process.pid, class: 'review', started };
  atomicJson(statePath('active/running.json'), run);
  atomicJson(statePath('active/pending.json'), pending);
  atomicJson(statePath('active/other.json'), { ...run, run: 'other', provider: 'agy' });
  atomicJson(statePath('active/dead.json'), { ...run, run: 'dead', pid: deadPid });
  process.env.MULTICA_TEST_GATE = root;
  const latest = async () => ({ method: 'npm', latest: '1.1.0' });
  const { request, versions } = await serve(t, latest);
  const another = await serve(t, latest);
  const action = { tool: 'claude' };
  const reply = await request('cli-update', 'POST', action);
  assert.equal(reply.status, 409);
  assert.deepEqual((await reply.json()).activeRuns.sort((a, b) => a.run.localeCompare(b.run)), [pending, run]);
  assert.equal(existsSync(statePath('active/dead.json')), false);
  assert.equal(existsSync(statePath('updating/claude.json')), false);
  const confirmed = { ...action, confirmActive: true };
  const first = await request('cli-update', 'POST', confirmed);
  assert.equal(first.status, 202);
  await until(() => existsSync(join(root, 'provider.json')));
  assert.equal((await versions()).tools[0].status, 'updating');
  assert.equal((await another.request('cli-update', 'POST', confirmed)).status, 409);
  assert.equal(statSync(statePath('updating/claude.json')).mode & 0o777, 0o600);
  writeFileSync(join(root, 'release'), '');
  const done = await until(async () => (await versions()).tools[0], row => row.status === 'done');
  assert.equal(done.status, 'done');
  assert.equal(done.installed, '1.1.0');
  assert.equal(done.canUpdate, false);
  assert.deepEqual([done.result.from, done.result.to, done.result.code], ['1.0.0', '1.1.0', 0]);
  assert.match(done.result.output, /Updated/);
  assert.equal(existsSync(statePath('updating/claude.json')), false);
});

test('CLI update failure exposes the exit code and fake error', async t => {
  const { account } = isolate(t);
  saveConfig({ version: 1, classes: [], accounts: [account('codex', 'codex', 'update-fail')] });
  const { request, versions } = await serve(t, async () => ({ method: 'npm', latest: '1.1.0' }));
  assert.equal((await request('cli-update', 'POST', { tool: 'codex' })).status, 202);
  const failed = await until(async () => (await versions()).tools[0], row => row.status === 'failed');
  assert.equal(failed.result.code, 1);
  assert.match(failed.result.output, /fake update error: permission denied/);
  assert.equal(failed.canUpdate, true);
  assert.equal(existsSync(statePath('updating/codex.json')), false);
});

test('CLI update follows a versioned replacement and caps and redacts the result', async t => {
  const { root, account } = isolate(t);
  const oldBin = join(root, 'old');
  const newBin = join(root, 'new');
  const link = join(root, 'tool');
  symlinkSync(oldBin, link);
  writeFileSync(newBin, "#!/usr/bin/env node\nconsole.log('1.1.0');\n", { mode: 0o755 });
  writeFileSync(oldBin, `#!/usr/bin/env node
import { renameSync, symlinkSync } from 'node:fs';
const link = ${JSON.stringify(link)};
if (process.argv[2] === '--version') console.log('1.0.0');
else if (process.argv[2] === 'update') {
  symlinkSync(${JSON.stringify(newBin)}, link + '.next');
  renameSync(link + '.next', link);
  console.log('discarded beginning');
  console.log('x'.repeat(70 * 1024));
  console.log('TOKEN=synthetic-output-secret');
  console.log('PASSWORD="' + 'fixture-secret-value'.repeat(4096) + '"');
} else process.exit(1);
`, { mode: 0o755 });
  saveConfig({ version: 1, classes: [], accounts: [account('claude', 'claude', 'ok', link)] });
  const { request, versions } = await serve(t, async () => ({ method: 'npm', latest: '1.1.0' }));
  assert.equal((await request('cli-update', 'POST', { tool: 'claude' })).status, 202);
  const done = await until(async () => (await versions()).tools[0], row => row?.status === 'done');
  assert.equal(done.bin, realpathSync(newBin));
  assert.deepEqual([done.result.from, done.result.to], ['1.0.0', '1.1.0']);
  assert.ok(Buffer.byteLength(done.result.output) <= 64 * 1024);
  assert.match(done.result.output, /TOKEN=\[redacted\]/);
  assert.match(done.result.output, /PASSWORD=\[redacted\]/);
  assert.doesNotMatch(done.result.output, /discarded beginning|synthetic-output-secret|fixture-secret-value/);
});

test('CLI dismissal persists across servers and only hides the matching version', async t => {
  const { account } = isolate(t);
  const claude = account('claude', 'claude');
  saveConfig({ version: 1, classes: [], accounts: [claude] });
  let release = '1.1.0';
  const latest = async () => ({ method: 'npm', latest: release });
  const { request, versions } = await serve(t, latest);
  const action = { tool: 'claude' };
  assert.equal((await request('cli-dismiss', 'POST', { ...action, version: '1.0.0' })).status, 400);
  assert.equal((await request('cli-dismiss', 'POST', { ...action, version: release })).status, 200);
  assert.equal((await versions()).tools[0].dismissed, true);
  assert.equal(statSync(statePath('cli-updates.json')).mode & 0o777, 0o600);
  const restarted = await serve(t, latest);
  assert.equal((await restarted.versions()).tools[0].dismissed, true);
  release = '1.2.0';
  assert.equal((await restarted.versions('POST')).tools[0].dismissed, false);

  writeFileSync(join(claude.home, 'cli-next'), '1.0.0');
  assert.equal((await restarted.request('cli-update', 'POST', action)).status, 202);
  const done = await until(async () => (await restarted.versions()).tools[0], row => row.status === 'done');
  assert.match(done.result.output, /Already up to date/);
  assert.equal(done.dismissed, true);
  release = '1.3.0';
  const next = (await restarted.versions('POST')).tools[0];
  assert.equal(next.dismissed, false);
  assert.equal(next.status, 'idle');
  assert.equal(next.canUpdate, true);
});

test('CLI update holds Auto group preflight and removes active registry entries on success and failure', async t => {
  const { root, account } = isolate(t);
  const bin = join(root, 'claude');
  const seen = join(root, 'preflight.json');
  writeFileSync(bin, `#!/usr/bin/env node
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
if (process.argv.includes('auth')) {
  const active = ${JSON.stringify(statePath('active'))};
  const [entry] = readdirSync(active).filter(name => name.endsWith('.json'));
  writeFileSync(${JSON.stringify(seen)}, readFileSync(join(active, entry)));
}
await import(${JSON.stringify(fakeProvider)});
`, { mode: 0o755 });
  const claude = account('claude', 'claude', 'ok', bin);
  const signedOut = account('claude', 'claude', 'signed-out', bin);
  for (const item of [claude, signedOut]) writeFileSync(join(item.home, 'cli-version'), '2.1.333');
  const route = { model: 'haiku', effort: 'low' };
  saveConfig({ version: 1, accounts: [claude], groups: [{ name: 'group', accounts: [claude.id], mode: 'auto' }],
    classes: [{ name: 'coding', routes: [{ ...route, group: 'group' }] }],
  });
  const marker = statePath('updating/claude.json');
  const jobDir = join(root, 'job');
  mkdirSync(jobDir, { recursive: true });
  const start = { cwd: jobDir, platform: 'cli', prompt: 'fixture prompt' };
  atomicJson(marker, { pid: process.pid, tool: 'claude', started: new Date().toISOString() });
  const held = runClass('coding', { ...start, runId: 'r_held', signal: AbortSignal.timeout(5000) });
  const active = await until(() => activeRuns().find(run => run.provider === 'claude'));
  assert.equal(active.account, claude.id);
  assert.equal(statSync(statePath('active/r_held.json')).mode & 0o777, 0o600);
  await delay(150);
  assert.equal(existsSync(seen), false);
  rmSync(marker);
  assert.equal((await held).log.outcome, 'ok');
  assert.equal(JSON.parse(readFileSync(seen, 'utf8')).run, 'r_held');
  assert.equal(existsSync(statePath('active/r_held.json')), false);

  saveConfig({ version: 1, accounts: [signedOut], classes: [{ name: 'coding', routes: [{ ...route, account: claude.id }] }] });
  atomicJson(marker, { pid: deadPid, tool: 'claude', started: new Date().toISOString() });
  const failed = await runClass('coding', { ...start, runId: 'r_failed', signal: AbortSignal.timeout(5000) });
  assert.doesNotMatch(failed.message, /aborted/);
  assert.equal(failed.log.outcome, 'failed');
  const failure = JSON.parse(readFileSync(seen, 'utf8'));
  assert.equal(failure.run, 'r_failed');
  assert.equal(failure.provider, 'claude');
  assert.equal(existsSync(statePath('active/r_failed.json')), false);
});

test('CLI major updates require confirmation and run the real major-upgrade command shape only for tested majors', async t => {
  const { account } = isolate(t);
  const go = account('go', 'opencode-go');
  const claude = account('claude', 'claude');
  writeFileSync(join(go.home, 'cli-version'), '1.19.6');
  writeFileSync(join(go.home, 'cli-next'), '2.4.3');
  saveConfig({ version: 1, classes: [], accounts: [go, claude] });
  const releases = {
    'opencode-go': { method: 'brew', latest: '2.4.3' },
    claude: { method: 'npm', latest: '2.0.0' },
  };
  const { request, versions } = await serve(t, async ({ provider }) => releases[provider]);
  const { tools } = await versions();
  const goRow = tools.find(row => row.tool === 'opencode');
  const claudeRow = tools.find(row => row.tool === 'claude');
  assert.equal(goRow.installed, '1.19.6');
  assert.equal(goRow.latest, '2.4.3');
  assert.equal(goRow.major, true);
  assert.equal(goRow.tested, true);
  assert.equal(goRow.canUpdate, true);
  assert.equal(goRow.updateCommand, 'opencode upgrade --major');
  assert.equal(claudeRow.major, true);
  assert.equal(claudeRow.canUpdate, false);
  const reply = await request('cli-update', 'POST', { tool: 'opencode' });
  assert.equal(reply.status, 400);
  assert.deepEqual(await reply.json(), { error: 'Confirm the major update first.' });
  assert.equal((await request('cli-update', 'POST', { tool: 'opencode', confirmMajor: 'true' })).status, 400);
  assert.equal(readFileSync(join(go.home, 'cli-version'), 'utf8'), '1.19.6');
  assert.equal((await request('cli-update', 'POST', { tool: 'opencode', confirmMajor: true })).status, 202);
  const done = await until(async () => (await versions()).tools.find(row => row.tool === 'opencode'), row => row.status === 'done');
  assert.deepEqual([done.result.from, done.result.to], ['1.19.6', '2.4.3']);
  releases['opencode-go'].latest = '3.0.0';
  const { tools: latest } = await versions('POST');
  const next = latest.find(row => row.tool === 'opencode');
  assert.deepEqual([next.installed, next.major, next.tested, next.canUpdate], ['2.4.3', true, false, false]);
  for (const tool of ['opencode', 'claude']) {
    assert.equal((await request('cli-update', 'POST', { tool, confirmMajor: true })).status, 400);
  }
});

test('OpenCode major upgrade reports failure when the old CLI exits zero without changing major', async t => {
  const { account } = isolate(t);
  const go = account('go', 'opencode-go', 'update-no-change');
  writeFileSync(join(go.home, 'cli-version'), '1.19.6');
  writeFileSync(join(go.home, 'cli-next'), '2.4.3');
  saveConfig({ version: 1, classes: [], accounts: [go] });
  const { request, versions } = await serve(t, async () => ({ method: 'brew', latest: '2.4.3' }));
  assert.equal((await request('cli-update', 'POST', { tool: 'opencode', confirmMajor: true })).status, 202);
  const failed = await until(async () => (await versions()).tools[0], row => row.status === 'failed');
  assert.match(failed.result.output, /expected major version was not installed/);
  assert.equal(failed.dismissed, false);
});

test('CLI updates skip relative PATH entries and filter empty and relative entries from updater child PATH', async t => {
  const { root, account } = isolate(t);
  const prevCwd = process.cwd();
  t.after(() => process.chdir(prevCwd));
  process.chdir(root);

  const marker = join(root, 'relative-ran');
  const relDir = join(root, 'rel-bin');
  mkdirSync(relDir, { recursive: true });
  const relScript = `#!/bin/sh\n: > ${JSON.stringify(marker)}\necho "9.9.9"\n`;
  writeFileSync(join(relDir, 'claude'), relScript, { mode: 0o755 });
  writeFileSync(join(root, 'claude'), relScript, { mode: 0o755 });

  const claude = account('claude', 'claude');
  saveConfig({ version: 1, classes: [], accounts: [claude] });

  process.env.PATH = ['', 'rel-bin', '.'].join(delimiter);
  const { versions: relVersions } = await serve(t, async () => ({ method: 'npm', latest: '1.1.0' }));
  assert.deepEqual((await relVersions()).tools, []);
  assert.equal(existsSync(marker), false);

  const absDir = join(root, 'abs-bin');
  const seenPathFile = join(root, 'updater-path.txt');
  mkdirSync(absDir, { recursive: true });
  writeFileSync(join(absDir, 'claude'), `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
if (process.argv[2] === '--version') {
  console.log('1.0.0');
} else if (process.argv[2] === 'update') {
  writeFileSync(${JSON.stringify(seenPathFile)}, process.env.PATH ?? '');
  console.log('Updated');
}
`, { mode: 0o755 });

  process.env.PATH = ['', '.', 'rel-bin', absDir, join(root, 'bin')].join(delimiter);
  const { request, versions } = await serve(t, async () => ({ method: 'npm', latest: '1.1.0' }));
  const listed = await versions();
  assert.deepEqual(listed.tools.map(row => row.tool), ['claude']);
  assert.equal(listed.tools[0].bin, realpathSync(join(absDir, 'claude')));
  assert.equal((await request('cli-update', 'POST', { tool: 'claude' })).status, 202);
  const done = await until(async () => (await versions()).tools[0], row => row.status === 'done');
  assert.equal(done.result.code, 0);
  assert.equal(existsSync(marker), false);

  const childPathEntries = readFileSync(seenPathFile, 'utf8').split(delimiter);
  assert.ok(childPathEntries.length > 0);
  assert.ok(childPathEntries.every(entry => entry.length > 0 && entry.startsWith('/')));
  assert.deepEqual(childPathEntries, [absDir, join(root, 'bin')]);
});

const untrustedTapOutput = readFileSync(new URL('./fixtures/opencode-upgrade-untrusted-tap.txt', import.meta.url), 'utf8');

test('CLI update output drops terminal escape codes and spinner redraws from captured clack output', () => {
  assert.match(untrustedTapOutput, /\x1b\[\?25l/);
  assert.match(untrustedTapOutput, /\x1b\[\?25h/);
  const plain = plainTerminalText(untrustedTapOutput);
  assert.doesNotMatch(plain, /[\x00-\x08\x0b-\x1f\x7f\x9b]|\[\?25[lh]/);
  assert.deepEqual(plain.split('\n').slice(0, 10), [
    '┌  Upgrade', '│', '●  Using method: brew', '│', '●  From 2.5.1 → 2.6.4', '│',
    '■  Upgrade failed', '│', '■  Homebrew could not install OpenCode', '│',
  ]);
  assert.match(plain, /│ {2}Command {2}brew upgrade anomalyco\/tap\/opencode-v2\n/);
  assert.equal(plainTerminalText('a\x1b]8;;https://example.test\x07link\x1b]8;;\x07 b\r\n\x1b[1;31mred\x1b[0m\tx'),
    'alink b\nred\tx');
  assert.equal(plainTerminalText('50%\r100%\ndone\r'), '100%\ndone');
});

test('Homebrew failures name the untrusted tap from brew output and never trust an unsafe name', () => {
  assert.deepEqual(brewFailure(plainTerminalText(untrustedTapOutput)), {
    reason: 'Refusing to load formula anomalyco/tap/opencode-v2 from untrusted tap anomalyco/tap. ' +
      'Run `brew trust --formula anomalyco/tap/opencode-v2` or `brew trust anomalyco/tap` to trust it.',
    trust: { tap: 'anomalyco/tap', command: 'brew trust anomalyco/tap' },
  });
  assert.deepEqual(brewFailure('Error: Refusing to load cask example/tools.v2/thing from untrusted tap example/tools.v2.\n'),
    { reason: 'Refusing to load cask example/tools.v2/thing from untrusted tap example/tools.v2.',
      trust: { tap: 'example/tools.v2', command: 'brew trust example/tools.v2' } });
  assert.deepEqual(brewFailure('Error: Refusing to load formula x/y/z from untrusted tap x/y;touch$IFS/tmp/p.\n'),
    { reason: 'Refusing to load formula x/y/z from untrusted tap x/y;touch$IFS/tmp/p.' });
  assert.deepEqual(brewFailure('==> Upgrading 1 outdated package\nError: No such file or directory @ rb_sysopen\n\nmore'),
    { reason: 'No such file or directory @ rb_sysopen' });
  assert.deepEqual(brewFailure('Homebrew could not install OpenCode'), {});
});

function brewInstalledOpenCode(root, tap) {
  const prefix = join(root, 'homebrew');
  const bin = join(prefix, 'Cellar', 'opencode-v2', '2.5.1', 'bin', 'opencode');
  const state = join(root, 'brew-fixture');
  mkdirSync(join(prefix, 'bin'), { recursive: true });
  mkdirSync(join(bin, '..'), { recursive: true });
  mkdirSync(state);
  const trusted = `const trusted = () => {
  const home = process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, 'homebrew') : join(process.env.HOME, '.homebrew');
  return existsSync(join(home, 'trust.json')) && JSON.parse(readFileSync(join(home, 'trust.json'), 'utf8')).trustedtaps?.includes(${JSON.stringify(tap)});
};`;
  writeFileSync(bin, `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
${trusted}
const state = ${JSON.stringify(state)};
const read = (name, fallback) => existsSync(join(state, name)) ? readFileSync(join(state, name), 'utf8') : fallback;
if (process.argv[2] === '--version') console.log(read('version', '2.5.1'));
else if (process.argv[2] === 'upgrade') {
  appendFileSync(join(state, 'upgrade.jsonl'), JSON.stringify({ XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }) + '\\n');
  if (!trusted()) {
    process.stdout.write(read('mode', '') === 'bare'
      ? '\\x1b[?25l│\\n■  Upgrade failed\\n\\x1b[?25h│\\n■  Homebrew could not install OpenCode\\n'
      : ${JSON.stringify(untrustedTapOutput.replaceAll('anomalyco/tap', tap))});
    process.exit(1);
  }
  writeFileSync(join(state, 'version'), '2.6.4');
  console.log('Upgrade complete');
}
`, { mode: 0o755 });
  writeFileSync(join(prefix, 'bin', 'brew'), `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
${trusted}
appendFileSync(${JSON.stringify(join(state, 'brew.jsonl'))}, JSON.stringify({
  args: process.argv.slice(2), noAutoUpdate: process.env.HOMEBREW_NO_AUTO_UPDATE,
}) + '\\n');
if (process.argv[2] !== 'info' || trusted()) process.exit(0);
console.error('Error: Refusing to load formula ${tap}/opencode-v2 from untrusted tap ${tap}.');
console.error('Run \`brew trust --formula ${tap}/opencode-v2\` or \`brew trust ${tap}\` to trust it.');
process.exit(1);
`, { mode: 0o755 });
  const lines = name => existsSync(join(state, name))
    ? readFileSync(join(state, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { bin, state, lines };
}

function trustTap(tap) {
  const home = join(process.env.XDG_CONFIG_HOME, 'homebrew');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'trust.json'), JSON.stringify({ trustedtaps: [tap] }));
}

test('OpenCode update from an untrusted Homebrew tap offers the trust command, and Retry works after trusting', async t => {
  const { root, account } = isolate(t);
  const fixture = brewInstalledOpenCode(root, 'example/tools');
  const go = account('go', 'opencode-go', 'brew', fixture.bin);
  saveConfig({ version: 1, classes: [], accounts: [go] });
  const { request, versions } = await serve(t, async () => ({ method: 'brew', latest: '2.6.4' }));
  assert.equal((await request('cli-update', 'POST', { tool: 'opencode' })).status, 202);
  const failed = await until(async () => (await versions()).tools[0], row => row.status === 'failed');
  assert.equal(failed.result.code, 1);
  assert.deepEqual(failed.result.trust, { tap: 'example/tools', command: 'brew trust example/tools' });
  assert.match(failed.result.reason, /^Refusing to load formula example\/tools\/opencode-v2 from untrusted tap example\/tools\./);
  assert.doesNotMatch(failed.result.output, /\x1b|\[\?25[lh]/);
  assert.match(failed.result.output, /■ {2}Homebrew could not install OpenCode\n│\n│ {2}Error: Refusing to load formula/);
  // brew's error was in OpenCode's output, so Switchboard didn't run brew at all, and it never runs brew trust.
  assert.deepEqual(fixture.lines('brew.jsonl'), []);
  // The update reads your own Homebrew settings, not the OpenCode account's config folder.
  assert.deepEqual(fixture.lines('upgrade.jsonl'), [{ XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }]);

  trustTap('example/tools');
  assert.equal((await request('cli-update', 'POST', { tool: 'opencode' })).status, 202);
  const done = await until(async () => (await versions()).tools[0], row => row.status === 'done');
  assert.deepEqual([done.result.from, done.result.to, done.result.trust, done.result.reason], ['2.5.1', '2.6.4', undefined, undefined]);
});

test('A Homebrew update that hides brew\'s error asks brew info, read-only, for the reason', async t => {
  const { root, account } = isolate(t);
  const fixture = brewInstalledOpenCode(root, 'example/tools');
  writeFileSync(join(fixture.state, 'mode'), 'bare');
  const go = account('go', 'opencode-go', 'brew', fixture.bin);
  saveConfig({ version: 1, classes: [], accounts: [go] });
  const { request, versions } = await serve(t, async () => ({ method: 'brew', latest: '2.6.4' }));
  assert.equal((await request('cli-update', 'POST', { tool: 'opencode' })).status, 202);
  const failed = await until(async () => (await versions()).tools[0], row => row.status === 'failed');
  assert.deepEqual(failed.result.trust, { tap: 'example/tools', command: 'brew trust example/tools' });
  assert.match(failed.result.reason, /from untrusted tap example\/tools\./);
  assert.equal(failed.result.output, '│\n■  Upgrade failed\n│\n■  Homebrew could not install OpenCode\n\n' +
    'brew info opencode-v2\nError: Refusing to load formula example/tools/opencode-v2 from untrusted tap example/tools.\n' +
    'Run `brew trust --formula example/tools/opencode-v2` or `brew trust example/tools` to trust it.');
  assert.deepEqual(fixture.lines('brew.jsonl'), [{ args: ['info', 'opencode-v2'], noAutoUpdate: '1' }]);
});

// Wraps the fake CLI so each updater launch, and the version each run starts on, leaves a line behind.
function waitFixture(t) {
  const { root, account } = isolate(t);
  const log = join(root, 'launches');
  const starts = join(root, 'starts');
  mkdirSync(join(root, 'cli'));
  function install(provider, { id = provider, mode, installed = '1.0.0', next, dir = 'cli' } = {}) {
    const name = provider === 'opencode-go' ? 'opencode' : provider;
    const bin = join(root, dir, name);
    const saved = account(id, provider, mode, bin);
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(bin, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (['update', 'upgrade'].includes(args[0])) appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(id)} + ' ' + args.join(' ') + '\\n');
else if (args[0] !== '--version') appendFileSync(${JSON.stringify(starts)}, readFileSync(${JSON.stringify(join(saved.home, 'cli-version'))}, 'utf8') + '\\n');
await import(${JSON.stringify(fakeProvider)});
`, { mode: 0o755 });
    writeFileSync(join(saved.home, 'cli-version'), installed);
    if (next) writeFileSync(join(saved.home, 'cli-next'), next);
    return saved;
  }
  const lines = path => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : [];
  return { root, install, launches: () => lines(log), starts: () => lines(starts) };
}

const quick = { everyMs: 20, quietMs: 150, freshMs: 50 };
const settle = () => delay(quick.quietMs * 4);
const npm = latest => ({ method: 'npm', latest });
const installedVersion = account => readFileSync(join(account.home, 'cli-version'), 'utf8');
const savedWaits = () => JSON.parse(readFileSync(statePath('cli-update-waits.json'), 'utf8'));
const markers = () => readdirSync(statePath('updating'));

function startRun(run, fields = {}) {
  const active = { run, pid: process.pid, class: 'coding', started: new Date().toISOString(), ...fields };
  const path = statePath(`active/${run}.json`);
  atomicJson(path, active);
  return { active, end: () => rmSync(path) };
}

async function post(server, route, body, status) {
  const response = await server.request(route, 'POST', body);
  assert.equal(response.status, status);
  return response.json();
}

const row = async (server, tool = 'claude') => (await server.versions()).tools.find(row => row.tool === tool);
const waitFor = (server, tool, options) => post(server, 'cli-update', { tool, whenIdle: true, ...options }, 202);

test('CLI update wait starts at once when nothing is running and validates the request', async t => {
  const { install, launches } = waitFixture(t);
  saveConfig({ version: 1, classes: [], accounts: [install('claude')] });
  const server = await serve(t, async () => npm('1.1.0'));
  await post(server, 'cli-update', { tool: 'claude', whenIdle: 'true' }, 400);
  await post(server, 'cli-update', { tool: 'claude', whenIdle: true, confirmActive: true }, 400);
  await post(server, 'cli-update', { tool: 'other', whenIdle: true }, 400);
  assert.deepEqual(launches(), []);
  // The default quiet time is 30 seconds, so finishing here means nothing was waited for.
  assert.deepEqual(await waitFor(server, 'claude', { confirmActive: false }), { tool: 'claude' });
  const done = await until(() => row(server), row => row.status === 'done');
  assert.equal(done.installed, '1.1.0');
  assert.equal(done.waiting, undefined);
  assert.deepEqual(launches(), ['claude update']);
});

test('CLI update wait holds for active runs, then installs without another request', async t => {
  const { install, launches } = waitFixture(t);
  const claude = install('claude');
  saveConfig({ version: 1, classes: [], accounts: [claude] });
  const server = await serve(t, async () => npm('1.1.0'), quick);
  const run = startRun('running', { provider: 'claude', account: 'claude' });
  const other = startRun('other', { provider: 'codex', account: 'codex' });
  const before = Date.now();
  const reply = await waitFor(server, 'claude');
  assert.ok(Date.parse(reply.waiting.since) >= before && Date.parse(reply.waiting.since) <= Date.now());
  assert.deepEqual(reply, { tool: 'claude', waiting: { since: reply.waiting.since }, activeRuns: [run.active] });
  assert.deepEqual(await waitFor(server, 'claude'), reply);
  assert.equal(savedWaits().length, 1);
  assert.equal(statSync(statePath('cli-update-waits.json')).mode & 0o777, 0o600);
  await settle();
  const waiting = await row(server);
  assert.deepEqual([waiting.status, waiting.waiting, waiting.activeRuns, waiting.error],
    ['waiting', reply.waiting, [run.active], undefined]);
  assert.deepEqual(launches(), []);
  assert.deepEqual(markers(), []);

  run.end();
  await until(() => installedVersion(claude) === '1.1.0' && !markers().length);
  const done = await row(server);
  assert.deepEqual([done.status, done.installed, done.waiting, done.result.from, done.result.to],
    ['done', '1.1.0', undefined, '1.0.0', '1.1.0']);
  assert.deepEqual(launches(), ['claude update']);
  assert.deepEqual(savedWaits(), []);
  other.end();
});

test('CLI update wait restarts its quiet time for a new run, even one with no provider yet', async t => {
  const { install, launches } = waitFixture(t);
  saveConfig({ version: 1, classes: [], accounts: [install('claude')] });
  const quietMs = 600;
  const server = await serve(t, async () => npm('1.1.0'), { ...quick, quietMs });
  const run = startRun('first', { provider: 'claude', account: 'claude' });
  await waitFor(server, 'claude');
  run.end();
  await delay(quietMs / 2);
  const starting = startRun('starting');
  await delay(quietMs * 1.5);
  assert.deepEqual(launches(), []);
  assert.deepEqual((await row(server)).activeRuns, [starting.active]);
  starting.end();
  const ended = performance.now();
  await until(() => launches().length);
  assert.ok(performance.now() - ended >= quietMs);
  await until(() => row(server), row => row.status === 'done');
});

// Logs a finished run without an active entry, like one that started and ended between two passes.
async function logRun(attempts, fields = {}) {
  const ended = new Date().toISOString();
  await appendRun({ run: `r_${Math.random().toString(36).slice(2)}`, class: 'coding', platform: 'cli', started: ended, ended,
    outcome: 'ok', attempts: attempts.map(attempt => ({ account: attempt.provider, model: 'haiku', effort: 'low', outcome: 'ok', reason: '', ...attempt })),
    ...fields });
  return Date.parse(ended);
}

for (const { name, attempts, fields } of [
  { name: 'a run', attempts: [{ provider: 'claude' }] },
  { name: 'a run that skipped it and then failed', attempts: [{ provider: 'claude', outcome: 'skipped' }, { provider: 'codex', outcome: 'skipped' }] },
  { name: 'a run that never picked a provider', attempts: [] },
  { name: 'a team member', attempts: [{ provider: 'codex' }], fields: () => ({ fusion: { mode: 'panel', result: 'full', members: [
    { role: 'member', outcome: 'ok', reason: '', started: new Date().toISOString(), ended: new Date().toISOString(), attempts: [{ provider: 'claude' }] },
  ] } }) },
]) {
  test(`CLI update wait restarts its quiet time for ${name} that no pass saw`, async t => {
    const { install, launches } = waitFixture(t);
    saveConfig({ version: 1, classes: [], accounts: [install('claude')] });
    const quietMs = 600;
    let during;
    const server = await serve(t, async () => {
      await during?.();
      return npm('1.1.0');
    }, { ...quick, quietMs });
    const run = startRun('first', { provider: 'claude', account: 'claude' });
    await waitFor(server, 'claude');
    let ended;
    // The second run lands after the quiet time was checked, during the version check.
    during = async () => {
      during = undefined;
      ended = await logRun(attempts, fields?.());
    };
    run.end();
    await delay(quietMs / 2);
    const first = await logRun(attempts, fields?.());
    await until(() => ended);
    assert.ok(ended - first >= quietMs);
    await until(() => launches().length);
    assert.ok(Date.now() - ended >= quietMs);
    await until(() => row(server), row => row.status === 'done');
    assert.deepEqual(launches(), ['claude update']);
  });
}

test('CLI update wait is not held up by runs that finished on another provider', async t => {
  const { install, launches } = waitFixture(t);
  saveConfig({ version: 1, classes: [], accounts: [install('claude')] });
  const server = await serve(t, async () => npm('1.1.0'), quick);
  const run = startRun('first', { provider: 'claude', account: 'claude' });
  await waitFor(server, 'claude');
  run.end();
  const earlier = new Date(Date.now() - 60_000).toISOString();
  await until(async () => {
    await logRun([{ provider: 'claude', outcome: 'skipped' }, { provider: 'codex', started: earlier }]);
    return launches().length;
  });
  await until(() => row(server), row => row.status === 'done');
});

test('CLI update wait is kept when it is requested again during the quiet time', async t => {
  const { install, launches } = waitFixture(t);
  const go = install('opencode-go', { installed: '1.19.6', next: '2.4.3' });
  saveConfig({ version: 1, classes: [], accounts: [go] });
  let release = '1.20.0';
  const server = await serve(t, async () => npm(release), { ...quick, quietMs: 1500 });
  const run = startRun('running', { provider: 'opencode-go', account: 'opencode-go' });
  const { waiting } = await waitFor(server, 'opencode');
  run.end();
  release = '2.4.3';
  await server.versions('POST');
  assert.deepEqual(await waitFor(server, 'opencode', { confirmMajor: true }), { tool: 'opencode', waiting, activeRuns: [] });
  assert.equal((await row(server, 'opencode')).status, 'waiting');
  assert.deepEqual(launches(), []);
  assert.deepEqual(savedWaits().map(wait => [wait.since, wait.confirmedMajor]), [[waiting.since, '2']]);
  await until(() => row(server, 'opencode'), row => row.status === 'done');
  assert.deepEqual(launches(), ['opencode-go upgrade --major']);
});

test('CLI update wait stays when a run or a config change lands during the version check', async t => {
  const { install, launches } = waitFixture(t);
  const claude = install('claude');
  const config = { version: 1, classes: [], accounts: [claude] };
  saveConfig(config);
  let during;
  const server = await serve(t, async () => {
    during?.();
    return npm('1.1.0');
  }, quick);
  const run = startRun('running', { provider: 'claude', account: 'claude' });
  await waitFor(server, 'claude');
  let late;
  during = () => { late ??= startRun('late', { provider: 'claude', account: 'claude' }); };
  run.end();
  await until(() => late);
  await settle();
  assert.deepEqual(launches(), []);
  assert.deepEqual(markers(), []);
  assert.equal((await row(server)).status, 'waiting');

  let changes = 0;
  during = () => {
    changes++;
    saveConfig({ ...config, classes: [{ name: `changed-${changes}`, routes: [{ account: 'claude', model: 'haiku', effort: 'low' }] }] });
  };
  late.end();
  await until(() => changes > 1);
  assert.deepEqual(launches(), []);
  assert.equal(savedWaits().length, 1);
  during = undefined;
  await until(() => row(server), row => row.status === 'done');
  assert.deepEqual(launches(), ['claude update']);
});

test('CLI update wait makes a new run wait for the update and leaves running processes alone', async t => {
  const { root, install, launches, starts } = waitFixture(t);
  const claude = install('claude', { mode: 'ok', installed: '2.1.333', next: '2.1.334' });
  writeFileSync(join(claude.home, 'cli-update-delay'), '700');
  saveConfig({ version: 1, accounts: [claude],
    classes: [{ name: 'coding', routes: [{ account: 'claude', model: 'haiku', effort: 'low' }] }] });
  const server = await serve(t, async () => npm('2.1.334'), quick);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => child.kill());
  startRun('codex', { provider: 'codex', account: 'codex', pid: child.pid });
  const run = startRun('running', { provider: 'claude', account: 'claude' });
  await waitFor(server, 'claude');
  run.end();
  await until(() => launches().length);
  assert.equal(installedVersion(claude), '2.1.333');
  const cwd = join(root, 'job');
  mkdirSync(cwd);
  const earlier = starts().length; // The server reads Claude's model list when it starts.
  const { log } = await runClass('coding', { cwd, platform: 'cli', prompt: 'fixture prompt', runId: 'r_new', signal: AbortSignal.timeout(10_000) });
  assert.equal(log.outcome, 'ok');
  assert.deepEqual([...new Set(starts().slice(earlier))], ['2.1.334']);
  assert.equal((await row(server)).status, 'done');
  assert.deepEqual([child.exitCode, child.signalCode], [null, null]);
});

test('CLI update wait can be cancelled once and then never installs', async t => {
  const { install, launches } = waitFixture(t);
  saveConfig({ version: 1, classes: [], accounts: [install('claude')] });
  const server = await serve(t, async () => npm('1.1.0'), quick);
  await post(server, 'cli-update-cancel', { tool: 'claude' }, 409);
  await post(server, 'cli-update-cancel', { tool: ['claude'] }, 400);
  const run = startRun('running', { provider: 'claude', account: 'claude' });
  await waitFor(server, 'claude');
  assert.deepEqual(await post(server, 'cli-update-cancel', { tool: 'claude' }, 200), { cancelled: true });
  run.end();
  await settle();
  assert.deepEqual(launches(), []);
  const idle = await row(server);
  assert.deepEqual([idle.status, idle.waiting, idle.canUpdate], ['idle', undefined, true]);
  assert.match((await post(server, 'cli-update-cancel', { tool: 'claude' }, 409)).error, /no waiting update/);
});

test('CLI update wait ends when the same update is started by hand', async t => {
  const { install, launches } = waitFixture(t);
  const claude = install('claude');
  writeFileSync(join(claude.home, 'cli-update-delay'), '300');
  saveConfig({ version: 1, classes: [], accounts: [claude] });
  const server = await serve(t, async () => npm('1.1.0'), quick);
  const run = startRun('running', { provider: 'claude', account: 'claude' });
  await waitFor(server, 'claude');
  assert.deepEqual(await post(server, 'cli-update', { tool: 'claude', confirmActive: true }, 202), { tool: 'claude' });
  assert.equal((await row(server)).status, 'updating');
  await post(server, 'cli-update-cancel', { tool: 'claude' }, 409);
  await post(server, 'cli-update', { tool: 'claude', whenIdle: true }, 409);
  await until(() => row(server), row => row.status === 'done');
  run.end();
  await settle();
  assert.deepEqual(launches(), ['claude update']);
});

test('CLI update wait survives a restart, and two servers launch it once', async t => {
  const { install, launches } = waitFixture(t);
  const claude = install('claude');
  saveConfig({ version: 1, classes: [], accounts: [claude] });
  const latest = async () => npm('1.1.0');
  const first = await serve(t, latest, quick);
  let run = startRun('running', { provider: 'claude', account: 'claude' });
  const { waiting } = await waitFor(first, 'claude');
  await first.stop();
  run.end();
  await settle();
  assert.deepEqual(launches(), []);
  const second = await serve(t, latest, quick);
  assert.deepEqual((await row(second)).waiting, waiting);
  await until(() => row(second), row => row.status === 'done');
  assert.deepEqual(launches(), ['claude update']);

  await serve(t, latest, { ...quick, everyMs: 5 });
  await serve(t, latest, { ...quick, everyMs: 5 });
  for (const count of [2, 3, 4]) {
    writeFileSync(join(claude.home, 'cli-version'), '1.0.0');
    await second.versions('POST');
    run = startRun('running', { provider: 'claude', account: 'claude' });
    await waitFor(second, 'claude');
    run.end();
    await until(() => installedVersion(claude) === '1.1.0' && !markers().length);
    await settle();
    assert.equal(launches().length, count);
  }
});

test('CLI update wait never launches once a cancel or another server took it during the version check', async t => {
  const { install, launches } = waitFixture(t);
  const claude = install('claude');
  saveConfig({ version: 1, classes: [], accounts: [claude] });
  // This server reads version 1.0.0, then stalls in its release lookup while the wait is taken from under it.
  let stalled;
  let answer;
  let stall = false;
  const slow = await serve(t, async () => {
    if (stall) {
      stall = false;
      stalled = true;
      await new Promise(resolve => { answer = resolve; });
    }
    return npm('1.1.0');
  }, quick);
  async function stallWithWait() {
    stalled = false;
    const run = startRun('running', { provider: 'claude', account: 'claude' });
    await waitFor(slow, 'claude');
    await delay(quick.freshMs);
    stall = true;
    run.end();
    await until(() => stalled);
  }

  await stallWithWait();
  await post(slow, 'cli-update-cancel', { tool: 'claude' }, 200);
  answer();
  await settle();
  assert.deepEqual(launches(), []);
  assert.deepEqual(markers(), []);

  await stallWithWait();
  const fast = await serve(t, async () => npm('1.1.0'), quick);
  await until(() => row(fast), row => row.status === 'done');
  answer();
  await settle();
  assert.deepEqual(launches(), ['claude update']);
  assert.deepEqual(markers(), []);
});

for (const { name, provider = 'opencode-go', installed = '1.19.6', from, confirmMajor, to, reconfirm, launched = [] } of [
  { name: 'installs a newer minor version that came out while waiting',
    provider: 'claude', installed: '1.0.0', from: '1.1.0', to: '1.2.0', launched: ['claude update'] },
  { name: 'ends when an untested major version came out while waiting',
    provider: 'claude', installed: '1.0.0', from: '1.1.0', to: '2.0.0' },
  { name: 'ends when a tested major version came out that was never confirmed', from: '1.20.0', confirmMajor: true, to: '2.4.3' },
  { name: 'ends when a different major version came out than the confirmed one', from: '2.4.3', confirmMajor: true, to: '3.0.0' },
  { name: 'installs a confirmed tested major version', from: '2.4.3', confirmMajor: true, to: '2.4.4', launched: ['opencode-go upgrade --major'] },
  { name: 'installs a major version confirmed by a later request', from: '1.20.0', to: '2.4.3', reconfirm: true,
    launched: ['opencode-go upgrade --major'] },
]) {
  test(`CLI update wait ${name}`, async t => {
    const { install, launches } = waitFixture(t);
    const account = install(provider, { installed, next: to });
    saveConfig({ version: 1, classes: [], accounts: [account] });
    const tool = provider === 'claude' ? 'claude' : 'opencode';
    let release = from;
    const server = await serve(t, async () => npm(release), quick);
    const run = startRun('running', { provider, account: account.id });
    if (from.startsWith('2.')) await post(server, 'cli-update', { tool, whenIdle: true }, 400);
    const { waiting } = await waitFor(server, tool, { confirmMajor });
    release = to;
    if (reconfirm) {
      await server.versions('POST');
      await post(server, 'cli-update', { tool, whenIdle: true }, 400);
      assert.deepEqual((await waitFor(server, tool, { confirmMajor: true })).waiting, waiting);
    }
    run.end();
    await until(() => !savedWaits().length && !markers().length);
    if (!launched.length) await settle();
    assert.deepEqual(launches(), launched);
    assert.equal(installedVersion(account), launched.length ? to : installed);
    const ended = await row(server, tool);
    assert.deepEqual([ended.status, ended.waiting], [launched.length ? 'done' : 'idle', undefined]);
  });
}

test('CLI update wait outlasts a failed version check without holding up the next CLI', async t => {
  const { install, launches } = waitFixture(t);
  const [claude, codex] = [install('claude'), install('codex')];
  saveConfig({ version: 1, classes: [], accounts: [claude, codex] });
  let offline = false;
  const server = await serve(t, async ({ provider }) => {
    if (offline && provider === 'claude') throw new Error('fixture lookup failed');
    return npm('1.1.0');
  }, quick);
  const run = startRun('starting');
  await waitFor(server, 'claude');
  await waitFor(server, 'codex');
  offline = true;
  run.end();
  await until(() => row(server, 'codex'), row => row.status === 'done');
  const failed = await until(() => row(server), row => row.error);
  assert.deepEqual([failed.status, failed.error, failed.canUpdate], ['waiting', 'fixture lookup failed', false]);
  assert.deepEqual(launches(), ['codex update']);
  offline = false;
  await until(() => row(server), row => row.status === 'done');
  assert.deepEqual(launches(), ['codex update', 'claude update']);
});

test('CLI update wait installs one CLI at a time, oldest request first', async t => {
  const { install, launches } = waitFixture(t);
  const [claude, codex] = [install('claude'), install('codex')];
  writeFileSync(join(codex.home, 'cli-update-delay'), '600');
  saveConfig({ version: 1, classes: [], accounts: [claude, codex] });
  const server = await serve(t, async () => npm('1.1.0'), quick);
  const run = startRun('starting');
  await waitFor(server, 'codex');
  await delay(5);
  await waitFor(server, 'claude');
  run.end();
  await until(() => launches().length);
  await delay(300);
  assert.deepEqual(launches(), ['codex update']);
  assert.deepEqual([(await row(server, 'codex')).status, (await row(server)).status], ['updating', 'waiting']);
  await until(() => row(server), row => row.status === 'done');
  assert.deepEqual(launches(), ['codex update', 'claude update']);
});

test('CLI update wait reports a failed update and does not try it again', async t => {
  const { install, launches } = waitFixture(t);
  saveConfig({ version: 1, classes: [], accounts: [install('codex', { mode: 'update-fail' })] });
  const server = await serve(t, async () => npm('1.1.0'), quick);
  let run = startRun('running', { provider: 'codex', account: 'codex' });
  await waitFor(server, 'codex');
  run.end();
  const failed = await until(() => row(server, 'codex'), row => row.status === 'failed');
  assert.match(failed.result.output, /fake update error: permission denied/);
  assert.deepEqual(savedWaits(), []);
  await settle();
  assert.deepEqual(launches(), ['codex update']);

  // Waiting again replaces the old result until this wait ends.
  run = startRun('running', { provider: 'codex', account: 'codex' });
  await waitFor(server, 'codex');
  const waiting = await row(server, 'codex');
  assert.deepEqual([waiting.status, waiting.result], ['waiting', undefined]);
  await post(server, 'cli-update-cancel', { tool: 'codex' }, 200);
  assert.equal((await row(server, 'codex')).status, 'failed');
  run.end();
});

test('CLI update wait ends when its version is dismissed or its account changes', async t => {
  const { root, install, launches } = waitFixture(t);
  const claude = install('claude');
  const config = { version: 1, classes: [], accounts: [claude] };
  saveConfig(config);
  let release = '1.1.0';
  const server = await serve(t, async () => npm(release), quick);
  const run = startRun('running', { provider: 'claude', account: 'claude' });
  await waitFor(server, 'claude');
  await post(server, 'cli-dismiss', { tool: 'claude', version: '1.1.0' }, 200);
  assert.deepEqual(savedWaits(), []);
  assert.deepEqual([(await row(server)).status, (await row(server)).dismissed], ['idle', true]);

  release = '1.2.0';
  await server.versions('POST');
  const moved = join(root, 'moved');
  mkdirSync(moved);
  writeFileSync(join(moved, 'cli-version'), '1.0.0');
  for (const accounts of [[], [{ ...claude, home: moved }]]) {
    saveConfig(config);
    await waitFor(server, 'claude');
    assert.equal(savedWaits().length, 1);
    saveConfig({ ...config, accounts });
    await until(() => !savedWaits().length);
  }
  assert.equal((await row(server)).status, 'idle');
  run.end();
  await settle();
  assert.deepEqual(launches(), []);
});

test('CLI update wait is kept while another update has moved its executable', async t => {
  const { root, install, launches } = waitFixture(t);
  const [first, other] = [install('claude', { id: 'first' }), install('claude', { id: 'other', dir: 'other' })];
  saveConfig({ version: 1, classes: [], accounts: [first, other] });
  const server = await serve(t, async () => npm('1.1.0'), quick);
  const run = startRun('running', { provider: 'claude', account: 'other' });
  await waitFor(server, 'claude:other');
  const marker = statePath('updating/claude.json');
  atomicJson(marker, { pid: process.pid, tool: 'claude:first', started: new Date().toISOString() });
  // With one executable gone, the remaining install is listed as plain "claude".
  renameSync(first.bin, join(root, 'moved'));
  run.end();
  await settle();
  assert.equal(savedWaits().length, 1);
  assert.deepEqual(launches(), []);
  renameSync(join(root, 'moved'), first.bin);
  rmSync(marker);
  await until(() => row(server, 'claude:other'), row => row.status === 'done');
  assert.deepEqual(launches(), ['other update']);
});

test('CLI update wait ignores a corrupt or hand-edited file', async t => {
  const { root, install, launches } = waitFixture(t);
  const claude = install('claude');
  saveConfig({ version: 1, classes: [], accounts: [claude] });
  const server = await serve(t, async () => npm('1.1.0'), quick);
  const path = statePath('cli-update-waits.json');
  const since = new Date().toISOString();
  const script = join(root, 'planted');
  const planted = join(root, 'planted-ran');
  writeFileSync(script, `#!/bin/sh\ntouch ${JSON.stringify(planted)}\n`, { mode: 0o755 });
  const run = startRun('running', { provider: 'claude', account: 'claude' });
  for (const content of ['{', 'null', '{"tool":"claude"}', JSON.stringify([
    null, 5, { tool: 'claude' }, { tool: 'claude', key: 'claude', since: 'never' },
    { tool: 'claude', key: JSON.stringify(['claude', 'claude', script, claude.home]), since, bin: script },
    { tool: script, key: script, since },
  ])]) {
    writeFileSync(path, content, { mode: 0o644 });
    assert.equal((await row(server)).status, 'idle');
    await waitFor(server, 'claude');
    assert.equal((await row(server)).status, 'waiting');
    assert.equal(statSync(path).mode & 0o777, 0o600);
    await post(server, 'cli-update-cancel', { tool: 'claude' }, 200);
  }
  writeFileSync(path, JSON.stringify([
    { tool: 'claude', key: JSON.stringify(['claude', 'claude', script, claude.home]), since, bin: script },
  ]));
  run.end();
  await until(() => !savedWaits().length);
  await settle();
  assert.deepEqual(launches(), []);
  assert.equal(existsSync(planted), false);
});

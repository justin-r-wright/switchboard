import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serverEnvironment, useServerEnvironment } from '../dist/server-env.js';
import { uiHeaders } from './ui-access.mjs';

const secrets = {
  MULTICA_TOKEN: 'sample-multica-token',
  CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'sample-refresh-token',
  OPENAI_API_KEY: 'sample-api-key',
  GITHUB_TOKEN: 'sample-github-token',
};

test('the settings server keeps only allowlisted, non-empty variables', () => {
  const env = {
    HOME: '/fixture/home', USER: 'fixture', PATH: '/usr/bin:/bin', TMPDIR: '/fixture/tmp', LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8', XDG_CONFIG_HOME: '/fixture/config', XDG_STATE_HOME: '/fixture/state',
    CLAUDE_CONFIG_DIR: '/fixture/claude', CODEX_HOME: '/fixture/codex', HTTPS_PROXY: 'http://proxy.test:8080',
    NO_PROXY: 'localhost', NODE_EXTRA_CA_CERTS: '/fixture/ca.pem', __CF_USER_TEXT_ENCODING: '0x1F5:0x0:0x0',
    SSL_CERT_FILE: '', SSL_CERT_DIR: '', XDG_DATA_HOME: '',
    ...secrets, MULTICA_CLI_PATH: '/fixture/multica', SSH_AUTH_SOCK: '/fixture/agent.sock', TERM_SESSION_ID: 'x',
  };
  assert.deepEqual(serverEnvironment(env, 'darwin'), {
    HOME: '/fixture/home', USER: 'fixture', PATH: '/usr/bin:/bin', TMPDIR: '/fixture/tmp', LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8', XDG_CONFIG_HOME: '/fixture/config', XDG_STATE_HOME: '/fixture/state',
    CLAUDE_CONFIG_DIR: '/fixture/claude', CODEX_HOME: '/fixture/codex', HTTPS_PROXY: 'http://proxy.test:8080',
    NO_PROXY: 'localhost', NODE_EXTRA_CA_CERTS: '/fixture/ca.pem', __CF_USER_TEXT_ENCODING: '0x1F5:0x0:0x0',
  });
  // Windows names are case-insensitive.
  assert.deepEqual(serverEnvironment({ Path: 'C:\\bin', SYSTEMROOT: 'C:\\Windows', ...secrets }, 'win32'),
    { Path: 'C:\\bin', SYSTEMROOT: 'C:\\Windows' });
  assert.deepEqual(serverEnvironment({ Path: '/bin', HOME: '/h' }, 'linux'), { HOME: '/h' });
});

test('without execve the environment is cleaned in place', () => {
  const proc = { env: { HOME: '/h', PATH: '/bin', SSL_CERT_FILE: '', ...secrets }, platform: 'linux',
    argv: ['node', 'cli.js', 'ui'], execArgv: [], execPath: '/bin/node' };
  useServerEnvironment(proc);
  assert.deepEqual(proc.env, { HOME: '/h', PATH: '/bin' });
});

test('execve restarts with the clean environment once and a failed execve falls back', () => {
  const calls = [];
  const proc = {
    env: { HOME: '/h', PATH: '/bin', ...secrets }, platform: 'darwin', argv: ['/bin/node', '/app/cli.js', 'ui', '--port', '1'],
    execArgv: ['--import=/stub.mjs'], execPath: '/bin/node',
    execve(...args) { calls.push(args); throw new Error('ENOENT'); },
  };
  useServerEnvironment(proc);
  assert.deepEqual(calls, [['/bin/node', ['/bin/node', '--import=/stub.mjs', '--', '/app/cli.js', 'ui', '--port', '1'],
    { HOME: '/h', PATH: '/bin', SWITCHBOARD_SERVER_ENV: '1' }]]);
  assert.deepEqual(proc.env, { HOME: '/h', PATH: '/bin' });

  // A restarted process never restarts again, even if the platform added a variable.
  const again = { ...proc, env: { HOME: '/h', SWITCHBOARD_SERVER_ENV: '1', ADDED_BY_OS: '1' } };
  useServerEnvironment(again);
  assert.equal(calls.length, 1);
  assert.deepEqual(again.env, { HOME: '/h' });

  // Nothing to drop: no restart.
  useServerEnvironment({ ...proc, env: { HOME: '/h' } });
  assert.equal(calls.length, 1);
});

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('switchboard ui started from a session with secrets runs without them', async t => {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-server-env-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['home', 'config', 'state']) mkdirSync(join(root, dir));
  // The recorder runs in every process started with this --import, before the CLI.
  const records = join(root, 'records.jsonl');
  const recorder = join(root, 'recorder.mjs');
  writeFileSync(recorder, `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(records)}, JSON.stringify({ pid: process.pid, env: process.env }) + '\\n');\n`);
  const port = await freePort();
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const child = spawn(process.execPath, [`--import=${recorder}`, cli, 'ui', '--port', String(port)], {
    env: {
      HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state'),
      PATH: process.env.PATH, TMPDIR: process.env.TMPDIR ?? tmpdir(), SSL_CERT_FILE: '', ...secrets,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await exited;
    }
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [line] = await Promise.race([
    once(child.stdout, 'data').then(([chunk]) => [String(chunk).trim()]),
    exited.then(code => { throw new Error(`switchboard ui exited (${code}): ${stderr}`); }),
  ]);
  const origin = `http://127.0.0.1:${port}`;
  assert.equal(new URL(line).origin, origin);

  const seen = readFileSync(records, 'utf8').trim().split('\n').map(record => JSON.parse(record));
  const server = seen.at(-1);
  if (process.platform !== 'win32') {
    assert.equal(seen.length, 2, 'the CLI restarts itself once');
    assert.equal(server.pid, child.pid, 'the restart keeps the PID');
  }
  for (const name of [...Object.keys(secrets), 'SSL_CERT_FILE']) assert.equal(server.env[name], undefined, name);
  // The recorder runs before the CLI, so it still sees the restart marker that the CLI then removes.
  if (process.platform !== 'win32') assert.equal(server.env.SWITCHBOARD_SERVER_ENV, '1');
  assert.equal(server.env.HOME, join(root, 'home'));
  assert.equal(server.env.XDG_STATE_HOME, join(root, 'state'));
  assert.equal(server.env.PATH, process.env.PATH);

  // The secrets are gone from the environment the OS reports for the process, too.
  let reported;
  if (process.platform === 'linux') reported = readFileSync(`/proc/${child.pid}/environ`, 'utf8');
  else if (process.platform === 'darwin') reported = execFileSync('/bin/ps', ['-E', '-ww', '-o', 'command=', '-p', String(child.pid)], { encoding: 'utf8' });
  if (reported !== undefined) {
    assert.match(reported, /XDG_STATE_HOME=/);
    for (const value of Object.values(secrets)) assert.doesNotMatch(reported, new RegExp(value));
  }

  // The server still works with what it kept.
  const access = await uiHeaders(origin, new URL(line).hash.slice(1));
  assert.equal((await fetch(origin + '/api/config', { headers: access })).status, 200);
  const hosts = await (await fetch(origin + '/api/hosts', { headers: access })).json();
  assert.equal(hosts.path, process.env.PATH);
});

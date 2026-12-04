import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfig } from '../dist/index.js';
import { ConfigError } from '../dist/config.js';
import { hostToolHealth } from '../dist/host-tools.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const older = '2026-12-01T12:00:00.000Z';
const newer = '2026-12-02T12:00:00.000Z';
const ended = '2026-12-02T12:00:01.000Z';
const forwarded = ['posthog'];
const failure = { name: 'posthog', cause: 'sign-in required' };
const failedTools = { forwarded, unavailable: [failure] };

function run(id, started, host, hostTools) {
  return {
    run: id, class: 'coding', platform: 'acp', started, ended: started, origin: { agentName: host },
    outcome: 'ok', attempts: [
      { hostTools, provider: hostTools ? 'codex' : 'claude', account: 'fixture', model: 'test',
        effort: null, outcome: 'ok', reason: 'completed', started, ended: started },
    ],
  };
}

const oldOK = run('r_old', older, 'OpenBot', { forwarded });
const newOK = run('r_new', newer, 'OpenBot', { forwarded });
const oldFailure = run('r_old', older, 'OpenBot', failedTools);
const newFailure = run('r_new', newer, 'OpenBot', failedTools);
newFailure.attempts[0].ended = ended;
const status = { ...failure, host: 'OpenBot', required: false, lastFailed: ended, run: 'r_new' };

test('host tool health uses the latest attempt that forwarded a name', () => {
  assert.deepEqual(hostToolHealth([newOK, oldFailure]), []);
  assert.deepEqual(hostToolHealth([newFailure, oldOK]), [status]);
  const claude = run('r_claude', newer, 'OpenBot');
  assert.deepEqual(hostToolHealth([claude, newFailure, oldOK]), [status]);
  assert.deepEqual(hostToolHealth([{
    ...newOK, attempts: [...oldFailure.attempts, ...newOK.attempts],
  }, oldFailure]), []);
});

test('host tool health tracks the same server independently on each host', () => {
  const orca = run('r_orca', older, 'Orca', failedTools);
  assert.deepEqual(hostToolHealth([newFailure, orca]), [status, { ...status, host: 'Orca', lastFailed: older, run: 'r_orca' }]);
});

test('doctor and log report unavailable host tools from saved runs', t => {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-host-tools-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state') };
  const runCli = (...args) => execFileSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
  const config = join(env.XDG_CONFIG_HOME, 'switchboard');
  const state = join(env.XDG_STATE_HOME, 'switchboard');
  mkdirSync(config, { recursive: true });
  mkdirSync(state, { recursive: true });
  const log = join(state, 'runs.jsonl');
  writeFileSync(log, [oldOK, newFailure].map(entry => JSON.stringify(entry)).join('\n') + '\n', { mode: 0o600 });
  assert.deepEqual(JSON.parse(runCli('doctor', '--json')).hostTools, []);
  writeFileSync(join(config, 'config.json'), JSON.stringify({ version: 1, accounts: [], classes: [] }), { mode: 0o600 });
  assert.ok(runCli('doctor').includes(
    `Host tool posthog (OpenBot): unavailable (sign-in required), last failed ${ended} in run r_new. Reconnect it in the host app, then start a new turn.\n`,
  ));
  assert.deepEqual(JSON.parse(runCli('doctor', '--json')).hostTools, [status]);
  assert.match(runCli('log'), /^  codex\/fixture\/test default .+\n    host tools unavailable: posthog \(sign-in required\)$/m);

  // The recovering turn took longer and started earlier than the failing attempt.
  const recovered = structuredClone(oldOK);
  recovered.ended = recovered.attempts[0].ended = '2026-12-02T12:01:00.000Z';
  const unrelated = run('r_unrelated', '2026-12-02T12:02:00.000Z', 'Orca', failedTools);
  const incomplete = run('r_incomplete', '2026-12-02T12:03:00.000Z', 'Orca', { forwarded });
  incomplete.attempts[0].outcome = 'other';
  writeFileSync(log, [newFailure, recovered, unrelated, incomplete].map(JSON.stringify).join('\n') + '\n');
  assert.deepEqual(JSON.parse(runCli('doctor', '--json')).hostTools, [{
    ...status, host: 'Orca', lastFailed: unrelated.ended, run: unrelated.run,
  }]);

  const required = run('r_required', newer, 'OpenBot', { forwarded, unavailable: [{ ...failure, required: true }] });
  writeFileSync(log, JSON.stringify(required) + '\n');
  assert.match(runCli('doctor'), / Required by its class, so runs stop until it is fixed\./);
  assert.match(runCli('log'), /^    host tools unavailable: posthog \(sign-in required\) \[required\]$/m);
});

test('requiredHostTools accepts server names and the wildcard', () => {
  const config = {
    version: 1, accounts: [{ id: 'fixture', provider: 'codex', home: 'test' }],
    classes: [{ name: 'coding', routes: [{ account: 'fixture', model: 'test', effort: null }] }],
  };
  validateConfig(config);
  for (const requiredHostTools of [['*'], ['posthog', 'linear-app'], ['MY_TOOL_2']]) {
    config.classes[0].requiredHostTools = requiredHostTools;
    assert.deepEqual(validateConfig(config).classes[0].requiredHostTools, requiredHostTools);
  }
  for (const [invalid, suffix] of [['nope', ''], [null, ''], [['bad name'], '[0]'], [[12], '[0]']]) {
    config.classes[0].requiredHostTools = invalid;
    assert.throws(() => validateConfig(config), error => error instanceof ConfigError &&
      error.message.startsWith(`classes[0] (coding).requiredHostTools${suffix}: `));
  }
});

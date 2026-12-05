---
name: verify
description: Verify Switchboard changes by running the built CLI, Claude shim, and loopback settings checks against disposable fixtures, then running the repository gates.
---

# Verify Switchboard

## Prerequisites

Run from the repository root with Node.js 22 or newer. CI uses Node 22. Check with `node --version` and install the locked dependencies with `npm ci`.

## Boot

Run `npm run build` to produce `dist/`. The package bins `switchboard` and `switchboard-claude` point to `dist/cli.js` and `dist/shim/claude.js`. Invoke the built files directly to test this checkout.

## Smoke flows

### CLI failover and Claude shim

Run this block from the repository root. It creates a disposable configuration and work directory, then invokes both bins against the repository's fake Claude CLI. Expect two success lines in about two seconds. The CLI must return `ok` and record a capped primary followed by a successful fallback. The shim must advertise the configured class, return a successful stream-json result, and record the run as Multica.

```sh
node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'switchboard-smoke-'));
const cwd = join(root, 'work');
const env = {
  PATH: process.env.PATH,
  HOME: join(root, 'home'),
  XDG_CONFIG_HOME: join(root, 'config'),
  XDG_STATE_HOME: join(root, 'state'),
};
const run = (entry, args, input) => execFileSync(process.execPath, [resolve(entry), ...args], {
  cwd, env, input, encoding: 'utf8', timeout: 15_000,
});
const cli = (...args) => run('dist/cli.js', args);
const lastRun = () => JSON.parse(cli('log', '--last', '1', '--json'))[0];

try {
  const configDir = join(env.XDG_CONFIG_HOME, 'switchboard');
  mkdirSync(cwd);
  mkdirSync(env.HOME);
  mkdirSync(configDir, { recursive: true });

  const bin = resolve('test/fake-cli/claude');
  const accounts = ['cap', 'ok'].map(id => ({ id, provider: 'claude', bin, home: id }));
  const routes = accounts.map(({ id }) => ({ account: id, model: 'haiku', effort: 'low' }));
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({
    version: 1, accounts, classes: [{ name: 'coding', routes }],
  }), { mode: 0o600 });

  assert.equal(JSON.parse(cli('doctor', '--json')).configured, true);
  assert.equal(cli('run', 'coding', '--', 'Reply with ok').trim(), 'ok');
  const runLog = lastRun();
  assert.equal(runLog.outcome, 'ok');
  assert.deepEqual(runLog.attempts.map(attempt => [attempt.account, attempt.outcome]),
    [['cap', 'cap'], ['ok', 'ok']]);
  console.log('CLI smoke passed (cap -> ok)');

  const shim = (frame, args = []) => run('dist/shim/claude.js', [
    '-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--permission-mode', 'bypassPermissions', ...args,
  ], JSON.stringify(frame) + '\n').trim().split('\n').map(JSON.parse);
  const [models] = shim({
    type: 'control_request', request_id: 'fixture', request: { subtype: 'list_models' },
  });
  assert.equal(models.response.subtype, 'success');
  assert.ok(models.response.response.models.some(model => model.value === 'coding'));
  const frames = shim({
    type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Reply with ok' }] },
  }, ['--model', 'coding']);
  assert.ok(frames.some(frame => frame.type === 'system' && frame.subtype === 'init'));
  assert.ok(frames.some(frame => frame.type === 'assistant'));
  assert.ok(frames.some(frame => frame.type === 'result' && frame.is_error === false && frame.result === 'ok'));
  assert.equal(lastRun().platform, 'multica');
  assert.equal(lastRun().outcome, 'ok');
  console.log('Claude shim smoke passed (list_models, result, Multica log)');
} finally {
  rmSync(root, { recursive: true, force: true });
}
NODE
```

### Loopback settings

Run `node --test --test-name-pattern='settings require a browser cookie|switchboard ui reconnects' test/ui.test.mjs`. The tests use disposable state and loopback ports. They check browser access, request authentication, reconnect, and shutdown.

For interactive settings changes, run `node test/demo-ui.mjs 24729` in the foreground and open the loopback link it prints. The demo uses fake CLIs and disposable state. Press Ctrl+C after the check and confirm the process has exited. For a check using `switchboard ui` directly, run `switchboard ui --stop` with the same state directory and port before finishing.

## Checks

Before committing, run `git diff --check HEAD`, `npm run lint`, `npm run build`, and `node --test test/hygiene.test.mjs`. Include new files in Git's index before running hygiene so it scans them. Run the relevant test files for the diff.

Before opening or handing off a PR, run `npm run lint`, `npm test`, and the smoke flows above. The GitHub workflow in `.github/workflows/ci.yml` runs `npm ci`, `npm run lint`, and `npm test`. `npm test` builds and runs all `test/*.test.mjs` files.

## Rules

- For host definitions or host documentation changes, run `node --test test/hosts.test.mjs`. The test checks that the generated sections in `docs/hosts.md` match the host definitions.
- For runtime dependency changes, check the zero-runtime-dependency rule in `CONTRIBUTING.md`.

## Health

2026-12-02 on `main` at `1ca2675` with Node 22.23.1 on macOS. The CLI and shim passed 3/3 (1.34–1.43 seconds together), and the loopback settings test passed 3/3 (0.13 seconds). The full suite passed 336/336. The interactive demo served its launch page and cleaned up on shutdown.

Injecting a routing error for each bin in a disposable build made its smoke fail. Restoring the router brought both back to green. The smoke flows cover fixture and loopback behavior. Live provider sign-in and billing require separate verification.

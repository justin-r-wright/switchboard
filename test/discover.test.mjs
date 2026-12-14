import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { discoverAccounts, saveConfig } from '../dist/index.js';
import { configPath } from '../dist/config.js';
import { recordCap, statePath } from '../dist/state.js';
import { fakeAgySignIn } from './fixtures/agy.mjs';

const childProcess = createRequire(import.meta.url)('node:child_process');

function isolate(t) {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-discover-'));
  const home = join(root, 'home');
  const config = join(root, 'config');
  const state = join(root, 'state');
  const fake = fileURLToPath(new URL('./fake-cli/', import.meta.url));
  for (const [key, value] of Object.entries({
    HOME: home, XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, CLAUDE_CONFIG_DIR: '', CODEX_HOME: '',
    PATH: [fake, process.env.PATH].join(delimiter),
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  // Provider processes inherit cwd. Keep any accidental turn marker inside the fixture.
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  });
  fakeAgySignIn(home);
  return { root, home, config, state };
}

function touch(path) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
}

test('discovers default and extra Claude folders, without touching a matching memory folder', async t => {
  const { home } = isolate(t);
  touch(join(home, '.claude/.claude.json'));
  touch(join(home, '.claude-work/.claude.json'));
  touch(join(home, '.claude-mem/plugin/notes.txt'));
  mkdirSync(join(home, '.claude-folder/.claude.json'), { recursive: true });
  symlinkSync(join(home, 'missing'), join(home, '.claude-dangling'));
  const memory = join(home, '.claude-mem');
  const before = readdirSync(memory, { recursive: true }).sort();
  const found = (await discoverAccounts([])).filter(account => account.provider === 'claude');
  assert.deepEqual(found.map(({ home, suggestedId, check }) =>
    [home, suggestedId, check.usable, check.subscription]), [
    ['~/.claude', 'claude', true, true],
    [join('~', '.claude-work'), 'claude-work', true, true],
  ]);
  assert.deepEqual(readdirSync(memory, { recursive: true }).sort(), before);
});

test('honors env roots, keeps discovery order, and reports subscription and opt-in checks', async t => {
  const { root, home, config, state } = isolate(t);
  process.env.CLAUDE_CONFIG_DIR = join(root, 'elsewhere/claude-env');
  process.env.CODEX_HOME = join(root, 'api-key');
  touch(join(process.env.CLAUDE_CONFIG_DIR, '.claude.json'));
  touch(join(home, '.claude/.claude.json'));
  touch(join(home, '.claude-signed-out/.claude.json'));
  touch(join(process.env.CODEX_HOME, 'auth.json'));
  touch(join(home, '.codex/auth.json'));
  for (const directory of ['data', 'config', 'cache', 'state']) {
    mkdirSync(join(config, 'go-one', directory), { recursive: true });
    mkdirSync(join(home, '.local/share/opencode', directory), { recursive: true });
    if (directory !== 'state') mkdirSync(join(config, 'go-incomplete', directory), { recursive: true });
  }
  mkdirSync(join(config, 'go-one', 'data', 'opencode'), { recursive: true });
  writeFileSync(
    join(config, 'go-one', 'data', 'opencode', 'auth.json'),
    JSON.stringify({ 'opencode-go': { type: 'api', key: 'oc_sk_discover_fixture_00000001' } }),
    { mode: 0o600 },
  );
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async url => {
    assert.equal(String(url), 'https://opencode.ai/inference/go/v1/usage');
    return Response.json({
      usage: {
        rolling: { status: 'ok', percent: 10, resetsAt: '2038-01-19T03:14:07.000Z' },
        weekly: { status: 'ok', percent: 20, resetsAt: '2038-01-25T00:00:00.000Z' },
        monthly: { status: 'ok', percent: 30, resetsAt: '2038-02-01T00:00:00.000Z' },
      },
    });
  };
  symlinkSync(join(home, '.local/share/opencode'), join(config, 'go-default'));
  mkdirSync(state);

  const found = await discoverAccounts([]);
  assert.deepEqual(found.map(({ provider, home, suggestedId }) => [provider, home, suggestedId]), [
    ['claude', process.env.CLAUDE_CONFIG_DIR, 'claude-env'],
    ['claude', '~/.claude', 'claude'],
    ['claude', join('~', '.claude-signed-out'), 'claude-signed-out'],
    ['codex', process.env.CODEX_HOME, 'api-key'],
    ['codex', '~/.codex', 'codex'],
    ['opencode-go', join(config, 'go-one'), 'go-one'],
    ['agy', '~', 'agy'],
  ]);
  const [, , signedOut, apiKey, codex, go, agy] = found;
  assert.equal(signedOut.check.usable, false);
  assert.equal(signedOut.check.subscription, false);
  assert.equal(signedOut.check.reason, 'Claude is not signed in on a first-party subscription');
  assert.equal(apiKey.check.subscription, false);
  assert.equal(apiKey.check.reason, 'Codex API key detected');
  assert.equal(codex.check.usable, true);
  assert.equal(go.check.usable, false);
  assert.equal(go.check.subscription, true);
  assert.equal(go.check.reason, 'overage attestation missing');
  assert.equal(agy.check.usable, false);
  assert.equal(agy.check.subscription, true);
  assert.equal(agy.check.reason, 'agy risk not accepted');
  for (const marker of ['codex-turn', 'go-turn', 'agy-turn']) assert.equal(existsSync(join(root, marker)), false);
  assert.deepEqual(readdirSync(state, { recursive: true }), []);
  assert.equal(existsSync(configPath()), false);
});

test('dedupes physical folders per provider, skips configured probes, and reserves existing names', async t => {
  const { home } = isolate(t);
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  touch(join(home, '.claude/.claude.json'));
  touch(join(home, '.claude-MAIN !-/.claude.json'));
  touch(join(home, '.claude-main/.claude.json'));
  symlinkSync(join(home, '.claude'), join(home, '.claude-link'));
  const existing = [
    { id: 'main', provider: 'claude', home: join('~', '.claude-link') },
    { id: 'claude-main', provider: 'codex', home: '~/.claude' },
  ];
  const found = (await discoverAccounts(existing)).filter(account => account.provider === 'claude');
  assert.deepEqual(found[0], { provider: 'claude', home: '~/.claude', suggestedId: 'main', configuredAs: 'main' });
  assert.deepEqual(found.slice(1).map(account => account.suggestedId), ['claude-main-2', 'claude-main-3']);
});

test('discovery reads saved accounts and caps without changing their permissions or recording an alarm', async t => {
  const { home } = isolate(t);
  touch(join(home, '.claude/.claude.json'));
  touch(join(home, '.codex/config.toml'));
  process.env.CLAUDE_CONFIG_DIR = join(home, 'extra');
  touch(join(process.env.CLAUDE_CONFIG_DIR, '.claude.json'));
  saveConfig({ version: 1, accounts: [{ id: 'main', provider: 'claude', home: '~/.claude' }], classes: [] });
  await recordCap('codex', 'blocked', 'Previously blocked');
  const files = [configPath(), statePath('caps.json')];
  const before = files.map(path => {
    chmodSync(path, 0o640);
    return readFileSync(path, 'utf8');
  });
  const found = await discoverAccounts();
  assert.equal(found.find(account => account.home === '~/.claude').configuredAs, 'main');
  assert.equal(found.find(account => account.provider === 'codex').check.blocked, true);
  const extra = found.find(account => account.suggestedId === 'extra').check;
  assert.equal(extra.usable, false);
  assert.equal(extra.overageGuard, 'blocked');
  assert.equal(extra.blocked, false);
  for (const path of files) assert.equal(statSync(path).mode & 0o777, 0o640);
  assert.deepEqual(files.map(path => readFileSync(path, 'utf8')), before);
});

test('discovery probes sign-in and billing state for unconfirmed OpenCode Go and agy installs', async t => {
  const { root, config, state } = isolate(t);
  const signedOutHome = join(root, 'agy-signed-out');
  mkdirSync(signedOutHome, { recursive: true });
  process.env.HOME = signedOutHome;
  for (const directory of ['data', 'config', 'cache', 'state']) {
    mkdirSync(join(config, 'go-signed-out', directory), { recursive: true });
  }
  mkdirSync(state);
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async url => {
    throw new Error(`Unexpected network call in discovery test: ${String(url)}`);
  };

  const signedOut = await discoverAccounts([]);
  const go = signedOut.find(account => account.provider === 'opencode-go');
  const agy = signedOut.find(account => account.provider === 'agy');
  assert.equal(go.check.usable, false);
  assert.equal(go.check.subscription, false);
  assert.equal(go.check.reason, 'OpenCode Go credential unavailable');
  assert.equal(go.check.blocked, false);
  assert.equal(agy.check.usable, false);
  assert.equal(agy.check.subscription, false);
  assert.equal(agy.check.reason, 'agy not signed in');
  assert.equal(agy.check.blocked, false);

  const enabledHome = join(root, 'enabled');
  fakeAgySignIn(enabledHome);
  process.env.HOME = enabledHome;
  const withCredits = await discoverAccounts([]);
  const agyCredits = withCredits.find(account => account.provider === 'agy');
  assert.equal(agyCredits.check.usable, false);
  assert.equal(agyCredits.check.subscription, true);
  assert.equal(agyCredits.check.overageGuard, 'blocked');
  assert.equal(agyCredits.check.reason, 'agy AI credits are enabled or present');
  assert.equal(agyCredits.check.blocked, false);

  for (const marker of ['go-turn', 'agy-turn']) assert.equal(existsSync(join(root, marker)), false);
  assert.deepEqual(readdirSync(state, { recursive: true }), []);
  assert.equal(existsSync(configPath()), false);
});

function makeExecutable(path) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '#!/bin/sh\nexit 99\n');
  chmodSync(path, 0o755);
}

function stubAgySpawn(t) {
  const originalSpawn = childProcess.spawn;
  const calls = [];
  const responses = {
    '/usage': {
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 1, reset_time: '2038-01-19T03:14:07.000Z' }] },
            { name: 'Claude and GPT models', buckets: [{ remaining_fraction: 1 }] },
          ],
        },
      },
    },
    '/config': { status: 'SUCCESS', command: { name: 'config', data: { config: { useG1Credits: false } } } },
    '/credits': { status: 'SUCCESS', command: { name: 'credits', data: { remaining_credits: 0 } } },
  };
  childProcess.spawn = (bin, args = [], options = {}) => {
    calls.push({ bin, args: [...args], options });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = null;
    child.pid = undefined;
    child.kill = () => true;
    const promptIndex = args.indexOf('-p');
    const command = promptIndex >= 0 ? args[promptIndex + 1] : undefined;
    const payload = responses[command];
    queueMicrotask(() => {
      if (payload) child.stdout.end(JSON.stringify(payload) + '\n');
      else child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', payload ? 0 : 1));
    });
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
  });
  return calls;
}

test('unset, empty, and relative PATH entries yield zero Antigravity rows and zero launches', async t => {
  const { root, state } = isolate(t);
  const calls = stubAgySpawn(t);
  makeExecutable(join(root, 'agy'));
  makeExecutable(join(root, 'rel-bin', 'agy'));

  for (const pathValue of [undefined, '', ['', '.', './rel-bin', 'rel-bin', ''].join(delimiter)]) {
    if (pathValue === undefined) delete process.env.PATH;
    else process.env.PATH = pathValue;
    const found = await discoverAccounts([]);
    assert.deepEqual(found.filter(account => account.provider === 'agy'), []);
    assert.deepEqual(calls, []);
    assert.equal(existsSync(configPath()), false);
    assert.equal(existsSync(statePath('caps.json')), false);
    assert.equal(existsSync(state), false);
  }
});

test('discovery skips ineligible PATH entries, pins the first executable agy across probes, and keeps bin internal', async t => {
  const { root, state } = isolate(t);
  const calls = stubAgySpawn(t);
  makeExecutable(join(root, 'agy'));
  makeExecutable(join(root, 'rel-bin', 'agy'));
  const missingDir = join(root, 'missing');
  const dirNamedAgy = join(root, 'dir-named-agy');
  mkdirSync(join(dirNamedAgy, 'agy'), { recursive: true });
  const nonExecDir = join(root, 'non-exec');
  mkdirSync(nonExecDir, { recursive: true });
  writeFileSync(join(nonExecDir, 'agy'), '#!/bin/sh\nexit 99\n');
  chmodSync(join(nonExecDir, 'agy'), 0o644);
  const danglingLinkDir = join(root, 'dangling-link');
  mkdirSync(danglingLinkDir, { recursive: true });
  symlinkSync(join(root, 'does-not-exist'), join(danglingLinkDir, 'agy'));
  const dirLinkDir = join(root, 'dir-link');
  mkdirSync(dirLinkDir, { recursive: true });
  symlinkSync(join(dirNamedAgy, 'agy'), join(dirLinkDir, 'agy'));
  const firstDir = join(root, 'first-bin');
  const expectedBin = join(firstDir, 'agy');
  makeExecutable(expectedBin);
  const secondDir = join(root, 'second-bin');
  makeExecutable(join(secondDir, 'agy'));

  process.env.PATH = [
    '', '.', 'rel-bin', missingDir, dirNamedAgy, nonExecDir, danglingLinkDir, dirLinkDir, firstDir, secondDir,
  ].join(delimiter);

  const found = await discoverAccounts([]);
  assert.equal(found.length, 1);
  assert.equal(found[0].provider, 'agy');
  assert.equal(found[0].home, '~');
  assert.equal(found[0].suggestedId, 'agy');
  assert.equal(found[0].check.usable, false);
  assert.equal(found[0].check.subscription, true);
  assert.equal(found[0].check.reason, 'agy risk not accepted');
  assert.equal(found[0].check.blocked, false);
  assert.equal(Object.hasOwn(found[0], 'bin'), false);

  assert.equal(isAbsolute(expectedBin), true);
  assert.notEqual(expectedBin, 'agy');
  assert.deepEqual(
    calls.map(call => ({ bin: call.bin, cmd: call.args[call.args.indexOf('-p') + 1] })),
    [
      { bin: expectedBin, cmd: '/usage' },
      { bin: expectedBin, cmd: '/config' },
      { bin: expectedBin, cmd: '/credits' },
    ],
  );

  calls.length = 0;
  const configured = await discoverAccounts([{ id: 'existing-agy', provider: 'agy', home: '~' }]);
  assert.deepEqual(configured, [{ provider: 'agy', home: '~', suggestedId: 'existing-agy', configuredAs: 'existing-agy' }]);
  assert.equal(Object.hasOwn(configured[0], 'bin'), false);
  assert.deepEqual(calls, []);
  assert.equal(existsSync(configPath()), false);
  assert.equal(existsSync(statePath('caps.json')), false);
  assert.equal(existsSync(state), false);
});

test('symlink to an executable agy regular file qualifies and wins over later directories', async t => {
  const { root } = isolate(t);
  const calls = stubAgySpawn(t);
  const realBin = join(root, 'install', 'bin', 'agy-real');
  makeExecutable(realBin);
  const symlinkDir = join(root, 'symlink-bin');
  mkdirSync(symlinkDir, { recursive: true });
  const symlinkBin = join(symlinkDir, 'agy');
  symlinkSync(realBin, symlinkBin);
  const laterDir = join(root, 'later-bin');
  makeExecutable(join(laterDir, 'agy'));

  process.env.PATH = ['', '.', join(root, 'missing'), symlinkDir, laterDir].join(delimiter);

  const found = await discoverAccounts([]);
  assert.equal(found.length, 1);
  assert.equal(found[0].provider, 'agy');
  assert.equal(found[0].home, '~');
  assert.equal(found[0].check.subscription, true);
  assert.equal(found[0].check.reason, 'agy risk not accepted');
  assert.equal(Object.hasOwn(found[0], 'bin'), false);
  assert.deepEqual(
    calls.map(call => ({ bin: call.bin, cmd: call.args[call.args.indexOf('-p') + 1] })),
    [
      { bin: symlinkBin, cmd: '/usage' },
      { bin: symlinkBin, cmd: '/config' },
      { bin: symlinkBin, cmd: '/credits' },
    ],
  );
});

// Opt-in macOS smoke test for browser cleanup with an installed browser and disposable profiles.
//
//   SWITCHBOARD_BROWSER_EXECUTABLE=<browser main executable> \
//   SWITCHBOARD_PLAYWRIGHT_MODULE=<absolute path to playwright index.mjs> node test/browser/cleanup.mjs
//
// Two Multica turns (A and B) run the fake provider in fresh HOME, XDG and TMPDIR folders. Each provider starts
// cleanup-launcher.mjs, which launches the real browser headless through Playwright with a profile in that
// turn's task folder. A is cancelled while B keeps answering page queries; then B finishes. The code-sign
// clone folders of Chrome and ego lite are only listed, never changed. A second part runs the synthetic
// browser under both bundle names against synthetic clone folders.
//
// Teardown signals only processes this test started and recorded: the shims and launchers it spawned and the
// browser mains found with a profile in its own task folders. It never uses the ego CLI or a real profile.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const executable = process.env.SWITCHBOARD_BROWSER_EXECUTABLE;
const playwright = process.env.SWITCHBOARD_PLAYWRIGHT_MODULE;
const skip = process.platform !== 'darwin' ? 'macOS only'
  : !executable || !playwright ? 'set SWITCHBOARD_BROWSER_EXECUTABLE and SWITCHBOARD_PLAYWRIGHT_MODULE' : false;

const here = dirname(fileURLToPath(import.meta.url));
const shim = join(here, '..', '..', 'dist', 'shim', 'claude.js');
const launcherScript = join(here, 'cleanup-launcher.mjs');
const fakeBrowser = join(here, '..', 'fake-cli', 'browser.mjs');
const claude = join(here, '..', 'fake-cli', 'claude');
const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--permission-mode', 'bypassPermissions', '--disallowedTools', 'AskUserQuestion', '--model', 'coding'];
const bundles = ['com.google.Chrome.code_sign_clone', 'com.citrolabs.ego.lite.code_sign_clone'];

const root = mkdtempSync(join(realpathSync(tmpdir()), 'switchboard-browser-cleanup-'));
const home = join(root, 'home');
const work = join(root, 'work');
mkdirSync(home);
mkdirSync(work);
Object.assign(process.env, {
  XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state'), XDG_CACHE_HOME: join(root, 'cache'),
});
const { saveConfig } = await import('../../dist/config.js');
const { listProcesses } = await import('../../dist/adapters/run-cleanup.js');

const started = new Set();
const evidence = [];
const note = (label, value) => {
  evidence.push({ label, value });
  console.log(`# ${label}: ${JSON.stringify(value)}`);
};

function configure(mode) {
  mkdirSync(join(root, 'config', 'switchboard', mode), { recursive: true });
  saveConfig({
    version: 1,
    accounts: [{ id: 'a', provider: 'claude', home: mode, bin: claude }],
    classes: [{ name: 'coding', routes: [{ account: 'a', model: 'haiku', effort: 'low' }] }],
  });
}

let tasks = 0;
function taskRoot() {
  const path = join(root, `multica-task-${process.pid}${++tasks}`);
  mkdirSync(path, { mode: 0o700 });
  return path;
}

/** Starts a gated Multica turn. Only PATH comes from this environment. */
function startTurn(task, browserConfig) {
  const gate = mkdtempSync(join(root, 'gate-'));
  const child = spawn(process.execPath, [shim, ...args], {
    cwd: work,
    env: {
      PATH: process.env.PATH, HOME: home, TMPDIR: task, LANG: 'C',
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME, MULTICA_TASK_ID: randomUUID(), MULTICA_TOKEN: 'fixture-token',
      MULTICA_CLI_PATH: join(root, 'multica'), MULTICA_TEST_GATE: gate, MULTICA_TEST_BROWSER: browserConfig,
    },
  });
  started.add(child.pid);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'fixture prompt' }] } }) + '\n');
  const result = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr })));
  return {
    child, result, task,
    release: () => writeFileSync(join(gate, 'release'), ''),
    async ready() {
      await waitFor(() => existsSync(join(gate, 'provider.json')) || child.exitCode !== null, 'turn did not reach its gate', 60_000);
      assert.equal(child.exitCode, null, `${stderr}\n${stdout}`.slice(0, 2000));
    },
  };
}

async function waitFor(check, message, ms = 20_000) {
  const deadline = performance.now() + ms;
  while (!check()) {
    if (performance.now() >= deadline) assert.fail(message);
    await delay(50);
  }
}

const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

/** Read-only view of the processes and profiles that belong to one task folder. */
async function inTask(task) {
  const rows = await listProcesses({ details: true }) ?? [];
  const owned = rows.filter(row => row.command.includes(`--user-data-dir=${task}/`));
  const mains = owned.filter(row => !row.command.includes(' --type=')).map(row => row.pid);
  for (const pid of owned.map(row => row.pid)) started.add(pid);
  const profiles = existsSync(task) ? readdirSync(task).filter(name => name.startsWith('playwright_chromiumdev_profile-')) : [];
  return { mains, processes: owned.length, profiles: profiles.length };
}

/** The real code-sign clone folders, listed only. */
function realCloneDirs() {
  const temp = execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim();
  const x = join(dirname(temp.replace(/\/$/, '')), 'X');
  return bundles.map(bundle => join(x, bundle));
}
const listing = dirs => Object.fromEntries(dirs.map((dir, index) => {
  try {
    return [bundles[index], readdirSync(dir).filter(name => name.startsWith('code_sign_clone.')).sort()];
  } catch (error) {
    return [bundles[index], error.code === 'ENOENT' ? [] : `unreadable (${error.code})`];
  }
}));
const difference = (a, b) => Array.isArray(a) && Array.isArray(b) ? a.filter(name => !b.includes(name)) : 'unknown';

async function query(state, launcher, number) {
  writeFileSync(join(state, `query-${launcher}-${number}`), '');
  const answer = join(state, `answer-${launcher}-${number}.json`);
  await waitFor(() => existsSync(answer), 'browser B did not answer a page query', 10_000);
  return JSON.parse(readFileSync(answer, 'utf8')).title;
}

async function teardown() {
  for (const pid of started) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  rmSync(root, { recursive: true, force: true });
}

after(teardown);

test('a real headless browser: cancel A while B answers, then close B, with no attributable leftovers', { skip, timeout: 180_000 }, async () => {
  configure('browser-ok');
  const state = join(root, 'real-state');
  mkdirSync(state);
  const browserConfig = join(root, 'real-browser.json');
  writeFileSync(browserConfig, JSON.stringify({ launcher: launcherScript, module: playwright, executable, state }));
  const clones = realCloneDirs();
  const cloneBefore = listing(clones);
  const a = startTurn(taskRoot(), browserConfig);
  const b = startTurn(taskRoot(), browserConfig);
  note('before', {
    A: await inTask(a.task), B: await inTask(b.task),
    cloneCounts: Object.fromEntries(bundles.map(bundle => [bundle, cloneBefore[bundle].length])),
  });
  const began = performance.now();
  await Promise.all([a.ready(), b.ready()]);
  const launches = readdirSync(state).filter(name => name.startsWith('launch-') && name.endsWith('.json'))
    .map(name => JSON.parse(readFileSync(join(state, name), 'utf8')));
  for (const { launcher } of launches) started.add(launcher);
  const launcherOf = task => launches.find(entry => realpathSync(entry.root) === task)?.launcher;
  const [liveA, liveB] = [await inTask(a.task), await inTask(b.task)];
  note('live', { A: liveA, B: liveB, clones: listing(clones), launchMs: Math.round(performance.now() - began) });
  assert.equal(liveA.mains.length, 1);
  assert.equal(liveB.mains.length, 1);
  assert.equal(await query(state, launcherOf(b.task), 1), 'switchboard-fixture');

  // Cancel A, and query B while A is shutting down.
  const cancelled = performance.now();
  a.child.kill('SIGTERM');
  assert.equal(await query(state, launcherOf(b.task), 2), 'switchboard-fixture');
  const resultA = await a.result;
  const cancelMs = Math.round(performance.now() - cancelled);
  assert.equal(resultA.code, 1, resultA.stderr);
  assert.match(resultA.stdout, /aborted/);
  const afterA = { A: await inTask(a.task), B: await inTask(b.task) };
  note('after cancelling A', { ...afterA, cancelMs, diagnostics: resultA.stderr.match(/browser cleanup: .*/g) ?? [] });
  assert.deepEqual(afterA.A.mains, []);
  for (const pid of liveA.mains) assert.equal(alive(pid), false);
  assert.deepEqual(afterA.B.mains, liveB.mains);
  assert.equal(await query(state, launcherOf(b.task), 3), 'switchboard-fixture');

  b.release();
  const resultB = await b.result;
  assert.equal(resultB.code, 0, resultB.stderr);
  const after = { A: await inTask(a.task), B: await inTask(b.task) };
  for (const pid of liveB.mains) assert.equal(alive(pid), false);
  assert.deepEqual([...after.A.mains, ...after.B.mains], []);
  assert.equal(after.A.processes + after.B.processes, 0);
  assert.equal(after.A.profiles + after.B.profiles, 0, 'a profile was left behind');
  assert.deepEqual(readdirSync(join(root, 'state', 'switchboard', 'browser-runs')).filter(name => name.endsWith('.json')), []);
  // A clone this test caused must be gone once the browsers' own cleanup helpers finish.
  let cloneAfter = listing(clones);
  const added = () => bundles.flatMap(bundle => difference(cloneAfter[bundle], cloneBefore[bundle]));
  for (const deadline = performance.now() + 20_000; added().length && performance.now() < deadline; await delay(250)) {
    cloneAfter = listing(clones);
  }
  const removed = bundles.flatMap(bundle => difference(cloneBefore[bundle], cloneAfter[bundle]));
  note('after', {
    ...after,
    cloneCounts: Object.fromEntries(bundles.map(bundle => [bundle, [cloneBefore[bundle].length, cloneAfter[bundle].length]])),
    clonesAdded: added().length, preexistingClonesRemoved: removed.length,
  });
  assert.deepEqual(added(), [], 'a code-sign clone was left behind');
  assert.deepEqual(removed, [], 'a clone that existed before the test is gone');
});

test('synthetic browsers under both bundle names keep their clone cleanup intact', { skip: process.platform !== 'darwin' && 'macOS only', timeout: 120_000 }, async () => {
  for (const [name, bundle] of [['Google Chrome', bundles[0]], ['ego lite', bundles[1]]]) {
    for (const stop of ['finish', 'cancel']) {
      const label = `${name}, ${stop}`;
      const base = mkdtempSync(join(root, 'synthetic-'));
      const bin = join(base, 'bin');
      const state = join(base, 'state');
      const cloneDir = join(base, 'X', bundle);
      mkdirSync(bin);
      mkdirSync(state);
      mkdirSync(cloneDir, { recursive: true });
      mkdirSync(join(cloneDir, 'code_sign_clone.preexisting'));
      const copy = join(bin, name);
      copyFileSync(process.execPath, copy, constants.COPYFILE_FICLONE);
      const config = join(base, 'browser.json');
      writeFileSync(config, JSON.stringify({ executable: copy, script: fakeBrowser, state, cloneDir, closeDelayMs: 600, cleanupHelper: true }));
      configure('browser-ok');
      const turn = startTurn(taskRoot(), config);
      await turn.ready();
      const records = prefix => readdirSync(state).filter(entry => entry.startsWith(prefix) && entry.endsWith('.json'))
        .map(entry => JSON.parse(readFileSync(join(state, entry), 'utf8')));
      for (const entry of records('launch-')) [entry.launcher, entry.browser].forEach(pid => started.add(pid));
      const [browser] = records('browser-');
      started.add(browser.helper);
      const live = readdirSync(cloneDir).length;
      if (stop === 'cancel') turn.child.kill('SIGTERM');
      else turn.release();
      const result = await turn.result;
      assert.equal(result.code, stop === 'cancel' ? 1 : 0, result.stderr);
      assert.equal(alive(browser.pid), false, `${label}: browser still running`);
      assert.ok(existsSync(join(state, `closed-${browser.pid}`)), `${label}: browser did not finish its close`);
      await waitFor(() => existsSync(join(state, `cleanup-${browser.pid}`)), `${label}: the clone cleanup helper was interrupted`, 5000);
      assert.deepEqual(readdirSync(cloneDir), ['code_sign_clone.preexisting'], `${label}: clones`);
      note(`synthetic ${label}`, { clonesLive: live, clonesAfter: readdirSync(cloneDir).length, exit: result.code });
    }
  }
});

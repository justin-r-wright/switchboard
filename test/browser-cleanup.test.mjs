import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  beginBrowserTurn, browserFamily, candidateRows, disposableProfile, isTaskRootPath, profileArgument,
  runInBrowserTurn, currentBrowserTurn, browserProtection, setObservationsForTest, taskRootFrom, timing,
} from '../dist/adapters/browser-cleanup.js';

const uid = process.getuid?.() ?? 0;
const root = '/private/tmp/multica-task-42';

test('profileArgument accepts one exact headless flag and one data folder in either form', () => {
  const profile = `${root}/playwright_chromiumdev_profile-AbC123`;
  for (const command of [
    `/x/Chromium --headless --user-data-dir=${profile} --remote-debugging-pipe about:blank`,
    `/x/Chromium --headless=new --user-data-dir ${profile} --no-first-run`,
    `/x/Chromium --headless=old --user-data-dir=${profile}`,
    `/x/Chromium --user-data-dir=${profile} --headless data:,`,
  ]) assert.equal(profileArgument(command), profile, command);
  for (const command of [
    `/x/Chromium --user-data-dir=${profile}`, // headed
    `/x/Chromium --headless --headless=new --user-data-dir=${profile}`, // ambiguous headless
    `/x/Chromium --headless=maybe --user-data-dir=${profile}`,
    `/x/Chromium --type=renderer --headless --user-data-dir=${profile}`, // helper
    `/x/Chromium --headless --user-data-dir=${profile} --user-data-dir=${profile}`, // duplicate flag
    `/x/Chromium --headless --user-data-dir`, // missing value
    `/x/Chromium --headless --user-data-dir=relative/profile`,
    `/x/Chromium --headless --user-data-dir=${root}/My Profile --no-first-run`, // a value with a space
    `/x/Chromium --headless --user-data-dirx=${profile}`,
    `/x/tool --headless --note=--user-data-dir=${profile}`, // flag text inside another argument
  ]) assert.equal(profileArgument(command), undefined, command);
});

test('disposableProfile accepts only generated profile layouts strictly below the task folder', () => {
  for (const [value, expected] of [
    [`${root}/playwright_chromiumdev_profile-AbC123`, `${root}/playwright_chromiumdev_profile-AbC123`],
    ['/tmp/multica-task-42/puppeteer_dev_chrome_profile-x1Y2z3', `${root}/puppeteer_dev_chrome_profile-x1Y2z3`],
    [`${root}/inert-view-Q1w2E3/profile`, `${root}/inert-view-Q1w2E3/profile`],
    [`${root}/nested/browser-aaaaaa`, `${root}/nested/browser-aaaaaa`],
  ]) assert.equal(disposableProfile(value, root), expected, value);
  for (const value of [
    root, `${root}/`, `${root}/Default`, `${root}/playwright_chromiumdev_profile-AbC12`,
    `${root}/playwright_chromiumdev_profile-AbC1234`, `${root}/playwright_chromiumdev_profile-AbC12!`,
    `${root}x/browser-aaaaaa`, `${root}/../multica-task-43/browser-aaaaaa`, `${root}/./browser-aaaaaa`,
    `${root}//browser-aaaaaa`, `${root}/browser-aaaaaa/`, `${root}/inert-view-Q1w2E3`, `${root}/profile`,
    '/private/tmp/multica-task-43/browser-aaaaaa',
  ]) assert.equal(disposableProfile(value, root), undefined, value);
});

test('isTaskRootPath requires a normalized multica-task folder inside a system temp folder', () => {
  for (const path of [root, '/private/tmp/a/multica-task-1', '/private/var/folders/ab/cd/T/multica-task-7']) {
    assert.equal(isTaskRootPath(path), true, path);
  }
  for (const path of [
    '/tmp/multica-task-1', '/private/tmp/multica-task-x1', '/private/tmp/multica-task-', '/opt/u/multica-task-1',
    '/private/tmp/../tmp/multica-task-1', '/private/tmp/multica-task-1/', '/private/var/folders/ab/cd/X/multica-task-1',
  ]) assert.equal(isTaskRootPath(path), false, path);
});

const row = (pid, ppid, extra = {}) => ({
  pid, ppid, pgid: pid, uid, start: 2_000_000_000, name: 'Chromium',
  command: `/x/Chromium --headless --user-data-dir=${root}/browser-aaaaa${pid % 10}`, ...extra,
});

test('candidateRows needs the same uid, a browser kernel name and an unguarded process', () => {
  const rows = [
    row(1001, 1),
    row(1002, 1, { uid: uid + 1 }), // another user
    row(1003, 1, { name: 'node' }), // argv0 spoof: the kernel name comes from the executable
    row(1004, 1, { pgid: process.pid }), // in a guarded group
    row(1005, 1, { start: undefined }),
    row(1006, 1, { name: 'Google Chrome He', command: `/x/Helper --type=gpu --headless --user-data-dir=${root}/browser-aaaaa6` }),
    row(1007, 1, { name: 'ego lite' }),
    row(1008, 1, { name: 'Google Chrome fo' }),
  ];
  assert.deepEqual(candidateRows(rows, root, uid).map(entry => entry.pid), [1001, 1007, 1008]);
});

test('browserFamily covers browsers, browser helpers and their descendants only', () => {
  const rows = [
    { pid: 10, ppid: 1, pgid: 10, uid, command: 'node launcher', name: 'node' },
    row(11, 10), row(12, 11, { name: 'node' }), row(13, 1, { name: 'Google Chrome He' }),
    { pid: 14, ppid: 10, pgid: 10, uid, command: 'node other', name: 'node' },
  ];
  assert.deepEqual([...browserFamily(rows)].sort(), [11, 12, 13]);
});

// The remaining tests use real private folders and the macOS temp layout.
const darwin = { skip: process.platform !== 'darwin' && 'macOS temp layout' };

function scratch(t) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'switchboard-browser-test-'));
  const saved = { XDG_STATE_HOME: process.env.XDG_STATE_HOME, TMPDIR: process.env.TMPDIR };
  process.env.XDG_STATE_HOME = join(base, 'state');
  let count = 0;
  const task = () => {
    const path = join(base, `multica-task-${++count}`);
    mkdirSync(path, { mode: 0o700 });
    return path;
  };
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value == null) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
  });
  return { base, task, registry: join(base, 'state', 'switchboard', 'browser-runs') };
}

test('taskRootFrom accepts only an owned 0700 task folder reached through private folders', darwin, t => {
  const s = scratch(t);
  const good = s.task();
  assert.equal(taskRootFrom(good, uid)?.root, good);
  assert.equal(taskRootFrom(`${good}/`, uid)?.root, good);
  assert.equal(taskRootFrom(good, uid + 1), undefined, 'another owner');
  const open = s.task();
  chmodSync(open, 0o755);
  assert.equal(taskRootFrom(open, uid), undefined, 'mode 0755');
  const link = join(s.base, 'multica-task-999');
  symlinkSync(good, link);
  assert.equal(taskRootFrom(link, uid), undefined, 'a symlink alias');
  const parent = join(s.base, 'shared');
  mkdirSync(parent, { mode: 0o755 });
  const below = join(parent, 'multica-task-5');
  mkdirSync(below, { mode: 0o700 });
  assert.equal(taskRootFrom(below, uid), undefined, 'a shared folder on the way');
  const named = join(s.base, 'task-5');
  mkdirSync(named, { mode: 0o700 });
  assert.equal(taskRootFrom(named, uid), undefined, 'not a task folder');
  assert.equal(taskRootFrom(undefined, uid), undefined);
  assert.equal(taskRootFrom('relative/multica-task-1', uid), undefined);
});

/**
 * A fake process table and clock. Browsers react to signals through `onSignal`; timed events run as the fake
 * clock moves forward through `sleep`.
 */
function world(t, overrides = {}) {
  const table = new Map();
  const signals = [];
  const reports = [];
  const stops = [];
  let clock = 0;
  const events = [];
  const now = Date.now();
  const startSeconds = Math.floor(now / 1000);
  const run = () => {
    events.sort((a, b) => a.at - b.at);
    while (events.length && events[0].at <= clock) events.shift().fn();
  };
  const w = {
    table, signals, reports, stops, startSeconds,
    onSignal: () => {},
    denied: false,
    executables: new Map(),
    add(pid, ppid, extra = {}) {
      table.set(pid, { pid, ppid, pgid: pid, uid, start: startSeconds, name: 'Chromium', command: 'node', ...extra });
    },
    browser(pid, ppid, profile, extra = {}) {
      w.add(pid, ppid, { command: `/Applications/Chromium.app/Contents/MacOS/Chromium --headless --user-data-dir=${profile}`, ...extra });
    },
    exit(pid) {
      table.delete(pid);
      for (const entry of table.values()) if (entry.ppid === pid) entry.ppid = 1;
    },
    at(ms, fn) { events.push({ at: clock + ms, fn }); },
    elapsed: () => clock,
    sent: (pid, name) => signals.filter(entry => entry.target === pid && entry.name === name).length,
  };
  const restore = setObservationsForTest({
    platform: 'darwin',
    processes: async () => w.denied ? undefined : [...table.values()].map(entry => ({ ...entry })),
    executable: async pid => {
      const entry = table.get(pid);
      if (!entry) return undefined;
      const path = w.executables.get(pid) ?? `/Applications/Chromium.app/Contents/MacOS/${entry.name === 'Chromium' ? 'Chromium' : 'node'}`;
      return { path, dev: '1', ino: String(pid) };
    },
    signal(target, name) {
      if (overrides.owner?.(target)) return overrides.owner(target);
      if (!table.has(target)) return 'ESRCH';
      if (name !== 0) {
        signals.push({ target, name });
        w.onSignal(target, name);
      }
      return undefined;
    },
    stopTree: async (pid, { protect }) => {
      const keep = protect([...table.values()]);
      stops.push({ pid, keep });
      if (table.has(pid) && !keep.has(pid)) w.exit(pid);
      return true;
    },
    now: () => now,
    monotonic: () => clock,
    sleep: async ms => {
      clock += ms;
      run();
    },
    report: message => reports.push(message),
  });
  t.after(restore);
  return w;
}

async function turnIn(t, s, w) {
  const root = s.task();
  process.env.TMPDIR = root;
  const turn = await beginBrowserTurn(randomUUID());
  assert.ok(turn, 'registration failed');
  return { root, turn };
}

function profileIn(root, name = 'playwright_chromiumdev_profile-AbC123') {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  return path;
}

function records(s) {
  return existsSync(s.registry) ? readdirSync(s.registry).filter(name => name.endsWith('.json')) : [];
}

test('registration writes one private record and skips missing ids, other platforms and nested shims', darwin, async t => {
  const s = scratch(t);
  const w = world(t);
  const { root, turn } = await turnIn(t, s, w);
  const [name] = records(s);
  const path = join(s.registry, name);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(s.registry).mode & 0o777, 0o700);
  const record = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(Object.keys(record).sort(), ['dev', 'ino', 'ownerPid', 'startedAt', 'taskRoot', 'version']);
  assert.equal(record.taskRoot, root);
  assert.equal(record.ownerPid, process.pid);
  assert.match(record.dev, /^\d+$/);
  assert.match(record.ino, /^\d+$/);
  assert.equal(new Date(record.startedAt).toISOString(), record.startedAt);
  // A nested shim that shares the live root does not register or infer ownership.
  assert.equal(await beginBrowserTurn(randomUUID()), undefined);
  assert.equal(await beginBrowserTurn(undefined), undefined);
  assert.equal(await beginBrowserTurn('not-a-uuid'), undefined);
  process.env.TMPDIR = s.base;
  assert.equal(await beginBrowserTurn(randomUUID()), undefined);
  const restore = setObservationsForTest({ platform: 'linux' });
  process.env.TMPDIR = s.task();
  assert.equal(await beginBrowserTurn(randomUUID()), undefined);
  restore();
  assert.equal(records(s).length, 1);
  await turn.finish();
  assert.deepEqual(records(s), []);
});

test('the async context carries the turn and its protection', darwin, async t => {
  const s = scratch(t);
  const w = world(t);
  const { turn } = await turnIn(t, s, w);
  assert.equal(currentBrowserTurn(), undefined);
  await runInBrowserTurn(turn, async () => {
    await Promise.resolve();
    assert.equal(currentBrowserTurn(), turn);
    assert.equal(browserProtection(), turn.protect);
  });
  assert.equal(browserProtection(), undefined);
  await turn.finish();
});

// Provider 500 -> launcher 501 -> browser 502 -> helper 503.
function liveTree(w, profile) {
  w.add(500, 1, { name: 'node' });
  w.add(501, 500, { name: 'node', pgid: 500 });
  w.browser(502, 501, profile);
  w.add(503, 502, { command: '/x/Chromium --type=renderer', pgid: 502 });
}

const launch = (turn, w, onEnd = () => {}) => turn.stopLaunch(500, {
  descendants: true, endInput: onEnd, fallback: async () => assert.fail('fallback used'),
});

test('a live stop holds the browser, its helpers and launcher while the launcher closes it', darwin, async t => {
  const s = scratch(t);
  const w = world(t);
  const { root, turn } = await turnIn(t, s, w);
  liveTree(w, profileIn(root));
  let ended = false;
  // The launcher needs two seconds to close the browser, far past the generic 250 ms.
  await launch(turn, w, () => {
    ended = true;
    w.at(2000, () => { w.exit(503); w.exit(502); });
    w.at(2100, () => w.exit(501));
  });
  assert.ok(ended);
  const [first] = w.stops;
  for (const pid of [501, 502, 503]) assert.ok(first.keep.has(pid), `${pid} was not held`);
  assert.equal(first.keep.has(500), false);
  assert.equal(w.sent(502, 'SIGTERM') + w.sent(502, 'SIGKILL'), 0);
  assert.equal(w.sent(501, 'SIGTERM'), 0, 'the launcher finished on its own');
  assert.ok(w.elapsed() < timing.graceMs);
  await turn.finish();
  assert.deepEqual(records(s), []);
  assert.deepEqual(w.reports, []);
});

test('an expired grace sends SIGTERM to the revalidated main pid only', darwin, async t => {
  const s = scratch(t);
  const w = world(t);
  const { root, turn } = await turnIn(t, s, w);
  liveTree(w, profileIn(root));
  w.onSignal = (pid, name) => { if (pid === 502 && name === 'SIGTERM') w.at(100, () => { w.exit(503); w.exit(502); }); };
  await launch(turn, w);
  assert.ok(w.elapsed() >= timing.graceMs);
  assert.equal(w.sent(502, 'SIGTERM'), 1);
  assert.equal(w.sent(502, 'SIGKILL'), 0);
  assert.equal(w.signals.some(entry => entry.target < 0), false, 'a browser was signalled by group');
  assert.equal(w.sent(503, 'SIGTERM'), 0, 'a helper was signalled');
  await turn.finish();
  assert.deepEqual(records(s), []);
});

test('a detached survivor whose launcher is gone is stopped without waiting for the full grace', darwin, async t => {
  const s = scratch(t);
  const w = world(t);
  const { root, turn } = await turnIn(t, s, w);
  liveTree(w, profileIn(root));
  w.onSignal = (pid, name) => { if (pid === 502 && name === 'SIGTERM') w.at(50, () => { w.exit(503); w.exit(502); }); };
  await launch(turn, w, () => w.at(100, () => w.exit(501)));
  assert.equal(w.sent(502, 'SIGTERM'), 1);
  assert.ok(w.elapsed() < 1000, `waited ${w.elapsed()} ms`);
  await turn.finish();
  assert.deepEqual(records(s), []);
});

test('an unresponsive browser gets SIGKILL after five seconds, but not after its pid changed', darwin, async t => {
  await t.test('unresponsive', async t => {
    const s = scratch(t);
    const w = world(t);
    const { root, turn } = await turnIn(t, s, w);
    liveTree(w, profileIn(root));
    w.onSignal = (pid, name) => { if (pid === 502 && name === 'SIGKILL') w.exit(502); };
    await launch(turn, w, () => w.exit(501));
    assert.equal(w.sent(502, 'SIGTERM'), 1);
    assert.equal(w.sent(502, 'SIGKILL'), 1);
    await turn.finish();
    assert.deepEqual(records(s), []);
  });
  await t.test('pid reused before escalation', async t => {
    const s = scratch(t);
    const w = world(t);
    const { root, turn } = await turnIn(t, s, w);
    liveTree(w, profileIn(root));
    // After SIGTERM the browser exits and an unrelated process takes its pid.
    w.onSignal = (pid, name) => {
      if (pid === 502 && name === 'SIGTERM') w.at(10, () => w.add(502, 1, { start: w.startSeconds + 9, command: 'other' }));
    };
    await launch(turn, w, () => w.exit(501));
    assert.equal(w.sent(502, 'SIGKILL'), 0);
    await turn.finish();
    assert.equal(records(s).length, 1, 'the record must stay for recovery');
    assert.ok(w.reports.length >= 1);
    for (const message of w.reports) assert.doesNotMatch(message, /\/|user-data-dir|http/);
  });
});

test('a denied process table skips browsers, keeps the record and falls back to the plain stop', darwin, async t => {
  const s = scratch(t);
  const w = world(t);
  const { root, turn } = await turnIn(t, s, w);
  liveTree(w, profileIn(root));
  w.denied = true;
  let fallback = 0;
  await turn.stopLaunch(500, { descendants: true, endInput: () => {}, fallback: async () => { fallback++; } });
  assert.equal(fallback, 1);
  await turn.finish();
  assert.deepEqual(w.signals, []);
  assert.equal(records(s).length, 1);
  assert.match(w.reports.join('\n'), /process list unavailable/);
});

test('finish leaves attached and unverifiable look-alikes alone and keeps the record', darwin, async t => {
  const s = scratch(t);
  const w = world(t);
  const { root, turn } = await turnIn(t, s, w);
  w.add(600, 1, { name: 'node' });
  w.browser(601, 600, profileIn(root, 'browser-Attac1')); // attached to a live, unrelated parent
  const elsewhere = join(s.base, 'elsewhere');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(root, 'alias'));
  w.browser(602, 1, join(root, 'alias', 'browser-Alias1')); // a symlink alias
  w.browser(603, 1, profileIn(root, 'browser-Older1'), { start: w.startSeconds - 5 }); // older than the turn
  w.browser(604, 1, profileIn(root, 'browser-Other1'));
  w.executables.set(604, '/usr/local/bin/node'); // the executable is not a browser
  await turn.finish();
  assert.deepEqual(w.signals, []);
  assert.equal(records(s).length, 1);
});

function deadRecord(s, root, extra = {}) {
  mkdirSync(s.registry, { recursive: true, mode: 0o700 });
  const info = statSync(root, { bigint: true });
  const name = `${randomUUID()}.json`;
  const record = {
    version: 1, ownerPid: 99999901, startedAt: new Date(Date.now() - 60_000).toISOString(),
    taskRoot: root, dev: String(info.dev), ino: String(info.ino), ...extra,
  };
  writeFileSync(join(s.registry, name), JSON.stringify(record), { mode: 0o600 });
  return name;
}

test('recovery stops a dead turn\'s orphan with its folder kept or removed, then a repeat is a no-op', darwin, async t => {
  for (const keepRoot of [true, false]) {
    await t.test(keepRoot ? 'kept' : 'removed', async t => {
      const s = scratch(t);
      const w = world(t);
      const old = s.task();
      const profile = profileIn(old);
      const name = deadRecord(s, old);
      if (!keepRoot) rmSync(old, { recursive: true });
      w.browser(700, 1, profile);
      w.add(701, 700, { command: '/x/Chromium --type=renderer' });
      w.onSignal = (pid, signal) => { if (pid === 700 && signal === 'SIGTERM') w.at(100, () => { w.exit(701); w.exit(700); }); };
      const { turn } = await turnIn(t, s, w);
      assert.equal(w.sent(700, 'SIGTERM'), 1);
      assert.equal(w.sent(700, 'SIGKILL'), 0);
      assert.equal(existsSync(join(s.registry, name)), false);
      await turn.finish();
      const before = w.signals.length;
      const { turn: again } = await turnIn(t, s, w);
      await again.finish();
      assert.equal(w.signals.length, before);
      assert.deepEqual(records(s), []);
    });
  }
});

test('recovery never signals on uncertainty', darwin, async t => {
  const cases = {
    'owner alive (EPERM)': { owner: target => target === 99999901 ? 'EPERM' : undefined },
    'malformed record': { record: '{"version":1' },
    'extra field': { extra: { note: 'x' } },
    'wrong mode': { mode: 0o644 },
    'replaced folder': { replace: true },
    'attached browser': { ppid: 42 },
    // Not attributable to the dead turn: left alone, and the record drains because nothing of that turn is left.
    'browser older than the record': { start: -120, drained: true },
    'another user': { uid: uid + 1, drained: true },
    'denied process table': { denied: true },
    'live claim on the same folder': { claim: true },
    'pid in a guarded group': { pgid: process.pid, drained: true },
  };
  for (const [label, options] of Object.entries(cases)) {
    await t.test(label, async t => {
      const s = scratch(t);
      const w = world(t, { owner: options.owner });
      const old = s.task();
      const profile = profileIn(old);
      const name = deadRecord(s, old, options.extra);
      const path = join(s.registry, name);
      if (options.record) writeFileSync(path, options.record);
      if (options.mode) chmodSync(path, options.mode);
      if (options.replace) {
        rmSync(old, { recursive: true });
        mkdirSync(old, { mode: 0o700 });
        profileIn(old);
      }
      if (options.claim) {
        writeFileSync(join(s.registry, `${randomUUID()}.json`), JSON.stringify({
          ...JSON.parse(readFileSync(path, 'utf8')), ownerPid: process.pid,
        }), { mode: 0o600 });
      }
      w.add(42, 1, { name: 'node' });
      w.browser(700, options.ppid ?? 1, profile, {
        ...(options.start && { start: w.startSeconds + options.start }),
        ...(options.uid && { uid: options.uid }),
        ...(options.pgid && { pgid: options.pgid }),
      });
      const before = readFileSync(path, 'utf8');
      w.denied = options.denied ?? false;
      const { turn } = await turnIn(t, s, w);
      assert.deepEqual(w.signals, []);
      assert.ok(w.table.has(700));
      if (options.drained) assert.equal(existsSync(path), false);
      else assert.equal(readFileSync(path, 'utf8'), before, 'the record changed');
      w.denied = false;
      await turn.finish();
    });
  }
});

test('recovery reads at most 50 records per turn and leaves the rest for later turns', darwin, async t => {
  const s = scratch(t);
  const w = world(t);
  const removed = s.task();
  for (let index = 0; index < 60; index++) deadRecord(s, removed);
  rmSync(removed, { recursive: true });
  const { turn } = await turnIn(t, s, w);
  await turn.finish();
  // The turn's own record may sort among the first 50 names, so 10 or 11 dead records remain.
  assert.ok([10, 11].includes(records(s).length), String(records(s).length));
  const { turn: next } = await turnIn(t, s, w);
  await next.finish();
  assert.deepEqual(records(s), []);
  assert.deepEqual(w.signals, []);
});

// Closes disposable headless browsers that a Multica turn started, and recovers ones a hard-killed turn left behind.
//
// Ownership is proven, never guessed. A browser qualifies only as the same-uid main process of a known browser
// executable (kernel name and on-disk executable agree), with an exact headless flag, no helper type, and exactly
// one `--user-data-dir` that names a generated disposable profile strictly below this turn's private task folder.
// A live turn also needs the browser to descend from its provider; recovery needs a detached orphan (parent 1)
// that started inside the dead turn's lifetime window. Browsers are signalled by main pid only, after the
// identity is checked again, and never by process group. Uncertainty means no signal and no delete.
// macOS only: other platforms never register, so every path below stays inert there.
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, join, normalize } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { statePath } from '../state.js';
import { atomicJson, privateDirectory, readPrivate, withLock } from '../storage.js';
import { guarded, listProcesses, stopTree, type ProcessRow, type Protect } from './run-cleanup.js';

export type Executable = { path: string; dev: string; ino: string };
export type BrowserRecord = { version: 1; ownerPid: number; startedAt: string; taskRoot: string; dev: string; ino: string };
export type Candidate = { pid: number; ppid: number; start: number; name: string; command: string; profile: string; executable: Executable };
/** A browser being shut down: its helper pids at snapshot time and the launcher pids that may still close it. */
type Tracked = Candidate & { helpers: number[]; owners: number[] };
type TaskRoot = { root: string; dev: string; ino: string };

/** Process and clock observations. Tests replace them in-process with `setObservationsForTest`. */
export type Observations = {
  platform: NodeJS.Platform;
  uid: () => number | undefined;
  processes: () => Promise<ProcessRow[] | undefined>;
  executable: (pid: number) => Promise<Executable | undefined>;
  /** Undefined when delivered, else the error code. */
  signal: (target: number, name: NodeJS.Signals | 0) => string | undefined;
  stopTree: (pid: number, options: { descendants: boolean; protect: Protect }) => Promise<boolean>;
  now: () => number;
  monotonic: () => number;
  sleep: (ms: number) => Promise<void>;
  report: (message: string) => void;
};

const browserNames = new Set(['Google Chrome', 'Google Chrome for Testing', 'Chromium', 'ego lite']);
// The kernel keeps at most 16 characters of the executable's file name (MAXCOMLEN).
const kernelName = (name: string) => name.slice(0, 16);
const kernelNames = new Set([...browserNames].map(kernelName));
// Helper executables live in their own app bundles; Chrome's code-sign clone cleanup runs as one after the main exits.
const helperKernelNames = new Set([...browserNames].map(name => kernelName(`${name} Helper`)));
const profilePattern = /^(?:playwright_chromiumdev_profile|puppeteer_dev_chrome_profile|browser)-[A-Za-z0-9]{6}$/;
const inertPattern = /^inert-view-[A-Za-z0-9]{6}$/;
const taskPattern = /^multica-task-\d+$/;
const userTempPattern = /^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/;
const recordPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const headlessFlags = new Set(['--headless', '--headless=new', '--headless=old']);
const userDataFlag = '--user-data-dir';
export const timing = { graceMs: 15_000, termMs: 5_000, killMs: 1_000, pollMs: 50 };
const maxRecords = 50;
const maxRecordBytes = 1024;
const lockTimeoutMs = 2000;

const run = promisify(execFile);

/** The executable file a pid runs, from its first text mapping. Undefined when it cannot be proven. */
async function executableOf(pid: number): Promise<Executable | undefined> {
  try {
    const { stdout } = await run('/usr/sbin/lsof', ['-nP', '-w', '-a', '-p', String(pid), '-d', 'txt', '-Fn'], {
      env: { LC_ALL: 'C' }, timeout: 5000, maxBuffer: 1024 * 1024,
    });
    const path = stdout.split('\n').find(line => line.startsWith('n'))?.slice(1);
    if (!path?.startsWith('/')) return;
    const info = lstatSync(path, { bigint: true });
    if (!info.isFile()) return;
    return { path, dev: String(info.dev), ino: String(info.ino) };
  } catch {
    return undefined;
  }
}

const real: Observations = {
  platform: process.platform,
  uid: () => process.getuid?.(),
  processes: () => listProcesses({ details: true }),
  executable: executableOf,
  signal(target, name) {
    try {
      process.kill(target, name);
      return undefined;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code ?? 'unknown';
    }
  },
  stopTree: (pid, options) => stopTree(pid, options),
  now: () => Date.now(),
  monotonic: () => performance.now(),
  sleep: ms => delay(ms),
  // Fixed wording and counts only: no argv, paths, URLs or environment values.
  report: message => { process.stderr.write(`Switchboard browser cleanup: ${message}\n`); },
};
let observe: Observations = real;

/** Test-only: replaces observations in this process. Returns a restore function. */
export function setObservationsForTest(overrides: Partial<Observations>): () => void {
  const previous = observe;
  observe = { ...previous, ...overrides };
  return () => { observe = previous; };
}

/** Spells a macOS temp path the way realpath does: /tmp and /var are aliases of /private/tmp and /private/var. */
function canonicalSpelling(path: string): string {
  if (path === '/tmp' || path.startsWith('/tmp/')) return `/private${path}`;
  if (path.startsWith('/var/')) return `/private${path}`;
  return path;
}

/** The system temp folder a path lies in: /private/tmp or the per-user /private/var/folders/…/T. */
function tempBase(path: string): string | undefined {
  if (path.startsWith('/private/tmp/')) return '/private/tmp';
  const match = /^\/private\/var\/folders\/[^/]+\/[^/]+\/T(?=\/)/.exec(path);
  return match?.[0];
}

/** True for a normalized absolute `<temp>/…/multica-task-<digits>` path with no empty or dot segments. */
export function isTaskRootPath(path: string): boolean {
  const base = tempBase(path);
  if (!base || normalize(path) !== path || path.endsWith('/')) return false;
  const parts = path.slice(base.length + 1).split('/');
  return parts.every(part => part && part !== '.' && part !== '..') && taskPattern.test(parts.at(-1)!);
}

/**
 * Validates `TMPDIR` as this turn's private task folder: a real `multica-task-<digits>` directory with mode 0700,
 * owned by `uid`, inside a system temp folder, reached only through private directories this user owns.
 */
export function taskRootFrom(tmpdir: string | undefined, uid: number): TaskRoot | undefined {
  if (!tmpdir?.startsWith('/')) return;
  const trimmed = tmpdir.length > 1 && tmpdir.endsWith('/') ? tmpdir.slice(0, -1) : tmpdir;
  const root = canonicalSpelling(trimmed);
  if (!isTaskRootPath(root)) return;
  try {
    if (realpathSync(trimmed) !== root) return;
    const base = tempBase(root)!;
    const baseInfo = lstatSync(base);
    if (!baseInfo.isDirectory()) return;
    if (userTempPattern.test(base) && (baseInfo.uid !== uid || (baseInfo.mode & 0o077) !== 0)) return;
    if (base === '/private/tmp' && baseInfo.uid !== 0) return;
    const parts = root.slice(base.length + 1).split('/');
    let current = base;
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      const info = lstatSync(current, { bigint: true });
      if (!info.isDirectory() || info.uid !== BigInt(uid)) return;
      const mode = Number(info.mode & 0o777n);
      if (index === parts.length - 1 ? mode !== 0o700 : (mode & 0o077) !== 0) return;
      if (index === parts.length - 1) return { root, dev: String(info.dev), ino: String(info.ino) };
    }
  } catch { /* missing or unreadable */ }
  return undefined;
}

/**
 * The single `--user-data-dir` value of a headless browser main process, or undefined when the command line is
 * not exactly that: no or several headless flags, a helper `--type`, zero or several data-dir flags, flag text
 * inside another argument, or a value whose next word does not start a new argument (a path with spaces).
 */
export function profileArgument(command: string): string | undefined {
  const words = command.split(' ');
  if (words.filter(word => headlessFlags.has(word)).length !== 1) return;
  if (words.some(word => word.startsWith('--headless') && !headlessFlags.has(word))) return;
  if (words.some(word => word.startsWith('--type=') || word === '--type')) return;
  if (words.filter(word => word.includes(userDataFlag)).length !== 1) return;
  const index = words.findIndex(word => word.includes(userDataFlag));
  const word = words[index]!;
  let value: string | undefined;
  let next: string | undefined;
  if (word === userDataFlag) {
    value = words[index + 1];
    next = words[index + 2];
  } else if (word.startsWith(`${userDataFlag}=`)) {
    value = word.slice(userDataFlag.length + 1);
    next = words[index + 1];
  } else {
    return;
  }
  if (!value?.startsWith('/')) return;
  if (next !== undefined && !next.startsWith('-') && !/^[a-z][a-z0-9+.-]*:/i.test(next)) return;
  return value;
}

/** The canonical profile path when `value` names a generated disposable profile strictly below `root`. */
export function disposableProfile(value: string, root: string): string | undefined {
  const path = canonicalSpelling(value);
  if (normalize(path) !== path || path.endsWith('/') || !path.startsWith(`${root}/`)) return;
  const parts = path.slice(root.length + 1).split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return;
  const last = parts.at(-1)!;
  if (profilePattern.test(last)) return path;
  if (last === 'profile' && parts.length >= 2 && inertPattern.test(parts.at(-2)!)) return path;
  return undefined;
}

/** True when every folder from `root` down to `profile` is a real directory owned by `uid` (no symlink alias). */
function profileOnDisk(profile: string, root: string, uid: number): boolean {
  try {
    let current = root;
    for (const part of profile.slice(root.length + 1).split('/')) {
      current = join(current, part);
      const info = lstatSync(current);
      if (!info.isDirectory() || info.uid !== uid) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Every process running a known browser or browser helper executable, by kernel name, plus all of their descendants. */
export function browserFamily(rows: ProcessRow[]): Set<number> {
  const ids = new Set(rows.filter(row => row.name !== undefined
    && (kernelNames.has(row.name) || helperKernelNames.has(row.name))).map(row => row.pid));
  return new Set([...ids, ...descendants(rows, ids)]);
}

function descendants(rows: ProcessRow[], roots: Iterable<number>): number[] {
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    if (row.pid === row.ppid) continue;
    children.set(row.ppid, [...children.get(row.ppid) ?? [], row]);
  }
  const seen = new Set(roots);
  const found: number[] = [];
  const queue = [...seen];
  while (queue.length) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      found.push(child.pid);
      queue.push(child.pid);
    }
  }
  return found;
}

/** `pid`'s ancestors below launchd. */
function ancestors(rows: ProcessRow[], pid: number): number[] {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const found: number[] = [];
  let row = byPid.get(byPid.get(pid)?.ppid ?? 0);
  for (let steps = 0; row && row.pid > 1 && steps < 64; steps++) {
    found.push(row.pid);
    row = byPid.get(row.ppid);
  }
  return found;
}

/** The pids from `pid`'s parent up to, but not including, `ancestor`. Undefined when `ancestor` is not above `pid`. */
function chainTo(rows: ProcessRow[], pid: number, ancestor: number): number[] | undefined {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const chain: number[] = [];
  let row = byPid.get(pid);
  for (let steps = 0; row && steps < 64; steps++) {
    if (row.ppid === ancestor) return chain;
    if (row.ppid <= 1) return undefined;
    chain.push(row.ppid);
    row = byPid.get(row.ppid);
  }
  return undefined;
}

/** Rows whose command line and kernel name make them candidate browser mains with a disposable profile under `root`. */
export function candidateRows(rows: ProcessRow[], root: string, uid: number): (ProcessRow & { profile: string; start: number; name: string })[] {
  const protectedIds = guarded(rows);
  const found = [];
  for (const row of rows) {
    if (row.uid !== uid || row.start === undefined || row.name === undefined || !kernelNames.has(row.name)) continue;
    if (protectedIds.has(row.pid) || protectedIds.has(row.pgid)) continue;
    const value = profileArgument(row.command);
    const profile = value && disposableProfile(value, root);
    if (profile) found.push({ ...row, profile, start: row.start, name: row.name });
  }
  return found;
}

/** Proves each row's executable: a regular file with a browser name that matches the kernel's name for the process. */
async function withIdentity(rows: ReturnType<typeof candidateRows>): Promise<Candidate[]> {
  const found: Candidate[] = [];
  for (const row of rows) {
    const executable = await observe.executable(row.pid);
    const name = executable && basename(executable.path);
    if (!executable || !name || !browserNames.has(name) || kernelName(name) !== row.name) continue;
    found.push({
      pid: row.pid, ppid: row.ppid, start: row.start, name: row.name, command: row.command, profile: row.profile, executable,
    });
  }
  return found;
}

function same(a: Executable, b: Executable): boolean {
  return a.path === b.path && a.dev === b.dev && a.ino === b.ino;
}

/** Fresh check that `pid` is still the same proven disposable browser: uid, start, name, profile and executable. */
async function unchanged(candidate: Candidate, root: string, uid: number): Promise<boolean> {
  const rows = await observe.processes();
  const row = rows?.find(entry => entry.pid === candidate.pid);
  if (!rows || !row) return false;
  const [match] = candidateRows([row, ...rows.filter(entry => entry.pid !== row.pid)], root, uid)
    .filter(entry => entry.pid === candidate.pid);
  if (!match || match.start !== candidate.start || match.name !== candidate.name || match.profile !== candidate.profile) return false;
  const executable = await observe.executable(candidate.pid);
  return executable !== undefined && same(executable, candidate.executable);
}

function gone(pid: number): boolean {
  return observe.signal(pid, 0) !== undefined;
}

const settled = (entry: Tracked) => gone(entry.pid) && entry.helpers.every(gone);
const abandoned = (entry: Tracked) => !gone(entry.pid) && entry.owners.every(gone);

/**
 * Waits up to `ms` for tracked browsers to close. Ends early once every main has exited with its helpers, or
 * the only ones left are detached survivors whose launchers are gone. Returns the mains still running.
 */
async function drain(tracked: Tracked[], ms: number): Promise<Tracked[]> {
  const deadline = observe.monotonic() + ms;
  while (!tracked.every(entry => settled(entry) || abandoned(entry)) && observe.monotonic() < deadline) {
    await observe.sleep(timing.pollMs);
  }
  return tracked.filter(entry => !gone(entry.pid));
}

/** SIGKILL for each main that is still the same disposable browser. Returns how many remain or changed. */
async function kill(tracked: Tracked[], root: string, uid: number): Promise<number> {
  let unresolved = 0;
  const killed: Tracked[] = [];
  for (const entry of tracked) {
    if (gone(entry.pid)) continue;
    if (await unchanged(entry, root, uid)) {
      observe.signal(entry.pid, 'SIGKILL');
      killed.push(entry);
    } else if (!gone(entry.pid)) {
      unresolved++;
    }
  }
  const deadline = observe.monotonic() + timing.killMs;
  while (killed.some(entry => !gone(entry.pid)) && observe.monotonic() < deadline) await observe.sleep(timing.pollMs);
  return unresolved + killed.filter(entry => !gone(entry.pid)).length;
}

/**
 * SIGTERM to each main that is still the same disposable browser, up to 5 s for it and its helpers to exit,
 * then SIGKILL only an unchanged survivor. Returns how many did not exit or could not be proven unchanged.
 */
async function terminate(tracked: Tracked[], root: string, uid: number): Promise<number> {
  const signalled: Tracked[] = [];
  let unresolved = 0;
  for (const entry of tracked) {
    if (gone(entry.pid)) continue;
    if (await unchanged(entry, root, uid)) {
      observe.signal(entry.pid, 'SIGTERM');
      signalled.push(entry);
    } else if (!gone(entry.pid)) {
      unresolved++;
    }
  }
  return unresolved + await escalate(signalled, root, uid);
}

/** After SIGTERM: up to 5 s for mains and helpers to exit, then SIGKILL for unchanged survivors. */
async function escalate(signalled: Tracked[], root: string, uid: number): Promise<number> {
  if (!signalled.length) return 0;
  const deadline = observe.monotonic() + timing.termMs;
  while (!signalled.every(settled) && observe.monotonic() < deadline) await observe.sleep(timing.pollMs);
  return kill(signalled, root, uid);
}

function track(rows: ProcessRow[], candidates: Candidate[], owners: (candidate: Candidate) => number[] = () => []): Tracked[] {
  return candidates.map(candidate => ({ ...candidate, helpers: descendants(rows, [candidate.pid]), owners: owners(candidate) }));
}

function readRecord(directory: string, name: string): BrowserRecord | undefined {
  try {
    const text = readPrivate(join(directory, name), { readOnly: true, maxBytes: maxRecordBytes, requireMode: true });
    if (text === undefined) return;
    const value = JSON.parse(text) as Record<string, unknown>;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const keys = Object.keys(value).sort().join(',');
    if (keys !== 'dev,ino,ownerPid,startedAt,taskRoot,version' || value.version !== 1) return;
    const { ownerPid, startedAt, taskRoot, dev, ino } = value;
    if (typeof ownerPid !== 'number' || !Number.isSafeInteger(ownerPid) || ownerPid <= 1) return;
    if (typeof startedAt !== 'string' || !Number.isFinite(Date.parse(startedAt)) || new Date(startedAt).toISOString() !== startedAt) return;
    if (typeof taskRoot !== 'string' || !isTaskRootPath(taskRoot)) return;
    if (typeof dev !== 'string' || !/^\d+$/.test(dev) || typeof ino !== 'string' || !/^[1-9]\d*$/.test(ino)) return;
    return value as BrowserRecord;
  } catch {
    return undefined;
  }
}

type Entry = { name: string; record: BrowserRecord };

/** Up to 50 well-formed records. Malformed ones are skipped and left untouched. */
function readRecords(directory: string): Entry[] {
  const names = readdirSync(directory).filter(name => recordPattern.test(name)).sort().slice(0, maxRecords);
  return names.flatMap(name => {
    const record = readRecord(directory, name);
    return record ? [{ name, record }] : [];
  });
}

/** Only ESRCH proves the owner is gone. EPERM or anything else counts as alive. */
function ownerDead(pid: number): boolean {
  return pid !== process.pid && observe.signal(pid, 0) === 'ESRCH';
}

function sameRoot(record: BrowserRecord, root: TaskRoot): boolean {
  return record.taskRoot === root.root || (record.dev === root.dev && record.ino === root.ino);
}

function registryDirectory(uid: number): string | undefined {
  const directory = statePath('browser-runs');
  privateDirectory(directory);
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) return;
  return directory;
}

function isoSeconds(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

export class BrowserTurn {
  #pending = new Set<Promise<void>>();
  #retain = false;
  readonly startSeconds: number;

  constructor(
    readonly directory: string, readonly recordName: string, readonly record: BrowserRecord,
    readonly uid: number,
  ) {
    this.startSeconds = isoSeconds(record.startedAt);
  }

  get root(): string { return this.record.taskRoot; }

  /** Keeps browsers and their process families out of blanket signals for the rest of this turn. */
  readonly protect: Protect = rows => browserFamily(rows);

  /**
   * Shuts a provider down while it still owns its browsers. The caller's `fallback` is the plain stop used
   * when the process table cannot be read. Never throws.
   */
  stopLaunch(leader: number, options: { descendants: boolean; endInput: () => void; fallback: () => Promise<void> }): Promise<void> {
    const task = this.#stopLaunch(leader, options).catch(async () => {
      this.#retain = true;
      observe.report('cleanup failed; recovery state kept');
      await options.fallback().catch(() => {});
    });
    this.#pending.add(task);
    void task.finally(() => this.#pending.delete(task));
    return task;
  }

  async #stopLaunch(leader: number, { descendants: below, endInput, fallback }:
    { descendants: boolean; endInput: () => void; fallback: () => Promise<void> }): Promise<void> {
    const rows = await observe.processes();
    if (!rows) {
      this.#retain = true;
      observe.report('process list unavailable; browsers were not inspected');
      await fallback();
      return;
    }
    // Snapshot ownership before any signal, so reparenting during the wait cannot erase it.
    const { verified } = await this.#candidates(rows, true);
    const owned = verified.filter(candidate => chainTo(rows, candidate.pid, leader) !== undefined);
    const generic = async (protect: Protect) => {
      if (!(await observe.stopTree(leader, { descendants: below, protect }))) await fallback();
    };
    if (!owned.length) {
      // A launcher left behind by a provider that already exited may still be closing this turn's browser.
      const launchers = new Set(verified.flatMap(candidate => ancestors(rows, candidate.pid)));
      await generic(current => new Set([...this.protect(current), ...launchers]));
      return;
    }
    // The launcher chain between the provider and each browser; the provider itself when it launched directly.
    const owners = (candidate: Candidate) => {
      const chain = chainTo(rows, candidate.pid, leader) ?? [];
      return chain.length ? chain : [leader];
    };
    const tracked = track(rows, owned, owners);
    const launchers = new Set(tracked.flatMap(entry => entry.owners));
    const held = new Set([...tracked.flatMap(entry => [entry.pid, ...entry.helpers]), ...launchers]);
    const launcherRows = rows.filter(row => launchers.has(row.pid));
    // Closing the provider's input lets the owning launcher close its browser over its own transport.
    endInput();
    const others = generic(current => new Set([...this.protect(current), ...held]));
    const deadline = observe.monotonic() + timing.graceMs;
    const survivors = await drain(tracked, timing.graceMs);
    await others;
    if (survivors.length) await this.#settle(survivors);
    await this.#stopLaunchers(launcherRows, deadline);
    await generic(this.protect);
  }

  /** This turn's disposable browsers in `rows`, split into proven ones and look-alikes that failed a disk check. */
  async #candidates(rows: ProcessRow[], onDisk: boolean): Promise<{ verified: Candidate[]; uncertain: number }> {
    const found = (await withIdentity(candidateRows(rows, this.root, this.uid)))
      .filter(candidate => candidate.start >= this.startSeconds);
    const verified = onDisk ? found.filter(candidate => profileOnDisk(candidate.profile, this.root, this.uid)) : found;
    return { verified, uncertain: found.length - verified.length };
  }

  async #settle(survivors: Tracked[]): Promise<void> {
    const left = await terminate(survivors, this.root, this.uid);
    if (left) {
      this.#retain = true;
      observe.report(`${left} browser process(es) did not exit; recovery state kept`);
    }
  }

  /**
   * Launchers held during the drain may finish their own cleanup until the grace deadline. Any still running
   * then get the normal stop, by exact pid, start and command.
   */
  async #stopLaunchers(launchers: ProcessRow[], deadline: number): Promise<void> {
    while (launchers.some(row => !gone(row.pid)) && observe.monotonic() < deadline) await observe.sleep(timing.pollMs);
    if (launchers.every(row => gone(row.pid))) return;
    const rows = await observe.processes();
    if (!rows) return;
    const keep = new Set([...this.protect(rows), ...guarded(rows)]);
    const alive = launchers.filter(launcher => {
      const row = rows.find(entry => entry.pid === launcher.pid);
      return row && row.uid === launcher.uid && row.start === launcher.start && row.command === launcher.command && !keep.has(row.pid);
    });
    for (const row of alive) observe.signal(row.pid, 'SIGTERM');
    const stopBy = observe.monotonic() + 250;
    while (alive.some(row => !gone(row.pid)) && observe.monotonic() < stopBy) await observe.sleep(25);
    for (const row of alive) if (!gone(row.pid)) observe.signal(row.pid, 'SIGKILL');
  }

  /**
   * Ends the turn: waits for provider stops, lets this turn's browsers drain, stops confirmed detached
   * survivors, and clears the record only when nothing is left. Never throws.
   */
  async finish(): Promise<void> {
    try {
      await Promise.allSettled([...this.#pending]);
      const rows = await observe.processes();
      if (!rows) {
        observe.report('process list unavailable; recovery state kept');
        return;
      }
      const { verified, uncertain } = await this.#candidates(rows, true);
      if (uncertain) {
        this.#retain = true;
        observe.report(`${uncertain} browser process(es) could not be verified; recovery state kept`);
      }
      // A browser whose parent is launchd has no launcher left to close it. Others get the grace to drain.
      const mine = track(rows, verified, candidate => candidate.ppid === 1 ? [] : [candidate.ppid]);
      const survivors = await drain(mine, timing.graceMs);
      if (survivors.length) {
        const after = await observe.processes();
        const detached = survivors.filter(entry => after?.find(row => row.pid === entry.pid)?.ppid === 1);
        const attached = survivors.length - detached.length;
        if (attached) {
          this.#retain = true;
          observe.report(`${attached} browser process(es) still have a parent; recovery state kept`);
        }
        await this.#settle(detached);
      }
      if (this.#retain) return;
      await withLock(join(this.directory, 'registry'), () => {
        unlinkSync(join(this.directory, this.recordName));
      }, { timeoutMs: lockTimeoutMs });
    } catch {
      observe.report('cleanup failed; recovery state kept');
    }
  }

  /** Recovers browsers left by dead turns. Bounded: one TERM round, up to 5 s, one KILL round. Never throws. */
  async recover(): Promise<void> {
    try {
      const lock = join(this.directory, 'registry');
      const current: TaskRoot = { root: this.root, dev: this.record.dev, ino: this.record.ino };
      const recoveryStart = Math.floor(observe.now() / 1000);
      // Records whose owner is proven dead, whose root is not this turn's and that no live record claims.
      const eligible = (entries: Entry[]) => {
        const live = entries.filter(entry => !ownerDead(entry.record.ownerPid));
        return entries.filter(entry => entry.name !== this.recordName && ownerDead(entry.record.ownerPid)
          && !sameRoot(entry.record, current) && !live.some(other => sameRoot(entry.record, rootOf(other.record))));
      };
      const plan = await withLock(lock, () => eligible(readRecords(this.directory)), { timeoutMs: lockTimeoutMs });
      if (!plan.length) return;
      const rows = await observe.processes();
      if (!rows) {
        observe.report('process list unavailable; recovery postponed');
        return;
      }
      const work: { entry: Entry; tracked: Tracked[]; left: number }[] = [];
      for (const entry of plan) {
        const { record } = entry;
        const state = rootState(record, this.uid);
        if (state === 'replaced') continue;
        const recordStart = isoSeconds(record.startedAt);
        const found = (await withIdentity(candidateRows(rows, record.taskRoot, this.uid)))
          .filter(candidate => candidate.start >= recordStart && candidate.start <= recoveryStart);
        // A present root must hold each profile as real directories; a removed one leaves only the path to match.
        const orphans = found.filter(candidate => candidate.ppid === 1
          && (state === 'gone' || profileOnDisk(candidate.profile, record.taskRoot, this.uid)));
        work.push({ entry, tracked: track(rows, orphans), left: found.length - orphans.length });
      }
      // Recheck under the lock that each record is unchanged and still unclaimed, then signal.
      const confirmed = await withLock(lock, async () => {
        const ready = new Set(eligible(readRecords(this.directory)).map(entry => JSON.stringify(entry)));
        const signalled: typeof work = [];
        for (const item of work) {
          if (!ready.has(JSON.stringify(item.entry)) || rootState(item.entry.record, this.uid) === 'replaced') continue;
          const sent: Tracked[] = [];
          for (const entry of item.tracked) {
            if (gone(entry.pid)) continue;
            if (await unchanged(entry, item.entry.record.taskRoot, this.uid)) {
              observe.signal(entry.pid, 'SIGTERM');
              sent.push(entry);
            } else if (!gone(entry.pid)) {
              item.left++;
            }
          }
          signalled.push({ ...item, tracked: sent });
        }
        return signalled;
      }, { timeoutMs: lockTimeoutMs });
      const all = confirmed.flatMap(item => item.tracked);
      const deadline = observe.monotonic() + timing.termMs;
      while (!all.every(settled) && observe.monotonic() < deadline) await observe.sleep(timing.pollMs);
      for (const item of confirmed) item.left += await kill(item.tracked, item.entry.record.taskRoot, this.uid);
      const clear = confirmed.filter(item => !item.left);
      if (clear.length < confirmed.length) observe.report('some browsers from an interrupted turn remain; recovery state kept');
      if (!clear.length) return;
      await withLock(lock, () => {
        for (const item of clear) {
          const now = readRecord(this.directory, item.entry.name);
          if (now && JSON.stringify(now) === JSON.stringify(item.entry.record)) unlinkSync(join(this.directory, item.entry.name));
        }
      }, { timeoutMs: lockTimeoutMs });
    } catch {
      observe.report('recovery failed; recovery state kept');
    }
  }
}

function rootOf(record: BrowserRecord): TaskRoot {
  return { root: record.taskRoot, dev: record.dev, ino: record.ino };
}

/** 'present' when the recorded folder is still the same directory, 'gone' when it no longer exists, else 'replaced'. */
function rootState(record: BrowserRecord, uid: number): 'present' | 'gone' | 'replaced' {
  try {
    const info = lstatSync(record.taskRoot, { bigint: true });
    const match = info.isDirectory() && info.uid === BigInt(uid) && String(info.dev) === record.dev && String(info.ino) === record.ino;
    return match ? 'present' : 'replaced';
  } catch (error) {
    // Anything but a clear ENOENT (EACCES, ELOOP, …) is uncertain and handled like a replaced folder.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'replaced';
  }
}

const storage = new AsyncLocalStorage<BrowserTurn>();

/** The browser turn the current async call chain runs in, if any. */
export function currentBrowserTurn(): BrowserTurn | undefined {
  return storage.getStore();
}

/** Blanket-signal protection for the current turn, or undefined outside one. */
export function browserProtection(): Protect | undefined {
  return storage.getStore()?.protect;
}

export function runInBrowserTurn<T>(turn: BrowserTurn | undefined, work: () => Promise<T>): Promise<T> {
  return turn ? storage.run(turn, work) : work();
}

/**
 * Registers this shim's turn and recovers what dead turns left behind. Undefined (no browser handling at all)
 * off macOS, without a valid Multica task id or private task folder, for a nested shim whose root a live turn
 * already holds, or when registration fails. Never throws.
 */
export async function beginBrowserTurn(taskId: string | undefined): Promise<BrowserTurn | undefined> {
  try {
    if (observe.platform !== 'darwin' || !taskId || !uuidPattern.test(taskId)) return;
    const uid = observe.uid();
    if (uid === undefined) return;
    const root = taskRootFrom(process.env.TMPDIR, uid);
    if (!root) return;
    const directory = registryDirectory(uid);
    if (!directory) return;
    const record: BrowserRecord = {
      version: 1, ownerPid: process.pid, startedAt: new Date(observe.now()).toISOString(),
      taskRoot: root.root, dev: root.dev, ino: root.ino,
    };
    const name = `${randomUUID()}.json`;
    const registered = await withLock(join(directory, 'registry'), () => {
      const held = readRecords(directory).some(entry => sameRoot(entry.record, root) && !ownerDead(entry.record.ownerPid));
      if (held) return false;
      atomicJson(join(directory, name), record);
      return true;
    }, { timeoutMs: lockTimeoutMs });
    if (!registered) return;
    const turn = new BrowserTurn(directory, name, record, uid);
    await turn.recover();
    return turn;
  } catch {
    observe.report('registration failed; browser cleanup is off for this turn');
    return undefined;
  }
}

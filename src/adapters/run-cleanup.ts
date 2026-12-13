// Stops the helper processes a Codex app-server session leaves behind and removes its run folder.
// Signals go only to process groups below this run's app-server, or to own-uid processes whose
// command line names this run's exact folder. Never by process name.
// Known limit: if the app-server exits before Switchboard stops it, a helper it started in its own
// session is reparented and names no run folder, so nothing here can identify it.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, readFile, readdir, rm, unlink } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { statePath } from '../state.js';
import { atomicJson, privateDirectory } from '../storage.js';

/** `start` (epoch seconds) and `name` (the kernel's process name) are set only when details were requested. */
export type ProcessRow = { pid: number; ppid: number; pgid: number; uid: number; command: string; start?: number; name?: string };
/** Ids that must not be signalled. A group with such a member gets per-process signals for its other members. */
export type Protect = (rows: ProcessRow[]) => Set<number>;
export type CodexRunEntry = { version: 1; root: string; pid: number; createdAt: string };

const execute = promisify(execFile);
const psPaths = ['/bin/ps', '/usr/bin/ps'];
const rowPattern = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s(.*)$/;
const runFolderPattern = /^switchboard-codex-[A-Za-z0-9]{6}$/;
const maxSweepEntries = 50;
const detailPattern = /^\s*(\d+)\s+\w{3} (\w{3})\s+(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})\s+(.*)$/;
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Kernel start time and process name by pid. The name comes from the executable file, not argv, so argv0 cannot fake it. */
async function processDetails(): Promise<Map<number, { start: number; name: string }> | undefined> {
  for (const ps of psPaths) {
    try {
      const { stdout } = await execute(ps, ['-A', '-o', 'pid=,lstart=,ucomm='], {
        env: { LC_ALL: 'C', TZ: 'UTC' }, timeout: 5000, maxBuffer: 16 * 1024 * 1024,
      });
      const details = new Map<number, { start: number; name: string }>();
      for (const line of stdout.split('\n')) {
        const match = detailPattern.exec(line);
        const month = months.indexOf(match?.[2] ?? '');
        if (!match || month === -1) continue;
        const [, pid, , day, hours, minutes, seconds, year, name] = match;
        const start = Date.UTC(Number(year), month, Number(day), Number(hours), Number(minutes), Number(seconds)) / 1000;
        details.set(Number(pid), { start, name: name!.trimEnd() });
      }
      return details;
    } catch { /* try the next location */ }
  }
  return undefined;
}

export async function listProcesses({ details = false } = {}): Promise<ProcessRow[] | undefined> {
  if (process.platform === 'win32') return undefined;
  const rows = await processRows();
  if (!rows || !details) return rows;
  const extra = await processDetails();
  if (!extra) return undefined;
  for (const row of rows) Object.assign(row, extra.get(row.pid));
  return rows;
}

async function processRows(): Promise<ProcessRow[] | undefined> {
  for (const ps of psPaths) {
    try {
      const { stdout } = await execute(ps, ['-A', '-ww', '-o', 'pid=,ppid=,pgid=,uid=,command='], {
        env: { LC_ALL: 'C' }, timeout: 5000, maxBuffer: 16 * 1024 * 1024,
      });
      const rows: ProcessRow[] = [];
      for (const line of stdout.split('\n')) {
        const match = rowPattern.exec(line);
        if (!match) continue;
        rows.push({
          pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), uid: Number(match[4]), command: match[5]!,
        });
      }
      return rows;
    } catch { /* try the next location */ }
  }
  return undefined;
}

/** Ids that must never be signalled as a pid or a process group: Switchboard, everything above it, and their groups. */
export function guarded(rows: ProcessRow[]): Set<number> {
  const ids = new Set<number>([0, 1, process.pid]);
  const byPid = new Map(rows.map(row => [row.pid, row]));
  let row = byPid.get(process.pid);
  for (let steps = 0; row && steps < 64; steps++) {
    ids.add(row.pid);
    ids.add(row.pgid);
    row = byPid.get(row.ppid);
  }
  return ids;
}

export function descendantGroups(rows: ProcessRow[], rootPid: number): number[] {
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    if (row.pid === row.ppid) continue;
    const list = children.get(row.ppid) ?? [];
    list.push(row);
    children.set(row.ppid, list);
  }
  const protectedIds = guarded(rows);
  const groups = new Set<number>();
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      queue.push(child.pid);
      if (!protectedIds.has(child.pgid)) groups.add(child.pgid);
    }
  }
  return [...groups];
}

/** True when `command` names `root` itself or a path below it, not a sibling such as `<root>-other`. */
export function referencesPath(command: string, root: string): boolean {
  for (let index = command.indexOf(root); index !== -1; index = command.indexOf(root, index + 1)) {
    const next = command[index + root.length];
    if (next === undefined || next === '/' || /\s/.test(next)) return true;
  }
  return false;
}

/** Sends `name` and reports whether it was delivered. ESRCH (gone) and EPERM (not ours) count as nothing to stop. */
function signal(target: number, name: NodeJS.Signals | 0): boolean {
  try {
    process.kill(target, name);
    return true;
  } catch {
    return false;
  }
}

/**
 * Signal targets for `groups`: a negative group id, or the positive pids of a group's other members
 * when the group holds a kept process (a mixed group). Never a guarded id.
 */
export function stopTargets(rows: ProcessRow[], groups: number[], keep: Set<number>): number[] {
  const protectedIds = guarded(rows);
  const targets: number[] = [];
  for (const group of groups) {
    if (protectedIds.has(group)) continue;
    const members = rows.filter(row => row.pgid === group);
    if (!members.some(row => keep.has(row.pid))) {
      targets.push(-group);
      continue;
    }
    for (const row of members) {
      if (!keep.has(row.pid) && !protectedIds.has(row.pid)) targets.push(row.pid);
    }
  }
  return targets;
}

/**
 * Stops `pid`'s group, and with `descendants` every group below it, within the 250 ms grace.
 * `protect` keeps processes out of every signal. False when the process table could not be read.
 */
export async function stopTree(pid: number, { descendants = true, protect }: { descendants?: boolean; protect?: Protect } = {}): Promise<boolean> {
  const rows = await listProcesses({ details: protect !== undefined });
  if (!rows) return false;
  const groups = [...new Set([pid, ...(descendants ? descendantGroups(rows, pid) : [])])];
  const targets = stopTargets(rows, groups, protect?.(rows) ?? new Set());
  for (const target of targets) signal(target, 'SIGTERM');
  let alive = targets;
  for (let elapsed = 0; alive.length && elapsed < 250; elapsed += 25) {
    await delay(25);
    alive = alive.filter(target => signal(target, 0));
  }
  for (const target of alive) signal(target, 'SIGKILL');
  return true;
}

/** Stops the app-server's group and every group below it. False when the process table could not be read. */
export function stopRunTree(pid: number, protect?: Protect): Promise<boolean> {
  return stopTree(pid, { protect });
}

/**
 * Stops own-uid processes whose command line names `root`, such as Codex's managed daemon. Never throws.
 * Processes in `protect` are never signalled, and a group holding one is not signalled as a group.
 */
export async function reapFolder(root: string, protect?: Protect): Promise<void> {
  try {
    const uid = process.getuid?.();
    if (uid === undefined) return;
    for (let round = 0; round < 3; round++) {
      const rows = await listProcesses({ details: protect !== undefined });
      if (!rows) return;
      const protectedIds = guarded(rows);
      const keep = protect?.(rows) ?? new Set<number>();
      const mixed = new Set(rows.filter(row => keep.has(row.pid)).map(row => row.pgid));
      const targets = rows.filter(row => row.uid === uid && referencesPath(row.command, root)
        && !protectedIds.has(row.pid) && !keep.has(row.pid));
      if (!targets.length) return;
      for (const row of targets) {
        const group = row.pgid === row.pid && !protectedIds.has(row.pgid) && !mixed.has(row.pgid);
        signal(group ? -row.pgid : row.pid, 'SIGTERM');
      }
      let alive = targets;
      for (let elapsed = 0; alive.length && elapsed < 1000; elapsed += 50) {
        await delay(50);
        alive = alive.filter(row => signal(row.pid, 0));
      }
      for (const row of alive) signal(row.pid, 'SIGKILL');
    }
  } catch { /* cleanup is best effort */ }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

export async function removeRunFolder(root: string, protect?: Protect): Promise<void> {
  await reapFolder(root, protect);
  await rm(root, { recursive: true, force: true }).catch(() => {});
  // A helper that was mid-write can recreate the folder once.
  if (await exists(root)) {
    await reapFolder(root, protect);
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

function registryPath(): string {
  return statePath('codex-runs');
}

/** Records the run folder so a later Codex start can clean it if this process is hard-killed. */
export async function registerRun(root: string): Promise<() => Promise<void>> {
  try {
    const directory = registryPath();
    privateDirectory(directory);
    const path = join(directory, `${randomUUID()}.json`);
    const entry: CodexRunEntry = { version: 1, root, pid: process.pid, createdAt: new Date().toISOString() };
    atomicJson(path, entry);
    // ENOENT means a sweep already took it; any other failure leaves the entry for a sweep after this process exits.
    return () => unlink(path).catch(() => {});
  } catch {
    return async () => {};
  }
}

function runEntry(value: unknown): CodexRunEntry | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const entry = value as Record<string, unknown>;
  if (entry.version !== 1 || typeof entry.root !== 'string' || typeof entry.createdAt !== 'string') return undefined;
  if (typeof entry.pid !== 'number' || !Number.isSafeInteger(entry.pid) || entry.pid <= 1) return undefined;
  return entry as CodexRunEntry;
}

function ownerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Cleans run folders and helpers left by Switchboard processes that died without cleaning up. Never throws. */
export async function sweepDeadRuns(protect?: Protect): Promise<void> {
  try {
    const directory = registryPath();
    let names: string[];
    try {
      names = await readdir(directory);
    } catch {
      return;
    }
    for (const name of names.filter(name => name.endsWith('.json')).slice(0, maxSweepEntries)) {
      const path = join(directory, name);
      const forget = () => unlink(path).catch(() => {});
      let entry: CodexRunEntry | undefined;
      try {
        entry = runEntry(JSON.parse(await readFile(path, 'utf8')));
      } catch { /* unreadable or unparseable */ }
      if (!entry) {
        await forget();
        continue;
      }
      if (entry.pid === process.pid || ownerAlive(entry.pid)) continue;
      const { root } = entry;
      if (!isAbsolute(root) || !runFolderPattern.test(basename(root))) {
        await forget();
        continue;
      }
      try {
        const info = await lstat(root);
        if (info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid?.()) await removeRunFolder(root, protect);
      } catch (error) {
        // A daemon can outlive its deleted folder.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') await reapFolder(root, protect);
      }
      await forget();
    }
  } catch { /* cleanup is best effort */ }
}

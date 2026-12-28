import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, readFile, readdir, readlink } from 'node:fs/promises';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { childPath, gitMarkerRoot, resolveExecutable, trustedDirs } from './executables.js';
import type { RouteLog } from './state.js';

const execute = promisify(execFile);
const gitTimeout = 5000;
const hashBudget = 64 * 1024 * 1024;
export type Repo = { cwd: string; head: string; status: string; fingerprint?: string; unknown?: true };

type GitResult =
  | { status: 'ok'; stdout: string }
  | { status: 'exit'; code: number; stdout: string }
  | { status: 'error' };

// `checkout` is the job directory and has no default: a nested repository is read from its own directory,
// and its Git child must still be kept away from the job's own executables.
async function git(cwd: string, args: string[], checkout: string, sink?: (chunk: Buffer) => void): Promise<GitResult> {
  const gitBin = resolveExecutable('git', checkout);
  if (!gitBin || (cwd !== checkout && !resolveExecutable(gitBin, cwd))) return { status: 'error' };
  try {
    const { HOME, USER, PATH, LANG } = process.env;
    const path = cwd === checkout ? PATH : trustedDirs(PATH, checkout).join(delimiter);
    const options = { cwd, env: { HOME, USER, PATH: childPath(path, cwd), LANG } };
    const gitArgs = ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args];
    if (sink) {
      // Stream stdout so large output is never buffered, capped or copied into the handoff note.
      const child = spawn(gitBin, gitArgs, {
        ...options, signal: AbortSignal.timeout(gitTimeout), killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'],
      });
      child.stdout.on('data', sink);
      return await new Promise(resolve => {
        child.once('error', () => resolve({ status: 'error' }));
        child.once('close', code => resolve(code === 0 ? { status: 'ok', stdout: '' } : { status: 'error' }));
      });
    }
    const { stdout } = await execute(gitBin, gitArgs, {
      ...options, timeout: gitTimeout, maxBuffer: 1024 * 1024,
    });
    return { status: 'ok', stdout: stdout.trimEnd() };
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string; killed?: boolean; signal?: NodeJS.Signals | null };
    if (typeof err.code === 'number' && !err.killed && !err.signal) {
      return { status: 'exit', code: err.code, stdout: typeof err.stdout === 'string' ? err.stdout : '' };
    }
    return { status: 'error' };
  }
}

async function gitHash(cwd: string, args: string[], checkout: string): Promise<string> {
  const hash = createHash('sha256');
  return (await git(cwd, args, checkout, chunk => hash.update(chunk))).status === 'ok' ? hash.digest('hex') : '';
}

// Untracked files have no index entry to diff against, and `git status` prints the same line for a file
// or a whole directory whatever is in it. Hash what is on disk so an edit to any of them is seen.
async function untrackedHash(cwd: string, checkout: string): Promise<string> {
  const chunks: Buffer[] = [];
  const listed = await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], checkout, chunk => chunks.push(chunk));
  if (listed.status !== 'ok') return '';
  const list = Buffer.concat(chunks);
  const hash = createHash('sha256');
  const prefix = Buffer.from(cwd + sep);
  const read = (path: Buffer) => readFile(path, {
    flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  }).catch(() => undefined);
  let budget = hashBudget;
  for (let start = 0; start < list.length;) {
    const names: Buffer[] = [];
    while (names.length < 8 && start < list.length) {
      const end = list.indexOf(0, start);
      if (end === -1) return '';
      names.push(list.subarray(start, end));
      start = end + 1;
    }
    const files = await Promise.all(names.map(async name => {
      const path = Buffer.concat([prefix, name]);
      const info = await lstat(path, { bigint: true }).catch(() => undefined);
      return { name, path, info };
    }));
    // Read small batches together, but always hash in Git order. At the budget
    // boundary, charge one file at a time so failed reads leave room for later files.
    const bytes = files.reduce((sum, { info }) => sum + (info?.isFile() ? info.size : 0n), 0n);
    const reads = bytes <= Math.min(budget, 1024 * 1024)
      ? files.map(({ path, info }) => info?.isFile() ? read(path) : undefined) : [];
    for (const [index, { name, path, info }] of files.entries()) {
      hash.update(name).update(`\0${info?.mode ?? 'gone'} `);
      if (info?.isSymbolicLink()) {
        hash.update(await readlink(path, 'buffer').catch(() => 'unreadable'));
      } else if (info?.isFile()) {
        // Over budget or unreadable: size and times stand in for the content.
        const content = info.size <= budget ? await (reads[index] ?? read(path)) : undefined;
        if (content) budget -= content.length;
        hash.update(content ? createHash('sha256').update(content).digest() : `${info.size} ${info.mtimeNs} ${info.ctimeNs}`);
      } // Anything else (the directory of a nested repo) is never opened.
      hash.update('\0');
    }
  }
  return hash.digest('hex');
}

async function inspectRepo(dir: string, checkout: string): Promise<Repo> {
  const diff = [
    'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
    '--full-index', '--unified=0', '--submodule=short',
  ];
  // The fingerprints never depend on the status text: it reads the same after an edit to a file that had
  // already changed, and it comes back empty when Git fails, times out or prints more than the buffer holds.
  const [headResult, statusResult, staged, unstaged, untracked] = await Promise.all([
    git(dir, ['rev-parse', '--verify', '-q', 'HEAD'], checkout),
    git(dir, ['status', '--porcelain'], checkout),
    gitHash(dir, [...diff, '--cached', '--'], checkout), gitHash(dir, [...diff, '--'], checkout), untrackedHash(dir, checkout),
  ]);
  const unborn = headResult.status === 'exit' && headResult.code === 1 && headResult.stdout === '';
  const headOk = headResult.status === 'ok' || unborn;
  const statusOk = statusResult.status === 'ok';
  const head = headResult.status === 'ok' ? headResult.stdout : '';
  const status = statusResult.status === 'ok' ? statusResult.stdout : '';
  const fingerprint = staged && unstaged && untracked ? `${staged}:${unstaged}:${untracked}` : undefined;
  // An unknown repository keeps whatever was read: a fingerprint still shows an edit when the status text is lost.
  if (!headOk || !statusOk || !fingerprint) return { cwd: dir, head, status, fingerprint, unknown: true };
  return { cwd: dir, head, status, fingerprint };
}

export async function insideWorktree(cwd: string): Promise<boolean> {
  const inside = await git(cwd, ['rev-parse', '--is-inside-work-tree'], cwd);
  return inside.status === 'ok' && inside.stdout === 'true';
}

export async function snapshot(cwd: string): Promise<Repo[]> {
  const found: Repo[] = [];
  async function visit(dir: string, depth: number) {
    const marker = await lstat(join(dir, '.git')).then(info => info.isFile() || info.isDirectory(), () => false);
    if (marker) found.push(await inspectRepo(dir, cwd));
    if (depth === 2) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory() && entry.name !== '.git') {
        await visit(join(dir, entry.name), depth + 1);
      }
    }
  }
  await visit(cwd, 0);
  if (!found.some(repo => repo.cwd === cwd) && gitMarkerRoot(cwd)) {
    const toplevel = await git(cwd, ['rev-parse', '--show-toplevel'], cwd);
    if (toplevel.status !== 'ok' || !isAbsolute(toplevel.stdout)) {
      found.unshift({ cwd, head: '', status: '', unknown: true });
    } else if (!found.some(repo => repo.cwd === toplevel.stdout)) {
      found.unshift(await inspectRepo(toplevel.stdout, cwd));
    }
  }
  return found;
}

export function changed(before: Repo[], after: Repo[]): boolean {
  return after.some(repo => {
    const prior = before.find(candidate => candidate.cwd === repo.cwd);
    return repo.head !== (prior?.head ?? '') || repo.status !== (prior?.status ?? '') ||
      (repo.fingerprint !== undefined && prior?.fingerprint !== undefined && repo.fingerprint !== prior.fingerprint);
  }) || before.some(repo => !after.some(candidate => candidate.cwd === repo.cwd));
}

export function unverified(repos: Repo[]): boolean {
  return repos.some(repo => repo.unknown === true);
}

/** Runs Git and keeps at most `limit` bytes of its output, however much it prints. */
async function capture(cwd: string, args: string[], checkout: string, limit: number) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  const result = await git(cwd, args, checkout, chunk => {
    if (bytes < limit) chunks.push(chunk.subarray(0, limit - bytes));
    bytes += chunk.length;
  });
  // A cut can split the last character.
  const text = Buffer.concat(chunks).toString('utf8').replace(/\ufffd+$/, '');
  return { text, clipped: bytes > limit, ok: result.status === 'ok' };
}

/** The commit a repository was on when the run started, or the one it began from if the run checked it out or created it. */
async function startingPoint(repo: Repo, prior: Repo | undefined, checkout: string): Promise<string | undefined> {
  if (prior?.head) return prior.head;
  if (prior?.unknown || (repo.unknown && !repo.head)) return;
  if (repo.head) {
    const reflog = await git(repo.cwd, ['log', '--walk-reflogs', '--no-show-signature', '--format=%H %gs', 'HEAD', '--'], checkout);
    const first = reflog.status === 'ok' ? reflog.stdout.split('\n').at(-1)! : '';
    if (!first) return;
    if (!/^\S+ commit \(initial\)/.test(first)) return first.split(' ')[0];
  }
  const empty = await git(repo.cwd, ['hash-object', '-t', 'tree', '/dev/null'], checkout);
  return empty.status === 'ok' ? empty.stdout : undefined;
}

/**
 * What changed in each repository since the run started, committed or not, with new files listed by name.
 * Files that were already edited when the run started are included, because Git can't tell those edits apart.
 */
export async function reviewDiff(cwd: string, start: Repo[], current: Repo[], limit: number): Promise<string | undefined> {
  const parts: string[] = [];
  let left = limit;
  for (const repo of current) {
    const prior = start.find(candidate => candidate.cwd === repo.cwd);
    if (prior && !repo.unknown && !changed([prior], [repo])) continue;
    const base = await startingPoint(repo, prior, cwd);
    const untracked = await capture(repo.cwd, ['ls-files', '--others', '--exclude-standard'], cwd, Math.min(left, 8 * 1024));
    left -= Buffer.byteLength(untracked.text);
    const diff = base ? await capture(repo.cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--submodule=short', base, '--'], cwd, left)
      : { text: '', clipped: false, ok: false };
    left -= Buffer.byteLength(diff.text);
    parts.push([`Repository: ${relative(cwd, repo.cwd) || '.'}`,
      untracked.text && `New files Git isn't tracking yet:\n${untracked.text.trimEnd()}${untracked.clipped ? '\n[Switchboard shortened this list.]' : ''}`,
      diff.text,
      diff.clipped ? `[Switchboard shortened these changes to ${limit / 1024} KiB. Read the files for the rest.]`
        : !diff.ok && '[Git could not list all of the changes here.]',
    ].filter(Boolean).join('\n'));
  }
  return parts.join('\n\n') || undefined;
}

export async function handoff(
  cwd: string, start: Repo[], current: Repo[], attempt: RouteLog, commands: string[], lastMessage: string,
): Promise<string> {
  const status: string[] = [];
  const commits: string[] = [];
  const diffstat: string[] = [];
  let commitsUnavailable = false;
  for (const repo of current) {
    const name = relative(cwd, repo.cwd) || '.';
    const prior = start.find(candidate => candidate.cwd === repo.cwd);
    for (const line of repo.status.split('\n').filter(Boolean)) status.push(`${name}: ${line}`);
    if (repo.head && prior?.head !== repo.head) {
      const history = await git(repo.cwd, ['log', '--oneline', '--no-show-signature', '-20', prior?.head ? `${prior.head}..HEAD` : 'HEAD', '--'], cwd);
      if (history.status !== 'ok') {
        commitsUnavailable = true;
      } else {
        for (const line of history.stdout.split('\n').filter(Boolean)) commits.push(`${name}: ${line}`);
      }
    }
    if (prior?.head) {
      const stat = await git(repo.cwd, ['diff', '--no-ext-diff', '--no-textconv', '--stat', prior.head, '--'], cwd);
      if (stat.status === 'ok') {
        for (const line of stat.stdout.split('\n').map(line => line.trim()).filter(Boolean)) diffstat.push(`${name}: ${line}`);
      }
    }
  }
  const commitSummary = commits.length
    ? (commitsUnavailable ? [...commits.slice(0, 19), 'unavailable (Git could not be read)'] : commits.slice(0, 20)).join('\n')
    : commitsUnavailable ? 'unavailable (Git could not be read)' : 'none';
  const model = attempt.modelRan ?? attempt.model;
  return [
    `[Switchboard handoff] A previous attempt (${attempt.provider}/${model}, ${attempt.effortRan ?? attempt.effort ?? 'default'}) stopped: ${attempt.reason}.`,
    `It already worked here. Changed files: ${status.slice(0, 40).join('\n') || 'none reported'}. Commits since start: ${commitSummary}.`,
    `Diff against the commit the run started from: ${diffstat.slice(0, 40).join('\n') || 'none'}.`,
    `Commands it ran: ${commands.slice(-20).join('\n') || 'none recorded'}. Its last message: "${lastMessage.slice(-1000)}".`,
    "Inspect `git diff` and the commits, keep what's right, and finish the task. Don't redo finished steps.",
  ].join('\n');
}

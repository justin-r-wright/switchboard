// Process-group handling adapted from rodolfonobrega/agentbridge @4cbffb1, src/core/spawn.ts (MIT).
import { spawn, type ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { childCwd, childPath, resolveExecutable } from '../executables.js';
import type { Account, Failure, Provider } from '../types.js';
import { displayText, redact } from '../redact.js';
import { currentBrowserTurn } from './browser-cleanup.js';
import { stopRunTree } from './run-cleanup.js';

const idleMs = 10 * 60 * 1000;
const toolMaxMs = 60 * 60 * 1000;
export const probeMs = 15_000;
export const defaultBins: Record<Provider, string> = {
  claude: 'claude', codex: 'codex', 'opencode-go': 'opencode', agy: 'agy',
};

export function missingExecutableReason(account: Pick<Account, 'provider' | 'id'>): string {
  return `cannot start ${account.provider} CLI: no trusted executable found. Install it outside the workspace or set an absolute "bin" for account ${account.id}.`;
}

export function gitLookupEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['HOME', 'USER', 'PATH', 'LANG', 'TMPDIR']) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function hasAgySignIn(home: string | undefined): boolean {
  if (!home) return false;
  try {
    const token = statSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
    return token.isFile() && token.size > 0;
  } catch {
    return false;
  }
}

export function environment(account: RunAccount, overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = gitLookupEnv();
  if (!account.readOnly) {
    for (const [key, value] of Object.entries(process.env)) {
      if (key.startsWith('MULTICA_')) env[key] = value;
    }
  }
  env.USER ||= userInfo().username;
  switch (account.provider) {
    case 'claude':
      env.CLAUDE_CONFIG_DIR = account.home;
      env.CLAUDE_CODE_MAX_RETRIES = '2';
      break;
    case 'codex':
      env.CODEX_HOME = account.home;
      break;
    case 'opencode-go':
      for (const dir of ['data', 'config', 'cache', 'state']) {
        env[`XDG_${dir.toUpperCase()}_HOME`] = join(account.home, dir);
      }
      env.OPENCODE_DISABLE_PROJECT_CONFIG = '1';
      break;
    case 'agy':
      env.HOME = account.home;
      break;
  }
  const childEnv = { ...env, ...overrides };
  // Even a headless probe can open a browser before agy reports that authentication is required.
  // Check the child HOME for both adapter launches and CLI version/update commands.
  if (account.provider === 'agy' && !hasAgySignIn(childEnv.HOME)) {
    throw new ProviderError({ outcome: 'other', reason: 'agy not signed in' });
  }
  return childEnv;
}

export async function killTree(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return;
  const group = -child.pid;
  try {
    process.kill(group, 'SIGTERM');
  } catch {
    child.kill('SIGKILL');
    return;
  }
  await new Promise<void>(resolve => {
    // The leader usually exits immediately. Descendants can outlive it, so
    // only finish early when the entire process group is gone.
    function checkGroup() {
      try { process.kill(group, 0); } catch { finish(); }
    }
    function finish() {
      clearInterval(poll);
      clearTimeout(deadline);
      child.off('exit', checkGroup);
      resolve();
    }
    const poll = setInterval(checkGroup, 25);
    const deadline = setTimeout(() => {
      try { process.kill(group, 'SIGKILL'); } catch { /* group exited */ }
      finish();
    }, 250);
    child.once('exit', checkGroup);
    checkGroup();
  });
}

/** Stops the child's group and every group below it, falling back to `killTree` when the process table is unreadable. */
async function stopHelperTree(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return;
  if (!(await stopRunTree(child.pid))) await killTree(child);
}

type Options = {
  cwd?: string;
  signal?: AbortSignal;
  probe?: boolean;
  stdin?: 'ignore';
  maxOutputBytes?: number;
  env?: NodeJS.ProcessEnv;
  onStderr?: (line: string) => void;
  /** Also stop helpers the child started in other process groups. */
  stopHelpers?: boolean;
};

export type Exit = {
  code: number | null;
  timedOut?: 'probe' | 'idle' | 'tool';
  aborted: boolean;
  spawnError?: string;
};

/**
 * An account as the router pins it for one run. `checkout` is that run's job directory. Unset means no job.
 * `readOnly` runs get no Multica identity, so they can't act as the agent.
 */
export type RunAccount = Account & { checkout?: string; readOnly?: true };

export function launch(account: RunAccount, args: string[], options: Options = {}) {
  // The boundary belongs to the run, not to the call: a probe may run in a private directory or inherit ours.
  // ponytail: callers with no job keep the run-directory fallback; require the pin if a job path ever skips the router.
  const checkout = account.checkout ?? options.cwd;
  const bin = resolveExecutable(account.bin ?? defaultBins[account.provider], checkout);
  if (!bin) {
    throw new ProviderError({
      outcome: 'other',
      reason: missingExecutableReason(account),
      terminalPreflight: true,
    });
  }
  const env = environment(account, options.env);
  env.PATH = childPath(env.PATH, checkout);
  const child = spawn(bin, args, {
    cwd: options.cwd ?? childCwd(),
    env,
    detached: true,
    stdio: [options.stdin ?? 'pipe', 'pipe', 'pipe'],
  });
  const lines = createInterface({ input: child.stdout! });
  const errors = createInterface({ input: child.stderr! });
  const stopController = new AbortController();
  let timedOut: Exit['timedOut'];
  let aborted = false;
  let spawnError: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  const toolTimers = new Map<string, NodeJS.Timeout>();
  let stopped = false;
  let termination: Promise<void> | undefined;
  // A Multica turn's disposable browsers get an orderly close before any blanket signal. Probes never start browsers.
  const browsers = options.probe ? undefined : currentBrowserTurn();
  function clearToolTimers() {
    for (const timer of toolTimers.values()) clearTimeout(timer);
    toolTimers.clear();
  }
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    clearToolTimers();
    stopController.abort();
    termination = browsers && child.pid !== undefined
      ? browsers.stopLaunch(child.pid, {
        descendants: options.stopHelpers === true,
        endInput: () => child.stdin?.end(),
        fallback: () => killTree(child),
      })
      : options.stopHelpers ? stopHelperTree(child) : killTree(child);
  };
  const abort = () => {
    aborted = true;
    stop();
  };
  function deadline(kind: NonNullable<Exit['timedOut']>) {
    timedOut = kind;
    stop();
  }
  function activity() {
    if (options.probe || stopController.signal.aborted || toolTimers.size) return;
    clearTimeout(timer);
    timer = setTimeout(() => deadline('idle'), idleMs).unref();
  }
  function toolStarted(id: string) {
    if (options.probe || stopController.signal.aborted || toolTimers.has(id)) return;
    clearTimeout(timer);
    // Provider output and repeated start events cannot extend this deadline.
    toolTimers.set(id, setTimeout(() => deadline('tool'), toolMaxMs).unref());
  }
  function toolFinished(id: string) {
    const timeout = toolTimers.get(id);
    if (!timeout) return;
    clearTimeout(timeout);
    toolTimers.delete(id);
    activity();
  }
  function toolsFinished() {
    clearToolTimers();
    activity();
  }
  const closed = new Promise<Exit>(resolve => {
    child.once('error', (error: NodeJS.ErrnoException) => { spawnError = error.code ?? 'unknown'; });
    child.once('close', code => {
      stopController.abort();
      clearTimeout(timer);
      clearToolTimers();
      options.signal?.removeEventListener('abort', abort);
      void Promise.resolve(termination).then(() => resolve({ code, timedOut, aborted, spawnError }));
    });
  });
  child.stdin?.on('error', () => { /* child exit is reported through closed */ });
  child.stdout!.on('data', activity);
  child.stderr!.on('data', activity);
  let stderr = '';
  errors.on('line', line => {
    stderr = (stderr + '\n' + line).slice(-8192);
    options.onStderr?.(line);
  });
  if (options.probe) timer = setTimeout(() => deadline('probe'), probeMs).unref();
  else activity();
  if (options.signal?.aborted) abort();
  else options.signal?.addEventListener('abort', abort, { once: true });

  return {
    lines, closed, stop, activity, toolStarted, toolFinished, toolsFinished,
    signal: stopController.signal,
    send: (message: unknown) => child.stdin?.write(JSON.stringify(message) + '\n'),
    endInput: () => child.stdin?.end(),
    stderr: () => stderr,
  };
}

export type Process = ReturnType<typeof launch>;

export function processFailure(exit: Exit): Failure | undefined {
  if (exit.aborted) return { outcome: 'other', reason: 'run aborted' };
  if (exit.timedOut === 'probe') return { outcome: 'outage', reason: 'Provider probe timed out' };
  if (exit.timedOut === 'idle' || exit.timedOut === 'tool') {
    const reason = exit.timedOut === 'idle' ? 'Provider stream idle timeout'
      : `Agent tool call exceeded the ${toolMaxMs / 60_000}-minute limit`;
    return { outcome: 'other', reason, watchdogTimeout: true };
  }
  if (exit.spawnError) return { outcome: 'other', reason: `cannot start CLI (${exit.spawnError})` };
}

export class ProviderError extends Error {
  constructor(readonly failure: Failure) { super(failure.reason); }
}

export async function collect(account: RunAccount, args: string[], options: Options = {}) {
  const process = launch(account, args, { ...options, probe: true, stdin: 'ignore' });
  let output = '';
  let overflow = false;
  for await (const line of process.lines) {
    if (options.maxOutputBytes && Buffer.byteLength(output) + Buffer.byteLength(line) + 1 > options.maxOutputBytes) {
      overflow = true;
      process.stop();
      break;
    }
    output += line + '\n';
  }
  return { ...await process.closed, output: overflow ? '' : output, stderr: process.stderr() };
}

/** The error line of a failed CLI's stderr, redacted and kept short, or undefined when it printed none. */
export function stderrCause(stderr: string): string | undefined {
  const lines = stderr.split('\n').map(line => line.trim()).filter(line => line && !/^at\s/.test(line));
  const line = lines.find(line => /\b(?:error|failed|fatal)\b/i.test(line)) ?? lines[0];
  return line ? displayText(redact(line.replace(/^error:\s*/i, '')), 200) || undefined : undefined;
}

export function requireSuccess(
  result: Awaited<ReturnType<typeof collect>>, description: string, { withStderr = false } = {},
) {
  const failure = processFailure(result);
  if (failure) throw new ProviderError(failure);
  if (result.code !== 0) {
    const cause = withStderr ? stderrCause(result.stderr) : undefined;
    throw new ProviderError({ outcome: 'other', reason: `${description} failed (exit ${result.code})${cause ? `: ${cause}` : ''}` });
  }
  return result.output;
}

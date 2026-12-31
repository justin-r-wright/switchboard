import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { gatewayActivations, isRetainedGatewayBuild, releaseIdPattern } from './gateway.js';
import { atomicJson, privateDirectory, readPrivate, withLock } from './storage.js';
import type { RunTools } from './class-tools.js';
import {
  closeSync, constants, fchmodSync, fstatSync, linkSync, lstatSync, openSync, readdirSync, readSync, rmSync, writeFileSync,
} from 'node:fs';
import type { Account, Attempt, Basis, Signal, TrialIssue, ClaudeRefusalKind, ClaudeSettingsRefusal, Failure, Job, Origin, Preflight, Provider, Route, Session, Window } from './types.js';
import { matchesUsageScope, usageCacheMs, usageConnection } from './usage.js';

export type RouteLog = Pick<Attempt, 'setting' | 'reportedVersion' | 'reportedModel' | 'conflict' | 'modelRan' | 'effortRan' | 'reason' | 'apiKeySource' | 'hostTools'> &
  Pick<Failure, 'claudeRefusalKind' | 'claudeSettingsRefusal' | 'claudeUsageDiagnostic'> &
  Partial<Pick<Attempt, 'sideEffects' | 'uncertainActions'>> & {
    /** Position before group expansion, and the fingerprint of the saved route. */
    routeIndex?: number;
    routeKey?: string;
    adaptiveExcluded?: true;
    provider: Provider;
    account: string;
    model: string;
    resolvedModel?: string;
    effort: Route['effort'];
    outcome: Attempt['outcome'] | 'skipped';
    quotaSkipped?: true;
    resetAt?: string;
    phase?: 'preflight';
    handoff?: boolean;
    handoffText?: string;
    alarm?: boolean;
    started?: string;
    ended?: string;
    tokens?: Partial<Record<'input' | 'output' | 'cacheRead' | 'cacheWrite', number>>;
    usageSource?: NonNullable<Attempt['usage']>['source'];
    modelConfirmed?: boolean;
    effortConfirmed?: boolean;
    effortRequested?: string;
    signal?: Signal;
    cliVersion?: string;
    trialIssue?: TrialIssue;
    /** Adaptive Thinking changed this attempt's thinking level. `effort` keeps the saved level. */
    adaptive?: AdaptiveSlot;
    /** Set on the lead's turn after a review, so a second entry isn't read as failover. */
    fusionPass?: Job['fusionPass'];
  };

export type AdaptiveSlot = {
  basis?: Basis;
  signalKind?: Signal['kind'];
  member?: number;
  kind: 'trial' | 'manual' | 'automatic';
  level: string;
  saved: string;
  trial?: string;
  pair?: number;
  slot?: 0 | 1;
  /** A rerun of the same task reuses its first run's level. */
  root?: string;
};

export type FusionMemberLog = {
  role: 'member' | 'reviewer';
  outcome: RouteLog['outcome'] | 'timeout' | 'cancelled';
  reason: string;
  started: string;
  ended: string;
  attempts: RouteLog[];
};

export type FusionLog = {
  mode: 'panel' | 'review';
  result: 'full' | 'partial' | 'solo';
  reason?: string;
  members: FusionMemberLog[];
};

export type RunLog = {
  run: string;
  class: string;
  platform: Job['platform'];
  started: string;
  ended: string;
  outcome: 'ok' | 'failed' | 'review';
  build?: string;
  outdatedBy?: string;
  cwd?: string;
  origin?: Origin;
  review?: { reason: 'uncertain_side_effects'; recovery: 'inspect_and_resume' };
  /** The lead's own attempts. A second entry means failover, so team members are recorded in `fusion`. */
  attempts: RouteLog[];
  fusion?: FusionLog;
  tools?: RunTools;
  cancelled?: true;
  /** Prompt size band, under or over 4 KiB. A rough difficulty guide for matching comparable runs. */
  size?: 'small' | 'large';
  /** Adaptive Thinking trial this run belongs to. */
  trial?: string;
  /** The single clean repository's new HEAD, recorded only for Adaptive Thinking runs. */
  changeSha?: string;
  /** The single clean repository's HEAD didn't move, so a checked planning result can bind to this run. */
  unchanged?: true;
};

/** Every attempt that used a subscription: the lead's, then each team member's. */
export function allAttempts(run: Pick<RunLog, 'attempts' | 'fusion'>): (RouteLog & { fusion?: FusionMemberLog['role'] })[] {
  return [...run.attempts, ...(run.fusion?.members ?? []).flatMap(({ role, attempts }) =>
    attempts.map(attempt => ({ ...attempt, fusion: role })))];
}

export type Cap = { account: string; scope: string; until: string | null; reason: string; resetAt?: string };
type StoredCap = Cap & { recordedAt?: number; recheckedAt?: number; recheckedConnection?: string; recheckId?: string };
type CapCheck = { checkedAt: number; codex?: { id: string; connection: string; scope?: string } };
const unknownResetMs = 15 * 60 * 1000;

export function statePath(name: string): string {
  return join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'switchboard', name);
}

// The config write lock is outermost. Never acquire it under a server or index lock.
export function withConfigWrite<T>(write: () => T | Promise<T>): Promise<T> {
  return withLock(statePath('config-write'), write);
}

export const runIdPattern = /^r_[a-z0-9-]{1,64}$/;

type RunCheckpoint = Pick<RunLog, 'run' | 'class' | 'platform' | 'started' | 'build'> & {
  pid: number;
  cwd: string;
  host?: string;
  route?: Pick<RouteLog, 'provider' | 'account' | 'model' | 'effort'>;
};

function checkpointDirectory(create = false): string | undefined {
  const root = statePath('');
  const path = join(root, 'checkpoints');
  for (const [directory, forbiddenMode] of [[root, 0o022], [path, 0o077]] as const) {
    if (create) privateDirectory(directory);
    const info = lstatSync(directory, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & forbiddenMode) !== 0) {
      throw new Error('Run checkpoints require private, owner-controlled state directories');
    }
  }
  return path;
}

export function startCheckpoint(log: RunLog, cwd: string): RunCheckpoint {
  const { run, class: className, platform, started, build } = log;
  if (!runIdPattern.test(run)) throw new Error('Invalid run ID');
  const checkpoint = {
    run, class: className, platform, started, build, cwd: resolve(cwd), pid: process.pid, host: log.origin?.agentName,
  };
  atomicJson(join(checkpointDirectory(true)!, `${run}.json`), checkpoint, linkSync);
  return checkpoint;
}

export function checkpointRoute(checkpoint: RunCheckpoint, provider: Provider, route: Route): void {
  const { account, model, effort } = route;
  atomicJson(join(checkpointDirectory(true)!, `${checkpoint.run}.json`),
    { ...checkpoint, route: { provider, account, model, effort } });
}

export function retireCheckpoint(checkpoint: RunCheckpoint): void {
  try {
    const directory = checkpointDirectory();
    if (directory) rmSync(join(directory, `${checkpoint.run}.json`), { force: true });
  } catch { /* the terminal summary takes precedence if cleanup fails */ }
}

type Recovery = {
  run: string;
  state: 'live' | 'terminal' | 'interrupted' | 'unknown';
  build?: string;
  platform?: Job['platform'];
  cwd?: string;
  outcome?: RunLog['outcome'];
  nextAction: string;
};

function readCheckpoint(dir: string, id: string): RunCheckpoint | undefined {
  const path = join(dir, `${id}.json`);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error('Invalid run checkpoint file');
  }
  const raw = readPrivate(path, { readOnly: true });
  if (raw === undefined) return;
  const entry = JSON.parse(raw) as RunCheckpoint;
  if (!entry || entry.run !== id || !Number.isSafeInteger(entry.pid) || entry.pid <= 0 || entry.pid > 0x7fffffff ||
      typeof entry.cwd !== 'string' || !isAbsolute(entry.cwd) ||
      (entry.build !== undefined && (typeof entry.build !== 'string' || !releaseIdPattern.test(entry.build))) ||
      !['cli', 'acp', 'multica'].includes(entry.platform)) throw new Error('Invalid run checkpoint');
  return entry;
}

export function acpRunCheckpoints(): RunCheckpoint[] {
  try {
    const dir = checkpointDirectory();
    if (!dir) return [];
    return readdirSync(dir).flatMap(file => {
      const id = file.slice(0, -5);
      if (!file.endsWith('.json') || !runIdPattern.test(id)) return [];
      try {
        const run = readCheckpoint(dir, id);
        return run?.platform === 'acp' && run.build ? [run] : [];
      } catch { return []; }
    });
  } catch { return []; }
}

function unresolved({ run, build, platform, cwd, pid }: RunCheckpoint): Recovery {
  // A PID can be reused. If it is present, defer to the host rather than infer an interruption.
  if (isAlive(pid)) {
    return { run, build, platform, cwd, state: 'live',
      nextAction: 'The recorded worker PID is present. Check the original host connection for its result.' };
  }
  const nextTurn = platform === 'acp'
    ? 'For unfinished work, open a fresh ACP session with the host tools and a handoff.'
    : platform === 'multica'
      ? 'For unfinished work, use a matching saved host/provider conversation for a confirmed next turn.'
      : 'For unfinished work, submit only the confirmed remaining steps using a handoff.';
  return { run, build, platform, cwd, state: 'interrupted',
    nextAction: `Review the host result, tool receipts, original worktree and any timeline or handoff. The provider may have continued after the worker stopped. ${nextTurn}` };
}

export function recoverRuns(run: string): Recovery;
export function recoverRuns(): Recovery[];
export function recoverRuns(run?: string): Recovery | Recovery[] {
  if (run !== undefined && !runIdPattern.test(run)) throw new Error('Invalid run ID');
  if (!run) {
    const dir = checkpointDirectory();
    if (!dir) return [];
    const ids = readdirSync(dir).sort().filter(name => name.endsWith('.json'))
      .map(name => name.slice(0, -5)).filter(id => runIdPattern.test(id));
    if (!ids.length) return [];
    const completed = new Set(readRuns(Number.MAX_SAFE_INTEGER, { readOnly: true }).map(entry => entry.run));
    return ids.filter(id => !completed.has(id)).flatMap(id => {
      const checkpoint = readCheckpoint(dir, id);
      return checkpoint ? [unresolved(checkpoint)] : [];
    });
  }
  const summary = readRuns(Number.MAX_SAFE_INTEGER, { readOnly: true }).find(entry => entry.run === run);
  if (summary) {
    const { build, platform, cwd, outcome } = summary;
    return { run, build, platform, cwd, outcome, state: 'terminal',
      nextAction: outcome === 'review'
        ? 'Reconcile delivery with the host, then inspect original tool results and the worktree before resuming unfinished work.'
        : 'Reconcile the recorded result with the host history before taking any further action. Keep completed work in history.' };
  }
  const dir = checkpointDirectory();
  const checkpoint = dir && readCheckpoint(dir, run);
  return checkpoint ? unresolved(checkpoint) : {
    run, state: 'unknown', nextAction: 'Check the original host history for the run and its result.',
  };
}

export type ActiveRun = {
  run: string;
  pid: number;
  class: string;
  started: string;
  provider?: Provider;
  account?: string;
};

const activeRunName = /^[a-z0-9_-]{1,128}$/i;

function isAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function writeActiveRun(run: ActiveRun): void {
  if (!activeRunName.test(run.run)) return;
  try { atomicJson(statePath(`active/${run.run}.json`), run); } catch { /* advisory registry */ }
}

export function markRunActive(log: Pick<RunLog, 'run' | 'class' | 'started'>): ActiveRun {
  const run = { run: log.run, class: log.class, started: log.started, pid: process.pid };
  writeActiveRun(run);
  return run;
}

export function markAttempt(run: ActiveRun, account: Pick<Account, 'provider' | 'id'>): void {
  writeActiveRun({ ...run, provider: account.provider, account: account.id });
}

export function clearRunActive(run: ActiveRun): void {
  if (!activeRunName.test(run.run)) return;
  try { rmSync(statePath(`active/${run.run}.json`), { force: true }); } catch { /* advisory registry */ }
}

export function activeRuns(): ActiveRun[] {
  let entries: string[];
  try { entries = readdirSync(statePath('active')); } catch { return []; }
  const runs: ActiveRun[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json') || !activeRunName.test(entry.slice(0, -5))) continue;
    const path = statePath(`active/${entry}`);
    try {
      const run: ActiveRun = JSON.parse(readPrivate(path) ?? 'null');
      if (!run || run.run !== entry.slice(0, -5)) continue;
      if (isAlive(run.pid)) runs.push(run);
      else rmSync(path, { force: true });
    } catch { /* unreadable registry entry */ }
  }
  return runs;
}

type UpdateMarker = { pid: number; tool: string; started: string };
export const cliUpdateTimeoutMs = 10 * 60_000;

function updatePath(provider: Provider): string {
  return statePath(`updating/${provider}.json`);
}

function readUpdate(path: string): UpdateMarker | undefined {
  return JSON.parse(readPrivate(path) ?? 'null') ?? undefined;
}

export function updatingProvider(provider: Provider): UpdateMarker | undefined {
  try {
    const update = readUpdate(updatePath(provider));
    if (update && Date.now() - Date.parse(update.started) < cliUpdateTimeoutMs && isAlive(update.pid)) return update;
  } catch { /* advisory router hold */ }
}

export async function markUpdating(provider: Provider, tool: string): Promise<UpdateMarker | undefined> {
  const path = updatePath(provider);
  return withLock(path, () => {
    if (updatingProvider(provider)) return;
    const update = { pid: process.pid, tool, started: new Date().toISOString() };
    atomicJson(path, update);
    return update;
  });
}

export async function clearUpdating(provider: Provider, marker: UpdateMarker): Promise<void> {
  const path = updatePath(provider);
  await withLock(path, () => {
    const update = readUpdate(path);
    if (update?.pid === marker.pid && update.tool === marker.tool && update.started === marker.started) {
      rmSync(path, { force: true });
    }
  });
}

function readObject<T>(path: string, { readOnly = false } = {}): Record<string, T> {
  return JSON.parse(readPrivate(path, { readOnly }) ?? '{}') as Record<string, T>;
}

type RunRefusal = {
  kind: ClaudeRefusalKind;
  settings?: ClaudeSettingsRefusal;
  firstAt: number;
  lastAt: number;
  skipped: number;
  diagnostic?: string;
  resetAt?: string;
};
type ClaudePreflightStatus = { lastAt: number; runRefusal?: RunRefusal };

function claudeConnection(account: Account): string {
  return createHash('sha256').update(JSON.stringify([account.id, account.home, account.bin])).digest('hex');
}

export function readClaudePreflights(accounts: Account[]) {
  if (!accounts.length) return [];
  const state = readObject<ClaudePreflightStatus>(statePath('claude-preflight.json'), { readOnly: true });
  return accounts.flatMap(account => {
    const previous = state[claudeConnection(account)];
    if (!previous) return [];
    return [{ id: account.id, lastAt: previous.lastAt, runRefusal: previous.runRefusal }];
  });
}

export async function recordClaudePreflight(account: Account,
  refusal?: Pick<RunRefusal, 'kind' | 'settings' | 'diagnostic' | 'resetAt'>, repeated = false): Promise<void> {
  const path = statePath('claude-preflight.json');
  const connection = claudeConnection(account);
  const lastAt = Date.now();
  await withLock(path, () => {
    const state = readObject<ClaudePreflightStatus>(path);
    const previous = state[connection];
    if (previous?.lastAt > lastAt) return;
    const open = previous?.runRefusal;
    state[connection] = { lastAt, runRefusal: refusal && {
      ...refusal, firstAt: open?.firstAt ?? lastAt, lastAt,
      skipped: open ? open.skipped + Number(!repeated) : 1,
    } };
    atomicJson(path, state);
  });
}

export function activeCaps({ readOnly = false } = {}): Cap[] {
  return Object.values(readObject<StoredCap>(statePath('caps.json'), { readOnly }))
    .filter(cap => cap.until === null || Date.parse(cap.until) > Date.now())
    .map(({ recordedAt, recheckedAt, recheckedConnection, recheckId, ...cap }) => cap);
}

export async function recordCap(account: string, scope: string, reason: string, resetAt?: string): Promise<void> {
  const path = statePath('caps.json');
  const until = scope === 'blocked' ? null
    : resetAt && Number.isFinite(Date.parse(resetAt)) ? resetAt
    : new Date(Date.now() + unknownResetMs).toISOString();
  await withLock(path, () => {
    const caps = readObject<StoredCap>(path);
    const key = `${account}:${scope}`;
    const previous = caps[key];
    if (!previous || until === null || (previous.until && Date.parse(until) >= Date.parse(previous.until))) {
      caps[key] = { account, scope, until, reason, resetAt };
    }
    caps[key].recordedAt = Date.now();
    delete caps[key].recheckedAt;
    delete caps[key].recheckedConnection;
    delete caps[key].recheckId;
    atomicJson(path, caps);
  });
}

/** Share the Settings meter's freshness across the account's existing caps and CLI processes. */
export async function startCapRecheck(account: Account, scope?: string) {
  const path = statePath('caps.json');
  const connection = createHash('sha256').update(usageConnection(account)).digest('hex');
  return withLock(path, () => {
    const caps = readObject<StoredCap>(path);
    const checkedAt = Date.now();
    const active = Object.values(caps).filter(cap => cap.account === account.id && cap.scope !== 'blocked' &&
      cap.until !== null && Date.parse(cap.until) > checkedAt);
    if (scope !== undefined) {
      const cap = active.find(cap => cap.scope === scope);
      if (!cap || (cap.recheckedConnection === connection && checkedAt - (cap.recheckedAt ?? 0) < usageCacheMs)) return;
    }
    // Two processes can reserve the same connection in one millisecond around a new cap write.
    const codex = account.provider === 'codex' && active.length ? { id: randomUUID(), connection, scope } : undefined;
    for (const cap of active) {
      cap.recheckedAt = checkedAt;
      cap.recheckedConnection = connection;
      cap.recheckId = codex?.id;
    }
    if (active.length) atomicJson(path, caps);
    return { checkedAt, multipleScopes: active.length > 1, codex };
  });
}

// A denial can carry a healthy window's reset. Only trust one unambiguous exhausted window.
function codexReset(scope: string, windows: Window[], result: Preflight, now: number) {
  const exhausted = windows.filter(w => !Number.isFinite(w.remainingPercent) || (w.remainingPercent ?? 0) <= 0);
  if (exhausted.length !== 1 || exhausted[0].remainingPercent !== 0) return;
  const { appliesTo, resetAt } = exhausted[0];
  if (!resetAt || !(Date.parse(resetAt) > now)) return;
  const matches = scope === '*' ? !appliesTo : appliesTo && 'model' in appliesTo && matchesUsageScope(appliesTo, scope);
  if (!matches) return;
  if (!result.ok && (result.capScope !== scope || result.resetAt !== resetAt)) return;
  return resetAt;
}

/** Reconcile the observed caps under one lock and return only the scopes that recovered. */
export async function reconcileCaps(account: Account, { checkedAt, codex }: CapCheck, result: Preflight): Promise<string[]> {
  if (account.provider === 'codex' && !codex) return [];
  if (!result.ok && (!codex || result.kind !== 'cap' || result.blockProvider)) return [];
  const windows = result.ok ? result.accountWindows ?? result.windows : result.windows;
  if (!windows?.length) return [];
  const path = statePath('caps.json');
  return withLock(path, () => {
    const caps = readObject<StoredCap>(path);
    const now = Date.now();
    if (codex && (now < checkedAt || now - checkedAt >= usageCacheMs ||
        caps['@codex:blocked'] || caps[`${account.id}:blocked`])) return [];
    const lifted: string[] = [];
    let refreshed = false;
    for (const [key, cap] of Object.entries(caps)) {
      if (cap.account !== account.id || cap.scope === 'blocked' || (cap.recordedAt ?? 0) > checkedAt) continue;
      if (codex && (key !== `${account.id}:${cap.scope}` || cap.recheckId !== codex.id ||
          cap.recheckedConnection !== codex.connection || cap.recheckedAt !== checkedAt ||
          cap.until === null || !(Date.parse(cap.until) > now))) continue;
      const relevant = cap.scope === '*' ? windows
        : windows.filter(({ appliesTo }) => appliesTo && matchesUsageScope(appliesTo, cap.scope));
      if (result.ok && relevant.length && relevant.every(({ remainingPercent }) =>
        Number.isFinite(remainingPercent) && (remainingPercent ?? 0) > 0)) {
        delete caps[key];
        lifted.push(cap.scope);
      } else if (codex && (codex.scope === undefined || codex.scope === cap.scope)) {
        const resetAt = codexReset(cap.scope, windows, result, now);
        if (!resetAt || (cap.until === resetAt && cap.resetAt === resetAt)) continue;
        cap.until = cap.resetAt = resetAt;
        refreshed = true;
      }
    }
    if (lifted.length || refreshed) atomicJson(path, caps);
    return lifted;
  });
}

export async function appendRun(run: RunLog): Promise<void> {
  const path = statePath('runs.jsonl');
  await withLock(path, () => {
    const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.uid !== process.getuid?.()) throw new Error('run log must be a regular file owned by the current user');
      if ((info.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
      const byte = Buffer.alloc(1);
      const incomplete = info.size > 0 && readSync(fd, byte, 0, 1, info.size - 1) === 1 && byte[0] !== 10;
      writeFileSync(fd, (incomplete ? '\n' : '') + JSON.stringify(run) + '\n');
    } finally {
      closeSync(fd);
    }
  });
}

type RunEntry = { run: RunLog; started: number };
type ParsedRuns = { path: string; length: number; digest: string; entries: RunEntry[] };
let parsedRuns: ParsedRuns | null | undefined;
let parsedRunsMaxLength = 0;

// Long-lived readers, such as the settings server, keep the parsed history and parse only lines
// appended since the last read. Each read hashes the whole log, so any change to text that was
// already parsed is caught and the log is parsed again. maxLength is a text length limit, counted in
// UTF-16 code units (JavaScript string length): a longer log isn't kept, which bounds the memory this
// holds. Reads then share run objects, so callers must not change them.
export function keepParsedRuns(maxLength = 16 * 2 ** 20): void {
  parsedRuns ??= null;
  parsedRunsMaxLength = maxLength;
}

function parseRunLines(text: string, entries: RunEntry[] = []): RunEntry[] {
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const run = JSON.parse(line) as RunLog;
      if (!run || typeof run !== 'object' || !Array.isArray(run.attempts)) continue;
      const started = typeof run.started === 'string' ? Date.parse(run.started) : NaN;
      entries.push({ run, started: Number.isFinite(started) ? started : -Infinity });
    } catch {
      continue;
    }
  }
  return entries;
}

function runEntries(path: string, text: string): RunEntry[] {
  if (parsedRuns === undefined) return parseRunLines(text);
  if (text.length > parsedRunsMaxLength) {
    parsedRuns = null;
    return parseRunLines(text);
  }
  // An append interrupted by a process crash can leave a partial final line. Keep only whole lines.
  const length = text.lastIndexOf('\n') + 1;
  const kept = parsedRuns?.path === path && length >= parsedRuns.length ? parsedRuns : null;
  const hash = createHash('sha256').update(text.slice(0, kept?.length ?? 0));
  const appended = kept !== null && hash.copy().digest('base64') === kept.digest;
  const entries = appended ? parseRunLines(text.slice(kept.length, length), kept.entries)
    : parseRunLines(text.slice(0, length));
  const digest = hash.update(text.slice(kept?.length ?? 0, length)).digest('base64');
  parsedRuns = { path, length, digest, entries };
  return [...entries, ...parseRunLines(text.slice(length))];
}

export function readRuns(limit = 50, { readOnly = false, logOrder = false } = {}): RunLog[] {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('limit must be a non-negative integer');
  if (!limit) return [];
  const path = statePath('runs.jsonl');
  const entries = runEntries(path, readPrivate(path, { readOnly }) ?? '');
  if (logOrder) return entries.slice(-limit).map(({ run }) => run);
  const selected = entries.sort((a, b) => b.started - a.started).slice(0, limit);
  const activations = gatewayActivations();
  if (!activations.length) return selected.map(({ run }) => run);
  const retained = new Map<string, boolean>();
  // Legacy workers wrote their pinned build but could not see activation changes.
  // Use the recorded times to preserve their log and mark only proven mismatches.
  return selected.map(({ run, started }) => {
    if (run.outdatedBy || typeof run.build !== 'string' || !Number.isFinite(started)) return run;
    if (!retained.has(run.build)) retained.set(run.build, isRetainedGatewayBuild(run.build));
    if (!retained.get(run.build)) return run;
    const activeAtStart = activations.findLast(activation => activation.at <= started);
    const ended = typeof run.ended === 'string' ? Date.parse(run.ended) : NaN;
    const outdatedBy = activeAtStart && activeAtStart.build !== run.build ? activeAtStart.build
      : activations.find(activation => activation.at > started && activation.at <= ended && activation.build !== run.build)?.build;
    return outdatedBy ? { ...run, outdatedBy } : run;
  });
}

export function readSession(id: string): Session | undefined {
  const sessions = readObject<Session>(statePath('sessions.json'));
  return Object.hasOwn(sessions, id) ? sessions[id] : undefined;
}

export async function saveSession(id: string, session: Session): Promise<void> {
  if (!/^sb_[a-z0-9-]+$/.test(id)) throw new Error('Invalid shim session id');
  const path = statePath('sessions.json');
  await withLock(path, () => {
    const sessions = readObject<Session>(path);
    sessions[id] = session;
    atomicJson(path, sessions);
  });
}

import { createHash, randomInt, randomUUID } from 'node:crypto';
import {
  category, requestedIssue, evaluateHistory, evaluateTrial, evidenceSources, sizeBand, jobResult, activeEvidence, recentDrop, rerunIndex, trialDays, trialPairs,
  verdicts, type Evidence, type FailureCode, type HistoryResult, type Level, type Trial, type TrialResult,
} from './adaptive.js';
import { isLevel, isModel, isVersion, primaryEligibility, primaryKey, scopedCapacity, type Eligibility, type Facts } from './adaptive-policy.js';
import { usageCacheMs, usageConnection } from './usage.js';
import { absoluteAccount, loadConfig, settingsSnapshot } from './config.js';
import type { Repo } from './handoff.js';
import { readRuns, runIdPattern, statePath, withConfigWrite, type AdaptiveSlot, type RouteLog, type RunLog } from './state.js';
import { atomicJson, readPrivate, withLock } from './storage.js';
import type { Account, Basis, Class, Config, Job, Model, Preflight, Provider, Route, TrialIssue } from './types.js';

// Adaptive Thinking keeps its own private record. Missing state means Off, so upgrades and new classes
// only inherit an explicit workspace choice. Config is never rewritten from here.

export type Mode = 'off' | 'recommend' | 'experiment' | 'automatic';
export const modes: Mode[] = ['off', 'recommend', 'experiment', 'automatic'];
export type PauseCode = TrialIssue | 'cap' | 'low_capacity' | 'unknown_capacity' | 'mismatch' | 'decline' | 'unsupported' | FailureCode | 'drop';
type Source = { kind: 'follows' } | { kind: 'custom' } | { kind: 'pending'; id: string };
type Change = { signalKind?: Trial['signalKind']; basis?: Basis; provider?: Provider; class: string; saved: Level; level: Level; at: string;
  remaining?: number; reason: 'resumed' | 'winner' | 'invalid' | 'quality' | 'undo' | 'stop' | 'stop_all' | 'route_changed' | Mode };
export type ClassState = {
  source?: Source;
  mode: Mode;
  revision: number;
  /** The primary route this state was set up for. Any edit to it turns Adaptive Thinking off. */
  route?: string;
  trial?: Trial;
  prior?: Pick<Trial, 'signalKind' | 'basis' | 'provider' | 'model' | 'saved' | 'candidate' | 'started' | 'closed'>;
  applied?: { basis?: Basis; level: Level; evidence: string; source: 'manual' | 'automatic'; at: string; runs?: string[] };
  paused?: { setting?: string; previousVersion?: string; reportedVersion?: string; reportedModel?: string;
    level?: string; conflict?: RouteLog['conflict']; code: PauseCode; resetAt?: string; member?: number; at: string; remaining?: number; field?: 'model' | 'level' | 'model and level' };
  dismissed?: string;
  undone?: string;
  disabled?: { code: 'route_changed' | 'upgrade'; at: string };
};
export type AdaptiveFile = {
  version: 2;
  mode?: Mode;
  classes: Record<string, ClassState>;
  evidence: Record<string, Evidence>;
  changes?: Change[];
};

const maxBytes = 16 * 1024 * 1024;
const maxEvidence = 50_000;
const maxAdoptedRuns = 200;
const dayMs = 24 * 60 * 60 * 1000;
const empty = (): AdaptiveFile => ({ version: 2, classes: {}, evidence: {} });

export class AdaptiveStateError extends Error {}
export class AdaptiveConflict extends Error {}
export class AdaptiveInvalid extends Error {}

export const adaptivePath = () => statePath('adaptive.json');

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function validRun(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && runIdPattern.test(value));
}

function trialProvider(provider: unknown) {
  return provider === 'codex' || provider === 'claude' || provider === 'agy' || provider === 'opencode-go';
}

function validBasis(value: Record<string, unknown>) {
  if (value.signalKind !== undefined && value.signalKind !== 'thinking' &&
      !(value.provider === 'claude' && value.signalKind === 'output')) return false;
  return value.basis === undefined || value.basis === 'confirmed' ||
    (value.basis === 'requested' && (value.provider === 'claude' || value.provider === 'agy'));
}

function validTrial(trial: unknown): trial is Trial {
  if (!record(trial) || typeof trial.id !== 'string' || !isLevel(trial.saved) || !isLevel(trial.candidate) ||
      trial.saved === trial.candidate || !isModel(trial.model) || !trialProvider(trial.provider) ||
      (trial.catalogRevision !== undefined && !/^[a-f0-9]{64}$/.test(String(trial.catalogRevision))) || !Number.isFinite(Date.parse(String(trial.started))) ||
      !Number.isFinite(Date.parse(String(trial.ends))) || !Array.isArray(trial.pairs) || trial.pairs.length > trialPairs) return false;
  if (!validBasis(trial)) return false;
  if (trial.capacityPauses !== undefined) {
    if (!Array.isArray(trial.capacityPauses)) return false;
    let previous = Date.parse(String(trial.started));
    for (const interval of trial.capacityPauses) {
      if (!record(interval) || typeof interval.start !== 'string' || !(Date.parse(interval.start) >= previous)) return false;
      if (interval.end !== undefined && (typeof interval.end !== 'string' || !(Date.parse(interval.end) >= Date.parse(interval.start)))) return false;
      previous = interval.end === undefined ? Infinity : Date.parse(interval.end);
    }
  }
  if (trial.lastCheckedRun !== undefined && (!trial.lastCheckedRun || !validRun(trial.lastCheckedRun))) return false;
  if (trial.invalidReason !== undefined && (!trial.invalid ||
      (trial.invalidReason !== 'no_separation' && trial.invalidReason !== 'lost_separation'))) return false;
  if (trial.reversed !== undefined && (!trial.invalid || trial.reversed !== true)) return false;
  if (trial.basis === 'requested') {
    if (!Array.isArray(trial.versions) || !trial.versions.length || !trial.versions.every(isVersion) ||
        (trial.provider === 'agy' && trial.versions.length !== 1) ||
        (trial.saved !== trial.higher && trial.candidate !== trial.higher) ||
        (trial.firstPassPairs !== undefined && (!Number.isInteger(trial.firstPassPairs) ||
          Number(trial.firstPassPairs) < 10 || Number(trial.firstPassPairs) > trialPairs))) return false;
    const invalid = trial.invalid;
    if ((invalid !== undefined) !== (record(trial.closed) && trial.closed.reason === 'invalid')) return false;
    if (invalid !== undefined && (!record(invalid) || invalid.status !== 'invalid' ||
        ![invalid.complete, invalid.wins, invalid.nonTies].every(n => Number.isSafeInteger(n) && Number(n) >= 0 && Number(n) <= trialPairs) ||
        !Number.isFinite(invalid.p) || Number(invalid.p) < 0 || Number(invalid.p) > 1 ||
        (invalid.medianLift !== null && !Number.isFinite(invalid.medianLift)))) return false;
  } else if ([trial.versions, trial.higher, trial.signalKind, trial.firstPassPairs, trial.invalid].some(v => v !== undefined)) return false;
  return trial.pairs.every(pair => record(pair) && typeof pair.group === 'string' && Array.isArray(pair.order) &&
    pair.order.length === 2 && pair.order.includes(trial.saved) && pair.order.includes(trial.candidate) &&
    Array.isArray(pair.runs) && pair.runs.length === 2 && pair.runs.every(validRun) &&
    (pair.tasks === undefined || (Array.isArray(pair.tasks) && pair.tasks.length === 2 &&
      pair.tasks.every(task => task === null || typeof task === 'string'))));
}

function validClass(state: unknown): state is ClassState {
  if (!record(state) || !modes.includes(state.mode as Mode) || !Number.isSafeInteger(state.revision)) return false;
  const source = state.source;
  if (source !== undefined && (!record(source) || typeof source.kind !== 'string' || !['custom', 'follows', 'pending'].includes(source.kind) ||
    (source.kind === 'pending' ? typeof source.id !== 'string' || !/^[a-f0-9-]{36}$/.test(source.id) : source.id !== undefined))) return false;
  if (state.trial !== undefined && !validTrial(state.trial)) return false;
  if (state.prior !== undefined && (!record(state.prior) || !validBasis(state.prior) || !trialProvider(state.prior.provider) ||
      !isModel(state.prior.model) || !isLevel(state.prior.saved) || !isLevel(state.prior.candidate) ||
      !Number.isFinite(Date.parse(String(state.prior.started))) || !record(state.prior.closed) ||
      !Number.isFinite(Date.parse(String(state.prior.closed.at))))) return false;
  if (state.mode !== 'off' && (typeof state.route !== 'string' || !/^v2:[a-f0-9]{64}$/.test(state.route))) return false;
  if ((state.mode === 'automatic' || state.mode === 'experiment') && !state.trial?.catalogRevision) return false;
  const applied = state.applied;
  if (applied !== undefined && (!record(applied) || !state.trial || state.trial.invalid ||
    (applied.basis ?? 'confirmed') !== (state.trial.basis ?? 'confirmed') || applied.level !== state.trial.candidate || typeof applied.evidence !== 'string' ||
    !state.trial.closed || (state.mode === 'automatic' ? applied.source !== 'automatic' :
      state.mode !== 'experiment' || applied.source !== 'manual'))) return false;
  return state.paused === undefined || (record(state.paused) && typeof state.paused.code === 'string' &&
    (state.paused.resetAt === undefined || (typeof state.paused.resetAt === 'string' && Number.isFinite(Date.parse(state.paused.resetAt)))) &&
    (state.paused.setting === undefined || isLevel(state.paused.setting)) &&
    (state.paused.previousVersion === undefined || isVersion(state.paused.previousVersion)) &&
    (state.paused.reportedVersion === undefined || isVersion(state.paused.reportedVersion)) &&
    (state.paused.reportedModel === undefined || isModel(state.paused.reportedModel)) &&
    (state.paused.level === undefined || isLevel(state.paused.level)) &&
    (state.paused.conflict === undefined || ['levels', 'models', 'tokens'].includes(String(state.paused.conflict))) &&
    (state.paused.member === undefined || (Number.isSafeInteger(state.paused.member) && Number(state.paused.member) > 0)));
}

function validEvidence(entry: unknown): entry is Evidence {
  return record(entry) && typeof entry.run === 'string' && runIdPattern.test(entry.run) &&
    evidenceSources.includes(entry.source as Evidence['source']) && ['first-pass', 'check', 'fix'].includes(entry.id as string) &&
    Number.isSafeInteger(entry.revision) && (entry.verdict === null || verdicts.includes(entry.verdict as Evidence['verdict'] & string)) &&
    (entry.rootRun === undefined || (typeof entry.rootRun === 'string' && runIdPattern.test(entry.rootRun)));
}

export function readAdaptive({ readOnly = true } = {}): AdaptiveFile {
  let text: string | undefined;
  try {
    text = readPrivate(adaptivePath(), { readOnly, maxBytes });
  } catch (error) {
    throw new AdaptiveStateError('Adaptive Thinking state could not be read', { cause: error });
  }
  if (text === undefined) return empty();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (error) {
    throw new AdaptiveStateError('Adaptive Thinking state is not valid JSON', { cause: error });
  }
  // A v1 route was neither bound to its connection nor proven for this catalog. Upgrade in
  // memory only, preserving feedback and dated results without reactivating old decisions.
  if (record(parsed) && parsed.version === 1 && record(parsed.classes)) {
    for (const state of Object.values(parsed.classes)) {
      if (!record(state)) continue;
      const at = new Date().toISOString();
      if (record(state.trial)) {
        state.trial.provider = 'codex';
        state.trial.closed ??= { at, reason: 'stopped' };
      }
      if (state.mode !== 'off') state.disabled = { code: 'upgrade', at };
      state.mode = 'off';
      delete state.source;
      delete state.route;
      delete state.applied;
      delete state.paused;
    }
    delete parsed.mode;
    delete parsed.changes;
    parsed.version = 2;
  }
  if (!record(parsed) || (parsed.mode !== undefined && !modes.includes(parsed.mode as Mode)) ||
      (parsed.changes !== undefined && (!Array.isArray(parsed.changes) || !parsed.changes.every(event =>
        record(event) && validBasis(event) && (event.provider === undefined || trialProvider(event.provider)) && typeof event.class === 'string' && isLevel(event.saved) && isLevel(event.level) &&
        typeof event.at === 'string' && Number.isFinite(Date.parse(event.at)) && typeof event.reason === 'string' &&
        (event.reason !== 'resumed' || (typeof event.remaining === 'number' && event.remaining > 20 && event.remaining <= 100 && trialProvider(event.provider))) &&
        ['resumed', 'winner', 'invalid', 'quality', 'undo', 'stop', 'stop_all', 'route_changed', ...modes].includes(event.reason)))) ||
      parsed.version !== 2 || !record(parsed.classes) || !record(parsed.evidence) ||
      !Object.values(parsed.classes).every(validClass) || !Object.values(parsed.evidence).every(validEvidence)) {
    throw new AdaptiveStateError('Adaptive Thinking state has an unexpected shape');
  }
  const pending = new Set<string>();
  for (const state of Object.values(parsed.classes) as ClassState[]) {
    // A v2 pause already has a start time. Project it before testing the old deadline.
    if (capacityPause(state.paused?.code)) {
      startInterval(state);
      if (state.trial && !state.trial.closed) state.trial.ends = new Date(deadline(state.trial, Date.now())).toISOString();
    }
    // Pre-workspace v2 settings were explicit choices. The original v1 upgrade stays Off.
    state.source ??= { kind: state.mode === 'off' ? 'follows' : 'custom' };
    if (state.source?.kind === 'pending') {
      if (parsed.mode !== 'off' || pending.has(state.source.id)) throw new AdaptiveStateError('Invalid pending stop');
      pending.add(state.source.id);
    }
  }
  return parsed as AdaptiveFile;
}

/** Config write lock outermost, then the state lock. Locks are released before any provider runs. */
export function updateAdaptive<T>(write: (file: AdaptiveFile) => T): Promise<T> {
  return withConfigWrite(() => withLock(adaptivePath(), () => {
    const file = readAdaptive({ readOnly: false });
    const result = write(file);
    atomicJson(adaptivePath(), file);
    return result;
  }));
}

export const evidenceKey = (entry: Pick<Evidence, 'run' | 'source' | 'id'>) => `${entry.run}|${entry.source}|${entry.id}`;

// ---------- Eligibility ----------

export function capacityPause(code?: PauseCode) {
  return code === 'low_capacity' || code === 'cap' || code === 'unknown_capacity';
}

function startInterval({ trial, paused }: ClassState) {
  if (!trial || trial.closed || !paused) return;
  const last = trial.capacityPauses?.at(-1);
  if (last && !last.end) return;
  const start = Math.max(Date.parse(last?.end ?? trial.started), Date.parse(paused.at));
  if (start < Date.parse(trial.ends)) (trial.capacityPauses ??= []).push({ start: new Date(start).toISOString() });
}

const trialCutoff = (trial: Trial) => Date.parse(trial.started) + 60 * dayMs;

function capacityCutoff({ trial, paused }: ClassState) {
  return trial && !trial.closed && capacityPause(paused?.code) ? trialCutoff(trial) : undefined;
}

function pausedTime(trial: Trial, now: number) {
  const limit = trialCutoff(trial);
  return trial.capacityPauses?.reduce((total, interval) =>
    total + Math.max(0, (interval.end ? Date.parse(interval.end) : Math.min(now, limit)) - Date.parse(interval.start)), 0) ?? 0;
}

function deadline(trial: Trial, now: number) {
  return Math.min(trialCutoff(trial), Date.parse(trial.started) + trialDays * dayMs + pausedTime(trial, now));
}

function clearPause(state: ClassState, now: number) {
  const trial = state.trial;
  const last = trial?.capacityPauses?.at(-1);
  if (trial && last && !last.end) {
    last.end = new Date(Math.max(Date.parse(last.start), Math.min(now, deadline(trial, now)))).toISOString();
    trial.ends = new Date(deadline(trial, now)).toISOString();
  }
  delete state.paused;
}

function closeIfDone(state: ClassState, now: number) {
  const trial = state.trial;
  if (!trial || trial.closed) return;
  if (trial.capacityPauses?.length) trial.ends = new Date(deadline(trial, now)).toISOString();
  if (now >= Date.parse(trial.ends)) {
    if (capacityPause(state.paused?.code)) clearPause(state, now);
    trial.closed = { at: trial.ends, reason: 'time' };
  } else if (trial.pairs.length >= trialPairs && trial.pairs.every(pair => pair.runs.every(Boolean))) {
    trial.closed = { at: new Date(now).toISOString(), reason: 'pairs' };
  }
}

function remember(file: AdaptiveFile, name: string, state: ClassState, reason: Change['reason'], at: string) {
  if (!state.applied || (state.applied.source !== 'automatic' && reason !== 'invalid') || !state.trial) return;
  (file.changes ??= []).unshift({ class: name, signalKind: state.trial.signalKind, basis: state.trial.basis ?? 'confirmed', provider: state.trial.provider, saved: state.trial.saved, level: state.applied.level, reason, at });
  file.changes.splice(500);
}

function stop(state: ClassState, at: string) {
  state.mode = 'off';
  delete state.applied;
  clearPause(state, Date.parse(at));
  delete state.undone;
  delete state.dismissed;
  if (state.trial && !state.trial.closed) state.trial.closed = { at, reason: 'stopped' };
}

// Replacing this one field retires any previous stop. Never keep a separate retry queue.
function transition(state: ClassState, source: Source) {
  state.source = source;
  state.revision++;
}

function reconcileRoute(file: AdaptiveFile, name: string, state: ClassState, config: Config, cls: Class | undefined, now: number) {
  if (state.mode === 'off' || (cls && state.route && primaryKey(config, cls) === state.route)) return false;
  if (cls && file.mode && state.source?.kind === 'custom' && state.mode === 'recommend') {
    state.route = primaryKey(config, cls);
    return true;
  }
  const at = new Date(now).toISOString();
  remember(file, name, state, 'route_changed', at);
  stop(state, at);
  state.disabled = { code: 'route_changed', at };
  return true;
}

function trialMode(mode?: Mode) {
  return mode === 'experiment' || mode === 'automatic';
}

function enroll(state: ClassState, cls: Class, eligibility: Eligibility, candidate: string, now: number) {
  const primary = cls.routes[0];
  if (state.trial?.closed) {
    const { provider, model, saved, candidate, started, closed } = state.trial;
    state.prior = { signalKind: state.trial.signalKind, basis: state.trial.basis ?? 'confirmed', provider, model, saved, candidate, started, closed };
  }
  state.mode = 'experiment';
  state.trial = {
    id: 't_' + randomUUID(), started: new Date(now).toISOString(), ends: new Date(now + trialDays * dayMs).toISOString(),
    saved: primary.effort!, candidate, model: eligibility.exactModel!, provider: eligibility.provider!,
    basis: eligibility.basis, catalogRevision: eligibility.catalogRevision, pairs: [],
    ...(eligibility.basis === 'requested' && { versions: eligibility.versions,
      higher: eligibility.ordered!.findLast(level => level === primary.effort || level === candidate) }),
  };
  delete state.disabled;
  delete state.dismissed;
  delete state.undone;
}

function savedClass(file: AdaptiveFile, config: Config, cls: Class, now: number): ClassState {
  const state: ClassState = Object.hasOwn(file.classes, cls.name) ? file.classes[cls.name] :
    { mode: 'off', revision: 0, source: { kind: 'follows' } };
  reconcileRoute(file, cls.name, state, config, cls, now);
  closeIfDone(state, now);
  return state;
}

// Reads project the standing choice without writing. A new/waiting class joins under the
// same lock as its first eligible dispatch, with the actual connection, catalog and meter.
function currentClass(file: AdaptiveFile, config: Config, cls: Class, eligibility: Eligibility, now: number,
  state = savedClass(file, config, cls, now)): ClassState {
  if (cls.routes.length && state.source?.kind === 'follows' && file.mode && file.mode !== 'off' && !trialMode(state.mode)) {
    state.route = primaryKey(config, cls);
    state.mode = 'recommend';
    if (trialMode(file.mode) && eligibility.ok && !state.trial?.invalid) enroll(state, cls, eligibility, eligibility.neighbours[0], now);
  }
  return state;
}

/**
 * Persist route reconciliation for a config about to be saved. Without it, the read-only view and dispatch would only
 * notice a primary edit until the next save, and saving the old primary back would restore Automatic or reopen a trial.
 * The caller holds the config write lock, so this takes only the state lock. Unreadable state is left for the view to report.
 */
export async function reconcileSavedRoutes(config: Config, now = Date.now()): Promise<void> {
  await withLock(adaptivePath(), () => {
    let file: AdaptiveFile;
    try {
      file = readAdaptive({ readOnly: false });
    } catch (error) {
      if (error instanceof AdaptiveStateError) return;
      throw error;
    }
    let changed = false;
    for (const [name, state] of Object.entries(file.classes)) {
      const cls = config.classes.find(candidate => candidate.name === name);
      if (reconcileRoute(file, name, state, config, cls, now)) {
        state.revision++;
        changed = true;
      }
    }
    if (changed) atomicJson(adaptivePath(), file);
  });
}

// ---------- Results ----------

function runIndex(): Map<string, RunLog> {
  return new Map(readRuns(Number.MAX_SAFE_INTEGER, { readOnly: true, logOrder: true }).map(run => [run.run, run]));
}

export function trialResult(state: ClassState, file: AdaptiveFile, runs = runIndex()): TrialResult | undefined {
  return state.trial && evaluateTrial(state.trial, runs, Object.values(file.evidence));
}

function adoptedDrop(state: ClassState, file: AdaptiveFile, result: TrialResult, runs: Map<string, RunLog>) {
  const adopted = state.applied?.runs ?? [];
  if (!adopted.length) return false;
  const evidence = activeEvidence(Object.values(file.evidence));
  const reruns = rerunIndex(runs.values());
  const jobs = adopted.map((run, index) => jobResult(run, state.applied!.level, runs, reruns, evidence,
    { group: '', pair: index, slot: 0 }, (run, level) => category(run, level, state.trial)));
  return recentDrop(jobs, result.saved);
}

// Process each append once under the state lock. Resume must not replay an old mismatch.
function checkRequestedRuns(state: ClassState, trial: Trial, runs: Map<string, RunLog>, now: number) {
  const cursor = trial.lastCheckedRun;
  let seen = !cursor || !runs.has(cursor);
  for (const run of runs.values()) {
    if (!seen) {
      seen = run.run === cursor;
      continue;
    }
    const first = run.attempts[0];
    const slot = first?.adaptive;
    if (slot?.trial !== trial.id || slot.basis !== 'requested') continue;
    trial.lastCheckedRun = run.run;
    const issue = first.trialIssue ?? (first.outcome === 'ok' ? requestedIssue(first, trial, slot.level) : undefined);
    const code = first.outcome === 'cap' ? 'cap' : issue;
    if (code && (!state.paused || (code !== 'cap' && capacityPause(state.paused.code)))) {
      pause(state, code, now, undefined, slot.member, first.resetAt);
      Object.assign(state.paused!, { setting: first.setting, reportedVersion: first.reportedVersion,
        previousVersion: trial.versions?.[(slot.member ?? 1) - 1], level: slot.level,
        reportedModel: first.reportedModel, conflict: first.conflict });
    }
    if (!code && first.outcome === 'ok' && run.outcome === 'ok' && !run.cancelled && run.attempts.length === 1) {
      trial.signalKind ??= first.signal!.kind;
    }
  }
  return cursor !== trial.lastCheckedRun;
}

/** Automatic gives way the moment its evidence no longer qualifies. Manual choices stay, with a warning. */
function reconcileAutomatic(name: string, state: ClassState, file: AdaptiveFile, runs: Map<string, RunLog>, now: number,
  eligibility?: Eligibility): boolean {
  const trial = state.trial;
  let checked: TrialResult | undefined;
  let changed = false;
  if (trial?.basis === 'requested') {
    if (trial.invalid || !trialMode(state.mode)) return false;
    const at = new Date(now).toISOString();
    changed = checkRequestedRuns(state, trial, runs, now);
    const result = trialResult(state, file, runs)!;
    checked = result;
    if (result.firstPassPairs && !trial.firstPassPairs) {
      trial.firstPassPairs = result.firstPassPairs;
      changed = true;
    }
    if (result.separation?.status === 'invalid') {
      remember(file, name, state, 'invalid', at);
      trial.invalid = result.separation;
      trial.invalidReason = trial.firstPassPairs ? 'lost_separation' : 'no_separation';
      if (state.applied) trial.reversed = true;
      trial.closed = { at, reason: 'invalid' };
      delete state.applied;
      clearPause(state, now);
      state.mode = 'experiment';
      return true;
    }
  }
  if (file.mode === 'automatic' && state.source?.kind === 'follows' && state.mode === 'experiment' &&
      state.trial?.closed && !state.applied && !state.paused && eligibility && supported(state.trial, eligibility)) {
    const result = checked ?? trialResult(state, file, runs)!;
    if (!result.gates.qualifies || result.jobs.some(job => job.category === 'pending') ||
        state.dismissed === result.evidence || state.undone) return changed;
    const at = new Date(now).toISOString();
    state.mode = 'automatic';
    state.applied = { basis: state.trial.basis ?? 'confirmed', source: 'automatic', level: state.trial.candidate, evidence: result.evidence, at };
    remember(file, name, state, 'winner', at);
    return true;
  }
  if (state.mode !== 'automatic' || state.applied?.source !== 'automatic') return changed;
  const result = checked ?? trialResult(state, file, runs);
  const failure = !result ? 'sparse' : result.gates.failure ?? (adoptedDrop(state, file, result, runs) ? 'drop' : undefined);
  if (!failure) return changed;
  remember(file, name, state, 'quality', new Date(now).toISOString());
  delete state.applied;
  pause(state, failure, now);
  return true;
}

// ---------- Dispatch ----------

export const groupKey = (job: Pick<Job, 'platform' | 'origin' | 'prompt'>, member?: number) =>
  [job.platform, job.origin?.agentId ?? '', sizeBand(Buffer.byteLength(job.prompt)), ...(member ? [member] : [])].join('|');
const taskKey = (job: Pick<Job, 'platform' | 'origin'>) => job.origin?.taskId ? `${job.platform}:${job.origin.taskId}` : null;

export function adaptiveCandidate(job: Job): boolean {
  return !job.effortOverride && !job.resume && !job.noTools && !job.omitContent;
}

function pause(state: ClassState, code: PauseCode, now: number, remaining?: number, member?: number, resetAt?: string) {
  if (state.paused) clearPause(state, now);
  state.paused = { code, member, at: new Date(now).toISOString(), ...(remaining === undefined ? {} : { remaining }) };
  if (capacityPause(code)) {
    if (resetAt && Number.isFinite(Date.parse(resetAt))) state.paused.resetAt = resetAt;
    startInterval(state);
  }
}

function canResume(state: ClassState) {
  const trial = state.trial;
  return trial && !trial.invalid && state.paused?.code !== 'signal_changed' &&
    (state.mode === 'experiment' && !trial.closed || trial.basis === 'requested' && !!state.applied);
}

function supported(trial: Trial, eligibility: Eligibility) {
  return !trial.invalid && (trial.basis ?? 'confirmed') === (eligibility.basis ?? 'confirmed') && eligibility.ok && trial.provider === eligibility.provider && trial.model === eligibility.exactModel &&
    eligibility.neighbours.includes(trial.candidate) &&
    trial.catalogRevision === eligibility.catalogRevision;
}

function resumeCapacity(file: AdaptiveFile, name: string, state: ClassState, eligibility: Eligibility,
  runs: Map<string, RunLog>, checkedAt: number, now: number) {
  const { trial, paused } = state;
  if (!trial || !paused || !capacityPause(paused.code) || !canResume(state) || state.source?.kind === 'pending' ||
      !(checkedAt >= Date.parse(paused.at) && checkedAt <= now && now - checkedAt < usageCacheMs) ||
      paused.member !== eligibility.member) return;
  if (capacityPause(eligibility.code)) {
    if (eligibility.resetAt && Date.parse(eligibility.resetAt) > now) paused.resetAt = eligibility.resetAt;
    paused.remaining = eligibility.remaining;
    return;
  }
  if (!supported(trial, eligibility) || trialResult(state, file, runs)?.decline) return;
  clearPause(state, now);
  state.revision++;
  (file.changes ??= []).unshift({ class: name, reason: 'resumed', at: new Date(now).toISOString(),
    provider: trial.provider, saved: trial.saved, level: trial.candidate, remaining: eligibility.remaining });
  file.changes.splice(500);
}

type DispatchInput = {
  checkedAt: number;
  account: Account;
  route: Route & { group?: string };
  groupChecks?: Map<string, Preflight | undefined>;
  resolved: Route;
  preflight: Extract<Preflight, { ok: true }>;
  job: Job;
  run: string;
  now?: number;
};

// Manual routing checks only the first member. Keep the other members' last normal model checks
// separate from adaptive.json so viewing eligibility never enrolls or mutates a trial.
function catalogPath(config: Config, cls: Class, account: Account) {
  const key = createHash('sha256').update(JSON.stringify([primaryKey(config, cls), usageConnection(account)])).digest('hex');
  return statePath('adaptive-catalog-' + key + '.json');
}

export function cacheManualCatalog(config: Config, account: Account, models: Model[] | null) {
  if (account.provider !== 'claude') return;
  for (const cls of config.classes) {
    const route = cls.routes[0];
    if (!route || !('group' in route)) continue;
    const group = config.groups?.find(item => item.name === route.group);
    if (!group || group.mode === 'auto' || !group.accounts.includes(account.id)) continue;
    const entry = models?.find(item => item.id === route.model);
    const comparison = entry?.comparison;
    const usable = comparison && isModel(comparison.exactModel) && comparison.ordered.every(isLevel) && isVersion(entry.cliVersion);
    atomicJson(catalogPath(config, cls, account), usable ? {
      id: route.model, label: '', comparison, efforts: comparison.ordered, cliVersion: entry.cliVersion,
      effortOverride: entry.effortOverride === true, setting: entry.setting,
    } : null);
  }
}

function manualCatalog(config: Config, cls: Class, id: string) {
  const account = config.accounts.find(item => item.id === id);
  if (!account) return;
  const raw = readPrivate(catalogPath(config, cls, account), { readOnly: true, maxBytes: 4096 });
  const entry = raw && JSON.parse(raw);
  if (entry) return [entry];
}

function quickMode(className: string): Mode | undefined {
  const file = readAdaptive();
  const state = file.classes[className];
  return (!state || state.source?.kind === 'follows') && trialMode(file.mode) ? file.mode : state?.mode;
}

/**
 * Decide the thinking level for one primary attempt. Returns undefined to run the saved route unchanged.
 * Reserves a trial slot atomically, so concurrent jobs never share a slot or exceed the pair limit.
 */
export async function adaptiveDispatch(className: string, input: DispatchInput): Promise<AdaptiveSlot | undefined> {
  const mode = quickMode(className);
  if (mode !== 'experiment' && mode !== 'automatic') return;
  return updateAdaptive(file => {
    const now = input.now ?? Date.now();
    const runs = runIndex();
    const config = loadConfig();
    const cls = config?.classes.find(candidate => candidate.name === className);
    if (!config || !cls) return;
    const primary = cls.routes[0];
    const account = config.accounts.find(item => item.id === input.account.id);
    const group = primary && 'group' in primary ? config.groups?.find(item => item.name === primary.group) : undefined;
    const member = group && group.accounts.indexOf(input.account.id) + 1;
    if (!primary || ('account' in primary ? primary.account !== input.account.id || input.route.group :
        primary.group !== input.route.group || !member || (group?.mode !== 'auto' && member !== 1)) ||
        !account || usageConnection(absoluteAccount(account)) !== usageConnection(input.account) ||
        input.route.model !== primary.model || input.route.effort !== primary.effort) return;
    const previous = file.classes[className];
    const capacity = scopedCapacity(account, input.resolved, input.preflight.windows);
    const catalog = (check?: Preflight) => check?.ok ? [{ id: primary.model, label: '',
      efforts: check.efforts ?? [], comparison: check.comparison, cliVersion: check.cliVersion, effortOverride: check.effortOverride, setting: check.setting }] : undefined;
    let eligibility: Eligibility;
    let recovery: Eligibility | undefined;
    if (group && group.mode === 'auto') {
      // Reuse the router's checks in saved order. Never probe or rotate to fill a pair.
      const members = group.accounts.map(id => {
        const check = input.groupChecks?.get(id);
        const resolved = { ...input.resolved, account: id, model: check?.ok && check.model || primary.model };
        return { catalog: catalog(check), capacity: check?.ok ? scopedCapacity(account, resolved, check.windows) : undefined };
      });
      eligibility = primaryEligibility(config, cls, { selected: member, members });
      // The group can select a different member this time. Only the original meter can lift its pause.
      if (previous?.paused?.member && previous.paused.member !== member && eligibility.ok) {
        recovery = primaryEligibility(config, cls, { members }, previous.paused.member);
      }
    } else {
      eligibility = primaryEligibility(config, { ...cls, routes: [{ account: account.id, model: primary.model, effort: primary.effort }] },
        { capacity, catalog: catalog(input.preflight) });
      if (group) {
        const pinned = previous?.trial;
        if (!pinned || capacityPause(previous.paused?.code) || !trialMode(previous.mode) || previous.route !== primaryKey(config, cls)) {
          eligibility = primaryEligibility(config, cls, { selected: member, members: group.accounts.map(id =>
            id === account.id ? { catalog: catalog(input.preflight), capacity } : { catalog: manualCatalog(config, cls, id) }) });
        } else if (pinned.basis !== 'requested' || (eligibility.versions && pinned.versions?.[0] === eligibility.versions[0])) {
          eligibility.catalogRevision = pinned.catalogRevision;
          eligibility.versions = pinned.versions;
        }
      }
    }
    const oldTrial = previous?.trial;
    const oldMode = previous?.mode;
    const state = currentClass(file, config, cls, eligibility, now);
    if (oldTrial !== state.trial || oldMode !== state.mode) {
      state.revision++;
      file.classes[className] = state;
    }
    const trial = state.trial;
    if (!trial || account.provider !== trial.provider || !trialMode(state.mode)) return;
    const { saved, candidate } = trial;
    if (reconcileAutomatic(className, state, file, runs, now, eligibility)) state.revision++;
    if (state.paused && trial.model === input.resolved.model && saved === primary.effort) {
      resumeCapacity(file, className, state, recovery ?? eligibility, runs, input.checkedAt, now);
    }
    if (state.paused || (trial.closed && !state.applied)) return;
    if (trial.model !== input.resolved.model || saved !== primary.effort || !supported(trial, eligibility)) {
      const changed = trial.versions?.findIndex((version, i) => version !== eligibility.versions?.[i]) ?? -1;
      const issue = eligibility.reason === 'override' || eligibility.reason === 'version_unknown' ? eligibility.reason
        : trial.model !== input.resolved.model || eligibility.reason === 'group_models' ? 'model'
        : changed >= 0 && eligibility.versions ? 'version_changed' : undefined;
      const code = capacity.code ?? (trial.basis === 'requested' && issue || 'unsupported');
      let affected = capacity.code ? member : group && code === 'version_changed' ? changed + 1 : eligibility.member ?? member;
      let reportedModel = input.resolved.model;
      if (code === 'model' && group && input.groupChecks) {
        // Enrollment compares members to the first. During a trial the first can drift too.
        for (const [index, id] of group.accounts.entries()) {
          const check = input.groupChecks.get(id);
          const model = check?.ok && check.comparison?.exactModel;
          if (isModel(model) && model !== trial.model) {
            affected = index + 1;
            reportedModel = model;
            break;
          }
        }
      }
      pause(state, code, now, capacity.code ? capacity.remaining : undefined, affected, capacity.resetAt);
      if (code === 'version_changed') Object.assign(state.paused!, {
        previousVersion: trial.versions![changed], reportedVersion: eligibility.versions![changed],
      });
      if (code === 'override') state.paused!.setting = eligibility.setting;
      if (code === 'model' && isModel(reportedModel) && reportedModel !== trial.model) {
        state.paused!.reportedModel = reportedModel;
      }
      state.revision++;
      return;
    }
    const basis = trial.basis ?? 'confirmed';
    const binding = { basis, ...(basis === 'requested' && { member, trial: trial.id, signalKind: trial.signalKind }) };
    if (state.applied) {
      const adopted = state.applied.runs ??= [];
      adopted.push(input.run);
      if (adopted.length > maxAdoptedRuns) adopted.splice(0, adopted.length - maxAdoptedRuns);
      return { ...binding, kind: state.applied.source, level: state.applied.level, saved };
    }
    const result = evaluateTrial(trial, runs, Object.values(file.evidence));
    if (result.decline) { pause(state, 'decline', now); state.revision++; return; }
    const task = taskKey(input.job);
    if (task) {
      for (const [index, pair] of trial.pairs.entries()) {
        const slot = pair.tasks?.indexOf(task) ?? -1;
        if (slot !== -1 && pair.runs[slot]) {
          return { ...binding, kind: 'trial', level: pair.order[slot], saved, trial: trial.id, pair: index, slot: slot as 0 | 1,
            root: pair.runs[slot]! };
        }
      }
    }
    const key = groupKey(input.job, member);
    let index = trial.pairs.findIndex(pair => pair.group === key && pair.runs.some(run => run === null));
    if (index === -1) {
      if (trial.pairs.length >= trialPairs) return;
      const order: [Level, Level] = randomInt(2) ? [saved, candidate] : [candidate, saved];
      index = trial.pairs.push({ group: key, order, runs: [null, null], tasks: [null, null] }) - 1;
    }
    const pair = trial.pairs[index];
    const slot = pair.runs[0] === null ? 0 : 1;
    pair.runs[slot] = input.run;
    (pair.tasks ??= [null, null])[slot] = task;
    closeIfDone(state, now);
    return { ...binding, kind: 'trial', level: pair.order[slot], saved, trial: trial.id, pair: index, slot };
  });
}

// The log is the completion order. A delayed writer may find a later pair already present.
export async function adaptiveAppended(name: string, attempt: RouteLog, now = Date.now()) {
  const slot = attempt.adaptive;
  if (slot?.basis !== 'requested') return;
  await updateAdaptive(file => {
    const state = file.classes[name];
    const trial = state?.trial;
    if (!trial || trial.id !== slot.trial || !trialMode(state.mode) || trial.invalid) return;
    const runs = runIndex();
    if (reconcileAutomatic(name, state, file, runs, now)) state.revision++;
  });
}

/** After an adaptive attempt: a setting the provider didn't confirm, or a cap, pauses the trial. */
export async function adaptiveFinished(className: string, attempt: RouteLog, now = Date.now(), member?: number): Promise<void> {
  const slot = attempt.adaptive;
  if (!slot || slot.kind !== 'trial' || slot.basis === 'requested') return;
  const model = attempt.modelConfirmed !== true || attempt.modelRan !== (attempt.resolvedModel ?? attempt.model);
  const level = attempt.effortConfirmed !== true || attempt.effortRan !== slot.level;
  const mismatch = attempt.outcome === 'ok' && (model || level);
  const code: PauseCode | undefined = attempt.outcome === 'cap' ? 'cap' : mismatch ? 'mismatch' : undefined;
  if (!code) return;
  await updateAdaptive(file => {
    const state = file.classes[className];
    if (!state?.trial || state.trial.id !== slot.trial || state.mode !== 'experiment' || state.applied ||
        (state.paused && !(mismatch && capacityPause(state.paused.code)))) return;
    pause(state, code, now, undefined, member, attempt.resetAt);
    if (mismatch) state.paused!.field = model && level ? 'model and level' : model ? 'model' : 'level';
    state.revision++;
  });
}

/** A refusal on the primary must not let a fallback reserve a trial slot. */
export async function adaptivePrimaryRefused(className: string, code: 'cap' | 'unsupported' | 'unknown_capacity' | 'version_unknown' | 'rejected' = 'cap', member?: number, resetAt?: string, now = Date.now()): Promise<void> {
  if (!trialMode(quickMode(className))) return;
  await updateAdaptive(file => {
    const state = file.classes[className];
    if (!state?.trial || state.trial.invalid || !trialMode(state.mode)) return;
    if (state.paused) {
      if (capacityPause(state.paused.code) && state.paused.member === member && code === 'cap' && resetAt && Date.parse(resetAt) > now) {
        state.paused.resetAt = resetAt;
        state.paused.remaining = 0;
      }
      return;
    }
    if (state.trial.closed && !(state.applied && state.trial.basis === 'requested')) return;
    const requestedOnly = code === 'version_unknown' || code === 'rejected';
    pause(state, requestedOnly && state.trial.basis !== 'requested' ? 'unsupported' : code, now, undefined, member, resetAt);
    state.revision++;
  });
}

/** One clean repository whose full HEAD moved during the run. Anything else leaves no exact change. */
export function changeSha(start: Repo[], end: Repo[]): string | undefined {
  if (start.length !== 1 || end.length !== 1) return;
  const [before] = start;
  const [after] = end;
  if (before.unknown || after.unknown || before.cwd !== after.cwd || after.status !== '') return;
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(after.head) || after.head === before.head) return;
  return after.head;
}

/** One clean repository whose HEAD didn't move, so a checked planning result can bind to the run itself. */
export function unchangedRun(start: Repo[], end: Repo[]): boolean {
  if (start.length !== 1 || end.length !== 1) return false;
  const [before] = start;
  const [after] = end;
  return !before.unknown && !after.unknown && before.cwd === after.cwd && before.status === '' && after.status === '' &&
    /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(after.head) && after.head === before.head;
}

// ---------- Settings view and actions ----------

export type View = {
  source?: Source;
  workspace?: Mode;
  prior?: ClassState['prior'];
  changes?: (Change & { live?: boolean; revision?: number })[];
  class: string;
  revision: number;
  configRevision: string;
  mode: Mode;
  eligibility: Eligibility;
  /** The primary route's saved thinking level, whatever it is (`default` when the route uses the model's default). */
  saved?: string;
  candidate?: Level;
  /** The current primary's model and provider (`group` for a group route). Trial evidence keeps its model in `trial.model`. */
  model?: string;
  provider?: string;
  /** What the next eligible job runs. `random` while a trial assigns levels. Off or ineligible, the saved level. */
  next: string | 'random' | null;
  /** A qualifying closed trial's level, or in Recommend, the level comparable history suggests. Never changes what runs. */
  suggested: Level | null;
  /** Where `suggested` comes from. Only a trial suggestion can be applied or adopted. */
  suggestedSource: 'trial' | 'history' | null;
  applied?: ClassState['applied'] & { qualifies: boolean };
  paused?: ClassState['paused'];
  capacityCutoff?: number;
  disabled?: ClassState['disabled'];
  dismissed: boolean;
  undone: boolean;
  trial?: Omit<Trial, 'pairs'> & { pausedMs: number; pairs: { total: number; complete: number; incomplete: number; jobs: number } };
  /** For a paused trial: Resume needs the primary's last checked capacity above 20%. */
  resume?: { allowed: boolean; remaining?: number };
  result?: Omit<TrialResult, 'jobs'> & { jobs: TrialResult['jobs'] };
  history: HistoryResult & { since: string };
  error?: string;
};

type Context = Facts & { now?: number };
type Snapshot = ReturnType<typeof settingsSnapshot>;

// One config/state snapshot for the list. Read runs only if a current decision needs evaluation.
type ReadFacts = (snapshot: Snapshot, cls: Class) => Facts;

// A scheduled read has no authority to change the route, enroll a class or reserve a job.
// Reread the connection, pause and meter inside the same locks as a manual Resume.
export async function recheckCapacity(revision: string, names: string[], facts: ReadFacts) {
  await updateAdaptive(file => {
    const snapshot = settingsSnapshot({ readOnly: true });
    if (snapshot.revision !== revision) return;
    const now = Date.now();
    const runs = runIndex();
    for (const name of names) {
      const cls = snapshot.config.classes.find(item => item.name === name);
      const state = file.classes[name];
      const pause = state?.paused;
      if (!cls || !pause || !capacityPause(pause.code) || state.route !== primaryKey(snapshot.config, cls)) continue;
      closeIfDone(state, now);
      if (reconcileAutomatic(name, state, file, runs, now)) state.revision++;
      if (state.paused !== pause) continue;
      const inputs = facts(snapshot, cls);
      const reading = inputs.members ? inputs.members[(pause.member ?? 1) - 1] : inputs;
      if (reading?.checkedAt === undefined) continue;
      const eligibility = primaryEligibility(snapshot.config, cls, inputs, pause.member);
      resumeCapacity(file, name, state, eligibility, runs, reading.checkedAt, now);
    }
  });
}

// Either independent read can arrive last. Recheck the standing choice and capacity
// under the same locks as dispatch. Never restart an existing trial or change a custom class.
export async function enrollWaiting(facts: ReadFacts) {
  if (!trialMode(readAdaptive().mode)) return;
  await withConfigWrite(() => withLock(adaptivePath(), () => {
    const file = readAdaptive();
    if (!trialMode(file.mode)) return;
    const snapshot = settingsSnapshot({ readOnly: true });
    let changed = false;
    for (const cls of snapshot.config.classes) {
      const prior = file.classes[cls.name];
      if (prior && (prior.source?.kind !== 'follows' || trialMode(prior.mode) || prior.trial?.invalid)) continue;
      const eligibility = primaryEligibility(snapshot.config, cls, facts(snapshot, cls));
      if (!eligibility.ok) continue;
      const state = currentClass(file, snapshot.config, cls, eligibility, Date.now());
      if (state.mode !== 'experiment') continue;
      state.revision++;
      file.classes[cls.name] = state;
      changed = true;
    }
    if (changed) atomicJson(adaptivePath(), file);
  }));
}

export function availability(snapshot: Snapshot, facts: ReadFacts, file = readAdaptive()) {
  const { config, revision: configRevision } = snapshot;
  let trials = false;
  const now = Date.now();
  let byClass: Map<string, Map<string, RunLog>> | undefined;
  function classRuns(name: string) {
    if (!byClass) {
      byClass = new Map();
      for (const run of readRuns(Number.MAX_SAFE_INTEGER, { readOnly: true, logOrder: true })) {
        if (!byClass.has(run.class)) byClass.set(run.class, new Map());
        byClass.get(run.class)!.set(run.run, run);
      }
    }
    return byClass.get(name) ?? new Map<string, RunLog>();
  }
  const classes = config.classes.map(cls => {
    const route = cls.routes[0];
    const provider = !route ? undefined : 'group' in route ? 'group' :
      config.accounts.find(account => account.id === route.account)?.provider;
    const inputs = facts(snapshot, cls);
    if (provider === 'codex' && inputs.catalog?.some(entry => entry.comparison?.confirmable)) trials = true;
    const eligibility = primaryEligibility(config, cls, inputs, file.classes[cls.name]?.paused?.member);
    if (eligibility.provider !== 'codex' && eligibility.catalogRevision && eligibility.reason !== eligibility.provider) trials = true;
    // Project inheritance on a copy. The locked write must start from the real
    // setting, or a preview can become a stopped trial in the class history.
    const savedMode = file.classes[cls.name]?.mode;
    const saved = savedClass(file, config, cls, now);
    file.classes[cls.name] = saved;
    const state = currentClass(file, config, cls, eligibility, now, trialMode(saved.mode) ? saved : { ...saved });
    const excludeMode: Mode = saved.source?.kind === 'custom' ? saved.mode :
      route && savedMode === 'recommend' ? 'recommend' : 'off';
    const trial = state.trial;
    const projected = !!trial && trial !== saved.trial;
    const current = trial && (state.mode === 'experiment' || state.mode === 'automatic');
    if (state.mode === 'automatic' || trial?.basis === 'requested') {
      reconcileAutomatic(cls.name, state, file, classRuns(cls.name), now);
    }
    const valid = current && supported(trial, eligibility);
    const result = valid && trial.closed && !state.applied && !state.paused ? trialResult(state, file, classRuns(cls.name)) : undefined;
    const automatic = state.mode === 'experiment' && !!result?.gates.qualifies && result.evidence !== state.dismissed &&
      !result.jobs.some(job => job.category === 'pending');
    const experiment = eligibility.ok && !current;
    const carry = !!current && !projected && (!!trial.invalid || !trial.closed || (state.source?.kind !== 'custom' && state.applied?.source !== 'manual'));
    return { class: cls.name, provider, model: route?.model, saved: route?.effort ?? 'default', mode: state.mode,
      source: state.source!, revision: state.revision, excludeMode, projected, carry, closed: !!current && !!trial.closed,
      winner: automatic && !state.undone ? result?.evidence : undefined, undone: !!state.undone,
      signalKind: current ? trial.signalKind : undefined,
      invalidReason: current ? trial.invalidReason : undefined, reversed: current ? trial.reversed : undefined,
      basis: current ? trial.basis ?? 'confirmed' : eligibility.basis,
      separation: current && trial.basis === 'requested' ? trialResult(state, file, classRuns(cls.name))?.separation : undefined,
      candidate: current ? trial.candidate : undefined, applied: state.applied?.level,
      next: valid && !state.paused ? state.applied?.level ?? (trial.closed ? trial.saved : 'random') : route?.effort ?? 'default',
      paused: state.paused, capacityCutoff: capacityCutoff(state), neighbours: eligibility.neighbours, eligibility,
      modes: { off: true, recommend: true, history: true, experiment, automatic },
      reasons: { experiment: eligibility.reason, automatic: automatic ? undefined : 'winner_required' } };
  });
  const mode = file.mode ?? 'off';
  const revision = createHash('sha256').update(JSON.stringify([configRevision, mode, trials, classes])).digest('hex');
  return { configRevision, revision, mode, trials, classes, configured: file.mode !== undefined };
}

export type WorkspaceAction = { revision: string } & (
  { action: 'stop' } | { action: 'set'; mode: Mode; keep: boolean; pairs: Record<string, Level>; included?: string[] }
);

// The default and every choice commit together. Stop first journals the outstanding
// operations, so an interrupted write leaves exactly those IDs available for recovery.
export async function setWorkspace(action: WorkspaceAction, facts: ReadFacts): Promise<string[]> {
  return updateAdaptive(file => {
    const snapshot = settingsSnapshot();
    const view = availability(snapshot, facts, file);
    if (action.revision !== view.revision) throw new AdaptiveConflict('Some classes changed after you opened this. Check the list and try again.');
    const target = action.action === 'stop' ? 'off' : action.mode;
    const comparing = trialMode(target);
    const active = new Set(view.classes.map(row => row.class));
    let included: Set<string> | undefined;
    if (action.action === 'set' && action.included !== undefined) {
      const names = action.included;
      if (!comparing || !Array.isArray(names) || !names.length) throw new AdaptiveInvalid('Invalid class selection.');
      included = new Set(names);
      if (included.size !== names.length ||
          names.some(name => !active.has(name) || (action.keep && file.classes[name].source?.kind === 'custom'))) {
        throw new AdaptiveInvalid('Invalid class selection.');
      }
    }
    if (comparing && !view.trials) throw new AdaptiveConflict('The trial can’t start until its checks pass.');
    const choices = new Map(action.action === 'set' ? Object.entries(action.pairs) : []);
    const pending: string[] = [];
    const now = Date.now();
    const at = new Date(now).toISOString();
    file.mode = target;
    // A removed class has no row in the sheet. A new default still retires its old ID.
    for (const [name, state] of Object.entries(file.classes)) {
      if (!active.has(name) && state.source?.kind === 'pending') {
        stop(state, at);
        transition(state, { kind: 'follows' });
      }
    }
    for (const [index, row] of view.classes.entries()) {
      const cls = snapshot.config.classes[index];
      const state = file.classes[cls.name];
      if (included && !included.has(cls.name)) {
        if (row.source.kind === 'custom') continue;
        if (row.excludeMode === 'recommend') {
          state.mode = 'recommend';
          state.route = primaryKey(snapshot.config, cls);
        } else {
          remember(file, cls.name, state, 'stop', at);
          stop(state, at);
        }
        transition(state, { kind: 'custom' });
        continue;
      }
      if (action.action === 'set' && action.keep && row.source.kind === 'custom') continue;
      if (action.action === 'stop' && state.mode !== 'off') {
        const id = randomUUID();
        transition(state, { kind: 'pending', id });
        pending.push(id);
        continue;
      }
      transition(state, { kind: 'follows' });
      if (comparing && row.carry) {
        if (target === 'experiment' && state.mode === 'automatic') {
          remember(file, cls.name, state, target, at);
          delete state.applied;
          state.mode = 'experiment';
        } else if (target === 'automatic' && row.winner && state.trial) {
          state.mode = 'automatic';
          state.applied = { basis: state.trial.basis ?? 'confirmed', source: 'automatic', level: state.trial.candidate, evidence: row.winner, at };
          remember(file, cls.name, state, 'winner', at);
        }
        continue;
      }
      remember(file, cls.name, state, target, at);
      stop(state, at);
      if (target === 'off' || !cls.routes.length) continue;
      state.route = primaryKey(snapshot.config, cls);
      delete state.disabled;
      if (comparing && row.eligibility.ok && !state.trial?.invalid) {
        const candidate = choices.get(cls.name) ?? row.neighbours[0];
        if (!row.neighbours.includes(candidate)) throw new AdaptiveInvalid('Choose one neighbour.');
        choices.delete(cls.name);
        enroll(state, cls, row.eligibility, candidate, now);
      } else state.mode = 'recommend';
    }
    if (choices.size) throw new AdaptiveInvalid('Choose one neighbour.');
    return pending;
  });
}

// A retry has no authority over the workspace default or any other class. Resolve
// the ID inside both locks, including when a newer stop targeted the same class.
export async function finishStop(id: string) {
  await updateAdaptive(file => {
    const match = Object.entries(file.classes).find(([, state]) =>
      state.source?.kind === 'pending' && state.source.id === id);
    if (!match) throw new AdaptiveConflict('Adaptive Thinking changed. Reload and try again.');
    const [name, state] = match;
    const at = new Date().toISOString();
    remember(file, name, state, 'stop_all', at);
    stop(state, at);
    transition(state, { kind: 'follows' });
  });
}

export function adaptiveView(className: string, facts: Context = {}, snapshot = settingsSnapshot({ readOnly: true })): View {
  const now = facts.now ?? Date.now();
  const { config, revision: configRevision } = snapshot;
  const cls = config.classes.find(candidate => candidate.name === className);
  const target = cls ?? { name: className, routes: [] };
  const since = now - trialDays * dayMs;
  let file: AdaptiveFile;
  try {
    file = readAdaptive();
  } catch {
    const eligibility = primaryEligibility(config, target, facts);
    return {
      class: className, revision: 0, configRevision, mode: 'off', eligibility, next: null, suggested: null, suggestedSource: null,
      dismissed: false, undone: false, history: { since: new Date(since).toISOString(), rows: [], unconfirmed: [], suggested: null }, error: 'state',
    };
  }
  const eligibility = primaryEligibility(config, target, facts, file.classes[className]?.paused?.member);
  const remaining = eligibility.remaining;
  const state: ClassState = cls ? currentClass(file, config, cls, eligibility, now) : { mode: 'off', revision: 0 };
  const revision = state.revision;
  const runs = runIndex();
  reconcileAutomatic(className, state, file, runs, now);
  const changes = file.changes?.map(event => {
    const owner = event.class === className ? state : file.classes[event.class];
    const live = event.reason === 'winner' && owner?.applied?.source === 'automatic' && owner.applied.at === event.at &&
      config.classes.some(item => item.name === event.class && primaryKey(config, item) === owner.route);
    const { class: name, saved, level, reason, at, provider, basis, signalKind, remaining } = event;
    return { class: name, saved, level, reason, at, basis, provider, signalKind, remaining, ...(live && { live, revision: owner.revision }) };
  });
  const result = trialResult(state, file, runs);
  // Saved and next always describe the current primary. A past trial keeps its own levels in `trial` and `result`.
  const primary = cls?.routes[0];
  const provider = !primary ? undefined : 'group' in primary ? 'group'
    : config.accounts.find(account => account.id === primary.account)?.provider;
  const saved = primary ? primary.effort ?? 'default' : undefined;
  const validPair = state.trial && supported(state.trial, eligibility);
  const qualifies = Boolean(result?.gates.qualifies && state.trial?.closed);
  const fromTrial = qualifies && validPair && !state.paused && result && state.mode !== 'off' && state.mode !== 'recommend' &&
    state.dismissed !== result.evidence ? state.trial!.candidate : null;
  const members = !primary ? [] : 'group' in primary
    ? config.groups?.find(group => group.name === primary.group)?.accounts ?? [] : [primary.account];
  const accounts = members.flatMap(id => config.accounts.find(account => account.id === id) ?? []);
  const model = eligibility.exactModel ?? primary?.model;
  const history = evaluateHistory({ className, accounts, model: model ?? '', alias: primary?.model, saved: saved ?? 'default',
    neighbours: eligibility.neighbours, runs: runs.values(), records: Object.values(file.evidence), since });
  // History is advisory: it shows only once a class opts in, and only Recommend puts it in the class summary.
  const fromHistory = state.mode !== 'off' ? history?.suggested ?? null : null;
  const suggested = state.mode === 'recommend' ? fromHistory : fromTrial;
  const next: View['next'] = !validPair || state.mode === 'off' ? saved ?? null
    : state.applied && !state.paused ? state.applied.level
    : state.mode === 'experiment' && state.trial && !state.trial.closed && !state.paused ? 'random'
    : saved ?? null;
  return {
    class: className, revision, configRevision, mode: state.mode, eligibility, source: state.source, workspace: file.mode ?? 'off', changes,
    saved, candidate: state.mode === 'recommend' ? history.candidate?.level : state.trial?.candidate,
    // History and the summary follow the current primary, eligible or not. A past trial keeps its own model in `trial`.
    model, provider,
    next, suggested, suggestedSource: suggested ? state.mode === 'recommend' ? 'history' : 'trial' : null,
    applied: state.applied && { ...state.applied, runs: undefined, qualifies },
    paused: state.paused, capacityCutoff: capacityCutoff(state), disabled: state.disabled, prior: state.prior,
    dismissed: Boolean(result && state.dismissed === result.evidence),
    undone: Boolean(state.undone),
    trial: state.trial && { ...state.trial, pausedMs: pausedTime(state.trial, now), pairs: {
      total: state.trial.pairs.length,
      complete: result?.pairs.complete ?? 0,
      incomplete: result?.pairs.incomplete ?? 0,
      jobs: state.trial.pairs.reduce((sum, pair) => sum + pair.runs.filter(Boolean).length, 0),
    } },
    result,
    ...(state.paused && canResume(state)
      ? { resume: { allowed: !!validPair && !result?.decline, ...(remaining === undefined ? {} : { remaining }) } } : {}),
    history: { ...history, since: new Date(since).toISOString(), suggested: fromHistory },
  };
}

export type Action =
  | { action: 'mode'; mode: 'recommend' }
  | { action: 'mode'; mode: 'experiment'; levels: Level[]; confirm: true; catalogRevision: string }
  | { action: 'mode'; mode: 'automatic'; evidence: string; confirm: true }
  | { action: 'apply' | 'dismiss'; evidence: string }
  | { action: 'undo' | 'stop' | 'resume' };

export async function adaptiveAction(className: string, revision: number, configRevision: string, action: Action,
  context: Context | ((snapshot: Snapshot, cls: Class) => Context) = {}): Promise<void> {
  await updateAdaptive(file => {
    const snapshot = settingsSnapshot();
    if (snapshot.revision !== configRevision) throw new AdaptiveConflict(action.action === 'mode' && action.mode === 'experiment'
      ? 'The route or its levels changed. The experiment didn’t start.' : 'Saved classes changed. Reload and try again.');
    const cls = snapshot.config.classes.find(candidate => candidate.name === className);
    if (!cls) throw new AdaptiveInvalid('Unknown class');
    const facts = typeof context === 'function' ? context(snapshot, cls) : context;
    const now = facts.now ?? Date.now();
    const runs = runIndex();
    const current = Object.hasOwn(file.classes, className) ? file.classes[className] : undefined;
    if ((current?.revision ?? 0) !== revision) throw new AdaptiveConflict(action.action === 'mode' && action.mode === 'experiment'
      ? 'The results changed. The experiment didn’t start.' : 'Adaptive Thinking changed. Reload and try again.');
    const eligibility = primaryEligibility(snapshot.config, cls, facts, current?.paused?.member);
    const remaining = eligibility.remaining;
    const state = currentClass(file, snapshot.config, cls, eligibility, now);
    reconcileAutomatic(className, state, file, runs, now);
    const at = new Date(now).toISOString();
    const result = trialResult(state, file, runs);
    const qualifying = (evidence: string) => {
      if (state.mode !== 'experiment' || !state.trial?.closed || !result || result.evidence !== evidence || state.dismissed === evidence ||
          !result.gates.qualifies || state.applied || state.paused || !supported(state.trial, eligibility)) {
        throw new AdaptiveConflict(`Results changed. ${label(state.trial?.candidate)} wasn’t applied.`);
      }
      return { basis: state.trial.basis ?? 'confirmed', level: state.trial.candidate, evidence, at };
    };
    switch (action.action) {
      case 'mode':
        if (action.mode === 'recommend') {
          if (state.mode !== 'off') throw new AdaptiveConflict('Use Stop & revert before switching modes.');
          // Recommend belongs to the primary saved now, never to an earlier trial's route, so a later primary edit turns it off.
          state.mode = 'recommend';
          state.route = primaryKey(snapshot.config, cls);
          delete state.disabled;
        } else if (action.mode === 'experiment') {
          const primary = cls.routes[0];
          const saved = primary?.effort;
          if (action.levels.length !== 2 || !action.levels.every(isLevel) || !saved ||
              !action.levels.includes(saved) || action.levels[0] === action.levels[1]) throw new AdaptiveInvalid('Choose one neighbour.');
          if (action.catalogRevision !== eligibility.catalogRevision) {
            throw new AdaptiveConflict('The route or its levels changed. The experiment didn’t start.');
          }
          const candidate = action.levels.find(level => level !== saved)!;
          if (!eligibility.neighbours.includes(candidate)) throw new AdaptiveInvalid('Choose one neighbour.');
          if (!eligibility.ok || (!state.trial?.invalid && state.mode !== 'off' && state.mode !== 'recommend')) {
            throw new AdaptiveConflict('The results changed. The experiment didn’t start.');
          }
          state.route = primaryKey(snapshot.config, cls);
          enroll(state, cls, eligibility, candidate, now);
        } else {
          state.applied = { ...qualifying(action.evidence), source: 'automatic' };
          state.mode = 'automatic';
          remember(file, className, state, 'winner', at);
        }
        delete state.undone;
        break;
      case 'apply':
        state.applied = { ...qualifying(action.evidence), source: 'manual' };
        delete state.undone;
        break;
      case 'dismiss':
        if (!result || result.evidence !== action.evidence) throw new AdaptiveConflict('Results changed. Reload and try again.');
        state.dismissed = action.evidence;
        break;
      case 'undo':
        if (!state.applied && !(state.mode === 'automatic' && state.paused)) throw new AdaptiveConflict('Nothing to undo.');
        remember(file, className, state, 'undo', at);
        delete state.applied;
        clearPause(state, now);
        if (state.mode === 'automatic') state.mode = 'experiment';
        state.undone = at;
        break;
      case 'stop':
        remember(file, className, state, 'stop', at);
        stop(state, at);
        break;
      case 'resume':
        if (!state.paused || !state.trial || !canResume(state)) {
          throw new AdaptiveConflict('Nothing to resume.');
        }
        // A trial would pause again at the next job, so Resume waits for a confirmed reading above the limit.
        if (!supported(state.trial, eligibility) || result?.decline) {
          if (state.trial.provider !== 'codex' || (remaining !== undefined && remaining > 20)) throw new AdaptiveConflict('The trial can’t resume until its checks pass.');
          throw new AdaptiveConflict(remaining === undefined
            ? 'Codex hasn’t reported how much is left. Check the Codex account, then resume.'
            : `Codex has ${Math.round(remaining)}% left. You can resume above 20%.`);
        }
        clearPause(state, now);
        break;
    }
    if (action.action === 'stop' && state.source?.kind === 'pending') transition(state, { kind: 'follows' });
    else if (action.action === 'dismiss' || (action.action === 'resume' && state.source?.kind !== 'pending')) state.revision++;
    else transition(state, { kind: 'custom' });
    file.classes[className] = state;
  });
}

const label = (level?: Level) => level === 'xhigh' ? 'XHigh' : level ? level[0].toUpperCase() + level.slice(1) : 'The saved level';

// ---------- Evidence ----------

export type EvidenceInput = Omit<Evidence, 'at'>;

/** Record one judgment. Exact replays change nothing, older revisions are refused, and Automatic re-checks at once. */
export async function recordEvidence(input: EvidenceInput, now = Date.now(), facts?: ReadFacts): Promise<{ changed: boolean }> {
  const run = runIndex().get(input.run);
  if (!run) throw new AdaptiveInvalid('Unknown run');
  if (input.id === 'fix') {
    if (input.source !== 'user' || input.verdict !== null || input.changeSha !== undefined) throw new AdaptiveInvalid('Invalid fix link');
  } else if (input.id === 'first-pass') {
    if (input.source !== 'user' || input.changeSha !== undefined || input.rootRun !== undefined) throw new AdaptiveInvalid('Invalid feedback');
  } else if (input.source === 'test' || input.source === 'verifier') {
    if (input.verdict !== null && (!run.changeSha || input.changeSha !== run.changeSha || input.confirmed !== true)) {
      throw new AdaptiveInvalid('This check must match the exact change recorded for the run.');
    }
  } else if (input.source === 'task') {
    if (input.changeSha !== undefined || (input.verdict !== null && (!run.unchanged || input.confirmed !== true))) {
      throw new AdaptiveInvalid('Confirm the check belongs to this run.');
    }
  } else {
    throw new AdaptiveInvalid('Invalid check');
  }
  return updateAdaptive(file => {
    const runs = runIndex();
    const key = evidenceKey(input);
    const previous = file.evidence[key];
    const entry: Evidence = { ...input, at: new Date(now).toISOString() };
    if (previous) {
      const { at: _at, ...prior } = previous;
      if (previous.revision === input.revision && JSON.stringify(sorted(prior)) === JSON.stringify(sorted(input))) {
        return { changed: false };
      }
      if (input.revision <= previous.revision) throw new AdaptiveConflict('This feedback changed. Reload and try again.');
    }
    if (input.id === 'fix' && input.rootRun) validateFix(input, run, runs, file);
    // A fix belongs to one job. Moving it would silently take acceptance from the first, so unlink it there first.
    if (input.id === 'fix' && input.rootRun && previous?.rootRun && previous.rootRun !== input.rootRun) {
      throw new AdaptiveConflict(`${input.run} is already the fix for ${previous.rootRun}. Unlink it there first.`);
    }
    // A job has one linked fix. Another window may have linked a different one since this form was drawn.
    // Only adding a link is refused: a fix already saved for this job may still change its acceptance,
    // which keeps jobs stored earlier with two fixes editable.
    if (input.id === 'fix' && input.rootRun && previous?.rootRun !== input.rootRun && Object.values(file.evidence).some(entry =>
      entry.id === 'fix' && entry.rootRun === input.rootRun && entry.run !== input.run)) {
      throw new AdaptiveConflict('This run already has a linked fix. Review it before linking another.');
    }
    if (!previous && Object.keys(file.evidence).length >= maxEvidence) throw new AdaptiveInvalid('Too much feedback is stored');
    file.evidence[key] = entry;
    const snapshot = facts && file.mode === 'automatic' ? settingsSnapshot() : undefined;
    for (const [name, state] of Object.entries(file.classes)) {
      const cls = snapshot?.config.classes.find(item => item.name === name && name === run.class);
      const eligibility = snapshot && cls && facts && primaryKey(snapshot.config, cls) === state.route
        ? primaryEligibility(snapshot.config, cls, facts(snapshot, cls)) : undefined;
      if (eligibility) closeIfDone(state, now);
      if (reconcileAutomatic(name, state, file, runs, now, eligibility)) state.revision++;
    }
    return { changed: true };
  });
}

function sorted(value: object) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)));
}

function validateFix(input: EvidenceInput, fix: RunLog, runs: Map<string, RunLog>, file: AdaptiveFile) {
  const root = runs.get(input.rootRun!);
  if (!root || root.run === fix.run) throw new AdaptiveInvalid('Choose a different run as the fix');
  if (root.class !== fix.class || Date.parse(fix.started) < Date.parse(root.started)) {
    throw new AdaptiveInvalid('A fix must be a later run of the same class');
  }
  const links = Object.values(file.evidence).filter(entry => entry.id === 'fix' && entry.rootRun);
  if (links.some(entry => entry.run === root.run) || links.some(entry => entry.rootRun === fix.run)) {
    throw new AdaptiveInvalid('A fix can’t link to another fix');
  }
  const trialRun = Object.values(file.classes).some(state => state.trial?.pairs.some(pair => pair.runs.includes(fix.run)));
  if (trialRun || fix.attempts[0]?.adaptive?.root) throw new AdaptiveInvalid('A trial job can’t be a fix');
}

export function evidenceFor(run: string) {
  const file = readAdaptive();
  const entries = Object.values(file.evidence);
  return {
    records: entries.filter(entry => entry.run === run && entry.id !== 'fix'),
    fix: entries.find(entry => entry.run === run && entry.id === 'fix'),
    fixes: entries.filter(entry => entry.id === 'fix' && entry.rootRun === run),
  };
}

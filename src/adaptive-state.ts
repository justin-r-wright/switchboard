import { contextChange, freesUp, full, members, occupied, outcome, raisesLevel, type Blocker, outcomes, plan, rank, reasons, review, triggers,
  type Automatic, type Cycle } from './adaptive-lifecycle.js';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import {
  attemptFor, ownsSlot, category, requestedIssue, evaluateHistory, evaluateTrial, evidenceSources, sizeBand, jobResult, activeEvidence, recentDrop, rerunIndex, trialDays, trialPairs,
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
type Outcome = typeof outcomes[number];
type Change = { trial?: string; model?: string; pair?: string[]; cause?: string; outcome?: Outcome; routeIndex?: number; signalKind?: Trial['signalKind']; basis?: Basis; provider?: Provider; class: string; saved: Level; level: Level; at: string;
  remaining?: number; reason: 'trial_start' | 'trial_stop' | 'resumed' | 'winner' | 'invalid' | 'pin' | 'exclude' | 'undo' | 'stop' | 'stop_all' | 'route_changed' | typeof triggers[number] | Mode };
type RouteState = {
  cycle?: Cycle;
  mode: Mode;
  /** Saved connection, order, model and effort at this position. */
  route?: string;
  trial?: Trial;
  prior?: Pick<Trial, 'signalKind' | 'basis' | 'provider' | 'model' | 'saved' | 'candidate' | 'started' | 'closed' | 'invalid' | 'invalidReason' | 'firstPassPairs'>;
  applied?: { basis?: Basis; level: Level; evidence: string; source: 'manual' | 'automatic'; at: string; runs?: string[] };
  paused?: { setting?: string; previousVersion?: string; reportedVersion?: string; reportedModel?: string;
    level?: string; conflict?: RouteLog['conflict']; code: PauseCode; resetAt?: string; member?: number; at: string; remaining?: number; field?: 'model' | 'level' | 'model and level' };
  dismissed?: string;
  undone?: string;
  disabled?: { code: 'route_changed' | 'upgrade'; at: string };
};
// v2 keeps route zero inline so an existing trial never needs to be copied or migrated.
export type ClassState = RouteState & {
  source?: Source;
  revision: number;
  configuredMode?: Mode;
  fallbacks?: Record<number, RouteState>;
};

export function routeAt(owner: ClassState | undefined, index: number) {
  return index === 0 ? owner : owner?.fallbacks?.[index];
}

function ensureRoute(owner: ClassState, index: number): RouteState {
  if (!index) return owner;
  return (owner.fallbacks ??= {})[index] ??= { mode: 'off' };
}

function entries(owner: ClassState): [number, RouteState][] {
  return [[0, owner], ...Object.entries(owner.fallbacks ?? {}).map(([key, state]): [number, RouteState] => [Number(key), state])];
}

export function configured(file: AdaptiveFile, owner?: ClassState): Mode {
  return !owner || owner.source?.kind === 'follows' ? file.mode ?? 'off' : owner.configuredMode ?? owner.mode;
}

export type AdaptiveFile = {
  version: 2;
  mode?: Mode;
  classes: Record<string, ClassState>;
  evidence: Record<string, Evidence>;
  changes?: Change[];
};

export const maxBytes = 16 * 1024 * 1024;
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

function validInvalidation(invalid: unknown) {
  return record(invalid) && invalid.status === 'invalid' &&
    [invalid.complete, invalid.wins, invalid.nonTies].every(n => Number.isSafeInteger(n) && Number(n) >= 0 && Number(n) <= trialPairs) &&
    Number(invalid.wins) <= Number(invalid.nonTies) && Number(invalid.nonTies) <= Number(invalid.complete) &&
    Number.isFinite(invalid.p) && Number(invalid.p) >= 0 && Number(invalid.p) <= 1 &&
    (invalid.medianLift === null || Number.isFinite(invalid.medianLift));
}

function validTrial(trial: unknown): trial is Trial {
  if (!record(trial) || typeof trial.id !== 'string' || !isLevel(trial.saved) || !isLevel(trial.candidate) ||
      trial.saved === trial.candidate || !isModel(trial.model) || !trialProvider(trial.provider) ||
      (trial.catalogRevision !== undefined && !/^[a-f0-9]{64}$/.test(String(trial.catalogRevision))) || !Number.isFinite(Date.parse(String(trial.started))) ||
      !Number.isFinite(Date.parse(String(trial.ends))) || !Array.isArray(trial.pairs) || trial.pairs.length > trialPairs) return false;
  if (!validBasis(trial) || (trial.closed !== undefined && (!record(trial.closed) || !date(trial.closed.at) ||
      !['time', 'pairs', 'stopped', 'invalid'].includes(String(trial.closed.reason))))) return false;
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
    if (invalid !== undefined && !validInvalidation(invalid)) return false;
  } else if ([trial.versions, trial.higher, trial.signalKind, trial.firstPassPairs, trial.invalid].some(v => v !== undefined)) return false;
  return trial.pairs.every(pair => record(pair) && typeof pair.group === 'string' && Array.isArray(pair.order) &&
    pair.order.length === 2 && pair.order.includes(trial.saved) && pair.order.includes(trial.candidate) &&
    Array.isArray(pair.runs) && pair.runs.length === 2 && pair.runs.every(validRun) &&
    (pair.cliVersions === undefined || (Array.isArray(pair.cliVersions) && pair.cliVersions.length === 2 &&
      pair.cliVersions.every((v, i) => v === null || ((pair.runs as unknown[])[i] && isVersion(v))))) &&
    (pair.origins === undefined || (Array.isArray(pair.origins) && pair.origins.length === 2 &&
      pair.origins.every((o, i) => o === null || ((pair.runs as unknown[])[i] && record(o) && Object.keys(o).length === 2 &&
        trialId(o.trial) && o.trial !== trial.id && Number.isInteger(o.pair) && Number(o.pair) >= 0 && Number(o.pair) < trialPairs)))) &&
    (pair.tasks === undefined || (Array.isArray(pair.tasks) && pair.tasks.length === 2 &&
      pair.tasks.every(task => task === null || typeof task === 'string'))));
}

function validClass(state: unknown): state is ClassState {
  if (!record(state) || !modes.includes(state.mode as Mode) || !Number.isSafeInteger(state.revision) || Number(state.revision) < 0) return false;
  const source = state.source;
  if (source !== undefined && (!record(source) || typeof source.kind !== 'string' || !['custom', 'follows', 'pending'].includes(source.kind) ||
    (source.kind === 'pending' ? typeof source.id !== 'string' || !/^[a-f0-9-]{36}$/.test(source.id) : source.id !== undefined))) return false;
  return (state.configuredMode === undefined || modes.includes(state.configuredMode as Mode)) &&
    (state.fallbacks === undefined || (record(state.fallbacks) && Object.entries(state.fallbacks).every(([index, route]) =>
      /^[1-9][0-9]*$/.test(index) && Number.isSafeInteger(Number(index)) && validRoute(route) &&
      !('source' in route || 'revision' in route || 'fallbacks' in route || 'configuredMode' in route)))) && validRoute(state);
}

const date = (v: unknown) => typeof v === 'string' && Number.isFinite(Date.parse(v));
const trialId = (v: unknown) => typeof v === 'string' && /^t_[a-zA-Z0-9_-]{1,100}$/.test(v);
function validCycle(c: unknown, trial?: Trial): c is Cycle {
  if (!record(c) || Object.keys(c).some(k => !['pin','excluded','context','attempts','other','lastClose','boundary','queued','reason','preferred'].includes(k)) ||
      !Array.isArray(c.attempts) || c.attempts.length > 2 ||
      (c.pin !== undefined && !isLevel(c.pin)) || (c.excluded !== undefined && typeof c.excluded !== 'boolean') ||
      (c.preferred !== undefined && !isLevel(c.preferred)) || (c.lastClose !== undefined && !date(c.lastClose)) ||
      (c.boundary !== undefined && (!c.boundary || !validRun(c.boundary))) ||
      (c.queued !== undefined && !triggers.some(t => t === c.queued)) ||
      (c.reason !== undefined && !reasons.some(t => t === c.reason))) return false;
  const ctx = c.context;
  if (ctx !== undefined && (!record(ctx) || Object.keys(ctx).some(k => !['model', 'versions', 'catalog', 'neighbours'].includes(k)) || !Array.isArray(ctx.neighbours) || !ctx.neighbours.length || ctx.neighbours.length > 2 ||
      !ctx.neighbours.every(isLevel) || !isModel(ctx.model) || typeof ctx.catalog !== 'string' ||
      !/^[a-f0-9]{64}$/.test(ctx.catalog) || (ctx.versions !== undefined &&
      (!Array.isArray(ctx.versions) || !ctx.versions.length || !ctx.versions.every(isVersion))))) return false;
  if (c.other !== undefined && (!validTrial(c.other) || !c.other.closed || !trial || c.other.id === trial.id ||
      c.other.candidate === trial.candidate || c.other.saved !== trial.saved || c.other.model !== trial.model ||
      c.other.provider !== trial.provider || c.other.catalogRevision !== trial.catalogRevision)) return false;
  if (c.attempts.length && !c.lastClose) return false;
  return c.attempts.every(a => record(a) && Object.keys(a).every(k => ['id','candidate','at','outcome','retired'].includes(k)) &&
    (a.retired === undefined || a.retired === true) && trialId(a.id) && isLevel(a.candidate) && date(a.at) &&
    Date.parse(String(a.at)) <= Date.parse(String(c.lastClose)) && outcomes.some(o => o === a.outcome)) && new Set(c.attempts.map(a => a.candidate)).size === c.attempts.length &&
    new Set(c.attempts.map(a => a.id)).size === c.attempts.length;
}

function validRoute(state: unknown): state is RouteState {
  if (!record(state) || !modes.includes(state.mode as Mode)) return false;
  if (state.trial !== undefined && !validTrial(state.trial)) return false;
  if (state.cycle !== undefined && !validCycle(state.cycle, state.trial)) return false;
  if (state.disabled !== undefined && (!record(state.disabled) ||
      (state.disabled.code !== 'upgrade' && state.disabled.code !== 'route_changed') ||
      !Number.isFinite(Date.parse(String(state.disabled.at))))) return false;
  if (state.dismissed !== undefined && typeof state.dismissed !== 'string') return false;
  if (state.undone !== undefined && !Number.isFinite(Date.parse(String(state.undone)))) return false;
  if (state.prior !== undefined && (!record(state.prior) || !validBasis(state.prior) || !trialProvider(state.prior.provider) ||
      (state.prior.invalid !== undefined && !validInvalidation(state.prior.invalid)) ||
      !isModel(state.prior.model) || !isLevel(state.prior.saved) || !isLevel(state.prior.candidate) ||
      !Number.isFinite(Date.parse(String(state.prior.started))) || !record(state.prior.closed) ||
      !Number.isFinite(Date.parse(String(state.prior.closed.at))))) return false;
  if ((state.mode !== 'off' || state.route !== undefined) && (typeof state.route !== 'string' || !/^v2:[a-f0-9]{64}$/.test(state.route))) return false;
  if ((state.mode === 'automatic' || state.mode === 'experiment') && !state.trial?.catalogRevision) return false;
  const applied = state.applied;
  const evidence = record(applied) && state.cycle?.other?.candidate === applied.level ? state.cycle?.other : state.trial;
  if (applied !== undefined && (!record(applied) || !evidence || evidence.invalid ||
    (applied.basis ?? 'confirmed') !== (evidence.basis ?? 'confirmed') || applied.level !== evidence.candidate || typeof applied.evidence !== 'string' ||
    (applied.runs !== undefined && (!Array.isArray(applied.runs) || applied.runs.length > maxAdoptedRuns ||
      !applied.runs.every(run => run && validRun(run)))) ||
    !evidence.closed || (state.mode === 'automatic' ? applied.source !== 'automatic' :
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
  return parseAdaptive(text, true);
}

export function parseAdaptive(text: string, upgrade = false): AdaptiveFile {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (error) {
    throw new AdaptiveStateError('Adaptive Thinking state is not valid JSON', { cause: error });
  }
  // A v1 route was neither bound to its connection nor proven for this catalog. Upgrade in
  // memory only, preserving feedback and dated results without reactivating old decisions.
  if (upgrade && record(parsed) && parsed.version === 1 && record(parsed.classes)) {
    for (const state of Object.values(parsed.classes)) {
      if (!record(state)) continue;
      const at = new Date().toISOString();
      if (record(state.trial)) {
        state.trial.provider = 'codex';
        state.trial.closed ??= { at, reason: 'stopped' };
      }
      if (state.mode !== 'off') state.disabled = { code: 'upgrade', at };
      state.mode = 'off';
      delete state.fallbacks;
      delete state.configuredMode;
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
      (parsed.changes !== undefined && (!Array.isArray(parsed.changes) || parsed.changes.length > 500 || !parsed.changes.every(event =>
        record(event) && (event.routeIndex === undefined || (Number.isSafeInteger(event.routeIndex) && Number(event.routeIndex) >= 0)) && validBasis(event) && (event.provider === undefined || trialProvider(event.provider)) && typeof event.class === 'string' && isLevel(event.saved) && isLevel(event.level) &&
        typeof event.at === 'string' && Number.isFinite(Date.parse(event.at)) && typeof event.reason === 'string' &&
        (event.reason !== 'resumed' || (typeof event.remaining === 'number' && event.remaining > 20 && event.remaining <= 100 && trialProvider(event.provider))) &&
        (event.reason !== 'pin' || (event.level !== event.saved && Array.isArray(event.pair) && event.pair.length === 2 && event.pair[0] === event.saved &&
          isLevel(event.pair[1]) && event.pair[1] !== event.saved && event.pair[1] !== event.level)) &&
        (!['trial_start', 'trial_stop'].includes(event.reason) || (trialId(event.trial) && isModel(event.model) &&
          Array.isArray(event.pair) && event.pair.length === 2 && event.pair[0] === event.saved && event.pair[1] === event.level &&
          (event.reason === 'trial_start' ? reasons.some(r => r === event.cause) && event.outcome === undefined :
            [...triggers, ...modes, 'undo', 'exclude', 'pin', 'route_changed', 'pairs', 'invalid', 'time', 'stop', 'stop_all'].some(r => r === event.cause)
              && outcomes.some(o => o === event.outcome)))) &&
        ['trial_start', 'trial_stop', 'resumed', 'winner', 'invalid', 'pin', 'exclude', 'undo', 'stop', 'stop_all', 'route_changed', ...triggers, ...modes].includes(event.reason)))) ||
      parsed.version !== 2 || !record(parsed.classes) || !record(parsed.evidence) ||
      !Object.values(parsed.classes).every(validClass) || !Object.values(parsed.evidence).every(validEvidence)) {
    throw new AdaptiveStateError('Adaptive Thinking state has an unexpected shape');
  }
  const pending = new Set<string>();
  for (const state of Object.values(parsed.classes) as ClassState[]) {
    // A v2 pause already has a start time. Project it before testing the old deadline.
    for (const [, route] of entries(state)) {
      if (!autoPause(route.paused?.code)) continue;
      startInterval(route);
      if (route.trial && !route.trial.closed) route.trial.ends = new Date(deadline(route.trial, Date.now())).toISOString();
    }
    // Pre-workspace v2 settings were explicit choices. The original v1 upgrade stays Off.
    state.source ??= { kind: state.mode === 'off' ? 'follows' : 'custom' };
    if (state.source?.kind === 'custom') state.configuredMode ??= state.mode;
    if (state.source?.kind === 'pending') {
      if (parsed.mode !== 'off' || pending.has(state.source.id)) throw new AdaptiveStateError('Invalid pending stop');
      pending.add(state.source.id);
    }
  }
  return parsed as AdaptiveFile;
}

export function saveAdaptive(file: AdaptiveFile) {
  if (Buffer.byteLength(JSON.stringify(file, null, 2)) + 1 > maxBytes) throw new AdaptiveStateError('Adaptive Thinking state is full');
  atomicJson(adaptivePath(), file);
}

/** Config write lock outermost, then the state lock. Locks are released before any provider runs. */
export function updateAdaptive<T>(write: (file: AdaptiveFile) => T): Promise<T> {
  return withConfigWrite(() => withLock(adaptivePath(), () => {
    const file = readAdaptive({ readOnly: false });
    const result = write(file);
    saveAdaptive(file);
    return result;
  }));
}

export const evidenceKey = (entry: Pick<Evidence, 'run' | 'source' | 'id'>) => `${entry.run}|${entry.source}|${entry.id}`;

// ---------- Eligibility ----------

export function capacityPause(code?: PauseCode | Eligibility['reason']) {
  return code === 'low_capacity' || code === 'cap' || code === 'unknown_capacity';
}

/** Switchboard couldn't confirm the trial's levels. A fresh check can disprove these; other pauses need judgment. */
export function checkPause(code?: PauseCode) {
  return code === 'unsupported' || code === 'version_unknown' || code === 'version_changed' || code === 'override';
}

/** Pauses that resume by themselves and extend the deadline. */
export function autoPause(code?: PauseCode) {
  return capacityPause(code) || checkPause(code);
}

export const checkResumeLimit = 3;

/** When a route that used up its automatic check resumes may try again. Counted from History, newest first. */
export function nextCheckResume(file: AdaptiveFile, name: string, routeIndex: number, now: number) {
  const recent = file.changes?.filter(c => c.reason === 'resumed' && c.cause === 'check' && c.class === name &&
    (c.routeIndex ?? 0) === routeIndex && now - Date.parse(c.at) < dayMs) ?? [];
  return recent.length < checkResumeLimit ? undefined : Date.parse(recent[checkResumeLimit - 1].at) + dayMs;
}

function startInterval({ trial, paused }: RouteState) {
  if (!trial || trial.closed || !paused) return;
  const last = trial.capacityPauses?.at(-1);
  if (last && !last.end) return;
  const start = Math.max(Date.parse(last?.end ?? trial.started), Date.parse(paused.at));
  if (start < Date.parse(trial.ends)) (trial.capacityPauses ??= []).push({ start: new Date(start).toISOString() });
}

const trialCutoff = (trial: Trial) => Date.parse(trial.started) + 60 * dayMs;

function capacityCutoff({ trial, paused }: RouteState) {
  return trial && !trial.closed && capacityPause(paused?.code) ? trialCutoff(trial) : undefined;
}

function pausedTime(trial: Trial, now: number) {
  const limit = trialCutoff(trial);
  return trial.capacityPauses?.reduce((total, interval) =>
    total + Math.max(0, (interval.end ? Date.parse(interval.end) : Math.min(now, limit)) - Date.parse(interval.start)), 0) ?? 0;
}

export function deadline(trial: Trial, now: number) {
  return Math.min(trialCutoff(trial), Date.parse(trial.started) + trialDays * dayMs + pausedTime(trial, now));
}

function clearPause(state: RouteState, now: number) {
  const trial = state.trial;
  const last = trial?.capacityPauses?.at(-1);
  if (trial && last && !last.end) {
    last.end = new Date(Math.max(Date.parse(last.start), Math.min(now, deadline(trial, now)))).toISOString();
    trial.ends = new Date(deadline(trial, now)).toISOString();
  }
  delete state.paused;
}

function closeIfDone(state: RouteState, now: number) {
  const trial = state.trial;
  if (!trial || trial.closed) return;
  if (trial.capacityPauses?.length) trial.ends = new Date(deadline(trial, now)).toISOString();
  if (now >= Date.parse(trial.ends)) {
    if (autoPause(state.paused?.code)) clearPause(state, now);
    trial.closed = { at: trial.ends, reason: 'time' };
  } else if (full(trial)) {
    trial.closed = { at: new Date(now).toISOString(), reason: 'pairs' };
  }
}

function remember(file: AdaptiveFile, name: string, state: RouteState, reason: Change['reason'], at: string, routeIndex: number) {
  if (!state.applied || (state.applied.source !== 'automatic' && reason !== 'invalid') || !state.trial) return;
  const { saved, signalKind, basis = 'confirmed', provider } = state.trial;
  // The pair describes the new pin. The level identifies the winner it displaced.
  const pair = reason === 'pin' && state.cycle?.pin ? [saved, state.cycle.pin] : undefined;
  (file.changes ??= []).unshift({ class: name, routeIndex, signalKind, basis, provider, saved, level: state.applied.level, reason, at, pair });
  file.changes.splice(500);
}

function stop(state: RouteState, at: string) {
  state.mode = 'off';
  delete state.applied;
  clearPause(state, Date.parse(at));
  delete state.undone;
  delete state.dismissed;
  if (state.trial && !state.trial.closed) state.trial.closed = { at, reason: 'stopped' };
}

// Replacing this one field retires any previous stop. Never keep a separate retry queue.
function transition(state: ClassState, source: Source, mode = state.mode) {
  if (source.kind === 'custom') state.configuredMode = mode;
  else delete state.configuredMode;
  state.source = source;
  state.revision++;
}

function archiveClosedTrial(state: RouteState) {
  if (state.trial?.closed) {
    const { provider, model, saved, candidate, started, closed } = state.trial;
    state.prior = { invalid: state.trial.invalid, invalidReason: state.trial.invalidReason, firstPassPairs: state.trial.firstPassPairs,
      signalKind: state.trial.signalKind, basis: state.trial.basis ?? 'confirmed', provider, model, saved, candidate, started, closed };
  }
}

function reconcileRoute(file: AdaptiveFile, name: string, state: RouteState, config: Config, cls: Class | undefined, now: number, routeIndex: number) {
  const key = cls && primaryKey(config, cls, routeIndex);
  if (key === state.route) return false;
  if (state.cycle && configured(file, file.classes[name]) !== 'automatic') {
    state.cycle = { attempts: [], excluded: state.cycle.excluded, lastClose: state.cycle.lastClose };
  }
  if (state.route && configured(file, file.classes[name]) === 'automatic' ||
      state.cycle && state.mode === 'off') {
    const at = new Date(now).toISOString();
    const cycle: Cycle = state.cycle ??= { attempts: [] };
    retire(file, name, routeIndex, state, at, 'route_changed');
    remember(file, name, state, 'route_changed', at, routeIndex);
    stop(state, at);
    archiveClosedTrial(state);
    delete state.trial;
    state.cycle = { attempts: [], excluded: cycle.excluded, lastClose: cycle.lastClose, queued: 'model' };
    state.route = key;
    state.disabled = { code: 'route_changed', at };
    return true;
  }
  // Stop preserves Restart for an unchanged binding. Archive before Off or
  // Recommend can carry that permission across a save, including an edit-back.
  const invalid = !!state.trial?.invalid;
  if (invalid) {
    archiveClosedTrial(state);
    delete state.trial;
  }
  if (state.mode === 'off') return invalid;
  if (key && file.mode && file.classes[name]?.source?.kind === 'custom' && state.mode === 'recommend') {
    state.route = key;
    return true;
  }
  const at = new Date(now).toISOString();
  remember(file, name, state, 'route_changed', at, routeIndex);
  stop(state, at);
  state.disabled = { code: 'route_changed', at };
  return true;
}

function trialMode(mode?: Mode) {
  return mode === 'experiment' || mode === 'automatic';
}

function enroll(state: RouteState, cls: Class, eligibility: Eligibility, candidate: string, now: number, routeIndex: number) {
  const primary = cls.routes[routeIndex];
  // A new manual trial can replace either arm after leaving Automatic.
  // Keep the consumed summaries but never retain duplicate or stale evidence.
  if (state.cycle?.other && (state.cycle.other.candidate === candidate ||
      state.cycle.other.catalogRevision !== eligibility.catalogRevision)) delete state.cycle.other;
  archiveClosedTrial(state);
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

function savedClass(file: AdaptiveFile, cls: Class): ClassState {
  if (!Object.hasOwn(file.classes, cls.name)) {
    file.classes[cls.name] = { mode: 'off', revision: 0, source: { kind: 'follows' } };
  }
  return file.classes[cls.name];
}

function savedRoute(file: AdaptiveFile, config: Config, cls: Class, now: number, index: number) {
  const state = ensureRoute(savedClass(file, cls), index);
  reconcileRoute(file, cls.name, state, config, cls, now, index);
  if (configured(file, file.classes[cls.name]) !== 'automatic') closeIfDone(state, now);
  return state;
}

// Reads project the standing choice. Dispatch and background enrollment persist it under both locks.
function currentClass(file: AdaptiveFile, config: Config, cls: Class, eligibility: Eligibility, now: number,
  index: number, state = savedRoute(file, config, cls, now, index)) {
  const owner = file.classes[cls.name];
  const mode = configured(file, owner);
  const key = primaryKey(config, cls, index);
  if (key && mode === 'automatic' && owner.source?.kind !== 'pending') {
    state.route = key;
    state.cycle ??= { attempts: [], excluded: !!state.undone };
    if (!trialMode(state.mode)) state.mode = state.trial ? 'experiment' : 'recommend';
    delete state.disabled;
    return state;
  }
  if (key && mode !== 'off' && owner.source?.kind !== 'pending' && !trialMode(state.mode) &&
      !(owner.source?.kind === 'custom' && state.disabled)) {
    state.route = key;
    state.mode = 'recommend';
    if (trialMode(mode) && eligibility.ok && (!state.trial?.invalid || state.disabled)) {
      enroll(state, cls, eligibility, eligibility.neighbours[0], now, index);
    }
  }
  return state;
}

// The caller holds the config lock. Retire each edited binding before even an edit-back can reuse it.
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
      for (const [index, route] of entries(state)) {
        if (!reconcileRoute(file, name, route, config, cls, now, index)) continue;
        state.revision++;
        changed = true;
      }
    }
    if (changed) saveAdaptive(file);
  });
}

// ---------- Results ----------

export function runIndex(): Map<string, RunLog> {
  return new Map(readRuns(Number.MAX_SAFE_INTEGER, { readOnly: true, logOrder: true }).map(run => [run.run, run]));
}

export function trialResult(state: RouteState, file: AdaptiveFile, runs = runIndex(), className?: string, routeIndex = 0): TrialResult | undefined {
  const binding = className === undefined ? undefined : { className, routeIndex, routeKey: state.route };
  return state.trial && evaluateTrial(state.trial, runs, Object.values(file.evidence), binding);
}

function adoptedDrop(state: RouteState, file: AdaptiveFile, result: TrialResult, runs: Map<string, RunLog>, className: string, routeIndex: number) {
  const ids = new Set(state.applied?.runs);
  if (!ids.size) return false;
  const tasks = new Set<string>();
  const adopted: string[] = [];
  for (const run of runs.values()) {
    if (!ids.has(run.run)) continue;
    const key = taskKey(run) ?? run.run;
    if (!tasks.has(key)) adopted.push(run.run);
    tasks.add(key);
  }
  const evidence = activeEvidence(Object.values(file.evidence));
  const binding = { className, routeIndex, routeKey: state.route };
  const reruns = rerunIndex(runs.values(), binding, state.trial);
  const jobs = adopted.map((run, index) => jobResult(run, state.applied!.level, runs, reruns, evidence,
    { group: '', pair: index, slot: 0 }, (run, level) => category(run, level, state.trial, binding),
    run => attemptFor(run, binding, state.trial)));
  return recentDrop(jobs, result.saved);
}

// Process each append once under the state lock. Resume must not replay an old mismatch.
function recordVersions(state: RouteState, runs: Map<string, RunLog>, className: string, routeIndex: number) {
  let changed = false;
  for (const trial of [state.trial, state.cycle?.other]) {
    if (!trial) continue;
    trial.pairs.forEach((pair, index) => pair.runs.forEach((root, slot) => {
      if (!root || pair.cliVersions?.[slot]) return;
      const run = runs.get(root);
      const a = run && attemptFor(run, { className, routeIndex, routeKey: state.route }, trial);
      const place = a?.adaptive;
      const origin = pair.origins?.[slot];
      if (!a || !isVersion(a.cliVersion) || a.provider !== trial.provider || (a.resolvedModel ?? a.model) !== trial.model ||
          a.effort !== trial.saved || place?.saved !== trial.saved || place.kind !== 'trial' || place.root ||
          place.trial !== (origin?.trial ?? trial.id) || place.pair !== (origin?.pair ?? index) ||
          place.slot !== slot || place.level !== pair.order[slot]) return;
      (pair.cliVersions ??= [null, null])[slot] = a.cliVersion;
      changed = true;
    }));
  }
  return changed;
}

function checkRequestedRuns(state: RouteState, trial: Trial, runs: Map<string, RunLog>, now: number, className: string, routeIndex: number) {
  const cursor = trial.lastCheckedRun;
  let seen = !cursor || !runs.has(cursor);
  for (const run of runs.values()) {
    if (!seen) {
      seen = run.run === cursor;
      continue;
    }
    const first = attemptFor(run, { className, routeIndex, routeKey: state.route }, trial);
    const slot = first?.adaptive;
    if (!first || slot?.basis !== 'requested') continue;
    trial.lastCheckedRun = run.run;
    const issue = first.trialIssue ?? (first.outcome === 'ok' ? requestedIssue(first, trial, slot.level, run.run) : undefined);
    const code = first.outcome === 'cap' ? 'cap' : issue;
    // A job's own report outranks a usage pause, and a check pause unless it only repeats one.
    const outranks = code !== 'cap' && (capacityPause(state.paused?.code) || (checkPause(state.paused?.code) && !checkPause(code)));
    if (code && (!state.paused || outranks)) {
      pause(state, code, now, undefined, slot.member, first.resetAt);
      Object.assign(state.paused!, { setting: first.setting, reportedVersion: first.reportedVersion,
        previousVersion: first.cliVersion, level: slot.level,
        reportedModel: first.reportedModel, conflict: first.conflict });
    }
    if (!code && first.outcome === 'ok' && run.outcome === 'ok' && !run.cancelled && !first.handoff && run.attempts.filter(a => a.outcome === 'ok').length === 1) {
      trial.signalKind ??= first.signal!.kind;
    }
  }
  return cursor !== trial.lastCheckedRun;
}

function event(file: AdaptiveFile, name: string, index: number, trial: Trial, reason: 'trial_start' | 'trial_stop',
  cause: string, result?: Outcome) {
  const at = reason === 'trial_start' ? trial.started : trial.closed!.at;
  (file.changes ??= []).unshift({ class: name, routeIndex: index, reason, cause, outcome: result,
    trial: trial.id, at, provider: trial.provider, model: trial.model, basis: trial.basis ?? 'confirmed',
    saved: trial.saved, level: trial.candidate, pair: [trial.saved, trial.candidate] });
  file.changes.splice(500);
}

function finish(file: AdaptiveFile, name: string, index: number, state: RouteState, trial: Trial,
  result: Outcome, cause: string, emit = true) {
  const cycle = state.cycle!;
  const prior = cycle.attempts.find(a => a.id === trial.id);
  if (prior) {
    if (prior.outcome !== 'timeout' && prior.outcome !== 'stopped') prior.outcome = result;
    return prior;
  }
  const at = trial.closed!.at;
  cycle.attempts = cycle.attempts.filter(a => a.candidate !== trial.candidate);
  const attempt: Cycle['attempts'][number] = { id: trial.id, candidate: trial.candidate, at, outcome: result };
  cycle.attempts.push(attempt);
  if (!cycle.lastClose || Date.parse(at) > Date.parse(cycle.lastClose)) cycle.lastClose = at;
  if (emit) event(file, name, index, trial, 'trial_stop', cause, result);
  return attempt;
}

function retire(file: AdaptiveFile, name: string, index: number, state: RouteState, at: string, cause: string) {
  const trial = state.trial;
  if (!trial || trial.closed || !state.cycle) return;
  clearPause(state, Date.parse(at));
  trial.closed = { at, reason: 'stopped' };
  finish(file, name, index, state, trial, 'stopped', cause);
}

function resetCycle(state: RouteState, runs: Map<string, RunLog>) {
  const cycle = state.cycle!;
  archiveClosedTrial(state);
  delete state.trial;
  delete cycle.other;
  delete cycle.reason;
  cycle.attempts = [];
  cycle.boundary = [...runs.keys()].at(-1);
  state.mode = 'recommend';
}

function scope(file: AdaptiveFile, name: string, index: number, state: RouteState, eligibility: Eligibility,
  runs: Map<string, RunLog>, now: number) {
  const cycle: Cycle = state.cycle ??= { attempts: [] };
  if (!eligibility.ok || !eligibility.exactModel || cycle.excluded || (cycle.context?.versions && !eligibility.versions)) return;
  const { exactModel: model, versions, orders, basis, neighbours } = eligibility;
  const catalog = createHash('sha256').update(JSON.stringify([orders, neighbours, basis])).digest('hex');
  const next = { model, versions, catalog, neighbours };
  const trial = state.trial;
  const change = contextChange(cycle.context, next) ?? (
    !trial ? undefined : trial.model !== model ? 'model' :
    trial.catalogRevision !== eligibility.catalogRevision ? 'catalog' : undefined);
  if (change) {
    const at = new Date(now).toISOString();
    const safety = state.paused;
    retire(file, name, index, state, at, change);
    // An applied winner's trial is already closed, so retire leaves its pause behind.
    if (autoPause(safety?.code)) clearPause(state, now);
    else if (safety) state.paused = safety;
    remember(file, name, state, change, at, index);
    cycle.preferred = state.applied?.level ?? cycle.preferred;
    delete state.applied;
    resetCycle(state, runs);
    cycle.queued = change;
  }
  if (versions || !cycle.context?.versions) cycle.context = next;
}

export function reconcileAutomatic(name: string, state: RouteState, file: AdaptiveFile, runs: Map<string, RunLog>, now: number,
  index: number, eligibility?: Eligibility): boolean {
  const owner = file.classes[name];
  const migrated = eligibility && normalizeCatalog(state, eligibility);
  const versions = recordVersions(state, runs, name, index);
  if (configured(file, owner) !== 'automatic' || owner.source?.kind === 'pending') {
    return reconcileRequested(name, state, file, runs, now, index) || versions || !!migrated;
  }
  // Primary state also owns its siblings. Only compare this position.
  const snapshot = () => JSON.stringify(state, (k, v) => k === 'fallbacks' ? undefined : v);
  const before = snapshot();
  const changed = () => !!migrated || versions || before !== snapshot();
  const cycle: Cycle = state.cycle ??= { attempts: [], excluded: !!state.undone };
  if (cycle.queued === 'cli') {
    delete cycle.queued;
    const prior = state.prior;
    if (!cycle.attempts.length && prior?.closed && ['pairs', 'invalid'].includes(prior.closed.reason) &&
        prior.model === cycle.context?.model && cycle.context.neighbours.includes(prior.candidate) &&
        prior.closed.at === cycle.lastClose && prior.saved === (state.trial?.saved ?? prior.saved)) {
      const event = file.changes?.find(c => c.class === name && (c.routeIndex ?? 0) === index &&
        c.reason === 'trial_stop' && c.at === prior.closed!.at && c.level === prior.candidate);
      cycle.attempts.push({ id: event?.trial ?? 't_prior', candidate: prior.candidate, at: prior.closed.at,
        outcome: event?.outcome ?? (prior.invalid ? 'invalid' : 'no_winner') });
    }
  }
  if (cycle.excluded || state.disabled || !state.route) return changed();
  if (state.applied?.source === 'manual') {
    // Standing permission still requires a current, qualifying decision.
    delete state.applied;
  }
  // Older v2 writers closed a full trial on assignment. Wait for the last logs
  // before recording its result, even if the app restarted in between.
  const pending = state.trial;
  if (pending?.closed?.reason === 'pairs' && !state.applied && !cycle.attempts.some(a => a.id === pending.id) &&
      full(pending) && pending.pairs.some(pair => pair.runs.some(id => id && !runs.has(id)))) delete pending.closed;
  if (eligibility) scope(file, name, index, state, eligibility, runs, now);
  const trial = state.trial;
  if (!trial) {
    if (!cycle.queued && state.prior && cycle.attempts.length && eligibility?.ok &&
        eligibility.neighbours.every(c => (cycle.pin && cycle.pin !== c) || cycle.attempts.some(a => a.candidate === c))) {
      cycle.queued = review(cycle, state.prior, false, { className: name, routeIndex: index, routeKey: state.route },
        runs, Object.values(file.evidence), now);
    }
    return changed();
  }
  if (state.cycle?.other?.basis === 'requested' && state.applied?.level === state.cycle.other.candidate) {
    checkRequestedRuns(state, state.cycle.other, runs, now, name, index);
  }
  const at = new Date(now).toISOString();
  const closed = !!trial.closed;
  if (!closed && now < deadline(trial, now) && full(trial) && trial.pairs.every(pair => pair.runs.every(id => id && runs.has(id)))) {
    trial.closed = { at, reason: 'pairs' };
  }
  if (!trial.closed && now >= deadline(trial, now)) closeIfDone(state, now);
  if (trial.closed?.reason !== 'time' && !trial.invalid && trial.basis === 'requested' && trial.closed?.reason !== 'stopped') {
    reconcileRequested(name, state, file, runs, now, index);
  }
  const scores: { candidate: string; saving: number; trial: Trial; evidence: string }[] = [];
  for (const item of [cycle.other, trial]) {
    if (!item?.closed) continue;
    const result = trialResult({ ...state, trial: item }, file, runs, name, index)!;
    const decision = outcome(item, result);
    const attempt = finish(file, name, index, state, item, decision, item.closed.reason, !closed && item === trial);
    if (state.applied?.level === item.candidate) {
      const drop = adoptedDrop({ ...state, trial: item }, file, result, runs, name, index);
      if (decision !== 'winner' || drop) {
        remember(file, name, state, 'quality', at, index);
        delete state.applied;
        delete cycle.preferred;
        if (drop) {
          retire(file, name, index, state, at, 'quality');
          resetCycle(state, runs);
          cycle.lastClose = at;
          cycle.queued = 'quality';
        } else pause(state, result.gates.failure ?? 'sparse', now);
        return changed();
      }
    }
    if (decision === 'winner' && !attempt.retired && (!cycle.pin || cycle.pin === item.candidate) && state.dismissed !== result.evidence &&
        eligibility && supported(item, eligibility)) {
      scores.push({ candidate: item.candidate, saving: result.gates.timing.saving!, trial: item, evidence: result.evidence });
    }
  }
  if (!trial.closed) {
    if (!state.paused && trialResult(state, file, runs, name, index)?.decline) pause(state, 'decline', now);
    return changed();
  }
  if (state.paused || state.undone || (eligibility && (!eligibility.ok ||
      (cycle.context?.versions && !eligibility.versions)))) return changed();
  const adjacent = eligibility?.neighbours ?? cycle.context?.neighbours ?? [];
  const level = rank(scores, adjacent);
  const best = scores.find(s => s.candidate === level);
  if (best && state.applied?.level !== best.candidate) {
    state.mode = 'automatic';
    state.applied = { source: 'automatic', level: best.candidate, evidence: best.evidence, basis: best.trial.basis ?? 'confirmed', at };
    remember(file, name, state, 'winner', at, index);
  }
  if (state.applied) cycle.preferred = state.applied.level;
  const allowed = adjacent.filter(c => !cycle.pin || cycle.pin === c);
  if (!cycle.queued && allowed.length && allowed.every(c => cycle.attempts.some(a => a.candidate === c))) {
    cycle.queued = review(cycle, trial, !!state.applied, { className: name, routeIndex: index, routeKey: state.route },
      runs, Object.values(file.evidence), now);
  }
  return changed();
}

function schedule(file: AdaptiveFile, config: Config, cls: Class, index: number, state: RouteState, eligibility: Eligibility,
  now: number, runs: Map<string, RunLog>, runsFor?: (className: string) => Map<string, RunLog>): Automatic | undefined {
  if (configured(file, file.classes[cls.name]) !== 'automatic' || !state.cycle) return;
  // Only a trial that tests a higher level holds its accounts, on any route position.
  const holders: { class: string; routeIndex: number; trial: Trial; paused: boolean; members: string[] }[] = [];
  for (const other of config.classes) {
    const owner = file.classes[other.name];
    if (!owner) continue;
    for (const [i, route] of entries(owner)) {
      if (route !== state && trialMode(route.mode) && route.trial && !route.trial.closed &&
          raisesLevel(route.trial.saved, route.trial.candidate) &&
          now < deadline(route.trial, now) && primaryKey(config, other, i) === route.route) {
        holders.push({ class: other.name, routeIndex: i, trial: route.trial, paused: !!route.paused, members: members(config, other, i) });
      }
    }
  }
  const ids = members(config, cls, index);
  const route = cls.routes[index];
  const saved = route?.effort ?? 'default';
  const checked = state.cycle.context?.versions && !eligibility.versions && eligibility.ok
    ? { ...eligibility, ok: false, reason: 'version_unknown' as const } : eligibility;
  const auto = plan(state.cycle, saved, checked, state.trial, !!state.applied, state.paused?.code,
    occupied(ids, holders.map(h => h.members)), now, () => evaluateHistory({ className: cls.name,
      binding: { className: cls.name, routeIndex: index, routeKey: state.route },
      accounts: ids.flatMap(id => config.accounts.find(a => a.id === id) ?? []),
      model: eligibility.exactModel ?? '', alias: route?.model, saved, neighbours: eligibility.neighbours,
      runs: runs.values(), records: Object.values(file.evidence), since: now - trialDays * dayMs }).suggested);
  if (auto.state !== 'queued' || !runsFor) return auto;
  // The accounts free up only once every overlapping holder closes, so name the one expected last.
  const blocking = holders.filter(h => occupied(ids, [h.members])).map(h => {
    const log = runsFor(h.class);
    const ended = (id: string) => { const run = log.get(id); return run ? Date.parse(run.ended) : undefined; };
    return { ...h, ...freesUp(h.trial, ended, h.paused) };
  });
  const at = (b: { expectedAt?: string; latestAt: string }) => Date.parse(b.expectedAt ?? b.latestAt);
  const last = blocking.reduce<typeof blocking[number] | undefined>((best, b) => !best || at(b) > at(best) ? b : best, undefined);
  if (!last) return auto;
  const blocker: Blocker = { class: last.class, routeIndex: last.routeIndex, pair: [last.trial.saved, last.trial.candidate],
    complete: last.complete, ...last.expectedAt && { expectedAt: last.expectedAt }, ...last.checkAt && { checkAt: last.checkAt },
    latestAt: last.latestAt, others: blocking.length - 1 };
  return { ...auto, blocker };
}

function automaticNext(auto: Automatic, state: RouteState, saved: string) {
  if (auto.state === 'testing' || auto.state === 'waiting') return 'random';
  if (['paused', 'excluded', 'unavailable', 'finishing'].includes(auto.state)) return saved;
  return state.applied?.level ?? saved;
}

function policy(file: AdaptiveFile, name: string, index: number, state: RouteState, at: string,
  choice: 'auto' | 'pin' | 'exclude', pin?: string) {
  const cycle: Cycle = state.cycle ??= { attempts: [] };
  cycle.excluded = choice === 'exclude';
  cycle.pin = pin;
  if (cycle.excluded || (pin && pin !== state.trial?.candidate)) retire(file, name, index, state, at, choice);
  if (cycle.excluded || (pin && pin !== state.applied?.level)) {
    // An upgraded v2 winner or a just-adopted Experiment can predate the cycle.
    if (pin && state.applied?.source === 'automatic') {
      const winner = decisionTrial(state);
      if (winner?.closed && !cycle.attempts.some(a => a.id === winner.id)) {
        finish(file, name, index, state, winner, 'winner', winner.closed.reason, false);
      }
    }
    remember(file, name, state, cycle.excluded ? 'exclude' : 'pin', at, index);
    delete state.applied;
    // A pin cannot promote a runner-up. Keep the results for review, but don't
    // reapply either old winner on refresh, dispatch or unpin.
    if (pin) {
      for (const attempt of cycle.attempts) {
        if (attempt.outcome === 'winner') attempt.retired = true;
      }
    }
    if (cycle.excluded) clearPause(state, Date.parse(at));
  }
  if (choice === 'auto') delete state.undone;
}

function reconcileRequested(name: string, state: RouteState, file: AdaptiveFile, runs: Map<string, RunLog>, now: number,
  routeIndex: number): boolean {
  const trial = state.trial;
  let changed = false;
  if (trial?.basis === 'requested') {
    if (trial.invalid || !trialMode(state.mode)) return false;
    const at = new Date(now).toISOString();
    changed = checkRequestedRuns(state, trial, runs, now, name, routeIndex);
    const result = trialResult(state, file, runs, name, routeIndex)!;

    if (result.firstPassPairs && !trial.firstPassPairs) {
      trial.firstPassPairs = result.firstPassPairs;
      changed = true;
    }
    if (result.separation?.status === 'invalid') {
      const reversing = state.applied?.level === trial.candidate;
      if (reversing) remember(file, name, state, 'invalid', at, routeIndex);
      trial.invalid = result.separation;
      trial.invalidReason = trial.firstPassPairs ? 'lost_separation' : 'no_separation';
      if (reversing) trial.reversed = true;
      trial.closed = { at, reason: 'invalid' };
      if (reversing) delete state.applied;
      clearPause(state, now);
      if (!state.applied) state.mode = 'experiment';
      return true;
    }
  }
  return changed;
}

// ---------- Dispatch ----------

export const groupKey = (job: Pick<Job, 'platform' | 'origin' | 'prompt'>, member?: number) =>
  [job.platform, job.origin?.agentId ?? '', sizeBand(Buffer.byteLength(job.prompt)), ...(member ? [member] : [])].join('|');
const taskKey = (job: Pick<Job, 'platform' | 'origin'>) => job.origin?.taskId ? `${job.platform}:${job.origin.taskId}` : null;

export function adaptiveCandidate(job: Job): boolean {
  return !job.effortOverride && !job.resume && !job.noTools && !job.omitContent;
}

function pause(state: RouteState, code: PauseCode, now: number, remaining?: number, member?: number, resetAt?: string) {
  if (state.paused) clearPause(state, now);
  state.paused = { code, member, at: new Date(now).toISOString(), ...(remaining === undefined ? {} : { remaining }) };
  if (capacityPause(code) && resetAt && Number.isFinite(Date.parse(resetAt))) state.paused.resetAt = resetAt;
  if (autoPause(code)) startInterval(state);
}

function decisionTrial(state: RouteState) {
  return state.trial?.closed && state.applied && state.cycle?.other?.candidate === state.applied.level
    ? state.cycle.other : state.trial;
}

function canResume(state: RouteState) {
  const trial = decisionTrial(state);
  return trial && !trial.invalid && state.paused?.code !== 'signal_changed' &&
    (trialMode(state.mode) && !trial.closed || !!state.applied);
}

function freshCapacity(state: RouteState, facts: Facts, now: number) {
  const pause = state.paused;
  if (!pause || !capacityPause(pause.code)) return true;
  const at = facts.members ? facts.members[(pause.member ?? 1) - 1]?.checkedAt : facts.checkedAt;
  // Direct callers supply current facts. Cached settings readings carry their own timestamp.
  return at === undefined || (at >= Date.parse(pause.at) && at <= now && now - at < usageCacheMs);
}

function matchesCatalog(trial: Trial, e: Eligibility) {
  if (!e.catalogRevision || trial.provider !== e.provider || trial.model !== e.exactModel ||
      (trial.basis ?? 'confirmed') !== (e.basis ?? 'confirmed') || !e.neighbours.includes(trial.candidate)) return false;
  if (trial.basis !== 'requested') return trial.catalogRevision === e.catalogRevision;
  if (!e.versions || trial.versions?.length !== e.versions.length) return false;
  if (trial.catalogRevision === e.catalogRevision) return true;
  const legacy = [e.basis, e.provider, e.exactModel, trial.saved, e.rawOrders, e.neighbours, trial.versions];
  return trial.catalogRevision === createHash('sha256').update(JSON.stringify(legacy)).digest('hex');
}

function normalizeCatalog(state: RouteState, e: Eligibility) {
  const { trial, cycle } = state;
  if (!trial || !e.ok || !matchesCatalog(trial, e) || (cycle?.other && !matchesCatalog(cycle.other, e))) return false;
  if (trial.catalogRevision === e.catalogRevision) return false;
  trial.catalogRevision = e.catalogRevision;
  if (cycle?.other) cycle.other.catalogRevision = e.catalogRevision;
  return true;
}

function supported(trial: Trial, eligibility: Eligibility) {
  return !trial.invalid && eligibility.ok && matchesCatalog(trial, eligibility);
}

function resumePaused(file: AdaptiveFile, name: string, state: RouteState, eligibility: Eligibility,
  runs: Map<string, RunLog>, checkedAt: number, now: number, routeIndex: number) {
  const { paused } = state;
  const trial = decisionTrial(state);
  if (!trial || !paused || !autoPause(paused.code) || !canResume(state) || file.classes[name].source?.kind === 'pending' ||
      !(checkedAt >= Date.parse(paused.at) && checkedAt <= now && now - checkedAt < usageCacheMs) ||
      paused.member !== eligibility.member) return;
  const check = checkPause(paused.code);
  if (capacityPause(eligibility.code)) {
    if (check) return;
    if (eligibility.resetAt && Date.parse(eligibility.resetAt) > now) paused.resetAt = eligibility.resetAt;
    paused.remaining = eligibility.remaining;
    return;
  }
  if (!supported(trial, eligibility) || trialResult({ ...state, trial }, file, runs, name, routeIndex)?.decline) return;
  if (check && nextCheckResume(file, name, routeIndex, now) !== undefined) return;
  clearPause(state, now);
  file.classes[name].revision++;
  (file.changes ??= []).unshift({ class: name, routeIndex, reason: 'resumed', at: new Date(now).toISOString(),
    provider: trial.provider, saved: trial.saved, level: trial.candidate, remaining: eligibility.remaining,
    ...(check && { cause: 'check' }) });
  file.changes.splice(500);
}

function resumeAfter(file: AdaptiveFile, name: string, state: RouteState, routeIndex: number, now: number) {
  const at = checkPause(state.paused?.code) ? nextCheckResume(file, name, routeIndex, now) : undefined;
  return at === undefined ? undefined : new Date(at).toISOString();
}

/** Why a check pause can't resume even though checks pass. Display only: `resumePaused` decides. */
function resumeBlocked(file: AdaptiveFile, name: string, state: RouteState, e: Eligibility, runs: () => Map<string, RunLog>, routeIndex: number) {
  const trial = decisionTrial(state);
  if (!trial || !checkPause(state.paused?.code)) return;
  if (trialResult({ ...state, trial }, file, runs(), name, routeIndex)?.decline) return 'decline';
  // Automatic retires a trial that no longer matches and starts another one by itself.
  if (configured(file, file.classes[name]) === 'automatic' || !(e.ok || capacityPause(e.reason))) return;
  return trial.model !== e.exactModel ? 'model' : matchesCatalog(trial, e) ? undefined : 'levels';
}

type DispatchInput = {
  routeIndex: number;
  routeKey?: string;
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
function catalogPath(config: Config, cls: Class, account: Account, routeIndex: number) {
  const key = createHash('sha256').update(JSON.stringify([primaryKey(config, cls, routeIndex), usageConnection(account)])).digest('hex');
  return statePath('adaptive-catalog-' + key + '.json');
}

export function cacheManualCatalog(config: Config, account: Account, models: Model[] | null) {
  if (account.provider !== 'claude') return;
  for (const cls of config.classes) for (const [routeIndex, route] of cls.routes.entries()) {
    if (!route || !('group' in route)) continue;
    const group = config.groups?.find(item => item.name === route.group);
    if (!group || group.mode === 'auto' || !group.accounts.includes(account.id)) continue;
    const entry = models?.find(item => item.id === route.model);
    const comparison = entry?.comparison;
    const usable = comparison && isModel(comparison.exactModel) && comparison.ordered.every(isLevel) && isVersion(entry.cliVersion);
    atomicJson(catalogPath(config, cls, account, routeIndex), usable ? {
      id: route.model, label: '', comparison, efforts: comparison.ordered, cliVersion: entry.cliVersion,
      effortOverride: entry.effortOverride === true, setting: entry.setting,
    } : null);
  }
}

function manualCatalog(config: Config, cls: Class, id: string, routeIndex: number) {
  const account = config.accounts.find(item => item.id === id);
  if (!account) return;
  const raw = readPrivate(catalogPath(config, cls, account, routeIndex), { readOnly: true, maxBytes: 4096 });
  const entry = raw && JSON.parse(raw);
  if (entry === null) return null;
  if (entry) return [entry];
}

function quickMode(className: string): Mode | undefined {
  const file = readAdaptive();
  const state = file.classes[className];
  return configured(file, state);
}

/**
 * Decide the thinking level for one saved route. Returns undefined to run the saved route unchanged.
 * Reserves a trial slot atomically, so concurrent jobs never share a slot or exceed the pair limit.
 */
export async function adaptiveDispatch(className: string, input: DispatchInput): Promise<AdaptiveSlot | undefined> {
  const { routeIndex } = input;
  const mode = quickMode(className);
  if (mode !== 'experiment' && mode !== 'automatic') return;
  return updateAdaptive(file => {
    const now = input.now ?? Date.now();
    const runs = runIndex();
    const config = loadConfig();
    const cls = config?.classes.find(candidate => candidate.name === className);
    if (!config || !cls || input.routeKey !== primaryKey(config, cls, routeIndex)) return;
    const primary = cls.routes[routeIndex];
    const account = config.accounts.find(item => item.id === input.account.id);
    const group = primary && 'group' in primary ? config.groups?.find(item => item.name === primary.group) : undefined;
    const member = group && group.accounts.indexOf(input.account.id) + 1;
    if (!primary || ('account' in primary ? primary.account !== input.account.id || input.route.group :
        primary.group !== input.route.group || !member || (group?.mode !== 'auto' && member !== 1)) ||
        !account || usageConnection(absoluteAccount(account)) !== usageConnection(input.account) ||
        input.route.model !== primary.model || input.route.effort !== primary.effort) return;
    const owner = savedClass(file, cls);
    if (!trialMode(configured(file, owner))) return;
    const previous = routeAt(owner, routeIndex);
    const automatic = configured(file, owner) === 'automatic';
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
      eligibility = primaryEligibility(config, cls, { selected: member, members }, undefined, routeIndex);
      // The group can select a different member this time. Only the original meter can lift its pause.
      if (previous?.paused?.member && previous.paused.member !== member && eligibility.ok) {
        recovery = primaryEligibility(config, cls, { members }, previous.paused.member, routeIndex);
      }
    } else {
      eligibility = primaryEligibility(config, { ...cls, routes: [{ account: account.id, model: primary.model, effort: primary.effort }] },
        { capacity, catalog: catalog(input.preflight) });
      if (group) {
        const pinned = !automatic && previous && trialMode(previous.mode) && !capacityPause(previous.paused?.code) &&
          previous.route === primaryKey(config, cls, routeIndex) && previous.trial;
        eligibility = primaryEligibility(config, cls, { selected: member, members: group.accounts.map((id, i) => {
          if (id === account.id) return { catalog: catalog(input.preflight), capacity };
          const cached = manualCatalog(config, cls, id, routeIndex);
          if (cached !== undefined || !pinned) return { catalog: cached };
          // Older manual experiments predate the member cache. Identical orders can
          // still be proven by the full enrollment digest, using stored observations.
          return { catalog: catalog(input.preflight)?.map(entry => ({ ...entry, cliVersion: pinned.versions?.[i] })) };
        }) }, undefined, routeIndex);
      }
    }
    if (automatic) {
      for (const [name, other] of Object.entries(file.classes)) {
        for (const [i, route] of entries(other)) {
          if (!route.trial || route.trial.closed || now < deadline(route.trial, now)) continue;
          if (configured(file, other) === 'automatic') reconcileAutomatic(name, route, file, runs, now, i);
          else closeIfDone(route, now);
          other.revision++;
        }
      }
    }
    const oldTrial = previous?.trial;
    const oldMode = previous?.mode;
    const state = currentClass(file, config, cls, eligibility, now, routeIndex);
    if (oldTrial !== state.trial || oldMode !== state.mode) {
      owner.revision++;
    }
    if (reconcileAutomatic(className, state, file, runs, now, routeIndex, eligibility)) owner.revision++;
    if (automatic) {
      const auto = schedule(file, config, cls, routeIndex, state, eligibility, now, runs);
      if (state.cycle?.context?.versions && !eligibility.versions && eligibility.ok) return;
      if (!auto || auto.excluded || auto.state === 'finishing' || !adaptiveCandidate(input.job)) return;
      if (auto.state === 'waiting' && auto.pair && eligibility.exactModel === input.resolved.model) {
        const task = taskKey(input.job);
        if (task && [...runs.values()].some(r => r.class === className && taskKey(r) === task && r.outcome === 'ok' &&
            attemptFor(r)?.adaptive?.kind === 'trial')) return;
        const cycle = state.cycle!;
        if (cycle.queued) {
          remember(file, className, state, cycle.queued, new Date(now).toISOString(), routeIndex);
          delete state.applied;
          resetCycle(state, runs);
          delete cycle.queued;
        }
        cycle.other = state.trial;
        cycle.reason = auto.reason as Cycle['reason'];
        enroll(state, cls, eligibility, auto.pair[1], now, routeIndex);
        if (state.applied) state.mode = 'automatic';
        event(file, className, routeIndex, state.trial!, 'trial_start', auto.reason);
        owner.revision++;
      }
    }
    const applying = state.applied && state.trial?.closed;
    const trial = decisionTrial(state);
    if (!trial || account.provider !== trial.provider || !trialMode(state.mode)) return;
    const { saved, candidate } = trial;
    if (state.paused && trial.model === input.resolved.model && saved === primary.effort) {
      resumePaused(file, className, state, recovery ?? eligibility, runs, input.checkedAt, now, routeIndex);
    }
    if (state.paused || (trial.closed && !state.applied)) return;
    if (trial.model !== input.resolved.model || saved !== primary.effort || !supported(trial, eligibility)) {
      const issue = eligibility.reason === 'override' || eligibility.reason === 'version_unknown' ? eligibility.reason
        : trial.model !== input.resolved.model || eligibility.reason === 'group_models' ? 'model'
        : undefined;
      const code = capacity.code ?? (trial.basis === 'requested' && issue || 'unsupported');
      let affected = capacity.code ? member : eligibility.member ?? member;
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
      if (code === 'override') state.paused!.setting = eligibility.setting;
      if (code === 'model' && isModel(reportedModel) && reportedModel !== trial.model) {
        state.paused!.reportedModel = reportedModel;
      }
      owner.revision++;
      return;
    }
    const basis = trial.basis ?? 'confirmed';
    const binding = { basis, trial: trial.id, ...(basis === 'requested' && { member, signalKind: trial.signalKind }) };
    if (applying && state.applied) {
      const adopted = state.applied.runs ??= [];
      adopted.push(input.run);
      if (adopted.length > maxAdoptedRuns) adopted.splice(0, adopted.length - maxAdoptedRuns);
      return { ...binding, kind: state.applied.source, level: state.applied.level, saved };
    }
    const result = trialResult(state, file, runs, className, routeIndex)!;
    if (result.decline) { pause(state, 'decline', now); owner.revision++; return; }
    const task = taskKey(input.job);
    if (task) {
      // A retry must not earn a second verdict on a sibling after a successful job.
      for (const run of runs.values()) {
        if (run.class !== className || run.outcome !== 'ok' || taskKey(run) !== task) continue;
        const completed = attemptFor(run);
        if (completed?.adaptive?.kind === 'trial' && !ownsSlot(trial, completed, run.run)) return;
      }
      for (const [index, pair] of trial.pairs.entries()) {
        const slot = pair.tasks?.indexOf(task) ?? -1;
        if (slot !== -1 && pair.runs[slot]) {
          const origin = pair.origins?.[slot];
          if (origin && member && !pair.group.endsWith('|' + member)) return;
          return { ...binding, kind: 'trial', level: pair.order[slot], saved, trial: origin?.trial ?? trial.id, pair: origin?.pair ?? index, slot: slot as 0 | 1,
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
    owner.revision++;
    pair.runs[slot] = input.run;
    (pair.tasks ??= [null, null])[slot] = task;
    if (!automatic) closeIfDone(state, now);
    return { ...binding, kind: 'trial', level: pair.order[slot], saved, trial: trial.id, pair: index, slot };
  });
}

// The log is the completion order. A delayed writer may find a later pair already present.
export async function adaptiveAppended(name: string, attempt: RouteLog, now = Date.now(), run = '') {
  const slot = attempt.adaptive;
  if (!slot && quickMode(name) !== 'automatic') return;
  await updateAdaptive(file => {
    const owner = file.classes[name];
    const routeIndex = attempt.routeIndex ?? 0;
    const state = routeAt(owner, routeIndex);
    if (!state || state.route !== attempt.routeKey) return;
    const trial = state.trial;
    if (!trial || !trialMode(state.mode) || (slot && !ownsSlot(trial, attempt, run) && state.cycle?.other?.id !== slot.trial)) return;
    const runs = runIndex();
    if (reconcileAutomatic(name, state, file, runs, now, routeIndex)) owner.revision++;
  });
}

/** After an adaptive attempt: a setting the provider didn't confirm, or a cap, pauses the trial. */
export async function adaptiveFinished(className: string, attempt: RouteLog, now = Date.now(), member?: number): Promise<void> {
  const slot = attempt.adaptive;
  if (!slot || slot.basis === 'requested') return;
  const model = attempt.modelConfirmed !== true || attempt.modelRan !== (attempt.resolvedModel ?? attempt.model);
  const level = attempt.effortConfirmed !== true || attempt.effortRan !== slot.level;
  const mismatch = attempt.outcome === 'ok' && (model || level);
  const code: PauseCode | undefined = attempt.outcome === 'cap' ? 'cap' : mismatch ? 'mismatch' : undefined;
  if (!code) return;
  await updateAdaptive(file => {
    const owner = file.classes[className];
    const state = routeAt(owner, attempt.routeIndex ?? 0);
    if (!state || state.route !== attempt.routeKey) return;
    if (!state.trial || (state.trial.id !== slot.trial && state.cycle?.other?.id !== slot.trial) || !trialMode(state.mode) ||
        (slot.kind === 'trial' ? !!state.applied && !!state.trial.closed : state.applied?.source !== slot.kind) ||
        (state.paused && !(mismatch && autoPause(state.paused.code)))) return;
    pause(state, code, now, undefined, member, attempt.resetAt);
    if (mismatch) state.paused!.field = model && level ? 'model and level' : model ? 'model' : 'level';
    owner.revision++;
  });
}

/** Refusal pauses only the matching saved route. It reserves no slot. */
export async function adaptiveRefused(className: string, attempt: RouteLog, code: 'cap' | 'unsupported' | 'unknown_capacity' | 'version_unknown' = 'cap', member?: number, resetAt?: string, now = Date.now()): Promise<void> {
  if (!trialMode(quickMode(className))) return;
  await updateAdaptive(file => {
    const owner = file.classes[className];
    const state = routeAt(owner, attempt.routeIndex ?? 0);
    if (!state || state.route !== attempt.routeKey) return;
    if (!state.trial || state.trial.invalid || !trialMode(state.mode)) return;
    if (state.paused) {
      if (capacityPause(state.paused.code) && state.paused.member === member && code === 'cap' && resetAt && Date.parse(resetAt) > now) {
        state.paused.resetAt = resetAt;
        state.paused.remaining = 0;
      }
      return;
    }
    if (state.trial.closed && !state.applied) return;
    const requestedOnly = code === 'version_unknown';
    pause(state, requestedOnly && state.trial.basis !== 'requested' ? 'unsupported' : code, now, undefined, member, resetAt);
    owner.revision++;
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

export type View = RouteView & { configuredMode: Mode; routes: RouteView[] };
type RouteView = {
  automatic?: Automatic;
  routeIndex: number;
  source?: Source;
  workspace?: Mode;
  prior?: ClassState['prior'];
  changes?: (Change & { live?: boolean; revision?: number })[];
  class: string;
  revision: number;
  configRevision: string;
  mode: Mode;
  eligibility: Eligibility;
  /** The route's saved thinking level, whatever it is (`default` when the route uses the model's default). */
  saved?: string;
  candidate?: Level;
  /** The current route's model and provider (`group` for a group route). Trial evidence keeps its model in `trial.model`. */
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
  /** Set once a check pause has used its automatic resumes for the day: when the next one is allowed. */
  resumeAfter?: string;
  /** Set when a check pause can't resume even though checks pass. */
  resumeBlocked?: 'decline' | 'model' | 'levels';
  disabled?: ClassState['disabled'];
  dismissed: boolean;
  undone: boolean;
  trial?: Omit<Trial, 'pairs'> & { pausedMs: number; pairs: { total: number; complete: number; incomplete: number; jobs: number } };
  /** For a paused trial: Resume needs the route's last checked capacity above 20%. */
  resume?: { allowed: boolean; remaining?: number };
  result?: Omit<TrialResult, 'jobs'> & { jobs: TrialResult['jobs'] };
  history: HistoryResult & { since: string };
  error?: string;
};

type Context = Facts & { now?: number };
type Snapshot = ReturnType<typeof settingsSnapshot>;

// One config/state snapshot for the list. Read runs only if a current decision needs evaluation.
type ReadFacts = (snapshot: Snapshot, cls: Class, routeIndex: number) => Context;

// A scheduled read has no authority to change the route, enroll a class or reserve a job.
// Reread the connection, pause and meter inside the same locks as a manual Resume.
export async function recheckPaused(revision: string, names: (string | { name: string; routeIndex: number })[], facts: ReadFacts) {
  await updateAdaptive(file => {
    const snapshot = settingsSnapshot({ readOnly: true });
    if (snapshot.revision !== revision) return;
    const now = Date.now();
    const runs = runIndex();
    for (const target of names) {
      const { name, routeIndex } = typeof target === 'string' ? { name: target, routeIndex: 0 } : target;
      const cls = snapshot.config.classes.find(item => item.name === name);
      const owner = file.classes[name];
      const state = routeAt(owner, routeIndex);
      const pause = state?.paused;
      if (!cls || !state || !pause || !autoPause(pause.code) || state.route !== primaryKey(snapshot.config, cls, routeIndex)) continue;
      if (configured(file, owner) !== 'automatic') closeIfDone(state, now);
      const inputs = facts(snapshot, cls, routeIndex);
      const eligibility = primaryEligibility(snapshot.config, cls, inputs, pause.member, routeIndex);
      if (reconcileAutomatic(name, state, file, runs, now, routeIndex, eligibility)) owner.revision++;
      if (state.paused !== pause) continue;
      const reading = inputs.members ? inputs.members[(pause.member ?? 1) - 1] : inputs;
      if (reading?.checkedAt === undefined) continue;
      resumePaused(file, name, state, eligibility, runs, reading.checkedAt, now, routeIndex);
    }
  });
}

// Either independent read can arrive last. Recheck the standing choice and capacity
// under the same locks as dispatch. Respect Custom edits and never restart an existing trial.
export async function enrollWaiting(facts: ReadFacts) {
  const current = readAdaptive();
  if (!trialMode(current.mode) && !Object.values(current.classes).some(owner => trialMode(configured(current, owner)))) return;
  await withConfigWrite(() => withLock(adaptivePath(), () => {
    const file = readAdaptive();

    const snapshot = settingsSnapshot({ readOnly: true });
    let changed = false;
    const runs = runIndex();
    for (const cls of snapshot.config.classes) {
      const owner = file.classes[cls.name];
      if (!trialMode(configured(file, owner)) || owner?.source?.kind === 'pending') continue;
      for (const index of cls.routes.keys()) {
        const prior = routeAt(owner, index);
        if (configured(file, owner) === 'automatic') {
          const input = facts(snapshot, cls, index);
          const now = input.now ?? Date.now();
          const eligibility = primaryEligibility(snapshot.config, cls, input, prior?.paused?.member, index);
          const before = JSON.stringify(prior);
          const state = currentClass(file, snapshot.config, cls, eligibility, now, index);
          reconcileAutomatic(cls.name, state, file, runs, now, index, eligibility);
          if (JSON.stringify(state) !== before) {
            file.classes[cls.name].revision++;
            changed = true;
          }
          continue;
        }
        const eligibility = primaryEligibility(snapshot.config, cls, facts(snapshot, cls, index), undefined, index);
        if (prior && trialMode(prior.mode) && prior.route === primaryKey(snapshot.config, cls, index)) {
          const recorded = recordVersions(prior, runs, cls.name, index);
          if (normalizeCatalog(prior, eligibility) || recorded) {
            file.classes[cls.name].revision++;
            changed = true;
          }
          continue;
        }
        if (!eligibility.ok) continue;
        const state = currentClass(file, snapshot.config, cls, eligibility, Date.now(), index);
        if (state.mode !== 'experiment' || state.trial?.closed) continue;
        file.classes[cls.name].revision++;
        changed = true;
      }
    }
    if (changed) saveAdaptive(file);
  }));
}

export function availability(snapshot: Snapshot, facts: ReadFacts, file = readAdaptive()) {
  const { config, revision: configRevision } = snapshot;
  let trials = false;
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
  function routeRow(cls: Class, routeIndex: number) {
    const route = cls.routes[routeIndex];
    const owner = savedClass(file, cls);
    const provider = !route ? undefined : 'group' in route ? 'group' :
      config.accounts.find(account => account.id === route.account)?.provider;
    const inputs = facts(snapshot, cls, routeIndex);
    const now = inputs.now ?? Date.now();
    if (provider === 'codex' && inputs.catalog?.some(entry => entry.comparison?.confirmable)) trials = true;
    const eligibility = primaryEligibility(config, cls, inputs, routeAt(owner, routeIndex)?.paused?.member, routeIndex);
    if (eligibility.provider !== 'codex' && eligibility.catalogRevision && eligibility.reason !== eligibility.provider) trials = true;
    // Project inheritance on a copy. The locked write must start from the real
    // setting, or a preview can become a stopped trial in the class history.
    const savedMode = routeAt(owner, routeIndex)?.mode;
    const saved = savedRoute(file, config, cls, now, routeIndex);
    const state = currentClass(file, config, cls, eligibility, now, routeIndex, trialMode(saved.mode) ? saved : { ...saved });
    const excludeMode: Mode = owner.source?.kind === 'custom' ? saved.mode :
      route && savedMode === 'recommend' ? 'recommend' : 'off';
    const standing = configured(file, owner) === 'automatic';
    if (standing) reconcileAutomatic(cls.name, state, file, classRuns(cls.name), now, routeIndex, eligibility);
    const auto = standing ? schedule(file, config, cls, routeIndex, state, eligibility, now, classRuns(cls.name), classRuns) : undefined;
    const trial = state.trial;
    const projected = !!trial && trial !== saved.trial;
    // Stop keeps an invalid comparison closed. Bulk setup must not offer a pair
    // that only an explicit restart can replace.
    const current = trial && (trialMode(state.mode) || (!!trial.invalid && !state.disabled));
    if (!standing && (state.mode === 'automatic' || trial?.basis === 'requested')) {
      reconcileAutomatic(cls.name, state, file, classRuns(cls.name), now, routeIndex);
    }
    const valid = current && supported(trial, eligibility);
    const result = valid && trial.closed && !state.applied && !state.paused ? trialResult(state, file, classRuns(cls.name), cls.name, routeIndex) : undefined;
    const canAdopt = state.mode === 'experiment' && !!result?.gates.qualifies && result.evidence !== state.dismissed &&
      !result.jobs.some(job => job.category === 'pending');
    const experiment = eligibility.ok && !current;
    // Explicitly replacing a finished Custom choice starts a new comparison. Invalid
    // results always require Restart, even when the workspace takes ownership.
    const carry = !!current && !projected && (!!trial.invalid || !trial.closed ||
      (owner.source?.kind !== 'custom' && state.applied?.source !== 'manual'));
    return { class: cls.name, routeIndex, provider, model: route?.model, saved: route?.effort ?? 'default', mode: state.mode,
      source: owner.source!, revision: owner.revision, excludeMode, projected, carry, closed: !!current && !!trial.closed,
      winner: canAdopt && !state.undone ? result?.evidence : undefined, undone: !!state.undone,
      signalKind: current ? trial.signalKind : undefined,
      invalidReason: current ? trial.invalidReason : undefined, reversed: current ? trial.reversed : undefined,
      basis: current ? trial.basis ?? 'confirmed' : eligibility.basis,
      separation: current && trial.basis === 'requested' ? trialResult(state, file, classRuns(cls.name), cls.name, routeIndex)?.separation : undefined,
      automatic: auto, candidate: auto?.pair?.[1] ?? (current ? trial.candidate : undefined), applied: state.applied?.level,
      next: auto ? automaticNext(auto, state, route?.effort ?? 'default') : valid && !state.paused ? state.applied?.level ?? (trial.closed ? trial.saved : 'random') : route?.effort ?? 'default',
      paused: state.paused, capacityCutoff: capacityCutoff(state), resumeAfter: resumeAfter(file, cls.name, state, routeIndex, now),
      resumeBlocked: resumeBlocked(file, cls.name, state, eligibility, () => classRuns(cls.name), routeIndex), neighbours: eligibility.neighbours, eligibility,
      modes: { off: true, recommend: true, history: true, experiment, automatic: true },
      reasons: { experiment: eligibility.reason, automatic: undefined } };
  }
  const classes = config.classes.map(cls => {
    const routes = cls.routes.map((_, index) => routeRow(cls, index));
    return { ...routes[0], configuredMode: configured(file, file.classes[cls.name]), routes };
  });
  const mode = file.mode ?? 'off';
  const revision = createHash('sha256').update(JSON.stringify([configRevision, mode, trials, classes])).digest('hex');
  return { configRevision, revision, mode, trials, classes, configured: file.mode !== undefined };
}

export type RoutePair = { class: string; routeIndex: number; candidate: Level; catalogRevision: string };

function pairChoices(pairs: RoutePair[] = []) {
  const choices = new Map<string, RoutePair>();
  for (const pair of pairs) {
    const key = JSON.stringify([pair.class, pair.routeIndex]);
    if (choices.has(key)) throw new AdaptiveInvalid('Choose one neighbour per route.');
    choices.set(key, pair);
  }
  return {
    take(name: string, index: number, eligibility: Eligibility) {
      const key = JSON.stringify([name, index]);
      const pair = choices.get(key);
      if (!pair) return;
      choices.delete(key);
      if (pair.catalogRevision !== eligibility.catalogRevision) throw new AdaptiveConflict('The catalog changed.');
      if (!eligibility.ok || !eligibility.neighbours.includes(pair.candidate)) throw new AdaptiveInvalid('Choose one neighbour.');
      return pair.candidate;
    },
    check() {
      if (choices.size) throw new AdaptiveInvalid('Unexpected route choice.');
    },
  };
}

function stopClass(file: AdaptiveFile, name: string, owner: ClassState, at: string, reason: Change['reason']) {
  for (const [index, state] of entries(owner)) {
    retire(file, name, index, state, at, reason);
    remember(file, name, state, reason, at, index);
    stop(state, at);
  }
}

export type WorkspaceAction = { revision: string } & (
  { action: 'stop' } | { action: 'set'; mode: Mode; keep: boolean; pairs: Record<string, Level>; routePairs?: RoutePair[]; included?: string[] }
);

// The default and every choice commit together. Stop first journals the outstanding
// operations, so an interrupted write leaves exactly those IDs available for recovery.
export async function setWorkspace(action: WorkspaceAction, facts: ReadFacts): Promise<string[]> {
  return updateAdaptive(file => {
    const snapshot = settingsSnapshot();
    const view = availability(snapshot, facts, structuredClone(file));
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
          names.some(name => !active.has(name) || (action.keep && file.classes[name]?.source?.kind === 'custom'))) {
        throw new AdaptiveInvalid('Invalid class selection.');
      }
    }
    if (target === 'experiment' && !view.trials) throw new AdaptiveConflict('The trial can’t start until its checks pass.');
    const choices = new Map(action.action === 'set' ? Object.entries(action.pairs) : []);
    const additional = pairChoices(action.action === 'set' ? action.routePairs : []);
    const pending: string[] = [];
    const first = snapshot.config.classes[0];
    const now = (first && facts(snapshot, first, 0).now) ?? Date.now();
    const at = new Date(now).toISOString();
    const runs = runIndex();
    file.mode = target;
    for (const [name, owner] of Object.entries(file.classes)) {
      if (!active.has(name) && owner.source?.kind === 'pending') {
        stopClass(file, name, owner, at, 'stop_all');
        transition(owner, { kind: 'follows' });
      }
    }
    for (const [index, row] of view.classes.entries()) {
      const cls = snapshot.config.classes[index];
      const owner = savedClass(file, cls);
      if (included && !included.has(cls.name)) {
        if (row.source.kind === 'custom') continue;
        stopClass(file, cls.name, owner, at, 'stop');
        if (row.excludeMode === 'recommend') {
          for (const i of cls.routes.keys()) {
            const state = ensureRoute(owner, i);
            state.mode = 'recommend';
            state.route = primaryKey(snapshot.config, cls, i);
            delete state.disabled;
          }
        }
        transition(owner, { kind: 'custom' }, row.excludeMode);
        continue;
      }
      if (action.action === 'set' && action.keep && row.source.kind === 'custom') continue;
      if (action.action === 'stop' && entries(owner).some(([, state]) => state.mode !== 'off')) {
        const id = randomUUID();
        transition(owner, { kind: 'pending', id });
        pending.push(id);
        continue;
      }
      transition(owner, { kind: 'follows' });
      for (const route of row.routes) {
        const i = route.routeIndex;
        const state = ensureRoute(owner, i);
        if (target === 'automatic') {
          const check = route.eligibility;
          const explicit = additional.take(cls.name, i, check);
          if (!i && explicit && choices.has(cls.name)) throw new AdaptiveInvalid('Choose one neighbour per route.');
          const pin = explicit ?? (i === 0 ? choices.get(cls.name) : undefined);
          if (pin && !check.neighbours.includes(pin)) throw new AdaptiveInvalid('Choose one neighbour.');
          if (!i) choices.delete(cls.name);
          currentClass(file, snapshot.config, cls, check, now, i);
          if (pin && !state.cycle?.excluded) policy(file, cls.name, i, state, at, 'pin', pin);
          reconcileAutomatic(cls.name, state, file, runs, now, i, check);
          continue;
        }
        retire(file, cls.name, i, state, at, target);
        // A retained invalid result on an inactive route still needs the new
        // workspace policy below, without enrolling another trial.
        if (comparing && route.carry && trialMode(state.mode)) {
          if (target === 'experiment' && state.mode === 'automatic') {
            remember(file, cls.name, state, target, at, i);
            delete state.applied;
            state.mode = 'experiment';
          }
          continue;
        }
        remember(file, cls.name, state, target, at, i);
        stop(state, at);
        if (target === 'off') continue;
        state.route = primaryKey(snapshot.config, cls, i);
        const retired = !!state.disabled;
        delete state.disabled;
        if (comparing && route.eligibility.ok && (!state.trial?.invalid || retired)) {
          const explicit = additional.take(cls.name, i, route.eligibility);
          const candidate = explicit ?? (i === 0 ? choices.get(cls.name) : undefined) ?? route.neighbours[0];
          if (!route.neighbours.includes(candidate)) throw new AdaptiveInvalid('Choose one neighbour.');
          if (!i && !explicit) choices.delete(cls.name);
          enroll(state, cls, route.eligibility, candidate, now, i);
        } else state.mode = 'recommend';
      }
    }
    additional.check();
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
    stopClass(file, name, state, at, 'stop_all');
    transition(state, { kind: 'follows' });
  });
}

export function adaptiveView(className: string, context: Context | ReadFacts = {}, snapshot = settingsSnapshot({ readOnly: true })): View {
  const { config, revision: configRevision } = snapshot;
  const cls = config.classes.find(candidate => candidate.name === className);
  const target = cls ?? { name: className, routes: [] };
  const now = typeof context === 'function' ? Date.now() : context.now ?? Date.now();
  const since = now - trialDays * dayMs;
  let file: AdaptiveFile;
  let unreadable = false;
  try { file = readAdaptive(); }
  catch { file = empty(); unreadable = true; }
  const runs = unreadable ? new Map<string, RunLog>() : runIndex();
  const owner = savedClass(file, target);
  function routeView(routeIndex: number): RouteView {
    const facts = typeof context === 'function' ? context(snapshot, target, routeIndex) : context;
    const eligibility = primaryEligibility(config, target, facts, routeAt(owner, routeIndex)?.paused?.member, routeIndex);
    if (unreadable) return {
      class: className, routeIndex, revision: 0, configRevision, mode: 'off', eligibility, next: null, suggested: null, suggestedSource: null,
      dismissed: false, undone: false, history: { since: new Date(since).toISOString(), rows: [], unconfirmed: [], suggested: null }, error: 'state',
    };
    const remaining = eligibility.remaining;
    const state = currentClass(file, config, target, eligibility, now, routeIndex);
    reconcileAutomatic(className, state, file, runs, now, routeIndex, eligibility);
    const automatic = schedule(file, config, target, routeIndex, state, eligibility, now, runs, () => runs);
    const result = trialResult(state, file, runs, className, routeIndex);
    const primary = cls?.routes[routeIndex];
    const provider = !primary ? undefined : 'group' in primary ? 'group'
      : config.accounts.find(account => account.id === primary.account)?.provider;
    const saved = primary ? primary.effort ?? 'default' : undefined;
    const validPair = state.trial && supported(state.trial, eligibility);
    const resumeTrial = decisionTrial(state);
    const qualifies = Boolean(result?.gates.qualifies && state.trial?.closed);
    const fromTrial = qualifies && validPair && !state.paused && result && state.mode !== 'off' && state.mode !== 'recommend' &&
      state.dismissed !== result.evidence ? state.trial!.candidate : null;
    const members = !primary ? [] : 'group' in primary
      ? config.groups?.find(group => group.name === primary.group)?.accounts ?? [] : [primary.account];
    const accounts = members.flatMap(id => config.accounts.find(account => account.id === id) ?? []);
    const model = eligibility.exactModel ?? primary?.model;
    const history = evaluateHistory({ className, binding: { className, routeIndex, routeKey: primaryKey(config, target, routeIndex) },
      accounts, model: model ?? '', alias: primary?.model, saved: saved ?? 'default',
      neighbours: eligibility.neighbours, runs: runs.values(), records: Object.values(file.evidence), since });
    // History is advisory: it shows only once a class opts in, and only Recommend puts it in the class summary.
    const fromHistory = state.mode !== 'off' ? history?.suggested ?? null : null;
    const suggested = state.mode === 'recommend' ? fromHistory : fromTrial;
    const next: RouteView['next'] = !validPair || state.mode === 'off' ? saved ?? null
      : state.applied && !state.paused ? state.applied.level
      : state.mode === 'experiment' && state.trial && !state.trial.closed && !state.paused ? 'random'
      : saved ?? null;
    return {
      class: className, routeIndex, revision: owner.revision, configRevision, mode: state.mode, eligibility, source: owner.source, workspace: file.mode ?? 'off',
      automatic, saved, candidate: automatic?.pair?.[1] ?? (state.mode === 'recommend' ? history.candidate?.level : state.trial?.candidate),
      // History and the summary follow the saved route, eligible or not. A past trial keeps its own model in `trial`.
      model, provider,
      next: automatic ? automaticNext(automatic, state, saved ?? 'default') : next, suggested, suggestedSource: suggested ? state.mode === 'recommend' ? 'history' : 'trial' : null,
      applied: state.applied && { ...state.applied, runs: undefined, qualifies: state.applied.source === 'automatic' || qualifies },
      paused: state.paused, capacityCutoff: capacityCutoff(state), resumeAfter: resumeAfter(file, className, state, routeIndex, now),
      resumeBlocked: resumeBlocked(file, className, state, eligibility, () => runs, routeIndex), disabled: state.disabled, prior: state.prior,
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
        ? { resume: { allowed: !!resumeTrial && supported(resumeTrial, eligibility) && freshCapacity(state, facts, now) &&
            !trialResult({ ...state, trial: resumeTrial }, file, runs, className, routeIndex)?.decline, ...(remaining === undefined ? {} : { remaining }) } } : {}),
      history: { ...history, since: new Date(since).toISOString(), suggested: fromHistory },
    };
  }
  const routes = target.routes.map((_, i) => routeView(i));
  // Changes are newest first. Even the same level can win twice in one clock tick.
  const liveRoutes = new Set<RouteState>();
  const changes = file.changes?.map(event => {
    const { class: name, routeIndex = 0, saved, level, reason, at, provider, basis, signalKind, remaining } = event;
    const owner = file.classes[name];
    const route = routeAt(owner, routeIndex);
    const live = reason === 'winner' && route?.applied?.source === 'automatic' && !liveRoutes.has(route) &&
      route.applied.at === at && route.applied.level === level &&
      config.classes.some(item => item.name === name && primaryKey(config, item, routeIndex) === route.route);
    if (live) liveRoutes.add(route);
    return { class: name, routeIndex, saved, level, reason, at, basis, provider, signalKind, remaining,
      trial: event.trial, model: event.model, pair: event.pair, cause: event.cause, outcome: event.outcome, ...(live && { live, revision: owner.revision }) };
  });
  for (const route of routes) route.changes = changes?.filter(e => e.class === className && e.routeIndex === route.routeIndex);
  return { ...(routes[0] ?? routeView(0)), configuredMode: configured(file, owner), routes, changes };
}

export type Action = { routeIndex?: number } & (
  | { action: 'policy'; policy: 'auto' | 'pin' | 'exclude'; confirm: true; levels?: Level[]; catalogRevision?: string }
  | { action: 'restart'; levels: Level[]; confirm: true; catalogRevision: string }
  | { action: 'mode'; mode: 'recommend' }
  | { action: 'mode'; mode: 'experiment'; routePairs?: RoutePair[]; levels: Level[]; confirm: true; catalogRevision: string }
  | { action: 'mode'; mode: 'automatic'; routePairs?: RoutePair[]; evidence?: string; confirm: true }
  | { action: 'apply' | 'dismiss'; evidence: string }
  | { action: 'undo' | 'stop' | 'resume' });

export async function adaptiveAction(className: string, revision: number, configRevision: string, action: Action,
  context: Context | ReadFacts = {}): Promise<void> {
  await updateAdaptive(file => {
    const snapshot = settingsSnapshot();
    if (snapshot.revision !== configRevision) throw new AdaptiveConflict(action.action === 'mode' && action.mode === 'experiment'
      ? 'The route or its levels changed. The experiment didn’t start.' : 'Saved classes changed. Reload and try again.');
    const cls = snapshot.config.classes.find(candidate => candidate.name === className);
    if (!cls) throw new AdaptiveInvalid('Unknown class');
    const routeIndex = action.routeIndex ?? 0;
    if (!Number.isSafeInteger(routeIndex) || !cls.routes[routeIndex]) throw new AdaptiveInvalid('Unknown saved route.');
    const read = (index: number) => typeof context === 'function' ? context(snapshot, cls, index) : context;
    const facts = read(routeIndex);
    const now = facts.now ?? Date.now();
    const runs = runIndex();
    const owner = savedClass(file, cls);
    if (owner.revision !== revision) throw new AdaptiveConflict(action.action === 'mode' && action.mode === 'experiment'
      ? 'The results changed. The experiment didn’t start.' : 'Adaptive Thinking changed. Reload and try again.');
    const existing = routeAt(owner, routeIndex);
    if (action.action === 'policy' && existing?.route && existing.route !== primaryKey(snapshot.config, cls, routeIndex))
      throw new AdaptiveConflict('The route changed.');
    const state = savedRoute(file, snapshot.config, cls, now, routeIndex);
    const eligibility = primaryEligibility(snapshot.config, cls, facts, state.paused?.member, routeIndex);
    const remaining = eligibility.remaining;
    normalizeCatalog(state, eligibility);
    reconcileAutomatic(className, state, file, runs, now, routeIndex);
    const at = new Date(now).toISOString();
    const result = trialResult(state, file, runs, className, routeIndex);
    const candidate = (levels: Level[], catalogRevision: string) => {
      const saved = cls.routes[routeIndex].effort;
      if (levels.length !== 2 || !levels.every(isLevel) || !saved || !levels.includes(saved) ||
          levels[0] === levels[1] || (action.action === 'restart' && levels[0] !== saved)) throw new AdaptiveInvalid('Choose one neighbour.');
      if (catalogRevision !== eligibility.catalogRevision) throw new AdaptiveConflict('The route or its levels changed. The experiment didn’t start.');
      const other = levels.find(level => level !== saved)!;
      if (!eligibility.neighbours.includes(other)) throw new AdaptiveInvalid('Choose one neighbour.');
      if (!eligibility.ok) throw new AdaptiveConflict('The results changed. The experiment didn’t start.');
      return other;
    };
    const qualifying = (evidence: string) => {
      if (state.mode !== 'experiment' || !state.trial?.closed || !result || result.evidence !== evidence || state.dismissed === evidence ||
          !result.gates.qualifies || result.jobs.some(j => j.category === 'pending') || state.applied || state.paused || !supported(state.trial, eligibility)) {
        throw new AdaptiveConflict(`Results changed. ${label(state.trial?.candidate)} wasn’t applied.`);
      }
      return { basis: state.trial.basis ?? 'confirmed', level: state.trial.candidate, evidence, at };
    };
    switch (action.action) {
      case 'policy': {
        if (action.confirm !== true || action.routeIndex === undefined || !['auto','pin','exclude'].includes(action.policy))
          throw new AdaptiveInvalid('Choose and confirm a route policy.');
        if (configured(file, owner) !== 'automatic' || owner.source?.kind === 'pending' ||
            (state.route && state.route !== primaryKey(snapshot.config, cls, routeIndex))) throw new AdaptiveConflict('Check the route and mode.');
        if (action.policy === 'pin' && state.cycle?.excluded) throw new AdaptiveConflict('Include this route first.');
        if (action.policy === 'pin' && (!Array.isArray(action.levels) || action.levels[0] !== cls.routes[routeIndex].effort || !action.catalogRevision))
          throw new AdaptiveInvalid('Choose the saved level and one neighbour.');
        currentClass(file, snapshot.config, cls, eligibility, now, routeIndex);
        policy(file, className, routeIndex, state, at, action.policy, action.policy === 'pin' ? candidate(action.levels!, action.catalogRevision!) : undefined);
        break;
      }
      case 'restart': {
        if (!action.confirm || !state.trial?.invalid || configured(file, owner) !== 'experiment' ||
            state.route !== primaryKey(snapshot.config, cls, routeIndex) || state.disabled || owner.source?.kind === 'pending') {
          throw new AdaptiveConflict('Only a trial with no clear difference can restart.');
        }
        enroll(state, cls, eligibility, candidate(action.levels, action.catalogRevision), now, routeIndex);
        break;
      }
      case 'mode': {
        if (action.mode !== 'recommend' && action.confirm !== true) throw new AdaptiveInvalid('Confirm the mode change.');
        const choices = pairChoices(action.mode === 'recommend' ? undefined : action.routePairs);
        if (action.mode === 'automatic') {
          if (action.evidence !== undefined) {
            if (state.cycle?.excluded || (state.cycle?.pin && state.cycle.pin !== state.trial?.candidate))
              throw new AdaptiveConflict('Check this route’s policy.');
            state.applied = { ...qualifying(action.evidence), source: 'automatic' };
            state.mode = 'automatic';
            delete state.undone;
            remember(file, className, state, 'winner', at, routeIndex);
          }
          transition(owner, { kind: 'custom' }, 'automatic');
          for (const i of cls.routes.keys()) {
            const check = primaryEligibility(snapshot.config, cls, read(i), undefined, i);
            const route = currentClass(file, snapshot.config, cls, check, now, i);
            const pin = choices.take(className, i, check);
            if (pin && !route.cycle?.excluded) policy(file, className, i, route, at, 'pin', pin);
            reconcileAutomatic(className, route, file, runs, now, i, check);
          }
          choices.check();
          return;
        }
        if (action.mode === 'recommend') {
          if (entries(owner).some(([, route]) => route.mode !== 'off')) throw new AdaptiveConflict('Use Stop & revert before switching modes.');
        } else if (action.mode === 'experiment') {
          if (configured(file, owner) === 'automatic') {
            for (const [i, route] of entries(owner)) retire(file, className, i, route, at, 'experiment');
          }
          const other = candidate(action.levels, action.catalogRevision);
          if (state.trial?.invalid && !state.disabled) throw new AdaptiveConflict('Use Restart to retest a pair with no clear difference.');
          if (trialMode(state.mode)) {
            if (state.trial?.candidate !== other) throw new AdaptiveConflict('Stop before changing levels.');
            if (state.mode === 'automatic') {
              remember(file, className, state, 'experiment', at, routeIndex);
              delete state.applied;
              state.mode = 'experiment';
            }
          } else {
            state.route = primaryKey(snapshot.config, cls, routeIndex);
            enroll(state, cls, eligibility, other, now, routeIndex);
          }
        }
        for (const index of cls.routes.keys()) {
          if (index === routeIndex && action.mode !== 'recommend') continue;
          const sibling = savedRoute(file, snapshot.config, cls, now, index);
          if (trialMode(sibling.mode)) {
            if (action.mode === 'experiment' && sibling.mode === 'automatic') {
              remember(file, className, sibling, 'experiment', at, index);
              delete sibling.applied;
              sibling.mode = 'experiment';
            }
            continue;
          }
          const check = primaryEligibility(snapshot.config, cls, read(index), undefined, index);
          sibling.route = primaryKey(snapshot.config, cls, index);
          sibling.mode = 'recommend';
          if (action.mode !== 'recommend' && check.ok && (!sibling.trial?.invalid || sibling.disabled)) {
            enroll(sibling, cls, check, choices.take(className, index, check) ?? check.neighbours[0], now, index);
          }
          delete sibling.disabled;
        }
        choices.check();
        transition(owner, { kind: 'custom' }, action.mode);
        return;
      }
      case 'apply':
        if (configured(file, owner) === 'automatic') throw new AdaptiveConflict('Automatic manages this route.');
        state.applied = { ...qualifying(action.evidence), source: 'manual' };
        delete state.undone;
        break;
      case 'dismiss':
        if (!result || result.evidence !== action.evidence) throw new AdaptiveConflict('Results changed. Reload and try again.');
        state.dismissed = action.evidence;
        break;
      case 'undo':
        if (!state.applied && !(state.mode === 'automatic' && state.paused)) throw new AdaptiveConflict('Nothing to undo.');
        if (configured(file, owner) === 'automatic') {
          (state.cycle ??= { attempts: [] }).excluded = true;
          retire(file, className, routeIndex, state, at, 'undo');
        }
        remember(file, className, state, 'undo', at, routeIndex);
        delete state.applied;
        clearPause(state, now);
        if (state.mode === 'automatic') state.mode = 'experiment';
        state.undone = at;
        break;
      case 'stop':
        stopClass(file, className, owner, at, 'stop');
        break;
      case 'resume':
        if (!state.paused || !state.trial || !canResume(state)) {
          throw new AdaptiveConflict('Nothing to resume.');
        }
        // A trial would pause again at the next job, so Resume waits for a confirmed reading above the limit.
        const resumeTrial = decisionTrial(state)!;
        if (!supported(resumeTrial, eligibility) || !freshCapacity(state, facts, now) ||
            trialResult({ ...state, trial: resumeTrial }, file, runs, className, routeIndex)?.decline) {
          if (state.trial.provider !== 'codex' || (remaining !== undefined && remaining > 20)) throw new AdaptiveConflict('The trial can’t resume until its checks pass.');
          throw new AdaptiveConflict(remaining === undefined
            ? 'Codex hasn’t reported how much is left. Check the Codex account, then resume.'
            : `Codex has ${Math.round(remaining)}% left. You can resume above 20%.`);
        }
        clearPause(state, now);
        break;
    }
    if (action.action === 'stop') transition(owner, owner.source?.kind === 'pending' ? { kind: 'follows' } : { kind: 'custom' }, 'off');
    else if (action.action === 'apply' || action.action === 'undo') transition(owner, { kind: 'custom' }, configured(file, owner));
    else if (owner.source?.kind === 'pending' && action.action !== 'dismiss') transition(owner, { kind: 'custom' });
    else owner.revision++;
  });
}

const label = (level?: Level) => level === 'xhigh' ? 'XHigh' : level ? level[0].toUpperCase() + level.slice(1) : 'The saved level';

// ---------- Evidence ----------

export type EvidenceInput = Omit<Evidence, 'at'>;

/** Record one judgment. Exact replays change nothing, older revisions are refused, and Automatic re-checks at once. */
export async function recordEvidence(input: EvidenceInput, now = Date.now(), facts?: ReadFacts): Promise<{ changed: boolean }> {
  const index = runIndex();
  const run = index.get(input.run);
  if (!run) throw new AdaptiveInvalid('Unknown run');
  if (run.fusion || (input.rootRun && index.get(input.rootRun)?.fusion)) {
    throw new AdaptiveInvalid('Fusion runs don’t count toward Adaptive Thinking');
  }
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
    const subject = input.id === 'fix' ? runs.get(input.rootRun ?? previous?.rootRun ?? '') : run;
    const owner = file.classes[run.class];
    if (owner && subject) {
      const snapshot = facts && configured(file, owner) === 'automatic' ? settingsSnapshot() : undefined;
      const cls = snapshot?.config.classes.find(item => item.name === run.class);
      for (const [routeIndex, state] of entries(owner)) {
        const trial = state.trial;
        if (!trial) continue;
        if (configured(file, owner) === 'automatic') {
          const check = snapshot && cls && facts && primaryKey(snapshot.config, cls, routeIndex) === state.route
            ? primaryEligibility(snapshot.config, cls, facts(snapshot, cls, routeIndex), state.paused?.member, routeIndex) : undefined;
          if (reconcileAutomatic(run.class, state, file, runs, now, routeIndex, check)) owner.revision++;
          continue;
        }
        const attempt = attemptFor(subject, { className: run.class, routeIndex, routeKey: state.route }, trial);
        if (!attempt || attempt.outcome !== 'ok' || (!ownsSlot(trial, attempt, subject.run) && !state.applied?.runs?.includes(subject.run))) continue;
        if (reconcileRequested(run.class, state, file, runs, now, routeIndex)) owner.revision++;
      }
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
  const trialRun = Object.values(file.classes).some(owner => entries(owner).some(([, state]) =>
    state.trial?.pairs.some(pair => pair.runs.includes(fix.run))));
  if (trialRun || fix.attempts.some(a => a.adaptive?.kind === 'trial')) throw new AdaptiveInvalid('A trial job can’t be a fix');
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

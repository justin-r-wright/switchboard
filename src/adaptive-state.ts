import { randomInt, randomUUID } from 'node:crypto';
import {
  evaluateHistory, evaluateTrial, evidenceSources, sizeBand, jobResult, activeEvidence, recentDrop, rerunIndex, trialDays, trialPairs,
  verdicts, type Evidence, type FailureCode, type HistoryResult, type Level, type Trial, type TrialResult,
} from './adaptive.js';
import { isLevel, isModel, primaryEligibility, primaryKey, scopedCapacity, type Eligibility, type Facts } from './adaptive-policy.js';
import { usageConnection } from './usage.js';
import { absoluteAccount, loadConfig, settingsSnapshot } from './config.js';
import type { Repo } from './handoff.js';
import { readRuns, runIdPattern, statePath, withConfigWrite, type AdaptiveSlot, type RouteLog, type RunLog } from './state.js';
import { atomicJson, readPrivate, withLock } from './storage.js';
import type { Account, Class, Config, Job, Preflight, Route } from './types.js';

// Adaptive Thinking keeps its own private record. Missing state means Off, so upgrades and new classes
// never enroll on their own. Config is never rewritten from here.

export type Mode = 'off' | 'recommend' | 'experiment' | 'automatic';
export const modes: Mode[] = ['off', 'recommend', 'experiment', 'automatic'];
export type PauseCode = 'cap' | 'low_capacity' | 'unknown_capacity' | 'mismatch' | 'decline' | 'unsupported' | FailureCode | 'drop';
export type ClassState = {
  mode: Mode;
  revision: number;
  /** The primary route this state was set up for. Any edit to it turns Adaptive Thinking off. */
  route?: string;
  trial?: Trial;
  applied?: { level: Level; evidence: string; source: 'manual' | 'automatic'; at: string; runs?: string[] };
  paused?: { code: PauseCode; at: string; remaining?: number; field?: 'model' | 'level' | 'model and level' };
  dismissed?: string;
  undone?: string;
  disabled?: { code: 'route_changed' | 'upgrade'; at: string };
};
export type AdaptiveFile = { version: 2; classes: Record<string, ClassState>; evidence: Record<string, Evidence> };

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

function validTrial(trial: unknown): trial is Trial {
  if (!record(trial) || typeof trial.id !== 'string' || !isLevel(trial.saved) || !isLevel(trial.candidate) ||
      trial.saved === trial.candidate || !isModel(trial.model) || trial.provider !== 'codex' ||
      (trial.catalogRevision !== undefined && !/^[a-f0-9]{64}$/.test(String(trial.catalogRevision))) || !Number.isFinite(Date.parse(String(trial.started))) ||
      !Number.isFinite(Date.parse(String(trial.ends))) || !Array.isArray(trial.pairs) || trial.pairs.length > trialPairs) return false;
  return trial.pairs.every(pair => record(pair) && typeof pair.group === 'string' && Array.isArray(pair.order) &&
    pair.order.length === 2 && pair.order.includes(trial.saved) && pair.order.includes(trial.candidate) &&
    Array.isArray(pair.runs) && pair.runs.length === 2 && pair.runs.every(validRun) &&
    (pair.tasks === undefined || (Array.isArray(pair.tasks) && pair.tasks.length === 2 &&
      pair.tasks.every(task => task === null || typeof task === 'string'))));
}

function validClass(state: unknown): state is ClassState {
  if (!record(state) || !modes.includes(state.mode as Mode) || !Number.isSafeInteger(state.revision)) return false;
  if (state.trial !== undefined && !validTrial(state.trial)) return false;
  if (state.mode !== 'off' && (typeof state.route !== 'string' || !/^v2:[a-f0-9]{64}$/.test(state.route))) return false;
  if ((state.mode === 'automatic' || state.mode === 'experiment') && !state.trial?.catalogRevision) return false;
  const applied = state.applied;
  if (applied !== undefined && (!record(applied) || !state.trial || applied.level !== state.trial.candidate || typeof applied.evidence !== 'string' ||
    !state.trial.closed || (state.mode === 'automatic' ? applied.source !== 'automatic' :
      state.mode !== 'experiment' || applied.source !== 'manual'))) return false;
  return state.paused === undefined || (record(state.paused) && typeof state.paused.code === 'string');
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
      delete state.route;
      delete state.applied;
      delete state.paused;
    }
    parsed.version = 2;
  }
  if (!record(parsed) || parsed.version !== 2 || !record(parsed.classes) || !record(parsed.evidence) ||
      !Object.values(parsed.classes).every(validClass) || !Object.values(parsed.evidence).every(validEvidence)) {
    throw new AdaptiveStateError('Adaptive Thinking state has an unexpected shape');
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

function closeIfDone(trial: Trial | undefined, now = Date.now()) {
  if (!trial || trial.closed) return;
  if (now >= Date.parse(trial.ends)) trial.closed = { at: new Date(now).toISOString(), reason: 'time' };
  else if (trial.pairs.length >= trialPairs && trial.pairs.every(pair => pair.runs.every(Boolean))) {
    trial.closed = { at: new Date(now).toISOString(), reason: 'pairs' };
  }
}

function reconcileRoute(state: ClassState, config: Config, cls: Class | undefined, now = Date.now()): boolean {
  if (state.mode === 'off') return false;
  if (cls && state.route && primaryKey(config, cls) === state.route) return false;
  state.mode = 'off';
  state.disabled = { code: 'route_changed', at: new Date(now).toISOString() };
  delete state.applied;
  delete state.paused;
  if (state.trial && !state.trial.closed) state.trial.closed = { at: new Date(now).toISOString(), reason: 'stopped' };
  return true;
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
      if (reconcileRoute(state, config, cls, now)) {
        state.revision++;
        changed = true;
      }
    }
    if (changed) atomicJson(adaptivePath(), file);
  });
}

// ---------- Results ----------

function runIndex(): Map<string, RunLog> {
  return new Map(readRuns(Number.MAX_SAFE_INTEGER, { readOnly: true }).map(run => [run.run, run]));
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
    { group: '', pair: index, slot: 0 }));
  return recentDrop(jobs, result.saved);
}

/** Automatic gives way the moment its evidence no longer qualifies. Manual choices stay, with a warning. */
function reconcileAutomatic(state: ClassState, file: AdaptiveFile, runs: Map<string, RunLog>, now = Date.now()): boolean {
  if (state.mode !== 'automatic' || state.applied?.source !== 'automatic') return false;
  const result = trialResult(state, file, runs);
  const failure = !result ? 'sparse' : result.gates.failure ?? (adoptedDrop(state, file, result, runs) ? 'drop' : undefined);
  if (!failure) return false;
  delete state.applied;
  state.paused = { code: failure, at: new Date(now).toISOString() };
  return true;
}

// ---------- Dispatch ----------

export const groupKey = (job: Pick<Job, 'platform' | 'origin' | 'prompt'>) =>
  [job.platform, job.origin?.agentId ?? '', sizeBand(Buffer.byteLength(job.prompt))].join('|');
const taskKey = (job: Pick<Job, 'platform' | 'origin'>) => job.origin?.taskId ? `${job.platform}:${job.origin.taskId}` : null;

export function adaptiveCandidate(job: Job): boolean {
  return !job.effortOverride && !job.resume && !job.noTools && !job.omitContent;
}

function pause(state: ClassState, code: PauseCode, now: number, remaining?: number) {
  state.paused = { code, at: new Date(now).toISOString(), ...(remaining === undefined ? {} : { remaining }) };
}

function supported(trial: Trial, eligibility: Eligibility) {
  return eligibility.ok && eligibility.neighbours.includes(trial.candidate) &&
    trial.catalogRevision === eligibility.catalogRevision;
}

type DispatchInput = {
  account: Account;
  route: Route;
  resolved: Route;
  preflight: Extract<Preflight, { ok: true }>;
  job: Job;
  run: string;
  now?: number;
};

function quickMode(className: string): Mode | undefined {
  const state = readAdaptive().classes[className];
  return state?.mode;
}

/**
 * Decide the thinking level for one primary attempt. Returns undefined to run the saved route unchanged.
 * Reserves a trial slot atomically, so concurrent jobs never share a slot or exceed the pair limit.
 */
export async function adaptiveDispatch(className: string, input: DispatchInput): Promise<AdaptiveSlot | undefined> {
  const mode = quickMode(className);
  if (mode !== 'experiment' && mode !== 'automatic') return;
  const now = input.now ?? Date.now();
  const runs = runIndex();
  return updateAdaptive(file => {
    const state = file.classes[className];
    if (!state) return;
    const config = loadConfig();
    const cls = config?.classes.find(candidate => candidate.name === className);
    if (!config || !cls) return;
    if (reconcileRoute(state, config, cls, now)) state.revision++;
    const primary = cls.routes[0];
    const account = config.accounts.find(item => item.id === input.account.id);
    const trial = state.trial;
    if (!trial || !primary || !('account' in primary) || primary.account !== input.account.id ||
        !account || usageConnection(absoluteAccount(account)) !== usageConnection(input.account) ||
        account.provider !== trial.provider || input.route.model !== primary.model || input.route.effort !== primary.effort ||
        state.mode === 'off' || state.mode === 'recommend') return;
    const { saved, candidate } = trial;
    if (state.mode === 'automatic') {
      if (reconcileAutomatic(state, file, runs, now)) { state.revision++; return; }
      if (state.paused || !state.applied) return;
    }
    if (state.paused) return;
    closeIfDone(trial, now);
    if (trial.closed && !state.applied) return;
    const { comparison, efforts, windows } = input.preflight;
    const capacity = scopedCapacity(account, input.resolved, windows);
    const eligibility = primaryEligibility(config, cls, { capacity,
      catalog: [{ id: input.resolved.model, label: '', efforts: efforts ?? [], comparison }] });
    if (trial.model !== input.resolved.model || saved !== primary.effort || !supported(trial, eligibility)) {
      pause(state, capacity.code ?? 'unsupported', now, capacity.code ? capacity.remaining : undefined);
      state.revision++;
      return;
    }
    if (state.applied) {
      const adopted = state.applied.runs ??= [];
      adopted.push(input.run);
      if (adopted.length > maxAdoptedRuns) adopted.splice(0, adopted.length - maxAdoptedRuns);
      return { kind: state.applied.source, level: state.applied.level, saved };
    }
    const result = evaluateTrial(trial, runs, Object.values(file.evidence));
    if (result.decline) { pause(state, 'decline', now); state.revision++; return; }
    const task = taskKey(input.job);
    if (task) {
      for (const [index, pair] of trial.pairs.entries()) {
        const slot = pair.tasks?.indexOf(task) ?? -1;
        if (slot !== -1 && pair.runs[slot]) {
          return { kind: 'trial', level: pair.order[slot], saved, trial: trial.id, pair: index, slot: slot as 0 | 1,
            root: pair.runs[slot]! };
        }
      }
    }
    const group = groupKey(input.job);
    let index = trial.pairs.findIndex(pair => pair.group === group && pair.runs.some(run => run === null));
    if (index === -1) {
      if (trial.pairs.length >= trialPairs) return;
      const order: [Level, Level] = randomInt(2) ? [saved, candidate] : [candidate, saved];
      index = trial.pairs.push({ group, order, runs: [null, null], tasks: [null, null] }) - 1;
    }
    const pair = trial.pairs[index];
    const slot = pair.runs[0] === null ? 0 : 1;
    pair.runs[slot] = input.run;
    (pair.tasks ??= [null, null])[slot] = task;
    closeIfDone(trial, now);
    return { kind: 'trial', level: pair.order[slot], saved, trial: trial.id, pair: index, slot };
  });
}

/** After an adaptive attempt: a setting the provider didn't confirm, or a cap, pauses the trial. */
export async function adaptiveFinished(className: string, attempt: RouteLog, now = Date.now()): Promise<void> {
  const slot = attempt.adaptive;
  if (!slot || slot.kind !== 'trial') return;
  const model = attempt.modelConfirmed !== true || attempt.modelRan !== attempt.model;
  const level = attempt.effortConfirmed !== true || attempt.effortRan !== slot.level;
  const mismatch = attempt.outcome === 'ok' && (model || level);
  const code: PauseCode | undefined = attempt.outcome === 'cap' ? 'cap' : mismatch ? 'mismatch' : undefined;
  if (!code) return;
  await updateAdaptive(file => {
    const state = file.classes[className];
    if (!state?.trial || state.trial.id !== slot.trial || state.mode !== 'experiment' || state.paused || state.applied) return;
    pause(state, code, now);
    if (mismatch) state.paused!.field = model && level ? 'model and level' : model ? 'model' : 'level';
    state.revision++;
  });
}

/** A refusal on the primary must not let a fallback reserve a trial slot. */
export async function adaptivePrimaryRefused(className: string, code: 'cap' | 'unsupported' = 'cap', now = Date.now()): Promise<void> {
  if (quickMode(className) !== 'experiment') return;
  await updateAdaptive(file => {
    const state = file.classes[className];
    if (!state || state.mode !== 'experiment' || !state.trial || state.trial.closed || state.paused || state.applied) return;
    pause(state, code, now);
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
  disabled?: ClassState['disabled'];
  dismissed: boolean;
  undone: boolean;
  trial?: Omit<Trial, 'pairs'> & { pairs: { total: number; complete: number; incomplete: number; jobs: number } };
  /** For a paused trial: Resume needs the primary's last checked capacity above 20%. */
  resume?: { allowed: boolean; remaining?: number };
  result?: Omit<TrialResult, 'jobs'> & { jobs: TrialResult['jobs'] };
  history: HistoryResult & { since: string };
  error?: string;
};

type Context = Facts & { now?: number };
type Snapshot = ReturnType<typeof settingsSnapshot>;

// One config/state snapshot for the list. Read runs only if a current decision needs evaluation.
export function availability(snapshot: Snapshot, facts: (snapshot: Snapshot, cls: Class) => Facts) {
  const { config, revision: configRevision } = snapshot;
  const file = readAdaptive();
  const now = Date.now();
  let byClass: Map<string, Map<string, RunLog>> | undefined;
  function classRuns(name: string) {
    if (!byClass) {
      byClass = new Map();
      for (const run of readRuns(Number.MAX_SAFE_INTEGER, { readOnly: true })) {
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
    const state: ClassState = Object.hasOwn(file.classes, cls.name) ? file.classes[cls.name] : { mode: 'off', revision: 0 };
    reconcileRoute(state, config, cls, now);
    closeIfDone(state.trial, now);
    const eligibility = primaryEligibility(config, cls, facts(snapshot, cls));
    const trial = state.trial;
    const current = trial && (state.mode === 'experiment' || state.mode === 'automatic');
    const valid = current && supported(trial, eligibility);
    if (state.mode === 'automatic') reconcileAutomatic(state, file, classRuns(cls.name), now);
    const result = valid && trial.closed && !state.applied && !state.paused ? trialResult(state, file, classRuns(cls.name)) : undefined;
    const automatic = state.mode === 'experiment' && !!result?.gates.qualifies && result.evidence !== state.dismissed;
    const experiment = eligibility.ok && !current;
    return { class: cls.name, provider, model: route?.model, saved: route?.effort ?? 'default', mode: state.mode,
      candidate: current ? trial.candidate : undefined, applied: valid && !state.paused ? state.applied?.level : undefined,
      paused: state.paused, neighbours: eligibility.neighbours, eligibility,
      modes: { off: true, recommend: true, history: true, experiment, automatic },
      reasons: { experiment: eligibility.reason, automatic: automatic ? undefined : 'winner_required' } };
  });
  return { configRevision, classes };
}

export function adaptiveView(className: string, facts: Context = {}, snapshot = settingsSnapshot({ readOnly: true })): View {
  const now = facts.now ?? Date.now();
  const remaining = facts.capacity?.remaining;
  const { config, revision: configRevision } = snapshot;
  const cls = config.classes.find(candidate => candidate.name === className);
  const eligibility = primaryEligibility(config, cls ?? { name: className, routes: [] }, facts);
  const since = now - trialDays * dayMs;
  let file: AdaptiveFile;
  try {
    file = readAdaptive();
  } catch {
    return {
      class: className, revision: 0, configRevision, mode: 'off', eligibility, next: null, suggested: null, suggestedSource: null,
      dismissed: false, undone: false, history: { since: new Date(since).toISOString(), rows: [], unconfirmed: [], suggested: null }, error: 'state',
    };
  }
  const state: ClassState = Object.hasOwn(file.classes, className) ? file.classes[className] : { mode: 'off', revision: 0 };
  const revision = state.revision;
  reconcileRoute(state, config, cls, now);
  closeIfDone(state.trial, now);
  const runs = runIndex();
  reconcileAutomatic(state, file, runs, now);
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
  const history = evaluateHistory({ className, accounts, model: primary?.model ?? '', saved: saved ?? 'default',
    neighbours: eligibility.neighbours, runs: runs.values(), records: Object.values(file.evidence), since });
  // History is advisory: it shows only once a class opts in, and only Recommend puts it in the class summary.
  const fromHistory = state.mode !== 'off' ? history?.suggested ?? null : null;
  const suggested = state.mode === 'recommend' ? fromHistory : fromTrial;
  const next: View['next'] = !validPair || state.mode === 'off' ? saved ?? null
    : state.applied && !state.paused ? state.applied.level
    : state.mode === 'experiment' && state.trial && !state.trial.closed && !state.paused ? 'random'
    : saved ?? null;
  return {
    class: className, revision, configRevision, mode: state.mode, eligibility,
    saved, candidate: state.mode === 'recommend' ? history.candidate?.level : state.trial?.candidate,
    // History and the summary follow the current primary, eligible or not. A past trial keeps its own model in `trial`.
    model: primary?.model, provider,
    next, suggested, suggestedSource: suggested ? state.mode === 'recommend' ? 'history' : 'trial' : null,
    applied: state.applied && { ...state.applied, runs: undefined, qualifies },
    paused: state.paused, disabled: state.disabled,
    dismissed: Boolean(result && state.dismissed === result.evidence),
    undone: Boolean(state.undone),
    trial: state.trial && { ...state.trial, pairs: {
      total: state.trial.pairs.length,
      complete: result?.pairs.complete ?? 0,
      incomplete: result?.pairs.incomplete ?? 0,
      jobs: state.trial.pairs.reduce((sum, pair) => sum + pair.runs.filter(Boolean).length, 0),
    } },
    result,
    ...(state.mode === 'experiment' && state.paused && state.trial && !state.trial.closed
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
    const remaining = facts.capacity?.remaining;
    const runs = runIndex();
    const current = Object.hasOwn(file.classes, className) ? file.classes[className] : undefined;
    if ((current?.revision ?? 0) !== revision) throw new AdaptiveConflict(action.action === 'mode' && action.mode === 'experiment'
      ? 'The results changed. The experiment didn’t start.' : 'Adaptive Thinking changed. Reload and try again.');
    const state: ClassState = current ?? { mode: 'off', revision: 0 };
    const eligibility = primaryEligibility(snapshot.config, cls, facts);
    reconcileRoute(state, snapshot.config, cls, now);
    closeIfDone(state.trial, now);
    reconcileAutomatic(state, file, runs, now);
    const at = new Date(now).toISOString();
    const result = trialResult(state, file, runs);
    const qualifying = (evidence: string) => {
      if (state.mode !== 'experiment' || !state.trial?.closed || !result || result.evidence !== evidence || state.dismissed === evidence ||
          !result.gates.qualifies || state.applied || state.paused || !supported(state.trial, eligibility)) {
        throw new AdaptiveConflict(`Results changed. ${label(state.trial?.candidate)} wasn’t applied.`);
      }
      return { level: state.trial.candidate, evidence, at };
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
          if (!eligibility.ok || (state.mode !== 'off' && state.mode !== 'recommend')) {
            throw new AdaptiveConflict('The results changed. The experiment didn’t start.');
          }
          state.mode = 'experiment';
          state.route = primaryKey(snapshot.config, cls);
          state.trial = {
            id: `t_${randomUUID()}`, started: at, ends: new Date(now + trialDays * dayMs).toISOString(),
            saved, candidate, model: primary.model, provider: 'codex', catalogRevision: eligibility.catalogRevision, pairs: [],
          };
          delete state.disabled;
          delete state.dismissed;
        } else {
          state.applied = { ...qualifying(action.evidence), source: 'automatic' };
          state.mode = 'automatic';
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
        delete state.applied;
        delete state.paused;
        if (state.mode === 'automatic') state.mode = 'experiment';
        state.undone = at;
        break;
      case 'stop':
        state.mode = 'off';
        delete state.applied;
        delete state.paused;
        delete state.undone;
        delete state.dismissed;
        if (state.trial && !state.trial.closed) state.trial.closed = { at, reason: 'stopped' };
        break;
      case 'resume':
        if (state.mode !== 'experiment' || !state.paused || !state.trial || state.trial.closed) {
          throw new AdaptiveConflict('Nothing to resume.');
        }
        // A trial would pause again at the next job, so Resume waits for a confirmed reading above the limit.
        if (!supported(state.trial, eligibility) || result?.decline) {
          if (remaining !== undefined && remaining > 20) throw new AdaptiveConflict('The trial can’t resume until its checks pass.');
          throw new AdaptiveConflict(remaining === undefined
            ? 'Codex hasn’t reported how much is left. Check the Codex account, then resume.'
            : `Codex has ${Math.round(remaining)}% left. You can resume above 20%.`);
        }
        delete state.paused;
        break;
    }
    state.revision = (current?.revision ?? 0) + 1;
    file.classes[className] = state;
  });
}

const label = (level?: Level) => level === 'xhigh' ? 'XHigh' : level ? level[0].toUpperCase() + level.slice(1) : 'The saved level';

// ---------- Evidence ----------

export type EvidenceInput = Omit<Evidence, 'at'>;

/** Record one judgment. Exact replays change nothing, older revisions are refused, and Automatic re-checks at once. */
export async function recordEvidence(input: EvidenceInput, now = Date.now()): Promise<{ changed: boolean }> {
  const runs = runIndex();
  const run = runs.get(input.run);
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
    for (const state of Object.values(file.classes)) {
      if (reconcileAutomatic(state, file, runs, now)) state.revision++;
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

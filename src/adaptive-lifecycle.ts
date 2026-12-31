import { activeEvidence, attemptFor, combine, completed, trialPairs, type Binding, type Evidence, type Trial, type TrialResult } from './adaptive.js';
import { isVersion, type Eligibility } from './adaptive-policy.js';
import type { RunLog } from './state.js';
import type { Class, Config } from './types.js';

export const day = 86_400_000;
export const triggers = ['model', 'cli', 'catalog', 'quality', 'mix', 'age'] as const;
export const outcomes = ['winner', 'held', 'no_winner', 'invalid', 'timeout', 'stopped'] as const;
export const reasons = [...triggers, 'pin', 'only', 'lower', 'history', 'held', 'invalid', 'no_winner', 'winner', 'remaining'] as const;
type Trigger = typeof triggers[number];
type Reason = typeof reasons[number];
type Outcome = typeof outcomes[number];
type Pair = [string, string];
type Result = { id: string; candidate: string; outcome: Outcome; at: string; retired?: true };
export type Cycle = {
  context?: { neighbours: string[]; model: string; versions?: string[]; catalog: string };
  pin?: string;
  excluded?: boolean;
  attempts: Result[];
  other?: Trial;
  lastClose?: string;
  boundary?: string;
  queued?: Trigger;
  reason?: Reason;
  preferred?: string;
};
export type Automatic = {
  state: 'waiting' | 'queued' | 'testing' | 'finishing' | 'cooldown' | 'paused' | 'unavailable' | 'settled' | 'inconclusive' | 'excluded';
  reason: string;
  pair?: Pair;
  nextPair?: Pair;
  previous?: { pair: Pair; outcome: Outcome };
  eligibleAt?: string;
  reviewAt?: string;
  pinned: Pair | null;
  pinnedOutcome?: Outcome;
  excluded: boolean;
  /** Set only when `state === 'queued'` and the caller supplied run lookups. */
  blocker?: Blocker;
};
/** The open trial that keeps a queued route off its accounts. Never derived from the current time. */
export type Blocker = {
  class: string;
  routeIndex: number;
  /** `[saved, candidate]` of the holder trial. */
  pair: Pair;
  complete: number;
  expectedAt?: string;
  checkAt?: string;
  latestAt: string;
  /** Other overlapping holders that must also close before the accounts free up. */
  others: number;
};

export const levelRank = ['low', 'medium', 'high', 'xhigh', 'max'];
// Fails closed: an unknown level counts as raising, so it still holds the account.
export function raisesLevel(saved: string, candidate: string) {
  const s = levelRank.indexOf(saved), c = levelRank.indexOf(candidate);
  return s < 0 || c < 0 || c > s;
}

/**
 * When a holder trial is likely to release its accounts, from logged end times only.
 * `ended` returns a finished run's end time; runs missing from the log are not counted.
 */
export function freesUp(trial: Trial, ended: (runId: string) => number | undefined, paused: boolean) {
  const started = Date.parse(trial.started);
  let complete = 0;
  let lastAt = started;
  for (const pair of trial.pairs) {
    const times = pair.runs.map(id => id ? ended(id) : undefined);
    if (!times.every(t => t !== undefined && Number.isFinite(t))) continue;
    complete++;
    lastAt = Math.max(lastAt, ...times as number[]);
  }
  const latest = paused ? started + 60 * day : Date.parse(trial.ends);
  const iso = (ms: number) => new Date(ms).toISOString();
  const pace = (lastAt - started) / complete;
  const estimate = !paused && complete >= 5;
  const expectedAt = estimate ? iso(Math.min(lastAt + (trialPairs - complete) * pace, latest)) : undefined;
  const checkAt = estimate && complete < 20 && !trial.firstPassPairs
    ? iso(Math.min(lastAt + (20 - complete) * pace, latest)) : undefined;
  return { complete, latestAt: iso(latest), ...expectedAt && { expectedAt }, ...checkAt && { checkAt } };
}

export function members(config: Config, cls: Class, index: number) {
  const route = cls.routes[index];
  return !route ? [] : 'account' in route ? [route.account] : config.groups?.find(g => g.name === route.group)?.accounts ?? [];
}

export function occupied(accounts: string[], reservations: string[][]) {
  return reservations.some(group => group.some(id => accounts.includes(id)));
}

export function contextChange(old: Cycle['context'], next: NonNullable<Cycle['context']>): Trigger | undefined {
  if (!old) return;
  if (old.model !== next.model) return 'model';
  if (old.catalog !== next.catalog) return 'catalog';
}

export function outcome(trial: Trial, result: TrialResult): Outcome {
  if (trial.invalid) return 'invalid';
  if (trial.closed?.reason === 'stopped') return 'stopped';
  if (trial.closed?.reason === 'time') return 'timeout';
  const { gates, candidate, saved, separation } = result;
  if (result.jobs.some(j => j.category === 'pending') || (separation && separation.status !== 'passed')) return 'no_winner';
  if (gates.qualifies) return 'winner';
  const observed = gates.coverage.groups.length && gates.coverage.groups.every(g => g.saved[1] && g.candidate[1]);
  const measured = observed && candidate.timingComplete && saved.timingComplete &&
    !candidate.conflicts && !saved.conflicts && candidate.assigned >= trialPairs && saved.assigned >= trialPairs;
  return measured && (gates.failure === 'first_pass' || gates.failure === 'groups' ||
    (gates.failure === 'timing' && gates.timing.saving !== null)) ? 'held' : 'no_winner';
}

export function rank(scores: { candidate: string; saving: number }[], ordered: string[]) {
  return scores.filter(s => ordered.includes(s.candidate)).sort((a, b) =>
    b.saving - a.saving || ordered.indexOf(a.candidate) - ordered.indexOf(b.candidate))[0]?.candidate;
}

export function shifted(buckets: string[]) {
  if (buckets.length < 40) return false;
  const delta = new Map<string, number>();
  buckets.slice(-40).forEach((key, i) => delta.set(key, (delta.get(key) ?? 0) + (i < 20 ? -1 : 1)));
  return [...delta.values()].reduce((sum, n) => sum + Math.abs(n), 0) >= 10;
}

export function fell(worked: boolean[]) {
  return worked.length >= 30 && worked.slice(-30, -10).filter(Boolean).length -
    2 * worked.slice(-10).filter(Boolean).length >= 2;
}

export function review(cycle: Cycle, trial: Pick<Trial, 'provider' | 'model' | 'basis' | 'saved'>, applied: boolean, binding: Binding, runs: Map<string, RunLog>,
  records: Evidence[], now: number): Trigger | undefined {
  if (!cycle.lastClose) return;
  const since = Date.parse(cycle.lastClose);
  const evidence = activeEvidence(records);
  const fixes = new Set([...evidence.fixes.values()].flat().map(f => f.run));
  const buckets: string[] = [];
  const worked: boolean[] = [];
  const seen = new Set<string>();
  let consuming = !!cycle.boundary && runs.has(cycle.boundary);
  for (const run of runs.values()) {
    const a = attemptFor(run, binding);
    const skip = consuming;
    if (run.run === cycle.boundary) consuming = false;
    if (!a || !completed(run, a) || a.routeKey !== binding.routeKey || a.provider !== trial.provider) continue;
    const task = run.origin?.taskId ? JSON.stringify([run.platform, run.origin.taskId]) : run.run;
    if (seen.has(task)) continue;
    seen.add(task);
    if (skip || !(Date.parse(run.ended) >= since) || fixes.has(run.run) || a.trialIssue || a.adaptive?.root ||
        a.adaptive?.kind === 'trial' || !run.size || a.modelConfirmed !== true || a.modelRan !== trial.model ||
        (a.resolvedModel ?? a.model) !== trial.model) continue;
    const level = trial.basis === 'requested' ? a.effortRequested : a.effortConfirmed ? a.effortRan : undefined;
    if (!level || level !== (a.adaptive?.level ?? trial.saved) || a.effort !== trial.saved ||
        (a.adaptive && (a.adaptive.basis ?? 'confirmed') !== (trial.basis ?? 'confirmed')) ||
        (trial.basis === 'requested' && !isVersion(a.cliVersion))) continue;
    buckets.push(JSON.stringify([run.platform, run.origin?.agentId, run.size, a.account]));
    if (applied || level !== trial.saved) continue;
    const { verdict } = combine(evidence.verdicts.get(run.run) ?? []);
    if (verdict && verdict !== 'conflict') worked.push(verdict === 'worked');
  }
  if (fell(worked)) return 'quality';
  if (shifted(buckets)) return 'mix';
  if (now - since >= 90 * day) return 'age';
}

export function plan(cycle: Cycle, saved: string, eligibility: Eligibility, trial: Trial | undefined,
  applied: boolean, pause: string | undefined, busy: boolean, now: number, history: () => string | null): Automatic {
  const { pin, excluded, attempts, preferred, lastClose } = cycle;
  const queued = cycle.queued === 'cli' ? undefined : cycle.queued;
  const pair = (level: string): Pair => [saved, level];
  // A pin changes future choices, never the identity of the last completed trial.
  const previous = attempts.at(-1);
  const base = { pinned: pin ? pair(pin) : null, excluded: !!excluded,
    pinnedOutcome: attempts.find(a => a.candidate === pin)?.outcome,
    previous: previous && { pair: pair(previous.candidate), outcome: previous.outcome } };
  if (excluded) return { ...base, state: 'excluded', reason: 'exclude' };
  const active = trial && !trial.closed ? trial : undefined;
  const choices = eligibility.neighbours.filter(level => !pin || level === pin);
  const pending = choices.filter(level => level !== active?.candidate && (queued || !attempts.some(a => a.candidate === level)));
  const first = !active && (!attempts.length || queued);
  const suggestion = first && !pin && pending.length > 1 ? history() : null;
  const winner = first && preferred && pending.includes(preferred) ? preferred : undefined;
  const suggested = suggestion && pending.includes(suggestion) ? suggestion : undefined;
  const candidate = active?.candidate ?? winner ?? suggested ?? pending[0];
  const next = pending.find(level => level !== candidate);
  const prior = previous?.outcome;
  // A win can leave a different neighbour to compare against the saved level.
  const followUp = prior === 'winner' && candidate ? 'remaining' :
    prior === 'held' || prior === 'invalid' || prior === 'winner' ? prior : 'no_winner';
  const reason = active ? (cycle.reason === 'cli' ? 'auto' : cycle.reason ?? 'only') : queued ?? (pin ? 'pin' : winner ? 'winner' : suggested ? 'history' :
    prior ? followUp : choices.length > 1 ? 'lower' : 'only');
  const view = { ...base, reason, pair: candidate ? pair(candidate) : undefined, nextPair: next ? pair(next) : undefined };
  if (pause || !eligibility.ok || !choices.length) {
    const unavailable = !pause && (eligibility.ok || ['singleton', 'group_levels', 'unsupported', 'default', 'unranked', 'ultra', 'persistent'].includes(eligibility.reason ?? ''));
    return { ...view, state: unavailable ? 'unavailable' : 'paused', reason: pause ?? eligibility.reason ?? 'unsupported' };
  }
  if (active) return { ...view, state: full(active) ? 'finishing' : 'testing' };
  if (!candidate) {
    const conclusive = attempts.some(a => choices.includes(a.candidate) &&
      (a.outcome === 'held' || (a.retired && a.outcome === 'winner')));
    return { ...view, state: applied || conclusive ? 'settled' : 'inconclusive',
      reviewAt: lastClose && new Date(Date.parse(lastClose) + 90 * day).toISOString() };
  }
  if (lastClose && now < Date.parse(lastClose) + day) {
    return { ...view, state: 'cooldown', eligibleAt: new Date(Date.parse(lastClose) + day).toISOString() };
  }
  // Only a trial that raises the level can add spend, so only it waits for another one to finish.
  return { ...view, state: busy && raisesLevel(saved, candidate) ? 'queued' : 'waiting' };
}

export const full = (trial: Trial) => trial.pairs.length >= trialPairs && trial.pairs.every(p => p.runs.every(Boolean));

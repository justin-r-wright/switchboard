import { createHash } from 'node:crypto';
import { isLevel, isVersion } from './adaptive-policy.js';
import type { Basis, Provider, Signal, TrialIssue } from './types.js';
import type { RouteLog, RunLog } from './state.js';

// Adaptive Thinking results. Everything here is a pure function of the trial record, the local run
// summaries and the locally recorded verdicts, so a correction recomputes every number the same way.

export type Level = string;
export const verdicts = ['worked', 'fixes', 'failed'] as const;
export type Verdict = typeof verdicts[number];
export const evidenceSources = ['user', 'test', 'verifier', 'task'] as const;
export type EvidenceSource = typeof evidenceSources[number];

/** One locally recorded judgment. `id` is `first-pass`, `check` or `fix`. A `fix` record links `run` to `rootRun`. */
export type Evidence = {
  run: string;
  source: EvidenceSource;
  id: 'first-pass' | 'check' | 'fix';
  revision: number;
  verdict: Verdict | null;
  changeSha?: string;
  rootRun?: string;
  accepted?: boolean;
  confirmed?: true;
  at: string;
};

type Origin = { trial: string; pair: number };

export type Pair = {
  group: string;
  order: [Level, Level];
  runs: [string | null, string | null];
  cliVersions?: [string | null, string | null];
  origins?: [Origin | null, Origin | null];
  /** `platform:task` of the job that took each slot, so a rerun of that task reuses the level. */
  tasks?: [string | null, string | null];
};

export type Separation = {
  status: 'pending' | 'passed' | 'invalid';
  complete: number;
  wins: number;
  nonTies: number;
  p: number;
  medianLift: number | null;
};

export type Trial = {
  basis?: Basis;
  versions?: string[];
  higher?: Level;
  signalKind?: Signal['kind'];
  firstPassPairs?: number;
  lastCheckedRun?: string;
  invalid?: Separation;
  invalidReason?: 'no_separation' | 'lost_separation';
  reversed?: true;
  id: string;
  started: string;
  ends: string;
  /** Time added back to the deadline. Holds check pauses as well as usage pauses; the stored name predates them. */
  capacityPauses?: { start: string; end?: string }[];
  saved: Level;
  candidate: Level;
  model: string;
  provider: Provider;
  catalogRevision?: string;
  pairs: Pair[];
  closed?: { at: string; reason: 'pairs' | 'time' | 'stopped' | 'invalid' };
};

export const trialPairs = 100;
export const trialDays = 30;
const minimumCoverage = 0.9;
const maximumCoverageGap = 0.05;
const qualityLimit = -0.05;
const requiredSaving = 0.15;
const declineAfter = 10;
const declinePoints = 0.1;

export function wilson(successes: number, total: number, z = 1.96): [number, number] | undefined {
  if (!total) return;
  const p = successes / total;
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denominator;
  const half = z * Math.sqrt(p * (1 - p) / total + z2 / (4 * total * total)) / denominator;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

const points = (value: number) => Math.round(value * 10000) / 100;

export type Category = 'eligible' | 'pending' | 'cancelled' | 'error' | 'review' | 'quota' | 'fallback' | 'mismatch' | 'ambiguous';
export type JobResult = {
  root: string;
  origin?: Origin;
  level: Level;
  group: string;
  pair: number;
  slot: 0 | 1;
  runs: string[];
  category: Category;
  verdict: Verdict | 'conflict' | null;
  sources: EvidenceSource[];
  accepted: 'first' | 'fix' | null;
  fixes: { run: string; seconds?: number; accepted: boolean }[];
  seconds?: number;
  tokens?: { input: number; output: number; partial: boolean };
  retries: number;
  changeSha?: string;
};

export type Arm = {
  level: Level;
  assigned: number;
  eligible: number;
  evaluated: number;
  unknown: number;
  conflicts: number;
  firstPass: number;
  fixes: number;
  failed: number;
  accepted: number;
  interval?: [number, number];
  seconds: number;
  timingComplete: boolean;
  secondsPerAcceptance?: number;
  inputTokens?: number;
  outputTokens?: number;
  tokensPartial: boolean;
  retries: number;
  linkedFixes: number;
  excluded: Record<Exclude<Category, 'eligible'>, number>;
};

export type FailureCode = 'separation' | 'sparse' | 'coverage' | 'groups' | 'first_pass' | 'quality' | 'worst_case' | 'conflict' | 'timing';
export type Gates = {
  qualifies: boolean;
  /** The first failing check, in the order the rules list them. */
  failure?: FailureCode;
  coverage: { ok: boolean; coverage: [number | null, number | null]; gap: number | null; groups: GroupRow[] };
  quality: { ok: boolean; difference: number | null; gap: number | null; worstGap: number | null };
  timing: { ok: boolean; saving: number | null };
};
export type GroupRow = { group: string; candidate: [number, number]; saved: [number, number]; ok: boolean };

export type TrialResult = {
  separation?: Separation;
  firstPassPairs?: number;
  jobs: JobResult[];
  candidate: Arm;
  saved: Arm;
  pairs: { total: number; complete: number; incomplete: number };
  gates: Gates;
  decline: boolean;
  evidence: string;
};

export type Binding = { className: string; routeIndex: number; routeKey?: string };

// A reservation can fail before another route succeeds. Select by saved position and
// fingerprint first, then check the trial. Only old, single-attempt primaries lack both.
// A merged trial owns individual historical slots, never the entire old trial.
export function ownsSlot(trial: Trial, attempt: RouteLog, run: string) {
  const a = attempt.adaptive;
  if (!a) return false;
  if (a.trial === trial.id) return true;
  if (a.kind !== 'trial' || a.slot === undefined) return false;
  const slot = a.slot;
  return trial.pairs.some(pair => {
    const origin = pair.origins?.[slot];
    return origin && origin.trial === a.trial && origin.pair === a.pair &&
      pair.runs[slot] === (a.root ?? run) && pair.order[slot] === a.level && a.saved === trial.saved &&
      attempt.provider === trial.provider && (attempt.resolvedModel ?? attempt.model) === trial.model &&
      (a.basis ?? 'confirmed') === (trial.basis ?? 'confirmed') &&
      (trial.basis !== 'requested' || (a.member === undefined ? !/\|\d+$/.test(pair.group) : pair.group.endsWith('|' + a.member)));
  });
}

export function attemptFor(run: RunLog, binding?: Binding, trial?: Trial): RouteLog | undefined {
  if (binding && run.class !== binding.className) return;
  const matches = run.attempts.filter(attempt => {
    if (attempt.routeIndex === undefined && attempt.routeKey === undefined) {
      return run.attempts.length === 1 && !binding?.routeIndex && (!trial || ownsSlot(trial, attempt, run.run));
    }
    if (attempt.routeIndex === undefined || !Number.isSafeInteger(attempt.routeIndex) || attempt.routeIndex < 0 || !attempt.routeKey ||
        (binding && (binding.routeIndex !== attempt.routeIndex || binding.routeKey !== attempt.routeKey))) return false;
    return trial ? ownsSlot(trial, attempt, run.run) : attempt.outcome === 'ok';
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export function completed(run: RunLog, attempt: RouteLog) {
  return run.outcome === 'ok' && !run.cancelled && !attempt.handoff && !attempt.adaptiveExcluded && attempt.outcome === 'ok' &&
    run.attempts.filter(a => a.outcome === 'ok').length === 1;
}

function runSeconds(run?: RunLog, attempt = run && attemptFor(run)): number | undefined {
  if (!run || !attempt) return;
  const span = attempt.routeIndex === undefined ? run : attempt;
  if (!span.started || !span.ended) return;
  const seconds = (Date.parse(span.ended) - Date.parse(span.started)) / 1000;
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

export function requestedIssue(first: RouteLog, trial: Trial, level: Level, run = ''): TrialIssue | undefined {
  if (first.trialIssue) return first.trialIssue;
  const slot = first.adaptive;
  if (slot?.basis !== 'requested' || trial.basis !== 'requested' || !ownsSlot(trial, first, run) ||
      first.provider !== trial.provider || (first.provider !== 'claude' && first.provider !== 'agy') ||
      first.effortConfirmed !== false || first.effortRan !== undefined || first.effortRequested !== level ||
      slot.level !== level || first.effort !== trial.saved) return 'contradiction';
  if (!isVersion(first.cliVersion)) return 'version_unknown';
  if (!trial.versions?.[(slot.member ?? 1) - 1]) return 'contradiction';
  if (first.modelConfirmed !== true || first.modelRan !== trial.model ||
      (first.resolvedModel ?? first.model) !== trial.model) return 'model';
  const signal = first.signal;
  if (!signal || !Number.isSafeInteger(signal.tokens) || signal.tokens < 0 ||
      (signal.kind !== 'thinking' && !(first.provider === 'claude' && signal.kind === 'output'))) return 'signal';
  if (trial.signalKind && trial.signalKind !== signal.kind) return 'signal_changed';
}

export function category(run: RunLog | undefined, level: Level, trial?: Trial, binding?: Binding): Category {
  if (!run) return 'pending';
  if (run.cancelled) return 'cancelled';
  if (run.outcome === 'review') return 'review';
  const first = attemptFor(run, binding, trial);
  if (!first) return run.attempts.length > 1 ? 'fallback' : 'error';
  if (first.quotaSkipped || first.outcome === 'cap') return 'quota';
  if (!completed(run, first)) return run.attempts.length > 1 ? 'fallback' : 'error';
  if (trial?.basis === 'requested') return requestedIssue(first, trial, level, run.run) ? 'mismatch' : 'eligible';
  if (first.adaptive?.basis === 'requested' || first.adaptive?.level !== level || first.effortRan !== level || first.effortConfirmed !== true ||
      first.modelConfirmed !== true || first.modelRan !== (first.resolvedModel ?? first.model)) return 'mismatch';
  return 'eligible';
}

/** Keep the newest record for each run, source and ID. Cleared verdicts and unlinked fixes drop out. */
export function activeEvidence(records: Iterable<Evidence>) {
  const verdicts = new Map<string, Evidence[]>();
  const fixes = new Map<string, Evidence[]>();
  for (const record of records) {
    if (record.id === 'fix') {
      if (record.rootRun) (fixes.get(record.rootRun) ?? fixes.set(record.rootRun, []).get(record.rootRun)!).push(record);
    } else if (record.verdict) {
      (verdicts.get(record.run) ?? verdicts.set(record.run, []).get(record.run)!).push(record);
    }
  }
  return { verdicts, fixes };
}

export function combine(records: Evidence[]): { verdict: JobResult['verdict']; sources: EvidenceSource[] } {
  const values = new Set(records.map(record => record.verdict));
  const sources = [...new Set(records.map(record => record.source))];
  if (!values.size) return { verdict: null, sources };
  return { verdict: values.size === 1 ? [...values][0] : 'conflict', sources };
}

function tokenTotal(attempts: (RouteLog | undefined)[]): JobResult['tokens'] {
  let input = 0;
  let output = 0;
  let partial = false;
  for (const attempt of attempts) {
    if (!attempt?.started || attempt.tokens?.input === undefined || attempt.tokens.output === undefined) return;
    input += attempt.tokens.input;
    output += attempt.tokens.output;
    if (attempt.usageSource !== 'final') partial = true;
  }
  return { input, output, partial };
}

/** Runs that joined a slot later: reruns of the same task carry their first run's ID as `root`. */
export function rerunIndex(runs: Iterable<RunLog>, binding?: Binding, trial?: Trial) {
  const reruns = new Map<string, RunLog[]>();
  for (const run of runs) {
    const root = attemptFor(run, binding, trial)?.adaptive?.root;
    if (root && root !== run.run) (reruns.get(root) ?? reruns.set(root, []).get(root)!).push(run);
  }
  return reruns;
}

export function jobResult(root: string, level: Level, runs: Map<string, RunLog>, reruns: Map<string, RunLog[]>,
  evidence: ReturnType<typeof activeEvidence>, place: Pick<JobResult, 'group' | 'pair' | 'slot' | 'origin'>,
  classify: (run: RunLog | undefined, level: Level) => Category = category,
  select: (run: RunLog) => RouteLog | undefined = attemptFor): JobResult {
  const first = runs.get(root);
  const chain = [first, ...(reruns.get(root) ?? [])].filter((run): run is RunLog => Boolean(run))
    .sort((a, b) => Date.parse(a.started) - Date.parse(b.started));
  const last = chain.at(-1);
  const agents = new Set(chain.map(run => run.origin?.agentId ?? ''));
  const accounts = new Set(chain.map(run => select(run)?.account));
  const tasks = new Set(chain.filter(run => select(run)?.routeIndex !== undefined).map(run => run.origin?.taskId));
  const jobCategory = agents.size > 1 || accounts.size > 1 || tasks.size > 1 ? 'ambiguous' as const
    : chain.some(run => classify(run, level) === 'mismatch') ? 'mismatch' as const
    : !first || classify(first, level) !== 'eligible' ? classify(first, level) : classify(last, level);
  const credited = jobCategory === 'eligible' ? chain.filter(run => classify(run, level) === 'eligible') : [];
  const records = credited.flatMap(run => evidence.verdicts.get(run.run) ?? []);
  const { verdict, sources } = combine(records);
  const fixRecords = credited.flatMap(run => evidence.fixes.get(run.run) ?? []).filter(record => {
    const fix = runs.get(record.run);
    return !fix || (!chain.includes(fix) && !fix.attempts.some(a => a.adaptive?.kind === 'trial'));
  });
  const fixes = fixRecords.map(record => ({
    run: record.run, seconds: runSeconds(runs.get(record.run)), accepted: record.accepted === true,
  }));
  const accepted = verdict === 'worked' ? 'first' as const
    : (verdict === 'fixes' || verdict === 'failed') && fixes.some(fix => fix.accepted) ? 'fix' as const : null;
  const durations = [...chain.map(run => runSeconds(run, select(run))), ...fixes.map(fix => fix.seconds)];
  const seconds = credited.length > 0 && durations.every(value => value !== undefined)
    ? durations.reduce<number>((sum, value) => sum + value!, 0) : undefined;
  return {
    root, level, ...place, runs: chain.map(run => run.run), category: jobCategory, verdict, sources, accepted, fixes, seconds,
    tokens: credited.length ? tokenTotal([...chain.map(select), ...fixRecords.map(record => {
      const run = runs.get(record.run);
      return run && attemptFor(run);
    })]) : undefined,
    retries: Math.max(0, chain.length - 1),
    changeSha: credited.at(-1)?.changeSha,
  };
}

function emptyExcluded(): Arm['excluded'] {
  return { pending: 0, cancelled: 0, error: 0, review: 0, quota: 0, fallback: 0, mismatch: 0, ambiguous: 0 };
}

export function arm(level: Level, jobs: JobResult[]): Arm {
  const mine = jobs.filter(job => job.level === level);
  const eligible = mine.filter(job => job.category === 'eligible');
  const evaluated = eligible.filter(job => job.verdict !== null && job.verdict !== 'conflict');
  const excluded = emptyExcluded();
  for (const job of mine) if (job.category !== 'eligible') excluded[job.category]++;
  const firstPass = evaluated.filter(job => job.verdict === 'worked').length;
  const accepted = evaluated.filter(job => job.accepted).length;
  const timingComplete = evaluated.length > 0 && evaluated.every(job => job.seconds !== undefined);
  const seconds = evaluated.reduce((sum, job) => sum + (job.seconds ?? 0), 0);
  const tokens = evaluated.every(job => job.tokens) && evaluated.length ? evaluated.map(job => job.tokens!) : undefined;
  return {
    level,
    assigned: mine.length,
    eligible: eligible.length,
    evaluated: evaluated.length,
    unknown: eligible.length - evaluated.length,
    conflicts: eligible.filter(job => job.verdict === 'conflict').length,
    firstPass,
    fixes: evaluated.filter(job => job.verdict === 'fixes').length,
    failed: evaluated.filter(job => job.verdict === 'failed').length,
    accepted,
    interval: wilson(firstPass, evaluated.length),
    seconds,
    timingComplete,
    secondsPerAcceptance: timingComplete && accepted ? seconds / accepted : undefined,
    inputTokens: tokens?.reduce((sum, value) => sum + value.input, 0),
    outputTokens: tokens?.reduce((sum, value) => sum + value.output, 0),
    tokensPartial: Boolean(tokens?.some(value => value.partial)),
    retries: mine.reduce((sum, job) => sum + job.retries, 0),
    linkedFixes: evaluated.reduce((sum, job) => sum + job.fixes.length, 0),
    excluded,
  };
}

const rate = (arm: Pick<Arm, 'firstPass' | 'evaluated'>) => arm.evaluated ? arm.firstPass / arm.evaluated : undefined;

/** `sample` is what counts toward the 100 per level: assignments in a trial, eligible runs in history. */
export function gates(candidate: Arm, saved: Arm, jobs: JobResult[], sample: (arm: Arm) => number = arm => arm.assigned): Gates {
  const coverage: [number | null, number | null] = [
    candidate.eligible ? candidate.evaluated / candidate.eligible : null,
    saved.eligible ? saved.evaluated / saved.eligible : null,
  ];
  const coverageGap = coverage[0] === null || coverage[1] === null ? null : Math.abs(coverage[0] - coverage[1]);
  const groupNames = [...new Set(jobs.filter(job => job.category === 'eligible').map(job => job.group))].sort();
  const groups = groupNames.map(group => {
    const tally = (level: Level): [number, number] => {
      const evaluated = jobs.filter(job => job.group === group && job.level === level && job.category === 'eligible' &&
        job.verdict !== null && job.verdict !== 'conflict');
      return [evaluated.filter(job => job.verdict === 'worked').length, evaluated.length];
    };
    const mine = tally(candidate.level);
    const theirs = tally(saved.level);
    return { group, candidate: mine, saved: theirs,
      ok: mine[1] > 0 && theirs[1] > 0 && mine[0] / mine[1] >= theirs[0] / theirs[1] };
  });
  const sparse = sample(candidate) < trialPairs || sample(saved) < trialPairs;
  const covered = !sparse && coverage.every(value => value !== null && value >= minimumCoverage) &&
    coverageGap !== null && coverageGap <= maximumCoverageGap + 1e-12;
  const groupsOk = groups.length > 0 && groups.every(group => group.ok);
  const candidateRate = rate(candidate);
  const savedRate = rate(saved);
  const difference = candidateRate === undefined || savedRate === undefined ? null : candidateRate - savedRate;
  const gap = candidate.interval && saved.interval ? candidate.interval[0] - saved.interval[1] : null;
  // Worst case: every eligible job without a verdict is a miss for the candidate and a pass for the saved level.
  const worstCandidate = wilson(candidate.firstPass, candidate.eligible);
  const worstSaved = wilson(saved.firstPass + saved.unknown, saved.eligible);
  const worstGap = worstCandidate && worstSaved ? worstCandidate[0] - worstSaved[1] : null;
  const qualityOk = difference !== null && difference >= 0 && gap !== null && gap >= qualityLimit &&
    worstGap !== null && worstGap >= qualityLimit;
  const saving = candidate.secondsPerAcceptance !== undefined && saved.secondsPerAcceptance
    ? 1 - candidate.secondsPerAcceptance / saved.secondsPerAcceptance : null;
  const timingOk = candidate.timingComplete && saved.timingComplete && saving !== null && saving >= requiredSaving - 1e-9;
  const conflicts = candidate.conflicts + saved.conflicts > 0;
  const failure: FailureCode | undefined = sparse ? 'sparse'
    : conflicts && !(covered && groupsOk && qualityOk) ? 'conflict'
    : !covered ? 'coverage'
    : difference === null || difference < 0 ? 'first_pass'
    : !groupsOk ? 'groups'
    : gap === null || gap < qualityLimit ? 'quality'
    : worstGap === null || worstGap < qualityLimit ? 'worst_case'
    : !timingOk ? 'timing' : undefined;
  return {
    qualifies: !failure,
    failure,
    coverage: { ok: covered && groupsOk, coverage, gap: coverageGap, groups },
    quality: { ok: qualityOk, difference, gap, worstGap },
    timing: { ok: timingOk, saving },
  };
}

export function declined(candidate: Arm, saved: Arm): boolean {
  const mine = rate(candidate);
  const theirs = rate(saved);
  return candidate.evaluated >= declineAfter && saved.evaluated >= declineAfter && mine !== undefined &&
    theirs !== undefined && theirs - mine >= declinePoints - 1e-9;
}

// At most 100 pairs. Compute the upper binomial tail directly to avoid subtracting nearly equal numbers.
function signTest(lifts: number[]): Separation {
  const complete = lifts.length;
  const wins = lifts.filter(lift => lift > 0).length;
  const nonTies = lifts.filter(lift => lift !== 0).length;
  let coefficient = 1n;
  let tail = 0n;
  for (let k = nonTies; k >= wins; k--) {
    tail += coefficient;
    coefficient = coefficient * BigInt(k) / BigInt(nonTies - k + 1);
  }
  const p = Number(tail) / 2 ** nonTies;
  const sorted = [...lifts].sort((a, b) => a - b);
  const medianLift = complete ? (sorted[(complete - 1) >> 1] + sorted[complete >> 1]) / 2 : null;
  const passed = complete >= 10 && p <= 0.05 && medianLift !== null && medianLift >= 0.1;
  return { status: passed ? 'passed' : 'pending', complete, wins, nonTies, p, medianLift };
}

// Replaying completions in append order also covers two writers appending before either acquired the state lock.
function separationFor(trial: Trial, jobs: JobResult[], runs: Map<string, RunLog>, binding?: Binding) {
  let firstPassPairs = trial.firstPassPairs;
  if (trial.invalid) return { separation: trial.invalid, firstPassPairs };
  const roots = new Map(jobs.map(job => [job.root, job]));
  const samples = new Map<number, RouteLog>();
  const lifts: number[] = [];
  let separation = signTest(lifts);
  for (const run of runs.values()) {
    const job = roots.get(run.run);
    if (!job || job.category !== 'eligible' || category(run, job.level, trial, binding) !== 'eligible') continue;
    const first = attemptFor(run, binding, trial)!;
    const slot = first.adaptive!;
    if (slot.kind !== 'trial' || slot.root || slot.pair !== (trial.pairs[job.pair].origins?.[job.slot]?.pair ?? job.pair) || slot.slot !== job.slot) continue;
    const other = samples.get(job.pair);
    if (!other) {
      samples.set(job.pair, first);
      continue;
    }
    if (other.account !== first.account || other.adaptive?.member !== slot.member ||
        other.signal!.kind !== first.signal!.kind) continue;
    const [high, low] = job.level === trial.higher ? [first, other] : [other, first];
    const lower = low.signal!.tokens;
    lifts.push((high.signal!.tokens - lower) / Math.max(1, lower));
    separation = signTest(lifts);
    if (separation.status === 'passed') firstPassPairs ??= lifts.length;
    else if (lifts.length >= 20 || (firstPassPairs && lifts.length >= firstPassPairs)) {
      separation.status = 'invalid';
      break;
    }
  }
  if (firstPassPairs && separation.status !== 'passed') separation.status = 'invalid';
  return { separation, firstPassPairs };
}

export function evaluateTrial(trial: Trial, runs: Map<string, RunLog>, records: Iterable<Evidence>, binding?: Binding): TrialResult {
  const evidence = activeEvidence(records);
  const reruns = rerunIndex(runs.values(), binding, trial);
  const select = (run: RunLog) => attemptFor(run, binding, trial);
  const jobs: JobResult[] = [];
  trial.pairs.forEach((pair, index) => {
    pair.runs.forEach((root, slot) => {
      const origin = pair.origins?.[slot];
      if (root) jobs.push(jobResult(root, pair.order[slot], runs, reruns, evidence,
        { group: pair.group, pair: index, slot: slot as 0 | 1, ...(origin && { origin }) }, (run, level) => {
          const result = category(run, level, trial, binding);
          const attempt = run && select(run);
          return result === 'eligible' && (attempt?.provider !== trial.provider || attempt.modelRan !== trial.model ||
            attempt.adaptive?.trial !== (origin?.trial ?? trial.id) || attempt.adaptive.kind !== 'trial' ||
            (attempt.routeIndex !== undefined && (attempt.adaptive.pair !== (origin?.pair ?? index) || attempt.adaptive.slot !== slot ||
              attempt.effort !== trial.saved || attempt.adaptive.saved !== trial.saved ||
              (attempt.adaptive.root ?? run!.run) !== root))) ? 'mismatch' : result;
        }, select));
    });
  });
  const candidate = arm(trial.candidate, jobs);
  const saved = arm(trial.saved, jobs);
  const complete = trial.pairs.filter(pair => pair.runs.every(Boolean)).length;
  const check = trial.basis === 'requested' ? separationFor(trial, jobs, runs, binding) : undefined;
  const decision = gates(candidate, saved, jobs);
  if (check && (check.separation.status !== 'passed' || jobs.some(job => job.category === 'pending'))) {
    decision.qualifies = false;
    decision.failure = 'separation';
  }
  const digest = createHash('sha256').update(JSON.stringify([trial.id, trial.provider, trial.model, trial.saved, trial.candidate, jobs.map(job =>
    [job.root, job.category, job.verdict, job.accepted, job.seconds, job.fixes.length]),
    ...(check ? [trial.basis, check.separation, jobs.map(job => { const run = runs.get(job.root); return run && select(run)?.signal; })] : [])])).digest('hex').slice(0, 16);
  return {
    jobs, candidate, saved,
    pairs: { total: trial.pairs.length, complete, incomplete: trial.pairs.length - complete },
    gates: decision, ...check,
    decline: declined(candidate, saved),
    evidence: digest,
  };
}

/** Post-adoption check: the latest 10 evaluated jobs at the adopted level against the saved level's trial rate. */
export function recentDrop(adopted: JobResult[], saved: Arm): boolean {
  const evaluated = adopted.filter(job => job.category === 'eligible' && job.verdict !== null && job.verdict !== 'conflict')
    .slice(-declineAfter);
  const theirs = rate(saved);
  if (evaluated.length < declineAfter || theirs === undefined) return false;
  const mine = evaluated.filter(job => job.verdict === 'worked').length / evaluated.length;
  return theirs - mine >= declinePoints - 1e-9;
}

export type HistoryRow = Pick<Arm, 'level' | 'eligible' | 'evaluated' | 'unknown' | 'firstPass' | 'interval' | 'secondsPerAcceptance'> &
  { member?: number };

export const sizeBand = (bytes: number): 'small' | 'large' => bytes < 4096 ? 'small' : 'large';

export type HistoryResult = {
  rows: HistoryRow[];
  unconfirmed: { provider: Provider; model: number; level: number; both: number }[];
  candidate?: Arm;
  saved?: Arm;
  gates?: Gates;
  suggested: Level | null;
};

function historyCategory(model: string, binding?: Binding) {
  return (run: RunLog | undefined, level: Level): Category => {
    if (!run) return 'pending';
    if (run.cancelled) return 'cancelled';
    if (run.outcome === 'review') return 'review';
    const first = attemptFor(run, binding);
    if (!first) return 'error';
    if (first.quotaSkipped || first.outcome === 'cap') return 'quota';
    if (!completed(run, first)) return 'error';
    if (first.effortRan !== level || first.effortConfirmed !== true || first.modelConfirmed !== true ||
        first.modelRan !== model) return 'mismatch';
    return 'eligible';
  };
}

// Count each task once. Only confirmed observations from a single saved member can support a comparison.
export function evaluateHistory({ className, model, alias, accounts, saved, neighbours, runs, records, since, binding }: {
  binding?: Binding;
  className: string; model: string; alias?: string; accounts: { id: string; provider: Provider }[]; saved: string; neighbours: Level[];
  runs: Iterable<RunLog>; records: Iterable<Evidence>; since: number;
}): HistoryResult {
  const all = new Map([...runs].map(run => [run.run, run]));
  const evidence = activeEvidence(records);
  const fixRuns = new Set([...evidence.fixes.values()].flat().map(record => record.run));
  const chains = new Map<string, RunLog[]>();
  const missing = new Map<Provider, HistoryResult['unconfirmed'][number]>();
  const select = (run: RunLog) => attemptFor(run, binding);
  const ambiguous = new Set<string>();
  const legacyExcluded: string[] = [];
  for (const run of all.values()) {
    if (run.class !== className || !(Date.parse(run.started) >= since) || run.fusion) continue;
    const key = run.origin?.taskId ? `${run.platform}:${run.origin.taskId}` : run.run;
    const first = select(run);
    if (run.trial || run.attempts.some(a => a.adaptive?.kind === 'trial') || !first || first.handoff || first.adaptiveExcluded) {
      if (run.origin?.taskId) ambiguous.add(key);
      // Keep the historical excluded count for ambiguous legacy fallback logs.
      const legacy = run.attempts[0];
      if (!binding?.routeIndex && run.attempts.length > 1 && legacy && legacy.routeIndex === undefined &&
          !run.trial && !legacy.adaptive && legacy.model === model && accounts.some(a => a.id === legacy.account) && isLevel(legacy.effortRan)) {
        legacyExcluded.push(legacy.effortRan);
      }
      continue;
    }
    if (((first.resolvedModel ?? first.model) !== model && first.model !== alias) || fixRuns.has(run.run) ||
        !accounts.some(account => account.id === first.account && account.provider === first.provider)) continue;
    (chains.get(key) ?? chains.set(key, []).get(key)!).push(run);
  }
  const classify = historyCategory(model, binding);
  const byMember = accounts.map(() => [] as JobResult[]);
  for (const [key, chain] of chains) {
    if (ambiguous.has(key)) continue;
    chain.sort((a, b) => Date.parse(a.started) - Date.parse(b.started));
    const [root, ...later] = chain;
    const attempts = chain.map(run => select(run)!);
    const first = attempts[0];
    const member = accounts.findIndex(account => account.id === first.account);
    if (attempts.some(attempt => attempt.account !== first.account)) continue;
    const ok = attempts.filter((attempt, index) => completed(chain[index], attempt));
    const noModel = ok.some(attempt => !attempt.modelConfirmed || !attempt.modelRan);
    const noLevel = ok.some(attempt => !attempt.effortConfirmed || !isLevel(attempt.effortRan));
    if (noModel || noLevel) {
      const count = missing.get(first.provider) ?? { provider: first.provider, model: 0, level: 0, both: 0 };
      count[noModel && noLevel ? 'both' : noModel ? 'model' : 'level']++;
      missing.set(first.provider, count);
      continue;
    }
    const level = first.effortRan;
    if (!isLevel(level) || attempts.some(attempt => attempt.effortRan !== level)) continue;
    const group = [root.platform, root.origin?.agentId ?? '', root.size ?? 'unknown', ...(accounts.length > 1 ? [member + 1] : [])].join('|');
    const job = jobResult(root.run, level, all, new Map([[root.run, later]]), evidence, { group, pair: 0, slot: 0 }, classify, select);
    byMember[member].push(job);
  }
  const rows = byMember.flatMap((jobs, index) => {
    const levels = new Set([...neighbours, ...(neighbours.length ? [saved] : []), ...jobs.map(job => job.level)]);
    return [...levels].map(level => {
      const { eligible, evaluated, unknown, firstPass, interval, secondsPerAcceptance } = arm(level, jobs);
      return { level, eligible, evaluated, unknown, firstPass, interval, secondsPerAcceptance,
        member: accounts.length > 1 ? index + 1 : undefined };
    });
  });
  const result: HistoryResult = { rows, unconfirmed: [...missing.values()], suggested: null };
  if (!accounts.length || (accounts.length > 1 && accounts.some(account => account.provider !== 'claude'))) return result;
  const jobs = byMember.flat();
  const historyArm = (level: Level) => {
    const result = arm(level, jobs);
    result.excluded.fallback += legacyExcluded.filter(item => item === level).length;
    return result;
  };
  const baseline = historyArm(saved);
  // Neighbours arrive in rank order. Equal savings retain the lower rank.
  for (const level of neighbours) {
    const candidate = historyArm(level);
    const comparison = gates(candidate, baseline, jobs.filter(job => job.level === saved || job.level === level), a => a.eligible);
    if (!result.gates || (comparison.qualifies && (!result.gates.qualifies ||
        comparison.timing.saving! > result.gates.timing.saving!))) {
      Object.assign(result, { candidate, saved: baseline, gates: comparison, suggested: comparison.qualifies ? level : null });
    }
  }
  return result;
}

export const percent = points;

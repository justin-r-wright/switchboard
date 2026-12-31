import { allAttempts, readRuns, type FusionMemberLog, type RunLog, type RouteLog } from '../state.js';
import { readTimeline } from '../timeline.js';
import { counter, reportedTokens } from '../usage.js';

const zone = 'America/Los_Angeles';
const dateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
});
const offsetFormatter = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' });
const day = 86_400_000;

function pacificBoundary(wall: number): number {
  let instant = wall;
  for (let pass = 0; pass < 3; pass++) {
    const offset = offsetFormatter.formatToParts(instant).find(part => part.type === 'timeZoneName')?.value;
    const match = offset?.match(/^GMT([+-])(\d\d):(\d\d)$/);
    if (!match) throw new Error('Pacific offset unavailable');
    const candidate = wall - (match[1] === '-' ? -1 : 1) * (+match[2] * 60 + +match[3]) * 60_000;
    if (candidate === instant) return instant;
    instant = candidate;
  }
  return instant;
}

function calendarRange(period: string, now: number) {
  const parts = Object.fromEntries(dateFormatter.formatToParts(now).map(({ type, value }) => [type, value]));
  const today = Date.UTC(+parts.year, +parts.month - 1, +parts.day);
  const first = today - (period === 'week' ? 6 : Number(period === 'yesterday')) * day;
  const days = period === 'week' ? 7 : 1;
  const step = period === 'week' ? day : day / 6;
  const boundaries = Array.from({ length: days * day / step + 1 }, (_, index) => pacificBoundary(first + step * index));
  return {
    start: boundaries[0], end: boundaries.at(-1)!,
    buckets: boundaries.slice(0, -1).map((start, index) => ({ start, end: boundaries[index + 1] })),
  };
}

function validTokens(tokens: RouteLog['tokens']): RouteLog['tokens'] {
  if (!tokens) return undefined;
  const entries = Object.entries({
    input: tokens.input,
    output: tokens.output,
    cacheRead: tokens.cacheRead,
    cacheWrite: tokens.cacheWrite,
  }).filter(([, value]) => counter(value) !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function timelineTokens(run: string): Map<number, RouteLog['tokens']> {
  const byAttempt = new Map<number, RouteLog['tokens']>();
  let events;
  try {
    events = readTimeline(run);
  } catch {
    return byAttempt;
  }
  for (const event of events ?? []) {
    if (event.type !== 'usage' || !Number.isSafeInteger(event.attempt) || event.attempt < 0) continue;
    const tokens = reportedTokens(event);
    if (tokens) byAttempt.set(event.attempt, tokens);
  }
  return byAttempt;
}

function analyticsAttempt(attempt: RouteLog & { fusion?: FusionMemberLog['role'] }, fallbackTokens?: RouteLog['tokens']) {
  const { provider, account, model, modelRan, outcome, phase, started, ended,
    effort, effortRan, resetAt, handoff, reason, claudeRefusalKind, claudeSettingsRefusal, fusion, fusionPass } = attempt;
  const tokens = validTokens(attempt.tokens) ?? fallbackTokens;
  return { routeIndex: attempt.routeIndex, provider, account, model, modelRan, outcome, phase, started, ended, tokens,
    trialIssue: attempt.trialIssue, basis: attempt.adaptive?.basis, effortRequested: attempt.effortRequested, signal: attempt.signal,
    effort, effortRan, resetAt, handoff, reason, claudeRefusalKind, claudeSettingsRefusal, fusion, fusionPass };
}

function analyticsRun(run: RunLog) {
  const { run: id, class: name, platform, started, ended, outcome } = run;
  const needsTimeline = run.attempts.some(attempt =>
    attempt.phase !== 'preflight' && attempt.outcome !== 'skipped' && !validTokens(attempt.tokens));
  const fallback = needsTimeline ? timelineTokens(id) : undefined;
  return {
    run: id, class: name, platform, started, ended, outcome,
    // The timeline numbers only the lead's attempts, which come first here.
    attempts: allAttempts(run).map((attempt, index) => analyticsAttempt(attempt, fallback?.get(index))),
    fusion: run.fusion && { ...run.fusion,
      members: run.fusion.members.map(member => ({ ...member, attempts: member.attempts.map(attempt => analyticsAttempt(attempt)) })) },
  };
}

function validRun(run: RunLog): boolean {
  return typeof run?.run === 'string' && Array.isArray(run.attempts) &&
    run.attempts.every(attempt => attempt && typeof attempt.provider === 'string') &&
    Number.isFinite(Date.parse(run.started)) && Number.isFinite(Date.parse(run.ended));
}

function capAnchor(cap: RunLog, attemptIndex?: number): { end: number; basis: 'cap' | 'run_end' } | undefined {
  // Indexes come from the list `analyticsRun` returns, so read the same one.
  const attempts = allAttempts(cap);
  const attempt = attemptIndex !== undefined ? attempts[attemptIndex] : attempts.find(item => item.outcome === 'cap');
  if (attempt?.outcome !== 'cap') return;
  const ended = attempt.ended ? Date.parse(attempt.ended) : NaN;
  if (Number.isFinite(ended)) return { end: ended, basis: 'cap' };
  if (attempt.phase === 'preflight') return { end: Date.parse(cap.started), basis: 'cap' };
  return { end: Date.parse(cap.ended), basis: 'run_end' };
}

export function analyticsHistory(period: string, capRun?: string, now = Date.now(), capAttempt?: number) {
  const history = new Map<string, RunLog>();
  let earliest = Infinity;
  for (const run of readRuns(Number.MAX_SAFE_INTEGER)) {
    if (!validRun(run)) continue;
    earliest = Math.min(earliest, Date.parse(run.started));
    if (!history.has(run.run)) history.set(run.run, run);
  }
  const cap = capRun === undefined ? undefined : history.get(capRun);
  const anchor = cap ? capAnchor(cap, capAttempt) : undefined;
  if (capRun !== undefined && !anchor) return;
  const frame = anchor ? { start: anchor.end - 30 * 60_000, end: anchor.end, buckets: [] } : calendarRange(period, now);
  const runs = [...history.values()].filter(run => {
    const start = Date.parse(run.started);
    if (anchor) return run.run === cap!.run || (start < frame.end && Date.parse(run.ended) > frame.start);
    return start < frame.end && start >= frame.start;
  }).sort((a, b) => Date.parse(b.started) - Date.parse(a.started)).map(analyticsRun);
  return {
    ...frame, ...(anchor ? { capBasis: anchor.basis } : {}), runs, now,
    earliest: Number.isFinite(earliest) ? earliest : null,
  };
}

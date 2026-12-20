import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { attemptFor, requestedIssue, trialPairs, type Pair, type Trial } from './adaptive.js';
import { members } from './adaptive-lifecycle.js';
import { primaryKey } from './adaptive-policy.js';
import { adaptivePath, capacityPause, configured, deadline, maxBytes, parseAdaptive, reconcileAutomatic, saveAdaptive } from './adaptive-state.js';
import { settingsSnapshot } from './config.js';
import { readRuns, statePath, withConfigWrite, type RunLog } from './state.js';
import { readPrivate, withLock } from './storage.js';

function requireFact(value: unknown, message: string): asserts value {
  if (!value) throw new Conflict(message);
}
class Conflict extends Error {}

function counts(pairs: Pair[] = []) {
  const complete = pairs.filter(p => p.runs.every(Boolean)).length;
  return { pairs: pairs.length, jobs: pairs.reduce((n, p) => n + p.runs.filter(Boolean).length, 0),
    complete, incomplete: pairs.length - complete };
}

function pauses(source: Trial, current: Trial | undefined, stop: string) {
  const all = (source.capacityPauses ?? []).map(p => ({ start: p.start, end: p.end ?? stop }));
  const merged: NonNullable<Trial['capacityPauses']> = [];
  for (const p of [...all, ...current?.capacityPauses ?? []].sort((a, b) => Date.parse(a.start) - Date.parse(b.start))) {
    const last = merged.at(-1);
    if (!last || (last.end && Date.parse(last.end) < Date.parse(p.start))) merged.push({ ...p });
    else if (last.end && (!p.end || Date.parse(last.end) < Date.parse(p.end))) last.end = p.end;
  }
  return merged;
}

function rootVerifier(name: string, routeKey: string | undefined, ids: string[], grouped: boolean,
  target: Trial, runs: Map<string, RunLog>) {
  const binding = { className: name, routeIndex: 0, routeKey };
  const roots = new Set<string>();
  const tasks = new Set<string>();
  return (item: Trial, original: boolean, previous?: Map<Pair, Pair>) => {
    item.pairs.forEach((pair, index) => {
      requireFact(!original || !pair.origins?.some(Boolean), 'Nested import');
      requireFact(pair.runs.some(Boolean), 'Empty pair');
      pair.runs.forEach((root, slot) => {
        const task = pair.tasks?.[slot];
        if (!root) {
          requireFact(!task, 'Task without a root');
          return;
        }
        if (previous?.get(pair)?.runs[slot] === root) return;
        requireFact(!roots.has(root) && (!task || !tasks.has(task)), 'Duplicate root or task');
        roots.add(root);
        if (task) tasks.add(task);
        const run = runs.get(root);
        if (!run && !original && !pair.origins?.[slot]) return; // An in-flight successor reservation has no log yet.
        const a = run && attemptFor(run, binding, item);
        const place = a?.adaptive;
        const origin = pair.origins?.[slot];
        const member = grouped && a ? ids.indexOf(a.account) + 1 : undefined;
        const level = pair.order[slot];
        requireFact(run && a && place?.kind === 'trial' && !place.root &&
          place.trial === (origin?.trial ?? item.id) && place.pair === (origin?.pair ?? index) && place.slot === slot &&
          place.saved === item.saved && place.level === level && a.effort === item.saved &&
          (place.basis ?? 'confirmed') === (item.basis ?? 'confirmed') && a.provider === item.provider &&
          (a.resolvedModel ?? a.model) === item.model && ids.includes(a.account) &&
          (item.basis !== 'requested' || place.member === member) &&
          (!pair.cliVersions?.[slot] || pair.cliVersions[slot] === a.cliVersion) &&
          (task ?? null) === (run.origin?.taskId ? run.platform + ':' + run.origin.taskId : null) &&
          (!grouped || pair.group.endsWith('|' + member)) &&
          (!run.size || pair.group === [run.platform, run.origin?.agentId ?? '', run.size, ...(member ? [member] : [])].join('|')) &&
          (a.outcome !== 'ok' || (a.modelRan === item.model && a.modelConfirmed === true &&
            (item.basis === 'requested' || (a.effortConfirmed === true && a.effortRan === level)))),
          'Missing or mismatched root');
        if (a.outcome === 'ok' && item.basis === 'requested') {
          requireFact(!requestedIssue(a, item, level, root) && (!target.signalKind || target.signalKind === a.signal?.kind),
            'Incompatible requested evidence');
          target.signalKind ??= a.signal!.kind;
        }
      });
    });
  };
}

function prepare(backup: string, name: string, summary: { before?: ReturnType<typeof counts> }) {
  const now = Date.now();
  const options = { readOnly: true, requireMode: true, maxBytes };
  const text = readPrivate(statePath(backup), options);
  const live = readPrivate(adaptivePath(), options);
  requireFact(text && live, 'Missing backup or live state');
  const source = parseAdaptive(text);
  const file = parseAdaptive(live);
  const { config, revision } = settingsSnapshot({ readOnly: true });
  const cls = config.classes.find(c => c.name === name);
  const old = source.classes[name];
  const state = file.classes[name];
  const trial = old?.trial;
  const current = state?.trial;
  const before = counts(current?.pairs);
  summary.before = before;
  const cycle = state?.cycle;
  const context = cycle?.context;
  requireFact(cls && cls.routes[0] && trial && trial.pairs.length && !trial.closed && old.mode === 'experiment' &&
    !old.disabled && !old.cycle?.excluded && old.source?.kind !== 'pending' && !old.applied && !state?.applied &&
    state && !state.disabled && !state.undone && !current?.closed && cycle && context &&
    old.route === primaryKey(config, cls) && state.route === old.route && cls.routes[0].effort === trial.saved &&
    configured(file, state) === 'automatic' && state.source?.kind !== 'pending' && state.mode !== 'off' &&
    !cycle.excluded && (!cycle.pin || cycle.pin === trial.candidate), 'Inactive or incompatible primary');
  const ids = members(config, cls, 0);
  const grouped = 'group' in cls.routes[0];
  requireFact(ids.length && ids.every(id => config.accounts.find(a => a.id === id)?.provider === trial.provider) &&
    context.model === trial.model && old.cycle?.context?.model === trial.model &&
    context.catalog === old.cycle.context.catalog && context.neighbours.includes(trial.candidate) &&
    JSON.stringify(context.neighbours) === JSON.stringify(old.cycle.context.neighbours) &&
    (!trial.versions || trial.versions.length === ids.length), 'Catalog or members changed');

  const history = file.changes?.filter(c => c.class === name && (c.routeIndex ?? 0) === 0) ?? [];
  const stop = history.find(c => c.reason === 'trial_stop' && c.trial === trial.id);
  requireFact(stop && stop.cause === 'cli' && stop.outcome === 'stopped' && stop.provider === trial.provider &&
    stop.model === trial.model && stop.saved === trial.saved && stop.level === trial.candidate &&
    stop.basis === (trial.basis ?? 'confirmed') && Date.parse(trial.ends) > Date.parse(stop.at) && Date.parse(stop.at) >= Date.parse(trial.started) &&
    Date.parse(stop.at) <= now, 'Missing matching CLI stop');
  const later = history.slice(0, history.indexOf(stop));
  requireFact(later.every(c => c.reason === 'resumed' || (c.reason === 'trial_start' && c.trial === current?.id)),
    'Intervening change or stop');
  const successor = current && current.id !== trial.id ? current : undefined;
  if (current) requireFact(current.model === trial.model && current.provider === trial.provider &&
    current.saved === trial.saved && current.candidate === trial.candidate && current.higher === trial.higher &&
    (current.basis ?? 'confirmed') === (trial.basis ?? 'confirmed') &&
    (!current.signalKind || !trial.signalKind || current.signalKind === trial.signalKind), 'Different comparison');

  const runs = new Map<string, RunLog>();
  for (const run of readRuns(Number.MAX_SAFE_INTEGER, { readOnly: true, logOrder: true })) {
    const prior = runs.get(run.run);
    if (prior && (prior.class === name || run.class === name)) {
      requireFact(JSON.stringify(prior) === JSON.stringify(run), 'Conflicting run records');
    }
    runs.set(run.run, run);
  }
  const imported: Pair[] = [];
  const target = current ?? trial;
  requireFact(!current || Date.parse(current.ends) > now, 'Expired comparison');
  const included = (pair: Pair, i: number) => current?.pairs.find((p, j) =>
    p.group === pair.group && pair.runs.every((root, slot) => !root || (root === p.runs[slot] &&
      p.order[slot] === pair.order[slot] && p.tasks?.[slot] === pair.tasks?.[slot] && (p.origins?.[slot]?.trial ?? current.id) === trial.id &&
      (p.origins?.[slot]?.pair ?? j) === i)));
  const verify = rootVerifier(name, state.route, ids, grouped, target, runs);
  verify(trial, true);
  if (trial.pairs.every(included)) return { text, live, revision, file, report: { class: name, decision: 'unchanged', reason: 'Already included',
    before, imported: counts(), after: before } };
  if (successor) requireFact(state.mode === 'experiment' && Date.parse(successor.started) <= now && Date.parse(successor.started) >= Date.parse(stop.at) &&
    later.some(c => c.reason === 'trial_start' && c.trial === successor.id && c.at === successor.started &&
      c.model === trial.model && c.saved === trial.saved && c.level === trial.candidate && c.basis === stop.basis &&
      c.provider === trial.provider), 'Unverified successor');
  requireFact(!current || successor, 'Partial or conflicting replay');
  requireFact(!cycle.other && (!cycle.queued || cycle.queued === 'cli') && cycle.lastClose === stop.at &&
    state.prior?.closed?.reason === 'stopped' && state.prior.closed.at === stop.at && state.prior.started === trial.started &&
    state.prior.provider === trial.provider && (state.prior.basis ?? 'confirmed') === stop.basis &&
    state.prior.model === trial.model && state.prior.candidate === trial.candidate && state.prior.saved === trial.saved &&
    (!state.prior.signalKind || !trial.signalKind || state.prior.signalKind === trial.signalKind), 'Superseded stop');
  if (successor) {
    // An exact, already imported pair occupies its original place in the successor.
    const previous = new Map<Pair, Pair>();
    trial.pairs.forEach((pair, i) => {
      const match = included(pair, i);
      if (match) previous.set(match, pair);
    });
    verify(successor, false, previous);
    trial.pairs.forEach((pair, index) => {
      if (included(pair, index)) return;
      const origin = (i: number) => pair.runs[i] ? { trial: trial.id, pair: index } : null;
      imported.push({ ...pair, origins: [origin(0), origin(1)] });
    });
    requireFact(successor.pairs.length + imported.length <= trialPairs, 'Pair limit exceeded');
    successor.pairs.push(...imported);
    delete successor.firstPassPairs;
    // Preserve the live safety cursor. Separation and gates replay all roots independently.
    successor.lastCheckedRun ??= trial.lastCheckedRun;
  } else imported.push(...trial.pairs);
  const intervals = pauses(trial, successor, stop.at);
  for (const interval of intervals) {
    requireFact(Date.parse(interval.start) <= now && (!interval.end || Date.parse(interval.end) <= now), 'Future pause');
  }
  target.started = trial.started;
  if (intervals.length) target.capacityPauses = intervals;
  if (successor || intervals.length) target.ends = new Date(deadline(target, now)).toISOString();
  requireFact(Math.min(deadline(target, now), Date.parse(target.ends)) > now, 'Expired comparison');
  state.trial = target;
  state.mode = 'experiment';
  delete state.prior;
  delete cycle.queued;
  cycle.boundary = old.cycle.boundary;
  cycle.lastClose = old.cycle.lastClose;
  cycle.attempts = cycle.attempts.filter(a => a.id !== trial.id);
  if (!successor) cycle.reason = old.cycle.reason;
  if (!state.paused && old.paused && !capacityPause(old.paused.code)) {
    state.paused = old.paused;
  }
  state.revision++;
  reconcileAutomatic(name, state, file, runs, now, 0);
  // Keep projections such as other classes' moving pause deadlines out of this write.
  const output = JSON.parse(live);
  const { fallbacks: _siblings, ...primary } = state;
  output.classes[name] = { ...primary, fallbacks: output.classes[name].fallbacks };
  output.changes = file.changes;
  const serialized = JSON.stringify(output, null, 2);
  requireFact(Buffer.byteLength(serialized) < maxBytes, 'State limit exceeded');
  parseAdaptive(serialized);
  return { text, live, revision, file: output, report: { class: name, decision: successor ? 'merge' : 'restore',
    reason: 'Matched CLI stop and local roots', before, imported: counts(imported), after: counts(target.pairs) } };
}

export async function restore(args: string[]) {
  let name = '';
  const summary = { before: counts() };
  try {
    const flags = new Map<string, string>();
    for (let i = 0; i < args.length; i++) {
      const flag = args[i];
      requireFact(['--backup', '--class', '--json', '--apply'].includes(flag) && !flags.has(flag), 'Invalid arguments');
      flags.set(flag, flag === '--class' || flag === '--backup' ? args[++i] : 'yes');
    }
    name = flags.get('--class') ?? '';
    const backup = flags.get('--backup') ?? '';
    requireFact(name && flags.has('--json') && /^adaptive\.json\.bak-[a-zA-Z0-9_-]+$/.test(backup), 'Invalid arguments');
    const preview = prepare(backup, name, summary);
    if (!flags.has('--apply')) return preview.report;
    return await withConfigWrite(() => withLock(adaptivePath(), () => {
      const next = prepare(backup, name, summary);
      if (next.report.decision === 'unchanged') return next.report;
      requireFact(next.live === preview.live && next.text === preview.text && next.revision === preview.revision &&
        next.report.decision === preview.report.decision, 'Inputs changed during restore');
      const rollback = 'adaptive.json.bak-restore-' + randomUUID();
      writeFileSync(statePath(rollback), next.live, { mode: 0o600, flag: 'wx' });
      saveAdaptive(next.file);
      return { ...next.report, rollback };
    }));
  } catch (error) {
    return { class: name, decision: 'conflict', before: summary.before, imported: counts(), after: summary.before,
      reason: error instanceof Conflict ? error.message : 'Cannot validate or save private state' };
  }
}

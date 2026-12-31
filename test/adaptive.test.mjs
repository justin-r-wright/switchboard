import './go-usage-stub.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateTrial, percent, wilson } from '../dist/adaptive.js';
import {
  AdaptiveConflict, AdaptiveInvalid, AdaptiveStateError, adaptiveAction, adaptivePath, adaptiveView, groupKey, readAdaptive,
  availability, setWorkspace, changeSha, recordEvidence, unchangedRun,
} from '../dist/adaptive-state.js';
import { saveConfig, settingsSnapshot } from '../dist/config.js';
import { runClass } from '../dist/router.js';
import { readRuns } from '../dist/state.js';
import { uiAccess } from '../dist/ui/access.js';
import { createUiServer } from '../dist/ui/server.js';
import {
  adaptiveConfig, allClassesConfig, facts, buildHistory, buildTrial, group, makeCodexHomes, operatorConfig, setupOpus, requestedEfforts, requestedTrial, seedTrial, seededRun, trialId, writeState,
} from './adaptive-fixtures.mjs';
import { uiHeaders } from './ui-access.mjs';

const dayMs = 24 * 60 * 60 * 1000;

function isolate(t, config = adaptiveConfig()) {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-adaptive-'));
  const previous = { config: process.env.XDG_CONFIG_HOME, state: process.env.XDG_STATE_HOME };
  const configHome = join(root, 'config');
  const stateHome = join(root, 'state');
  process.env.XDG_CONFIG_HOME = configHome;
  process.env.XDG_STATE_HOME = stateHome;
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  t.after(() => {
    for (const [name, value] of [['XDG_CONFIG_HOME', previous.config], ['XDG_STATE_HOME', previous.state]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const save = next => { saveConfig(next); makeCodexHomes(configHome, next); };
  if (config) save(config);
  const job = ({ className = 'coding', taskId = `task-${randomUUID()}`, agentId = 'agent-1', ...extra } = {}) =>
    runClass(className, { cwd, platform: 'multica', prompt: 'fixture prompt', origin: { agentId, taskId }, ...extra });
  return {
    root, cwd, configHome, stateHome, save, job,
    efforts: home => requestedEfforts(cwd, home),
    view: (name = 'coding', capacity) => adaptiveView(name, facts(capacity)),
    act: async (action, name = 'coding', capacity) => {
      const view = adaptiveView(name, facts(capacity));
      await adaptiveAction(name, view.revision, view.configRevision, { catalogRevision: view.eligibility.catalogRevision, ...action }, facts(capacity));
      return adaptiveView(name, facts(capacity));
    },
    configText: () => readFileSync(join(configHome, 'switchboard', 'config.json'), 'utf8'),
  };
}

const lastRun = () => readRuns(1)[0];
const runMap = runs => new Map(runs.map(run => [run.run, run]));
const evaluate = built => evaluateTrial(built.trial, runMap(built.runs), Object.values(built.file.evidence));
const highRuns = runs => runs.filter(run => run.attempts[0].adaptive?.level === 'high');

/** The worked correction: one High job moves from Worked to Needed fixes, with a linked 60-second accepted fix. */
function correction(runs) {
  const corrected = highRuns(runs)[0];
  const fix = seededRun({
    run: 'r_fix-1', level: 'xhigh', started: new Date(Date.now() - 60 * 60_000).toISOString(), seconds: 60,
    attempt: { adaptive: undefined },
  });
  return {
    corrected, fix,
    feedback: { run: corrected.run, source: 'user', id: 'first-pass', revision: 2, verdict: 'fixes' },
    link: { run: fix.run, source: 'user', id: 'fix', revision: 1, verdict: null, rootRun: corrected.run, accepted: true },
  };
}

// ---------- Metrics ----------

test('Wilson intervals match the published worked values', () => {
  const [low] = wilson(100, 100);
  assert.equal(percent(low), 96.3);
  const [lower, upper] = wilson(99, 100);
  assert.equal(percent(lower), 94.55);
  assert.equal(percent(upper), 99.82);
  assert.equal(wilson(0, 0), undefined);
});

test('the worked correction withdraws High despite the time saving', () => {
  const built = buildTrial();
  const before = evaluate(built);
  assert.equal(before.gates.qualifies, true);
  assert.equal(percent(before.gates.quality.gap), -3.7);
  assert.equal(before.candidate.secondsPerAcceptance, 80);
  assert.equal(before.saved.secondsPerAcceptance, 100);
  assert.equal(percent(before.gates.timing.saving), 20);

  const { corrected, fix, feedback, link } = correction(built.runs);
  const at = new Date().toISOString();
  const records = [...Object.values(built.file.evidence).filter(entry => entry.run !== corrected.run),
    { ...feedback, at }, { ...link, at }];
  const after = evaluateTrial(built.trial, runMap([...built.runs, fix]), records);
  assert.equal(after.gates.qualifies, false);
  assert.equal(after.gates.failure, 'first_pass');
  assert.equal(after.candidate.firstPass, 99);
  assert.equal(after.candidate.fixes, 1);
  assert.equal(after.candidate.accepted, 100);
  assert.equal(after.candidate.evaluated, 100);
  assert.equal(after.candidate.seconds, 8060);
  assert.equal(after.candidate.secondsPerAcceptance, 80.6);
  assert.equal(percent(after.gates.quality.gap), -5.45);
  assert.equal(percent(after.gates.timing.saving), 19.4);
  assert.notEqual(after.evidence, before.evidence);
});

test('sparse, mixed-difficulty, other-model, faster-but-worse and thin-feedback trials name no winner', () => {
  const failure = options => evaluate(buildTrial(options)).gates.failure;
  assert.equal(failure({ pairs: 99 }), 'sparse');
  assert.equal(failure({ verdict: (level, pair) => level === 'high' && pair < 5 ? 'failed' : 'worked' }), 'first_pass');
  // High is ahead overall (97 against 95) but behind on the larger prompts.
  assert.equal(failure({
    groupOf: pair => pair < 50 ? group : 'multica|agent-1|large',
    verdict: (level, pair) => (level === 'xhigh' && pair < 5) || (level === 'high' && pair >= 50 && pair < 53) ? 'fixes' : 'worked',
  }), 'groups');
  const otherModel = evaluate(buildTrial({ runPatch: level => level === 'high' ? { attempt: { modelRan: 'gpt-other' } } : {} }));
  assert.equal(otherModel.gates.failure, 'coverage');
  assert.equal(otherModel.candidate.excluded.mismatch, 100);
  assert.equal(otherModel.candidate.eligible, 0);
  assert.equal(failure({ verdict: (level, pair) => level === 'high' && pair < 30 && pair % 2 === 0 ? null : 'worked' }), 'coverage');
  assert.equal(failure({ seconds: { high: 90, xhigh: 100 } }), 'timing');
  // 10 unscored jobs per level: fine as observed, but not when every unknown is a High miss and an XHigh pass.
  assert.equal(failure({ verdict: (_, pair) => pair >= 90 ? null : 'worked' }), 'worst_case');
});

test('exclusions, conflicts, reruns and agent ambiguity count once per root', () => {
  const built = buildTrial({ pairs: 6 });
  const [cancelled, review, quota, fallback] = highRuns(built.runs);
  cancelled.cancelled = true;
  review.outcome = 'review';
  quota.attempts[0].outcome = 'cap';
  fallback.attempts.push({ ...fallback.attempts[0], account: 'backup', adaptive: undefined });
  const [conflicted, ambiguousRoot, rerunRoot] = built.runs.filter(run => run.attempts[0].adaptive.level === 'xhigh');
  built.file.evidence[`${conflicted.run}|test|check`] = { run: conflicted.run, source: 'test', id: 'check', revision: 1,
    verdict: 'failed', at: new Date().toISOString() };
  const later = run => new Date(Date.parse(run.started) + 3600_000).toISOString();
  const rerun = (root, run, agentId) => seededRun({ run, level: 'xhigh', trial: trialId, started: later(root), seconds: 30,
    agentId, attempt: { adaptive: { ...root.attempts[0].adaptive, root: root.run } } });
  built.runs.push(rerun(rerunRoot, 'r_rerun-1', 'agent-1'), rerun(ambiguousRoot, 'r_rerun-2', 'agent-2'));
  const result = evaluate(built);
  const { excluded } = result.candidate;
  assert.deepEqual([excluded.cancelled, excluded.review, excluded.quota, excluded.fallback], [1, 1, 1, 1]);
  assert.equal(result.candidate.eligible, 2);
  const job = root => result.jobs.find(entry => entry.root === root.run);
  assert.equal(job(conflicted).verdict, 'conflict');
  assert.deepEqual(job(conflicted).sources.sort(), ['test', 'user']);
  assert.equal(result.saved.conflicts, 1);
  assert.equal(job(ambiguousRoot).category, 'ambiguous');
  assert.deepEqual(job(rerunRoot).runs, [rerunRoot.run, 'r_rerun-1']);
  assert.equal(job(rerunRoot).retries, 1);
  assert.equal(job(rerunRoot).seconds, 130);
  assert.equal(result.jobs.length, 12);
});

test('a 10-point first-pass drop after 10 evaluations each pauses the trial', () => {
  const declined = buildTrial({ pairs: 10, closed: false, verdict: (level, pair) => level === 'high' && pair === 0 ? 'failed' : 'worked' });
  assert.equal(evaluate(declined).decline, true);
  const steady = buildTrial({ pairs: 20, closed: false, verdict: (level, pair) => level === 'high' && pair === 0 ? 'failed' : 'worked' });
  assert.equal(evaluate(steady).decline, false);
});

// ---------- Routing ----------

test('Off and Recommend send identical requests and leave config untouched', async t => {
  const f = isolate(t);
  const config = f.configText();
  const view = f.view();
  assert.equal(view.mode, 'off');
  assert.equal(view.next, 'xhigh');
  assert.equal(view.result, undefined);
  assert.deepEqual(view.history.rows.map(row => row.eligible), [0, 0]);
  assert.equal(existsSync(adaptivePath()), false, 'reading never enrolls');
  await f.job();
  assert.equal(lastRun().attempts[0].adaptive, undefined);
  const requests = () => readFileSync(join(f.cwd, 'codex-efforts.jsonl'));
  const off = requests();
  const recommend = await f.act({ action: 'mode', mode: 'recommend' });
  assert.equal(recommend.mode, 'recommend');
  assert.equal(recommend.suggested, null);
  await f.job();
  assert.deepEqual(requests(), Buffer.concat([off, off]));
  assert.equal(lastRun().attempts[0].adaptive, undefined);
  assert.deepEqual(f.efforts(), ['xhigh', 'xhigh']);
  assert.equal(f.configText(), config);
  assert.equal(statSync(adaptivePath()).mode & 0o777, 0o600);
  // History is observational: the Recommend run shows up, and a verdict for it scores it.
  await recordEvidence({ run: lastRun().run, source: 'user', id: 'first-pass', revision: 1, verdict: 'worked' });
  const [, xhigh] = f.view().history.rows;
  assert.deepEqual([xhigh.level, xhigh.eligible, xhigh.evaluated, xhigh.firstPass], ['xhigh', 2, 1, 1]);
});

test('Experiment fills the last pair through the router, then closes at 100 pairs', async t => {
  const f = isolate(t);
  seedTrial(f.stateHome, { pairs: 99, closed: false });
  assert.equal(f.view().next, 'random');
  await f.job();
  const first = lastRun();
  await f.job();
  const second = lastRun();
  assert.deepEqual([first, second].map(run => run.attempts.length), [1, 1]);
  assert.deepEqual(f.efforts().sort(), ['high', 'xhigh']);
  for (const run of [first, second]) {
    const [attempt] = run.attempts;
    assert.equal(run.trial, trialId);
    assert.equal(attempt.effort, 'xhigh', 'the log keeps the saved level');
    assert.equal(attempt.effortRan, attempt.adaptive.level);
    assert.equal(attempt.effortConfirmed, true);
    assert.equal(attempt.modelConfirmed, true);
    assert.equal(attempt.adaptive.pair, 99);
  }
  const state = readAdaptive().classes.coding;
  assert.equal(state.trial.pairs.length, 100);
  assert.equal(state.trial.closed.reason, 'pairs');
  assert.equal(f.view().result.gates.failure, 'worst_case', 'the two new jobs have no feedback yet');
  await f.job();
  assert.equal(lastRun().attempts[0].adaptive, undefined);
  await f.job({ className: 'review' });
  assert.equal(lastRun().attempts[0].adaptive, undefined);
  assert.deepEqual(f.efforts().slice(2), ['xhigh', 'high']);
});

test('a Fusion run leaves the trial and History alone', async t => {
  const f = isolate(t);
  seedTrial(f.stateHome, { pairs: 99, closed: false });
  const config = adaptiveConfig();
  const before = { trial: readAdaptive().classes.coding.trial, rows: f.view().history.rows };
  const [lead] = config.classes[0].routes;
  // Members on this account can't be confirmed read-only, so they drop out and the lead still answers.
  const fusion = { mode: 'panel', lead, members: [lead, lead] };
  f.save({ ...config, classes: config.classes.map(cls => cls.name === 'coding' ? { ...cls, fusion } : cls) });
  await f.job();
  const run = lastRun();
  assert.deepEqual([run.outcome, run.fusion.mode, run.trial, run.attempts[0].adaptive], ['ok', 'panel', undefined, undefined]);
  await assert.rejects(recordEvidence({ run: run.run, source: 'user', id: 'first-pass', revision: 1, verdict: 'worked' }), AdaptiveInvalid);
  f.save(config);
  assert.deepEqual(readAdaptive().classes.coding.trial, before.trial);
  assert.deepEqual(f.view().history.rows, before.rows);
  await f.job();
  assert.equal(lastRun().trial, trialId, 'the trial carries on once Fusion is off');
});

test('concurrent jobs never take more than the last two slots', async t => {
  const f = isolate(t);
  seedTrial(f.stateHome, { pairs: 99, closed: false });
  await Promise.all([1, 2, 3, 4].map(() => f.job()));
  const runs = readRuns(4);
  assert.equal(runs.filter(run => run.attempts[0].adaptive).length, 2);
  const { trial } = readAdaptive().classes.coding;
  assert.equal(trial.pairs.length, 100);
  assert.ok(trial.pairs.every(pair => pair.runs.every(Boolean)));
});

test('a rerun of the same task reuses its level without taking a new slot', async t => {
  const f = isolate(t);
  seedTrial(f.stateHome, { pairs: 99, closed: false });
  await f.job({ taskId: 'task-same' });
  const first = lastRun();
  await f.job({ taskId: 'task-same' });
  const rerun = lastRun();
  assert.equal(rerun.attempts[0].adaptive.level, first.attempts[0].adaptive.level);
  assert.equal(rerun.attempts[0].adaptive.root, first.run);
  const pair = readAdaptive().classes.coding.trial.pairs[99];
  assert.deepEqual(pair.runs.filter(Boolean), [first.run]);
  const job = f.view().result.jobs.find(entry => entry.root === first.run);
  assert.deepEqual(job.runs, [first.run, rerun.run]);
});

test('host overrides, unsupported levels, capacity, caps and mismatches leave the saved route in charge', async t => {
  await t.test('override', async t => {
    const f = isolate(t);
    seedTrial(f.stateHome, { pairs: 99, closed: false });
    await f.job({ effortOverride: true });
    assert.equal(lastRun().attempts[0].adaptive, undefined);
    assert.deepEqual(f.efforts(), ['xhigh']);
    assert.equal(readAdaptive().classes.coding.trial.pairs.length, 99);
  });
  const paused = [
    ['adaptive-xhigh-only', 'unsupported'],
    ['adaptive-low', 'low_capacity', 10],
    ['adaptive-unknown', 'unknown_capacity'],
  ];
  for (const [home, code, remaining] of paused) {
    await t.test(code, async t => {
      const f = isolate(t, adaptiveConfig({ home }));
      seedTrial(f.stateHome, { pairs: 99, closed: false });
      await f.job();
      assert.equal(lastRun().attempts[0].adaptive, undefined);
      assert.deepEqual(f.efforts(home), ['xhigh']);
      const state = readAdaptive().classes.coding;
      assert.equal(state.paused.code, code);
      assert.equal(state.paused.remaining, remaining);
      assert.equal(f.view().next, 'xhigh');
      // Resume needs Codex to report more than 20% left, the same limit that paused it.
      for (const left of [undefined, 10, 20]) {
        assert.deepEqual(f.view('coding', { remaining: left }).resume, { allowed: false, ...(left === undefined ? {} : { remaining: left }) });
        await assert.rejects(f.act({ action: 'resume' }, 'coding', { remaining: left }), /resume/);
      }
      assert.equal(readAdaptive().classes.coding.paused.code, code);
      assert.equal(f.view('coding', { remaining: 50 }).resume.allowed, true);
      const resumed = await f.act({ action: 'resume' }, 'coding', { remaining: 50 });
      assert.equal(resumed.paused, undefined);
      assert.equal(resumed.resume, undefined);
    });
  }
  await t.test('cap', async t => {
    const f = isolate(t, adaptiveConfig({ home: 'adaptive-cap', backup: true }));
    seedTrial(f.stateHome, { pairs: 99, closed: false });
    await f.job();
    const run = lastRun();
    assert.deepEqual(run.attempts.map(attempt => [attempt.account, attempt.outcome]), [['codex', 'cap'], ['backup', 'ok']]);
    assert.equal(run.attempts[1].adaptive.kind, 'trial');
    assert.equal(run.trial, f.view().routes[1].trial.id);
    assert.equal(f.view().routes[1].result.jobs[0].category, 'eligible');
    assert.equal(readAdaptive().classes.coding.paused.code, 'cap');
    assert.equal(f.view().result.jobs.find(job => job.root === run.run).category, 'quota');
  });
  await t.test('mismatch', async t => {
    const f = isolate(t, adaptiveConfig({ home: 'adaptive-mismatch' }));
    seedTrial(f.stateHome, { pairs: 99, closed: false });
    await f.job();
    assert.equal(readAdaptive().classes.coding.paused.code, 'mismatch');
    assert.equal(f.view().result.jobs.find(job => job.root === lastRun().run).category, 'mismatch');
    const resumed = await f.act({ action: 'resume' }, 'coding', { remaining: 50 });
    assert.equal(resumed.paused, undefined);
    assert.equal(resumed.next, 'random');
  });
});

test('editing the primary route turns Adaptive Thinking off before the next job', async t => {
  const f = isolate(t);
  seedTrial(f.stateHome, { pairs: 99, closed: false });
  const view = f.view();
  f.save(adaptiveConfig({ effort: 'high' }));
  assert.equal(f.view().mode, 'off');
  await f.job();
  assert.equal(lastRun().attempts[0].adaptive, undefined);
  assert.deepEqual(f.efforts(), ['high']);
  const state = readAdaptive().classes.coding;
  assert.equal(state.mode, 'off');
  assert.equal(state.disabled.code, 'route_changed');
  assert.equal(state.trial.closed.reason, 'stopped');
  // A decision made against the old settings is refused.
  await assert.rejects(adaptiveAction('coding', view.revision, view.configRevision, { action: 'stop' }), AdaptiveConflict);
});

// ---------- Decisions ----------

async function seedCorrection(f) {
  const built = seedTrial(f.stateHome);
  const steps = correction(built.runs);
  writeState(f.stateHome, [...built.runs, steps.fix]);
  return steps;
}

test('manual Apply keeps High with a warning after the correction, and Undo restores XHigh', async t => {
  const f = isolate(t);
  const { feedback, link } = await seedCorrection(f);
  const view = f.view();
  assert.equal(view.suggested, 'high');
  assert.equal(view.next, 'xhigh');
  const applied = await f.act({ action: 'apply', evidence: view.result.evidence });
  assert.equal(applied.applied.level, 'high');
  assert.equal(applied.applied.source, 'manual');
  assert.equal(applied.next, 'high');
  await f.job();
  assert.equal(lastRun().attempts[0].adaptive.kind, 'manual');
  assert.equal(f.efforts().at(-1), 'high');

  assert.deepEqual(await recordEvidence(feedback), { changed: true });
  assert.deepEqual(await recordEvidence(link), { changed: true });
  assert.deepEqual(await recordEvidence(feedback), { changed: false }, 'replaying the correction changes nothing');
  await assert.rejects(recordEvidence({ ...feedback, verdict: 'worked' }), AdaptiveConflict);
  const warned = f.view();
  assert.equal(warned.applied.level, 'high');
  assert.equal(warned.applied.qualifies, false);
  assert.equal(warned.suggested, null);
  assert.equal(warned.next, 'high');
  assert.equal(warned.result.gates.failure, 'first_pass');

  const undone = await f.act({ action: 'undo' });
  assert.equal(undone.applied, undefined);
  assert.equal(undone.undone, true);
  assert.equal(undone.next, 'xhigh');
  assert.ok(undone.result, 'Undo keeps the results');
  await f.job();
  assert.equal(lastRun().attempts[0].adaptive, undefined);
  assert.equal(f.efforts().at(-1), 'xhigh');

  const stopped = await f.act({ action: 'stop' });
  assert.equal(stopped.mode, 'off');
  assert.equal(readAdaptive().classes.coding.mode, 'off');
});

test('Automatic needs its own opt-in and pauses on the correction, restoring XHigh', async t => {
  const f = isolate(t);
  const { feedback, link } = await seedCorrection(f);
  const view = f.view();
  const automatic = await f.act({ action: 'mode', mode: 'automatic', evidence: view.result.evidence, confirm: true });
  assert.equal(automatic.mode, 'automatic');
  assert.equal(automatic.applied.source, 'automatic');
  await f.job();
  assert.equal(f.efforts().at(-1), 'high');
  await recordEvidence(feedback);
  await recordEvidence(link);
  const state = readAdaptive().classes.coding;
  assert.equal(state.applied, undefined);
  assert.equal(state.paused.code, 'first_pass');
  const paused = f.view();
  assert.equal(paused.mode, 'automatic');
  assert.equal(paused.next, 'xhigh');
  await f.job();
  assert.equal(lastRun().attempts[0].adaptive, undefined);
  assert.equal(f.efforts().at(-1), 'xhigh');
  const undone = await f.act({ action: 'undo' });
  assert.equal(undone.mode, 'experiment');
  assert.ok(undone.result);
});

test('a stale Apply is refused once the results change, and Dismiss is scoped to its evidence', async t => {
  const f = isolate(t);
  const { feedback, link } = await seedCorrection(f);
  const view = f.view();
  const dismissed = await f.act({ action: 'dismiss', evidence: view.result.evidence });
  assert.equal(dismissed.dismissed, true);
  assert.equal(dismissed.suggested, null);
  assert.equal(f.view().dismissed, true, 'Dismiss survives a reload');
  await recordEvidence(feedback);
  await recordEvidence(link);
  const current = f.view();
  await assert.rejects(adaptiveAction('coding', current.revision, current.configRevision,
    { action: 'apply', evidence: view.result.evidence }), /Results changed\. High wasn’t applied\./);
  assert.equal(current.dismissed, false, 'new evidence clears an older dismissal');
});

// ---------- History suggestions ----------

/** Seeds history straight into private state, then opts `coding` into Recommend through the settings action. */
async function recommendWith(f, options, extraRuns = []) {
  const { runs, evidence } = buildHistory(options);
  writeState(f.stateHome, [...runs, ...extraRuns], { version: 1, classes: {}, evidence });
  const off = f.view();
  assert.equal(off.history.suggested, null, 'Off shows no suggestion');
  assert.equal(off.suggested, null);
  return f.act({ action: 'mode', mode: 'recommend' });
}

test('strong same-model history suggests High in Recommend while XHigh still runs', async t => {
  const f = isolate(t);
  const config = f.configText();
  const view = await recommendWith(f);
  assert.equal(view.mode, 'recommend');
  assert.equal(view.suggested, 'high');
  assert.equal(view.suggestedSource, 'history');
  assert.equal(view.history.suggested, 'high');
  assert.equal(view.history.gates.qualifies, true);
  assert.equal(percent(view.history.gates.timing.saving), 20);
  assert.deepEqual(view.history.rows.map(row => [row.level, row.eligible, row.evaluated, row.firstPass]),
    [['high', 100, 100, 100], ['xhigh', 100, 100, 100]]);
  assert.equal(view.next, 'xhigh');
  assert.equal(view.result, undefined);

  // Advisory only: the next job runs the saved level, and neither Apply nor Automatic accepts history.
  await f.job();
  assert.equal(lastRun().attempts[0].adaptive, undefined);
  assert.deepEqual(f.efforts(), ['xhigh']);
  await assert.rejects(f.act({ action: 'apply', evidence: '0'.repeat(16) }), AdaptiveConflict);
  await assert.rejects(f.act({ action: 'mode', mode: 'automatic', evidence: '0'.repeat(16), confirm: true }), AdaptiveConflict);
  assert.equal(f.configText(), config);
  assert.equal(readAdaptive().classes.coding.applied, undefined);

  const stopped = await f.act({ action: 'stop' });
  assert.equal(stopped.suggested, null);
  assert.equal(stopped.history.suggested, null, 'Off hides the suggestion again');
});

test('sparse, biased and lower-quality history gives Insufficient evidence', async t => {
  const cases = [
    ['sparse', { count: { high: 99, xhigh: 100 } }],
    // Feedback mostly on XHigh: High has 85% coverage.
    ['coverage', { verdict: (level, index) => level === 'high' && index >= 85 ? null : 'worked' }],
    // High only ever ran the small prompts and XHigh only the large ones.
    ['groups', { patch: level => level === 'xhigh' ? { extra: { size: 'large' } } : {} }],
    ['first_pass', { verdict: (level, index) => level === 'high' && index < 5 ? 'fixes' : 'worked' }],
    // 10 unscored runs per level: fine as observed, not when every unknown is a High miss and an XHigh pass.
    ['worst_case', { verdict: (_, index) => index >= 90 ? null : 'worked' }],
    ['timing', { seconds: { high: 90, xhigh: 100 } }],
  ];
  for (const [failure, options] of cases) {
    await t.test(failure, async t => {
      const f = isolate(t);
      const view = await recommendWith(f, options);
      assert.equal(view.history.gates.failure, failure);
      assert.equal(view.history.suggested, null);
      assert.equal(view.suggested, null);
      assert.equal(view.next, 'xhigh');
    });
  }
});

test('history leaves out trial runs, other models, ambiguous legacy fallbacks and fixes, and counts reruns once', async t => {
  const f = isolate(t);
  // A trial-only profile has no observational history.
  const trial = seedTrial(f.stateHome, { mode: 'recommend', closed: true });
  assert.deepEqual(f.view().history.rows.map(row => row.eligible), [0, 0]);
  const { runs, evidence } = buildHistory({
    count: { high: 3, xhigh: 2 },
    patch: (level, index) => level === 'high' && index === 0 ? { attempt: { model: 'gpt-other', modelRan: 'gpt-other' } }
      : level === 'high' && index === 1 ? { taskId: 'task-a' }
      : level === 'high' && index === 2 ? { taskId: 'task-a' } : {},
  });
  // XHigh run 0 fell back, so it counts as a fallback rather than a quality result.
  const fallback = runs.find(run => run.run === 'r_hist-xhigh-0');
  fallback.attempts.push({ ...fallback.attempts[0], account: 'backup' });
  const fix = { run: 'r_hist-xhigh-1', source: 'user', id: 'fix', revision: 1, verdict: null, rootRun: 'r_hist-high-1',
    accepted: true, at: new Date().toISOString() };
  writeState(f.stateHome, [...trial.runs, ...runs],
    { ...trial.file, evidence: { ...trial.file.evidence, ...evidence, [`${fix.run}|user|fix`]: fix } });
  const view = f.view();
  const [high, xhigh] = view.history.rows;
  assert.deepEqual([high.level, high.eligible], ['high', 1], 'other model out, rerun of task-a counted once');
  assert.deepEqual([xhigh.level, xhigh.eligible], ['xhigh', 0], 'the fallback and the linked fix are out');
  assert.equal(view.history.saved.excluded.fallback, 1);
  assert.equal(view.history.candidate.retries, 1);
});

test('Experiment and Recommend are separate opt-ins that start only from Off', async t => {
  const f = isolate(t);
  await assert.rejects(f.act({ action: 'mode', mode: 'experiment', levels: ['high'], confirm: true }), AdaptiveInvalid);
  const started = await f.act({ action: 'mode', mode: 'experiment', levels: ['xhigh', 'high'], confirm: true });
  assert.equal(started.mode, 'experiment');
  assert.equal(started.trial.pairs.total, 0);
  assert.equal(Date.parse(started.trial.ends) - Date.parse(started.trial.started), 30 * dayMs);
  await assert.rejects(f.act({ action: 'mode', mode: 'recommend' }), /Stop & revert/);
  await assert.rejects(f.act({ action: 'mode', mode: 'automatic', evidence: '0'.repeat(16), confirm: true }), AdaptiveConflict);
  const off = await f.act({ action: 'stop' });
  assert.equal(off.mode, 'off');
  assert.equal(off.trial.closed.reason, 'stopped');
});

test('a Medium primary offers Low or High and rejects a pair missing Medium', async t => {
  const f = isolate(t, { ...adaptiveConfig(), classes: [{ name: 'coding', routes: [{ account: 'codex', model: 'gpt-6.2-sol', effort: 'medium' }] }] });
  assert.deepEqual(f.view().eligibility.neighbours, ['low', 'high']);
  await assert.rejects(f.act({ action: 'mode', mode: 'experiment', levels: ['high', 'xhigh'], confirm: true }), AdaptiveInvalid);
  assert.equal(f.view().mode, 'off');
});

test('a trial past 30 days closes on read and assigns nothing more', async t => {
  const f = isolate(t);
  seedTrial(f.stateHome, { pairs: 10, closed: false, start: Date.now() - 31 * dayMs });
  const view = f.view();
  assert.equal(view.trial.closed.reason, 'time');
  assert.equal(view.result.gates.failure, 'sparse');
  await f.job();
  assert.equal(lastRun().attempts[0].adaptive, undefined);
  assert.equal(readAdaptive().classes.coding.trial.closed.reason, 'time');
});

// ---------- Evidence ----------

test('checks must match the recorded change and fixes cannot chain', async t => {
  const f = isolate(t);
  const sha = 'a'.repeat(40);
  const built = buildTrial({ pairs: 2, closed: false });
  built.runs[0].changeSha = sha;
  built.runs[2].unchanged = true;
  const later = new Date(Date.now() - 60_000).toISOString();
  const plain = (run, started = later) => seededRun({ run, level: 'xhigh', started, attempt: { adaptive: undefined } });
  const fixA = plain('r_fix-a');
  const fixB = plain('r_fix-b');
  const early = plain('r_fix-early', new Date(Date.parse(built.runs[0].started) - 60_000).toISOString());
  writeState(f.stateHome, [...built.runs, fixA, fixB, early], built.file);
  const root = built.runs[0].run;
  const check = { run: root, source: 'test', id: 'check', revision: 1, verdict: 'worked', confirmed: true };
  await assert.rejects(recordEvidence({ ...check, changeSha: 'b'.repeat(40) }), /exact change/);
  await assert.rejects(recordEvidence({ ...check, changeSha: sha, confirmed: undefined }), /exact change/);
  assert.deepEqual(await recordEvidence({ ...check, changeSha: sha }), { changed: true });
  await assert.rejects(recordEvidence({ run: built.runs[1].run, source: 'verifier', id: 'check', revision: 1, verdict: 'failed', confirmed: true }),
    /exact change/, 'a run without a recorded change cannot take an exact check');
  const task = { run: built.runs[2].run, source: 'task', id: 'check', revision: 1, verdict: 'worked', confirmed: true };
  await assert.rejects(recordEvidence({ ...task, run: built.runs[1].run }), /belongs to this run/,
    'a checked task needs a run that left its repository unchanged');
  await assert.rejects(recordEvidence({ ...task, confirmed: undefined }), /belongs to this run/);
  assert.deepEqual(await recordEvidence(task), { changed: true });
  await assert.rejects(recordEvidence({ run: 'r_missing', source: 'user', id: 'first-pass', revision: 1, verdict: 'worked' }), AdaptiveInvalid);

  const link = (run, rootRun) => ({ run, source: 'user', id: 'fix', revision: 1, verdict: null, rootRun, accepted: true });
  assert.deepEqual(await recordEvidence(link('r_fix-a', root)), { changed: true });
  await assert.rejects(recordEvidence(link('r_fix-b', root)), err => err instanceof AdaptiveConflict &&
    err.message === 'This run already has a linked fix. Review it before linking another.',
  'a job keeps one linked fix, even from a form drawn before the first was linked');
  await assert.rejects(recordEvidence(link('r_fix-b', 'r_fix-a')), /another fix/);
  await assert.rejects(recordEvidence(link(built.runs[1].run, root)), /trial job/);
  await assert.rejects(recordEvidence(link('r_fix-early', root)), /later run/);
  await assert.rejects(recordEvidence({ ...link('r_fix-a', 'r_fix-a'), revision: 2 }), /different run/);
  const other = built.runs[2].run;
  await assert.rejects(recordEvidence({ ...link('r_fix-a', other), revision: 2 }), err =>
    err instanceof AdaptiveConflict && err.message === `r_fix-a is already the fix for ${root}. Unlink it there first.`,
  'a linked fix never moves to another job');
  assert.equal(f.view().result.jobs.find(entry => entry.root === root).fixes[0]?.run, 'r_fix-a', 'the first job keeps its fix');
  assert.deepEqual(await recordEvidence({ run: 'r_fix-a', source: 'user', id: 'fix', revision: 2, verdict: null }), { changed: true });
  assert.deepEqual(await recordEvidence({ ...link('r_fix-a', other), revision: 3 }), { changed: true }, 'after Unlink it can link elsewhere');
  await recordEvidence({ run: 'r_fix-a', source: 'user', id: 'fix', revision: 4, verdict: null });

  // Clearing a verdict removes it without reviving the older one.
  await recordEvidence({ run: root, source: 'user', id: 'first-pass', revision: 2, verdict: 'failed' });
  await recordEvidence({ run: root, source: 'user', id: 'first-pass', revision: 3, verdict: null });
  const job = f.view().result.jobs.find(entry => entry.root === root);
  assert.equal(job.verdict, 'worked', 'only the matching test check remains');
  assert.deepEqual(job.sources, ['test']);
});

test('a job saved earlier with two fixes can change each acceptance but not add a third', async t => {
  const f = isolate(t);
  const built = buildTrial({ pairs: 2, closed: false });
  const root = built.runs[0].run;
  const later = new Date(Date.now() - 60_000).toISOString();
  const fixes = ['r_fix-a', 'r_fix-b', 'r_fix-c'].map(run => seededRun({ run, level: 'xhigh', started: later, attempt: { adaptive: undefined } }));
  const at = new Date().toISOString();
  const link = (run, accepted, revision = 1) => ({ run, source: 'user', id: 'fix', revision, verdict: null, rootRun: root, accepted });
  for (const [run, accepted] of [['r_fix-a', true], ['r_fix-b', false]]) built.file.evidence[`${run}|user|fix`] = { ...link(run, accepted), at };
  writeState(f.stateHome, [...built.runs, ...fixes], built.file);

  assert.deepEqual(await recordEvidence(link('r_fix-a', false, 2)), { changed: true }, 'withdrawing a stored acceptance is a revision, not a new link');
  assert.deepEqual(await recordEvidence(link('r_fix-b', true, 2)), { changed: true }, 'accepting the other stored fix is a revision too');
  await assert.rejects(recordEvidence(link('r_fix-c', true)), err => err instanceof AdaptiveConflict &&
    err.message === 'This run already has a linked fix. Review it before linking another.', 'a new link is still refused');
  const job = f.view().result.jobs.find(entry => entry.root === root);
  assert.deepEqual(job.fixes.map(fix => [fix.run, fix.accepted]).sort(), [['r_fix-a', false], ['r_fix-b', true]], 'both links are kept');
});

test('results come from every run, beyond the latest 200 and after timelines are gone', async t => {
  const f = isolate(t);
  const built = buildTrial();
  const newer = Array.from({ length: 300 }, (_, index) => seededRun({
    run: `r_newer-${index}`, level: 'high', className: 'review',
    started: new Date(Date.now() - (300 - index) * 1000).toISOString(), attempt: { adaptive: undefined },
  }));
  writeState(f.stateHome, [...built.runs, ...newer], built.file);
  rmSync(join(f.stateHome, 'switchboard', 'timelines'), { recursive: true, force: true });
  const view = f.view();
  assert.equal(view.result.candidate.assigned, 100);
  assert.equal(view.result.saved.evaluated, 100);
  assert.equal(view.result.gates.qualifies, true);
  assert.equal(view.suggested, 'high');
});

test('only one clean repository binds a change or an unchanged run', () => {
  const head = 'c'.repeat(40);
  const repo = (patch = {}) => ({ cwd: '/w', head, status: '', ...patch });
  assert.equal(changeSha([repo()], [repo({ head: 'd'.repeat(40) })]), 'd'.repeat(40));
  assert.equal(changeSha([repo()], [repo({ head: 'd'.repeat(40), status: ' M a' })]), undefined, 'dirty after');
  assert.equal(changeSha([repo(), repo({ cwd: '/x' })], [repo(), repo({ cwd: '/x' })]), undefined, 'two repositories');
  assert.equal(changeSha([repo()], [repo()]), undefined, 'nothing moved');
  assert.equal(unchangedRun([repo()], [repo()]), true);
  assert.equal(unchangedRun([repo({ status: ' M a' })], [repo({ status: ' M a' })]), false, 'dirty tree');
  assert.equal(unchangedRun([repo()], [repo({ unknown: true })]), false);
  assert.equal(unchangedRun([], []), false, 'no repository');
});

// ---------- Safety ----------

test('state is private, refuses symbolic links and keeps no prompts or paths', async t => {
  const f = isolate(t);
  seedTrial(f.stateHome, { pairs: 99, closed: false });
  await f.job({ prompt: 'secret-prompt-text sk-fixture-000 <script>alert(1)</script>' });
  const text = readFileSync(adaptivePath(), 'utf8');
  for (const leaked of ['secret-prompt-text', 'sk-fixture', '<script>', f.root]) assert.ok(!text.includes(leaked), leaked);
  assert.equal(statSync(adaptivePath()).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(f.view()).includes('secret-prompt-text'));

  const real = join(f.root, 'elsewhere.json');
  writeFileSync(real, text, { mode: 0o600 });
  rmSync(adaptivePath());
  symlinkSync(real, adaptivePath());
  assert.throws(() => readAdaptive(), AdaptiveStateError);
  assert.equal(f.view().error, 'state');
  await f.job();
  assert.equal(lastRun().outcome, 'ok', 'unreadable state leaves routing alone');
  assert.equal(lastRun().attempts[0].adaptive, undefined);
  await assert.rejects(adaptiveAction('coding', 1, settingsSnapshot().revision, { action: 'stop' }), AdaptiveStateError);
  assert.equal(readFileSync(real, 'utf8'), text, 'the link target is never written');
});

test('the group key keeps only platform, agent and a size band', () => {
  assert.equal(groupKey({ platform: 'multica', origin: { agentId: 'a1', taskId: 't' }, prompt: 'x' }), 'multica|a1|small');
  assert.equal(groupKey({ platform: 'acp', prompt: 'x'.repeat(4096) }), 'acp||large');
  assert.equal(groupKey({ platform: 'cli', prompt: '' }), 'cli||small');
});

async function startApi(t) {
  const secret = 'e'.repeat(64);
  const { server } = createUiServer({ secret });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const auth = await uiHeaders(origin, uiAccess(secret).connectKey);
  const call = (path, { method = 'GET', data, headers = { Origin: origin, ...auth } } = {}) => fetch(origin + '/api/' + path, {
    method, headers: { Connection: 'close', ...headers, ...(data === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: data === undefined ? undefined : typeof data === 'string' ? data : JSON.stringify(data),
  });
  return { origin, auth, call };
}

test('edited Automatic routes keep policy without reusing evidence, while edited Experiments stay Off', async t => {
  const f = isolate(t);
  const { call } = await startApi(t);
  const putConfig = async config => {
    const { revision } = await (await call('config')).json();
    const response = await call('config', { method: 'PUT', data: { config, revision } });
    assert.equal(response.status, 200, await response.text());
  };
  for (const [level, open] of [['medium', false], ['high', false], ['high', true]]) {
    f.save(adaptiveConfig());
    seedTrial(f.stateHome, open ? { pairs: 2, closed: false } : {});
    if (!open) {
      const view = f.view();
      assert.equal((await f.act({ action: 'mode', mode: 'automatic', evidence: view.result.evidence, confirm: true })).next, 'high');
    }
    await putConfig(adaptiveConfig({ effort: level }));
    const changed = f.view();
    if (!open) {
      assert.equal(changed.configuredMode, 'automatic');
      assert.equal(changed.trial, undefined);
      assert.equal(changed.prior.saved, 'xhigh');
      await putConfig(adaptiveConfig());
      assert.equal(f.view().applied, undefined);
      assert.equal(f.view().automatic.state, 'cooldown');
      continue;
    }
    assert.equal(changed.mode, 'off');
    // Saved and next describe the current primary, even a level trials can't use. The trial keeps its own levels.
    assert.deepEqual([changed.saved, changed.next, changed.trial.saved], [level, level, 'xhigh']);
    const stored = readAdaptive().classes.coding;
    assert.deepEqual([stored.mode, stored.disabled.code, stored.trial.closed.reason, stored.applied],
      ['off', 'route_changed', open ? 'stopped' : 'pairs', undefined]);
    await putConfig(adaptiveConfig());
    const back = f.view();
    assert.deepEqual([back.mode, back.saved, back.next], ['off', 'xhigh', 'xhigh'], `${level}, open trial ${open}`);
    await f.job();
    assert.equal(lastRun().attempts[0].adaptive, undefined);
    assert.equal(f.efforts().at(-1), 'xhigh');
  }
});

test('Recommend belongs to the primary saved when it was turned on, with or without an earlier trial', async t => {
  const f = isolate(t);
  const { call } = await startApi(t);
  const putConfig = async config => {
    const { revision } = await (await call('config')).json();
    const response = await call('config', { method: 'PUT', data: { config, revision } });
    assert.equal(response.status, 200, await response.text());
  };
  for (const [level, trial] of [['high', true], ['medium', true], ['high', false]]) {
    f.save(adaptiveConfig());
    if (trial) {
      seedTrial(f.stateHome);
      await f.act({ action: 'stop' });
      await putConfig(adaptiveConfig({ effort: level }));
    } else {
      writeState(f.stateHome, [], { version: 1, classes: {}, evidence: {} });
    }
    // Before: with a trial, Recommend kept the trial's XHigh route and read back as Off. Without one, it had no route.
    assert.equal((await f.act({ action: 'mode', mode: 'recommend' })).mode, 'recommend', `${level}, trial ${trial}`);
    const on = f.view();
    assert.deepEqual([on.mode, on.saved, on.next], ['recommend', trial ? level : 'xhigh', trial ? level : 'xhigh']);
    const target = trial ? adaptiveConfig() : adaptiveConfig({ effort: level });
    await putConfig(target);
    const changed = f.view();
    assert.deepEqual([changed.mode, changed.disabled?.code], ['off', 'route_changed'], `${level}, trial ${trial}`);
    if (!trial) {
      await putConfig(adaptiveConfig());
      assert.equal(f.view().mode, 'off');
    }
    await f.job();
    assert.equal(lastRun().attempts[0].adaptive, undefined);
    assert.equal(f.efforts().at(-1), 'xhigh');
  }
});

test('the view names the current primary, while a past trial keeps its own model', t => {
  const f = isolate(t);
  for (const primary of [{ model: 'gpt-other', effort: 'medium' }, { account: 'claude', model: 'haiku', effort: 'high' }]) {
    const config = adaptiveConfig();
    config.accounts.push({ id: 'claude', provider: 'claude', home: 'usage-demo',
      bin: fileURLToPath(new URL('./fake-cli/claude', import.meta.url)) });
    f.save(config);
    seedTrial(f.stateHome);
    const trialModel = f.view().trial.model;
    Object.assign(config.classes[0].routes[0], primary);
    f.save(config);
    const view = f.view();
    // Before: an ineligible primary showed the trial's model, so History named a model the class no longer runs.
    assert.deepEqual([view.model, view.provider], [primary.model, primary.account ?? 'codex']);
    assert.equal(view.trial.model, trialModel);
    assert.notEqual(trialModel, primary.model);
  }
});

test('the settings API needs access, a matching origin, strict bodies and current revisions', async t => {
  const f = isolate(t);
  seedTrial(f.stateHome);
  const { origin, auth, call } = await startApi(t);
  const status = async request => { const response = await request; await response.arrayBuffer(); return response.status; };
  assert.equal(await status(call('adaptive?class=coding', { headers: { Origin: origin } })), 401);
  assert.equal(await status(call('adaptive', { method: 'PUT', data: {}, headers: { ...auth, Origin: 'http://evil.example' } })), 403);
  assert.equal(await status(call('adaptive?class=' + 'x'.repeat(200))), 400);
  await (await call('models?account=codex')).json();
  await (await call('doctor')).json();
  const view = await (await call('adaptive?class=coding')).json();
  assert.equal(view.mode, 'experiment');
  assert.equal(view.suggested, 'high');
  const base = { class: 'coding', revision: view.revision, configRevision: view.configRevision };
  const put = data => status(call('adaptive', { method: 'PUT', data }));
  assert.equal(await put({ ...base, action: 'apply', evidence: view.result.evidence, extra: 1 }), 400);
  assert.equal(await put({ ...base, action: 'mode', mode: 'automatic', evidence: view.result.evidence }), 400);
  assert.equal(await put({ ...base, action: 'mode', mode: 'off' }), 400);
  assert.equal(await put({ ...base, action: 'stop', levels: ['high', 'high'] }), 400);
  assert.equal(await put({ ...base, action: 'apply', evidence: 'not-hex' }), 400);
  assert.equal(await put({ ...base, revision: view.revision + 1, action: 'apply', evidence: view.result.evidence }), 409);
  assert.equal(await put({ ...base, configRevision: 'stale', action: 'apply', evidence: view.result.evidence }), 409);
  assert.equal(await status(call('adaptive', { method: 'PUT', data: JSON.stringify({ ...base, pad: 'x'.repeat(17 * 1024) }) })), 413);
  const applied = await call('adaptive', { method: 'PUT', data: { ...base, action: 'apply', evidence: view.result.evidence } });
  assert.equal(applied.status, 200);
  assert.equal((await applied.json()).applied.level, 'high');

  const run = view.result.jobs[0].root;
  const post = data => call('adaptive/evidence', { method: 'POST', data });
  assert.equal(await status(post({ run, source: 'user', id: 'first-pass', revision: 2, verdict: 'great' })), 400);
  assert.equal(await status(post({ run, source: 'user', id: 'first-pass', revision: 2, verdict: 'fixes', note: '<b>' })), 400);
  assert.equal(await status(post({ run, source: 'user', id: 'first-pass', revision: 1, verdict: 'fixes' })), 409);
  const saved = await post({ run, source: 'user', id: 'first-pass', revision: 2, verdict: 'fixes' });
  assert.equal(saved.status, 200);
  const evidence = await saved.json();
  assert.equal(evidence.changed, true);
  assert.equal(evidence.records[0].verdict, 'fixes');
  const read = await (await call('adaptive/evidence?run=' + run)).json();
  assert.deepEqual(read.records.map(entry => entry.verdict), ['fixes']);
  assert.equal(await status(call('adaptive/evidence?run=../etc')), 400);
  const after = await (await call('adaptive?class=coding')).json();
  assert.equal(after.applied.qualifies, false, 'a manual choice stays, flagged');
});

test('Codex comparisons use the model’s adjacent ordinal levels only', async () => {
  const { neighbours, scopedCapacity } = await import('../dist/adaptive-policy.js');
  const ordered = ['low', 'medium', 'high', 'xhigh', 'max'];
  const catalog = { efforts: [...ordered].reverse().concat('persistent', 'ultra'), comparison: { ordered } };
  assert.deepEqual(neighbours(catalog, 'medium'), ['low', 'high']);
  assert.deepEqual(neighbours(catalog, 'max'), ['xhigh']);
  for (const saved of [null, 'default', 'ultra', 'persistent', 'unknown']) assert.deepEqual(neighbours(catalog, saved), []);
  assert.deepEqual(neighbours({ ...catalog, efforts: ['max', 'low'] }, 'low'), ['max']);
  assert.deepEqual(neighbours({ efforts: ordered }, 'high'), []);
  assert.deepEqual(neighbours({ ...catalog, efforts: ['medium'] }, 'medium'), []);
  const config = adaptiveConfig();
  const meter = (...windows) => scopedCapacity(config.accounts[0], config.classes[0].routes[0], windows);
  const other = { remainingPercent: 0, appliesTo: { model: 'unrelated' } };
  assert.equal(meter(other).code, 'unknown_capacity');
  assert.equal(meter(other, { remainingPercent: 21 }).remaining, 21);
  assert.equal(meter({ remainingPercent: 85 }, { appliesTo: { model: 'alias', alternate: 'gpt-6.2-sol' }, remainingPercent: 20 }).code, 'low_capacity');
  for (const remainingPercent of [101, -1, NaN, undefined]) assert.equal(meter({ remainingPercent }).code, 'unknown_capacity');
});

test('legacy state opens Off without rewriting feedback or enabling a past winner', async t => {
  const f = isolate(t);
  const old = seedTrial(f.stateHome, { legacy: true });
  const bytes = readFileSync(adaptivePath());
  const view = f.view();
  assert.deepEqual([view.mode, view.disabled.code, view.trial.provider, view.suggested], ['off', 'upgrade', 'codex', null]);
  assert.equal(view.result.candidate.firstPass, 100);
  assert.deepEqual(readFileSync(adaptivePath()), bytes);
  await assert.rejects(f.act({ action: 'apply', evidence: view.result.evidence }), AdaptiveConflict);
  await f.act({ action: 'mode', mode: 'recommend' });
  assert.deepEqual(readAdaptive().evidence, old.file.evidence);
  for (const tamper of [
    state => { state.trial.pairs[0].order = ['high', 'medium']; },
    state => { state.applied = { level: 'xhigh', evidence: view.result.evidence, source: 'manual' }; },
  ]) {
    const built = buildTrial();
    tamper(built.file.classes.coding);
    writeState(f.stateHome, built.runs, built.file);
    assert.throws(() => readAdaptive(), AdaptiveStateError);
  }
});

test('history compares both neighbours separately, breaks ties by rank and reports missing proof', async t => {
  const f = isolate(t, adaptiveConfig({ effort: 'medium' }));
  for (const [high, winner] of [[75, 'high'], [80, 'low']]) {
    const history = buildHistory({ count: { low: 100, medium: 100, high: 100 },
      seconds: { low: 80, medium: 100, high } });
    const extra = [{ modelConfirmed: false }, { effortConfirmed: false }, { modelConfirmed: false, effortConfirmed: false },
      { account: 'unrelated' }, { provider: 'claude' }].map((patch, i) =>
      seededRun({ run: 'r_extra-' + i, level: 'low', started: new Date().toISOString(), attempt: { adaptive: undefined, ...patch } }));
    writeState(f.stateHome, [...history.runs, ...extra], { version: 2, classes: {}, evidence: history.evidence });
    const view = await f.act({ action: 'mode', mode: 'recommend' });
    assert.equal(view.suggested, winner);
    assert.deepEqual(view.history.rows.map(row => row.eligible), [100, 100, 100]);
    assert.deepEqual(view.history.unconfirmed, [{ provider: 'codex', model: 1, level: 1, both: 1 }]);
  }
});

test('confirmed Medium compares with either neighbour, once per job without touching an unused fallback', async t => {
  const f = isolate(t, adaptiveConfig({ effort: 'medium', backup: true }));
  const before = f.configText();
  for (const levels of [['medium', 'low'], ['high', 'medium']]) {
    const trial = await f.act({ action: 'mode', mode: 'experiment', levels, confirm: true });
    const candidate = levels.find(level => level !== 'medium');
    assert.equal(trial.trial.candidate, candidate);
    seedTrial(f.stateHome, { pairs: 99, saved: 'medium', candidate, closed: false, seconds: { medium: 100, [candidate]: 80 } });
    const count = f.efforts().length;
    for (let i = 0; i < 2; i++) {
      await f.job();
      assert.equal(lastRun().attempts.length, 1);
      assert.equal(lastRun().attempts[0].adaptive.pair, 99);
    }
    assert.deepEqual(f.efforts().slice(count).sort(), levels.sort());
    assert.equal(f.view().trial.pairs.complete, 100);
    await f.act({ action: 'stop' });
  }
  assert.equal(f.configText(), before);
});

test('a successful but unconfirmed last slot pauses, stays excluded and is not replaced', async t => {
  const cases = ['mismatch', 'no-model', 'no-level', 'empty-model', 'empty-level', 'wrong-model', 'conflict-model', 'conflict-level',
    'settings-model', 'settings-level', 'rerouted', 'version-change'];
  for (const suffix of cases.flatMap(name => [name, name + '-newer'])) {
    await t.test(suffix, async t => {
      const home = 'adaptive-' + suffix;
      const f = isolate(t, adaptiveConfig({ home }));
      const built = seedTrial(f.stateHome, { closed: false });
      const last = built.trial.pairs.at(-1);
      last.runs[1] = last.tasks[1] = null;
      writeState(f.stateHome, built.runs.slice(0, -1), built.file);
      await f.job();
      const run = lastRun();
      assert.equal(run.attempts.length, 1);
      assert.equal(f.view().paused.code, 'mismatch');
      assert.equal(f.view().result.jobs.at(-1).category, 'mismatch');
      await f.job();
      assert.equal(lastRun().attempts[0].adaptive, undefined);
      assert.deepEqual(f.efforts(home), ['high', 'xhigh']);
    });
  }
});

test('missing proof and preflight caps refuse new assignments', async t => {
  for (const [home, code] of [['adaptive-unconfirmed', 'unsupported'], ['adaptive-preflight-cap', 'cap']]) {
    const f = isolate(t, adaptiveConfig({ home }));
    seedTrial(f.stateHome, { pairs: 0, closed: false });
    await f.job();
    assert.equal(f.view().paused.code, code);
    assert.equal(f.view().trial.pairs.total, 0);
    assert.deepEqual(f.efforts(home), code === 'cap' ? [] : ['xhigh']);
  }
});

test('a trial paused by a Codex update resumes with its pairs and confirms new jobs on the newer version', async t => {
  const home = 'adaptive-newer';
  const f = isolate(t, adaptiveConfig({ home }));
  // Jobs from the paused period ran the saved level outside the trial, without confirmation.
  const missed = [0, 1].map(i => seededRun({ run: 'r_missed-' + i, level: 'xhigh', started: new Date().toISOString(),
    attempt: { adaptive: undefined, modelConfirmed: false, effortConfirmed: false } }));
  const { trial } = seedTrial(f.stateHome, { pairs: 7, closed: false, extraRuns: missed,
    classState: { paused: { code: 'unsupported', at: new Date().toISOString() } } });
  assert.equal(f.view().resume.allowed, true);
  await f.act({ action: 'resume' });
  const resumed = readAdaptive().classes.coding;
  assert.equal(resumed.paused, undefined);
  assert.equal(resumed.trial.id, trial.id);
  assert.equal(resumed.trial.started, trial.started);
  assert.deepEqual(resumed.trial.pairs.map(pair => pair.runs), trial.pairs.map(pair => pair.runs));
  assert.equal(f.view().trial.pairs.complete, 7);
  for (let i = 0; i < 2; i++) {
    await f.job();
    const [attempt] = lastRun().attempts;
    assert.equal(attempt.adaptive.pair, 7);
    assert.deepEqual([attempt.cliVersion, attempt.modelConfirmed, attempt.effortConfirmed], ['0.180.0', true, true]);
  }
  assert.deepEqual(f.efforts(home).sort(), ['high', 'xhigh']);
  assert.equal(f.view().trial.pairs.complete, 8);
  assert.equal(f.view().paused, undefined);
  assert.ok(f.view().result.jobs.every(job => !job.root.startsWith('r_missed-')));
});

test('availability is read-only and the API validates current catalog and ordered neighbours', async t => {
  const f = isolate(t, adaptiveConfig({ home: 'adaptive-full', effort: 'medium' }));
  const { call } = await startApi(t);
  const path = 'adaptive/availability';
  assert.equal((await call(path, { headers: {} })).status, 401);
  const rows = async () => (await (await call(path)).json()).classes;
  assert.ok(['checking', 'checked'].includes((await rows())[0].eligibility.checks[0].status));
  assert.ok(!existsSync(adaptivePath()));
  await (await call('models?account=codex')).json();
  assert.equal((await rows())[0].eligibility.reason, 'unknown_capacity');
  await (await call('doctor')).json();
  const [medium] = await rows();
  assert.equal(medium.modes.experiment, true);
  assert.deepEqual(medium.neighbours, ['low', 'high']);
  assert.equal(medium.modes.automatic, true);
  const view = await (await call('adaptive?class=coding')).json();
  const put = async (levels, catalogRevision = medium.eligibility.catalogRevision) => (await call('adaptive', { method: 'PUT',
    data: { class: 'coding', revision: 0, configRevision: view.configRevision, catalogRevision, levels,
      action: 'mode', mode: 'experiment', confirm: true } })).status;
  for (const pair of [['medium', 'medium'], ['low', 'high'], ['medium', 'xhigh'], ['medium', 'unknown'],
    ['medium', 'ultra'], ['persistent', 'medium'], ['medium', '<tag>'], ['medium', 'a'.repeat(65)]]) {
    assert.equal(await put(pair), 400);
  }
  assert.equal(await put(['medium', 'high'], '0'.repeat(64)), 409);
  assert.ok(!existsSync(adaptivePath()));
  assert.equal(await put(['low', 'medium']), 200);
  assert.equal(readAdaptive().classes.coding.trial.pairs.length, 0);
});

test('a stale or failed check revokes capacity and a changed catalogue invalidates the pair, even on Resume', async t => {
  const { adapters } = await import('../dist/adapters/index.js');
  const { usageCacheMs } = await import('../dist/usage.js');
  const f = isolate(t);
  seedTrial(f.stateHome, { pairs: 1, closed: false, classState: {
    paused: { code: 'unknown_capacity', at: new Date().toISOString() },
  } });
  const { call } = await startApi(t);
  const get = async path => (await call(path)).json();
  const view = () => get('adaptive?class=coding');
  const row = async () => (await get('adaptive/availability')).classes[0];
  await get('models?account=codex');
  await get('doctor');
  const initial = await view();
  assert.equal(initial.resume.allowed, true);
  const change = async action => (await call('adaptive', { method: 'PUT', data: {
    class: 'coding', revision: initial.revision, configRevision: initial.configRevision, action,
  } })).status;
  const future = Date.now() + usageCacheMs + 1;
  const clock = t.mock.method(Date, 'now', () => future);
  assert.equal((await row()).eligibility.reason, 'unknown_capacity');
  assert.equal(await change('resume'), 409);
  clock.mock.restore();
  const failure = t.mock.method(adapters.codex, 'preflight', async () => ({ ok: false, kind: 'unavailable', reason: 'fixture' }));
  await get('doctor');
  assert.equal((await view()).resume.allowed, false);
  assert.equal((await row()).eligibility.reason, 'unknown_capacity');
  assert.equal(await change('resume'), 409);
  failure.mock.restore();
  await get('doctor');
  assert.equal((await view()).resume.allowed, true);
  t.mock.method(adapters.codex, 'listModels', async () => facts(undefined, ['medium', 'xhigh']).catalog);
  const expired = Date.now() + 6 * 3600_000;
  const expiry = t.mock.method(Date, 'now', () => expired);
  await get('models?account=codex');
  expiry.mock.restore();
  assert.deepEqual((await row()).neighbours, ['medium']);
  assert.equal((await view()).resume.allowed, false);
  assert.equal(await change('resume'), 409);
  assert.equal(await change('stop'), 200);
  assert.equal(readAdaptive().classes.coding.mode, 'off');
});

test('Codex catalog and preflight require a verified app-server version for trials', async t => {
  const { codex } = await import('../dist/adapters/codex.js');
  const { absoluteAccount } = await import('../dist/config.js');
  const { primaryEligibility } = await import('../dist/adaptive-policy.js');
  for (const home of ['adaptive-full', 'adaptive-full-newer', 'adaptive-unconfirmed', 'adaptive-no-version', 'adaptive-unknown-version']) {
    await t.test(home, async t => {
      const config = adaptiveConfig({ home });
      isolate(t, config);
      const account = absoluteAccount(config.accounts[0]);
      const cls = config.classes[0];
      const catalog = await codex.listModels(account);
      const entry = catalog.find(item => item.id === cls.routes[0].model);
      const preflight = await codex.preflight(account, cls.routes[0]);
      assert.equal(preflight.ok, true);
      assert.deepEqual(entry.comparison, preflight.comparison);
      const verified = home.startsWith('adaptive-full');
      assert.equal(entry.comparison.confirmable, verified);
      const eligibility = primaryEligibility(config, cls, { catalog, capacity: { remaining: 95 } });
      assert.equal(eligibility.ok, verified);
      if (verified) {
        assert.deepEqual(entry.comparison.ordered, ['low', 'medium', 'high', 'xhigh', 'max']);
        assert.ok(entry.efforts.includes('ultra') && entry.efforts.includes('persistent'));
      } else assert.equal(eligibility.reason, 'unconfirmed');
    });
  }
});

async function workspace(t) {
  const { call, origin } = await startApi(t);
  const get = async path => (await call(path)).json();
  const list = () => get('adaptive/availability');
  const send = (data, headers) => call('adaptive/all', { method: 'PUT', data, headers });
  const change = async (mode, keep = true) => {
    const { revision } = await list();
    const response = await send({ mode, keep, revision, confirm: true, pairs: {} });
    assert.equal(response.status, 200, await response.text());
    return list();
  };
  await get('models?account=codex');
  await get('doctor');
  return { list, send, change, call, get, origin };
}

test('All classes starts seven Codex and three Claude trials, keeps Custom choices and reverts every route', async t => {
  const f = isolate(t, allClassesConfig());
  const before = f.configText();
  const { list, change, send, origin } = await workspace(t);
  const initial = await list();
  assert.equal(initial.mode, 'off');
  assert.ok(!existsSync(adaptivePath()));
  const request = { mode: 'experiment', keep: true, revision: initial.revision, confirm: true, pairs: {} };
  assert.equal((await send(request, {})).status, 403);
  assert.equal((await send(request, { Origin: origin })).status, 401);
  for (const patch of [{ confirm: false }, { keep: 1 }, { pairs: { 'sample-0': 'max' } }, { override: true }]) {
    assert.equal((await send({ ...request, ...patch })).status, 400);
  }
  assert.ok(!existsSync(adaptivePath()));
  const { classes } = await change('experiment');
  const checkTrials = rows => {
    assert.deepEqual(rows.filter(r => r.mode === 'experiment').map(r => r.class),
      [0, 1, 2, 3, 4, 5, 6, 8, 9, 10].map(i => 'sample-' + i));
    assert.deepEqual(rows.filter(r => r.mode === 'recommend' && r.eligibility.reason).map(r => r.class),
      [7, 11, 12, 13, 14].map(i => 'sample-' + i));
  };
  checkTrials(classes);
  assert.equal(classes[0].candidate, 'low');
  assert.equal(classes[1].candidate, 'xhigh');
  assert.equal((await send(request)).status, 409);
  await f.act({ action: 'stop' }, 'sample-0');
  const kept = await change('automatic');
  assert.equal(kept.classes[0].source.kind, 'custom');
  assert.equal(kept.classes[0].mode, 'off');
  const automatic = await change('automatic', false);
  assert.equal(automatic.classes[0].mode, 'experiment');
  checkTrials(automatic.classes);
  const stop = await send({ action: 'stop', confirm: true, revision: (await list()).revision });
  assert.equal(stop.status, 200);
  assert.equal((await list()).classes.filter(r => r.mode === 'off' && r.source.kind === 'follows').length, 15);
  assert.equal(f.configText(), before);
});

test('All classes validates explicit membership and pairs against one revision before writing', async t => {
  const f = isolate(t, allClassesConfig());
  const before = f.configText();
  const { list, send, origin } = await workspace(t);
  const { revision } = await list();
  const included = ['sample-0', 'sample-7'];
  const request = { revision, confirm: true, mode: 'automatic', keep: true, included, pairs: {} };
  assert.equal((await send(request, {})).status, 403);
  assert.equal((await send(request, { Origin: origin })).status, 401);
  for (const patch of [
    ...[null, false, 'sample-0', [], [1], ['sample-0', 'sample-0'], ['missing'], ['constructor']].map(included => ({ included })),
    { mode: 'off' }, { mode: 'recommend' }, { pairs: { 'sample-0': 'max' } },
    { pairs: { 'sample-2': 'medium' } }, { pairs: { 'sample-7': 'medium' } },
  ]) assert.equal((await send({ ...request, ...patch })).status, 400, JSON.stringify(patch));
  assert.equal((await send({ action: 'stop', revision, confirm: true, included })).status, 400);
  assert.equal((await send({ action: 'retry', id: randomUUID(), included })).status, 400);
  assert.ok(!existsSync(adaptivePath()));
  assert.equal((await send(request)).status, 200);
  const saved = readFileSync(adaptivePath());
  assert.equal(readAdaptive().classes['sample-0'].trial, undefined);
  assert.deepEqual((await list()).classes[0].automatic.pair, ['medium', 'low']);
  assert.equal((await send({ ...request, included: ['removed'] })).status, 409);
  const current = { ...request, revision: (await list()).revision };
  assert.equal((await send({ ...current, included: ['sample-1'] })).status, 400);
  assert.deepEqual(readFileSync(adaptivePath()), saved);
  assert.equal((await send({ ...current, pairs: { 'sample-0': 'low' } })).status, 200);
  assert.equal(readAdaptive().classes['sample-0'].cycle.pin, 'low');
  assert.equal(f.configText(), before);
});

for (const prior of ['off', 'recommend']) test('explicit exclusions keep ' + prior + ' across defaults and eligible jobs', async t => {
  const config = allClassesConfig();
  const f = isolate(t, config);
  const { list, send, change, get } = await workspace(t);
  const excluded = ['sample-1', 'sample-2', 'sample-7'];
  const included = config.classes.map(c => c.name).filter(name => !excluded.includes(name));
  const select = async (mode, keep, pairs = {}) => {
    const before = f.configText();
    const response = await send({ mode, keep, revision: (await list()).revision, confirm: true, pairs, included });
    assert.equal(response.status, 200, await response.text());
    assert.equal(f.configText(), before);
    return (await list()).classes;
  };
  if (prior === 'recommend') await change(prior);
  const rows = await select('automatic', true, { 'sample-0': 'high' });
  assert.equal(rows.filter(r => r.automatic?.state === 'waiting').length, 8);
  assert.deepEqual(rows.filter(r => r.automatic?.state === 'waiting' && r.basis === 'requested').map(r => r.class),
    ['sample-8', 'sample-9', 'sample-10']);
  assert.equal(rows[0].candidate, 'high');
  assert.equal(rows.filter(r => r.automatic?.state !== 'waiting' && r.source.kind === 'follows').length, 4);
  const customs = rows => rows.filter(r => r.source.kind === 'custom').map(r => [r.class, r.mode]);
  assert.deepEqual(customs(rows), excluded.map(name => [name, prior]));
  assert.deepEqual(customs(await select('experiment', true)), customs(rows));
  config.classes[7].routes[0].effort = 'medium';
  config.classes.push({ name: 'added', routes: config.classes[0].routes });
  f.save(config);
  await get('models?account=codex');
  await get('doctor');
  await f.job({ className: 'sample-7' });
  assert.equal(lastRun().attempts[0].adaptive?.trial, undefined);
  await f.job({ className: 'added' });
  assert.equal(lastRun().attempts[0].adaptive.kind, 'trial');
  assert.deepEqual(customs((await change('recommend')).classes), customs(rows));
  assert.deepEqual(customs((await change('off')).classes), customs(rows));
  included.push('sample-1', 'added');
  assert.deepEqual(customs(await select('automatic', false)), customs(rows).slice(1));
  included.push('sample-2', 'sample-7');
  assert.deepEqual(customs(await select('automatic', false)), []);
  assert.equal((await send({ action: 'stop', confirm: true, revision: (await list()).revision })).status, 200);
  assert.ok((await list()).classes.every(r => r.mode === 'off' && r.source.kind === 'follows'));
});

test('omitted Custom trials and winners survive an explicit overwrite of other classes', async t => {
  const f = isolate(t);
  const { list, send } = await workspace(t);
  for (const closed of [false, true]) {
    seedTrial(f.stateHome, { closed, pairs: closed ? 100 : 1, classState: { source: { kind: 'custom' } } });
    if (closed) await f.act({ action: 'mode', mode: 'automatic', evidence: f.view().result.evidence, confirm: true });
    const before = readAdaptive().classes.coding;
    const revision = (await list()).revision;
    const response = await send({ revision, mode: 'experiment', keep: false, confirm: true, included: ['review'], pairs: {} });
    assert.equal(response.status, 200, await response.text());
    assert.deepEqual(readAdaptive().classes.coding, before);
  }
});

test('selection discards projected trials, closes inherited trials and retires pending stops', async t => {
  const config = allClassesConfig();
  const f = isolate(t, config);
  const { list, send, change, get } = await workspace(t);
  await change('experiment');
  const waiting = readAdaptive();
  config.classes[7].routes[0].effort = 'medium';
  config.classes.push({ name: 'fresh', routes: config.classes[0].routes });
  f.save(config);
  await get('models?account=codex');
  await get('doctor');
  // Fresh capacity now enrolls both classes automatically. Recreate the
  // pre-enrollment snapshot to exercise a selection made from a preview.
  assert.ok(readAdaptive().classes['sample-7'].trial);
  writeState(f.stateHome, [], waiting);
  const view = await list();
  assert.equal(view.classes[7].excludeMode, 'recommend');
  assert.equal(view.classes[7].projected, true);
  const select = async revision => {
    const before = f.configText();
    const result = await send({ revision, mode: 'experiment', keep: true, included: ['sample-1', 'fresh'], confirm: true, pairs: {} });
    assert.equal(result.status, 200, await result.text());
    assert.equal(f.configText(), before);
  };
  await select(view.revision);
  const saved = readAdaptive().classes;
  assert.equal(saved.fresh.mode, 'experiment');
  assert.equal(saved.fresh.prior, undefined);
  assert.equal(saved['sample-7'].mode, 'recommend');
  assert.equal(saved['sample-7'].trial, undefined);
  assert.equal(saved['sample-0'].mode, 'off');
  assert.equal(saved['sample-0'].trial.closed.reason, 'stopped');
  const revision = availability(settingsSnapshot(), () => facts()).revision;
  const ids = await setWorkspace({ action: 'stop', revision }, () => facts());
  await select((await list()).revision);
  for (const id of ids) assert.equal((await send({ action: 'retry', id })).status, 409);
  assert.equal(readAdaptive().classes['sample-7'].source.kind, 'custom');
});

test('All classes Automatic adopts only a qualified trial, then rolls back on correction', async t => {
  const f = isolate(t);
  const { change, call, get } = await workspace(t);
  await change('automatic');
  const built = buildTrial({ classState: { source: { kind: 'follows' } } });
  const { fix, feedback, link } = correction(built.runs);
  const pending = highRuns(built.runs)[1].run;
  const key = pending + '|user|first-pass';
  delete built.file.evidence[key];
  writeState(f.stateHome, [...built.runs, fix], { ...readAdaptive(), evidence: built.file.evidence,
    classes: { ...readAdaptive().classes, coding: built.file.classes.coding } });
  const post = async data => assert.equal((await call('adaptive/evidence', { method: 'POST', data })).status, 200);
  await post({ run: pending, source: 'user', id: 'first-pass', revision: 1, verdict: 'worked' });
  assert.equal(readAdaptive().classes.coding.applied.source, 'automatic');
  await f.job();
  assert.deepEqual(f.efforts(), ['high']);
  await post(feedback);
  await post(link);
  const view = await get('adaptive?class=coding');
  assert.equal(view.next, 'xhigh');
  assert.equal(view.result.candidate.firstPass, 99);
  assert.equal(view.result.candidate.secondsPerAcceptance, 80.6);
  assert.deepEqual(view.changes.map(e => e.reason), ['quality', 'winner']);
  await f.job();
  assert.deepEqual(f.efforts(), ['high', 'xhigh']);
});

test('unconfirmed production-shaped catalog cannot start a trial', async t => {
  isolate(t, adaptiveConfig({ home: 'adaptive-unconfirmed' }));
  const { send, list } = await workspace(t);
  const { revision, trials } = await list();
  assert.equal(trials, false);
  assert.equal((await send({ mode: 'experiment', confirm: true, revision, keep: false, pairs: {} })).status, 409);
  assert.ok(!existsSync(adaptivePath()));
  assert.equal((await send({ mode: 'automatic', confirm: true, revision, keep: false, pairs: {} })).status, 200);
  assert.ok((await list()).classes.every(r => r.automatic.state === 'paused' && !r.carry));
});

test('retired stop IDs cannot replace individual choices, a newer stop or a new default', async t => {
  const f = isolate(t);
  const { send, change, list } = await workspace(t);
  const retry = async id => (await send({ action: 'retry', id })).status;
  // Interrupt after the default commits, before any of the individual writes.
  const beginStop = () => {
    const { revision } = availability(settingsSnapshot(), () => facts());
    return setWorkspace({ action: 'stop', revision }, () => facts());
  };
  await change('recommend');
  const first = await beginStop();
  const second = await beginStop();
  assert.equal(new Set([...first, ...second]).size, 4);
  const before = readFileSync(adaptivePath());
  assert.equal(await retry(first[0]), 409);
  assert.equal((await send({ action: 'retry', id: second[1], mode: 'off' })).status, 400);
  assert.deepEqual(readFileSync(adaptivePath()), before);
  const stale = await list();
  await f.act({ action: 'mode', mode: 'experiment', levels: ['xhigh', 'high'], confirm: true });
  assert.equal(await retry(second[0]), 409);
  assert.equal((await send({ mode: 'off', keep: false, confirm: true, revision: stale.revision, pairs: {} })).status, 409);
  assert.equal((await list()).classes[1].source.id, second[1]);
  const kept = await change('automatic');
  assert.equal(await retry(second[1]), 409);
  assert.equal(kept.classes[0].source.kind, 'custom');
  assert.equal(kept.classes[1].source.kind, 'follows');
  assert.equal((await list()).mode, 'automatic');
  const third = await beginStop();
  await f.act({ action: 'stop' }, 'review');
  assert.equal(await retry(third[1]), 409);
  assert.equal(await retry(third[0]), 200);
  assert.equal(await retry(third[0]), 409);
  assert.ok((await list()).classes.every(row => row.source.kind === 'follows' && row.mode === 'off'));
});

test('waiting, edited and new classes join at healthy preflight without enrolling on view', async t => {
  const config = adaptiveConfig();
  const f = isolate(t, config);
  const low = () => facts({ remaining: 20, code: 'low_capacity' });
  const { revision } = availability(settingsSnapshot(), low);
  await setWorkspace({ mode: 'automatic', revision, action: 'set', keep: true, pairs: {} }, low);
  assert.ok(Object.values(readAdaptive().classes).every(state => state.mode === 'recommend'));
  const before = readFileSync(adaptivePath());
  assert.equal(f.view().automatic.state, 'waiting');
  assert.deepEqual(readFileSync(adaptivePath()), before);
  await f.job();
  const first = lastRun().attempts[0].adaptive.trial;
  assert.equal(lastRun().attempts[0].cliVersion, '0.177.4');
  assert.deepEqual(readAdaptive().classes.coding.trial.pairs[0].cliVersions, ['0.177.4', null]);
  assert.equal(f.view().trial.id, first);
  config.classes[0].routes[0].effort = 'medium';
  config.classes.push({ name: 'draft-16', routes: config.classes[0].routes });
  f.save(config);
  for (const className of ['coding', 'draft-16']) {
    await f.job({ className });
    const slot = lastRun().attempts[0].adaptive;
    if (className === 'coding') {
      assert.equal(slot, undefined);
      assert.equal(f.view().automatic.state, 'cooldown');
    } else {
      assert.equal(slot.kind, 'trial');
      assert.notEqual(slot.trial, first);
    }
    const view = f.view(className);
    if (className === 'coding') assert.deepEqual([view.prior.provider, view.prior.saved, view.prior.candidate],
      ['codex', 'xhigh', 'high']);
    assert.deepEqual([view.saved, view.candidate, view.workspace, view.source.kind], ['medium', 'low', 'automatic', 'follows']);
  }
});

test('automatic on a pending winner permits Undo and rejects late retries after Undo', async t => {
  const f = isolate(t);
  seedTrial(f.stateHome);
  const { change, send, list } = await workspace(t);
  await f.act({ action: 'mode', mode: 'automatic', evidence: f.view().result.evidence, confirm: true });
  await change('recommend');
  const { revision } = availability(settingsSnapshot(), () => facts());
  const ids = await setWorkspace({ action: 'stop', revision }, () => facts());
  assert.equal(f.view().next, 'high');
  await f.act({ action: 'undo' });
  assert.equal((await send({ action: 'retry', id: ids[0] })).status, 409);
  assert.equal((await send({ action: 'retry', id: ids[1] })).status, 200);
  assert.equal((await list()).classes[0].source.kind, 'custom');
  assert.equal(f.view().next, 'xhigh');
  assert.deepEqual(f.view().changes.map(e => e.reason), ['undo', 'winner']);
  assert.ok(!f.view().changes.some(e => e.live));
});

test('requested separation uses catalog rank, exact one-sided signs and an inclusive lift floor', () => {
  function result(options) {
    const { trial, runs } = requestedTrial(options);
    return evaluateTrial(trial, new Map(runs.map(run => [run.run, run])), []);
  }
  const wins = (count, pairs = 10) => result({ pairs, high: i => i < count ? 120 : 90 }).separation;
  assert.equal(wins(8).p, 56 / 1024);
  assert.equal(wins(8).status, 'pending');
  assert.equal(wins(9).p, 11 / 1024);
  assert.equal(wins(9).status, 'passed');
  assert.equal(wins(9, 12).status, 'invalid');
  assert.equal(result({ pairs: 10, high: () => 109 }).separation.status, 'pending');
  assert.equal(result({ pairs: 10, high: () => 110 }).separation.status, 'passed');
  assert.equal(result({ pairs: 10, high: i => i < 5 ? 120 : 100 }).separation.medianLift, 0.1);
  assert.equal(result({ pairs: 19, high: () => 100 }).separation.p, 1);
  assert.equal(result({ pairs: 100, high: i => i < 20 ? 100 : 200 }).separation.status, 'invalid');
  assert.equal(result({ pairs: 100 }).gates.qualifies, false);
});

async function catalogFixture(t, signedIn) {
  const { fakeAgySignIn } = await import('./fixtures/agy.mjs');
  const accounts = ['first', 'second', 'google'].map(id => {
    const provider = id === 'google' ? 'agy' : 'claude';
    return { id, provider, home: provider === 'agy' ? id : 'policy-' + id,
      bin: fileURLToPath(new URL('./fake-cli/' + provider, import.meta.url)), ...(provider === 'agy' && { riskAccepted: true }) };
  });
  const opus = { model: 'opus', effort: 'high' };
  const config = { version: 1, accounts, groups: [{ name: 'team', mode: 'manual', accounts: ['first', 'second'] }],
    classes: [
      { name: 'coding', routes: [{ group: 'team', ...opus }] },
      { name: 'review', routes: [{ account: 'first', ...opus }] },
      ...['fast', 'research'].map(name => ({ name, routes: [{ account: 'google', model: 'gemini-test', effort: 'high' }] })),
    ] };
  const f = isolate(t, config);
  const previousPath = process.env.PATH;
  const opener = join(f.root, 'opened');
  for (const name of ['open', 'xdg-open', 'sensible-browser']) {
    writeFileSync(join(f.root, name), '#!/bin/sh\n: > "' + opener + '"\nexit 1\n', { mode: 0o700 });
  }
  process.env.PATH = f.root + ':' + previousPath;
  t.after(() => { process.env.PATH = previousPath; });
  const path = (id, file) => join(f.configHome, 'switchboard', accounts.find(a => a.id === id).home, file);
  for (const { id, provider } of accounts) {
    const model = 'claude-opus-example';
    if (provider === 'claude') {
      writeFileSync(path(id, 'settings.json'), JSON.stringify({ effortLevel: 'medium', modelSettings: { [model]: { effortLevel: 'high' } } }));
    }
    writeFileSync(path(id, 'adaptive.json'), JSON.stringify(provider === 'agy'
      ? { config: { config: { useG1Credits: false, showThinking: false } } } : { model, efforts: ['high', 'medium'] }));
    if (!signedIn) writeFileSync(path(id, 'usage-recovery'), 'signed-out');
  }
  const signIn = () => {
    fakeAgySignIn(path('google', '.'));
    for (const id of ['first', 'second']) writeFileSync(path(id, 'usage-recovery'), '');
  };
  if (signedIn) signIn();
  writeState(f.stateHome, [], { version: 2, classes: {}, mode: 'automatic', evidence: {} });
  const { call } = await startApi(t);
  const get = async url => (await call(url)).json();
  const settled = async () => {
    const start = performance.now();
    for (;;) {
      const view = await get('adaptive/availability');
      if (!view.classes.some(row => row.eligibility.checks?.some(check => check.status === 'checking'))) {
        assert.equal(existsSync(opener), false, 'no browser opener');
        return view;
      }
      assert.ok(performance.now() - start < 10000, 'automatic model checks should finish');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const calls = id => readFileSync(path(id, id === 'google' ? 'agy-calls' : 'route-trace'), 'utf8').trim().split('\n');
  return { settled, path, calls, signIn, get, call, config };
}

test('automatic catalogs share Claude group and agy reads and start waiting trials with fresh capacity', async t => {
  const { settled, calls, get, call, config } = await catalogFixture(t, true);
  const view = await settled();
  assert.deepEqual(view.classes[0].eligibility.checks?.map(c => [c.account, c.status]), [['first', 'checked'], ['second', 'checked']]);
  assert.ok(view.classes.every(row => row.eligibility.reason === 'unknown_capacity'));
  assert.equal((await call('adaptive/all', { method: 'PUT', data: { mode: 'experiment', revision: view.revision,
    keep: true, pairs: {}, confirm: true } })).status, 200);
  assert.equal((await call('config', { method: 'PUT', data: { revision: view.configRevision, config } })).status, 200);
  await settled();
  assert.equal((await get('adaptive?class=coding')).eligibility.checks.length, 2);
  await get('models?account=google'); // Opening the editor reuses the same completed list.
  for (const id of ['first', 'second']) assert.deepEqual(calls(id), ['auth', 'probe:initialize', 'probe:get_settings']);
  assert.deepEqual(calls('google'), ['models', '/effort', '/effort', '/config']);
  // Only this separate, explicit fake account check supplies fresh capacity.
  await get('doctor');
  for (const row of (await settled()).classes) {
    assert.equal(row.mode, 'experiment', row.class);
    assert.equal(readAdaptive().classes[row.class].trial.basis, 'requested');
  }
  assert.equal(calls('google').filter(x => x === '/usage').length, 1);
});

test('automatic catalogs back off across saves and retry without launching signed-out agy or prompting Claude', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { settled, path, calls, signIn, call, config } = await catalogFixture(t, false);
  const first = await settled();
  const save = async () => {
    assert.equal((await call('config', { method: 'PUT', data: { revision: first.configRevision, config } })).status, 200);
    return settled();
  };
  const failure = first.classes[2].eligibility.checks?.[0];
  assert.equal(failure?.code, 'signed_out');
  assert.equal(Date.parse(failure.retryAt), now + 60000);
  now += 59000;
  await save();
  assert.deepEqual(calls('first'), ['auth']);
  now += 1000;
  const next = await save();
  assert.deepEqual(calls('first'), ['auth', 'auth']);
  assert.equal(Date.parse(next.classes[0].eligibility.checks[1].retryAt), now + 120000);
  assert.ok(!existsSync(path('google', 'agy-calls')));
  signIn();
  now += 120000;
  const recovered = await save();
  assert.ok(recovered.classes.every(row => row.eligibility.checks.every(c => c.status === 'checked')));
  assert.deepEqual(calls('google'), ['models', '/effort', '/effort', '/config']);
});

test('catalog timer retries without a save, refreshes at six hours and stops with the server', async t => {
  const { modelCatalogs } = await import('../dist/ui/catalogs.js');
  const { fakeAgySignIn } = await import('./fixtures/agy.mjs');
  const account = { id: 'google', home: 'google', provider: 'agy', riskAccepted: true,
    bin: fileURLToPath(new URL('./fake-cli/agy', import.meta.url)) };
  const f = isolate(t, { version: 1, accounts: [account], classes: [
    { name: 'fast', routes: [{ account: account.id, model: 'gemini-test', effort: 'high' }] },
  ] });
  const home = join(f.configHome, 'switchboard', account.home);
  writeFileSync(join(home, 'adaptive.json'), '{}');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const catalogs = modelCatalogs(() => {});
  t.after(() => catalogs.close());
  catalogs.refresh();
  await assert.rejects(catalogs.read(account));
  assert.equal(catalogs.facts(account).check.code, 'signed_out');
  fakeAgySignIn(home);
  t.mock.timers.tick(60_000);
  assert.equal(catalogs.facts(account).check.status, 'checking');
  await catalogs.read(account);
  assert.equal(catalogs.facts(account).check.status, 'checked');
  t.mock.timers.tick(6 * 3600_000);
  assert.equal(catalogs.facts(account).check.status, 'checking');
  await catalogs.read(account);
  catalogs.refresh('agy');
  assert.equal(catalogs.facts(account).check.status, 'checking');
  await catalogs.read(account);
  catalogs.close();
  t.mock.timers.tick(6 * 3600_000);
  assert.equal(catalogs.facts(account).check.status, 'checked');
  assert.deepEqual(readFileSync(join(home, 'agy-calls'), 'utf8').trim().split('\n'),
    Array(3).fill(['models', '/effort', '/effort', '/config']).flat());
});

for (const code of ['low_capacity', 'unsupported']) test(`a fresh primary preflight resumes an existing v2 ${code} pause past day 30, once`, async t => {
  const f = isolate(t);
  const start = Date.now() - 34 * dayMs;
  const at = new Date(start + 27 * dayMs).toISOString();
  seedTrial(f.stateHome, { start, pairs: 1, closed: false, classState: { paused: { code, at, ...(code === 'low_capacity' && { remaining: 7 }) } } });
  const trial = f.view().trial;
  assert.equal(trial.closed, undefined);
  assert.ok(Date.parse(trial.ends) >= start + 37 * dayMs);
  await f.job();
  assert.equal(lastRun().attempts[0].adaptive.kind, 'trial');
  await f.job();
  const view = f.view();
  assert.equal(view.paused, undefined);
  assert.equal(view.source.kind, 'custom');
  assert.equal(view.changes.length, 1);
  const [event] = view.changes;
  assert.equal(event.reason, 'resumed');
  assert.equal(event.remaining, 95);
  assert.equal(readAdaptive().changes[0].cause, code === 'unsupported' ? 'check' : undefined);
  assert.deepEqual(view.trial.capacityPauses, [{ start: at, end: event.at }]);
  assert.equal(Date.parse(view.trial.ends), start + 30 * dayMs + (Date.parse(event.at) - Date.parse(at)));
});

test('manual Resume credits multiple pauses exactly and a continuing pause expires at day 60', async t => {
  const f = isolate(t);
  const start = Date.now() - 12 * dayMs;
  const iso = day => new Date(start + day * dayMs).toISOString();
  const { file, runs, trial } = seedTrial(f.stateHome, { start, pairs: 2, closed: false,
    classState: { paused: { code: 'unknown_capacity', at: iso(9) } } });
  trial.capacityPauses = [{ start: iso(1), end: iso(3) }];
  writeState(f.stateHome, runs, file);
  const view = now => adaptiveView('coding', { ...facts(), now: Date.parse(iso(now)) });
  const current = view(12);
  assert.equal(current.trial.ends, iso(35));
  assert.equal(view(59).trial.ends, iso(60));
  assert.equal(view(60).trial.closed.reason, 'time');
  assert.equal(view(60).resume, undefined);
  await adaptiveAction('coding', current.revision, current.configRevision, { action: 'resume' }, { ...facts(), now: start + 12 * dayMs });
  assert.equal(view(20).trial.ends, iso(35));
  assert.equal(view(20).changes, undefined);
});

test('a good primary reading cannot clear a mismatch or extend its deadline', async t => {
  const f = isolate(t);
  const { trial } = seedTrial(f.stateHome, { pairs: 1, closed: false,
    classState: { paused: { code: 'mismatch', at: new Date(Date.now() - dayMs).toISOString() } } });
  await f.job();
  assert.equal(lastRun().attempts[0].adaptive, undefined);
  assert.equal(f.view().paused.code, 'mismatch');
  assert.equal(f.view().trial.ends, trial.ends);
});

test('reset checks share the account, retry slowly, and reject stale, unknown and exactly 20%', async t => {
  const { capacityScheduler } = await import('../dist/ui/capacity.js');
  const { primaryKey } = await import('../dist/adaptive-policy.js');
  const { usageCacheMs } = await import('../dist/usage.js');
  const config = adaptiveConfig();
  config.classes[1].routes = config.classes[0].routes;
  const f = isolate(t, config);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const resetAt = new Date(now + 5000).toISOString();
  const { runs, file } = seedTrial(f.stateHome, { pairs: 0, closed: false,
    classState: { paused: { code: 'cap', at: new Date(now - 120000).toISOString(), resetAt } } });
  file.mode = 'automatic';
  file.classes.review = structuredClone(file.classes.coding);
  file.classes.review.source = { kind: 'follows' };
  file.classes.review.route = primaryKey(settingsSnapshot().config, config.classes[1]);
  file.classes.review.trial.id = 't_review';
  writeState(f.stateHome, runs, file);
  let calls = 0;
  let reading;
  const scheduler = capacityScheduler(async account => {
    assert.equal(account.id, 'codex');
    calls++;
  }, () => reading);
  t.after(() => scheduler.close());
  await scheduler.run();
  assert.equal(calls, 0);
  now += 5000;
  for (const [remaining, age] of [[95, usageCacheMs], [undefined, 0], [20, 0], [21, 0]]) {
    reading = { ...facts({ remaining }), checkedAt: now - age };
    const before = calls;
    await scheduler.run();
    await scheduler.run();
    assert.equal(calls, before + 1);
    const states = Object.values(readAdaptive().classes);
    assert.ok(states.every(state => !!state.paused === (remaining !== 21)));
    now += 15 * 60000;
  }
  await scheduler.run();
  assert.equal(calls, 4);
  assert.equal(f.view().changes.length, 2);
  assert.equal(f.view('review').source.kind, 'follows');
  assert.equal(f.view('review').trial.pairs.jobs, 0);
});

for (const code of ['cap', 'unsupported']) test(`Settings catches a missed ${code} recovery with a fake Codex check and no job`, async t => {
  const f = isolate(t);
  const now = Date.now();
  const { trial } = seedTrial(f.stateHome, { pairs: 1, closed: false, classState: { paused: code === 'cap'
    ? { code, at: new Date(now - 60000).toISOString(), resetAt: new Date(now - 1).toISOString() }
    : { code, at: new Date(now - 16 * 60000).toISOString() } } });
  const { call } = await startApi(t);
  const start = performance.now();
  for (;;) {
    const view = await (await call('adaptive?class=coding')).json();
    if (!view.paused) {
      assert.equal(view.trial.pairs.jobs, 2);
      assert.equal(view.changes[0].remaining, 95);
      assert.equal(view.changes[0].reason, 'resumed');
      assert.equal(view.changes[0].cause, code === 'cap' ? undefined : 'check');
      assert.equal(view.changes.length, 1);
      assert.equal(view.trial.id, trial.id);
      assert.deepEqual(readAdaptive().classes.coding.trial.pairs, trial.pairs);
      break;
    }
    assert.ok(performance.now() - start < 10000, 'scheduled check should complete');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
});

test('a cap reset alone is insufficient when the primary catalog or route changed', async t => {
  const { recheckPaused } = await import('../dist/adaptive-state.js');
  const f = isolate(t);
  seedTrial(f.stateHome, { pairs: 1, closed: false, classState: {
    paused: { code: 'cap', at: new Date(Date.now() - 1000).toISOString() },
  } });
  const read = () => ({ ...facts(), checkedAt: Date.now() });
  const { revision } = settingsSnapshot();
  await recheckPaused(revision, ['coding'], () => ({ ...read(), catalog: facts(undefined, ['medium', 'xhigh']).catalog }));
  assert.equal(f.view().paused.code, 'cap');
  f.save(adaptiveConfig({ home: 'adaptive-other' }));
  await recheckPaused(revision, ['coding'], read);
  assert.equal(readAdaptive().classes.coding.paused.code, 'cap');
  assert.equal(f.view().changes, undefined);
});

test('the next job resumes a check pause and takes a slot, without counting jobs that ran while paused', async t => {
  const f = isolate(t);
  const at = new Date(Date.now() - 60000).toISOString();
  const missed = [0, 1].map(i => seededRun({ run: 'r_missed-' + i, level: 'xhigh', started: at, seconds: 1,
    attempt: { adaptive: undefined } }));
  const { trial } = seedTrial(f.stateHome, { pairs: 3, closed: false, extraRuns: missed, classState: { paused: { code: 'unsupported', at } } });
  await f.job();
  const [attempt] = lastRun().attempts;
  assert.deepEqual([attempt.adaptive.kind, attempt.adaptive.trial, attempt.adaptive.pair], ['trial', trial.id, 3]);
  const view = f.view();
  assert.equal(view.paused, undefined);
  assert.equal(view.trial.id, trial.id);
  assert.deepEqual(readAdaptive().classes.coding.trial.pairs.slice(0, 3), trial.pairs);
  assert.deepEqual(view.trial.pairs, { total: 4, complete: 3, incomplete: 1, jobs: 7 });
  assert.equal(view.result.jobs.length, 7);
  assert.ok(view.result.jobs.every(job => !job.root.startsWith('r_missed-')));
  assert.deepEqual(view.changes.map(c => [c.reason, c.cause, c.remaining]), [['resumed', 'check', 95]]);
});

test('jobs run the saved level uncounted once a route has used its daily check resumes, until Resume', async t => {
  const f = isolate(t);
  const now = Date.now();
  const iso = hours => new Date(now - hours * 3600000).toISOString();
  const { runs, file, trial } = seedTrial(f.stateHome, { pairs: 1, closed: false, classState: { paused: { code: 'override', at: iso(1) } } });
  const resumed = (hours, patch) => ({ class: 'coding', routeIndex: 0, reason: 'resumed', cause: 'check', at: iso(hours),
    provider: 'codex', saved: 'xhigh', level: 'high', remaining: 95, ...patch });
  // Usage resumes, other routes, other classes and older resumes never count.
  file.changes = [resumed(2), resumed(3, { cause: undefined }), resumed(4, { routeIndex: 1 }), resumed(5, { class: 'review' }), resumed(6), resumed(25)];
  writeState(f.stateHome, runs, file);
  assert.equal(f.view().resumeAfter, undefined);
  file.changes.splice(5, 0, resumed(20));
  writeState(f.stateHome, runs, file);
  assert.equal(f.view().resumeAfter, iso(-4));
  for (let i = 0; i < 2; i++) await f.job();
  assert.equal(lastRun().attempts[0].adaptive, undefined);
  assert.deepEqual(f.efforts(), ['xhigh', 'xhigh']);
  assert.equal(f.view().trial.pairs.jobs, 2);
  assert.equal(f.view().result.jobs.length, 2);
  assert.equal(f.view().paused.code, 'override');
  const view = await f.act({ action: 'resume' });
  assert.equal(view.paused, undefined);
  assert.equal(view.resumeAfter, undefined);
  assert.equal(readAdaptive().changes.length, file.changes.length, 'manual Resume writes no event');
  await f.job();
  assert.equal(lastRun().attempts[0].adaptive.trial, trial.id);
});

test('a malformed capacity pause cannot schedule usage reads', async t => {
  const { capacityScheduler } = await import('../dist/ui/capacity.js');
  const f = isolate(t);
  seedTrial(f.stateHome, { pairs: 0, closed: false, classState: { paused: { code: 'cap', at: 'unknown' } } });
  let calls = 0;
  const scheduler = capacityScheduler(async () => { calls++; }, () => facts());
  t.after(() => scheduler.close());
  await scheduler.run();
  assert.equal(calls, 0);
});

test('route choices are atomic and a failed 13 of 20 proxy check queues the other neighbour', async t => {
  const f = isolate(t, operatorConfig());
  setupOpus(f.configHome);
  const { list, send, get, call } = await workspace(t);
  await get('models?account=first');
  await get('models?account=second');
  const initial = await list();
  const [a, b] = initial.classes[0].routes;
  assert.deepEqual([a.routeIndex, b.routeIndex], [0, 1]);
  assert.deepEqual(a.neighbours, ['medium', 'xhigh']);
  const choice = { class: 'coding', routeIndex: 1, candidate: 'xhigh', catalogRevision: b.eligibility.catalogRevision };
  const request = { revision: initial.revision, mode: 'automatic', keep: true, confirm: true, pairs: {} };
  for (const routePairs of [[choice, choice], [{ ...choice, class: 'other' }], [{ ...choice, routeIndex: 2 }],
      [{ ...choice, candidate: 'low' }], [null], [{ ...choice, routeIndex: -1 }], [{ ...choice, extra: true }]]) {
    assert.equal((await send({ ...request, routePairs })).status, 400);
  }
  assert.equal((await send({ ...request, routePairs: [{ ...choice, catalogRevision: '0'.repeat(64) }] })).status, 409);
  assert.ok(!existsSync(adaptivePath()));
  assert.equal((await send({ ...request, routePairs: [choice] })).status, 200);
  const file = readAdaptive();
  const owner = file.classes.coding;
  const backup = owner.fallbacks[1];
  assert.equal(backup.cycle.pin, 'xhigh');
  assert.equal(backup.trial, undefined);
  owner.mode = backup.mode = 'experiment';
  backup.trial = buildTrial({ saved: 'high', candidate: 'xhigh', pairs: 0, closed: false }).trial;
  backup.trial.id = 't_backup';
  const { runs, trial } = requestedTrial({ pairs: 20, closed: false, saved: 'high', candidate: 'medium',
    groupOf: i => 'multica|agent-1|small|' + (1 + i % 2) });
  Object.assign(trial, { higher: 'high', model: a.eligibility.exactModel, versions: a.eligibility.versions,
    catalogRevision: a.eligibility.catalogRevision });
  for (const run of runs) {
    const attempt = run.attempts[0];
    const member = attempt.adaptive.member = 1 + attempt.adaptive.pair % 2;
    Object.assign(attempt, { model: trial.model, modelRan: trial.model, account: member === 1 ? 'first' : 'second',
      cliVersion: trial.versions[member - 1], signal: { kind: 'output',
        tokens: attempt.effortRequested === 'medium' ? 100 : attempt.adaptive.pair < 7 ? 90 : 127 } });
  }
  // Existing v2 primary and an independently collecting fallback.
  owner.trial = trial;
  backup.trial.pairs.push({ group, order: ['high', 'xhigh'], runs: ['r_waiting', null] });
  writeState(f.stateHome, runs, file);
  const before = readFileSync(adaptivePath());
  const view = await get('adaptive?class=coding');
  const row = (await list()).classes[0];
  assert.deepEqual([view.configuredMode, row.configuredMode], ['automatic', 'automatic']);
  assert.equal(view.routes[1].trial.pairs.jobs, 1);
  assert.equal(view.trial.invalidReason, 'no_separation');
  assert.equal(view.trial.signalKind, 'output');
  assert.equal(view.result.separation.wins, 13);
  assert.equal(view.result.separation.medianLift, 0.27);
  assert.equal(view.result.separation.p, 34495 / 262144);
  assert.equal(view.suggested, null);
  assert.equal(view.next, 'high');
  assert.equal(row.routes[0].winner, undefined);
  const restart = { action: 'policy', policy: 'pin', class: 'coding', routeIndex: 0, levels: ['high', 'xhigh'], confirm: true,
    revision: view.revision, configRevision: view.configRevision, catalogRevision: a.eligibility.catalogRevision };
  const put = data => call('adaptive', { method: 'PUT', data });
  for (const patch of [{ confirm: false }, { routeIndex: 3 }, { routeIndex: null }, { levels: ['high', 'max'] }]) {
    assert.equal((await put({ ...restart, ...patch })).status, 400);
  }
  for (const patch of [{ revision: view.revision + 1 }, { catalogRevision: '0'.repeat(64) }]) {
    assert.equal((await put({ ...restart, ...patch })).status, 409);
  }
  assert.deepEqual(readFileSync(adaptivePath()), before);
  const response = await put(restart);
  assert.equal(response.status, 200);
  const after = await response.json();
  assert.equal(after.configuredMode, 'automatic');
  assert.equal(after.source.kind, 'follows');
  assert.equal(after.trial.invalid.wins, 13);
  assert.equal(after.automatic.state, 'cooldown');
  assert.deepEqual(after.automatic.pinned, ['high', 'xhigh']);
  assert.equal(after.trial.id, trial.id);
  assert.deepEqual(readAdaptive().classes.coding.fallbacks[1], backup);
  assert.equal((await put(restart)).status, 409);

  // From the same invalid result, Stop and bulk re-inclusion must not authorize a restart.
  writeState(f.stateHome, runs, file);
  assert.equal((await put({ class: 'coding', action: 'stop', revision: view.revision, configRevision: view.configRevision })).status, 200);
  const stopped = await list();
  const [primary, fallback] = stopped.classes[0].routes;
  assert.deepEqual([primary.mode, primary.carry, primary.invalidReason, primary.candidate],
    ['off', true, 'no_separation', 'medium']);
  assert.equal(fallback.carry, false);
  const reinclude = { ...request, keep: false, included: ['coding'], revision: stopped.revision, routePairs: [choice] };
  assert.equal((await send({ ...reinclude, pairs: { coding: 'low' } })).status, 400);
  assert.equal((await send(reinclude)).status, 200);
  const resumed = await get('adaptive?class=coding');
  assert.equal(resumed.trial.id, trial.id);
  assert.equal(resumed.trial.invalid.wins, 13);
  assert.equal(resumed.routes[1].trial.id, backup.trial.id);
  assert.equal(resumed.routes[1].trial.candidate, 'xhigh');

  const swap = async () => {
    const { config, revision } = await get('config');
    config.classes[0].routes.reverse();
    const saved = await call('config', { method: 'PUT', data: { config, revision } });
    assert.equal(saved.status, 200, await saved.text());
  };
  const retained = readAdaptive();
  for (const mode of ['automatic', 'experiment']) {
    assert.equal((await put({ class: 'coding', action: 'stop', revision: resumed.revision,
      configRevision: resumed.configRevision })).status, 200);
    const off = await get('adaptive?class=coding');
    const stale = { ...restart, revision: off.revision, configRevision: off.configRevision };
    await swap();
    if (mode === 'experiment') await swap(); // Even an edit-back retires the binding.
    await get('doctor');
    const preview = await list();
    assert.ok(preview.classes[0].routes.every(r => !r.carry && !r.invalidReason));
    assert.equal((await put(stale)).status, 409);
    assert.equal((await send({ ...request, mode, keep: false, included: ['coding'], revision: preview.revision })).status, 200);
    const fresh = await get('adaptive?class=coding');
    if (mode === 'automatic') assert.ok(fresh.routes.every(r => !r.trial && !r.automatic.pinned));
    else {
      assert.deepEqual(fresh.routes.map(r => r.trial.provider), ['claude', 'codex']);
      assert.ok(fresh.routes.every(r => r.trial.pairs.jobs === 0 && !r.trial.invalid));
    }
    assert.equal(fresh.prior.provider, 'claude');
    assert.equal(fresh.prior.invalid.wins, 13);
    const bytes = readFileSync(adaptivePath());
    assert.equal((await put({ ...restart, action: 'restart', policy: undefined, revision: fresh.revision, configRevision: fresh.configRevision,
      catalogRevision: fresh.eligibility.catalogRevision })).status, 409);
    assert.deepEqual(readFileSync(adaptivePath()), bytes);
    if (mode === 'automatic') {
      await swap();
      writeState(f.stateHome, runs, retained);
    }
  }
});

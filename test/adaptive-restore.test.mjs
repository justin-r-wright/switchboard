import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { adaptiveDispatch, adaptivePath, adaptiveView, readAdaptive, recordEvidence, adaptiveAppended } from '../dist/adaptive-state.js';
import { primaryEligibility, primaryKey } from '../dist/adaptive-policy.js';
import { absoluteAccount, saveConfig, settingsSnapshot } from '../dist/config.js';
import { adaptiveConfig, facts, fillComparison, writeState } from './adaptive-fixtures.mjs';

const day = 86400000;
const backup = 'adaptive.json.bak-fixture';
const args = ['dist/cli.js', 'adaptive', 'restore', '--class', 'coding', '--backup', backup, '--json'];
function command(apply = false, conflict = false, source = backup) {
  let response;
  try {
    response = execFileSync(process.execPath, [...args.map(a => a === backup ? source : a), ...apply ? ['--apply'] : []]);
  } catch (e) {
    if (!conflict) throw Error(e.stdout.toString());
    assert.equal(e.status, 1);
    response = e.stdout;
  }
  const result = JSON.parse(response);
  assert.equal(result.decision === 'conflict', conflict);
  return result;
}

function fixture(t, pairs = 12, holes = 1, successor = 0) {
  const root = mkdtempSync(join(tmpdir(), 'restore-'));
  const env = { ...process.env };
  t.after(() => { process.env = env; rmSync(root, { recursive: true, force: true }); });
  process.env.XDG_CONFIG_HOME = process.env.XDG_STATE_HOME = root;
  const saved = pairs === 41 ? 'high' : 'xhigh';
  const candidate = saved === 'high' ? 'medium' : 'high';
  const config = adaptiveConfig({ effort: saved });
  config.accounts[0].provider = 'claude';
  saveConfig(config);
  const cls = config.classes[0];
  const key = primaryKey(config, cls);
  const check = facts();
  check.catalog[0].comparison.confirmable = false;
  check.catalog[0].cliVersion = '2.1.353';
  const e = primaryEligibility(config, cls, check);
  const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const now = Date.now();
  const iso = days => new Date(now + days * day).toISOString();
  const context = { model: e.exactModel, neighbours: e.neighbours, versions: e.versions,
    catalog: hash([e.orders, e.neighbours, e.basis]) };
  const trial = { id: 't_old', saved, candidate, higher: saved, started: iso(-5), ends: iso(25), signalKind: 'output',
    basis: e.basis, provider: e.provider, model: e.exactModel, versions: ['2.1.348'], firstPassPairs: 10,
    catalogRevision: hash([e.basis, e.provider, e.exactModel, saved, e.rawOrders, e.neighbours, ['2.1.348']]) };
  const old = { trial, mode: 'experiment', route: key, revision: 4, cycle: { context, attempts: [], reason: 'lower' } };
  const { runs, evidence } = fillComparison(old, { pairs });
  for (const run of runs) {
    run.size = 'small';
    delete run.attempts[0].routeKey;
    delete run.attempts[0].routeIndex;
  }
  for (let i = 0; i < holes; i++) {
    const pair = trial.pairs.at(-1 - i);
    runs.splice(runs.findIndex(r => r.run === pair.runs[1]), 1);
    pair.runs[1] = pair.tasks[1] = null;
  }
  const stop = { class: 'coding', routeIndex: 0, trial: trial.id, at: iso(-2), reason: 'trial_stop', outcome: 'stopped',
    cause: 'cli', saved, level: candidate, pair: [saved, candidate], provider: e.provider, basis: e.basis, model: e.exactModel };
  const state = { revision: 7, route: key, mode: 'recommend', source: { kind: 'follows' },
    cycle: { attempts: [], lastClose: stop.at, queued: 'cli', context, boundary: runs.at(-1).run },
    prior: { ...trial, pairs: undefined, closed: { at: stop.at, reason: 'stopped' } } };
  const live = { version: 2, mode: 'automatic', changes: [stop], classes: { coding: state }, evidence };
  if (successor) {
    state.mode = 'experiment';
    state.trial = { ...trial, id: 't_new', started: iso(-1), ends: iso(29), versions: e.versions,
      catalogRevision: e.catalogRevision, firstPassPairs: undefined };
    delete state.cycle.queued;
    state.cycle.reason = 'cli';
    live.changes.unshift({ ...stop, trial: 't_new', reason: 'trial_start', outcome: undefined, at: state.trial.started });
    const next = fillComparison(state, { pairs: successor });
    runs.push(...next.runs);
    Object.assign(evidence, next.evidence);
  }
  const source = { version: 2, classes: { coding: old }, evidence: {} };
  const dir = join(root, 'switchboard');
  const path = join(dir, backup);
  const save = () => {
    writeState(root, runs, live);
    writeFileSync(path, JSON.stringify(source), { mode: 0o600 });
  };
  save();
  const route = cls.routes[0];
  const dispatch = (run, taskId) => adaptiveDispatch('coding', { routeIndex: 0, routeKey: key,
    account: absoluteAccount(config.accounts[0]), route, resolved: route, checkedAt: Date.now(), run,
    job: { platform: 'multica', origin: { agentId: 'agent-1', taskId }, prompt: 'hello' },
    preflight: { ...check.catalog[0], ok: true, windows: [{ remainingPercent: 90 }] } });
  return { root, path, dir, trial, runs, state, live, save, dispatch, view: () => adaptiveView('coding', check) };
}

for (const [pairs, complete, jobs] of [[41, 39, 80], [12, 11, 23]]) test('preview and restore ' + pairs + ' pairs', async t => {
  const f = fixture(t, pairs, pairs - complete);
  const before = readFileSync(adaptivePath());
  const config = settingsSnapshot().revision;
  const files = readdirSync(f.dir);
  const preview = command();
  assert.deepEqual(preview.after, { pairs, jobs, complete, incomplete: pairs - complete });
  assert.deepEqual(preview.imported, preview.after);
  assert.deepEqual(readFileSync(adaptivePath()), before);
  assert.deepEqual(readdirSync(f.dir), files);
  const result = command(true);
  assert.equal(result.decision, 'restore');
  assert.deepEqual(readFileSync(join(f.dir, result.rollback)), before);
  const file = readAdaptive();
  assert.equal(file.classes.coding.revision, 8);
  assert.deepEqual(file.changes, f.live.changes);
  assert.deepEqual(file.evidence, f.live.evidence);
  assert.equal(f.view().result.separation.complete, complete);
  assert.equal(f.view().trial.id, f.trial.id);
  assert.equal(f.view().trial.ends, f.trial.ends);
  assert.equal(f.view().result.jobs.length, jobs);
  assert.equal(settingsSnapshot().revision, config);
  assert.equal(command(true).decision, 'unchanged');
  assert.deepEqual(readAdaptive(), file);
  assert.equal((await f.dispatch('r_fill', 'fill')).trial, f.trial.id);
});

test('merge keeps coordinates, delayed roots, retry, live feedback and new fills separate', async t => {
  const f = fixture(t, 12, 1, 2);
  const delayed = f.runs.pop();
  f.save();
  const merged = command(true);
  assert.equal(merged.decision, 'merge');
  assert.equal(merged.after.jobs, 27);
  assert.equal(f.view().result.separation.complete, 12);
  assert.equal(f.view().automatic.reason, 'auto');
  f.runs.push(delayed);
  writeState(f.root, f.runs);
  await adaptiveAppended('coding', delayed.attempts[0]);
  assert.equal(f.view().result.separation.complete, 13);
  const trial = readAdaptive().classes.coding.trial;
  assert.deepEqual(trial.pairs[1].cliVersions, ['2.1.353', '2.1.353']);
  assert.deepEqual(trial.pairs[2].cliVersions, ['2.1.348', '2.1.348']);
  assert.equal(trial.started, f.trial.started);
  const root = f.runs[0].run;
  assert.deepEqual(f.view().result.jobs.find(j => j.root === root).origin, { trial: 't_old', pair: 0 });
  await recordEvidence({ run: root, source: 'user', id: 'first-pass', verdict: 'failed', revision: 2 });
  assert.equal(f.view().result.jobs.find(j => j.root === root).verdict, 'failed');
  const retry = await f.dispatch('r_retry', root);
  assert.equal(retry.root, root);
  assert.equal(retry.trial, 't_old');
  const repeated = structuredClone(f.runs[0]);
  repeated.run = 'r_retry';
  repeated.started = new Date().toISOString();
  Object.assign(repeated.attempts[0], { adaptive: retry, cliVersion: '2.1.353', routeIndex: 0, routeKey: f.state.route });
  f.runs.push(repeated);
  writeState(f.root, f.runs);
  await adaptiveAppended('coding', repeated.attempts[0]);
  assert.equal(f.view().result.jobs.find(j => j.root === root).retries, 1);
  assert.equal(readAdaptive().classes.coding.trial.pairs[2].cliVersions[0], '2.1.348');
  const fill = await f.dispatch('r_fill', 'fill');
  assert.deepEqual([fill.trial, fill.pair, fill.slot], ['t_new', 13, 1]);
  const filled = structuredClone(f.runs.at(-2));
  filled.run = 'r_fill';
  filled.origin.taskId = 'fill';
  filled.trial = 't_new';
  Object.assign(filled.attempts[0], { adaptive: fill, effortRequested: fill.level,
    signal: { kind: 'output', tokens: fill.level === 'xhigh' ? 130 : 100 } });
  f.runs.push(filled);
  writeState(f.root, f.runs);
  await adaptiveAppended('coding', filled.attempts[0]);
  assert.equal(command(true).decision, 'unchanged');
  assert.equal(f.view().result.jobs.length, 28);
  assert.equal(f.view().result.separation.complete, 14);
  assert.deepEqual(readAdaptive().classes.coding.trial.pairs[13].cliVersions, ['2.1.348', '2.1.353']);
});

test('unsafe sources and incompatible or missing records never write', t => {
  const f = fixture(t);
  const conflict = () => {
    const before = readFileSync(adaptivePath());
    const files = readdirSync(f.dir);
    command(true, true);
    assert.deepEqual(readFileSync(adaptivePath()), before);
    assert.deepEqual(readdirSync(f.dir), files);
  };
  symlinkSync(f.path, f.path + '-link');
  command(true, true, backup + '-link');
  command(true, true, '../' + backup);
  chmodSync(f.path, 0o644);
  conflict();
  chmodSync(f.path, 0o600);
  for (const [obj, key, value] of [[f.live.changes[0], 'cause', 'stop'], [f.state.cycle, 'excluded', true],
    [f.trial, 'started', new Date(0).toISOString()], [f.trial, 'signalKind', 'thinking'],
    [f.runs[0].attempts[0], 'routeIndex', 1], [f.trial.pairs[0], 'origins', [{}]]]) {
    const old = obj[key];
    obj[key] = value;
    f.save();
    conflict();
    obj[key] = old;
  }
  f.runs.pop();
  f.save();
  conflict();
});

test('overflow refuses the entire merge', t => {
  fixture(t, 41, 2, 60);
  command(true, true);
});

test('concurrent restores publish one revision and one rollback', async t => {
  const f = fixture(t);
  const results = await Promise.all([1, 2].map(() => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args, '--apply']);
    let body = '';
    child.stdout.on('data', chunk => body += chunk);
    child.on('close', code => code ? reject(Error(body)) : resolve(JSON.parse(body).decision));
  })));
  assert.deepEqual(results.sort(), ['restore', 'unchanged']);
  assert.equal(readAdaptive().classes.coding.revision, 8);
  assert.equal(readdirSync(f.dir).filter(n => n.startsWith('adaptive.json.bak-restore-')).length, 1);
});

test('a partial duplicate counts once and disjoint pauses keep the original active deadline', t => {
  const f = fixture(t, 12, 1, 1);
  const first = f.trial.pairs[0];
  const origin = { trial: f.trial.id, pair: 0 };
  f.state.trial.pairs.push({ ...first, origins: [origin, origin] });
  const start = Date.parse(f.trial.started);
  const at = offset => new Date(start + offset * day).toISOString();
  f.trial.capacityPauses = [{ start: at(1), end: at(1.5) }];
  f.trial.ends = at(30.5);
  f.state.trial.capacityPauses = [{ start: at(4.25), end: at(4.5) }];
  f.state.paused = { code: 'decline', at: at(4.75) };
  f.save();
  const result = command(true);
  assert.equal(result.imported.pairs, 11);
  assert.equal(result.after.jobs, 25);
  const state = readAdaptive().classes.coding;
  assert.equal(state.trial.ends, at(30.75));
  assert.deepEqual(state.paused, f.state.paused);
  assert.equal(command(true).decision, 'unchanged');
});

test('a conflicting task, a mismatched successor and an expired trial all fail before publish', t => {
  const f = fixture(t, 12, 1, 1);
  const before = readdirSync(f.dir);
  const pair = f.state.trial.pairs[0];
  const task = pair.tasks[0];
  pair.tasks[0] = f.trial.pairs[0].tasks[0];
  f.save();
  assert.match(command(true, true).reason, /Duplicate/);
  pair.tasks[0] = task;
  f.state.trial.signalKind = 'thinking';
  f.save();
  assert.match(command(true, true).reason, /comparison/);
  f.state.trial.signalKind = 'output';
  f.trial.started = f.state.prior.started = new Date(Date.now() - 31 * day).toISOString();
  f.trial.ends = new Date(Date.now() - day).toISOString();
  f.save();
  assert.match(command(true, true).reason, /Expired/);
  assert.deepEqual(readdirSync(f.dir), before);
});

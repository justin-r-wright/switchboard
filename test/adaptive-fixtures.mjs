// Synthetic Adaptive Thinking fixtures. Every run, verdict and timing here is made up for tests.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { primaryEligibility, primaryKey } from '../dist/adaptive-policy.js';
import { fakeAgySignIn } from './fixtures/agy.mjs';
import { settingsSnapshot } from '../dist/config.js';

export const model = 'gpt-6.2-sol';
export const codexBin = fileURLToPath(new URL('./fake-cli/codex', import.meta.url));
export function facts(capacity = { remaining: 95 }, ordered = ['low', 'medium', 'high', 'xhigh']) {
  return { capacity, catalog: [{ id: model, label: 'Sol', cliVersion: '0.177.4', efforts: ordered,
    comparison: { exactModel: model, ordered, confirmable: true } }] };
}

export const group = 'multica|agent-1|small';
export const trialId = 't_seed';
const dayMs = 24 * 60 * 60 * 1000;

/** A config whose `coding` primary is a direct Codex route. `home` picks the fake Codex mode. */
export function adaptiveConfig({ home = 'adaptive', effort = 'xhigh', backup = false } = {}) {
  const accounts = [{ id: 'codex', provider: 'codex', home, bin: codexBin }];
  const routes = [{ account: 'codex', model, effort }];
  if (backup) {
    accounts.push({ id: 'backup', provider: 'codex', home: 'adaptive-backup', bin: codexBin });
    routes.push({ account: 'backup', model, effort: 'medium' });
  }
  return { version: 1, accounts, classes: [
    { name: 'coding', routes },
    { name: 'review', routes: [{ account: 'codex', model, effort: 'high' }] },
  ] };
}

export function makeCodexHomes(configHome, config) {
  for (const account of config.accounts) mkdirSync(join(configHome, 'switchboard', account.home), { recursive: true });
}

/** Levels the fake Codex was asked for in `cwd`, in order, for one fake home. */
export function requestedEfforts(cwd, home = 'adaptive') {
  const path = join(cwd, 'codex-efforts.jsonl');
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(entry => entry.mode === home).map(entry => entry.effort) : [];
}

export function seededRun({ run, level, saved = 'xhigh', trial, pair, slot, started, seconds = 100,
  agentId = 'agent-1', taskId = run, className = 'coding', attempt = {}, extra = {} }) {
  const ended = new Date(Date.parse(started) + seconds * 1000).toISOString();
  return {
    run, class: className, platform: 'multica', started, ended, outcome: 'ok', origin: { agentId, taskId }, trial,
    attempts: [{
      provider: 'codex', account: 'codex', model, effort: saved, outcome: 'ok', reason: 'ok', started, ended,
      modelRan: model, effortRan: level, modelConfirmed: true, effortConfirmed: true, usageSource: 'final',
      tokens: { input: 1000, output: 200 }, adaptive: { kind: 'trial', level, saved, trial, pair, slot }, ...attempt,
    }],
    ...extra,
  };
}

export const firstPass = (run, verdict, revision = 1, source = 'user') =>
  ({ run, source, id: 'first-pass', revision, verdict, at: new Date().toISOString() });

/**
 * Seeds a trial straight into private state. `verdict(level, pair, slot)` returns a verdict or null.
 * `start` defaults to two days ago so an open trial is still inside its 30 days.
 */
export function buildTrial({
  pairs = 100, saved = 'xhigh', candidate = 'high', seconds = { high: 80, xhigh: 100 }, verdict = () => 'worked',
  closed = true, start = Date.now() - 2 * dayMs, groupOf = () => group, mode = 'experiment', runPatch = () => ({}),
  extraRuns = [], classState = {}, config = adaptiveConfig({ effort: saved }), catalog = facts(), legacy = false,
} = {}) {
  const runs = [];
  const evidence = {};
  const list = [];
  for (let index = 0; index < pairs; index++) {
    const order = index % 2 ? [saved, candidate] : [candidate, saved];
    const ids = [0, 1].map(slot => `r_seed-${index}-${slot}`);
    ids.forEach((run, slot) => {
      const level = order[slot];
      const started = new Date(start + (index * 2 + slot) * 60_000).toISOString();
      runs.push(seededRun({ run, level, saved, trial: trialId, pair: index, slot, started, seconds: seconds[level], ...runPatch(level, index, slot) }));
      const value = verdict(level, index, slot);
      if (value) evidence[`${run}|user|first-pass`] = firstPass(run, value);
    });
    list.push({ group: groupOf(index), order, runs: ids, tasks: ids.map(id => `multica:${id}`) });
  }
  const trial = {
    id: trialId, started: new Date(start).toISOString(), ends: new Date(start + 30 * dayMs).toISOString(),
    saved, candidate, model, pairs: list,
    ...(!legacy && { provider: 'codex', catalogRevision: primaryEligibility(config, config.classes[0], catalog).catalogRevision }),
    ...(closed ? { closed: { at: new Date(start + 2 * dayMs).toISOString(), reason: 'pairs' } } : {}),
  };
  const state = { mode, revision: 1, route: legacy ? JSON.stringify(['codex', 'codex', model, saved]) : primaryKey(config, config.classes[0]), trial, ...classState };
  const file = { version: legacy ? 1 : 2, classes: { coding: state }, evidence };
  return { runs: [...runs, ...extraRuns], file, trial };
}

export function seedTrial(stateHome, options) {
  const built = buildTrial({ config: settingsSnapshot({ readOnly: true }).config, ...options });
  writeState(stateHome, built.runs, built.file);
  return built;
}

export function writeState(stateHome, runs, file) {
  const dir = join(stateHome, 'switchboard');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'runs.jsonl'), runs.map(run => JSON.stringify(run) + '\n').join(''), { mode: 0o600 });
  if (file) writeFileSync(join(dir, 'adaptive.json'), JSON.stringify(file), { mode: 0o600 });
}

/**
 * Observational history for `coding`: `count[level]` finished primary runs per level, outside any trial.
 * `verdict(level, index)` returns a verdict or null; `patch(level, index)` adjusts one run.
 */
export function buildHistory({
  count = { high: 100, xhigh: 100 }, seconds = { high: 80, xhigh: 100 }, verdict = () => 'worked', patch = () => ({}),
  start = Date.now() - 3 * dayMs, prefix = 'r_hist',
} = {}) {
  const runs = [];
  const evidence = {};
  for (const level of Object.keys(count)) {
    for (let index = 0; index < count[level]; index++) {
      const run = `${prefix}-${level}-${index}`;
      const started = new Date(start + (index * 2 + (level === 'high' ? 0 : 1)) * 60_000).toISOString();
      const { attempt = {}, extra = {}, ...rest } = patch(level, index);
      runs.push(seededRun({ run, level, started, seconds: seconds[level], ...rest,
        attempt: { adaptive: undefined, ...attempt }, extra: { size: 'small', ...extra } }));
      const value = verdict(level, index);
      if (value) evidence[`${run}|user|first-pass`] = firstPass(run, value);
    }
  }
  return { runs, evidence };
}

export function allClassesConfig() {
  const config = adaptiveConfig({ home: 'adaptive-full' });
  const fake = (id, provider, home) => ({ id, provider, home, bin: fileURLToPath(
    new URL('./fake-cli/' + (provider === 'opencode-go' ? 'opencode' : provider), import.meta.url)) });
  config.accounts.push(fake('one', 'claude', 'usage-demo'), fake('two', 'claude', 'usage-soon'),
    fake('go', 'opencode-go', 'go'), fake('google', 'agy', 'google'));
  config.groups = [{ name: 'pair', accounts: ['one', 'two'], mode: 'auto' }];
  const codex = effort => ({ account: 'codex', model, effort });
  const claude = effort => ({ group: 'pair', model: 'haiku', effort });
  const go = { account: 'go', model: 'opencode-go/example', effort: 'max' };
  const primaries = [
    ...['medium', 'max', 'high', 'high', 'high', 'xhigh', 'xhigh', 'persistent'].map(codex),
    ...['high', 'high', 'high', 'xhigh'].map(claude), go, go,
    { account: 'google', model: 'gemini', effort: 'xhigh' },
  ];
  config.classes = primaries.map((primary, index) => ({ name: 'sample-' + index,
    routes: index === 12 ? [primary] : [primary, index < 8 ? claude('high') : codex('high')] }));
  return config;
}

// Only the synthetic CLI can opt into the unproven Claude stream contract in tests.
export function confirmingClaude(adapters) {
  const original = adapters.claude;
  const fake = fileURLToPath(new URL('./fake-cli/claude', import.meta.url));
  const confirm = (account, entry) => {
    if (account.bin === fake && entry.comparison) entry.comparison.confirmable = true;
    return entry;
  };
  adapters.claude = {
    ...original,
    async listModels(account) { return (await original.listModels(account)).map(entry => confirm(account, entry)); },
    async preflight(account, route, job) { return confirm(account, await original.preflight(account, route, job)); },
  };
  return () => { adapters.claude = original; };
}

// Only the fake CLI supplies synthetic root reports. Never infer confirmation from the request or lookup.
export function confirmingAgy(adapters) {
  const original = adapters.agy;
  const fake = fileURLToPath(new URL('./fake-cli/agy', import.meta.url));
  const confirm = (account, entry) => {
    if (account.bin === fake && entry.comparison) entry.comparison.confirmable = true;
    return entry;
  };
  adapters.agy = {
    ...original,
    async listModels(account) { return (await original.listModels(account)).map(entry => confirm(account, entry)); },
    async preflight(account, route, job) { return confirm(account, await original.preflight(account, route, job)); },
    async run(account, ...args) {
      assertFake(account);
      const result = await original.run(account, ...args);
      if (result.outcome !== 'ok') return result;
      const reports = JSON.parse(readFileSync(join(account.home, 'agy-reports.json'), 'utf8')).filter(r => !r.child);
      const agreed = key => reports.length && reports.every(r => r[key] === reports[0][key]) ? reports[0][key] : undefined;
      const modelRan = agreed('model');
      const effortRan = agreed('effort');
      return { ...result, modelRan, effortRan, modelConfirmed: !!modelRan, effortConfirmed: !!effortRan };
    },
  };
  function assertFake(account) {
    if (account.bin !== fake) throw new Error('Expected the fake agy CLI');
  }
  return () => { adapters.agy = original; };
}

export function requestedTrial({ high = () => 120, low = 100, ...options } = {}) {
  const built = buildTrial(options);
  const { trial, runs } = built;
  Object.assign(trial, { basis: 'requested', provider: 'claude', model: 'claude-example', versions: ['2.1.348'],
    higher: 'xhigh' });
  for (const run of runs) {
    const first = run.attempts[0];
    const { level, pair } = first.adaptive;
    first.adaptive.basis = 'requested';
    Object.assign(first, { provider: trial.provider, model: trial.model, modelRan: trial.model, account: 'example',
      effortConfirmed: false, effortRan: undefined, effortRequested: level, cliVersion: trial.versions[0],
      signal: { kind: 'output', tokens: level === trial.higher ? high(pair) : low } });
  }
  return built;
}

// Healthy variant of the 7/8 profile. Keep class names generic, including the persistent control.
export function requestedProfile(configHome) {
  const config = allClassesConfig();
  makeCodexHomes(configHome, config);
  const home = account => join(configHome, 'switchboard', account.home);
  for (const account of config.accounts.filter(a => a.provider === 'claude')) {
    writeFileSync(join(home(account), 'adaptive.json'), JSON.stringify({
      model: 'claude-opus-example', efforts: ['medium', 'high', 'xhigh'], init: null,
    }));
  }
  for (const cls of config.classes) for (const route of cls.routes) if (route.group) route.model = 'opus';
  const google = config.accounts.find(a => a.provider === 'agy');
  google.riskAccepted = true;
  fakeAgySignIn(home(google));
  config.classes[14].routes[0].model = 'gemini-test';
  writeFileSync(join(home(google), 'adaptive.json'), JSON.stringify({
    effort: { adjustable: true, available: ['high', 'xhigh'] }, turnUsage: { thinking_tokens: 7 },
  }));
  return config;
}

// The group expands into two attempts but occupies one position in the saved class.
export function operatorConfig({ reverse = false } = {}) {
  const config = adaptiveConfig({ home: reverse ? 'adaptive-preflight-cap' : 'adaptive', effort: 'high' });
  const bin = fileURLToPath(new URL('./fake-cli/claude', import.meta.url));
  const members = ['first', 'second'];
  config.accounts.push(...members.map(id => ({ id, provider: 'claude', home: id, bin })));
  config.groups = [{ name: 'team', mode: 'auto', accounts: members }];
  config.classes.length = 1;
  const routes = config.classes[0].routes;
  routes.unshift({ group: 'team', model: 'opus', effort: 'high' });
  if (reverse) routes.reverse();
  return config;
}

export function operatorFacts(snapshot, cls, index) {
  if (!cls.routes[index].group) return facts();
  const ordered = ['medium', 'high', 'xhigh'];
  return { members: [1, 2].map(() => ({ capacity: { remaining: 90 }, catalog: [
    { id: 'opus', efforts: ordered, cliVersion: '2.1.348',
      comparison: { ordered, exactModel: 'claude-opus-example', confirmable: false } },
  ] })) };
}

export function setupOpus(configHome, patch = {}) {
  for (const id of ['first', 'second']) {
    writeFileSync(join(configHome, 'switchboard', id, 'cli-version'), '2.1.348');
    writeFileSync(join(configHome, 'switchboard', id, 'adaptive.json'), JSON.stringify({
      model: 'claude-opus-example', efforts: ['medium', 'high', 'xhigh'], init: null, ...patch,
    }));
  }
}

// Complete the reservations of a real dispatch with distinct synthetic roots per trial.
export function fillComparison(state, { pairs = 100, savings = 20, wins = pairs, verdict } = {}) {
  const { trial } = state;
  const { saved, candidate, id } = trial;
  const built = buildTrial({ saved, candidate, pairs, closed: false, verdict,
    start: Date.parse(trial.started), seconds: { [saved]: 100, [candidate]: 100 - savings } });
  const evidence = {};
  for (const run of built.runs) {
    const a = run.attempts[0];
    const { level, pair, slot } = a.adaptive;
    run.run = 'r_' + id.slice(2) + '-' + pair + '-' + slot;
    run.trial = a.adaptive.trial = id;
    built.trial.pairs[pair].runs[slot] = run.run;
    built.trial.pairs[pair].tasks[slot] = 'multica:' + run.run;
    run.origin.taskId = run.run;
    Object.assign(a, { routeKey: state.route, routeIndex: 0, model: trial.model, modelRan: trial.model, provider: trial.provider });
    if (trial.basis === 'requested') {
      a.adaptive.basis = 'requested';
      Object.assign(a, { effortConfirmed: false, effortRan: undefined, effortRequested: level, cliVersion: trial.versions[0],
        signal: { kind: 'output', tokens: level !== trial.higher ? 100 : pair < pairs - wins ? 90 : 130 } });
    }
    const value = verdict ? verdict(level, pair, slot) : 'worked';
    if (value) evidence[run.run + '|user|first-pass'] = firstPass(run.run, value);
  }
  trial.pairs = built.trial.pairs;
  return { evidence, runs: built.runs };
}

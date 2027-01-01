// Wording for paused trials in Classes, Analytics and the All classes sheet: what is in the way and when the trial resumes.
// The built settings server supplies each class. The test then sets the pause it needs on the response.
// Install Playwright separately, then run: node test/browser/adaptive-paused.mjs
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'switchboard-adaptive-browser-'));
const configHome = join(root, 'config');
const stateHome = join(root, 'state');
mkdirSync(join(root, 'home'));
Object.assign(process.env, { HOME: join(root, 'home'), XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: stateHome, XDG_CACHE_HOME: join(root, 'cache') });
for (const name of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) delete process.env[name];

const { saveConfig } = await import('../../dist/config.js');
const { primaryKey } = await import('../../dist/adaptive-policy.js');
const { uiAccess } = await import('../../dist/ui/access.js');
const { createUiServer } = await import('../../dist/ui/server.js');
const { uiHeaders } = await import('../ui-access.mjs');
const { adaptiveConfig, buildTrial, makeCodexHomes, model, writeState } = await import('../adaptive-fixtures.mjs');
const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');

const hour = 3600000;
const day = 24 * hour;
const pacific = options => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', ...options });
// The page clock stays at the last noon in Pacific time, so each expected time is fixed.
let noon = Math.floor(Date.now() / hour) * hour;
while (pacific({ hour: 'numeric' }).format(noon) !== '12\u202fPM' && pacific({ hour: 'numeric' }).format(noon) !== '12 PM') noon -= hour;
const at = hours => new Date(noon + hours * hour).toISOString();
const tomorrow = pacific({ weekday: 'short' }).format(noon + day);

// ---------- States ----------

const long = 'claude-research-and-engineering-account-02';
const old = 'claude-opus-example';
const version = { reportedVersion: '2.1.352', previousVersion: '2.1.348' };
const group = { provider: 'group', trial: { provider: 'claude', basis: 'requested', versions: ['2.1.348', '2.1.348'], higher: 'high', model: old },
  check: { provider: 'claude', member: 2, basis: 'requested', exactModel: old } };
const google = { provider: 'agy', trial: { provider: 'agy', basis: 'requested', versions: ['1.4.0'], higher: 'high', model: 'gemini-test' },
  check: { provider: 'agy', basis: 'requested' } };
const failed = (code, retry, account = long) => ({ account, status: 'failed', code, ...(code === 'timeout' && { timeoutSeconds: 30 }), ...(retry && { retryAt: at(retry) }) });
/** `check` patches eligibility. No `reason` means checks pass. */
const state = (code, check = {}, extra = {}, base = {}) => ({ code, ...base, ...extra, check: { ...base.check, ...check } });

const checks = 'The trial resumes by itself once checks pass.';
const limited = 'The trial resumed 3 times in 24 hours. Switchboard tries again at 5:00\u00a0PM.';
const newTrial = 'To compare again, choose Stop & revert. Then start a new trial.';
const dropped = 'Medium fell 10 points behind after 10 evaluations each';
const setting = `a local setting on ${long} can change Claude Code’s level: CLAUDE_CODE_EFFORT_LEVEL.`;
const timeout = 'Paused. Couldn’t check models because Claude Code didn’t list models within 30 seconds.';
const low = { reason: 'low_capacity', remaining: 12 };
const override = { reason: 'override', setting: 'CLAUDE_CODE_EFFORT_LEVEL' };
const catalog = (...list) => ({ reason: 'failed', checks: list });
const after = { resumeAfter: at(5) };
const blocked = resumeBlocked => ({ resumeBlocked });

// name: [state, short text, full text]. Experiment only where `experiment` is set: Automatic starts another trial by itself.
const single = {
  // 1. Results dropped
  dropped: [state('unsupported', {}, blocked('decline')), dropped, `Paused because ${dropped}. High runs next.`],
  'dropped-failing': [state('unsupported', { reason: 'unconfirmed' }, blocked('decline')), dropped, `Paused because ${dropped}. High runs next.`],
  // 2. Checking
  checking: [state('unsupported', { reason: 'unchecked' }), 'Checking models…', 'Paused · Checking models… High runs next.'],
  // 3. Needs a new trial
  model: [state('unsupported', { exactModel: 'claude-opus-next' }, { ...blocked('model'), experiment: true }, group), 'Model changed · needs a new trial',
    `Paused because the model changed from ${old} to claude-opus-next. ${newTrial}`],
  'model-low': [state('unsupported', { ...low, exactModel: 'claude-opus-next' }, { ...blocked('model'), experiment: true }, group), 'Model changed · needs a new trial',
    `Paused because the model changed from ${old} to claude-opus-next. ${newTrial}`],
  removed: [state('unsupported', { orders: [['low', 'high', 'xhigh']] }, { ...blocked('levels'), experiment: true }), 'Medium no longer listed · needs a new trial',
    `Paused because ${model} no longer lists Medium. ${newTrial}`],
  'removed-member': [state('unsupported', { orders: [['medium', 'high'], ['high', 'xhigh']] }, { ...blocked('levels'), experiment: true }, group),
    'Medium no longer listed · needs a new trial', `Paused because opus no longer lists Medium on ${long}. ${newTrial}`],
  added: [state('unsupported', { orders: [['low', 'medium', 'plus', 'high']] }, { ...blocked('levels'), experiment: true }), 'Level list changed · needs a new trial',
    `Paused because ${model}’s level list changed. ${newTrial}`],
  // 4. Usage too low
  low: [state('unsupported', low), 'Codex 12% left · resumes after it’s above 20%', 'Paused · Codex 12% left · resumes after it’s above 20%. High runs next.'],
  'low-limit': [state('unsupported', { ...low, resetAt: at(2) }, after), 'Codex 12% left · tries again at 5:00\u00a0PM', 'Paused · Codex 12% left · tries again at 5:00\u00a0PM. High runs next.'],
  'low-unknown-reset': [state('unsupported', low, after), 'Codex 12% left · resumes after it’s above 20%', 'Paused · Codex 12% left · resumes after it’s above 20%. High runs next.'],
  'usage-unknown': [state('unsupported', { reason: 'unknown_capacity' }), 'Codex usage unknown · resumes after it’s above 20%',
    'Paused · Codex usage unknown · resumes after it’s above 20%. High runs next.'],
  // 5. A check fails
  unconfirmed: [state('unsupported', { reason: 'unconfirmed' }), 'Codex can’t confirm levels · resumes once checks pass',
    `Paused because Codex isn’t confirming which model and level ran. ${checks}`],
  'unconfirmed-limit': [state('unsupported', { reason: 'unconfirmed' }, { resumeAfter: at(20) }), `Codex can’t confirm levels · tries again ${tomorrow} at 8:00\u00a0AM`,
    `Paused because Codex isn’t confirming which model and level ran. The trial resumed 3 times in 24 hours. Switchboard tries again ${tomorrow} at 8:00\u00a0AM.`],
  go: [state('unsupported', { provider: 'opencode-go', reason: 'opencode-go' }, { provider: 'opencode-go', trial: { provider: 'opencode-go' } }),
    'OpenCode Go can’t confirm levels · resumes once checks pass', `Paused because OpenCode Go isn’t confirming which level ran. ${checks}`],
  unreadable: [state('version_unknown', { reason: 'version_unknown' }, {}, group), `Version unknown on ${long} · resumes once checks pass`,
    `Paused because Switchboard couldn’t read the Claude Code version on ${long}. ${checks}`],
  setting: [state('override', override, {}, group), 'Local setting can change level · resumes once it’s removed',
    `Paused because ${setting} Remove it and the trial resumes by itself.`],
  'setting-limit': [state('override', override, after, group), 'Local setting can change level · tries again at 5:00\u00a0PM', `Paused because ${setting} Remove it. ${limited}`],
  unlisted: [state('unsupported', { reason: 'unsupported' }), `${model} doesn’t list High · resumes once checks pass`,
    `Paused because Codex’s model list doesn’t include High for ${model}. ${checks}`],
  alone: [state('unsupported', { reason: 'singleton' }), `No level next to High · resumes once checks pass`, `Paused because ${model} offers no level next to High. ${checks}`],
  'group-models': [state('unsupported', { reason: 'group_models' }, {}, group), 'Group models don’t match · resumes once checks pass',
    `Paused because this group’s accounts don’t all run opus. ${checks}`],
  'group-levels': [state('unsupported', { reason: 'group_levels' }, {}, group), 'Group levels don’t match · resumes once checks pass',
    `Paused because this group’s accounts don’t share a level next to High. ${checks}`],
  timeout: [state('unsupported', catalog(failed('timeout', .2)), {}, group), 'Claude Code timed out · resumes once checks pass',
    `${timeout} Switchboard tries again at 12:12\u00a0PM. ${checks}`],
  'timeout-limit': [state('unsupported', catalog(failed('timeout', .2)), after, group), 'Claude Code timed out · tries again at 5:00\u00a0PM', `${timeout} ${limited}`],
  'timeout-later': [state('unsupported', catalog(failed('timeout', 6)), after, group), 'Claude Code timed out · resumes once checks pass',
    `${timeout} Switchboard tries again at 6:00\u00a0PM. ${checks}`],
  'signed-out': [state('unsupported', catalog(failed('signed_out', .2)), {}, group), 'Sign in · resumes once checks pass',
    `Paused. Sign in to ${long} from Terminal. Switchboard checks again at 12:12\u00a0PM. The trial resumes by itself when checks pass.`],
  'signed-out-no-retry': [state('unsupported', catalog(failed('signed_out')), {}, group), 'Sign in · resumes once checks pass',
    `Paused. Sign in to ${long} from Terminal. The trial resumes by itself when checks pass.`],
  'signed-out-both': [state('unsupported', catalog(failed('signed_out', .2, 'claude-main'), failed('signed_out', .2)), {}, group), 'Sign in · resumes once checks pass',
    `Paused. Sign in to claude-main and ${long} from Terminal. Switchboard checks again at 12:12\u00a0PM. The trial resumes by itself when checks pass.`],
  'signed-out-mixed': [state('unsupported', catalog(failed('signed_out', .1, 'claude-main'), failed('timeout', .3)), {}, group), 'Sign in · Claude Code timed out · resumes once checks pass',
    `Paused. Sign in to claude-main from Terminal. ${timeout.slice(8)} Switchboard checks again at 12:18\u00a0PM. The trial resumes by itself when checks pass.`],
  'signed-out-limit': [state('unsupported', catalog(failed('signed_out', .2)), after, group), 'Sign in · tries again at 5:00\u00a0PM',
    `Paused. Sign in to ${long} from Terminal. ${limited}`],
  // 6. Limit reached
  limit: [state('unsupported', {}, after), 'Resumed 3 times in 24 hours · tries again at 5:00\u00a0PM', `Paused because Switchboard couldn’t confirm both levels. ${limited}`],
  // 7. Checks pass
  passing: [state('unsupported'), 'Checks pass · resumes at the next check',
    'Paused because Switchboard couldn’t confirm both levels. Checks pass now, so the trial resumes at the next check.'],
  updated: [state('version_changed', {}, { paused: version }, group), 'Checks pass · resumes at the next check',
    `Paused because Claude Code on ${long} updated to 2.1.352 during the trial. Checks pass now, so the trial resumes at the next check.`],
  'read-again': [state('version_unknown', {}, {}, group), 'Checks pass · resumes at the next check',
    `Paused because Switchboard couldn’t read the Claude Code version on ${long}. Checks pass now, so the trial resumes at the next check.`],
  'setting-removed': [state('override', {}, {}, group), 'Checks pass · resumes at the next check',
    `Paused because a local setting on ${long} could change Claude Code’s level. Checks pass now, so the trial resumes at the next check.`],
  // Antigravity resumes only at a job
  'google-passing': [state('version_changed', {}, { paused: { reportedVersion: '1.4.1' } }, google), 'Checks pass · resumes at the next job',
    'Paused because Antigravity updated to 1.4.1 during the trial. Checks pass now, so the trial resumes at the next job.'],
  'google-limit': [state('unsupported', {}, after, google), 'Resumed 3 times in 24 hours · tries again at the first job after 5:00\u00a0PM',
    'Paused because Switchboard couldn’t confirm both levels. The trial resumed 3 times in 24 hours. Switchboard tries again at the first job after 5:00\u00a0PM.'],
  'google-failing': [state('version_unknown', { reason: 'version_unknown' }, {}, google), 'Antigravity version unknown · resumes at the first job after checks pass',
    'Paused because Switchboard couldn’t read Antigravity’s version. The trial resumes at the first job after checks pass.'],
  'google-settings': [state('unsupported', { reason: 'agy', provider: undefined }, {}, google), 'Review Antigravity settings · resumes at the first job after checks pass',
    'Paused. Review Antigravity settings so checks can pass. The trial resumes at the first job after checks pass.'],
};
// Pauses that keep today’s sentences. In Automatic the list shows the pair, as today.
const unchanged = {
  judged: [state('mismatch'), 'Codex didn’t confirm the assigned model and level',
    'Paused because Codex didn’t confirm the assigned model and level. That job doesn’t count. High runs next.'],
  usage: [state('low_capacity', low), 'Codex 12% left · resumes after it’s above 20%', 'Paused · Codex 12% left · resumes after it’s above 20%. High runs next.'],
};
const usagePause = (remaining, reason) => state('low_capacity', { remaining, reason });
// Classes with several routes: [each route’s state, list text]. `null` is a healthy route.
const several = {
  'r-when': [['unconfirmed', null], 'Route 1 paused · resumes once checks pass'],
  'r-sign-in': [[null, 'signed-out'], 'Route 2 paused · Sign in'],
  'r-setting': [['setting', null], 'Route 1 paused · Local setting can change level'],
  'r-google-settings': [['google-settings', null], 'Route 1 paused · Review Antigravity settings'],
  'r-limit': [['limit', null], 'Route 1 paused · tries again at 5:00\u00a0PM'],
  'r-passing': [['passing', null], 'Route 1 paused · resumes at the next check'],
  'r-checking': [['checking', null], 'Route 1 paused · Checking models…'],
  'r-low': [['low', null], 'Route 1 paused · Codex 12% left'],
  'r-dropped': [['dropped', null], 'Route 1 paused'],
  'r-judged': [['judged', null], 'Route 1 paused'],
  'r-usage': [['usage', null], 'Route 1 paused · Codex 12% left'],
  'r-usage-unknown': [[usagePause(undefined, 'unknown_capacity'), null], 'Route 1 paused · Codex usage unknown'],
  'r-usage-back': [[usagePause(64), null], 'Route 1 paused'],
  'r-two': [['unconfirmed', 'signed-out', null], '2 of 3 routes paused'],
  'r-healthy': [[null, null], '2 routes'],
  // A paused winner isn't running, so the list doesn't count it as applied.
  'r-winner': [[state('unsupported', {}, { applied: 'medium', pinned: ['high', 'medium'] }), null], 'Route 1 paused · resumes at the next check'],
  'r-model': [['model', null], 'Route 1 paused · needs a new trial',
    `Paused because the model changed from ${old} to claude-opus-next. To compare again, choose Stop & revert. This turns off Adaptive Thinking for both routes. Then start a new trial.`],
  'r-removed': [['removed', null, null], 'Route 1 paused · needs a new trial',
    `Paused because ${model} no longer lists Medium. To compare again, choose Stop & revert. This turns off Adaptive Thinking for all 3 routes. Then start a new trial.`],
};
const known = { ...single, ...unchanged };
const stateOf = entry => typeof entry === 'string' ? known[entry][0] : entry;

// ---------- Page ----------

function patch(view, value, pausedAt) {
  if (!value) return void delete view.paused;
  const { check } = value;
  const ok = !check.reason;
  view.eligibility = { provider: 'codex', exactModel: model, basis: 'confirmed', ordered: ['low', 'medium', 'high', 'xhigh'], neighbours: ['medium', 'xhigh'],
    orders: [['low', 'medium', 'high', 'xhigh']], remaining: ok ? 64 : undefined, ...check, ok };
  Object.assign(view, { paused: { code: value.code, at: pausedAt, member: check.member, ...value.paused }, next: 'high', candidate: 'medium',
    provider: value.provider ?? view.provider, resumeAfter: value.resumeAfter, resumeBlocked: value.resumeBlocked });
  if (view.automatic) Object.assign(view.automatic, { state: 'paused', reason: value.code, pair: ['high', 'medium'] });
  if (view.automatic && value.pinned) view.automatic.pinned = value.pinned;
  if ('modes' in view && view.trial === undefined && value.applied) view.applied = value.applied;
  if ('modes' in view && view.trial === undefined) view.basis = value.trial?.basis;
  if (!view.trial) return;
  Object.assign(view.trial, value.trial, { pausedMs: 3 * day });
  view.resume = { allowed: ok && !value.resumeBlocked, remaining: check.remaining };
  if (value.resumeBlocked === 'decline') view.result = { ...view.result, decline: true };
}

test('Paused trials say what is in the way and when they resume', async t => {
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const browser = await chromium.launch({ executablePath: process.env.SWITCHBOARD_BROWSER_EXECUTABLE || undefined });
  t.after(() => browser.close());
  const secret = 'f'.repeat(64);
  const { server } = createUiServer({ secret, latest: async () => undefined });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(url, uiAccess(secret).connectKey);
  const errors = [];

  for (const automatic of [false, true]) await t.test(automatic ? 'Automatic' : 'Experiment', async t => {
    const offered = entries => Object.entries(entries).filter(([, [value]]) =>
      !automatic || ![value].flat().some(entry => entry && stateOf(entry).experiment));
    const alone = [...offered(single), ...offered(unchanged)];
    const mixed = offered(several);
    const names = [...alone, ...mixed].map(([name]) => name);
    const statesOf = name => (several[name]?.[0] ?? [name]).map(entry => entry && stateOf(entry));

    const config = adaptiveConfig({ effort: 'high' });
    for (const id of ['claude-main', long]) config.accounts.push({ id, provider: 'claude', home: id.slice(0, 20), bin: fileURLToPath(new URL('../fake-cli/claude', import.meta.url)) });
    config.groups = [{ name: 'team', accounts: ['claude-main', long], mode: 'auto' }];
    config.classes = names.map(name => ({ name, routes: statesOf(name).map((value, index) => value?.provider === 'group' ? { group: 'team', model: 'opus', effort: 'high' }
      : index ? { account: 'claude-main', model: index === 1 ? 'opus' : 'haiku', effort: 'high' } : { account: 'codex', model, effort: 'high' }) }));
    saveConfig(config);
    makeCodexHomes(configHome, config);
    const pausedAt = new Date(noon - 3 * day).toISOString();
    const classes = {};
    const runs = [];
    for (const cls of config.classes) {
      const built = buildTrial({ pairs: 2, closed: false, saved: 'high', candidate: 'medium', seconds: { high: 100, medium: 80 }, config: adaptiveConfig({ effort: 'high' }), start: noon - 20 * day });
      const own = id => id + '-' + cls.name;
      built.trial.id = own(built.trial.id);
      for (const pair of built.trial.pairs) Object.assign(pair, { runs: pair.runs.map(own), tasks: pair.tasks.map(own) });
      for (const run of built.runs) {
        Object.assign(run, { run: own(run.run), class: cls.name, trial: built.trial.id });
        run.attempts[0].adaptive.trial = built.trial.id;
        runs.push(run);
      }
      classes[cls.name] = { mode: 'experiment', revision: 1, route: primaryKey(config, cls), trial: built.trial, source: { kind: automatic ? 'follows' : 'custom' },
        ...(automatic ? { cycle: { attempts: [] } } : { configuredMode: 'experiment' }), paused: { code: 'unsupported', at: pausedAt } };
    }
    const resumed = (days, extra) => ({ class: names[0], routeIndex: 0, reason: 'resumed', at: new Date(noon - days * day).toISOString(), provider: 'codex', saved: 'high', level: 'medium', ...extra });
    writeState(stateHome, runs, { version: 2, mode: automatic ? 'automatic' : 'off', classes, evidence: {},
      changes: [resumed(1, { remaining: 64, cause: 'check' }), resumed(4, { remaining: 95 })] });

    const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
    t.after(() => context.close());
    const [cookie, value] = headers.Cookie.split('=');
    await context.addCookies([{ name: cookie, value, url }]);
    await context.addInitScript(proof => { if (location.hostname === '127.0.0.1') localStorage.setItem('switchboard-browser-proof', proof); }, headers['Switchboard-Browser-Proof']);
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on('pageerror', error => errors.push(error.message));
    await page.clock.setFixedTime(noon);
    const patched = (json, name) => {
      const states = statesOf(name);
      json.routes.forEach((view, index) => patch(view, states[index], pausedAt));
      patch(json, states[0], pausedAt);
    };
    await page.route('**/api/adaptive?class=*', async route => {
      const response = await route.fetch();
      const json = await response.json();
      patched(json, new URL(route.request().url()).searchParams.get('class'));
      await route.fulfill({ response, json });
    });
    await page.route('**/api/adaptive/availability', async route => {
      const response = await route.fetch();
      const json = await response.json();
      for (const item of json.classes) patched(item, item.class);
      await route.fulfill({ response, json });
    });
    await page.goto(url);
    const row = name => page.locator('#availability-' + names.indexOf(name));
    await row(names[0]).locator('.chip').waitFor({ state: 'attached' });
    const list = async () => {
      await page.locator('#tab-classes').click();
      const back = page.locator('#back-classes');
      if (await back.isVisible()) await back.click();
    };
    const pick = async name => {
      await list();
      await page.locator('#class-select-' + names.indexOf(name)).click();
      await page.locator('#adaptive-panel .adp-trio').first().waitFor();
    };
    const times = text => text.match(/\d+:\d\d/g)?.length ?? 0;
    const chip = async name => await row(name).locator('.chip').first().getAttribute('class');

    for (const [name, [state, short, full]] of alone) await t.test(name, async () => {
      const check = name in single;
      await list();
      const line = await row(name).textContent();
      if (check) assert.ok(line.endsWith('Paused · ' + short), line);
      else assert.ok(line.endsWith(automatic ? 'Paused · Medium vs High' : short), line);
      assert.equal(line.split('Paused').length, check || automatic ? 2 : 1, line);
      assert.match(await chip(name), /warn/);
      await pick(name);
      const panel = page.locator('#adaptive-panel');
      await panel.getByText(full, { exact: true }).waitFor();
      assert.equal(await panel.locator('#adaptive-reason').textContent(), full);
      if (automatic) assert.equal(await panel.locator('#adaptive-report').textContent(), short);
      const allowed = !state.check.reason && !state.resumeBlocked;
      for (const [where, prefix] of [[panel, 'adaptive'], [page.locator('#adaptive-results'), 'adaptive-results']]) {
        if (prefix === 'adaptive-results') {
          await page.locator('#tab-analytics').click();
          await page.locator('#adaptive-class').selectOption(name);
          await where.getByText(full, { exact: true }).waitFor();
          await where.getByText('30 days of active time · 3d paused, not counted · Ends by day 60', { exact: true }).waitFor();
        }
        const resume = where.locator(`#${prefix}-resume`);
        assert.equal(await resume.isEnabled(), allowed);
        assert.match(await resume.getAttribute('aria-describedby'), new RegExp(`^${prefix}-reason`));
        if (!check) continue;
        assert.equal(await resume.getAttribute('aria-describedby'), prefix + '-reason');
        assert.equal(await where.locator(`#${prefix}-resume-help`).count(), 0);
        assert.equal(await where.getByText('High runs until checks pass').count(), 0);
        assert.equal(await where.getByText(full, { exact: true }).count(), 1, 'the full reason shows once');
      }
      if (check) {
        assert.ok(times(short) <= 1 && times(full) <= 1);
        assert.doesNotMatch(short + full, /then Resume|Resume once|no longer supports both/);
      }
    });

    for (const [name, [, text, full]] of mixed) await t.test(name, async () => {
      const paused = statesOf(name).some(Boolean);
      await list();
      const line = await row(name).textContent();
      assert.ok(line.endsWith(text), line);
      assert.match(await chip(name), paused ? /warn/ : /acc/);
      if (!full) return;
      await pick(name);
      await page.locator('#adaptive-panel').getByText(full, { exact: true }).waitFor();
    });

    for (const target of ['Experiment', 'Automatic']) await t.test(`All classes sheet for ${target}`, async () => {
      await list();
      await page.locator('#all' + target).click();
      const sheet = page.locator('dialog[open]');
      await sheet.locator('.review-route .cause').first().waitFor();
      // Custom classes start unticked, and only ticked classes show their routes.
      for (const box of await sheet.locator('.review-class .include input').all()) await box.check();
      const line = name => sheet.locator(`.review-class:has([aria-label="Include ${name}"]) .review-route .cause`).first().textContent();
      for (const [name, [state, short]] of alone) {
        const check = name in single;
        const expected = target === 'Experiment' ? 'Paused · ' + (check || !automatic ? short : 'Medium vs High')
          // Automatic replaces a trial whose model or levels changed, so it never asks for a new one.
          : check && !['model', 'levels'].includes(state.resumeBlocked) ? 'Paused · ' + short
          : { 'model-low': `Paused · ${long} has 12% left`, usage: 'Paused · Codex has 12% left' }[name] ?? 'Paused';
        assert.equal(await line(name), expected, name);
      }
      if (target === 'Automatic') assert.equal(await line('r-winner'),
        'Paused · Winner · Medium · ' + (automatic ? 'Pinned to Medium vs High · ' : '') + 'Checks pass · resumes at the next check');
      const shown = await sheet.locator('.review-route .cause').allTextContents();
      assert.ok(shown.every(text => text.split('Paused').length <= 2), 'never doubled');
      for (const width of [320, 1280]) {
        await page.setViewportSize({ width, height: 960 });
        assert.deepEqual(await breaks(page, 'dialog[open]'), [], `sheet ${width}`);
      }
      if (process.env.SWITCHBOARD_BROWSER_SCREENSHOTS) await sheet.screenshot({ animations: 'disabled',
        path: join(process.env.SWITCHBOARD_BROWSER_SCREENSHOTS, `paused-sheet-${automatic ? 'automatic' : 'experiment'}-to-${target.toLowerCase()}.png`) });
      await page.keyboard.press('Escape');
      await sheet.waitFor({ state: 'hidden' });
    });

    await t.test('History', async () => {
      await page.locator('#tab-analytics').click();
      await page.locator('#adaptive-class').selectOption(names[0]);
      const events = page.locator('#adaptive-results .event');
      await events.first().waitFor();
      const text = (await events.allTextContents()).join('\n');
      assert.match(text, /Resumed automatically: checks passed again/);
      assert.match(text, /Resumed automatically: Codex back to 95%/);
      assert.doesNotMatch(text, /back to 64%/);
    });

    // Long account names and messages at every supported width. A fixed set keeps this quick.
    await t.test('nothing overflows or breaks mid-word', async () => {
      for (const width of [320, 640, 768, 1024, 1440]) for (const colorScheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme });
        await page.setViewportSize({ width, height: 960 });
        for (const name of ['signed-out-both', 'setting-limit', 'unreadable', 'google-limit', 'r-model'].filter(name => names.includes(name))) {
          await list();
          assert.deepEqual(await breaks(page, '#availability-' + names.indexOf(name)), [], `${name} list ${width} ${colorScheme}`);
          await pick(name);
          await page.locator('#adaptive-panel #adaptive-reason').waitFor();
          assert.deepEqual(await breaks(page, '#adaptive-panel'), [], `${name} card ${width} ${colorScheme}`);
          await page.locator('#tab-analytics').click();
          await page.locator('#adaptive-class').selectOption(name);
          await page.locator('#adaptive-results-reason').waitFor();
          assert.deepEqual(await breaks(page, '#adaptive-results'), [], `${name} analytics ${width} ${colorScheme}`);
        }
      }
    });
  });
  assert.deepEqual(errors, []);
});

/** Text outside the page, and lines that end inside a word. */
function breaks(page, selector) {
  return page.evaluate(selector => {
    const found = document.documentElement.scrollWidth > innerWidth ? ['page ' + document.documentElement.scrollWidth] : [];
    const walker = document.createTreeWalker(document.querySelector(selector), NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node; (node = walker.nextNode());) {
      const parent = node.parentElement;
      if (!node.data.trim() || !parent.getClientRects().length || parent.closest('.sr-only, [hidden], details:not([open]) > :not(summary)')) continue;
      let top;
      for (let i = 0; i < node.length; i++) {
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const box = range.getClientRects()[0];
        if (!box?.width) continue;
        if (box.right > innerWidth + 1 || box.left < -1) { found.push('outside: ' + node.data); break; }
        if (top !== undefined && box.top > top + 4 && !/[\s\-–—/·]/.test(node.data[i - 1]) && !/\s/.test(node.data[i])) {
          found.push('split: ' + node.data.slice(Math.max(0, i - 12), i) + '|' + node.data.slice(i, i + 8));
        }
        top = box.top;
      }
    }
    return found;
  }, selector);
}

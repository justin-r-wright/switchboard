import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describePanel, loadConfig, orderedRoutes, saveConfig, validateClassToolsDraft, validateConfig } from '../dist/config.js';

const bin = provider => fileURLToPath(new URL(`./fake-cli/${provider === 'opencode-go' ? 'opencode' : provider}`, import.meta.url));
const account = (id, provider = 'claude', home = id) => ({ id, provider, home, bin: bin(provider) });
const claude = (id, effort = 'low') => ({ account: id, model: 'haiku', effort });
const codex = id => ({ account: id, model: 'gpt-6.2-sol', effort: 'xhigh' });
const panel = (lead, ...members) => ({ mode: 'panel', lead, members });

function fixture(t, accounts, { routes, fusion, ...rest } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-fusion-test-'));
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_STATE_HOME = join(root, 'state');
  for (const { home } of accounts) mkdirSync(join(root, 'config', 'switchboard', home), { recursive: true });
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const config = { version: 1, accounts, classes: [{ name: 'coding', routes, ...(fusion && { fusion }) }], ...rest };
  if (routes) saveConfig(config);
  return { root, cwd, config, configPath: join(root, 'config', 'switchboard', 'config.json'), home: id => join(root, 'config', 'switchboard', id) };
}

const allProviders = [account('claude'), account('codex', 'codex'), account('go', 'opencode-go'), account('agy', 'agy')];

test('Panel saves, reloads and turns off, and an old config keeps its bytes', t => {
  const f = fixture(t, allProviders, { routes: [claude('claude'), codex('codex')] });
  const old = readFileSync(f.configPath, 'utf8');
  saveConfig(loadConfig());
  assert.equal(readFileSync(f.configPath, 'utf8'), old);

  const [cls] = f.config.classes;
  const fusion = panel(claude('claude'), claude('claude'), codex('codex'));
  saveConfig({ ...f.config, classes: [{ ...cls, fusion }] });
  assert.deepEqual(loadConfig().classes[0].fusion, fusion);
  saveConfig({ ...loadConfig(), classes: [cls] });
  assert.equal(readFileSync(f.configPath, 'utf8'), old);
});

test('Fusion seats are validated like routes, and only Claude and Codex can be held to read-only', () => {
  const groups = [{ name: 'pair', accounts: ['agy'] }];
  const check = fusion => validateConfig({ version: 1, accounts: allProviders, groups,
    classes: [{ name: 'coding', routes: [claude('claude')], fusion }] });
  const rejects = (fusion, path) => assert.throws(() => check(fusion), error => {
    assert.equal(error.path, `classes[0].fusion${path}`, error.message);
    return true;
  });
  const go = { account: 'go', model: 'opencode-go/example', effort: null };
  const agy = { account: 'agy', model: 'gemini', effort: null };
  const [a, b] = [claude('claude'), codex('codex')];

  for (const lead of [a, b, go, agy, { group: 'pair', model: 'gemini', effort: null }]) {
    check(panel(lead, a, b));
    check(panel(lead, a, a));
    check({ mode: 'review', lead, reviewer: b });
  }
  for (const seat of [go, agy, { group: 'pair', model: 'gemini', effort: null }]) {
    rejects(panel(a, a, seat), '.members[1]');
    rejects({ mode: 'review', lead: a, reviewer: seat }, '.reviewer');
  }
  rejects(null, '');
  rejects({ mode: 'debate', lead: a }, '.mode');
  rejects({ mode: 'panel', lead: a }, '.members');
  rejects(panel(a, a), '.members');
  rejects(panel(a, a, b, b), '.members');
  rejects({ ...panel(a, a, b), judge: a }, '.judge');
  rejects({ ...panel(a, a, b), reviewer: a }, '.reviewer');
  rejects({ mode: 'review', lead: a, reviewer: b, members: [a, b] }, '.members');
  rejects(panel(claude('missing'), a, b), '.lead.account');
  rejects(panel({ ...go, model: 'opencode/pay-as-you-go' }, a, b), '.lead.model');
  rejects(panel(a, { ...a, effort: 3 }, b), '.members[0].effort');
  // The tools preview runs on an unfinished draft, so it ignores Fusion as it ignores routes.
  validateClassToolsDraft({ version: 1, accounts: allProviders, classes: [{ name: 'coding', routes: [], fusion: { mode: 'panel' } }] });
});

test('the lead goes first and an identical saved route is not tried twice', () => {
  const [first, second, third] = [claude('claude'), codex('codex'), claude('claude', 'high')];
  const cls = { name: 'coding', routes: [first, second, third] };
  assert.equal(orderedRoutes(cls), cls.routes);
  assert.deepEqual(orderedRoutes({ ...cls, fusion: panel(second, first, first) }), [second, first, third]);
  assert.deepEqual(orderedRoutes({ ...cls, fusion: panel(claude('claude', 'max'), first, first) }),
    [claude('claude', 'max'), first, second, third]);
  assert.equal(describePanel(cls), undefined);
  assert.equal(describePanel({ ...cls, fusion: panel(first, first, second) }), 'Panel: haiku + gpt-6.2-sol, led by haiku');
});

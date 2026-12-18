import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { agy, probeAgy } from '../dist/adapters/agy.js';
import { cliVersions } from '../dist/cli-versions.js';
import { discoverAccounts, listModels, saveConfig } from '../dist/index.js';
import { runClass } from '../dist/router.js';
import { fakeAgySignIn } from './fixtures/agy.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-agy-'));
  const bin = join(root, 'bin');
  const cwd = join(root, 'work');
  const home = join(root, 'account');
  for (const dir of [bin, cwd, home]) mkdirSync(dir);
  for (const [key, value] of Object.entries({
    HOME: home, PATH: bin, XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state'),
    CLAUDE_CONFIG_DIR: '', CODEX_HOME: '',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  t.after(() => rmSync(root, { recursive: true, force: true }));
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync(new URL('./fake-cli', import.meta.url), join(bin, 'fake'));
  for (const name of ['agy', 'open']) writeFileSync(join(bin, name + '.calls'), '');
  writeFileSync(join(bin, 'open'), `#!/bin/sh
echo open >> "\${0%/*}/open.calls"
`, { mode: 0o755 });
  writeFileSync(join(bin, 'agy'), `#!/bin/sh
bin="\${0%/*}"
echo "$*" >> "$bin/agy.calls"
token="$HOME/.gemini/antigravity-cli/antigravity-oauth-token"
if [ ! -s "$token" ]; then
  "$bin/open"
  echo 'Authentication required' >&2
  exit 1
fi
if [ "$2" = /model ] && [ -f "$HOME/sign-out" ]; then : > "$token"; fi
exec "$bin/fake/agy" "$@"
`, { mode: 0o755 });
  const account = { id: 'test', provider: 'agy', home, riskAccepted: true };
  const route = { account: account.id, model: 'gemini-test', effort: 'low' };
  saveConfig({ version: 1, accounts: [account], classes: [{ name: 'coding', routes: [route] }] });
  const calls = name => readFileSync(join(bin, name + '.calls'), 'utf8').split('\n').filter(Boolean);
  return { account, route, calls, job: { cwd, platform: 'cli', prompt: 'fixture' } };
}

test('signed-out discovery, probes, models and runs never start agy or an opener', async t => {
  const { account, route, calls, job } = fixture(t);
  const reason = 'agy not signed in';
  const found = (await discoverAccounts([])).find(row => row.provider === 'agy');
  assert.deepEqual(calls('open'), [], 'discovery opened a sign-in page');
  assert.equal(found.check.reason, reason);
  assert.equal(found.check.subscription, false);
  const probe = await probeAgy(account);
  assert.equal(probe.reason, reason);
  assert.equal(probe.subscription, false);
  assert.equal((await agy.preflight(account, route, job)).reason, reason);
  await assert.rejects(listModels(account.id), { message: reason });
  assert.equal((await agy.run(account, route, job, () => {})).reason, reason);
  const result = await runClass('coding', job);
  assert.equal(result.log.attempts[0].reason, reason);
  assert.deepEqual(calls('agy'), []);
  assert.deepEqual(calls('open'), []);
});

test('a signed-in account still probes and lists models with a signed-out parent HOME', async t => {
  const { account, route, job, calls } = fixture(t);
  fakeAgySignIn(account.home);
  process.env.HOME = job.cwd;
  assert.equal((await agy.preflight(account, route, job)).ok, true);
  assert.deepEqual((await listModels(account.id)).map(model => model.id), ['gemini-test', 'claude-test']);
  assert.deepEqual(calls('agy').map(args => args.replace(/^-p /, '').split(' ')[0]),
    ['/usage', '/config', '/credits', '/effort', '--version', 'models', '/effort', '/effort', '--version', '/config']);
  assert.deepEqual(calls('open'), []);
});

test('a signed-in parent HOME does not authorize another account or its CLI version check', async t => {
  const { account, job, calls } = fixture(t);
  process.env.HOME = job.cwd;
  fakeAgySignIn(job.cwd);
  assert.equal((await probeAgy(account)).reason, 'agy not signed in');
  const { tools } = await cliVersions().list([account], true);
  assert.equal(tools[0].error, 'agy not signed in');
  assert.deepEqual(calls('agy'), []);
  assert.deepEqual(calls('open'), []);
});

test('sign-out after model resolution stops the next launch in the same run', async t => {
  const { account, route, job, calls } = fixture(t);
  fakeAgySignIn(account.home);
  writeFileSync(join(account.home, 'sign-out'), '');
  const result = await agy.run(account, route, job, () => {});
  assert.equal(result.reason, 'agy not signed in');
  assert.equal(result.sideEffects, 'none');
  assert.equal(calls('agy').length, 1);
  assert.match(calls('agy')[0], /^-p \/model /);
  assert.deepEqual(calls('open'), []);
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixture = fileURLToPath(new URL('./tool-resolve/', import.meta.url));
const preload = fileURLToPath(new URL('./tool-registry-preload.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));

export const registryFixture = JSON.parse(readFileSync(join(fixture, 'registry.json'), 'utf8'));
export const registryRecord = (server, status = 'active', isLatest = true) => ({
  server, _meta: { 'io.modelcontextprotocol.registry/official': { status, isLatest } },
});

export const remote = (url, headers) => ({ type: 'streamable-http', url, headers });
export const fixtureLookup = async () => [{ address: '203.0.113.5' }];

export function discoveryFixture(t, { hosts = true, codex = false, registry = registryFixture } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-resolve-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH, HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'),
    TOOL_REGISTRY_FIXTURE: join(root, 'registry.json'), OPENAI_API_KEY: 'fixture-environment-canary',
  };
  const configDir = join(env.XDG_CONFIG_HOME, 'switchboard');
  const claudeHome = join(root, 'claude');
  const codexHome = join(root, 'codex');
  const configPath = join(configDir, 'config.json');
  const config = { version: 1, accounts: [], classes: [] };
  const write = (path, value) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  };
  mkdirSync(env.HOME);
  if (hosts) {
    config.accounts.push({ id: 'claude-a', provider: 'claude', home: claudeHome });
    config.classes.push({ name: 'coding', routes: [{ account: 'claude-a', model: 'haiku', effort: 'low' }] });
    cpSync(join(fixture, 'claude'), claudeHome, { recursive: true });
    write(join(claudeHome, 'plugins', 'installed_plugins.json'), {
      plugins: { 'posthog@fixture-market': [{ installPath: join(claudeHome, 'plugins', 'posthog') }] },
    });
    mkdirSync(join(env.XDG_CONFIG_HOME, 'opencode'), { recursive: true });
    cpSync(join(fixture, 'opencode.json'), join(env.XDG_CONFIG_HOME, 'opencode', 'opencode.json'));
  }
  if (codex) {
    config.accounts.push({ id: 'codex-a', provider: 'codex', home: codexHome, bin: resolve('test/fake-cli/codex') });
    write(join(codexHome, 'mcp-list.json'), [
      { name: 'from-codex', enabled: true, transport: { type: 'streamable_http', url: 'https://codex.example/mcp',
        bearer_token_env_var: null, http_headers: null, env_http_headers: null, http_headers_helper_env_vars: [] } },
      { name: 'codex-env', transport: { type: 'stdio', command: 'fixture-mcp', args: [], env: null, env_vars: ['FIXTURE_TOKEN'] } },
    ]);
  }
  write(configPath, config);
  write(env.TOOL_REGISTRY_FIXTURE, registry);
  const run = (command, input) => {
    const result = spawnSync(process.execPath, ['--import', preload, cli, ...command], {
      cwd: env.HOME, env, input, encoding: 'utf8', timeout: 15_000, maxBuffer: 2 * 1024 ** 2,
    });
    assert.ifError(result.error);
    return result;
  };
  const useEnv = () => {
    for (const key of ['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME']) {
      const prior = process.env[key];
      process.env[key] = env[key];
      t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
    }
  };
  return { root, env, config, configPath, claudeHome, codexHome, write, run, useEnv };
}

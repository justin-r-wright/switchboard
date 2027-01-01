// Run after building, with Playwright and its headless Chromium installed separately.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const tests = fileURLToPath(new URL('./browser/', import.meta.url));
const stub = new URL('./go-usage-stub.mjs', import.meta.url);
accessSync(fileURLToPath(stub), constants.R_OK);
const cases = readdirSync(tests).filter(name => /^adaptive.*\.mjs$/.test(name)).sort();
for (const name of ['route-change', 'recommend-change', 'prior-trial', 'availability', 'all', 'claude', 'agy', 'go']) {
  if (!cases.includes('adaptive-' + name + '.mjs')) throw new Error('Missing adaptive case ' + name);
}
for (const name of cases) {
  const root = mkdtempSync(join(tmpdir(), 'adaptive-suite-'));
  try {
    const dir = key => {
      const path = join(root, key);
      mkdirSync(path, { mode: 0o700 });
      return path;
    };
    const bin = dir('bin');
    const env = { PATH: bin, HOME: dir('home'), TMPDIR: dir('tmp'), XDG_CONFIG_HOME: dir('config'),
      XDG_CACHE_HOME: dir('cache'), XDG_STATE_HOME: dir('state'), XDG_DATA_HOME: dir('data') };
    // No inherited credentials, provider installs, default profiles or user search paths.
    for (const key of ['PLAYWRIGHT_BROWSERS_PATH', 'SWITCHBOARD_PLAYWRIGHT_MODULE', 'SWITCHBOARD_BROWSER_EXECUTABLE', 'SWITCHBOARD_BROWSER_SCREENSHOTS']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    symlinkSync(process.execPath, join(bin, 'node'));
    for (const tool of ['git', 'env', 'ps', 'which']) symlinkSync('/usr/bin/' + tool, join(bin, tool));
    for (const tool of ['codex', 'claude', 'agy', 'gemini', 'opencode', 'open', 'xdg-open']) {
      // Fixtures use explicit fake binaries. Discovery, login and opener calls must also stay local.
      const file = join(bin, tool);
      writeFileSync(file, '#!/bin/sh\n: > "$0.called"\nexit 73\n', { mode: 0o700, flag: 'wx' });
      accessSync(file, constants.X_OK);
    }
    console.log('Running', name);
    const result = spawnSync(process.execPath, ['--import', stub.href, join(tests, name)],
      { env, stdio: 'inherit', timeout: 240_000 });
    if (result.error) throw result.error;
    const unexpected = readdirSync(bin).filter(file => /^(agy|gemini|open|xdg-open)\.called$/.test(file));
    if (unexpected.length) throw new Error(name + ' used PATH fallback or opener: ' + unexpected.join(', '));
    if (result.status !== 0) process.exitCode = 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

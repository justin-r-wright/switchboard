import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { absoluteAccount } from '../dist/config.js';
import { checkoutRoots, childPath, gitMarkerRoot, resolveExecutable, trustedDirs } from '../dist/executables.js';

const names = ['claude', 'codex', 'opencode', 'agy', 'git'];

function makeFile(filePath, mode = 0o755) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, '#!/bin/sh\nexit 0\n', { mode });
  chmodSync(filePath, mode);
  return filePath;
}

function isolate(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'switchboard-exec-')));
  const home = join(root, 'home');
  const configDir = join(root, 'xdg-config', 'switchboard');
  mkdirSync(home, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  const prev = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    PATH: process.env.PATH,
  };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(root, 'xdg-config');

  const prevCwd = process.cwd();
  t.after(() => {
    process.chdir(prevCwd);
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  });

  return { root, home, configDir };
}

for (const name of names) {
  test(`resolveExecutable(${name}) handles PATH variants, checkout exclusions, symlinks, and explicit pins`, t => {
    const { root, home, configDir } = isolate(t);
    const checkout = join(root, 'repo');
    const subdir = join(checkout, 'packages', 'app');
    mkdirSync(join(checkout, '.git'), { recursive: true });
    mkdirSync(join(checkout, 'bin'), { recursive: true });
    mkdirSync(subdir, { recursive: true });

    // Relative-only PATH fixtures inside cwd.
    process.chdir(checkout);
    makeFile(join(checkout, name));
    makeFile(join(checkout, 'bin', name));

    for (const variant of [undefined, '', ':', '.', 'bin', './bin', ['bin', './bin'].join(delimiter)]) {
      if (variant === undefined) delete process.env.PATH;
      else process.env.PATH = variant;
      assert.equal(resolveExecutable(name, subdir), undefined);
      assert.equal(resolveExecutable(name), undefined);
    }

    // Two ordered installs: first wins.
    const install1 = join(root, 'install-1');
    const install2 = join(root, 'install-2');
    const first = makeFile(join(install1, name));
    makeFile(join(install2, name));
    process.env.PATH = [install1, install2].join(delimiter);
    assert.equal(resolveExecutable(name, subdir), first);

    // Checkout PATH entries (direct and symlinked) and invalid files are skipped before install1.
    const symlinkedCheckoutBin = join(root, 'link-to-checkout-bin');
    symlinkSync(join(checkout, 'bin'), symlinkedCheckoutBin);
    const missingDir = join(root, 'missing');
    const dirNamedTool = join(root, 'dir-named');
    mkdirSync(join(dirNamedTool, name), { recursive: true });
    const nonExecDir = join(root, 'non-exec');
    makeFile(join(nonExecDir, name), 0o644);
    const danglingDir = join(root, 'dangling');
    mkdirSync(danglingDir, { recursive: true });
    symlinkSync(join(root, 'does-not-exist'), join(danglingDir, name));
    const linkToCheckoutTool = join(root, 'link-to-checkout-tool');
    mkdirSync(linkToCheckoutTool, { recursive: true });
    symlinkSync(join(checkout, 'bin', name), join(linkToCheckoutTool, name));

    process.env.PATH = [
      '', '.', 'bin', './bin',
      join(checkout, 'bin'),
      symlinkedCheckoutBin,
      missingDir,
      dirNamedTool,
      nonExecDir,
      danglingDir,
      linkToCheckoutTool,
      install1,
      install2,
    ].join(delimiter);
    assert.equal(resolveExecutable(name, subdir), first);

    // External symlink to an external target preserves the selected symlink path.
    const externalRealDir = join(root, 'external-real');
    const externalTarget = makeFile(join(externalRealDir, `${name}-target`));
    const externalBin = join(root, 'homebrew-bin');
    mkdirSync(externalBin, { recursive: true });
    const externalLink = join(externalBin, name);
    symlinkSync(externalTarget, externalLink);
    process.env.PATH = [externalBin, install1].join(delimiter);
    assert.equal(resolveExecutable(name, subdir), externalLink);

    // Explicit pins (R1):
    // Absolute external (preserves given path, even through symlink) -> accepted.
    assert.equal(resolveExecutable(externalLink, subdir), externalLink);
    assert.equal(resolveExecutable(first, subdir), first);

    // ~/ and config-directory-relative forms via absoluteAccount -> accepted.
    const homeTool = makeFile(join(home, 'tools', name));
    const relFromHome = absoluteAccount({ id: 'a1', provider: 'claude', home: '~/.claude', bin: `~/tools/${name}` });
    assert.equal(resolveExecutable(relFromHome.bin, subdir), homeTool);

    const cfgTool = makeFile(join(configDir, 'bins', name));
    const relFromCfg = absoluteAccount({ id: 'a2', provider: 'claude', home: '~/.claude', bin: `bins/${name}` });
    assert.equal(resolveExecutable(relFromCfg.bin, subdir), cfgTool);

    // Relative pin passed directly to resolveExecutable -> rejected.
    assert.equal(resolveExecutable(`bin/${name}`, subdir), undefined);
    assert.equal(resolveExecutable(`./bin/${name}`, subdir), undefined);

    // Explicit pin inside checkout or symlink into checkout -> rejected with no PATH fallback.
    process.env.PATH = install1;
    assert.equal(resolveExecutable(join(checkout, 'bin', name), subdir), undefined);
    assert.equal(resolveExecutable(join(linkToCheckoutTool, name), subdir), undefined);

    // Non-executable explicit pin -> rejected with no PATH fallback.
    assert.equal(resolveExecutable(join(nonExecDir, name), subdir), undefined);
  });
}

test('checkout PATH entries and pins are rejected even when the checkout is spelled with different case', t => {
  const { root } = isolate(t);
  const checkout = join(root, 'Workspace');
  const alternate = join(root, 'workspace');
  mkdirSync(join(checkout, '.git'), { recursive: true });
  if (!existsSync(alternate)) {
    t.skip('requires a case-insensitive fixture filesystem');
    return;
  }

  const checkoutBin = join(alternate, 'bin');
  const externalBin = join(root, 'install');
  const nestedLink = join(alternate, 'linked');
  makeFile(join(checkout, 'bin', 'codex'));
  const installed = makeFile(join(externalBin, 'codex'));
  symlinkSync(externalBin, join(checkout, 'linked'));

  process.env.PATH = [checkoutBin, nestedLink, externalBin].join(delimiter);
  assert.deepEqual(trustedDirs(process.env.PATH, checkout), [externalBin]);
  assert.equal(resolveExecutable('codex', checkout), installed);
  assert.equal(resolveExecutable(join(checkoutBin, 'codex'), checkout), undefined);
  assert.equal(resolveExecutable(join(nestedLink, 'codex'), checkout), undefined);
});

test('R3 home exception allows ~/.local/bin when job is HOME or HOME has a dotfiles .git', t => {
  const { root, home } = isolate(t);
  const localBin = join(home, '.local', 'bin');
  const installed = Object.fromEntries(names.map(name => [name, makeFile(join(localBin, name))]));

  process.env.PATH = localBin;

  // Case 1: job dir IS fake HOME.
  assert.deepEqual(checkoutRoots(home), []);
  for (const name of names) {
    assert.equal(resolveExecutable(name, home), installed[name]);
  }

  // Case 2: fake HOME has a dotfiles .git directory, and job is HOME or a subdir of HOME.
  mkdirSync(join(home, '.git'), { recursive: true });
  const sub = join(home, 'project');
  mkdirSync(join(sub, 'bin'), { recursive: true });
  for (const name of names) makeFile(join(sub, 'bin', name));

  assert.equal(gitMarkerRoot(home), home);
  assert.deepEqual(checkoutRoots(home), []);
  assert.deepEqual(checkoutRoots(sub), [sub]);

  process.env.PATH = [join(sub, 'bin'), localBin].join(delimiter);
  for (const name of names) {
    assert.equal(resolveExecutable(name, sub), installed[name]);
  }
  process.env.PATH = localBin;
  for (const name of names) {
    assert.equal(resolveExecutable(name, home), installed[name]);
  }

  // Outside HOME, a git repo still blocks its own root and ancestors.
  const externalRepo = join(root, 'external-repo');
  mkdirSync(join(externalRepo, '.git'), { recursive: true });
  const externalSub = join(externalRepo, 'nested');
  mkdirSync(externalSub, { recursive: true });
  assert.deepEqual(checkoutRoots(externalSub), [externalSub, externalRepo]);
});

test('R4 childPath drops ineligible entries and never returns empty string', t => {
  const { root } = isolate(t);
  const checkout = join(root, 'repo');
  mkdirSync(join(checkout, '.git'), { recursive: true });
  mkdirSync(join(checkout, 'bin'), { recursive: true });
  const linkToCheckout = join(root, 'link-checkout');
  symlinkSync(join(checkout, 'bin'), linkToCheckout);
  const trusted1 = join(root, 'trusted-1');
  const trusted2 = join(root, 'trusted-2');
  mkdirSync(trusted1, { recursive: true });
  mkdirSync(trusted2, { recursive: true });

  assert.equal(childPath(undefined, checkout), '/usr/bin:/bin');
  assert.equal(childPath('', checkout), '/usr/bin:/bin');
  assert.equal(childPath(['', '.', 'rel', join(checkout, 'bin'), linkToCheckout, join(root, 'missing')].join(delimiter), checkout), '/usr/bin:/bin');

  const mixed = ['', '.', 'rel', join(checkout, 'bin'), linkToCheckout, trusted1, join(root, 'missing'), trusted2, ''].join(delimiter);
  assert.deepEqual(trustedDirs(mixed, checkout), [trusted1, trusted2]);
  assert.equal(childPath(mixed, checkout), [trusted1, trusted2].join(delimiter));
});

import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  archiveGatewayActivation, gatewayEntries, isGatewayLauncher, isLegacyGatewayLauncher, launcherSource, releaseIdPattern,
} from '../dist/gateway.js';
import { withLock } from '../dist/storage.js';

const assets = ['package.json', 'dist', 'templates', 'src/ui/index.html', 'LICENSE', 'THIRD_PARTY_NOTICES.md'];
const bins = Object.entries(gatewayEntries);
const uid = process.getuid?.();

function createInstallPath(path) {
  if (path !== dirname(path)) createInstallPath(dirname(path));
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    try { mkdirSync(path, { mode: 0o700 }); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  const info = lstatSync(path);
  const unsafe = (info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0;
  if (!info.isDirectory() || unsafe || (info.uid !== 0 && info.uid !== uid)) {
    throw new Error(`Unsafe install path: ${path}`);
  }
}

function ensureOwnedDirectory(path) {
  createInstallPath(path);
  const info = lstatSync(path);
  if (info.uid !== uid || (info.mode & 0o022) !== 0) {
    throw new Error(`Install directory must be owned by you and protected from other writers: ${path}`);
  }
}

function copyAsset(from, to) {
  const info = lstatSync(from);
  if (info.isDirectory()) {
    mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(from)) copyAsset(join(from, name), join(to, name));
  } else if (info.isFile()) {
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    copyFileSync(from, to);
  } else {
    throw new Error(`Expected a regular release asset: ${from}`);
  }
}

function releaseDigest(root) {
  const hash = createHash('sha256');
  function visit(path) {
    const info = lstatSync(path);
    if (info.uid !== uid || (info.mode & 0o022) !== 0) throw new Error(`Unsafe release asset: ${path}`);
    const name = relative(root, path);
    if (info.isDirectory()) {
      hash.update(JSON.stringify([name, 'directory']));
      for (const child of readdirSync(path).sort()) visit(join(path, child));
    } else if (info.isFile()) {
      hash.update(JSON.stringify([name, createHash('sha256').update(readFileSync(path)).digest('hex')]));
    } else {
      throw new Error(`Expected a regular release asset: ${path}`);
    }
  }
  visit(root);
  return hash.digest('hex');
}

function verifyRelease(release, fixture) {
  const pkg = JSON.parse(readFileSync(join(release, 'package.json'), 'utf8'));
  if (pkg?.name !== '@justin-r-wright/switchboard' || pkg.type !== 'module' ||
      bins.some(([name, entry]) => pkg.bin?.[name] !== `./${entry}`)) {
    throw new Error('Invalid Switchboard package manifest');
  }
  const env = { HOME: fixture, XDG_CONFIG_HOME: fixture, XDG_STATE_HOME: fixture };
  const config = join(fixture, 'switchboard');
  mkdirSync(config, { mode: 0o700 });
  writeFileSync(join(config, 'config.json'), JSON.stringify({
    version: 1,
    accounts: [{ id: 'probe', provider: 'claude', home: 'probe' }],
    classes: [{ name: 'verification', routes: [{ account: 'probe', model: 'haiku', effort: null }] }],
  }), { mode: 0o600 });

  function run(args, input) {
    const result = spawnSync(process.execPath, args, {
      cwd: fixture, env, input, encoding: 'utf8', timeout: 5000, maxBuffer: 1024 ** 2,
    });
    if (result.error || result.status !== 0) {
      throw new Error(`Release probe failed: ${result.error?.message ?? result.stderr.trim()}`);
    }
    return result.stdout;
  }
  const cli = join(release, gatewayEntries.switchboard);
  const shim = join(release, gatewayEntries['switchboard-claude']);
  if (!run([cli, '--help']).startsWith('Usage:')) throw new Error('Release CLI discovery failed');
  const list = JSON.stringify({ type: 'control_request', request_id: 'verify', request: { subtype: 'list_models' } });
  const models = JSON.parse(run([shim, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json'], list + '\n'));
  if (models.response?.subtype !== 'success' ||
      !models.response.response?.models?.some(model => model.value === 'verification')) {
    throw new Error('Release shim discovery failed');
  }
  const handshake = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  const acp = JSON.parse(run([cli, 'acp'], handshake + '\n'));
  if (acp.id !== 1 || acp.result?.protocolVersion !== 1 || acp.result?.agentInfo?.name !== 'switchboard') {
    throw new Error('Release ACP handshake failed');
  }
  const moduleURL = path => JSON.stringify(pathToFileURL(join(release, path)).href);
  run(['--input-type=module', '--eval', `
    import { listTemplates } from ${moduleURL('dist/index.js')};
    import { createUiServer } from ${moduleURL('dist/ui/server.js')};
    if (!listTemplates().length) throw new Error('Missing Switchboard templates');
    createUiServer();
  `]);
}

function installLaunchers(bin, temporary) {
  for (const [name] of bins) {
    const path = join(bin, name);
    const existing = lstatSync(path, { throwIfNoEntry: false });
    const legacy = existing && !existing.isSymbolicLink() && isLegacyGatewayLauncher(path, name);
    if (!existing || legacy) {
      const source = join(temporary, name);
      writeFileSync(source, launcherSource(name), { flag: 'wx', mode: 0o700 });
      // Rename swaps the launcher atomically; running processes keep the old inode.
      if (legacy) renameSync(source, path); else linkSync(source, path);
    }
    if (lstatSync(path).isSymbolicLink() || !isGatewayLauncher(path, name)) {
      throw new Error(`Refusing to replace an existing launcher: ${path}`);
    }
  }
}

async function activate(from, prefix) {
  const source = realpathSync(from);
  if (assets.some(asset => prefix === join(source, asset) || prefix.startsWith(join(source, asset) + sep))) {
    throw new Error('Install prefix must be outside the release assets');
  }
  const releases = join(prefix, 'releases');
  const bin = join(prefix, 'bin');
  for (const path of [prefix, releases, bin]) ensureOwnedDirectory(path);
  const temporary = mkdtempSync(join(prefix, '.activate-'));
  try {
    const stage = join(temporary, 'release');
    for (const asset of assets) {
      const path = join(source, asset);
      if (dirname(path) !== realpathSync(dirname(path))) throw new Error(`Redirected release asset: ${path}`);
      copyAsset(path, join(stage, asset));
    }
    const build = releaseDigest(stage);
    const fixture = join(temporary, 'probe');
    mkdirSync(fixture, { mode: 0o700 });
    verifyRelease(stage, fixture);
    if (releaseDigest(stage) !== build) throw new Error('Staged release changed during verification');

    const current = join(prefix, 'current');
    const target = join('releases', build);
    const publication = join(prefix, 'activation');
    const lock = lstatSync(`${publication}.lock`, { throwIfNoEntry: false });
    if (lock && (!lock.isDirectory() || lock.uid !== uid || (lock.mode & 0o077) !== 0)) {
      throw new Error('Refusing a redirected activation lock');
    }
    await withLock(publication, () => {
      for (const path of [prefix, releases, bin]) ensureOwnedDirectory(path);
      const existing = lstatSync(current, { throwIfNoEntry: false });
      if (existing && (!existing.isSymbolicLink() || existing.uid !== uid)) {
        throw new Error('Refusing to replace an unmanaged current path');
      }
      const selected = existing && readlinkSync(current);
      if (selected && (dirname(selected) !== 'releases' || !releaseIdPattern.test(selected.slice('releases/'.length)))) {
        throw new Error('Refusing to replace a redirected current link');
      }
      const destination = join(prefix, target);
      if (lstatSync(destination, { throwIfNoEntry: false })) {
        if (releaseDigest(destination) !== build) throw new Error('Existing release content does not match its digest');
      } else {
        renameSync(stage, destination);
      }
      installLaunchers(bin, temporary);
      if (selected === target) return;
      const pointer = join(temporary, `current-${randomUUID()}`);
      archiveGatewayActivation(prefix);
      symlinkSync(target, pointer);
      renameSync(pointer, current);
    });
    console.log(build);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

try {
  const { values: { from, prefix } } = parseArgs({ options: { from: { type: 'string' }, prefix: { type: 'string' } } });
  if (!from || !prefix) throw new Error('Usage: node scripts/activate-gateway.mjs --from <built-checkout> --prefix <install-root>');
  await activate(resolve(from), resolve(prefix));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

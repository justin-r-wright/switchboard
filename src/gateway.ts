import { accessSync, constants, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { atomicJson, readPrivate } from './storage.js';

export type GatewayBin = 'switchboard' | 'switchboard-claude';
export const releaseIdPattern = /^[a-f0-9]{64}$/;
export const gatewayEntries: Record<GatewayBin, string> = {
  switchboard: 'dist/cli.js',
  'switchboard-claude': 'dist/shim/claude.js',
};

export function runSignal() {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  process.once('SIGHUP', abort);
  return controller.signal;
}

// Hosts exec these entries with their own PATH. Pick node like src/executables.ts does:
// absolute PATH entries only, never inside the current checkout.
export const nodePrologue = `#!/bin/sh
':' /*
# Start node from an absolute PATH entry outside the current checkout.
set -f
inside() { [ "$2" = / ] || case $1/ in "$2"/*) true ;; *) false ;; esac; }
here=$(pwd -P) || exit 126
top=$here
while [ "$top" != / ] && [ ! -e "$top/.git" ]; do top=$(cd -P -- "$top/.." && pwd -P) || exit 126; done
case $HOME in /*) home=$(cd -P -- "$HOME" 2>/dev/null && pwd -P) || home=/ ;; *) home=/ ;; esac
IFS=:
for dir in $PATH; do
  case $dir in /*) ;; *) continue ;; esac
  dir=$(cd -P -- "$dir" 2>/dev/null && pwd -P) || continue
  for root in "$here" "$top"; do
    inside "$home" "$root" || ! inside "$dir" "$root" || continue 2
  done
  if [ -f "$dir/node" ] && [ -x "$dir/node" ]; then exec "$dir/node" -- "$0" "$@"; fi
done
echo 'Switchboard: no node found in an absolute PATH entry outside this checkout' >&2
exit 127
*/
`;

const release = dirname(import.meta.dirname);
const releases = dirname(release);
export const gatewayBuild = basename(releases) === 'releases' && releaseIdPattern.test(basename(release))
  ? basename(release)
  : undefined;
export const gatewayPrefix = gatewayBuild ? dirname(releases) : undefined;

export function isRetainedGatewayBuild(build: string): boolean {
  if (!gatewayPrefix || !releaseIdPattern.test(build)) return false;
  try {
    return lstatSync(join(releases, build), { throwIfNoEntry: false })?.isDirectory() === true;
  } catch { return false; }
}

type Activation = { build: string; at: number };

export function gatewayActivation(prefix = gatewayPrefix): Activation | undefined {
  if (!prefix) return;
  const pointer = join(prefix, 'current');
  try {
    const info = lstatSync(pointer);
    if (!info.isSymbolicLink() || info.uid !== process.getuid?.()) return;
    const target = readlinkSync(pointer);
    const build = basename(target);
    if (target !== `releases/${build}` || !releaseIdPattern.test(build) ||
        realpathSync(pointer) !== join(prefix, target) || lstatSync(pointer).ino !== info.ino) return;
    return { build, at: info.mtimeMs };
  } catch { /* Selection can change during inspection. */ }
}

const activationFile = 'activation-history.json';

function earlierActivations(prefix: string, at: number): Activation[] {
  try {
    const history = JSON.parse(readPrivate(join(prefix, activationFile), { readOnly: true }) ?? '[]') as Activation[];
    return history.filter(entry => entry && typeof entry.build === 'string' && releaseIdPattern.test(entry.build) &&
      Number.isFinite(entry.at) && entry.at < at).sort((a, b) => a.at - b.at);
  } catch {
    return [];
  }
}

export function gatewayActivations(current = gatewayActivation()): Activation[] {
  return gatewayPrefix && current ? [...earlierActivations(gatewayPrefix, current.at), current] : [];
}

// Save the selection that is about to be replaced. If publication fails,
// readers still use the symlink as the source of truth for the current build.
export function archiveGatewayActivation(prefix: string): void {
  const current = gatewayActivation(prefix);
  if (current) atomicJson(join(prefix, activationFile), [...earlierActivations(prefix, current.at), current]);
}

export function currentGatewayBuild(): string | undefined {
  if (!gatewayPrefix) return;
  try {
    const release = realpathSync(join(gatewayPrefix, 'current'));
    const id = basename(release);
    if (dirname(release) === releases && releaseIdPattern.test(id)) return id;
  } catch { /* Outside a valid managed activation there is no build to compare. */ }
}

export function outdatedGatewayBuild(): string | undefined {
  const current = currentGatewayBuild();
  return current === gatewayBuild ? undefined : current;
}

// These files are installed once. Keep them able to launch every retained release.
function launcherBody(name: GatewayBin): string {
  return `void (async () => {
  const { realpathSync } = await import('node:fs');
  const { basename, dirname, join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const prefix = dirname(dirname(realpathSync(process.argv[1])));
  const release = realpathSync(join(prefix, 'current'));
  if (dirname(release) !== join(prefix, 'releases') || !${releaseIdPattern}.test(basename(release))) {
    throw new Error('Invalid Switchboard release');
  }
  process.argv[1] = join(release, ${JSON.stringify(gatewayEntries[name])});
  await import(pathToFileURL(process.argv[1]).href);
})().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
`;
}

export function launcherSource(name: GatewayBin): string {
  return nodePrologue + launcherBody(name);
}

export function legacyLauncherSource(name: GatewayBin): string {
  return '#!/usr/bin/env node\n' + launcherBody(name);
}

function matchesLauncher(path: string, name: GatewayBin, expected: string): boolean {
  try {
    const real = realpathSync(path);
    const info = lstatSync(real);
    if (basename(real) !== name || basename(dirname(real)) !== 'bin' || !info.isFile() ||
        info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0 || info.size !== Buffer.byteLength(expected)) {
      return false;
    }
    accessSync(real, constants.X_OK);
    return readFileSync(real, 'utf8') === expected;
  } catch {
    return false;
  }
}

export function isGatewayLauncher(path: string, name: GatewayBin): boolean {
  return matchesLauncher(path, name, launcherSource(name));
}

export function isLegacyGatewayLauncher(path: string, name: GatewayBin): boolean {
  return matchesLauncher(path, name, legacyLauncherSource(name));
}

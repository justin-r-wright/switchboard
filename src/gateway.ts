import { accessSync, constants, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname } from 'node:path';

export type GatewayBin = 'switchboard' | 'switchboard-claude';
export const releaseIdPattern = /^[a-f0-9]{64}$/;
export const gatewayEntries: Record<GatewayBin, string> = {
  switchboard: 'dist/cli.js',
  'switchboard-claude': 'dist/shim/claude.js',
};

const release = dirname(import.meta.dirname);
const releases = dirname(release);
export const gatewayBuild = basename(releases) === 'releases' && releaseIdPattern.test(basename(release))
  ? basename(release)
  : undefined;
export const gatewayPrefix = gatewayBuild ? dirname(releases) : undefined;

// These files are installed once. Keep them able to launch every retained release.
export function launcherSource(name: GatewayBin): string {
  return `#!/usr/bin/env node
void (async () => {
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

export function isGatewayLauncher(path: string, name: GatewayBin): boolean {
  try {
    const real = realpathSync(path);
    const info = lstatSync(real);
    const expected = launcherSource(name);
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

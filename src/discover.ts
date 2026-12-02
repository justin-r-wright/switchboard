import { readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { resolveExecutable } from './executables.js';
import type { Provider } from './types.js';

export type Candidate = { provider: Provider; home: string; display: string; bin?: string };

function entries(directory: string): string[] {
  try { return readdirSync(directory).sort(); } catch { return []; }
}

function stat(path: string) {
  return statSync(path, { throwIfNoEntry: false });
}

export function findCandidates(): Candidate[] {
  const h = resolve(homedir());
  const config = resolve(process.env.XDG_CONFIG_HOME || join(h, '.config'));
  const defaultGo = join(h, '.local', 'share', 'opencode');
  let nonIsolatedGo = defaultGo;
  try { nonIsolatedGo = realpathSync(defaultGo); } catch { /* The default install may not exist. */ }
  const candidates: Candidate[] = [];

  function scan(
    provider: Provider, paths: (string | undefined)[], eligible: (home: string, real: string) => boolean, bin?: string,
  ) {
    const seen = new Set<string>();
    for (const path of paths) {
      if (!path) continue;
      try {
        const home = resolve(path);
        if (!stat(home)?.isDirectory()) continue;
        const real = realpathSync(home);
        if (seen.has(real) || !eligible(home, real)) continue;
        seen.add(real);
        const rel = relative(h, home);
        const display = !rel ? '~' : rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) ? home : '~/' + rel;
        candidates.push({ provider, home, display, ...(bin === undefined ? {} : { bin }) });
      } catch {
        // Ignore an inaccessible or disappearing entry and keep scanning.
      }
    }
  }

  scan('claude', [
    process.env.CLAUDE_CONFIG_DIR, join(h, '.claude'),
    ...entries(h).filter(name => name.startsWith('.claude-')).map(name => join(h, name)),
  ], home => stat(join(home, '.claude.json'))?.isFile() === true);
  scan('codex', [process.env.CODEX_HOME, join(h, '.codex')], home =>
    stat(join(home, 'auth.json'))?.isFile() === true || stat(join(home, 'config.toml'))?.isFile() === true);
  scan('opencode-go', entries(config).map(name => join(config, name)), (home, real) =>
    real !== nonIsolatedGo && ['data', 'config', 'cache', 'state'].every(name => stat(join(home, name))?.isDirectory()));
  const agyBin = resolveExecutable('agy');
  if (agyBin) scan('agy', [h], () => true, agyBin);
  return candidates;
}

import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

function within(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

function outsideCheckout(roots: string[], target: string): boolean {
  if (roots.length === 0) return true;
  if (roots.some(root => within(root, target))) return false;

  // Native realpath recovers the on-disk casing. Check parents too, since a
  // checkout path can reach an external target through a symlink.
  for (let current = target; ;) {
    const real = realpathSync.native(current);
    if (roots.some(root => within(root, real))) return false;
    const parent = dirname(current);
    if (parent === current) return true;
    current = parent;
  }
}

function realOrResolve(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return resolve(target);
  }
}

/** Find the nearest ancestor-or-self holding a `.git` file or directory without invoking Git. */
export function gitMarkerRoot(dir: string): string | undefined {
  const base = realOrResolve(dir);
  for (let current = base; ;) {
    try {
      const info = lstatSync(join(current, '.git'));
      if (info.isFile() || info.isDirectory()) return current;
    } catch {
      // Missing or unreadable .git entry; keep walking up.
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** Return checkout boundary roots for `dir`, excluding roots at or above the operator's home directory. */
export function checkoutRoots(dir?: string): string[] {
  if (!dir) return [];
  const base = realOrResolve(dir);
  const gitRoot = gitMarkerRoot(base);
  const candidates = gitRoot && gitRoot !== base ? [base, gitRoot] : [base];
  const homeReal = realOrResolve(homedir());
  return candidates.filter(root => !within(root, homeReal));
}

function isValidExecutable(candidate: string, roots: string[]): boolean {
  try {
    const info = statSync(candidate);
    if (!info.isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return outsideCheckout(roots, candidate);
  } catch {
    return false;
  }
}

function trustedDirsWithRoots(pathValue: string | undefined, roots: string[]): string[] {
  if (!pathValue) return [];
  const dirs: string[] = [];
  for (const entry of pathValue.split(delimiter)) {
    if (!entry || entry.includes('\0') || !isAbsolute(entry)) continue;
    try {
      if (!statSync(entry).isDirectory()) continue;
      if (outsideCheckout(roots, entry)) dirs.push(entry);
    } catch {
      // Skip non-existent or inaccessible PATH entries.
    }
  }
  return dirs;
}

/** Return eligible absolute PATH directories outside `checkout`, in operator PATH order. */
export function trustedDirs(pathValue: string | undefined, checkout?: string): string[] {
  return trustedDirsWithRoots(pathValue, checkoutRoots(checkout));
}

/** Format a safe child `PATH` outside `checkout`, never returning an empty string. */
export function childPath(pathValue: string | undefined, checkout?: string): string {
  const dirs = trustedDirs(pathValue, checkout);
  return dirs.length ? dirs.join(delimiter) : '/usr/bin:/bin';
}

/** Resolve an explicit path or bare command name against trusted install locations. */
export function resolveExecutable(name: string, checkout?: string): string | undefined {
  if (!name || name.includes('\0') || name === '.' || name === '..') return undefined;
  const roots = checkoutRoots(checkout);
  if (name.includes('/')) {
    if (!isAbsolute(name)) return undefined;
    return isValidExecutable(name, roots) ? name : undefined;
  }
  for (const dir of trustedDirsWithRoots(process.env.PATH, roots)) {
    const candidate = join(dir, name);
    if (isValidExecutable(candidate, roots)) return candidate;
  }
  return undefined;
}

/**
 * The working directory for a child that has no task directory of its own. A long-lived server
 * inherits the directory of the session that started it, and that directory can be deleted while
 * the server keeps running; a child started there cannot read its own working directory, so
 * `opencode auth list` exits 1. Returns undefined (inherit, as before) while the directory exists.
 */
export function childCwd(): string | undefined {
  try {
    const here = statSync('.');
    const named = statSync(process.cwd());
    if (here.dev === named.dev && here.ino === named.ino) return undefined;
  } catch {
    // The directory was removed or can no longer be read.
  }
  return homedir();
}

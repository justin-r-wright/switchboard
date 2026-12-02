import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { ProviderError } from './adapters/process.js';
import { failed } from './adapters/shared.js';
import { childPath, gitMarkerRoot, resolveExecutable } from './executables.js';

export const platformInstructions =
  'Your operating instructions are in ./CLAUDE.md and skills in ./.claude/skills/. Read CLAUDE.md first and follow it.';
const instructionsOnly = 'Your operating instructions are in ./CLAUDE.md. Read CLAUDE.md first and follow it.';
const skillsOnly = 'Your skills are in ./.claude/skills/.';

const execute = promisify(execFile);

function within(parent: string, path: string): boolean {
  const rel = relative(parent, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

export async function privateContextRoot(prefix: string, cwd: string, accountHome: string) {
  const parent = await realpath(tmpdir());
  const info = await stat(parent);
  const trustedOwner = info.uid === 0 || info.uid === process.getuid?.();
  if (!info.isDirectory() || !trustedOwner || ((info.mode & 0o022) && !(info.mode & 0o1000))) {
    throw new Error('Temporary context requires a trusted temporary directory');
  }

  // Platform Git launchers may use TMPDIR before Git itself starts.
  let gitPaths: string[] = [];
  if (gitMarkerRoot(cwd)) {
    const gitBin = resolveExecutable('git', cwd);
    if (!gitBin) {
      throw new ProviderError(failed('Workspace Git metadata could not be verified. Install Git outside the workspace.', { terminalPreflight: true }));
    }
    const { HOME, USER, PATH, LANG } = process.env;
    const git = await execute(gitBin, [
      '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'safe.directory=*',
      'rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir',
    ], { cwd, env: { HOME, USER, PATH: childPath(PATH, cwd), LANG }, timeout: 5000 }).catch(() => undefined);
    const lines = git?.stdout.replace(/\r?\n$/, '').split(/\r?\n/) ?? [];
    if (lines.length !== 3 || !lines.every(isAbsolute)) {
      throw new ProviderError(failed('Workspace Git metadata could not be verified. Install Git outside the workspace.', { terminalPreflight: true }));
    }
    gitPaths = lines;
  }
  for (const path of [cwd, accountHome, ...gitPaths]) {
    const boundary = await realpath(path).catch(() => resolve(path));
    if (within(boundary, parent)) throw new Error('Temporary context must be outside the checkout, Git metadata, and account home');
  }

  const root = await mkdtemp(join(parent, prefix));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }).catch(() => {}) };
}

type Destination = { instructionsDir: string; skillsDir?: string };

type DirectoryCheck =
  | { state: 'ok'; path: string }
  | { state: 'missing' }
  | { state: 'rejected' };

async function checkoutRoot(cwd: string): Promise<string | undefined> {
  try {
    const root = await realpath(cwd);
    return (await lstat(root)).isDirectory() ? root : undefined;
  } catch {
    return undefined;
  }
}

async function containedDirectory(root: string, parent: string, name: string): Promise<DirectoryCheck> {
  const target = join(parent, name);
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'missing' } : { state: 'rejected' };
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return { state: 'rejected' };
  try {
    const real = await realpath(target);
    if (!within(parent, real) || real === parent || !within(root, real) || real === root) {
      return { state: 'rejected' };
    }
    return { state: 'ok', path: real };
  } catch {
    return { state: 'rejected' };
  }
}

async function instructionsNeedPointer(root: string, dir?: string): Promise<boolean> {
  const source = join(root, 'CLAUDE.md');
  let info;
  try {
    info = await lstat(source);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  if (!dir || info.isSymbolicLink() || !info.isFile()) return true;
  try {
    const real = await realpath(source);
    if (!within(root, real) || real === root) return true;
    const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let task: Buffer;
    try {
      const opened = await handle.stat();
      if (!opened.isFile()) return true;
      task = await handle.readFile();
    } finally {
      await handle.close();
    }
    const instructions = join(dir, 'AGENTS.md');
    const account = await readFile(instructions).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    const contents = account?.length ? Buffer.concat([account, Buffer.from('\n\n'), task]) : task;
    const draft = join(dir, '.switchboard-instructions');
    await writeFile(draft, contents, { mode: 0o600, flag: 'wx' });
    await rename(draft, instructions);
    return false;
  } catch {
    return true;
  }
}

async function linkSkill(source: string, dir: string, name: string) {
  for (let suffix = 1; ; suffix++) {
    const entry = suffix === 1 ? name : `${name}-${suffix}`;
    try {
      await symlink(source, join(dir, entry));
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

async function validateSkillBundle(root: string, skillsRoot: string, name: string): Promise<string | undefined> {
  const bundle = await containedDirectory(root, skillsRoot, name);
  if (bundle.state !== 'ok') return undefined;
  const realSkill = bundle.path;
  try {
    const manifest = join(realSkill, 'SKILL.md');
    const manifestInfo = await lstat(manifest);
    if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) return undefined;
    const realManifest = await realpath(manifest);
    if (!within(realSkill, realManifest) || realManifest === realSkill || !within(root, realManifest)) {
      return undefined;
    }
    const handle = await open(manifest, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) return undefined;
    } finally {
      await handle.close();
    }

    const stack = [realSkill];
    const seen = new Set([realSkill]);
    while (stack.length) {
      const current = stack.pop()!;
      for (const child of await readdir(current, { withFileTypes: true })) {
        if (child.isSymbolicLink()) return undefined;
        const childPath = join(current, child.name);
        const childInfo = await lstat(childPath);
        if (childInfo.isSymbolicLink()) return undefined;
        const realChild = await realpath(childPath);
        if (!within(current, realChild) || realChild === current || !within(realSkill, realChild) || !within(root, realChild)) {
          return undefined;
        }
        if (childInfo.isDirectory()) {
          if (seen.has(realChild)) return undefined;
          seen.add(realChild);
          stack.push(realChild);
        } else if (!childInfo.isFile()) {
          return undefined;
        }
      }
    }
    return realSkill;
  } catch {
    return undefined;
  }
}

async function skillsNeedPointer(root: string, dir?: string): Promise<boolean> {
  const claude = await containedDirectory(root, root, '.claude');
  if (claude.state === 'missing') return false;
  if (claude.state === 'rejected') return true;
  const skills = await containedDirectory(root, claude.path, 'skills');
  if (skills.state === 'missing') return false;
  if (skills.state === 'rejected') return true;

  let entries;
  try {
    entries = await readdir(skills.path, { withFileTypes: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  const bundles = entries.filter(entry => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()));
  if (!bundles.length) return false;
  if (!dir) return true;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  } catch {
    return true;
  }

  let needsPointer = false;
  for (const { name } of bundles) {
    try {
      const skill = await validateSkillBundle(root, skills.path, name);
      if (!skill) {
        needsPointer = true;
        continue;
      }
      await linkSkill(skill, dir, name);
    } catch {
      needsPointer = true;
    }
  }
  return needsPointer;
}

/** Expose the task inputs independently so a partial failure preserves native context. */
export async function taskContextPointer(cwd: string, destination?: Destination): Promise<string | undefined> {
  const root = await checkoutRoot(cwd);
  if (!root) return platformInstructions;
  const [instructions, skills] = await Promise.all([
    instructionsNeedPointer(root, destination?.instructionsDir),
    skillsNeedPointer(root, destination?.skillsDir),
  ]);
  return instructions && skills ? platformInstructions : instructions ? instructionsOnly : skills ? skillsOnly : undefined;
}

export function prependContextPointer(prompt: string, pointer?: string): string {
  return pointer ? `${pointer}\n\n${prompt}` : prompt;
}

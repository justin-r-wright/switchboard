import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync, type Stats,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

export function atomicJson(path: string, value: unknown, publish = renameSync): void {
  privateDirectory(dirname(path));
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    publish(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export class InvalidPrivateFileError extends Error {}

function validatePrivateFile(info: Stats, requireMode: boolean): void {
  if (!info.isFile() || info.uid !== process.getuid?.()) {
    throw new InvalidPrivateFileError('state file must be regular and owned by the current user');
  }
  if (requireMode && (info.mode & 0o777) !== 0o600) {
    throw new InvalidPrivateFileError('state file must have mode 0600');
  }
}

export function readPrivate(path: string, { readOnly = false, maxBytes, requireMode = false }:
  { readOnly?: boolean; maxBytes?: number; requireMode?: boolean } = {}): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') return;
    if (code === 'ELOOP') throw new InvalidPrivateFileError('state file must not be a symbolic link', { cause: error });
    if (code === 'EACCES') {
      // A wrong-owner file can deny the open before fstat can check its metadata.
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (info) validatePrivateFile(info, requireMode);
    }
    throw error;
  }
  try {
    const info = fstatSync(fd);
    validatePrivateFile(info, requireMode);
    if (!readOnly && (info.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    if (maxBytes !== undefined) {
      if (info.size > maxBytes) throw new InvalidPrivateFileError('state file is too large');
      const bytes = Buffer.alloc(maxBytes + 1);
      let count = 0;
      while (count < bytes.length) {
        const read = readSync(fd, bytes, count, bytes.length - count, null);
        if (!read) break;
        count += read;
      }
      if (count > maxBytes) throw new InvalidPrivateFileError('state file is too large');
      return bytes.toString('utf8', 0, count);
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

// A process can only reap the exact dead owner's marker it observed. The
// empty directory then excludes new writers until that reaper removes it.
function reapLock(lock: string): void {
  try {
    for (const owner of readdirSync(lock)) {
      if (!/^\d+-[a-f0-9-]+$/.test(owner)) continue;
      try {
        process.kill(Number(owner.split('-')[0]), 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue;
        rmdirSync(join(lock, owner));
        rmdirSync(lock);
      }
    }
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

export async function withLock<T>(path: string, write: () => T | Promise<T>,
  { timeoutMs = 5000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
  signal?.throwIfAborted();
  privateDirectory(dirname(path));
  const lock = `${path}.lock`;
  const marker = `${process.pid}-${randomUUID()}`;
  const candidate = `${lock}.${marker}`;
  mkdirSync(join(candidate, marker), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      signal?.throwIfAborted();
      try {
        // POSIX rename cannot replace another writer's nonempty directory.
        renameSync(candidate, lock);
        break;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        reapLock(lock);
        if (Date.now() >= deadline) throw new Error(`Timed out locking ${path}`);
        await delay(15, undefined, { signal });
      }
    }
    try {
      return await write();
    } finally {
      rmdirSync(join(lock, marker));
      try {
        rmdirSync(lock);
      } catch (error) {
        // A new writer may have acquired the empty directory atomically.
        if (!['ENOENT', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    }
  } finally {
    rmSync(candidate, { recursive: true, force: true });
  }
}

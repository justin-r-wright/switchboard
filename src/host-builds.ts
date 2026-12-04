import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { currentGatewayBuild, gatewayBuild, gatewayPrefix, releaseIdPattern } from './gateway.js';
import { redact } from './redact.js';
import { statePath } from './state.js';
import { atomicJson, privateDirectory, readPrivate } from './storage.js';

type HostProcess = {
  pid: number;
  started: string;
  build: string;
  host: string;
};

const filePattern = /^([1-9]\d{0,9})-[a-f0-9-]{36}\.json$/;
const hostDirectory = gatewayPrefix && statePath(
  `host-builds/${createHash('sha256').update(gatewayPrefix).digest('hex')}`,
);

function privateRegistry(create = false): string | undefined {
  if (!hostDirectory) return;
  const root = statePath('host-builds');
  for (const dir of [statePath(''), root, hostDirectory]) {
    if (create) privateDirectory(dir);
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info?.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) return;
  }
  return hostDirectory;
}

function processStarts(): Map<number, string> | undefined {
  try {
    const output = execFileSync('/bin/ps', ['-ax', '-o', 'pid=,uid=,lstart='], {
      encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC0' }, timeout: 1000, maxBuffer: 1024 ** 2,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const starts = new Map<number, string>();
    for (const line of output.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S.*)$/.exec(line);
      if (match && Number(match[2]) === process.getuid?.()) starts.set(Number(match[1]), match[3].trim());
    }
    // An incomplete or unsupported process listing must not invalidate registrations.
    if (starts.has(process.pid)) return starts;
  } catch { /* Process inspection is advisory. */ }
}

export function registerAcpHost() {
  const build = gatewayBuild;
  if (!build) return;
  let dir: string | undefined;
  try { dir = privateRegistry(true); } catch { /* advisory */ }
  const started = dir && processStarts()?.get(process.pid);
  if (!dir || !started) return;
  const path = join(dir, `${process.pid}-${randomUUID()}.json`);
  const setHost = (name?: string) => {
    const host = name ? redact(name.replace(/\p{Cf}/gu, '').trim()) || 'ACP host' : 'ACP host';
    try { atomicJson(path, { pid: process.pid, started, build, host } satisfies HostProcess); } catch { /* advisory */ }
  };
  setHost();
  return {
    setHost,
    close() {
      try { rmSync(path, { force: true }); } catch { /* advisory */ }
    },
  };
}

export function staleHostWarnings(): string[] {
  const current = currentGatewayBuild();
  if (!current) return [];
  try {
    const dir = privateRegistry();
    if (!dir) return [];
    const entries = readdirSync(dir).sort().filter(file => filePattern.test(file));
    const starts = entries.length ? processStarts() : undefined;
    if (!starts) return [];
    const warnings: string[] = [];
    for (const file of entries) {
      const path = join(dir, file);
      try {
        const info = lstatSync(path);
        if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 4096) continue;
        const record = JSON.parse(readPrivate(path, { readOnly: true }) ?? 'null') as HostProcess | null;
        if (!record || record.pid !== Number(filePattern.exec(file)![1]) || typeof record.started !== 'string' ||
            typeof record.build !== 'string' || !releaseIdPattern.test(record.build) ||
            typeof record.host !== 'string' || !record.host || /[\p{Cc}\p{Cf}]/u.test(record.host)) continue;
        if (starts.get(record.pid) !== record.started) {
          rmSync(path, { force: true });
        } else if (record.build !== current) {
          warnings.push(`${record.host} (PID ${record.pid}) is running outdated Switchboard build ${record.build.slice(0, 8)}. Current build is ${current.slice(0, 8)}. Let existing work finish, then reconnect the host for a new session.`);
        }
      } catch { /* Ignore unreadable or concurrently removed records. */ }
    }
    return warnings;
  } catch {
    return [];
  }
}

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { gatewayActivation, gatewayActivations, gatewayBuild, gatewayPrefix, isRetainedGatewayBuild, releaseIdPattern } from './gateway.js';
import { redact } from './redact.js';
import { acpRunCheckpoints, statePath } from './state.js';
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

type Process = { started: string; args?: string };

function processes(includeArgs = false): Map<number, Process> | undefined {
  try {
    const output = execFileSync('/bin/ps', ['-x', '-ww', '-o', `pid=,uid=,lstart=${includeArgs ? ',args=' : ''}`], {
      encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC0' }, timeout: 1000, maxBuffer: 4 * 1024 ** 2,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const rows = new Map<number, Process>();
    for (const line of output.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d{1,2} \d{2}:\d{2}:\d{2} \d{4})(?:\s+(.*))?\s*$/.exec(line);
      if (match && Number(match[2]) === process.getuid?.()) rows.set(Number(match[1]), { started: match[3], args: match[4] });
    }
    // An incomplete or unsupported process listing must not invalidate registrations.
    if (rows.has(process.pid)) return rows;
  } catch { /* Process inspection is advisory. */ }
}

function hostLabel(name?: string): string {
  if (typeof name !== 'string') return 'ACP host';
  return redact(name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 120)) || 'ACP host';
}

export function registerAcpHost() {
  const build = gatewayBuild;
  if (!build) return;
  let dir: string | undefined;
  try { dir = privateRegistry(true); } catch { /* advisory */ }
  const started = dir && processes()?.get(process.pid)?.started;
  if (!dir || !started) return;
  const path = join(dir, `${process.pid}-${randomUUID()}.json`);
  const setHost = (name?: string) => {
    const host = hostLabel(name);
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

function reportingHosts(rows: Map<number, Process>): Map<number, Omit<HostProcess, 'started'>> {
  const hosts = new Map<number, Omit<HostProcess, 'started'>>();
  try {
    const dir = privateRegistry();
    if (!dir) return hosts;
    for (const file of readdirSync(dir).sort()) {
      const pid = filePattern.exec(file)?.[1];
      if (!pid) continue;
      const path = join(dir, file);
      try {
        const info = lstatSync(path);
        if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 4096) continue;
        const record = JSON.parse(readPrivate(path, { readOnly: true }) ?? 'null') as HostProcess | null;
        if (!record || record.pid !== Number(pid) || typeof record.started !== 'string' ||
            typeof record.build !== 'string' || !releaseIdPattern.test(record.build) ||
            typeof record.host !== 'string' || !record.host || /[\p{Cc}\p{Cf}]/u.test(record.host)) continue;
        if (rows.get(record.pid)?.started !== record.started) {
          rmSync(path, { force: true });
        } else {
          hosts.set(record.pid, record);
        }
      } catch { /* Ignore unreadable or concurrently removed records. */ }
    }
  } catch { /* A missing registry does not rule out a legacy worker. */ }
  return hosts;
}

function acpEntry(args: string, prefix: string): { build?: string } | undefined {
  // ps flattens argv, so compare the complete entry path (which may contain spaces).
  const node = args.startsWith(`${process.execPath} `) ? process.execPath
    : /^(?:\/\S+\/)?node(?:js)?(?= )/.exec(args)?.[0];
  if (!node) return;
  const entry = /^(?:-- )?(.+) acp(?: [a-zA-Z0-9_-]+)?$/.exec(args.slice(node.length + 1))?.[1];
  if (!entry || !isAbsolute(entry)) return;
  const launcher = join(prefix, 'bin', 'switchboard');
  if (entry === launcher) return {};
  const root = join(prefix, 'releases') + '/';
  if (entry.startsWith(root)) {
    const [build, ...file] = entry.slice(root.length).split('/');
    if (releaseIdPattern.test(build) && file.join('/') === 'dist/cli.js') return { build };
  }
  try {
    if (realpathSync(entry) === realpathSync(launcher)) return {};
  } catch { /* A missing or unreadable path is not a known launcher. */ }
}

const reconnect = 'Let existing work finish, then reconnect the host for a new session.';
const restart = 'Let existing work finish, then restart the host to reconnect on the current build.';

export function staleHostWarnings(): string[] {
  const current = gatewayActivation();
  const prefix = gatewayPrefix;
  if (!prefix || !current) return [];
  const rows = processes(true);
  if (!rows) return [];
  const hosts = reportingHosts(rows);
  const activations = gatewayActivations(current);
  const legacy = [...rows].flatMap(([pid, row]) => {
    const entry = !hosts.has(pid) && row.args && acpEntry(row.args, prefix);
    return entry ? [{ pid, started: Date.parse(`${row.started} UTC`), entry }] : [];
  });
  const checkpoints = legacy.length ? acpRunCheckpoints() : [];
  const legacyWarnings: string[] = [];
  for (const { pid, started, entry } of legacy) {
    const checkpoint = checkpoints.find(run => run.pid === pid && typeof run.started === 'string' && Date.parse(run.started) >= started &&
      // Checkpoints are shared by all installs. A known build must exist in this install.
      run.build && isRetainedGatewayBuild(run.build));
    const beforeStart = activations.findLast(activation => activation.at <= started);
    const duringStart = activations.some(activation => activation.at > started && activation.at < started + 1000);
    const build = entry.build ?? checkpoint?.build ?? (duringStart ? undefined : beforeStart?.build);
    if (build && build !== current.build) {
      legacyWarnings.push(`${hostLabel(checkpoint?.host)} (PID ${pid}) is running outdated Switchboard build ${build.slice(0, 8)}. Current build is ${current.build.slice(0, 8)}. ${restart}`);
    } else if (!build && started < current.at && activations.length > 1) {
      legacyWarnings.push(`ACP host (PID ${pid}) may be running an outdated Switchboard build. Current build is ${current.build.slice(0, 8)}. ${restart}`);
    }
  }
  return [
    ...[...hosts.values()].filter(record => record.build !== current.build).map(record =>
      `${record.host} (PID ${record.pid}) is running outdated Switchboard build ${record.build.slice(0, 8)}. Current build is ${current.build.slice(0, 8)}. ${reconnect}`),
    ...legacyWarnings,
  ];
}

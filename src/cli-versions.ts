import { spawn } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { testedMajor } from './adapters/opencode-go.js';
import { defaultBins, environment, killTree } from './adapters/process.js';
import { absoluteAccount } from './config.js';
import { childCwd, childPath, resolveExecutable } from './executables.js';
import { createStreamRedactor, redact } from './redact.js';
import {
  activeRuns, clearUpdating, cliUpdateTimeoutMs, markUpdating, readRuns, statePath, updatingProvider,
  type ActiveRun, type RunLog,
} from './state.js';
import { atomicJson, readPrivate, withLock } from './storage.js';
import type { Account, Config, Provider } from './types.js';

const cacheMs = 6 * 60 * 60_000;
const versionTimeoutMs = 8000;
const maxOutput = 64 * 1024;
const maxLookup = 1024 * 1024;
const maxUnterminatedOutput = 1024 * 1024;
const safeName = /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/;
const installedVersion = /(\d+)\.(\d+)\.(\d+)(-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?/;
const releaseVersion = new RegExp(`^${installedVersion.source}$`);
const verbs: Record<Provider, string> = { claude: 'update', codex: 'update', 'opencode-go': 'upgrade', agy: 'update' };
const providers = Object.keys(verbs) as Provider[];
const testedMajors: Partial<Record<Provider, bigint>> = { 'opencode-go': BigInt(testedMajor) };

type Method = 'npm' | 'brew' | 'brew-cask' | 'claude-native' | 'self' | 'unknown';
type Tool = { tool: string; provider: Provider; bin: string; account: Account };
type Latest = { method: Method; latest?: string; selfStatus?: { success: boolean; message?: string } };
export type LatestLookup = (tool: Tool) => Promise<Latest>;
type Reading = Latest & { tool: Tool; installed?: string; error?: string };
type Trust = { tap: string; command: string };
type Result = {
  from?: string; to?: string; code: number | null; output: string; finishedAt: string; reason?: string; trust?: Trust;
};
type RunOptions = { file?: string; env?: NodeJS.ProcessEnv };
type Wait = { tool: string; key: string; since: string; confirmedMajor?: string };
type UpdateChoices = { confirmActive: boolean; confirmMajor: boolean; whenIdle: boolean };
export type IdleTimings = { everyMs?: number; quietMs?: number; freshMs?: number };

function resolveBin(account: Account): string | undefined {
  const resolved = resolveExecutable(account.bin ?? defaultBins[account.provider]);
  if (!resolved) return undefined;
  try {
    const real = realpathSync(resolved);
    if (!statSync(real).isFile()) return undefined;
    accessSync(real, constants.X_OK);
    return real;
  } catch {
    return undefined;
  }
}

function toolsFor(accounts: Account[]): Tool[] {
  const bins = new Map<string, Tool>();
  const counts = new Map<Provider, number>();
  for (const saved of accounts) {
    const account = absoluteAccount(saved);
    const { provider } = account;
    const bin = resolveBin(account);
    if (!bin || bins.has(bin)) continue;
    bins.set(bin, { tool: defaultBins[provider], provider, bin, account });
    counts.set(provider, (counts.get(provider) ?? 0) + 1);
  }
  return [...bins.values()].map(tool => counts.get(tool.provider) === 1 ? tool :
    { ...tool, tool: `${tool.tool}:${tool.account.id}` });
}

export function detectMethod(bin: string, provider: Provider): { method: Method; name?: string } {
  if (provider === 'agy') return { method: 'self' };
  const parts = bin.split(sep);
  const modules = parts.lastIndexOf('node_modules');
  const cellar = parts.lastIndexOf('Cellar');
  const caskroom = parts.lastIndexOf('Caskroom');
  const root = Math.max(modules, cellar, caskroom);
  if (root >= 0) {
    const method = root === modules ? 'npm' : root === cellar ? 'brew' : 'brew-cask';
    const scoped = method === 'npm' && parts[root + 1]?.startsWith('@');
    const name = parts.slice(root + 1, root + (scoped ? 3 : 2)).join('/');
    if (parts.length > root + (scoped ? 3 : 2) && safeName.test(name) &&
        !name.split('/').some(part => part === '.' || part === '..')) return { method, name };
    return { method: 'unknown' };
  }
  if (provider === 'claude' && bin.includes('/.local/share/claude/versions/')) {
    return { method: 'claude-native', name: '@anthropic-ai/claude-code' };
  }
  return { method: 'unknown' };
}

const lookupSeconds = 5;
const maxRedirects = 3;
const certificateCodes = /CERT|ISSUER|SIGNATURE|ALTNAME/;
const offlineCodes = new Set(['ENOTFOUND', 'EAI_AGAIN']);
const connectCodes = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
]);

// Name the real cause; Node's fetch only says "fetch failed" and keeps the reason in `cause`.
function lookupFailure(host: string, error: unknown): Error {
  const failure = error as { name?: string; message?: string; cause?: { code?: unknown; message?: unknown } } | undefined;
  if (failure?.name === 'TimeoutError' || failure?.name === 'AbortError') {
    return new Error(`${host} didn't answer within ${lookupSeconds} seconds. Try again later.`);
  }
  const code = typeof failure?.cause?.code === 'string' ? failure.cause.code : undefined;
  if (code && offlineCodes.has(code)) return new Error(`Couldn't find ${host}. Check your internet connection.`);
  if (code && connectCodes.has(code)) {
    return new Error(`Couldn't connect to ${host} (${code}). Check your internet connection or proxy.`);
  }
  if (code && certificateCodes.test(code)) {
    return new Error(`Couldn't verify the certificate for ${host} (${code}). ` +
      "Check your proxy and any SSL_CERT_FILE in Switchboard's environment, then restart Switchboard.");
  }
  const detail = typeof failure?.cause?.message === 'string' ? failure.cause.message : failure?.message;
  return new Error(`Couldn't reach ${host}${detail ? `: ${detail}` : ''}${code ? ` (${code})` : ''}. ` +
    'Check your internet connection or proxy.');
}

async function lookupResponse(url: string) {
  let target = new URL(url);
  const signal = AbortSignal.timeout(lookupSeconds * 1000);
  for (let hops = 0; ; hops++) {
    const response = await fetch(target.href, { signal, redirect: 'manual' })
      .catch((error: unknown) => { throw lookupFailure(target.host, error); });
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, host: target.host };
    await response.body?.cancel();
    const location = response.headers.get('location');
    let next: URL | undefined;
    try { next = location ? new URL(location, target) : undefined; } catch {}
    if (!next) throw new Error(`${target.host} sent a redirect without a valid address.`);
    // A moved repository or package stays on the same site; anything else is refused.
    if (next.protocol !== 'https:' || next.host !== target.host) {
      throw new Error(`${target.host} redirected the update check to an address Switchboard won't follow.`);
    }
    if (hops >= maxRedirects) throw new Error(`${target.host} redirected the update check too many times.`);
    target = next;
  }
}

async function lookupText(url: string) {
  const { response, host } = await lookupResponse(url);
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    const next = response.status === 429 || response.status >= 500 ? ' Try again later.'
      : response.status >= 400 ? ' Switchboard may need an update.' : '';
    throw new Error(`${host} returned HTTP ${response.status}.${next}`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read().catch((error: unknown) => { throw lookupFailure(host, error); });
      if (done) break;
      size += value.byteLength;
      if (size > maxLookup) {
        throw new Error(`${host} sent more than 1 MB for the update check. Switchboard may need an update.`);
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return { text: Buffer.concat(chunks).toString('utf8'), host };
}

async function lookupJson(url: string) {
  const { text, host } = await lookupText(url);
  return { data: JSON.parse(text), host };
}

function missingVersion(host: string) {
  return new Error(`${host} didn't return a version for the update check. Switchboard may need an update.`);
}

async function agyStatus(home: string): Promise<Latest['selfStatus']> {
  const path = join(home, '.gemini', 'antigravity-cli', 'updater', 'update_status.json');
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!file) return;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxLookup) throw new Error('Invalid agy update status file');
    const data = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(data);
    const status = JSON.parse(data.toString('utf8', 0, bytesRead));
    if (typeof status?.success !== 'boolean') throw new Error('Invalid agy update status');
    return { success: status.success, message: typeof status.message === 'string' ? status.message : undefined };
  } finally {
    await file.close();
  }
}

export const lookupLatest: LatestLookup = async tool => {
  const { method, name } = detectMethod(tool.bin, tool.provider);
  if (method === 'self') return { method, selfStatus: await agyStatus(tool.account.home) };
  if (!name) return { method };
  // OpenCode 1's Homebrew migration installs this tap formula, which has no Core API entry.
  if (tool.provider === 'opencode-go' && method === 'brew' && name === 'opencode-v2') {
    const { text: formula, host } = await lookupText('https://raw.githubusercontent.com/anomalyco/homebrew-tap/master/opencode-v2.rb');
    const version = /^\s*version "([^"]+)"/m.exec(formula)?.[1];
    if (!version || !releaseVersion.test(version)) throw missingVersion(host);
    return { method, latest: version };
  }
  const { data, host } = method === 'npm' || method === 'claude-native'
    ? await lookupJson(`https://registry.npmjs.org/-/package/${encodeURIComponent(name)}/dist-tags`)
    : await lookupJson(`https://formulae.brew.sh/api/${method === 'brew' ? 'formula' : 'cask'}/${encodeURIComponent(name)}.json`);
  const version = method === 'brew' ? data?.versions?.stable : method === 'brew-cask' ? data?.version : data?.latest;
  if (typeof version !== 'string') throw missingVersion(host);
  return { method, latest: version };
};

function outputTail(buffer: Buffer): Buffer {
  let offset = Math.max(0, buffer.length - maxOutput);
  while ((buffer[offset] & 0xc0) === 0x80) offset++;
  return buffer.subarray(offset);
}

// A carriage return or a jump back to the line start (clack spinners send ESC[999D ESC[J) redraws the line.
const lineRedraw = /\r(?!\n)|\x1b\[(?:\d*G|\d{3,}D|2K)/;
const terminalSequence = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]?/g;
const controlCharacter = /[\x00-\x08\x0b-\x1f\x7f]/g;

/** CLI output as plain text: escape sequences removed and each redrawn line reduced to what it last showed. */
export function plainTerminalText(text: string): string {
  return text.replaceAll('\r\n', '\n').split('\n').map(line => {
    const frames = line.split(lineRedraw).map(frame => frame.replace(terminalSequence, '').replace(controlCharacter, ''));
    return frames.findLast(frame => frame.trim()) ?? '';
  }).join('\n');
}

const maxReason = 300;
const tapName = /^[A-Za-z0-9][\w-]*\/[\w-]+(?:\.[\w-]+)*$/;

/** Homebrew's own error line and, for an untrusted tap, the command that trusts it. */
export function brewFailure(output: string): { reason?: string; trust?: Trust } {
  // Clack-style CLIs such as OpenCode wrap a failed command's detail behind a "│" gutter.
  const lines = output.split('\n').map(line => line.replace(/^\s*│\s*/, '').trim());
  const start = lines.findIndex(line => line.startsWith('Error: '));
  let reason: string | undefined;
  if (start !== -1) {
    const end = lines.findIndex((line, index) => index > start && !line);
    reason = lines.slice(start, end === -1 ? undefined : end).slice(0, 6).join(' ').slice('Error: '.length).trim();
    if (reason.length > maxReason) reason = `${reason.slice(0, maxReason - 1)}…`;
  }
  const tap = /\buntrusted tap (\S+?)\.?(?=\s|$)/.exec(lines.join(' '))?.[1];
  return {
    ...reason && { reason },
    ...tap && tapName.test(tap) && { trust: { tap, command: `brew trust ${tap}` } },
  };
}

function brewInstall(bin: string, provider: Provider) {
  const { method, name } = detectMethod(bin, provider);
  if ((method !== 'brew' && method !== 'brew-cask') || !name) return;
  const parts = bin.split(sep);
  const prefix = parts.slice(0, parts.lastIndexOf(method === 'brew' ? 'Cellar' : 'Caskroom')).join(sep) || sep;
  return { method, name, brew: join(prefix, 'bin', 'brew') };
}

// Homebrew keeps trusted taps in $XDG_CONFIG_HOME/homebrew (or ~/.homebrew). A Homebrew update uses the value
// Switchboard started with, not the account folder OpenCode is given, so `brew trust` in Terminal applies to it.
function updateEnv(tool: Tool): NodeJS.ProcessEnv {
  return brewInstall(tool.bin, tool.provider) ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME } : {};
}

const brewInfoTimeoutMs = 30_000;

/** Asks Homebrew (read-only) why it can't load the formula when the CLI's own output doesn't say. */
async function brewInfo(tool: Tool): Promise<string | undefined> {
  const install = brewInstall(tool.bin, tool.provider);
  if (!install) return;
  try {
    accessSync(install.brew, constants.X_OK);
  } catch {
    return;
  }
  const args = ['info', ...(install.method === 'brew-cask' ? ['--cask'] : []), install.name];
  const env = { ...updateEnv(tool), HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_ENV_HINTS: '1' };
  const { code, output } = await runCli(tool, args, brewInfoTimeoutMs, 'tail', { file: install.brew, env });
  if (code !== 0 && output.trim()) return `brew ${args.join(' ')}\n${output.trim()}`;
}

function runCli(tool: Tool, args: string[], timeout: number, keep: 'head' | 'tail', options: RunOptions = {}) {
  return new Promise<{ code: number | null; output: string; error?: string }>(done => {
    const env = environment(tool.account, options.env);
    env.PATH = childPath(env.PATH);
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
    const child = spawn(options.file ?? tool.bin, args, {
      cwd: childCwd(), env, detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output: Buffer = Buffer.alloc(0);
    let error: string | undefined;
    let termination: Promise<void> | undefined;
    const flushers: (() => void)[] = [];
    for (const stream of [child.stdout, child.stderr]) {
      if (keep === 'tail') {
        const redactor = createStreamRedactor();
        let unterminated = 0;
        let omitted = false;
        const append = (text: string) => {
          if (text) output = outputTail(Buffer.concat([output, Buffer.from(text)]));
        };
        stream.setEncoding('utf8').on('data', (text: string) => {
          if (omitted) return;
          const end = text.lastIndexOf('\n');
          unterminated = end === -1 ? unterminated + text.length : text.length - end - 1;
          if (unterminated > maxUnterminatedOutput) {
            omitted = true;
            append('\nCLI output omitted after an oversized unterminated line\n');
          } else {
            // Redact before trimming so a secret's label survives long enough to recognize the value.
            append(redactor.push(text));
          }
        });
        flushers.push(() => { if (!omitted) append(redactor.flush()); });
      } else {
        stream.on('data', (chunk: Buffer) => {
          if (output.length < maxOutput) output = Buffer.concat([output, chunk.subarray(0, maxOutput - output.length)]);
        });
      }
    }
    child.once('error', (failure: NodeJS.ErrnoException) => { error = `Cannot start CLI (${failure.code ?? 'unknown'})`; });
    const timer = setTimeout(() => {
      error = 'CLI command timed out';
      termination = killTree(child);
    }, timeout).unref();
    child.once('close', code => {
      clearTimeout(timer);
      for (const flush of flushers) flush();
      void Promise.resolve(termination).then(() => done({
        code: error ? null : code, output: plainTerminalText(output.toString('utf8')), error,
      }));
    });
  });
}

async function readVersion(tool: Tool) {
  const { code, output, error } = await runCli(tool, ['--version'], versionTimeoutMs, 'head');
  const version = installedVersion.exec(output)?.[0];
  if (error) throw new Error(error);
  if (code !== 0) throw new Error(`Version check failed (exit ${code})\n${output}`);
  if (!version) throw new Error('Version check did not return a version');
  return version;
}

function notice({ method, installed, latest, selfStatus, tool }: Reading) {
  const current = installed && releaseVersion.exec(installed);
  const release = latest && releaseVersion.exec(latest);
  let major = false;
  let behind = false;
  let tested = false;
  if (method !== 'unknown' && current && release) {
    const currentParts = current.slice(1, 4).map(BigInt);
    const releaseParts = release.slice(1, 4).map(BigInt);
    major = currentParts[0] !== releaseParts[0];
    const change = releaseParts.findIndex((part, index) => part !== currentParts[index]);
    behind = !release[4] && (change === -1 ? Boolean(current[4]) : releaseParts[change] > currentParts[change]);
    tested = behind && major && releaseParts[0] === testedMajors[tool.provider];
  }
  const selfFailed = tool.provider === 'agy' && selfStatus?.success === false;
  return { behind, major, tested, canUpdate: selfFailed || (behind && (!major || tested)), version: latest ?? installed };
}

function latestMajor({ latest }: Reading) {
  return latest?.split('.')[0];
}

function updateArgs(reading: Reading) {
  const { provider } = reading.tool;
  const verb = verbs[provider];
  // OpenCode 1's regular upgrade stays on 1.x, even when Homebrew advertises 2.x.
  return provider === 'opencode-go' && notice(reading).tested ? [verb, '--major'] : [verb];
}

function dismissals(): Record<string, string> {
  return JSON.parse(readPrivate(statePath('cli-updates.json')) ?? '{}');
}

async function dismiss(tool: string, version: string) {
  const path = statePath('cli-updates.json');
  await withLock(path, () => atomicJson(path, { ...dismissals(), [tool]: version }));
}

type Snapshot = { checkedAt: string; readings: Reading[]; generation: number };

function toolKey({ tool, account }: Tool) {
  return JSON.stringify([tool, account.id, account.bin, account.home]);
}

const waitsPath = () => statePath('cli-update-waits.json');

function isWait(value: unknown): value is Wait {
  const wait = value as Partial<Wait> | null;
  return typeof wait?.tool === 'string' && typeof wait.key === 'string' &&
    typeof wait.since === 'string' && Number.isFinite(Date.parse(wait.since)) &&
    (wait.confirmedMajor === undefined || typeof wait.confirmedMajor === 'string');
}

// A wait only ever selects a tool built from the saved accounts; nothing in this file is run or used as a path.
function readWaits(): Wait[] {
  try {
    const saved: unknown = JSON.parse(readPrivate(waitsPath()) ?? '[]');
    return Array.isArray(saved) ? saved.filter(isWait) : [];
  } catch {
    return [];
  }
}

function isWaitFor(wait: Wait, tool: Tool) {
  return wait.tool === tool.tool && wait.key === toolKey(tool);
}

async function saveWait(tool: Tool, confirmedMajor?: string): Promise<Wait> {
  return withLock(waitsPath(), () => {
    const waits = readWaits();
    const since = waits.find(wait => isWaitFor(wait, tool))?.since ?? new Date().toISOString();
    const saved = { tool: tool.tool, key: toolKey(tool), since, confirmedMajor };
    atomicJson(waitsPath(), [...waits.filter(wait => wait.tool !== tool.tool), saved]);
    return saved;
  });
}

/** Returns whether this call removed a wait, so only one of a cancel and any number of servers can claim it. */
async function removeWaits(matches: (wait: Wait) => boolean): Promise<boolean> {
  return withLock(waitsPath(), () => {
    const waits = readWaits();
    const kept = waits.filter(wait => !matches(wait));
    if (kept.length === waits.length) return false;
    atomicJson(waitsPath(), kept);
    return true;
  });
}

// A run that hasn't picked a provider yet could still use any of them.
function usesProvider(run: ActiveRun, provider: Provider) {
  return !run.provider || run.provider === provider;
}

/** When a finished run last used the provider, or undefined if it never did. */
function lastUse({ attempts, ended }: Pick<RunLog, 'attempts' | 'ended'>, provider: Provider): string | undefined {
  // Like an active run, one that never picked a provider counts for all of them.
  if (!attempts.length) return ended;
  // An attempt holds its provider until the next one launches, and the last attempt until the run ends.
  const last = attempts.findLastIndex(attempt => attempt.provider === provider);
  return last === -1 ? undefined : attempts.slice(last + 1).find(attempt => attempt.started)?.started ?? ended;
}

// Finds runs too short for a pass to have seen. A run is logged before it stops being active, so read activeRuns() first.
function usedWithin(provider: Provider, ms: number) {
  const now = Date.now();
  return readRuns(Number.MAX_SAFE_INTEGER, { readOnly: true, logOrder: true })
    .flatMap(run => [run, ...run.fusion?.members ?? []])
    .some(run => {
      const age = now - Date.parse(lastUse(run, provider) ?? '');
      return age >= 0 && age < ms;
    });
}

const alreadyUpdating = { status: 409, data: { error: 'A CLI update is already running for this provider' } };

export function cliVersions(lookup: LatestLookup = lookupLatest, onUpgrade?: (provider: Provider) => void) {
  let cache: { key: string; snapshot: Snapshot } | undefined;
  let pending: { key: string; check: Promise<Snapshot> } | undefined;
  let generation = 0;
  const results = new Map<string, { latest?: string; result: Result }>();

  async function check(accounts: Account[], maxAge = cacheMs): Promise<Snapshot> {
    const key = JSON.stringify(accounts);
    while (pending) {
      const request = pending;
      const snapshot = await request.check;
      if (request.key === key && snapshot.generation === generation) return snapshot;
    }
    if (maxAge > 0 && cache?.key === key && Date.now() - Date.parse(cache.snapshot.checkedAt) < maxAge) return cache.snapshot;
    const checkedGeneration = generation;
    const checkedAt = new Date().toISOString();
    const request = Promise.all(toolsFor(accounts).map(async tool => {
      const [version, latest] = await Promise.allSettled([readVersion(tool), lookup(tool)]);
      const latestValue = latest.status === 'fulfilled' ? latest.value : detectMethod(tool.bin, tool.provider);
      const errors = [version, latest].flatMap(result => result.status === 'rejected'
        ? [result.reason instanceof Error ? result.reason.message : String(result.reason)] : []);
      if ('selfStatus' in latestValue && latestValue.selfStatus?.success === false && latestValue.selfStatus.message) {
        errors.push(latestValue.selfStatus.message);
      }
      return {
        tool, ...latestValue, installed: version.status === 'fulfilled' ? version.value : undefined,
        error: errors.length ? redact(errors.join('\n')) : undefined,
      };
    })).then(readings => {
      const snapshot = { checkedAt, readings, generation: checkedGeneration };
      if (generation === checkedGeneration) cache = { key, snapshot };
      return snapshot;
    }).finally(() => { pending = undefined; });
    pending = { key, check: request };
    const snapshot = await request;
    return generation === checkedGeneration ? snapshot : check(accounts);
  }

  function view(reading: Reading, runs: ActiveRun[], dismissedVersions: Record<string, string>, waits: Wait[]) {
    const { tool, provider, bin, account } = reading.tool;
    const { method, installed, latest, error } = reading;
    const { behind, major, tested, canUpdate, version } = notice(reading);
    const previous = results.get(toolKey(reading.tool));
    const result = latest === undefined || previous?.latest === latest ? previous?.result : undefined;
    const updating = updatingProvider(provider)?.tool === tool;
    const wait = updating ? undefined : waits.find(wait => isWaitFor(wait, reading.tool));
    const commandBin = account.bin === undefined ? defaultBins[provider] : `'${bin.replaceAll("'", "'\\''")}'`;
    return {
      tool, provider, bin, method, installed, latest, behind, major, tested,
      updateCommand: `${commandBin} ${updateArgs(reading).join(' ')}`, canUpdate,
      dismissed: version !== undefined && dismissedVersions[tool] === version,
      activeRuns: runs.filter(run => usesProvider(run, provider)),
      status: updating ? 'updating' : wait ? 'waiting' : result ? result.code === 0 ? 'done' : 'failed' : 'idle',
      waiting: wait && { since: wait.since },
      result: updating || wait ? undefined : result, error,
    };
  }

  async function list(accounts: Account[], force: boolean) {
    const { checkedAt, readings } = await check(accounts, force ? 0 : cacheMs);
    const runs = activeRuns();
    const dismissed = dismissals();
    const waits = readWaits();
    return { checkedAt, tools: readings.map(reading => view(reading, runs, dismissed, waits)) };
  }

  async function update(accounts: Account[], id: string, { confirmActive, confirmMajor, whenIdle }: UpdateChoices,
    isCurrent: () => boolean) {
    const { readings } = await check(accounts);
    const reading = readings.find(reading => reading.tool.tool === id);
    if (!reading) return { status: 400, data: { error: 'Unknown CLI tool' } };
    const { tool, provider } = reading.tool;
    if (updatingProvider(provider)) return alreadyUpdating;
    const { canUpdate, major } = notice(reading);
    if (!canUpdate) return { status: 400, data: { error: 'This CLI update is unavailable.' } };
    if (major && !confirmMajor) return { status: 400, data: { error: 'Confirm the major update first.' } };
    return startUpdate(reading, isCurrent, async activeRuns => {
      // Asking again keeps a wait that is only seeing out its quiet time.
      if (whenIdle && (activeRuns.length || readWaits().some(wait => isWaitFor(wait, reading.tool)))) {
        const { since } = await saveWait(reading.tool, major ? latestMajor(reading) : undefined);
        return { status: 202, data: { tool, waiting: { since }, activeRuns } };
      }
      if (activeRuns.length && !confirmActive) return { status: 409, data: { activeRuns } };
      await removeWaits(wait => wait.tool === tool);
    });
  }

  /** Starts an update unless `hold` answers otherwise. New runs wait for the marker, so none can start while it decides. */
  async function startUpdate<Held>(reading: Reading, isCurrent: () => boolean,
    hold: (activeRuns: ActiveRun[]) => Promise<Held | undefined>) {
    const { tool, provider, bin, account } = reading.tool;
    const marker = await markUpdating(provider, tool);
    if (!marker) return alreadyUpdating;
    let started = false;
    try {
      const row = view(reading, activeRuns(), dismissals(), []);
      if (!row.canUpdate || row.dismissed || !isCurrent() || resolveBin(account) !== bin) {
        return { status: 400, data: { error: 'This CLI update is unavailable. Check for updates again.' } };
      }
      const held = await hold(row.activeRuns);
      if (held) return held;
      started = true;
      void finishUpdate(reading).finally(() => clearUpdating(provider, marker)).catch(() => {});
      return { status: 202, data: { tool } };
    } finally {
      if (!started) await clearUpdating(provider, marker);
    }
  }

  async function finishUpdate(reading: Reading) {
    const { tool } = reading;
    const from = reading.installed;
    let code: number | null = null;
    let output = '';
    let to: string | undefined;
    let failure: ReturnType<typeof brewFailure> = {};
    try {
      const exit = await runCli(tool, updateArgs(reading), cliUpdateTimeoutMs, 'tail', { env: updateEnv(tool) });
      code = exit.code;
      output = exit.output;
      if (exit.error) output = `${output}\n${exit.error}`;
      if (code !== 0 && brewInstall(tool.bin, tool.provider)) {
        failure = brewFailure(output);
        if (!failure.reason) {
          const details = await brewInfo(tool);
          if (details) output = `${output.trimEnd()}\n\n${details}`;
          failure = brewFailure(output);
        }
      }
      const bin = resolveBin(tool.account);
      if (bin) {
        to = await readVersion({ ...tool, bin }).catch((error: Error) => {
          output += `\n${error.message}`;
          return undefined;
        });
      } else {
        output += '\nCLI executable was not found after updating';
      }
      if (code === 0 && notice(reading).tested && to?.split('.')[0] !== latestMajor(reading)) {
        code = 1;
        output += '\nThe expected major version was not installed.';
      } else if (code === 0 && from !== undefined && to === from) {
        output += '\nAlready up to date';
        const version = notice(reading).version;
        if (version) await dismiss(tool.tool, version);
      }
    } catch (error) {
      output += `\n${error instanceof Error ? error.message : String(error)}`;
    } finally {
      const safeOutput = outputTail(Buffer.from(redact(output))).toString('utf8');
      results.set(toolKey(tool), {
        latest: reading.latest,
        result: {
          from, to, code, output: safeOutput, finishedAt: new Date().toISOString(),
          ...failure.reason && { reason: redact(failure.reason) },
          ...failure.trust && { trust: failure.trust },
        },
      });
      generation++;
      cache = undefined;
      if (to && to !== from) onUpgrade?.(tool.provider);
    }
  }

  async function dismissVersion(accounts: Account[], tool: string, version: string) {
    const { readings } = await check(accounts);
    const reading = readings.find(reading => reading.tool.tool === tool);
    if (!reading || notice(reading).version !== version) return false;
    await dismiss(tool, version);
    await removeWaits(wait => wait.tool === tool);
    return true;
  }

  function cancelWait(tool: string) {
    return removeWaits(wait => wait.tool === tool);
  }

  /** Installs each waiting update once its provider has had no Switchboard runs for a while. */
  function installWhenIdle(read: () => { config: Config; revision: string },
    { everyMs = 5000, quietMs = 30_000, freshMs = 60_000 }: IdleTimings = {}) {
    let timer: NodeJS.Timeout | undefined;
    let closed = false;
    let quietSince = new Map<Provider, number>();

    async function pass() {
      const waits = readWaits().sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
      if (!waits.length) return quietSince.clear();
      const { config, revision } = read();
      const tools = toolsFor(config.accounts);
      const waiting = waits.flatMap(wait => {
        const tool = tools.find(tool => isWaitFor(wait, tool));
        return tool ? [{ wait, provider: tool.provider }] : [];
      });

      const now = performance.now();
      const runs = activeRuns();
      quietSince = new Map(waiting.filter(({ provider }) => !runs.some(run => usesProvider(run, provider)))
        .map(({ provider }) => [provider, quietSince.get(provider) ?? now]));

      // An update can move its executable for a moment, so a missing tool only ends its wait when nothing is updating.
      if (providers.some(provider => updatingProvider(provider))) return;
      const gone = waits.filter(wait => !waiting.some(item => item.wait === wait));
      if (gone.length) await removeWaits(wait => gone.some(item => isDeepStrictEqual(item, wait)));

      const due = waiting.filter(({ provider }) =>
        now - (quietSince.get(provider) ?? now) >= quietMs && !usedWithin(provider, quietMs));
      if (!due.length) return;
      const { readings } = await check(config.accounts, freshMs);
      for (const { wait, provider } of due) {
        const reading = readings.find(reading => isWaitFor(wait, reading.tool));
        if (closed) return;
        if (!reading) continue;
        const { canUpdate, dismissed, major, error } = view(reading, [], dismissals(), []);
        if (!canUpdate && error) continue;
        // Match the exact wait, so a request saved since this pass began is never dropped or used without being checked.
        const claim = () => removeWaits(saved => isDeepStrictEqual(saved, wait));
        if (!canUpdate || dismissed || (major && latestMajor(reading) !== wait.confirmedMajor)) {
          await claim();
          continue;
        }
        await startUpdate(reading, () => !closed && read().revision === revision, async activeRuns => {
          if (activeRuns.length) quietSince.delete(provider);
          return activeRuns.length || usedWithin(provider, quietMs) || !await claim() ? 'held' : undefined;
        });
        return;
      }
    }

    async function run() {
      // A failed pass can't tell whether anything ran, so the quiet time starts again.
      await pass().catch(() => quietSince.clear());
      if (!closed) timer = setTimeout(run, everyMs).unref();
    }
    void run();
    return { close() { closed = true; clearTimeout(timer); } };
  }

  return { list, update, dismissVersion, cancelWait, installWhenIdle };
}

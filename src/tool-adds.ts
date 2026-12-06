import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { classToolServer } from './class-tools.js';
import { ConfigError, saveConfig, settingsSnapshot, validateConfig } from './config.js';
import { resolveExecutable } from './executables.js';
import {
  authEntry, canonicalUrl, CredentialConflict, mcpAuthSupported, mcpName, readMcpAuthIndex, removeStagedEntry,
  sha256, stageAuthEntry, syncClassMcpServers, tokenExists, updateAuthEntry, withServerLock,
} from './mcp-auth.js';
import { deleteKeyCredential, keyExists, keyHeader, keyHint, keyStore, storeKeyCredential,
  type KeyCredential, type KeyHint } from './mcp-keys.js';
import { bearerChallenge, guardedFetch, literalAddress, McpNetworkError, record, resolveAddress,
  type AddressClass, type NetworkDeps } from './mcp-network.js';
import { deleteOAuthSignIn, discover, initializeMessage, OAuthError } from './mcp-oauth.js';
import { responseMessages, runProxy } from './mcp-proxy.js';
import { displayText, looksLikeSecret, redact } from './redact.js';
import { keychainStore, type SecretStore } from './secret-store.js';
import { statePath, withConfigWrite } from './state.js';
import { atomicJson, readPrivate, withLock } from './storage.js';
import { readHostToolConfigs, registryRemoteUrl, resolveToolName, type HostTool, type ResolvedTool } from './tool-resolve.js';
import { classifyCommand, parsePackageRunner, splitCommand, type Runner } from './tool-runners.js';
import type { Config, ToolServer } from './types.js';

export { packageSpec, parsePackageRunner } from './tool-runners.js';
export { displayText } from './redact.js';

type Command = { command: string; args: string[]; cwd?: string };
export type ToolAddInput = { kind: 'url'; url: string } | ({ kind: 'command' } & Command) | { kind: 'name'; name: string };
export type ToolAddCandidate = { name: string; type: 'http'; url: string } |
  ({ name: string; type: 'stdio'; resolvedCommand?: string } & Command);
export type ToolAddSource = {
  kind: 'pasted' | 'switchboard' | 'host-config' | 'registry';
  label: string; publisher?: string; registryName?: string; website?: string;
};
type Choice = { candidate: ToolAddCandidate; source: ToolAddSource };
type Resolved = Choice & { keyHint?: KeyHint };
type Targets = { classes: string[]; sets: string[] };
const origins = ['ui', 'cli', 'mcp', 'chat'] as const;
const statuses = ['needs-choice', 'not-found', 'needs-check', 'needs-sign-in', 'needs-key', 'ready', 'added', 'dismissed', 'failed'] as const;
const errors = ['unreachable', 'not_mcp', 'redirect', 'timeout', 'invalid_input', 'invalid_note', 'key_rejected',
  'sign_in_failed', 'name_taken', 'limit', 'unsupported_platform', 'needs_env', 'config_changed', 'private_address',
  'unsafe_environment', 'add_changed', 'not_trusted', 'unsupported'] as const;
type ErrorCode = typeof errors[number];
type StoredAdd = {
  id: string; createdAt: string; updatedAt: string; origin: typeof origins[number]; note?: string; input: ToolAddInput;
  candidate?: ToolAddCandidate; source?: ToolAddSource; choices?: Choice[];
  auth?: 'open' | 'oauth' | 'key' | 'local'; keyHint?: KeyHint;
  network?: 'public' | 'private'; allowPrivate?: true; runner?: Runner;
  renamedFrom?: string; shadows?: { name: string; source: string };
  tools?: { name: string; description?: string }[]; targets: Targets; status: typeof statuses[number]; error?: ErrorCode;
  // Keep resolver hints and the requested name across the choice step without exposing them on the card.
  requestedName?: string; choiceHints?: (KeyHint | null)[];
};
export type ToolAdd = Omit<StoredAdd, 'requestedName' | 'choiceHints'> & { digest: string };
export type ToolAddDeps = NetworkDeps & {
  store?: SecretStore; keys?: SecretStore; now?: () => number;
  signal?: AbortSignal;
  resolveName?: (name: string) => Promise<{ candidates: ResolvedTool[] }> | { candidates: ResolvedTool[] };
};

export class ToolAddError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode | 'unknown_server' | 'unknown_class',
    readonly details: { reason?: string; message?: string } = {}) { super(code); }
}

const idPattern = /^[a-f0-9]{32}$/;
const path = () => statePath('tool-adds.json');
const maxBytes = 2 * 1024 ** 2;
export const waitingAddLimit = 20;
const hour = 60 * 60_000;
const at = (deps: ToolAddDeps) => (deps.now ?? Date.now)();
const terminal = (add: StoredAdd) => add.status === 'added' || add.status === 'dismissed';
const current = (add: StoredAdd, now: number) => now - Date.parse(terminal(add) ? add.updatedAt : add.createdAt) < (terminal(add) ? hour : 24 * hour);
const privateSource = (add: StoredAdd) => add.source?.kind === 'host-config' || add.source?.kind === 'switchboard' ||
  (add.source?.kind === 'pasted' && (add.origin === 'ui' || add.origin === 'chat'));
const goodText = (s: unknown, max: number): s is string => typeof s === 'string' && s.length <= max && !s.includes('\0');
const goodName = (s: unknown): s is string => typeof s === 'string' && mcpName.test(s) && !/\s/.test(s) &&
  !['__proto__', 'prototype', 'constructor'].includes(s.toLowerCase()) && !looksLikeSecret(s);
const oneOf = <T extends string>(s: unknown, values: readonly T[]): s is T => values.some(value => value === s);
const date = (s: unknown): s is string => goodText(s, 24) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) && Number.isFinite(Date.parse(s));

function commandShape(value: Record<string, unknown>): Command | undefined {
  const { command, args, cwd } = value;
  if (!goodText(command, 8192) || !command || (!isAbsolute(command) && (!/^[A-Za-z0-9._+-]+$/.test(command) || /\s/.test(command))) ||
      !Array.isArray(args) || args.length > 64 || !args.every(arg => goodText(arg, 4096)) ||
      (cwd !== undefined && (!goodText(cwd, 8192) || !isAbsolute(cwd) || cwd.split(/[\\/]/).includes('..')))) return;
  const parts = [command, ...args, cwd ?? ''];
  if (parts.reduce((length, part) => length + part.length, 0) > 8192 || parts.some(looksLikeSecret) ||
      looksLikeSecret([command, ...args].join(' '))) return;
  return { command, args, ...(cwd === undefined ? {} : { cwd }) };
}

function candidateShape(value: unknown): ToolAddCandidate | undefined {
  if (!record(value) || !goodName(value.name)) return;
  if (value.type === 'http' && goodText(value.url, 8192) && !looksLikeSecret(value.url)) {
    const url = canonicalUrl(value.url);
    if (url && !looksLikeSecret(url)) return { type: 'http', name: value.name, url };
  }
  if (value.type === 'stdio') {
    const command = commandShape(value);
    if (command) return { type: 'stdio', name: value.name, ...command,
      ...(goodText(value.resolvedCommand, 8192) && !looksLikeSecret(value.resolvedCommand) ? { resolvedCommand: value.resolvedCommand } : {}) };
  }
}

function sourceShape(value: unknown): ToolAddSource | undefined {
  if (!record(value) || !oneOf(value.kind, ['pasted', 'switchboard', 'host-config', 'registry']) || typeof value.label !== 'string') return;
  const text = (text: string, max: number) => displayText(redact(text), max);
  const optional = (text: unknown, max: number) => typeof text === 'string' ? displayText(redact(text), max) : undefined;
  return { kind: value.kind, label: text(value.label, 300), publisher: optional(value.publisher, 300),
    registryName: optional(value.registryName, 300), website: optional(value.website, 2048) };
}

function hintShape(value: unknown): KeyHint | undefined {
  if (!record(value) || typeof value.header !== 'string' || looksLikeSecret(value.header) || value.scheme === undefined) return;
  const hint = keyHint(value.header, value.scheme);
  return hint && { ...hint, header: value.header };
}

function targetsShape(value: unknown, config?: Config): Targets | undefined {
  if (!record(value)) return;
  const { classes, sets } = value;
  if (!Array.isArray(classes) || classes.length > 10 || !classes.every(name => goodText(name, 128) && !looksLikeSecret(name) &&
      (config === undefined || config.classes.some(cls => cls.name === name))) ||
      !Array.isArray(sets) || sets.length > 10 || !sets.every(goodName)) return;
  return { classes: [...new Set<string>(classes)], sets: [...new Set<string>(sets)] };
}

function inputShape(value: unknown): ToolAddInput | undefined {
  if (!record(value)) return;
  if (value.kind === 'url' && goodText(value.url, 8192) && !looksLikeSecret(value.url)) {
    const url = canonicalUrl(value.url);
    if (url && !looksLikeSecret(url)) return { kind: 'url', url };
  }
  if (value.kind === 'name' && goodText(value.name, 8192) && value.name.trim() && !looksLikeSecret(value.name)) return { kind: 'name', name: value.name };
  if (value.kind === 'command') {
    const command = commandShape(value);
    if (command && ![command.command, ...command.args, command.cwd ?? ''].some(part => /[|;&<>`]|\$\(/.test(part))) {
      return { kind: 'command', ...command };
    }
  }
}

function addShape(value: unknown): StoredAdd | undefined {
  if (!record(value)) return;
  const { id, createdAt, updatedAt, origin, status, error, auth, network, allowPrivate, note, renamedFrom, requestedName } = value;
  const input = inputShape(value.input);
  const targets = targetsShape(value.targets);
  if (!input || !targets || typeof id !== 'string' || id.length !== 32 || !idPattern.test(id) || !date(createdAt) ||
      !date(updatedAt) || !oneOf(origin, origins) || !oneOf(status, statuses) ||
      (error !== undefined && !oneOf(error, errors)) || (auth !== undefined && !oneOf(auth, ['open', 'oauth', 'key', 'local'])) ||
      (network !== undefined && !oneOf(network, ['public', 'private'])) || (allowPrivate !== undefined && allowPrivate !== true) ||
      (note !== undefined && (!goodText(note, 280) || looksLikeSecret(note))) ||
      [renamedFrom, requestedName].some(name => name !== undefined && !goodName(name))) return;
  const candidate = candidateShape(value.candidate);
  const source = sourceShape(value.source);
  const hint = hintShape(value.keyHint);
  if ((value.candidate !== undefined && !candidate) || (value.source !== undefined && !source) ||
      (value.keyHint !== undefined && !hint) || Boolean(candidate) !== Boolean(source)) return;
  let choices: Choice[] | undefined;
  if (value.choices !== undefined) {
    if (!Array.isArray(value.choices) || value.choices.length < 2 || value.choices.length > 5) return;
    choices = [];
    for (const choice of value.choices) {
      if (!record(choice)) return;
      const candidate = candidateShape(choice.candidate);
      const source = sourceShape(choice.source);
      if (!candidate || !source) return;
      choices.push({ candidate, source });
    }
  }
  if (status === 'needs-choice' && !choices) return;
  if (['ready', 'needs-check', 'needs-key', 'needs-sign-in', 'added'].includes(status) && !candidate) return;
  if (candidate?.type === 'stdio' && source?.kind !== 'switchboard' && (status === 'ready' || status === 'added') && !value.runner) return;
  const runner = value.runner;
  if (runner !== undefined && (!record(runner) || !oneOf(runner.kind, ['package', 'container', 'shell', 'program']) ||
      !goodText(runner.target, 8192) || looksLikeSecret(runner.target) || typeof runner.pinned !== 'boolean')) return;
  const shadows = value.shadows;
  if (shadows !== undefined && (!record(shadows) || !goodName(shadows.name) || !goodText(shadows.source, 300))) return;
  const tools: StoredAdd['tools'] = value.tools === undefined ? undefined : [];
  if (tools) {
    if (!Array.isArray(value.tools) || value.tools.length > 200) return;
    for (const tool of value.tools) {
      if (!record(tool) || !goodText(tool.name, 128) || (tool.description !== undefined && !goodText(tool.description, 300))) return;
      tools.push({ name: displayText(tool.name, 128), description: tool.description === undefined ? undefined : displayText(tool.description, 300) });
    }
  }
  let choiceHints: StoredAdd['choiceHints'];
  if (value.choiceHints !== undefined) {
    if (!choices || !Array.isArray(value.choiceHints) || value.choiceHints.length !== choices.length ||
        !value.choiceHints.every(hint => hint === null || hintShape(hint))) return;
    choiceHints = value.choiceHints.map(hint => hintShape(hint) ?? null);
  }
  const add: StoredAdd = { id, createdAt, updatedAt, origin, status, error, auth, network, allowPrivate, input, targets,
    candidate, source, choices, choiceHints, keyHint: hint, note: note === undefined ? undefined : displayText(note, 280),
    requestedName: requestedName as string | undefined, renamedFrom: renamedFrom as string | undefined,
    tools, runner: runner ? { kind: runner.kind as Runner['kind'], target: runner.target as string, pinned: runner.pinned as boolean } : undefined,
    shadows: shadows ? { name: shadows.name as string, source: displayText(shadows.source as string, 300) } : undefined };
  if (allowPrivate && !privateSource(add)) return;
  return add;
}

function readAdds() {
  const raw = readPrivate(path(), { maxBytes, requireMode: true });
  if (raw === undefined) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error('Invalid tool add store');
  return parsed.flatMap(value => {
    const add = addShape(value);
    return add ? [add] : [];
  });
}

function view(add: StoredAdd): ToolAdd {
  const { requestedName: _name, choiceHints: _hints, candidate, source, runner, auth, keyHint, ...fields } = add;
  return { ...fields, candidate, source, runner, auth, keyHint,
    digest: sha256(JSON.stringify({ candidate, source, runner, auth, keyHint })) };
}

async function writeAdds<T>(now: number, update: (adds: StoredAdd[]) => T, signal?: AbortSignal): Promise<T> {
  return withLock(path(), () => {
    const stored = readAdds();
    const adds = stored.filter(add => current(add, now));
    const before = JSON.stringify(stored);
    const result = update(adds);
    if (JSON.stringify(adds) !== before) {
      if (Buffer.byteLength(JSON.stringify(adds, null, 2)) + 1 > maxBytes) throw new ToolAddError(400, 'limit');
      atomicJson(path(), adds);
    }
    return result;
  }, { signal });
}

const findAdd = (adds: StoredAdd[], id: string) => adds.find(add => add.id === id);
export function getToolAdd(id: string, deps: ToolAddDeps = {}) {
  if (!idPattern.test(id) || id.length !== 32) throw new ToolAddError(404, 'unknown_server');
  const add = findAdd(readAdds(), id);
  if (!add || !current(add, at(deps))) throw new ToolAddError(404, 'unknown_server');
  return view(add);
}

export function listToolAdds(deps: ToolAddDeps = {}) {
  const now = at(deps);
  return readAdds().filter(add => current(add, now)).sort((a, b) =>
    Number(terminal(a)) - Number(terminal(b)) || b.updatedAt.localeCompare(a.updatedAt)).map(view);
}

function sameServer(a: ToolAddCandidate | ToolServer, b: ToolAddCandidate | ToolServer) {
  if (a.type === 'http' && b.type === 'http') return canonicalUrl(a.url) === canonicalUrl(b.url);
  return a.type === 'stdio' && b.type === 'stdio' && a.command === b.command && a.cwd === b.cwd &&
    JSON.stringify(a.args ?? []) === JSON.stringify(b.args ?? []);
}

export function usedNames(config: Config, hosts: HostTool[]) {
  return [
    ...(config.toolServers ?? []).map(server => ({ name: server.name, target: server, source: 'Switchboard server' })),
    ...(config.toolSets ?? []).map(set => ({ name: set.name, target: undefined, source: 'Switchboard tool set' })),
    ...readMcpAuthIndex().servers.flatMap(row => row.names.map(name => ({
      name, target: { name, type: 'http' as const, url: row.resource }, source: 'Connect apps',
    }))),
    ...hosts.map(({ name, candidate, source }) => ({ name, target: candidate, source: source.label })),
  ];
}

const asAgent = (origin: StoredAdd['origin']) => origin === 'cli' || origin === 'mcp';
const normalizeName = (value: string) => value.toLowerCase().replace(/[^a-z\d_-]/g, '-').slice(0, 64);
const fail = (add: StoredAdd, error: ErrorCode): StoredAdd => ({ ...add, status: 'failed', error });

function namesWithWaiting(config: Config, hosts: HostTool[], waiting: StoredAdd[], except?: string) {
  return [...usedNames(config, hosts), ...waiting.flatMap(row => row.id !== except && !terminal(row) && row.candidate
    ? [{ name: row.candidate.name, target: row.candidate, source: 'Waiting to add' }] : [])];
}

function refuseAgentName(name: string, source: string): never {
  throw new ToolAddError(409, 'name_taken', { message: `${name} is already used by ${source} for a different server` });
}

function selectCandidate(add: StoredAdd, choice: Resolved, config: Config, waiting: StoredAdd[], hosts: HostTool[]) {
  const { source } = choice;
  let { candidate } = choice;
  const raw = candidate;
  let runner: Runner | undefined;
  let network: StoredAdd['network'];
  let derived = candidate.name;
  if (candidate.type === 'stdio') {
    const command = classifyCommand([candidate.command, ...candidate.args], source.kind === 'pasted' && asAgent(add.origin));
    if (command.reason !== undefined) throw new ToolAddError(400, 'invalid_input', { reason: command.reason });
    runner = command.runner;
    derived = add.input.kind === 'command' ? command.basename : derived;
    const resolvedCommand = resolveExecutable(candidate.command);
    candidate = { ...candidate, args: source.kind === 'host-config' ? candidate.args : command.args, resolvedCommand };
  } else {
    const address = literalAddress(new URL(candidate.url).hostname);
    if (address === 'blocked' || (address === 'private' && !privateSource({ ...add, source }))) {
      return fail({ ...add, candidate, source }, 'private_address');
    }
    network = address;
  }
  const names = namesWithWaiting(config, hosts, waiting, add.id);
  const clash = (name: string) => names.find(entry => entry.name === name &&
    (!entry.target || (!sameServer(candidate, entry.target) && !sameServer(raw, entry.target))));
  if (add.requestedName && asAgent(add.origin)) {
    const taken = clash(add.requestedName);
    if (taken) refuseAgentName(add.requestedName, taken.source);
  }
  const reused = config.toolServers?.find(server => sameServer(server, candidate) || sameServer(server, raw));
  if (reused) {
    const from = candidateShape(reused.type === 'stdio' ? { ...reused, args: reused.args ?? [],
      resolvedCommand: resolveExecutable(reused.command) } : reused);
    if (!from) return fail({ ...add, candidate, source }, 'unsupported');
    return { ...add, candidate: from, network, runner: undefined,
      source: { kind: 'switchboard', label: 'Already in Switchboard' }, status: 'ready', auth: from.type === 'stdio' ? 'local' : undefined } satisfies StoredAdd;
  }
  const defaultName = normalizeName(derived);
  const original = add.requestedName ?? (goodName(defaultName) ? defaultName : 'tool');
  let name = original;
  let shadows: StoredAdd['shadows'];
  const taken = clash(original);
  if (taken) {
    if (add.requestedName) {
      shadows = { name, source: taken.source };
    } else {
      for (let i = 2; i <= 9; i++) {
        const next = `${original.slice(0, 62)}-${i}`;
        if (!clash(next)) { name = next; break; }
      }
      if (name === original) return fail({ ...add, candidate, source, runner }, 'name_taken');
    }
  }
  return { ...add, candidate: { ...candidate, name }, source, runner, network, shadows, keyHint: choice.keyHint,
    renamedFrom: name === original ? undefined : original, status: candidate.type === 'stdio' ? 'ready' : 'needs-check',
    auth: candidate.type === 'stdio' ? 'local' : undefined } satisfies StoredAdd;
}

function parseInput(raw: string): ToolAddInput {
  const input = raw.trim();
  if (/^https?:\/\//i.test(input)) return { kind: 'url', url: input };
  if (!/\s|^(?:\/|\.\/|~\/)/.test(input)) return { kind: 'name', name: input };
  const [command, ...args] = splitCommand(input) ?? [];
  if (!command) throw new ToolAddError(400, 'invalid_input');
  return { kind: 'command', command: command.startsWith('~/') ? homedir() + command.slice(1) : command, args };
}

function inputSecrets(input: unknown) {
  if (typeof input === 'string') return looksLikeSecret(input);
  if (!record(input)) return false;
  const parts = [input.url, input.command, input.cwd, input.name, ...(Array.isArray(input.args) ? input.args : [])];
  return parts.some(part => typeof part === 'string' && looksLikeSecret(part));
}

function pinnedRegistryCommand({ command, args, cwd }: Command) {
  const parsed = parsePackageRunner([command, ...args]);
  if (!parsed?.pinned || cwd !== undefined) return false;
  return command === 'npx' && args.length === 3 && args[0] === '-y' && args[1] === '--' ||
    command === 'uvx' && args.length === 2 && args[0] === '--';
}

export async function prepareToolAdd(raw: unknown, options: { origin: StoredAdd['origin']; name?: unknown; targets?: unknown; note?: unknown },
  deps: ToolAddDeps = {}) {
  deps.signal?.throwIfAborted();
  const { origin, name, note } = options;
  if (inputSecrets(raw) || (typeof name === 'string' && looksLikeSecret(name))) {
    throw new ToolAddError(400, 'invalid_input', { reason: 'secret' });
  }
  if (typeof note === 'string' && looksLikeSecret(note)) throw new ToolAddError(400, 'invalid_note', { reason: 'secret' });
  if (note !== undefined && !goodText(note, 280)) throw new ToolAddError(400, 'invalid_note');
  if ((typeof raw === 'string' && !goodText(raw, 8192)) || (name !== undefined && !goodName(name))) throw new ToolAddError(400, 'invalid_input');
  const input = inputShape(typeof raw === 'string' ? parseInput(raw) : raw);
  if (!input) throw new ToolAddError(400, 'invalid_input');
  const config = settingsSnapshot({ readOnly: asAgent(origin) }).config;
  const inputTargets = options.targets ?? { classes: [], sets: [] };
  if (asAgent(origin) && record(inputTargets) && Array.isArray(inputTargets.classes) &&
      inputTargets.classes.length <= 10 && inputTargets.classes.every(cls => goodText(cls, 128) && !looksLikeSecret(cls)) &&
      inputTargets.classes.some(cls => !config.classes.some(option => option.name === cls))) {
    const valid = config.classes.map(cls => cls.name).filter(name => !looksLikeSecret(name));
    throw new ToolAddError(400, 'unknown_class', {
      message: valid.length ? `Unknown class. Valid classes: ${valid.join(', ')}.` : 'Unknown class. No classes are configured.',
    });
  }
  const targets = targetsShape(inputTargets, config);
  if (!targets) throw new ToolAddError(400, 'invalid_input');
  const optionsFound: Resolved[] = [];
  const flags: ErrorCode[] = [];
  const source = { kind: 'pasted', label: 'Pasted' } as const;
  let hosts: ReturnType<typeof readHostToolConfigs> | undefined;
  const hostConfigs = () => hosts ??= readHostToolConfigs(config, deps.signal);
  if (input.kind === 'url') {
    const host = new URL(input.url).hostname;
    const address = literalAddress(host);
    if (asAgent(origin) && address && address !== 'public') throw new ToolAddError(400, 'private_address');
    const name = normalizeName(host.split('.').find(part => !['mcp', 'api', 'www'].includes(part)) ?? host);
    optionsFound.push({ candidate: { type: 'http', name, url: input.url }, source });
  } else if (input.kind === 'command') {
    const { command, args, cwd } = input;
    if (asAgent(origin)) {
      const { reason } = classifyCommand([command, ...args], true);
      if (reason) throw new ToolAddError(400, 'invalid_input', { reason });
    }
    optionsFound.push({ candidate: { type: 'stdio', name: 'tool', command, args, cwd }, source });
  } else {
    const result = await (deps.resolveName?.(input.name) ?? resolveToolName(input.name, { ...deps, config, hostConfigs }));
    for (const option of result.candidates) {
      const candidate = candidateShape(option.candidate);
      const source = sourceShape(option.source);
      if (option.needsEnv) flags.push('needs_env');
      else if (option.unsupported || !candidate || !source ||
          (candidate.type === 'stdio' && source.kind === 'registry' && !pinnedRegistryCommand(candidate)) ||
          (candidate.type === 'http' && source.kind === 'registry' &&
            !registryRemoteUrl(option.candidate?.type === 'http' ? option.candidate.url : undefined))) flags.push('unsupported');
      else optionsFound.push({ candidate, source, keyHint: hintShape(option.keyHint) });
      if (optionsFound.length === 5) break;
    }
  }

  const explicitAgentName = asAgent(origin) ? name : undefined;
  const hostNames = optionsFound.length === 1 || explicitAgentName ? (await hostConfigs()).candidates : [];
  deps.signal?.throwIfAborted();
  const now = at(deps);
  const add = await writeAdds(now, adds => {
    if (adds.filter(add => !terminal(add)).length >= waitingAddLimit) throw new ToolAddError(400, 'limit');
    const time = new Date(now).toISOString();
    let add: StoredAdd = { id: randomBytes(16).toString('hex'), createdAt: time, updatedAt: time, origin, input, targets,
      requestedName: name, note: note === undefined ? undefined : displayText(note, 280), status: 'not-found' };
    if (optionsFound.length === 1 || explicitAgentName) {
      const latest = settingsSnapshot({ readOnly: asAgent(origin) }).config;
      if (optionsFound.length === 1) add = selectCandidate(add, optionsFound[0], latest, adds, hostNames);
      else if (explicitAgentName) {
        const taken = namesWithWaiting(latest, hostNames, adds).find(({ name, target }) => name === explicitAgentName &&
          (!target || !optionsFound.length || optionsFound.some(({ candidate }) => !sameServer(candidate, target))));
        if (taken) refuseAgentName(explicitAgentName, taken.source);
      }
    }
    if (optionsFound.length > 1) add = { ...add, status: 'needs-choice',
      choices: optionsFound.map(({ candidate, source }) => ({ candidate, source })),
      choiceHints: optionsFound.map(option => option.keyHint ?? null) };
    else if (optionsFound.length === 0 && flags.length) add = fail(add, flags[0]);
    const accepted = addShape(add);
    if (!accepted) throw new ToolAddError(400, 'invalid_input');
    adds.push(accepted);
    return view(accepted);
  }, deps.signal);
  if (add.status === 'failed' && !asAgent(origin) && !deps.signal?.aborted) await sweepStagedCredentials(now, deps);
  return add;
}

async function mutateAdd(id: string, deps: ToolAddDeps, change: (add: StoredAdd) => StoredAdd | Promise<StoredAdd>, signal?: AbortSignal) {
  if (!idPattern.test(id) || id.length !== 32) throw new ToolAddError(404, 'unknown_server');
  return withLock(statePath(`tool-add-locks/${id}`), async () => {
    const before = findAdd(readAdds(), id);
    if (!before || !current(before, at(deps))) throw new ToolAddError(404, 'unknown_server');
    const next = await change(before);
    return writeAdds(at(deps), adds => {
      const index = adds.findIndex(add => add.id === id);
      if (index < 0) throw new ToolAddError(404, 'unknown_server');
      const saved = { ...next, updatedAt: new Date(at(deps)).toISOString() };
      adds[index] = saved;
      return view(saved);
    }, signal);
  }, { timeoutMs: 20_000, signal });
}

export async function chooseToolAdd(id: string, choice: unknown, deps: ToolAddDeps = {}) {
  const hosts = await readHostToolConfigs(settingsSnapshot().config);
  const add = await mutateAdd(id, deps, add => {
    const selected = typeof choice === 'number' && Number.isInteger(choice) && add.choices?.[choice];
    if (add.status !== 'needs-choice' || !selected) throw new ToolAddError(400, 'invalid_input');
    return selectCandidate({ ...add, choices: undefined, choiceHints: undefined },
      { ...selected, keyHint: add.choiceHints?.[choice as number] ?? undefined }, settingsSnapshot().config, readAdds(), hosts.candidates);
  });
  if (add.status === 'failed') await sweepStagedCredentials(at(deps), deps);
  return add;
}

function initialize(url: string, fetcher: typeof fetch, signal: AbortSignal, headers: Record<string, string> = {}) {
  return fetcher(url, { method: 'POST', body: JSON.stringify(initializeMessage), redirect: 'error',
    signal, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } });
}

async function initializeResult(response: Response) {
  try {
    for await (const message of responseMessages(response, 64 * 1024)) {
      if (message.jsonrpc === '2.0' && message.id === initializeMessage.id && !Object.hasOwn(message, 'error') &&
          !Object.hasOwn(message, 'method') && record(message.result)) return message.result;
    }
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) throw error;
  }
}

function networkFailure(error: unknown): ErrorCode {
  if (error instanceof McpNetworkError) return error.code;
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout';
  if (error instanceof OAuthError && error.code === 'unsafe_environment') return error.code;
  return 'unreachable';
}

export async function classifyServer(url: string, fetcher: typeof fetch) {
  const signal = AbortSignal.timeout(10_000);
  try {
    const response = await initialize(url, fetcher, signal);
    if (response.ok) return await initializeResult(response) ? 'open' as const : 'not_mcp' as const;
    void response.body?.cancel().catch(() => {});
    if (response.status >= 300 && response.status < 400) return 'redirect' as const;
    if (response.status !== 401 && !(response.status === 403 &&
        bearerChallenge(response.headers.get('www-authenticate'))?.get('error') === 'insufficient_scope')) return 'not_mcp' as const;
    try { await discover(fetcher, url, response); return 'oauth' as const; }
    catch (error) {
      if (!(error instanceof OAuthError) || error.code === 'unsafe_environment') throw error;
      return 'key' as const;
    }
  } catch (error) { return signal.aborted ? 'timeout' as const : networkFailure(error); }
}

export async function verifyKey(add: { candidate?: ToolAddCandidate }, credential: KeyCredential, fetcher: typeof fetch) {
  if (add.candidate?.type !== 'http' || add.candidate.url !== credential.resource) throw new ToolAddError(400, 'invalid_input');
  try {
    const response = await initialize(credential.resource, fetcher, AbortSignal.timeout(10_000), keyHeader(credential));
    if (response.ok) {
      const result = await initializeResult(response);
      if (result && typeof result.protocolVersion === 'string' && record(result.capabilities)) return;
    } else {
      void response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) throw new ToolAddError(400, 'key_rejected');
    }
  } catch (error) {
    if (error instanceof ToolAddError) throw error;
    if (error instanceof McpNetworkError && ['private_address', 'unsafe_environment'].includes(error.code)) {
      throw new ToolAddError(400, error.code);
    }
  }
  throw new ToolAddError(400, 'not_mcp');
}

const supported = (deps: ToolAddDeps) => mcpAuthSupported || deps.store !== undefined || deps.keys !== undefined;
const oauthStore = (deps: ToolAddDeps) => deps.store ?? keychainStore();
const managedStore = (deps: ToolAddDeps) => deps.keys ?? keyStore();

export function fetchForAdd(add: { allowPrivate?: true }, deps: ToolAddDeps, signal?: AbortSignal): typeof fetch {
  const fetcher = guardedFetch({ allowPrivate: add.allowPrivate === true }, deps);
  return (url, init) => fetcher(url, { ...init, signal: signal && init?.signal
    ? AbortSignal.any([signal, init.signal]) : signal ?? init?.signal });
}

export async function listServerTools(add: Pick<StoredAdd, 'candidate' | 'auth' | 'allowPrivate'>, deps: ToolAddDeps = {}, signal?: AbortSignal) {
  const { candidate, auth } = add;
  if (candidate?.type !== 'http' || !auth || auth === 'local') return [];
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stderr.resume();
  const timeout = AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]);
  const output = createInterface({ input: stdout });
  const lines = output[Symbol.asyncIterator]();
  const stop = () => { output.close(); stdin.destroy(); };
  timeout.addEventListener('abort', stop, { once: true });
  const guarded = fetchForAdd(add, deps);
  let refused: McpNetworkError | undefined;
  const proxy = runProxy({ stdin, stdout, stderr, url: candidate.url, name: candidate.name,
    store: oauthStore(deps), keys: managedStore(deps), credential: auth === 'open' ? 'none' : auth,
    signal: timeout, env: process.env, responseLimit: 1024 ** 2,
    fetch: async (url, init) => {
      try { return await guarded(url, init); } catch (error) {
        if (error instanceof McpNetworkError && !refused) refused = error;
        throw error;
      }
    },
  });
  const send = (message: Record<string, unknown>) => {
    timeout.throwIfAborted();
    stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  };
  async function reply(id: number) {
    for (;;) {
      const line = await lines.next();
      if (line.done) return;
      const message: unknown = JSON.parse(line.value);
      if (record(message) && message.id === id && !Object.hasOwn(message, 'method')) return record(message.result) ? message.result : undefined;
    }
  }
  const tools: NonNullable<StoredAdd['tools']> = [];
  try {
    send(initializeMessage);
    if (await reply(initializeMessage.id)) {
      send({ method: 'notifications/initialized' });
      let cursor: string | undefined;
      const cursors = new Set<string>();
      for (let page = 0; page < 5 && tools.length < 200; page++) {
        const id = page + 2;
        send({ method: 'tools/list', id, params: cursor ? { cursor } : {} });
        const result = await reply(id);
        if (!Array.isArray(result?.tools)) break;
        for (const tool of result.tools) {
          if (!record(tool) || typeof tool.name !== 'string') continue;
          const name = displayText(redact(tool.name), 128);
          if (!name) continue;
          tools.push({ name, description: typeof tool.description === 'string' ? displayText(redact(tool.description), 300) : undefined });
          if (tools.length === 200) break;
        }
        if (typeof result.nextCursor !== 'string' || !result.nextCursor || result.nextCursor.length > 4096 || cursors.has(result.nextCursor)) break;
        cursor = result.nextCursor;
        cursors.add(cursor);
      }
    }
  } finally {
    stdin.end();
    await proxy;
    timeout.removeEventListener('abort', stop);
    output.close();
    stdout.destroy();
    stderr.destroy();
  }
  timeout.throwIfAborted();
  if (refused) throw refused;
  return tools;
}

function addressStep(add: StoredAdd, address: AddressClass) {
  if (address === 'blocked' || (address === 'private' && !privateSource(add))) return fail(add, 'private_address');
  if (address === 'private' && add.allowPrivate !== true) return { ...add, network: 'private' as const, status: 'needs-check' as const };
}

export async function checkToolAdd(id: string, allowPrivate: unknown, deps: ToolAddDeps = {}, signal?: AbortSignal) {
  if (allowPrivate !== undefined && allowPrivate !== true) throw new ToolAddError(400, 'invalid_input');
  const next = await mutateAdd(id, deps, async add => {
    const retry = add.status === 'failed' && ['unreachable', 'not_mcp', 'redirect', 'timeout', 'sign_in_failed'].includes(add.error ?? '');
    if ((!retry && add.status !== 'needs-check') || add.candidate?.type !== 'http') throw new ToolAddError(400, 'invalid_input');
    const { url, name } = add.candidate;
    if (retry) {
      // A retry keeps the original source and rechecks its network permissions.
      add = { ...add, status: 'needs-check', auth: undefined, error: undefined, network: undefined, allowPrivate: undefined };
    }
    if (allowPrivate === true && privateSource(add) && add.network === 'private') add.allowPrivate = true;
    try {
      const address = await resolveAddress(url, deps, signal);
      const step = addressStep(add, address);
      if (step) return step;
      add.network = address as StoredAdd['network'];
      const fetcher = fetchForAdd(add, deps, signal);
      const auth = await classifyServer(url, fetcher);
      signal?.throwIfAborted();
      if (auth === 'open') {
        const tools = await listServerTools({ ...add, auth }, deps, signal);
        return { ...add, auth, tools, status: 'ready' };
      }
      if (auth !== 'key' && auth !== 'oauth') {
        return fail(add, auth);
      }
      if (!supported(deps)) return fail({ ...add, auth }, 'unsupported_platform');
      const entry = await stageAuthEntry(url, name, auth);
      if (!entry) return fail(add, 'limit');
      if (auth === 'key') return { ...add, auth, status: 'needs-key' };
      if (entry.auth !== 'key' && entry.status === 'signed-in' && tokenExists(url)) {
        return { ...add, auth, tools: await listServerTools({ ...add, auth }, deps, signal), status: 'ready' };
      }
      return { ...add, auth, status: 'needs-sign-in' };
    } catch (error) {
      signal?.throwIfAborted();
      return fail(add, networkFailure(error));
    }
  }, signal);
  if (next.status === 'failed' && !signal?.aborted) await sweepStagedCredentials(at(deps), deps);
  return next;
}

export async function withStagedSignIn<T>(id: string, deps: ToolAddDeps, signIn: (add: ToolAdd) => Promise<T>) {
  if (!idPattern.test(id) || id.length !== 32) throw new ToolAddError(404, 'unknown_server');
  return withLock(statePath(`tool-add-locks/${id}`), async () => {
    const add = getToolAdd(id, deps);
    if (add.status !== 'needs-sign-in' || add.auth !== 'oauth' || add.candidate?.type !== 'http') throw new ToolAddError(400, 'invalid_input');
    if (authEntry(add.candidate.url)?.auth === 'key' || keyExists(add.candidate.url)) throw new CredentialConflict();
    return signIn(add);
  }, { timeoutMs: 20_000 });
}

export async function finishToolSignIn(id: string, digest: string, deps: ToolAddDeps, save: (add: ToolAdd) => Promise<void>) {
  const next = await mutateAdd(id, deps, async add => {
    if (add.status !== 'needs-sign-in' || view(add).digest !== digest) throw new ToolAddError(409, 'add_changed');
    await save(view(add));
    try { return { ...add, tools: await listServerTools(add, deps), status: 'ready' }; }
    catch (error) {
      return fail(add, error instanceof McpNetworkError ? error.code : 'sign_in_failed');
    }
  });
  if (next.status === 'failed') await sweepStagedCredentials(at(deps), deps);
  return next;
}

export async function setToolAddKey(id: string, options: Record<string, unknown>, deps: ToolAddDeps = {}) {
  const next = await mutateAdd(id, deps, async add => {
    if (add.status !== 'needs-key' || add.candidate?.type !== 'http') throw new ToolAddError(400, 'invalid_input');
    if (!supported(deps)) throw new ToolAddError(400, 'unsupported_platform');
    const candidate = add.candidate;
    const credential = parseKey(candidate.url, options, add.keyHint);
    await storeKeyCredential(credential, managedStore(deps),
      () => verifyKey(add, credential, fetchForAdd(add, deps)));
    try {
      const tools = await listServerTools(add, deps);
      if (authEntry(candidate.url)?.status !== 'signed-in') throw new ToolAddError(400, 'key_rejected');
      return { ...add, tools, keyHint: { header: credential.header, scheme: credential.scheme }, status: 'ready' };
    } catch (error) {
      if (error instanceof ToolAddError) throw error;
      return fail(add, error instanceof McpNetworkError ? error.code : 'not_mcp');
    }
  });
  if (next.status === 'failed') await sweepStagedCredentials(at(deps), deps);
  return next;
}

export async function setSavedToolKey(options: Record<string, unknown>, deps: ToolAddDeps = {}) {
  const { resource } = options;
  const entry = typeof resource === 'string' ? authEntry(resource) : undefined;
  if (!entry || entry.auth !== 'key' || entry.staged) throw new ToolAddError(404, 'unknown_server');
  if (!supported(deps)) throw new ToolAddError(400, 'unsupported_platform');
  const credential = parseKey(entry.resource, options);
  const candidate = { type: 'http' as const, name: entry.names[0], url: entry.resource };
  await storeKeyCredential(credential, managedStore(deps),
    () => verifyKey({ candidate }, credential, fetchForAdd({ allowPrivate: true }, deps)));
  return { resource: entry.resource, status: 'signed-in' };
}

function parseKey(resource: string, options: Record<string, unknown>, hint?: KeyHint) {
  const header = options.header === undefined ? hint?.header : options.header;
  const scheme = options.scheme !== undefined ? options.scheme
    : options.header === undefined ? hint?.scheme : undefined;
  const normalized = keyHint(header, scheme);
  const value = options.value;
  if (!normalized || !goodText(value, 4096) || value.length < 8 || /[^\x21-\x7e]/.test(value) ||
      looksLikeSecret(normalized.header) || (normalized.scheme && looksLikeSecret(normalized.scheme))) {
    throw new ToolAddError(400, 'invalid_input');
  }
  return { v: 1, kind: 'key', resource, ...normalized, value, savedAt: Date.now() } satisfies KeyCredential;
}

export async function applyToolAdd(id: string, options: Record<string, unknown>, deps: ToolAddDeps = {}) {
  const hosts = options.allowShadow === true ? [] : (await readHostToolConfigs(settingsSnapshot().config)).candidates;
  return withConfigWrite(async () => {
    let revision: string | undefined;
    const add = await mutateAdd(id, deps, async add => {
      if (options.confirmed !== true || add.status !== 'ready' || !add.candidate) throw new ToolAddError(400, 'invalid_input');
      if (options.digest !== view(add).digest) throw new ToolAddError(409, 'add_changed');
      const snapshot = settingsSnapshot();
      if (options.revision !== snapshot.revision) throw new ToolAddError(409, 'config_changed');
      if (add.runner && options.trustedPackage !== true) throw new ToolAddError(400, 'not_trusted');
      const { config } = snapshot;
      const targets = targetsShape(options.targets, config);
      if (!goodName(options.name) || !targets) throw new ToolAddError(400, 'invalid_input');
      const { candidate } = add;
      const raw = add.input.kind === 'command' ? { ...add.input, name: candidate.name, type: 'stdio' as const } : candidate;
      const servers = config.toolServers ??= [];
      const sets = config.toolSets ??= [];
      const reused = servers.find(server => sameServer(server, candidate) || sameServer(server, raw));
      if (!reused && add.source?.kind === 'switchboard' && add.source.label === 'Already in Switchboard') {
        throw new ToolAddError(409, 'add_changed');
      }
      const name = reused?.name ?? options.name;
      if (sets.some(set => set.name === name) || (!reused && servers.some(server => server.name === name))) throw new ToolAddError(409, 'name_taken');
      if (options.allowShadow !== true && usedNames(config, hosts).some(entry =>
        entry.name === name && (!entry.target || !sameServer(entry.target, candidate)))) throw new ToolAddError(409, 'name_taken');
      if (!reused) {
        servers.push(candidate.type === 'http' ? { type: 'http', name, url: candidate.url }
          : { type: 'stdio', name, command: candidate.command, args: candidate.args, cwd: candidate.cwd });
      }
      for (const cls of config.classes) {
        if (!targets.classes.includes(cls.name)) continue;
        const refs = cls.tools ??= [];
        if (!refs.some(ref => 'server' in ref && ref.server === name)) refs.push({ server: name });
      }
      for (const setName of targets.sets) {
        if (servers.some(server => server.name === setName)) throw new ToolAddError(409, 'name_taken');
        const set = sets.find(set => set.name === setName) ?? { name: setName, servers: [] };
        if (!sets.includes(set)) sets.push(set);
        if (!set.servers.includes(name)) set.servers.push(name);
      }
      try { saveConfig(validateConfig(config)); }
      catch (error) {
        if (!(error instanceof ConfigError)) throw error;
        const cap = /(?:at most|no more than|maximum)/i.test(error.message);
        throw new ToolAddError(400, cap ? 'limit' : 'invalid_input', { message: error.message });
      }
      await syncClassMcpServers(() => (settingsSnapshot().config.toolServers ?? []).map(classToolServer));
      if (candidate.type === 'http') await updateAuthEntry(candidate.url, row => { delete row.staged; });
      revision = settingsSnapshot().revision;
      return { ...add, candidate: { ...candidate, name }, status: 'added', targets };
    });
    return { add, revision: revision! };
  });
}

export async function dismissToolAdd(id: string, deps: ToolAddDeps = {}) {
  const add = await mutateAdd(id, deps, add => {
    if (add.status === 'added') throw new ToolAddError(400, 'invalid_input');
    return { ...add, status: 'dismissed' };
  });
  await sweepStagedCredentials(at(deps), deps);
  return add;
}

export async function sweepStagedCredentials(now = Date.now(), deps: ToolAddDeps = {}) {
  const resources = readMcpAuthIndex().servers.filter(row => row.staged).map(row => row.resource);
  let cleanupFailed = 0;
  for (const resource of resources) {
    try {
      await withConfigWrite(() => withServerLock(resource, async () => {
        const row = authEntry(resource);
        if (!row?.staged) return;
        const configured = settingsSnapshot().config.toolServers?.some(server =>
          server.type === 'http' && canonicalUrl(server.url) === resource);
        if (configured || row.hosts.some(host => host !== 'switchboard')) {
          await updateAuthEntry(resource, entry => { delete entry.staged; });
          return;
        }
        const saved = tokenExists(resource) || keyExists(resource);
        const hasTarget = (candidate: ToolAddCandidate | undefined) => candidate?.type === 'http' && candidate.url === resource;
        const needed = readAdds().some(add => current(add, now) && !terminal(add) && (add.status !== 'failed' || saved) &&
          (hasTarget(add.candidate) || add.choices?.some(({ candidate }) => hasTarget(candidate))));
        if (needed) return;
        if (row.auth === 'key') await deleteKeyCredential(resource, managedStore(deps));
        else await deleteOAuthSignIn(resource, oauthStore(deps), fetchForAdd({}, deps, AbortSignal.timeout(3000)), true);
        await removeStagedEntry(resource);
      }));
    } catch { cleanupFailed++; }
  }
  if (readAdds().some(add => !current(add, now))) await writeAdds(now, () => {});
  return cleanupFailed;
}

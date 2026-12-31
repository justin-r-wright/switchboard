import { closeSync, constants, fchmodSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { canonicalUrl, mcpName, sha256 } from './mcp-auth.js';
import { atomicJson } from './storage.js';
import type { Account, Class, Config, Provider, Route, Seat, Window } from './types.js';

const providers = new Set<Provider>(['claude', 'codex', 'opencode-go', 'agy']);
/** Providers whose own permissions or sandbox can hold a Fusion member or reviewer to read-only. */
export const readOnlyProviders: ReadonlySet<Provider> = new Set<Provider>(['claude', 'codex']);
const slug = /^[a-z0-9][a-z0-9_-]*$/;
export const goModel = /^opencode-go\/[a-zA-Z0-9_.-]+$/;
export const appIdPattern = /^[a-z\d][a-z\d-]{0,63}$/;

export function splitToolRef(value: string): { server: string; app?: string } {
  const slash = value.indexOf('/');
  return slash < 0 ? { server: value } : { server: value.slice(0, slash), app: value.slice(slash + 1) };
}

export function configPath(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'switchboard', 'config.json');
}

export class ConfigError extends Error {
  readonly path: string;

  constructor(field: string, message: string) {
    super(`${field}: ${message}`);
    this.path = field.replace(/^((?:accounts|classes|groups)\[\d+\]) \([a-z0-9_-]+\)/, '$1');
  }
}

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function requiredObject(value: unknown, path: string) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ConfigError(path, 'expected an object');
  }
  return object(value);
}

function string(value: unknown, path: string, pattern?: RegExp): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || (pattern && !pattern.test(value))) {
    throw new ConfigError(path, pattern ? 'expected a valid identifier' : 'expected a non-empty string');
  }
  return value;
}

function array(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new ConfigError(path, 'expected an array');
  return value;
}

function optionalStrings(value: unknown, path: string): void {
  if (value === undefined) return;
  for (const [index, item] of array(value, path).entries()) string(item, `${path}[${index}]`);
}

function unique(id: string, seen: Set<string>, path: string): void {
  if (seen.has(id)) throw new ConfigError(path, 'duplicate identifier');
  seen.add(id);
}

function limitedArray(value: unknown, path: string, max: number): unknown[] {
  const items = array(value, path);
  if (items.length > max) throw new ConfigError(path, `at most ${max} entries are allowed`);
  return items;
}

function toolName(value: unknown, path: string) {
  const name = string(value, path, mcpName);
  if (/\s/.test(name) || ['__proto__', 'constructor', 'prototype'].includes(name.toLowerCase())) {
    throw new ConfigError(path, 'expected a valid identifier');
  }
  return name;
}

function toolReference(value: unknown, path: string, kind: 'server' | 'set', names: Set<string>) {
  const name = toolName(value, path);
  if (!names.has(name)) throw new ConfigError(path, `unknown ${kind} ${name}`);
  return name;
}

function serverReference(value: unknown, path: string, servers: Map<string, 'http' | 'stdio'>) {
  const raw = string(value, path);
  const { server, app } = splitToolRef(raw);
  if (app !== undefined && app.includes('/')) {
    throw new ConfigError(path, 'expected at most one /');
  }
  const name = toolName(server, path);
  const type = servers.get(name);
  if (!type) throw new ConfigError(path, `unknown server ${name}`);
  if (app !== undefined) {
    if (type !== 'http') throw new ConfigError(path, 'per-app tools need an HTTP tool server');
    if (!appIdPattern.test(app)) throw new ConfigError(path, 'app ids use lowercase letters, digits and dashes');
  }
  return raw;
}

function validateToolCatalog(config: Record<string, unknown>) {
  const servers = new Map<string, 'http' | 'stdio'>();
  const sets = new Set<string>();
  const names = new Set<string>();
  for (const [index, value] of (config.toolServers === undefined ? [] : limitedArray(config.toolServers, 'toolServers', 30)).entries()) {
    const path = `toolServers[${index}]`;
    const server = requiredObject(value, path);
    const name = toolName(server.name, `${path}.name`);
    unique(name, names, `${path}.name`);
    if (server.type !== 'http' && server.type !== 'stdio') throw new ConfigError(`${path}.type`, 'expected http or stdio');
    servers.set(name, server.type);
    const fields = server.type === 'http' ? ['url'] : ['command', 'args', 'cwd'];
    for (const key of Object.keys(server)) {
      if (!['name', 'type', ...fields].includes(key)) {
        throw new ConfigError(`${path}.${key}`, 'not supported; add keys in Switchboard → Connect apps, not in config');
      }
    }
    if (server.type === 'http') {
      if (typeof server.url !== 'string' || !canonicalUrl(server.url)) {
        throw new ConfigError(`${path}.url`, 'expected an https URL (http only for localhost) with no query, fragment or sign-in details');
      }
      continue;
    }
    const command = string(server.command, `${path}.command`);
    if (!isAbsolute(command) && (!/^[A-Za-z0-9._+-]+$/.test(command) || /\s/.test(command))) {
      throw new ConfigError(`${path}.command`, 'expected an absolute path or a bare command name');
    }
    if (server.args !== undefined) {
      for (const [argIndex, arg] of limitedArray(server.args, `${path}.args`, 64).entries()) {
        if (typeof arg !== 'string' || arg.includes('\0') || arg.length > 4096) {
          throw new ConfigError(`${path}.args[${argIndex}]`, 'expected a string of at most 4096 characters with no NUL');
        }
      }
    }
    if (server.cwd !== undefined) {
      const cwd = string(server.cwd, `${path}.cwd`);
      if (!isAbsolute(cwd) || cwd.split(/[\\/]/).includes('..')) {
        throw new ConfigError(`${path}.cwd`, 'expected an absolute path with no .. segment');
      }
    }
  }
  for (const [index, value] of (config.toolSets === undefined ? [] : limitedArray(config.toolSets, 'toolSets', 20)).entries()) {
    const path = `toolSets[${index}]`;
    const set = requiredObject(value, path);
    const name = toolName(set.name, `${path}.name`);
    unique(name, names, `${path}.name`);
    sets.add(name);
    const seen = new Set<string>();
    for (const [refIndex, value] of limitedArray(set.servers, `${path}.servers`, 30).entries()) {
      const field = `${path}.servers[${refIndex}]`;
      unique(serverReference(value, field, servers), seen, field);
    }
  }
  return { servers, sets };
}

export function validateConfig(value: unknown): Config {
  return parseConfig(value);
}

export function validateClassToolsDraft(value: unknown): Config {
  return parseConfig(value, true, true);
}

function parseConfig(value: unknown, settingsDraft = false, toolsPreview = false): Config {
  const config = requiredObject(value, 'config');
  if (config.version !== 1) throw new ConfigError('version', 'expected 1');
  const accountIds = new Set<string>();
  const accountProviders = new Map<string, Provider>();
  for (const [index, entry] of array(config.accounts, 'accounts').entries()) {
    const path = `accounts[${index}]`;
    const account = requiredObject(entry, path);
    const id = string(account.id, `${path}.id`, slug);
    const field = `${path} (${id})`;
    unique(id, accountIds, `${field}.id`);
    if (!providers.has(account.provider as Provider)) throw new ConfigError(`${field}.provider`, 'unknown provider');
    accountProviders.set(id, account.provider as Provider);
    string(account.home, `${field}.home`);
    if (account.bin !== undefined) string(account.bin, `${field}.bin`);
    optionalStrings(account.provides, `${field}.provides`);
    optionalStrings(account.disabledCapabilities, `${field}.disabledCapabilities`);
    for (const flag of ['overageOffConfirmed', 'riskAccepted']) {
      if (account[flag] !== undefined && typeof account[flag] !== 'boolean') {
        throw new ConfigError(`${field}.${flag}`, 'expected a boolean');
      }
    }
  }
  const groupProviders = new Map<string, Provider>();
  if (Object.hasOwn(config, 'groups')) {
    for (const [index, entry] of array(config.groups, 'groups').entries()) {
      const path = `groups[${index}]`;
      const group = requiredObject(entry, path);
      const name = string(group.name, `${path}.name`, slug);
      const field = `${path} (${name})`;
      if (groupProviders.has(name) || accountIds.has(name)) {
        throw new ConfigError(`${field}.name`, 'duplicate identifier');
      }
      const membersPath = `${field}.accounts`;
      const members = array(group.accounts, membersPath);
      if (!members.length) throw new ConfigError(membersPath, 'at least one account is required');
      const seen = new Set<string>();
      let provider: Provider | undefined;
      for (const member of members) {
        const id = string(member, membersPath, slug);
        const memberProvider = accountProviders.get(id);
        if (!memberProvider) throw new ConfigError(membersPath, `unknown account ${id}`);
        unique(id, seen, membersPath);
        if (provider && provider !== memberProvider) {
          throw new ConfigError(membersPath, 'all accounts must use the same provider');
        }
        provider = memberProvider;
      }
      if (Object.hasOwn(group, 'mode') && group.mode !== 'manual' && group.mode !== 'auto') {
        throw new ConfigError(`${field}.mode`, 'expected manual or auto');
      }
      groupProviders.set(name, provider!);
    }
  }
  function parseSeat(entry: unknown, path: string): Provider {
    const route = requiredObject(entry, path);
    const hasGroup = Object.hasOwn(route, 'group');
    if (Object.hasOwn(route, 'account') === hasGroup) {
      throw new ConfigError(path, 'expected exactly one of account or group');
    }
    const target = hasGroup ? 'group' : 'account';
    const id = string(route[target], `${path}.${target}`, slug);
    const provider = (hasGroup ? groupProviders : accountProviders).get(id);
    if (!provider) throw new ConfigError(`${path}.${target}`, `unknown ${target} ${id}`);
    const model = string(route.model, `${path}.model`, /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/);
    if (provider === 'opencode-go' && !goModel.test(model) &&
        !(settingsDraft && model.startsWith('opencode/'))) {
      throw new ConfigError(`${path}.model`, 'OpenCode Go requires opencode-go/<model>; Zen uses pay-as-you-go billing');
    }
    if (route.effort !== null) string(route.effort, `${path}.effort`, slug);
    return provider;
  }
  function parseReadOnlySeat(entry: unknown, path: string) {
    if (!readOnlyProviders.has(parseSeat(entry, path))) {
      throw new ConfigError(path, 'members and reviewers must use a Claude or Codex account, which can be held to read-only');
    }
  }
  function parseFusion(value: unknown, path: string) {
    const fusion = requiredObject(value, path);
    if (fusion.mode !== 'panel' && fusion.mode !== 'review') throw new ConfigError(`${path}.mode`, 'expected panel or review');
    const seats = fusion.mode === 'panel' ? 'members' : 'reviewer';
    for (const key of Object.keys(fusion)) {
      if (!['mode', 'lead', seats].includes(key)) throw new ConfigError(`${path}.${key}`, 'not supported');
    }
    parseSeat(fusion.lead, `${path}.lead`);
    if (fusion.mode === 'review') return parseReadOnlySeat(fusion.reviewer, `${path}.reviewer`);
    const members = array(fusion.members, `${path}.members`);
    if (members.length !== 2) throw new ConfigError(`${path}.members`, 'expected exactly two members');
    members.forEach((member, index) => parseReadOnlySeat(member, `${path}.members[${index}]`));
  }
  const classNames = new Set<string>();
  const catalog = validateToolCatalog(config);
  for (const [index, entry] of array(config.classes, 'classes').entries()) {
    const path = `classes[${index}]`;
    const routeClass = requiredObject(entry, path);
    const name = string(routeClass.name, `${path}.name`, slug);
    const field = `${path} (${name})`;
    unique(name, classNames, `${field}.name`);
    optionalStrings(routeClass.requires, `${field}.requires`);
    optionalStrings(routeClass.safeCommands, `${field}.safeCommands`);
    optionalStrings(routeClass.requiredHostTools, `${field}.requiredHostTools`);
    if (routeClass.tools !== undefined) {
      const seen = new Set<string>();
      for (const [refIndex, value] of limitedArray(routeClass.tools, `${path}.tools`, 30).entries()) {
        const field = `${path}.tools[${refIndex}]`;
        const ref = requiredObject(value, field);
        const hasServer = Object.hasOwn(ref, 'server');
        if (hasServer === Object.hasOwn(ref, 'set') || Object.keys(ref).length !== 1) {
          throw new ConfigError(field, 'expected exactly one of server or set');
        }
        const refValue = hasServer
          ? serverReference(ref.server, `${field}.server`, catalog.servers)
          : toolReference(ref.set, `${field}.set`, 'set', catalog.sets);
        unique(refValue, seen, field);
      }
    }
    if (Array.isArray(routeClass.requiredHostTools)) {
      for (const [index, tool] of routeClass.requiredHostTools.entries()) {
        if (tool !== '*' && !/^[a-z\d_-]+$/i.test(tool)) {
          throw new ConfigError(`${field}.requiredHostTools[${index}]`,
            'expected an MCP server name (letters, digits, _ or -) or "*"');
        }
      }
    }
    const routes = array(routeClass.routes, `${field}.routes`);
    // The tools preview only reads route targets to identify their providers.
    // Route editing may leave a class without a route or model until Save.
    if (toolsPreview) {
      routes.forEach((route, index) => requiredObject(route, `${field}.routes[${index}]`));
      continue;
    }
    if (!routes.length) throw new ConfigError(`${field}.routes`, 'at least one route is required');
    routes.forEach((route, index) => parseSeat(route, `${field}.routes[${index}]`));
    if (routeClass.fusion !== undefined) parseFusion(routeClass.fusion, `${field}.fusion`);
  }
  return value as Config;
}

export function expandRoutes(config: Config, cls: Class): (Route & { group?: string; slot: number })[] {
  const groups = new Map(config.groups?.map(group => [group.name, group.accounts]));
  return cls.routes.flatMap((route, slot) => 'group' in route
    ? groups.get(route.group)!.map(account => ({ account, ...route, slot }))
    : [{ ...route, slot }]);
}

function sameSeat(a: Seat, b: Seat): boolean {
  return a.model === b.model && a.effort === b.effort &&
    ('group' in a ? 'group' in b && a.group === b.group : 'account' in b && a.account === b.account);
}

/** The routes a run tries in order. With Fusion on, the lead goes first and the saved routes back it up. */
export function orderedRoutes(cls: Class): Seat[] {
  const lead = cls.fusion?.lead;
  return lead ? [lead, ...cls.routes.filter(route => !sameSeat(route, lead))] : cls.routes;
}

/** How a Fusion class reads in a host's model picker. */
export function describeTeam({ fusion }: Class): string | undefined {
  if (!fusion) return;
  if (fusion.mode === 'review') return `Review: ${fusion.lead.model}, reviewed by ${fusion.reviewer.model}`;
  return `Panel: ${fusion.members.map(member => member.model).join(' + ')}, led by ${fusion.lead.model}`;
}

export type AutoReason = 'soonest_reset' | 'only_one_with_quota' | 'none_with_quota' | 'no_reset_data';
export type AutoMember = { account: string; hasQuota: boolean; resetAt?: string };

export function autoOrder(members: AutoMember[]): { order: string[]; reason: AutoReason } {
  const available = members.filter(member => member.hasQuota);
  const unavailable = members.filter(member => !member.hasQuota);
  available.sort((a, b) => {
    if (!a.resetAt || !b.resetAt) return Number(Boolean(b.resetAt)) - Number(Boolean(a.resetAt));
    return Date.parse(a.resetAt) - Date.parse(b.resetAt);
  });
  const reason: AutoReason = available.length === 0 ? 'none_with_quota' :
    available.length === 1 ? 'only_one_with_quota' : available[0].resetAt ? 'soonest_reset' : 'no_reset_data';
  return { order: [...available, ...unavailable].map(member => member.account), reason };
}

export function memberReset(windows: Window[]): string | undefined {
  return windows.map(window => window.resetAt).filter((time): time is string => time !== undefined).sort().at(-1);
}

// Settings can display and repair a legacy pay-as-you-go route. Runs and writes
// always use strict validation.
export function loadConfig({ settingsDraft = false, readOnly = false } = {}): Config | null {
  const path = configPath();
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.()) throw new ConfigError(path, 'expected a regular file owned by the current user');
    if (!readOnly && (info.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(fd, 'utf8'));
    } catch {
      throw new ConfigError(path, 'invalid JSON');
    }
    return parseConfig(parsed, settingsDraft);
  } finally {
    closeSync(fd);
  }
}

export function settingsSnapshot({ readOnly = false } = {}) {
  try {
    const config: Config = loadConfig({ settingsDraft: true, readOnly }) ?? { version: 1 as const, accounts: [], classes: [] };
    return { config, revision: sha256(JSON.stringify(config)) };
  } catch (error) {
    throw new ConfigError(configPath(), error instanceof ConfigError ? error.message : 'Could not read config.json');
  }
}

export function saveConfig(config: unknown): Config {
  const validated = validateConfig(config);
  atomicJson(configPath(), validated);
  return validated;
}

export function absoluteAccount(account: Account): Account {
  function expand(path: string): string {
    if (path === '~') return homedir();
    if (path.startsWith('~/')) return join(homedir(), path.slice(2));
    return isAbsolute(path) ? path : resolve(configPath(), '..', path);
  }
  const bin = account.bin?.includes('/') ? expand(account.bin) : account.bin;
  return { ...account, home: expand(account.home), bin };
}

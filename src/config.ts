import { closeSync, constants, fchmodSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { atomicJson } from './storage.js';
import type { Account, Class, Config, Provider, Route, Window } from './types.js';

const providers = new Set<Provider>(['claude', 'codex', 'opencode-go', 'agy']);
const slug = /^[a-z0-9][a-z0-9_-]*$/;
export const goModel = /^opencode-go\/[a-zA-Z0-9_.-]+$/;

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

export function validateConfig(value: unknown): Config {
  return parseConfig(value);
}

function parseConfig(value: unknown, settingsDraft = false): Config {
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
  const classNames = new Set<string>();
  for (const [index, entry] of array(config.classes, 'classes').entries()) {
    const path = `classes[${index}]`;
    const routeClass = requiredObject(entry, path);
    const name = string(routeClass.name, `${path}.name`, slug);
    const field = `${path} (${name})`;
    unique(name, classNames, `${field}.name`);
    optionalStrings(routeClass.requires, `${field}.requires`);
    optionalStrings(routeClass.safeCommands, `${field}.safeCommands`);
    optionalStrings(routeClass.requiredHostTools, `${field}.requiredHostTools`);
    if (Array.isArray(routeClass.requiredHostTools)) {
      for (const [index, tool] of routeClass.requiredHostTools.entries()) {
        if (tool !== '*' && !/^[a-z\d_-]+$/i.test(tool)) {
          throw new ConfigError(`${field}.requiredHostTools[${index}]`,
            'expected an MCP server name (letters, digits, _ or -) or "*"');
        }
      }
    }
    const routes = array(routeClass.routes, `${field}.routes`);
    if (!routes.length) throw new ConfigError(`${field}.routes`, 'at least one route is required');
    for (const [routeIndex, entry] of routes.entries()) {
      const path = `${field}.routes[${routeIndex}]`;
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
    }
  }
  return value as Config;
}

export function expandRoutes(config: Config, cls: Class): (Route & { group?: string; slot: number })[] {
  const groups = new Map(config.groups?.map(group => [group.name, group.accounts]));
  return cls.routes.flatMap((route, slot) => 'group' in route
    ? groups.get(route.group)!.map(account => ({ account, ...route, slot }))
    : [{ ...route, slot }]);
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

import { createHash } from 'node:crypto';
import { capScope } from './adapters/index.js';
import type { Account, Class, Comparison, Config, Model, Provider, Route, Window } from './types.js';
import { matchesUsageScope, usageConnection } from './usage.js';

export const isLevel = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value);
export const isModel = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(value);

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function primaryKey(config: Config, cls: Class) {
  const route = cls.routes[0];
  if (!route) return;
  const group = 'group' in route ? config.groups?.find(item => item.name === route.group) : undefined;
  const members = 'account' in route ? [route.account] : group?.accounts ?? [];
  const connections = members.map(id => {
    const account = config.accounts.find(item => item.id === id);
    return account && usageConnection(account);
  });
  return 'v2:' + digest(['account' in route ? ['direct', route.account] : ['group', route.group, group?.mode ?? 'manual'],
    connections, route.model, route.effort]);
}

type CatalogEntry = { efforts?: string[]; comparison?: Comparison };
export function neighbours(entry: CatalogEntry, saved: string | null): string[] {
  if (!saved || !entry.comparison || !entry.efforts) return [];
  const order = entry.comparison.ordered.filter(level => isLevel(level) && !['default', 'ultra', 'persistent'].includes(level)
    && entry.efforts!.includes(level));
  const index = order.indexOf(saved);
  if (index < 0 || new Set(order).size !== order.length) return [];
  return [order[index - 1], order[index + 1]].filter(Boolean);
}

export type Capacity = { code?: 'cap' | 'low_capacity' | 'unknown_capacity'; remaining?: number; resetAt?: string; modelOnly?: boolean };
export function scopedCapacity(account: Account, route: Route, windows: Window[] = []): Capacity {
  const scope = capScope(account, route);
  const relevant = windows.filter(({ appliesTo }) => !appliesTo ||
    ('pool' in appliesTo ? appliesTo.pool === scope : account.provider !== 'agy' && matchesUsageScope(appliesTo, route.model)));
  const empty = relevant.find(window => window.remainingPercent === 0);
  if (empty) return { code: 'cap', remaining: 0, resetAt: empty.resetAt, modelOnly: !!empty.appliesTo };
  if (account.provider === 'claude' && !relevant.some(window => !window.appliesTo)) return { code: 'unknown_capacity' };
  if (account.provider === 'agy' && !relevant.some(window => window.appliesTo)) return { code: 'unknown_capacity' };
  if (account.provider === 'opencode-go' && ['five_hour', 'weekly', 'monthly'].some(name =>
    !relevant.some(window => !window.appliesTo && window.name === name))) return { code: 'unknown_capacity' };
  if (!relevant.length || relevant.some(({ remainingPercent: value }) =>
    value === undefined || !Number.isFinite(value) || value < 0 || value > 100)) return { code: 'unknown_capacity' };
  const lowest = relevant.reduce((a, b) => a.remainingPercent! <= b.remainingPercent! ? a : b);
  const remaining = lowest.remainingPercent!;
  return { remaining, modelOnly: !!lowest.appliesTo, code: remaining <= 20 ? 'low_capacity' : undefined };
}

type MemberFacts = { catalog?: Model[] | null; capacity?: Capacity };
export type Facts = MemberFacts & { members?: MemberFacts[]; selected?: number };
type Reason = 'no_route' | 'group' | Provider | 'unchecked' | 'failed' | 'default' | 'ultra' | 'persistent' |
  'unranked' | 'singleton' | 'unconfirmed' | 'unsupported' | Capacity['code'];
export type Eligibility = Capacity & { ok: boolean; reason?: Reason; neighbours: string[]; catalogRevision?: string;
  provider?: Provider; exactModel?: string };

export function primaryEligibility(config: Config, cls: Class, facts: Facts, pausedMember?: number): Eligibility {
  const route = cls.routes[0];
  const unavailable = (reason: Reason) => ({ ok: false, reason, neighbours: [] });
  if (!route) return unavailable('no_route');
  const group = 'group' in route ? config.groups?.find(item => item.name === route.group) : undefined;
  const ids = 'account' in route ? [route.account] : group?.accounts ?? [];
  const account = config.accounts.find(item => item.id === ids[0]);
  const provider = account?.provider;
  if (group && provider !== 'claude') return unavailable('group');
  if (provider !== 'codex' && provider !== 'claude' && !(provider === 'agy' && account?.riskAccepted) &&
      !(provider === 'opencode-go' && account?.overageOffConfirmed)) {
    return unavailable(provider ?? 'no_route');
  }
  const members = group ? facts.members ?? [] : [facts];
  if (members.some(item => item.catalog === null)) return unavailable('failed');
  if (members.length !== ids.length || members.some(item => !item.catalog)) return unavailable('unchecked');
  const saved = route.effort;
  const entries = members.flatMap(item => item.catalog!.find(model => model.id === route.model) ?? []);
  if (entries.length !== ids.length || !isModel(route.model)) return unavailable('unsupported');
  const exactModel = entries[0].comparison?.exactModel;
  if (!isModel(exactModel) || (provider !== 'claude' && exactModel !== route.model) ||
      entries.some(entry => entry.comparison?.exactModel !== exactModel)) return unavailable('unsupported');
  const limited = (reason: Reason) => ({ ...unavailable(reason), provider, exactModel });
  if (!saved || saved === 'default') return limited('default');
  if (saved === 'ultra' || saved === 'persistent') return limited(saved);
  if (entries.some(entry => !entry.efforts.includes(saved))) return limited('unsupported');
  if (!isLevel(saved) || entries.some(entry => !entry.comparison!.ordered.includes(saved))) return limited('unranked');
  // Intersect neighbours, not catalogs. One member's intermediate step must never be skipped.
  const choices = neighbours(entries[0], saved).filter(level => entries.every(entry => neighbours(entry, saved).includes(level)));
  if (!choices.length) return limited(group ? 'unsupported' : 'singleton');
  const confirmable = entries.every(entry => entry.comparison!.confirmable);
  const catalogRevision = digest(provider === 'codex' ? [route.model, entries[0].comparison!.ordered, confirmable, choices]
    : [provider, exactModel, entries.map(entry => entry.comparison!.ordered), confirmable, choices]);
  const capacity = group ? members[(pausedMember ?? facts.selected ?? 1) - 1]?.capacity : facts.capacity;
  const reason = !confirmable ? (provider === 'codex' ? 'unconfirmed' : provider) : capacity?.code ??
    (capacity?.remaining === undefined || !(capacity.remaining > 20 && capacity.remaining <= 100) ? 'unknown_capacity' : undefined);
  return { ...capacity, ok: !reason, reason, neighbours: choices, catalogRevision, provider, exactModel };
}

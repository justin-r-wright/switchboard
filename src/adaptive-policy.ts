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
  const relevant = windows.filter(({ appliesTo }) => !appliesTo ||
    matchesUsageScope(appliesTo, 'pool' in appliesTo ? capScope(account, route) : route.model));
  const empty = relevant.find(window => window.remainingPercent === 0);
  if (empty) return { code: 'cap', remaining: 0, resetAt: empty.resetAt, modelOnly: !!empty.appliesTo };
  if (!relevant.length || relevant.some(({ remainingPercent: value }) =>
    value === undefined || !Number.isFinite(value) || value < 0 || value > 100)) return { code: 'unknown_capacity' };
  const lowest = relevant.reduce((a, b) => a.remainingPercent! <= b.remainingPercent! ? a : b);
  const remaining = lowest.remainingPercent!;
  return { remaining, modelOnly: !!lowest.appliesTo, code: remaining <= 20 ? 'low_capacity' : undefined };
}

export type Facts = { catalog?: Model[] | null; capacity?: Capacity };
type Reason = 'no_route' | 'group' | Provider | 'unchecked' | 'failed' | 'default' | 'ultra' | 'persistent' |
  'unranked' | 'singleton' | 'unconfirmed' | 'unsupported' | Capacity['code'];
export type Eligibility = Capacity & { ok: boolean; reason?: Reason; neighbours: string[]; catalogRevision?: string };

export function primaryEligibility(config: Config, cls: Class, { catalog, capacity }: Facts): Eligibility {
  const route = cls.routes[0];
  const unavailable = (reason: Reason) => ({ ok: false, reason, neighbours: [] });
  if (!route) return unavailable('no_route');
  if ('group' in route) return unavailable('group');
  const account = config.accounts.find(item => item.id === route.account);
  if (account?.provider !== 'codex') return unavailable(account?.provider ?? 'no_route');
  if (!catalog) return unavailable(catalog === null ? 'failed' : 'unchecked');
  const entry = catalog.find(model => model.id === route.model);
  const saved = route.effort;
  if (!saved || saved === 'default') return unavailable('default');
  if (saved === 'ultra' || saved === 'persistent') return unavailable(saved);
  if (!entry || !isModel(route.model) || !entry.efforts.includes(saved)) return unavailable('unsupported');
  if (!entry.comparison?.ordered.includes(saved) || !isLevel(saved)) return unavailable('unranked');
  if (entry.comparison.exactModel !== route.model) return unavailable('unsupported');
  const choices = neighbours(entry, saved);
  if (!choices.length) return unavailable('singleton');
  const catalogRevision = digest([route.model, entry.comparison.ordered, entry.comparison.confirmable, choices]);
  const reason = !entry.comparison.confirmable ? 'unconfirmed' : capacity?.code ??
    (capacity?.remaining === undefined || !(capacity.remaining > 20 && capacity.remaining <= 100) ? 'unknown_capacity' : undefined);
  return { ...capacity, ok: !reason, reason, neighbours: choices, catalogRevision };
}

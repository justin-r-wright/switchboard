import { createHash } from 'node:crypto';
import type { Account, TokenCounts, Window } from './types.js';

export const usageCacheMs = 60_000;

export function usageConnection(account: Account): string {
  return JSON.stringify([account.id, account.provider, account.home, account.bin,
    account.overageOffConfirmed === true, account.riskAccepted === true]);
}

export function matchesUsageScope(scope: NonNullable<Window['appliesTo']>, modelOrPool: string): boolean {
  if ('pool' in scope) return scope.pool === modelOrPool;
  if ('family' in scope) return modelOrPool.toLowerCase().includes(scope.family);
  return scope.model === modelOrPool || scope.alternate === modelOrPool;
}

export function sessionHash(id: string): string {
  return createHash('sha256').update(id).digest('hex');
}

export function trackSessions() {
  const hashes = new Map<string, string>();
  const ids = new Set<string>();
  let pattern: RegExp | undefined;
  let overflow = false;
  let spellingBytes = 0;

  function observe(id: string) {
    if (overflow || !id || ids.has(id)) return;
    if (ids.size >= 256 || id.length > 512 || Buffer.byteLength(id) > 512) {
      overflow = true;
      return;
    }
    const escaped = JSON.stringify(id).slice(1, -1);
    // Bound matcher compilation as well as the number of distinct IDs.
    spellingBytes += Buffer.byteLength(id) + (escaped === id ? 0 : Buffer.byteLength(escaped));
    if (spellingBytes > 8 * 1024) {
      overflow = true;
      return;
    }
    ids.add(id);
    const digest = sessionHash(id);
    hashes.set(id, digest);
    if (!hashes.has(escaped)) hashes.set(escaped, digest);
    pattern = undefined;
  }

  function matcher() {
    if (!pattern && hashes.size) {
      const spellings = [...hashes.keys()].sort((a, b) => b.length - a.length);
      pattern = new RegExp(spellings.map(id => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
    }
    return pattern;
  }

  function hash(value: string, limit: number): string | undefined {
    if (overflow || value.length > limit) return;
    const matches = matcher();
    if (!matches) return value;
    matches.lastIndex = 0;
    let output = '';
    let offset = 0;
    let length = value.length;
    for (let match = matches.exec(value); match; match = matches.exec(value)) {
      const replacement = hashes.get(match[0])!;
      length += replacement.length - match[0].length;
      if (length > limit) return;
      output += value.slice(offset, match.index) + replacement;
      offset = matches.lastIndex;
    }
    return output + value.slice(offset);
  }

  return {
    observe, hash, get overflow() { return overflow; },
    contains(value: string) {
      if (overflow) return true;
      const matches = matcher();
      return matches !== undefined && value.search(matches) !== -1;
    },
  };
}

export function counter(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
}

export function counts(input: unknown, output: unknown, write: unknown, read: unknown): TokenCounts {
  const entries = { inputTokens: input, outputTokens: output, cacheWriteTokens: write, cacheReadTokens: read };
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => counter(value) !== undefined));
}

export type ReportedTokens = Partial<Record<'input' | 'output' | 'cacheRead' | 'cacheWrite', number>>;

export function reportedTokens(usage?: TokenCounts): ReportedTokens | undefined {
  if (!usage) return undefined;
  const entries = Object.entries({
    input: usage.inputTokens,
    output: usage.outputTokens,
    cacheRead: usage.cacheReadTokens,
    cacheWrite: usage.cacheWriteTokens,
  }).filter(([, value]) => counter(value) !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function totalCounts<K extends string>(responses: Iterable<Partial<Record<K, number>>>): Partial<Record<K, number>> {
  const total: Partial<Record<K, number>> = {};
  for (const response of responses) {
    for (const key of Object.keys(response) as K[]) {
      total[key] = (total[key] ?? 0) + response[key]!;
    }
  }
  return total;
}

// Keep only bounded opaque identifiers from the provider's explicit request ID fields.
export function requestId(value: unknown): string | undefined {
  if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)) return value;
}

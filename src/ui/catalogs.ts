import { probeMs, ProviderError } from '../adapters/process.js';
import { optIn } from '../adapters/shared.js';
import { cacheManualCatalog } from '../adaptive-state.js';
import { isVersion, type CatalogCheck } from '../adaptive-policy.js';
import { settingsSnapshot } from '../config.js';
import { listModels } from '../index.js';
import { blockedReason } from '../router.js';
import type { Account, Config, Model, Provider } from '../types.js';
import { usageConnection as connection } from '../usage.js';

const minute = 60_000;
const refreshMs = 6 * 60 * minute;
const maxProbes = 4;
type Entry = { models?: Model[] | null; check: CatalogCheck; due: number; failures: number };

function backoff(entry: Entry) {
  entry.due = Date.now() + minute * Math.min(60, 2 ** entry.failures++);
  return new Date(entry.due).toISOString();
}

function failureCode(error: unknown): NonNullable<CatalogCheck['code']> {
  if (!(error instanceof ProviderError)) return 'other';
  const { reason, outcome, claudeRefusalKind: kind } = error.failure;
  if (kind === 'signed_out' || kind === 'identity_mismatch') return kind;
  if (reason === 'agy not signed in') return 'signed_out';
  if (/cannot start|executable not found|ENOENT/i.test(reason)) return 'cli_missing';
  if (/timed out/i.test(reason)) return 'timeout';
  if (/malformed|unreadable|could not be read|failed \(exit/i.test(reason)) return 'unreadable';
  if (outcome === 'outage') return 'unavailable';
  return kind || error.failure.blockProvider ? 'blocked' : 'other';
}

// All adapters list the entire account in one pass (agy asks once per distinct base model).
// The editor shares the same in-flight reads and concurrency budget as the background queue.
export function modelCatalogs(onReady: () => void) {
  const cache = new Map<string, Entry>();
  const pending = new Map<string, Promise<Model[]>>();
  const queue = new Map<string, Account>();
  const primaries = new Set<string>();
  let closed = false;
  let timer: NodeJS.Timeout | undefined;

  function store(config: Config, account: Account, models: Model[] | null) {
    try { cacheManualCatalog(config, account, models); } catch { /* missing member evidence defers Manual enrollment */ }
  }

  function read(account: Account, refreshModels = false) {
    const key = connection(account);
    const active = pending.get(key);
    if (active) return active;
    const cached = cache.get(key);
    if (cached && cached.due > Date.now() && (!refreshModels || !cached.models)) {
      return cached.models ? Promise.resolve(cached.models) : Promise.reject(new Error('Model list unavailable'));
    }
    if (pending.size >= maxProbes) return;
    queue.delete(key);
    const entry: Entry = { check: { account: account.id, status: 'checking' }, due: Infinity,
      failures: cache.get(key)?.failures ?? 0 };
    cache.set(key, entry);
    const load = async () => {
      let code: CatalogCheck['code'];
      try {
        // A queued ID can be reassigned to a different connection while another read finishes.
        const current = settingsSnapshot({ readOnly: true }).config.accounts.find(item => item.id === account.id);
        if (!current || connection(current) !== key) throw new Error('Account changed');
        if (optIn(account) || blockedReason(account)) {
          code = 'blocked';
          throw new Error('Account blocked');
        }
        const models = await listModels(account.id);
        if (!models.length) {
          code = 'unreadable';
          throw new Error('Model list unavailable');
        }
        entry.models = models;
        entry.check.status = 'checked';
        if (account.provider === 'agy' && models.some(model => !isVersion(model.cliVersion))) {
          // Keep the selectable list, but retry the missing version before allowing requested trials.
          entry.check.retryAt = backoff(entry);
        } else {
          entry.failures = 0;
          entry.due = Date.now() + refreshMs;
        }
        return models;
      } catch (error) {
        entry.models = null;
        code ??= failureCode(error);
        entry.check = { account: account.id, status: 'failed', code, retryAt: backoff(entry),
          ...(code === 'timeout' && { timeoutSeconds: probeMs / 1000 }) };
        throw error;
      } finally {
        if (!closed && cache.get(key) === entry) {
          const { config } = settingsSnapshot({ readOnly: true });
          if (config.accounts.some(item => connection(item) === key)) {
            store(config, account, entry.models ?? null);
            if (entry.models) onReady();
          }
        }
      }
    };
    const promise = load().finally(() => {
      pending.delete(key);
      pump();
    });
    pending.set(key, promise);
    return promise;
  }

  function pump() {
    if (closed) return;
    for (const [key, account] of queue) {
      if (pending.size >= maxProbes) break;
      if (pending.has(key)) continue;
      void read(account)?.catch(() => {}); // The UI reads only the safe failure code.
    }
    clearTimeout(timer);
    let next = Date.now() + minute;
    for (const [key, entry] of cache) {
      if (primaries.has(key) && !queue.has(key)) next = Math.min(next, entry.due);
    }
    timer = setTimeout(() => refresh(), Math.max(1, next - Date.now())).unref();
  }

  function refresh(upgraded?: Provider, saved = false) {
    if (closed) return;
    let config: Config;
    try { config = settingsSnapshot({ readOnly: true }).config; }
    catch {
      clearTimeout(timer);
      timer = setTimeout(() => refresh(), minute).unref();
      return;
    }
    const ids = new Set(config.classes.flatMap(cls => {
      const route = cls.routes[0];
      if (!route) return [];
      return 'account' in route ? [route.account] : config.groups?.find(g => g.name === route.group)?.accounts ?? [];
    }));
    queue.clear();
    primaries.clear();
    const keys = new Set(config.accounts.map(connection));
    for (const key of cache.keys()) if (!keys.has(key)) cache.delete(key);
    for (const account of config.accounts) {
      const key = connection(account);
      if (account.provider === upgraded) cache.delete(key);
      if (!ids.has(account.id)) continue;
      primaries.add(key);
      const entry = cache.get(key);
      if (!entry || entry.due <= Date.now()) queue.set(key, account);
      else if (saved && entry.models !== undefined) store(config, account, entry.models);
    }
    pump();
  }

  return {
    read, refresh,
    facts(account: Account) {
      const key = connection(account);
      const entry = queue.has(key) ? undefined : cache.get(key);
      return { catalog: entry?.models, check: entry?.check ?? { account: account.id, status: 'checking' as const } };
    },
    close() { closed = true; clearTimeout(timer); queue.clear(); },
  };
}

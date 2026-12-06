import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { appReferences } from './class-tools.js';
import { appIdPattern } from './config.js';
import { canonicalUrl, readMcpAuthIndex } from './mcp-auth.js';
import { keyStore } from './mcp-keys.js';
import { guardedFetch, McpNetworkError, record } from './mcp-network.js';
import { initializeMessage } from './mcp-oauth.js';
import { runProxy } from './mcp-proxy.js';
import { listAllTools, toolListRequestId, type ListedTool } from './mcp-tool-list.js';
import { displayText, redact } from './redact.js';
import { keychainStore } from './secret-store.js';
import type { ToolAddDeps } from './tool-adds.js';
import type { Config } from './types.js';

const cacheTtlMs = 10 * 60_000;
const defaultDiscoveryTimeoutMs = 15_000;
const maxApps = 100;
const maxConcurrent = 4;

export type GatewayAppsOptions = ToolAddDeps & { discoveryTimeoutMs?: number };

// One kept catalog entry. `rawId` is the id exactly as the gateway sent it and decides every rule;
// `id` is only its display form.
type CatalogEntry = {
  rawId: string;
  id: string;
  name: string;
  description: string;
  available: boolean;
  reason?: string;
  connectUrl?: string;
};

type CachedApp = CatalogEntry & { pickable: boolean; tools: number };

type DiscoveryResult =
  | {
    state: 'ok';
    listedAt: string;
    gateway: { prefix: string; tools: number; otherTools: number };
    apps: CachedApp[];
  }
  | { state: 'not-gateway'; listedAt: string }
  | { state: 'error'; listedAt: string; error: string };

export type GatewayAppView = {
  id: string;
  ref: string | null;
  name: string;
  description: string;
  status: 'connected' | 'needs-setup' | 'no-tools';
  tools: number;
  reason?: string;
  connectUrl?: string;
  usedBy: { classes: string[]; sets: string[] };
};

export type GatewayServerView = {
  name: string;
  resource: string;
  state: 'ok' | 'not-gateway' | 'sign-in required' | 'error';
  error?: string;
  listedAt?: string;
  gateway?: { prefix: string; tools: number; otherTools: number };
  apps?: GatewayAppView[];
};

function extractConnectUrl(text: string, resource: string): string | undefined {
  const serverUrl = new URL(resource);
  if (serverUrl.protocol !== 'https:') return;
  const match = /https:\/\/[^\s<>"'`)\]]+/i.exec(text);
  if (!match) return;
  const candidate = match[0].replace(/[.,;:!?]+$/, '');
  // Only the first https link counts. Drop it when redaction touched it (the match stops before "]",
  // so look for the opening of the mark) or when it holds userinfo, a backslash or a control character.
  if (candidate.includes('[redacted') || /[\x00-\x1f\x7f\\]/.test(candidate) || /^https:\/\/[^/?#]*@/i.test(candidate)) return;
  let parsed: URL;
  try { parsed = new URL(candidate); } catch { return; }
  if (parsed.protocol !== 'https:' || parsed.origin !== serverUrl.origin || parsed.username || parsed.password ||
      parsed.href.length > 2048) return;
  return parsed.href;
}

function detectGatewayPrefix(tools: ListedTool[]): string | undefined {
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  const prefixes: string[] = [];
  for (const tool of tools) {
    if (!tool.name.endsWith('_list_apps')) continue;
    const prefix = tool.name.slice(0, -'_list_apps'.length);
    if (!prefix || !byName.has(`${prefix}_search_tools`)) continue;
    prefixes.push(prefix);
  }
  if (prefixes.length !== 1) return;
  const prefix = prefixes[0];
  const listTool = byName.get(`${prefix}_list_apps`)!;
  if (listTool.inputSchema?.required !== undefined &&
      (!Array.isArray(listTool.inputSchema.required) || listTool.inputSchema.required.length > 0)) return;
  if (listTool.annotations?.readOnlyHint === false || listTool.annotations?.destructiveHint === true) return;
  return prefix;
}

function extractAppsPayload(result: Record<string, unknown>): unknown[] | undefined {
  if (record(result.structuredContent) && Array.isArray(result.structuredContent.apps)) {
    return result.structuredContent.apps;
  }
  if (!Array.isArray(result.content)) return;
  for (const item of result.content) {
    if (!record(item) || item.type !== 'text' || typeof item.text !== 'string') continue;
    try {
      const parsed: unknown = JSON.parse(item.text);
      if (record(parsed) && Array.isArray(parsed.apps)) return parsed.apps;
    } catch { /* Ignore non-JSON text and stop on the first text block unless none match? Spec: first text content. */ }
    return;
  }
}

// Shape and text only: this step knows nothing about tools, the gateway prefix or picking.
// An optional field that is absent or null is "not given"; any other wrong type makes the entry malformed.
function parseEntry(entry: unknown, resource: string): CatalogEntry | undefined {
  if (!record(entry) || typeof entry.id !== 'string') return;
  const optional = (value: unknown, type: 'string' | 'number' | 'boolean') => value === undefined || value === null || typeof value === type;
  if (!optional(entry.name, 'string') || !optional(entry.description, 'string') || !optional(entry.reason, 'string') ||
      !optional(entry.available, 'boolean') || !optional(entry.tools, 'number')) return;
  if (typeof entry.tools === 'number' && !Number.isFinite(entry.tools)) return;
  const id = displayText(redact(entry.id), 128);
  if (!id) return;
  const text = (value: unknown) => typeof value === 'string' ? redact(value) : '';
  // The link is looked for in the whole reason; only the shown text is capped.
  const fullReason = text(entry.reason);
  const reason = displayText(fullReason, 300);
  const connectUrl = extractConnectUrl(fullReason, resource);
  return {
    rawId: entry.id,
    id,
    name: displayText(text(entry.name), 80) || id.slice(0, 80),
    description: displayText(text(entry.description), 300),
    available: entry.available !== false,
    ...(reason ? { reason } : {}),
    ...(connectUrl ? { connectUrl } : {}),
  };
}

// The same test the proxy filter applies to a picked app.
const ownsTool = (rawId: string, tool: ListedTool) => tool.name.startsWith(`${rawId}_`);

// Decides `ref` and nothing else. An app can be picked only when its id is a valid app id that is shown
// unchanged, and the filter prefix "<id>_" can't also match the gateway's own tools or another listed app's.
function canPick(entry: CatalogEntry, entries: CatalogEntry[], prefix: string): boolean {
  const filter = `${entry.rawId}_`;
  return appIdPattern.test(entry.rawId) && entry.rawId === entry.id && entry.rawId !== prefix &&
    !prefix.startsWith(filter) && !entries.some(other => other.rawId.startsWith(filter));
}

function normalizeApps(rawApps: unknown[], tools: ListedTool[], prefix: string, resource: string) {
  const entries: CatalogEntry[] = [];
  const seen = new Set<string>();
  for (const raw of rawApps) {
    if (entries.length >= maxApps) break;
    const entry = parseEntry(raw, resource);
    if (!entry || seen.has(entry.rawId)) continue;
    seen.add(entry.rawId);
    entries.push(entry);
  }
  const gatewayPrefix = `${prefix}_`;
  const apps: CachedApp[] = entries.map(entry => ({
    ...entry,
    pickable: canPick(entry, entries, prefix),
    tools: tools.filter(tool => ownsTool(entry.rawId, tool)).length,
  }));
  return {
    gateway: {
      prefix: displayText(redact(prefix), 64),
      tools: tools.filter(tool => tool.name.startsWith(gatewayPrefix)).length,
      otherTools: tools.filter(tool =>
        !tool.name.startsWith(gatewayPrefix) && !entries.some(entry => ownsTool(entry.rawId, tool))).length,
    },
    apps,
  };
}

async function discoverGateway(
  name: string,
  resource: string,
  credential: 'oauth' | 'key' | 'none',
  options: GatewayAppsOptions,
  now: () => number,
): Promise<DiscoveryResult> {
  const listedAt = new Date(now()).toISOString();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stderr.resume();
  const timeout = AbortSignal.any([
    AbortSignal.timeout(options.discoveryTimeoutMs ?? defaultDiscoveryTimeoutMs),
    ...(options.signal ? [options.signal] : []),
  ]);
  const output = createInterface({ input: stdout });
  const lines = output[Symbol.asyncIterator]();
  const stop = () => { output.close(); stdin.destroy(); };
  timeout.addEventListener('abort', stop, { once: true });
  const guarded = guardedFetch({ allowPrivate: true }, options);
  let refused: McpNetworkError | undefined;
  const proxy = runProxy({
    stdin, stdout, stderr,
    url: resource,
    name,
    store: options.store ?? keychainStore(),
    keys: options.keys ?? keyStore(),
    credential,
    signal: timeout,
    env: process.env,
    responseLimit: 4 * 1024 ** 2,
    fetch: async (url, init) => {
      try { return await guarded(url, init); } catch (error) {
        if (error instanceof McpNetworkError && !refused) refused = error;
        throw error;
      }
    },
  });
  let nextId = 1;
  const send = (message: Record<string, unknown>) => {
    timeout.throwIfAborted();
    stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  };
  // The JSON-RPC reply to request `id`, as the server sent it.
  async function received(id: number | string): Promise<Record<string, unknown>> {
    for (;;) {
      const line = await lines.next();
      if (line.done) return { error: { message: 'connection closed' } };
      const message: unknown = JSON.parse(line.value);
      if (record(message) && message.id === id && !Object.hasOwn(message, 'method')) return message;
    }
  }
  async function reply(id: number): Promise<{ result?: Record<string, unknown>; error?: string }> {
    const message = await received(id);
    if (record(message.error)) {
      const msg = typeof message.error.message === 'string' ? message.error.message : 'request failed';
      return { error: msg };
    }
    return { result: record(message.result) ? message.result : undefined };
  }

  try {
    const initId = nextId++;
    send({ ...initializeMessage, id: initId });
    const init = await reply(initId);
    if (!init.result) return { state: 'error', listedAt, error: displayText(redact(init.error ?? 'failed to initialize'), 200) };
    send({ method: 'notifications/initialized' });

    const listing = await listAllTools((cursor, n) => {
      // A string id built from the 1-based page number, so discovery and the run proxy send identical requests.
      const id = toolListRequestId(n);
      send({ id, method: 'tools/list', params: cursor ? { cursor } : {} });
      return received(id);
    });
    // A request that failed may work next time: `error`, which isn't cached. Any other failed listing is how
    // this server answers, and the run proxy refuses a per-app pick on it, so no pick is offered.
    if (!listing.ok && listing.reason === 'request') {
      return { state: 'error', listedAt, error: displayText(redact(listing.message), 200) };
    }
    if (!listing.ok) return { state: 'not-gateway', listedAt };
    // Each name once: the first entry with a name is the one that's read.
    const firstByName = new Map<string, ListedTool>();
    for (const tool of listing.tools) if (!firstByName.has(tool.name)) firstByName.set(tool.name, tool);
    const tools = [...firstByName.values()];

    const prefix = detectGatewayPrefix(tools);
    if (!prefix) return { state: 'not-gateway', listedAt };

    const callId = nextId++;
    send({ method: 'tools/call', id: callId, params: { name: `${prefix}_list_apps`, arguments: {} } });
    const called = await reply(callId);
    if (called.error || !called.result || called.result.isError === true) {
      return { state: 'error', listedAt, error: displayText(redact(called.error ?? 'list_apps failed'), 200) };
    }
    const rawApps = extractAppsPayload(called.result);
    if (!rawApps) return { state: 'error', listedAt, error: 'invalid gateway app catalog' };
    const { gateway, apps } = normalizeApps(rawApps, tools, prefix, resource);
    return { state: 'ok', listedAt, gateway, apps };
  } catch (error) {
    const raw = refused?.code ?? (error instanceof Error ? error.message : 'request failed');
    return { state: 'error', listedAt, error: displayText(redact(raw), 200) || 'request failed' };
  } finally {
    stdin.end();
    await proxy.catch(() => {});
    timeout.removeEventListener('abort', stop);
    output.close();
    stdout.destroy();
    stderr.destroy();
  }
}

export function uiGatewayApps(options: GatewayAppsOptions = {}) {
  const now = options.now ?? Date.now;
  type InFlight = {
    generation: number;
    credential: 'oauth' | 'key' | 'none';
    promise: Promise<DiscoveryResult>;
  };
  const cache = new Map<string, { at: number; result: Exclude<DiscoveryResult, { state: 'error' }> }>();
  const inFlight = new Map<string, InFlight>();
  const generations = new Map<string, number>();
  let active = 0;
  const waiters: (() => void)[] = [];

  async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= maxConcurrent) await new Promise<void>(resolve => waiters.push(resolve));
    active++;
    try { return await fn(); }
    finally {
      active--;
      waiters.shift()?.();
    }
  }

  function invalidate(resource: string) {
    const canonical = canonicalUrl(resource) ?? resource;
    generations.set(canonical, (generations.get(canonical) ?? 0) + 1);
    cache.delete(canonical);
  }

  function project(
    serverName: string,
    resource: string,
    result: DiscoveryResult,
    saved: Config | null,
  ): GatewayServerView {
    if (result.state === 'not-gateway') {
      return { name: serverName, resource, state: 'not-gateway', listedAt: result.listedAt };
    }
    if (result.state === 'error') {
      return { name: serverName, resource, state: 'error', error: result.error, listedAt: result.listedAt };
    }
    return {
      name: serverName,
      resource,
      state: 'ok',
      listedAt: result.listedAt,
      gateway: result.gateway,
      apps: result.apps.map(app => {
        const status: GatewayAppView['status'] = !app.available
          ? 'needs-setup'
          : app.tools > 0 ? 'connected' : 'no-tools';
        return {
          id: app.id,
          ref: app.pickable ? `${serverName}/${app.rawId}` : null,
          name: app.name,
          description: app.description,
          status,
          tools: app.tools,
          ...(app.reason ? { reason: app.reason } : {}),
          ...(app.connectUrl ? { connectUrl: app.connectUrl } : {}),
          usedBy: appReferences(saved, serverName, app.rawId),
        };
      }),
    };
  }

  async function fetchServer(
    serverName: string,
    resource: string,
    credential: 'oauth' | 'key' | 'none',
    refresh: boolean,
  ): Promise<DiscoveryResult> {
    for (;;) {
      const generation = generations.get(resource) ?? 0;
      const existing = inFlight.get(resource);
      if (existing) {
        if (existing.generation === generation && existing.credential === credential) {
          return existing.promise;
        }
        await existing.promise.catch(() => {});
        continue;
      }
      const cached = !refresh ? cache.get(resource) : undefined;
      if (cached && now() - cached.at < cacheTtlMs) return cached.result;
      if (refresh) cache.delete(resource);
      const entry: InFlight = { generation, credential, promise: null! };
      entry.promise = (async () => {
        try {
          const result = await withSlot(() => discoverGateway(serverName, resource, credential, options, now));
          if ((generations.get(resource) ?? 0) === generation && result.state !== 'error') {
            cache.set(resource, { at: now(), result });
          }
          return result;
        } finally {
          if (inFlight.get(resource) === entry) inFlight.delete(resource);
        }
      })();
      inFlight.set(resource, entry);
      return entry.promise;
    }
  }

  async function list(saved: Config | null, { refresh = false } = {}): Promise<{ servers: GatewayServerView[] }> {
    const index = new Map(readMcpAuthIndex().servers.map(row => [row.resource, row]));
    const httpServers = (saved?.toolServers ?? [])
      .filter((server): server is Extract<NonNullable<Config['toolServers']>[number], { type: 'http' }> => server.type === 'http');
    const servers = await Promise.all(httpServers.map(async server => {
      const resource = canonicalUrl(server.url)!;
      const row = index.get(resource);
      if (row?.status !== 'signed-in' && row?.status !== 'open') {
        return { name: server.name, resource, state: 'sign-in required' as const };
      }
      const credential = row.status === 'open' ? 'none' : row.auth === 'key' ? 'key' : 'oauth';
      const result = await fetchServer(server.name, resource, credential, refresh);
      return project(server.name, resource, result, saved);
    }));
    return { servers };
  }

  return { list, invalidate };
}

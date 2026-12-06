import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { appReferences } from './class-tools.js';
import { appIdPattern } from './config.js';
import { canonicalUrl, readMcpAuthIndex } from './mcp-auth.js';
import { keyStore } from './mcp-keys.js';
import { endpointUrl, guardedFetch, McpNetworkError, record } from './mcp-network.js';
import { initializeMessage } from './mcp-oauth.js';
import { runProxy } from './mcp-proxy.js';
import { displayText, redact } from './redact.js';
import { keychainStore } from './secret-store.js';
import type { ToolAddDeps } from './tool-adds.js';
import type { Config } from './types.js';

const cacheTtlMs = 10 * 60_000;
const discoveryTimeoutMs = 15_000;
const maxPages = 10;
const maxTools = 1000;
const maxApps = 100;
const maxConcurrent = 4;

type ListedTool = {
  name: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
};

type CachedApp = {
  id: string;
  pickable: boolean;
  name: string;
  description: string;
  available: boolean;
  tools: number;
  reason?: string;
  connectUrl?: string;
};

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
  const parsed = endpointUrl(candidate, false);
  if (!parsed || parsed.protocol !== 'https:' || parsed.origin !== serverUrl.origin ||
      parsed.href.length > 2048 || parsed.href.includes('[redacted]')) return;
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

function normalizeApps(rawApps: unknown[], tools: ListedTool[], prefix: string, resource: string) {
  const apps: CachedApp[] = [];
  const seen = new Set<string>();
  const appPrefixes = new Set<string>();
  for (const entry of rawApps) {
    if (apps.length >= maxApps) break;
    if (!record(entry) || typeof entry.id !== 'string') continue;
    const rawId = entry.id;
    const id = displayText(redact(rawId), 128);
    if (!id || seen.has(rawId)) continue;
    if (entry.name !== undefined && typeof entry.name !== 'string') continue;
    if (entry.description !== undefined && typeof entry.description !== 'string') continue;
    if (entry.tools !== undefined && (typeof entry.tools !== 'number' || !Number.isFinite(entry.tools))) continue;
    if (entry.available !== undefined && typeof entry.available !== 'boolean') continue;
    if (entry.reason !== undefined && typeof entry.reason !== 'string') continue;
    seen.add(rawId);
    const name = displayText(redact(entry.name ?? id), 80) || id;
    const description = entry.description !== undefined ? displayText(redact(entry.description), 300) : '';
    const available = entry.available !== false;
    const redactedReason = entry.reason !== undefined ? redact(entry.reason) : undefined;
    const reason = redactedReason !== undefined ? displayText(redactedReason, 300) : undefined;
    const connectUrl = redactedReason !== undefined ? extractConnectUrl(redactedReason, resource) : undefined;
    const pickable = appIdPattern.test(rawId) && rawId === id && rawId !== prefix;
    if (pickable) appPrefixes.add(`${rawId}_`);
    const count = pickable ? tools.filter(tool => tool.name.startsWith(`${rawId}_`)).length : 0;
    apps.push({
      id,
      pickable,
      name,
      description,
      available,
      tools: count,
      ...(reason ? { reason } : {}),
      ...(connectUrl ? { connectUrl } : {}),
    });
  }
  const gatewayPrefix = `${prefix}_`;
  const gatewayTools = tools.filter(tool => tool.name.startsWith(gatewayPrefix)).length;
  const otherTools = tools.filter(tool =>
    !tool.name.startsWith(gatewayPrefix) && ![...appPrefixes].some(appPrefix => tool.name.startsWith(appPrefix))).length;
  return {
    gateway: { prefix, tools: gatewayTools, otherTools },
    apps,
  };
}

async function discoverGateway(
  name: string,
  resource: string,
  credential: 'oauth' | 'key' | 'none',
  options: ToolAddDeps,
  now: () => number,
): Promise<DiscoveryResult> {
  const listedAt = new Date(now()).toISOString();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stderr.resume();
  const timeout = AbortSignal.any([AbortSignal.timeout(discoveryTimeoutMs), ...(options.signal ? [options.signal] : [])]);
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
  async function reply(id: number): Promise<{ result?: Record<string, unknown>; error?: string }> {
    for (;;) {
      const line = await lines.next();
      if (line.done) return { error: 'connection closed' };
      const message: unknown = JSON.parse(line.value);
      if (!record(message) || message.id !== id || Object.hasOwn(message, 'method')) continue;
      if (record(message.error)) {
        const msg = typeof message.error.message === 'string' ? message.error.message : 'request failed';
        return { error: msg };
      }
      return { result: record(message.result) ? message.result : undefined };
    }
  }

  try {
    const initId = nextId++;
    send({ ...initializeMessage, id: initId });
    const init = await reply(initId);
    if (!init.result) return { state: 'error', listedAt, error: displayText(redact(init.error ?? 'failed to initialize'), 200) };
    send({ method: 'notifications/initialized' });

    const tools: ListedTool[] = [];
    const seenTools = new Set<string>();
    let cursor: string | undefined;
    const cursors = new Set<string>();
    for (let page = 0; page < maxPages && tools.length < maxTools; page++) {
      const id = nextId++;
      send({ method: 'tools/list', id, params: cursor ? { cursor } : {} });
      const listed = await reply(id);
      if (listed.error) return { state: 'error', listedAt, error: displayText(redact(listed.error), 200) };
      if (!Array.isArray(listed.result?.tools)) break;
      for (const tool of listed.result.tools) {
        if (!record(tool) || typeof tool.name !== 'string' || seenTools.has(tool.name)) continue;
        seenTools.add(tool.name);
        tools.push({
          name: tool.name,
          inputSchema: record(tool.inputSchema) ? tool.inputSchema : undefined,
          annotations: record(tool.annotations) ? tool.annotations : undefined,
        });
        if (tools.length === maxTools) break;
      }
      const nextCursor = listed.result.nextCursor;
      if (typeof nextCursor !== 'string' || !nextCursor || nextCursor.length > 4096 || cursors.has(nextCursor)) break;
      cursor = nextCursor;
      cursors.add(cursor);
    }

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

export function uiGatewayApps(options: ToolAddDeps = {}) {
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
          ref: app.pickable ? `${serverName}/${app.id}` : null,
          name: app.name,
          description: app.description,
          status,
          tools: app.tools,
          ...(app.reason ? { reason: app.reason } : {}),
          ...(app.connectUrl ? { connectUrl: app.connectUrl } : {}),
          usedBy: app.pickable ? appReferences(saved, serverName, app.id) : appReferences(saved, serverName, ''),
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

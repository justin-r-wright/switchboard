import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { appIdPattern } from './config.js';
import {
  authEntry, canonicalUrl, keySignInAgain, loadSignedIn, mcpName, proxyHeaders, tokenPath, updateAuthEntry, withServerLock,
  type Tokens,
} from './mcp-auth.js';
import { keyHeader, keyStore, loadKeyCredential, rejectKey } from './mcp-keys.js';
import { bearerChallenge, boundedJson, record, unsafeNetworkEnv } from './mcp-network.js';
import { nearingExpiry, refreshTokens, rejectAccess } from './mcp-oauth.js';
import { displayText } from './redact.js';
import { keychainStore, SecretStoreError, type SecretStore } from './secret-store.js';

type Message = Record<string, unknown>;
type ProxyOptions = {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  url?: string;
  headers?: string | Record<string, string>;
  name?: string;
  apps?: readonly string[];
  store: SecretStore;
  credential?: 'oauth' | 'key' | 'none';
  keys?: SecretStore;
  responseLimit?: number;
  fetch: typeof fetch;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
};
const maxLine = 16 * 1024 ** 2;
const maxResponse = 32 * 1024 ** 2;
const maxFilterPages = 10;
const maxFilterTools = 1000;
const signedOut = 'signed out — sign in again in Switchboard → Connect apps';

class ProxyError extends Error {
  constructor(readonly rpcCode: number, message: string, readonly diagnostic: string) { super(message); }
}

async function* lines(input: AsyncIterable<Uint8Array | string>, maxLineBytes: number, maxBytes = Infinity) {
  let parts: Buffer[] = [];
  let current = 0;
  let total = 0;
  let discarded = false;
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk as Uint8Array);
    total += bytes.length;
    if (total > maxBytes) throw new Error('Response too large');
    let offset = 0;
    while (offset < bytes.length) {
      const lf = bytes.indexOf(10, offset);
      const part = bytes.subarray(offset, lf < 0 ? bytes.length : lf);
      current += part.length;
      if (current > maxLineBytes) { discarded = true; parts = []; }
      if (!discarded) parts.push(part);
      if (lf < 0) break;
      yield discarded ? undefined : Buffer.concat(parts, current).toString('utf8').replace(/\r$/, '');
      parts = [];
      current = 0;
      discarded = false;
      offset = lf + 1;
    }
  }
  if (current) yield discarded ? undefined : Buffer.concat(parts, current).toString('utf8').replace(/\r$/, '');
}

function json(value: string): unknown {
  try { return JSON.parse(value); } catch { return undefined; }
}

export async function* responseMessages(response: Response, limit = maxResponse): AsyncGenerator<Message> {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (type === 'text/event-stream' && response.body) {
    let data: string[] = [];
    const reader = response.body.getReader();
    const chunks = async function* () {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield value;
      }
    };
    try {
      for await (const line of lines(chunks(), limit, limit)) {
        if (line === '') {
          const parsed = json(data.join('\n'));
          data = [];
          if (record(parsed)) yield parsed;
        } else if (line?.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      const parsed = json(data.join('\n'));
      if (record(parsed)) yield parsed;
    } finally { await reader.cancel().catch(() => {}); }
    return;
  }
  const value = await boundedJson(response, limit);
  for (const message of Array.isArray(value) ? value : [value]) {
    if (record(message)) yield message;
  }
}

function fingerprint(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.mode}`;
}

const visibleAscii = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= limit && !/[^\x21-\x7e]/.test(value);

export async function runProxy({ stdin, stdout, stderr, url, headers, name, apps, store, credential = 'oauth', keys = keyStore(), responseLimit = maxResponse, fetch, env, signal }: ProxyOptions) {
  const label = name && mcpName.test(name) && !/\s/.test(name) ? name : 'server';
  const variable = unsafeNetworkEnv(env);
  const forwarded = proxyHeaders(typeof headers === 'string' ? json(headers) : headers ?? {});
  const resource = url && canonicalUrl(url) === url ? url : undefined;
  const validApps = apps === undefined ||
    (apps.length > 0 && apps.length <= 30 && apps.every(id => typeof id === 'string' && appIdPattern.test(id)));
  const startError = variable ? new ProxyError(-32000, `Switchboard won't connect: ${variable} is set`, `unsafe_environment ${variable}`)
    : !resource ? new ProxyError(-32000, "Switchboard won't connect: invalid server URL", 'invalid_url')
      : !forwarded ? new ProxyError(-32000, "Switchboard won't connect: invalid headers", 'invalid_headers')
        : !validApps ? new ProxyError(-32000, "Switchboard won't connect: invalid app filter", 'invalid_apps') : undefined;
  const appPrefixes = validApps && apps ? [...new Set(apps)].map(id => `${id}_`) : undefined;
  type FilterCatalog = { names: Set<string>; gatewayPrefixes: string[] };
  let filterCatalog: FilterCatalog | undefined;
  let listingFilter: Promise<void> | undefined;
  let listSerial = 0;
  const computeGatewayPrefixes = (names: ReadonlySet<string>): string[] => {
    const prefixes: string[] = [];
    for (const toolName of names) {
      if (!toolName.endsWith('_list_apps')) continue;
      const prefix = toolName.slice(0, -'_list_apps'.length);
      if (prefix && names.has(`${prefix}_search_tools`)) prefixes.push(`${prefix}_`);
    }
    return prefixes;
  };
  const allowedTool = (catalog: FilterCatalog, toolName: unknown) =>
    typeof toolName === 'string' &&
    catalog.names.has(toolName) &&
    appPrefixes!.some(prefix => toolName.startsWith(prefix)) &&
    !catalog.gatewayPrefixes.some(prefix => toolName.startsWith(prefix));
  const blockedSurface = (method: unknown) => typeof method === 'string' &&
    (method.startsWith('resources/') || method.startsWith('prompts/') || method === 'completion/complete');
  const keyMessage = keySignInAgain(label);
  const diagnose = (code: string) => { stderr.write(`switchboard-mcp-proxy: ${label} ${code}\n`); };
  if (startError) diagnose(startError.diagnostic);

  const aborter = new AbortController();
  const stop = () => { aborter.abort(); stdin.destroy(); };
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  let cache: { stamp: string; tokens: Tokens; key: Buffer } | undefined;
  let reading: Promise<Tokens | undefined> | undefined;
  let backoffUntil = 0;
  const currentTokens = (resource: string) => {
    const path = tokenPath(resource);
    const stamp = authEntry(resource)?.status === 'signed-in' ? fingerprint(path) : undefined;
    if (!stamp) {
      cache = undefined;
      return Promise.resolve(undefined);
    }
    if (cache?.stamp === stamp) return Promise.resolve(cache.tokens);
    cache = undefined;
    reading ??= withServerLock(resource, async () => {
      const loaded = await loadSignedIn(resource, store);
      const stamp = loaded && fingerprint(path);
      if (!loaded || !stamp || authEntry(resource)?.status !== 'signed-in') return;
      cache = { ...loaded, stamp };
      return loaded.tokens;
    }).finally(() => { reading = undefined; });
    return reading;
  };

  type Session = { id?: string; version?: string };
  let session: Session = {};
  let lastInitialize: Message | undefined;
  let lastInitialized: Message | undefined;
  let recovering: Promise<void> | undefined;
  const headerSet = (managed: Record<string, string>, session: Session) => ({
    ...forwarded,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(session.id ? { 'mcp-session-id': session.id } : {}),
    ...(session.version ? { 'mcp-protocol-version': session.version } : {}),
    ...managed,
  });

  const oauthHeader = ({ accessToken }: Tokens) => ({ authorization: 'Bearer ' + accessToken });
  const currentKey = (resource: string) => withServerLock(resource, () => {
    const entry = authEntry(resource);
    if (entry?.auth === 'key' && entry.status === 'signed-in') return loadKeyCredential(resource, keys);
  });
  const post = (resource: string, message: Message, using: Session, managed: Record<string, string>) =>
    fetch(resource, {
      method: 'POST', headers: headerSet(managed, using), body: JSON.stringify(message), redirect: 'manual',
      signal: AbortSignal.any([aborter.signal, AbortSignal.timeout(120_000)]),
    });

  function accepted(response: Response, using: Session, secrets: (string | undefined)[]) {
    if (response.status !== 200 && response.status !== 202) {
      void response.body?.cancel().catch(() => {});
      if (response.status !== 404 || !using.id) throw new ProxyError(-32000, `HTTP ${response.status}`, String(response.status));
    }
    return { response, secrets };
  }

  async function send(message: Message, using: Session) {
    const resource = url!;
    if (credential === 'none') return accepted(await post(resource, message, using, {}), using, []);
    if (credential === 'key') {
      const key = await currentKey(resource);
      if (!key) throw new ProxyError(-32001, keyMessage, 'key_rejected');
      const response = await post(resource, message, using, keyHeader(key));
      if (response.status === 401 || response.status === 403) {
        void response.body?.cancel().catch(() => {});
        await rejectKey(key, keys);
        throw new ProxyError(-32001, keyMessage, 'key_rejected');
      }
      return accepted(response, using, [key.value]);
    }
    let tokens = await currentTokens(resource);
    if (!tokens) throw new ProxyError(-32001, signedOut, 'signed_out');
    let refreshed = false;
    if (nearingExpiry(tokens) && Date.now() >= backoffUntil) {
      const result = await refreshTokens(resource, tokens.accessToken, store, fetch);
      if (result.status === 'signed-out') throw new ProxyError(-32001, signedOut, 'signed_out');
      if (result.status === 'ok') { tokens = result.tokens; refreshed = true; }
      else backoffUntil = Date.now() + 30_000;
    }
    const postOAuth = async (candidate: Tokens) => {
      const current = await currentTokens(resource);
      if (!current || authEntry(resource)?.status !== 'signed-in') {
        cache = undefined;
        throw new ProxyError(-32001, signedOut, 'signed_out');
      }
      // A refresh or new sign-in may have won while this request was waiting.
      tokens = current.accessToken === candidate.accessToken ? candidate : current;
      return post(resource, message, using, oauthHeader(tokens));
    };
    let response = await postOAuth(tokens);
    if (response.status === 401) {
      void response.body?.cancel().catch(() => {});
      if (!await currentTokens(resource)) throw new ProxyError(-32001, signedOut, 'signed_out');
      if (!refreshed) {
        if (Date.now() < backoffUntil) throw new ProxyError(-32001, 'sign in again in Switchboard → Connect apps', 'refresh_failed');
        const result = await refreshTokens(resource, tokens.accessToken, store, fetch);
        if (result.status === 'transient') backoffUntil = Date.now() + 30_000;
        if (result.status !== 'ok') throw new ProxyError(-32001, 'sign in again in Switchboard → Connect apps', 'refresh_failed');
        response = await postOAuth(result.tokens);
      }
      if (response.status === 401) {
        void response.body?.cancel().catch(() => {});
        await rejectAccess(resource, tokens.accessToken, store);
        cache = undefined;
        throw new ProxyError(-32001, 'sign in again in Switchboard → Connect apps', 'refresh_failed');
      }
    }
    const challenge = response.status === 403 ? bearerChallenge(response.headers.get('www-authenticate')) : undefined;
    if (challenge?.get('error') === 'insufficient_scope') {
      void response.body?.cancel().catch(() => {});
      if (!await currentTokens(resource)) throw new ProxyError(-32001, signedOut, 'signed_out');
      await rejectAccess(resource, tokens.accessToken, store, challenge.get('scope') ?? '');
      cache = undefined;
      throw new ProxyError(-32001, 'needs more access: sign in again in Switchboard → Connect apps', 'insufficient_scope');
    }
    return accepted(response, using, [tokens.accessToken, tokens.refreshToken, tokens.clientSecret]);
  }

  let writing = Promise.resolve();
  function emit(message: Message, secrets: (string | undefined)[] = []) {
    let line = JSON.stringify(message);
    for (const secret of secrets) {
      // OAuth permits very short values. Avoid rewriting JSON syntax or field names.
      if (secret && secret.length >= 8) line = line.replaceAll(JSON.stringify(secret).slice(1, -1), '[redacted]');
    }
    writing = writing.then(() => new Promise<void>((resolve, reject) => {
      stdout.write(line + '\n', error => error ? reject(error) : resolve());
    }));
    return writing;
  }

  async function relay(message: Message, using: Session, deliver?: (message: Message, secrets: (string | undefined)[]) => Promise<void>) {
    const { response, secrets } = await send(message, using);
    if (response.status === 404) return 'expired';
    if (response.status === 202) {
      void response.body?.cancel().catch(() => {});
      return;
    }
    for await (const reply of responseMessages(response, responseLimit)) {
      if (message.method === 'initialize' && reply.id === message.id && !Object.hasOwn(reply, 'method') && !record(reply.error)) {
        const id = response.headers.get('mcp-session-id');
        const version = record(reply.result) ? reply.result.protocolVersion : undefined;
        if ((id !== null && !visibleAscii(id, 256)) || !visibleAscii(version, 64)) {
          throw new ProxyError(-32000, 'invalid session from server', 'invalid_session');
        }
        session = { id: id ?? undefined, version };
      }
      await deliver?.(reply, secrets);
    }
  }

  async function recover(using: Session) {
    if (recovering) return recovering;
    if (session !== using && session.version) return;
    session = {};
    recovering = (async () => {
      if (!lastInitialize) throw new ProxyError(-32000, 'HTTP 404', '404');
      await relay(lastInitialize, {});
      if (!session.version) throw new ProxyError(-32000, 'invalid session from server', 'invalid_session');
      if (lastInitialized) await relay(lastInitialized, session);
    })().finally(() => { recovering = undefined; });
    return recovering;
  }

  async function relayWithRecovery(message: Message, deliver?: (message: Message, secrets: (string | undefined)[]) => Promise<void>) {
    await recovering;
    const using = session;
    if (await relay(message, using, deliver) === 'expired') {
      await recover(using);
      if (await relay(message, session, deliver) === 'expired') throw new ProxyError(-32000, 'HTTP 404', '404');
    }
  }

  async function refreshFilterCatalog() {
    const listError = new ProxyError(-32000, "couldn't list tools for this class's app filter", 'app_filter_list_failed');
    try {
      const names = new Set<string>();
      let totalTools = 0;
      let cursor: string | undefined;
      const cursors = new Set<string>();
      for (let page = 0; page < maxFilterPages; page++) {
        const id = `switchboard-list-${++listSerial}`;
        const request: Message = { jsonrpc: '2.0', id, method: 'tools/list', params: cursor ? { cursor } : {} };
        let responseMsg: Message | undefined;
        await relayWithRecovery(request, async reply => {
          if (!Object.hasOwn(reply, 'method') && reply.id === id && responseMsg === undefined) {
            responseMsg = reply;
          }
        });
        if (!responseMsg || record(responseMsg.error) || !record(responseMsg.result) || !Array.isArray(responseMsg.result.tools)) {
          throw listError;
        }
        for (const tool of responseMsg.result.tools) {
          if (!record(tool) || typeof tool.name !== 'string') continue;
          totalTools++;
          if (totalTools > maxFilterTools) throw listError;
          names.add(tool.name);
        }
        const nextCursor = responseMsg.result.nextCursor;
        if (nextCursor === undefined || nextCursor === null || nextCursor === '') break;
        if (typeof nextCursor !== 'string' || nextCursor.length > 4096 || cursors.has(nextCursor)) throw listError;
        if (page === maxFilterPages - 1) throw listError;
        cursor = nextCursor;
        cursors.add(cursor);
      }
      filterCatalog = { names, gatewayPrefixes: computeGatewayPrefixes(names) };
    } catch (error) {
      if (error instanceof SecretStoreError && resource) {
        await updateAuthEntry(resource, row => { if (row.status === 'signed-in') row.lastError = error.code; }).catch(() => {});
      }
      throw listError;
    }
  }

  async function ensureFilterCatalog(force: boolean): Promise<FilterCatalog> {
    if (listingFilter) {
      try {
        await listingFilter;
        if (filterCatalog) return filterCatalog;
      } catch (error) {
        if (force || !filterCatalog) throw error;
        return filterCatalog;
      }
    }
    if (!force && filterCatalog) return filterCatalog;
    const run = refreshFilterCatalog();
    listingFilter = run;
    try {
      await run;
      return filterCatalog!;
    } catch (error) {
      if (!force && filterCatalog) return filterCatalog;
      throw error;
    } finally {
      if (listingFilter === run) listingFilter = undefined;
    }
  }

  async function handle(message: Message) {
    const hasId = Object.hasOwn(message, 'id') && typeof message.method === 'string';
    let responded = false;
    try {
      if (startError) throw startError;
      if (message.method === 'initialize') { lastInitialize = message; session = {}; }
      if (!lastInitialize && resource && (credential !== 'oauth' || await currentTokens(resource))) {
        throw new ProxyError(-32000, 'initialize is required', 'not_initialized');
      }
      let filterCatalogForRequest: FilterCatalog | undefined;
      if (appPrefixes) {
        if (message.method === 'tools/call') {
          const catalog = await ensureFilterCatalog(false);
          const toolName = record(message.params) ? message.params.name : undefined;
          if (!allowedTool(catalog, toolName)) {
            const shown = typeof toolName === 'string' ? displayText(toolName, 128) : '';
            throw new ProxyError(-32602, `tool ${shown || 'unknown'} is not enabled for this class`, 'tool_not_enabled');
          }
        } else if (message.method === 'tools/list') {
          const hasCursor = record(message.params) &&
            message.params.cursor !== undefined && message.params.cursor !== null && message.params.cursor !== '';
          filterCatalogForRequest = await ensureFilterCatalog(!hasCursor);
        } else if (blockedSurface(message.method)) {
          throw new ProxyError(-32601, `method ${displayText(message.method as string, 128)} is not enabled for this class`, 'method_not_enabled');
        }
      }
      const deliver = async (reply: Message, secrets: (string | undefined)[]) => {
        const replyToRequest = !Object.hasOwn(reply, 'method') && Object.hasOwn(reply, 'id');
        if (replyToRequest && (!hasId || responded || reply.id !== message.id)) return;
        if (replyToRequest) responded = true;
        if (appPrefixes && replyToRequest && record(reply.result)) {
          if (message.method === 'initialize' && record(reply.result.capabilities)) {
            const capabilities = { ...reply.result.capabilities };
            delete capabilities.resources;
            delete capabilities.prompts;
            delete capabilities.completions;
            reply = { ...reply, result: { ...reply.result, capabilities } };
          } else if (message.method === 'tools/list' && Array.isArray(reply.result.tools)) {
            const catalog = filterCatalogForRequest!;
            reply = {
              ...reply,
              result: {
                ...reply.result,
                tools: reply.result.tools.filter(tool => record(tool) && allowedTool(catalog, tool.name)),
              },
            };
          }
        }
        await emit(reply, secrets);
      };
      await relayWithRecovery(message, deliver);
      if (message.method === 'notifications/initialized') lastInitialized = message;
      if (hasId && !responded) throw new ProxyError(-32000, 'request failed', 'missing_response');
    } catch (error) {
      const failure = error instanceof SecretStoreError
        ? new ProxyError(-32001, "Switchboard couldn't read its Keychain item — open Switchboard → Connect apps", error.code)
        : error instanceof ProxyError ? error : new ProxyError(-32000, 'request failed', 'request_failed');
      if (error instanceof SecretStoreError && resource) {
        await updateAuthEntry(resource, row => { if (row.status === 'signed-in') row.lastError = error.code; }).catch(() => {});
      }
      if (!startError) diagnose(failure.diagnostic);
      if (hasId && !responded) {
        await emit({ jsonrpc: '2.0', id: message.id, error: { code: failure.rpcCode, message: failure.diagnostic === 'key_rejected' ? failure.message : `${label}: ${failure.message}` } });
      }
    }
  }

  // Take the initial key and file snapshot without delaying consumption of
  // stdin. Startup errors are surfaced on the first request with an ID.
  if (resource && !startError && credential === 'oauth') void currentTokens(resource).catch(() => {});

  const inFlight = new Set<Promise<void>>();
  try {
    for await (const line of lines(stdin, maxLine)) {
      if (line === undefined) { diagnose('line_too_large'); continue; }
      const message = json(line);
      if (!record(message) || message.jsonrpc !== '2.0') continue;
      if (message.method === 'initialize' || message.method === 'notifications/initialized') {
        await Promise.all(inFlight);
        await handle(message);
      } else {
        const task = handle(message).finally(() => { inFlight.delete(task); });
        inFlight.add(task);
        if (inFlight.size >= 8) await Promise.race(inFlight);
      }
    }
  } catch { /* The provider can close its streams while requests are pending. */ }
  finally {
    await Promise.allSettled(inFlight);
    if (resource && session.id) {
      try {
        let managed: Record<string, string> | undefined;
        if (credential === 'none') managed = {};
        else if (credential === 'key') {
          const key = await currentKey(resource);
          if (key) managed = keyHeader(key);
        } else {
          const tokens = await currentTokens(resource);
          if (tokens && authEntry(resource)?.status === 'signed-in') managed = oauthHeader(tokens);
        }
        if (managed) {
          const timeout = AbortSignal.timeout(2000);
          const response = await fetch(resource, { method: 'DELETE', headers: headerSet(managed, session),
            redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
          void response.body?.cancel().catch(() => {});
        }
      } catch { /* Session cleanup is best-effort. */ }
    }
    signal?.removeEventListener('abort', stop);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {
    SWITCHBOARD_MCP_URL: url,
    SWITCHBOARD_MCP_NAME: name,
    SWITCHBOARD_MCP_HEADERS: headers,
    SWITCHBOARD_MCP_AUTH: auth,
    SWITCHBOARD_MCP_APPS: rawApps,
  } = process.env;
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once('SIGTERM', shutdown);
  await runProxy({
    stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, url, name, headers,
    apps: rawApps === undefined ? undefined : rawApps.split(','),
    store: keychainStore(),
    credential: auth === 'key' ? 'key' : auth === 'none' ? 'none' : 'oauth',
    fetch: globalThis.fetch, env: process.env, signal: stop.signal,
  });
  process.off('SIGTERM', shutdown);
}

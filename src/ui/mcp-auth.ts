import type { ServerResponse } from 'node:http';
import {
  authEntry, authErrors, authIndexFull, canonicalUrl, mcpAuthSupported, readMcpAuthIndex, recoverOrphanTokens,
  sha256, storeSignIn, tokenPath, updateAuthEntry,
} from '../mcp-auth.js';
import { lstatSync } from 'node:fs';
import { beginMcpSignIn, exchangeCode, OAuthError, probeAuth, signInTtlMs, signOut, unsafeNetworkEnv } from '../mcp-oauth.js';
import { keychainStore, SecretStoreError, type SecretStore } from '../secret-store.js';
import { toolReferences } from '../class-tools.js';
import type { Config } from '../types.js';

export type McpAuthOptions = { store?: SecretStore; fetch?: typeof fetch };
const probeIntervalMs = 10 * 60_000;
const activeSignInLimit = 5;

function callbackPage(response: ServerResponse, status: number, message: string) {
  response.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
  const escaped = message.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
  response.end(`<!doctype html><meta charset="utf-8"><title>Switchboard MCP sign-in</title><p>${escaped}</p>`);
}

export function uiMcpAuth(options: McpAuthOptions = {}) {
  const supported = mcpAuthSupported || options.store !== undefined;
  const store = options.store ?? keychainStore();
  const fetcher = options.fetch ?? globalThis.fetch;
  const pending = new Map<string, Awaited<ReturnType<typeof beginMcpSignIn>>['pending']>();
  const probes = new Set<string>();
  const probed = new Map<string, number>();
  const preparing = new Map<string, AbortController>();
  const exchanging = new Map<string, Set<AbortController>>();
  let recovery: Promise<void> | undefined;

  function scheduleProbes(saved: Config | null, onlySaved = false) {
    if (!supported || unsafeNetworkEnv(process.env)) return;
    const resources = savedResources(saved);
    const now = Date.now();
    for (const [resource, last] of probed) if (now - last >= probeIntervalMs) probed.delete(resource);
    for (const entry of readMcpAuthIndex().servers) {
      if (probes.size >= 4) return;
      const { resource, status, probedAt } = entry;
      if (!resources.has(resource) && (onlySaved || !entry.hosts.some(host => host !== 'switchboard'))) continue;
      if (!['unknown', 'needs-sign-in', 'open'].includes(status) || probes.has(resource) || preparing.has(resource) ||
          now - Math.max(probed.get(resource) ?? 0, Date.parse(probedAt ?? '') || 0) < probeIntervalMs) continue;
      probes.add(resource);
      probed.set(resource, now);
      void probeAuth(resource, fetcher).catch(() => {}).finally(() => { probes.delete(resource); });
    }
  }

  async function list(saved: Config | null) {
    if (supported) {
      recovery ??= recoverOrphanTokens(store).catch(() => {}).finally(() => { recovery = undefined; });
      await recovery;
      scheduleProbes(saved);
    }
    const index = readMcpAuthIndex();
    const servers = index.servers.filter(({ status, resource }) => {
      if (['needs-sign-in', 'signed-in', 'sign-in-again', 'unsupported'].includes(status)) return true;
      try { return !!lstatSync(tokenPath(resource), { throwIfNoEntry: false }); }
      catch { return false; }
    }).map(({ resource, names, hosts, status, issuer, scope, signedInAt, refreshedAt, lastError }) => ({
      resource, host: new URL(resource).host, names, hosts, status, issuer, scope, signedInAt, refreshedAt, lastError,
      usedBy: toolReferences(saved, new Set(saved?.toolServers?.flatMap(server =>
        server.type === 'http' && canonicalUrl(server.url) === resource ? [server.name] : []))),
    }));
    return { supported, probing: probes.size > 0, full: authIndexFull(index), servers };
  }

  async function start(resource: unknown, port: number, saved: Config | null) {
    if (!supported) return { status: 400, body: { error: 'unsupported_platform' } };
    const entry = typeof resource === 'string' && authEntry(resource);
    if (!entry || (!savedResources(saved).has(entry.resource) && !entry.hosts.some(host => host !== 'switchboard'))) {
      return { status: 404, body: { error: 'unknown_server' } };
    }
    const variable = unsafeNetworkEnv(process.env);
    if (variable) return { status: 400, body: { error: 'unsafe_environment', variable } };
    if (preparing.size >= activeSignInLimit || preparing.has(entry.resource)) {
      return { status: 429, body: { error: 'network' } };
    }
    const preparation = new AbortController();
    preparing.set(entry.resource, preparation);
    try {
      const next = await beginMcpSignIn(entry, `http://127.0.0.1:${port}/oauth/callback`, fetcher);
      if (preparation.signal.aborted) return { status: 400, body: { error: 'expired_state' } };
      for (const [key, value] of pending) if (Date.now() - value.createdAt >= signInTtlMs) pending.delete(key);
      if (pending.size >= activeSignInLimit) pending.delete(pending.keys().next().value!);
      pending.set(sha256(next.state), next.pending);
      return { status: 200, body: next.view };
    } catch (error) {
      const { code, variable } = error instanceof OAuthError ? error : new OAuthError('network');
      if (!preparation.signal.aborted && code !== 'unsafe_environment') {
        await updateAuthEntry(entry.resource, row => {
          row.lastError = code;
          if (row.status !== 'signed-in' && (code === 'resource_mismatch' || code === 'no_registration')) row.status = 'unsupported';
        });
      }
      return { status: 400, body: { error: code, variable } };
    } finally { preparing.delete(entry.resource); }
  }

  async function end(resource: unknown) {
    if (!supported) return { status: 400, body: { error: 'unsupported_platform' } };
    if (typeof resource !== 'string' || !authEntry(resource)) return { status: 404, body: { error: 'unknown_server' } };
    preparing.get(resource)?.abort();
    for (const [key, value] of pending) if (value.resource === resource) pending.delete(key);
    for (const exchange of exchanging.get(resource) ?? []) exchange.abort();
    try {
      const result = await signOut(resource, store, fetcher);
      if (result.status === 'signed-in') return { status: 409, body: { ...result, error: 'sign_out_conflict' } };
      return { status: 200, body: result };
    } catch (error) {
      if (!(error instanceof SecretStoreError)) throw error;
      return { status: 400, body: { error: error.code } };
    }
  }

  async function callback(query: URLSearchParams, response: ServerResponse) {
    const state = query.get('state');
    const id = state?.length === 43 && /^[A-Za-z0-9_-]+$/.test(state) ? sha256(state) : '';
    const entry = pending.get(id);
    pending.delete(id);
    if (!entry || Date.now() - entry.createdAt >= signInTtlMs) {
      return callbackPage(response, 400, 'This sign-in expired. Start again from Connect apps.');
    }
    const { resource } = entry;
    const exchanges = exchanging.get(resource) ?? new Set<AbortController>();
    const exchange = new AbortController();
    exchanges.add(exchange);
    exchanging.set(resource, exchanges);
    try {
      const code = query.get('code');
      const iss = query.get('iss');
      const denial = query.get('error');
      if (denial !== null) {
        throw new OAuthError(authErrors.find(error => error === denial) ?? 'access_denied');
      }
      if ((entry.issRequired || iss !== null) && (iss === null || iss.length > 4096 || iss !== entry.issuer)) {
        throw new OAuthError('iss_mismatch');
      }
      if (!code || code.length > 4096) throw new OAuthError('token_exchange_failed');
      const tokens = await exchangeCode(entry, code, fetcher);
      if (exchange.signal.aborted) throw new OAuthError('expired_state');
      await storeSignIn(tokens, store, exchange.signal);
      return callbackPage(response, 200, `Signed in to ${new URL(resource).host}. You can close this tab.`);
    } catch (error) {
      const code = error instanceof OAuthError || error instanceof SecretStoreError ? error.code : 'token_exchange_failed';
      if (!exchange.signal.aborted && code !== 'unsafe_environment') {
        await updateAuthEntry(resource, row => { row.lastError = code; }).catch(() => {});
      }
      return callbackPage(response, 400, `Sign-in failed (${code}). Return to Connect apps.`);
    } finally {
      exchanges.delete(exchange);
      if (!exchanges.size) exchanging.delete(resource);
    }
  }
  return { supported, scheduleProbes, list, start, end, callback };
}

function savedResources(saved: Config | null) {
  return new Set(saved?.toolServers?.flatMap(server => server.type === 'http' ? [canonicalUrl(server.url)!] : []));
}

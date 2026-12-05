import { randomBytes } from 'node:crypto';
import {
  authEntry, canonicalUrl, deleteTokens, loadSignedIn, readTokens, sha256, updateAuthEntry,
  withServerLock, writeTokens, type ClientAuth, type McpAuthEntry, type McpAuthError, type Tokens,
} from './mcp-auth.js';
import { bearerChallenge, boundedJson, endpointUrl, loopbackHostname, McpNetworkError, record, unsafeNetworkEnv, validScope, validToken } from './mcp-network.js';
import type { SecretStore } from './secret-store.js';

export { unsafeNetworkEnv } from './mcp-network.js';
export const signInTtlMs = 10 * 60_000;
const jsonLimit = 64 * 1024;
const refreshWindowMs = 60_000;
const timestamp = () => new Date().toISOString();

export class OAuthError extends Error {
  constructor(readonly code: McpAuthError, readonly variable?: string) {
    super(code);
  }
}

function oauthFetch(fetcher: typeof fetch, url: string, init?: RequestInit, timeout = 10_000) {
  const variable = unsafeNetworkEnv(process.env);
  if (variable) throw new OAuthError('unsafe_environment', variable);
  return fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeout) });
}

export const initializeMessage = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'Switchboard', version: '1' } },
};

async function initialize(fetcher: typeof fetch, resource: string, timeout?: number) {
  const response = await oauthFetch(fetcher, resource, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(initializeMessage),
  }, timeout);
  void response.body?.cancel().catch(() => {});
  return response;
}

export async function probeAuth(resource: string, fetcher: typeof fetch) {
  const response = await initialize(fetcher, resource, 5000);
  const challenge = bearerChallenge(response.headers.get('www-authenticate'));
  const stepUp = response.status === 403 && challenge?.get('error') === 'insufficient_scope';
  const scope = stepUp ? challenge?.get('scope') : undefined;
  await updateAuthEntry(resource, row => {
    if (row.auth === 'key' || row.staged || !['unknown', 'needs-sign-in', 'open'].includes(row.status)) return;
    row.status = challenge && (response.status === 401 || stepUp) ? 'needs-sign-in' : 'open';
    row.probedAt = timestamp();
    if (validScope(scope)) row.stepUpScope = scope;
  });
}

async function metadata(fetcher: typeof fetch, urls: string[]) {
  for (const url of new Set(urls)) {
    let response: Response;
    try { response = await oauthFetch(fetcher, url, { headers: { accept: 'application/json' } }); }
    catch (error) {
      if (error instanceof OAuthError || error instanceof McpNetworkError) throw error;
      continue;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      continue;
    }
    const data = await boundedJson(response, jsonLimit).catch(() => undefined);
    if (record(data)) return data;
  }
  throw new OAuthError('no_metadata');
}

function requiredEndpoint(value: unknown, loopback: boolean, noQuery = false) {
  const url = endpointUrl(value, loopback, noQuery);
  if (!url) throw new OAuthError('insecure_endpoint');
  return url;
}

export async function discover(fetcher: typeof fetch, resource: string, initial?: Response) {
  const target = new URL(resource);
  const loopback = loopbackHostname(target.hostname);
  const response = initial ?? await initialize(fetcher, resource);
  const challenge = bearerChallenge(response.headers.get('www-authenticate'));
  if (!challenge || (response.status !== 401 && !(response.status === 403 && challenge.get('error') === 'insufficient_scope'))) {
    throw new OAuthError('no_metadata');
  }
  const advertised = challenge.get('resource_metadata');
  const metadataBase = target.origin + '/.well-known/oauth-protected-resource';
  let urls = [metadataBase + target.pathname.replace(/\/$/, ''), metadataBase];
  if (advertised !== undefined) {
    const url = endpointUrl(advertised, loopback);
    if (!url || url.origin !== target.origin) throw new OAuthError('no_metadata');
    urls = [url.href];
  }
  const prm = await metadata(fetcher, urls);
  const indicator = prm.resource;
  if (typeof indicator !== 'string' || canonicalUrl(indicator) !== resource) throw new OAuthError('resource_mismatch');
  const issuer = Array.isArray(prm.authorization_servers) ? prm.authorization_servers[0] as unknown : undefined;
  const as = requiredEndpoint(issuer, loopback, true);
  const path = as.pathname.replace(/\/$/, '');
  const description = await metadata(fetcher, [
    as.origin + '/.well-known/oauth-authorization-server' + path,
    as.origin + '/.well-known/openid-configuration' + path,
    ...(path ? [as.origin + path + '/.well-known/openid-configuration'] : []),
  ]);
  requiredEndpoint(description.issuer, loopback, true);
  if (description.issuer !== issuer || typeof issuer !== 'string') throw new OAuthError('issuer_mismatch');
  if (!Array.isArray(description.code_challenge_methods_supported) ||
      !description.code_challenge_methods_supported.includes('S256')) throw new OAuthError('no_pkce');
  if (description.registration_endpoint === undefined) throw new OAuthError('no_registration');
  const authorization = requiredEndpoint(description.authorization_endpoint, loopback);
  const tokenEndpoint = requiredEndpoint(description.token_endpoint, loopback).href;
  const registrationEndpoint = requiredEndpoint(description.registration_endpoint, loopback).href;
  const revocationEndpoint = description.revocation_endpoint === undefined ? undefined
    : requiredEndpoint(description.revocation_endpoint, loopback).href;
  const scopes = Array.isArray(prm.scopes_supported) && prm.scopes_supported.every(validScope)
    ? prm.scopes_supported.join(' ') : undefined;
  return {
    indicator, issuer, authorization, tokenEndpoint, registrationEndpoint, revocationEndpoint,
    issRequired: description.authorization_response_iss_parameter_supported === true,
    scopeOptions: [challenge.get('scope'), scopes],
    offline: Array.isArray(description.scopes_supported) && description.scopes_supported.includes('offline_access'),
  };
}

function credential(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value);
}

async function register(fetcher: typeof fetch, endpoint: string, redirectUri: string): Promise<ClientAuth> {
  try {
    const response = await oauthFetch(fetcher, endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_name: 'Switchboard', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'], token_endpoint_auth_method: 'none',
      }),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new OAuthError('registration_failed');
    }
    const client = await boundedJson(response, jsonLimit);
    if (record(client) && credential(client.client_id)) {
      const method = client.token_endpoint_auth_method ?? (client.client_secret === undefined ? 'none' : 'client_secret_basic');
      if (method === 'none') return { clientId: client.client_id, tokenEndpointAuthMethod: method };
      if ((method === 'client_secret_basic' || method === 'client_secret_post') && credential(client.client_secret)) {
        return { clientId: client.client_id, clientSecret: client.client_secret, tokenEndpointAuthMethod: method };
      }
    }
  } catch (error) {
    if (error instanceof OAuthError || error instanceof McpNetworkError) throw error;
  }
  throw new OAuthError('registration_failed');
}

type Pending = ClientAuth & {
  resource: string;
  resourceIndicator: string;
  issuer: string;
  issRequired: boolean;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  redirectUri: string;
  codeVerifier: string;
  scope?: string;
  createdAt: number;
};

export async function beginMcpSignIn(entry: McpAuthEntry, redirectUri: string, fetcher: typeof fetch) {
  const { resource } = entry;
  const { indicator, issuer, authorization, tokenEndpoint, registrationEndpoint, revocationEndpoint,
    issRequired, scopeOptions, offline } = await discover(fetcher, resource);
  const client = await register(fetcher, registrationEndpoint, redirectUri);
  let scope = [entry.stepUpScope, ...scopeOptions].find(validScope);
  if (offline && !scope?.split(' ').includes('offline_access')) {
    const expanded = [scope, 'offline_access'].filter(Boolean).join(' ');
    if (validScope(expanded)) scope = expanded;
  }
  const state = randomBytes(32).toString('base64url');
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = Buffer.from(sha256(codeVerifier), 'hex').toString('base64url');
  for (const [key, value] of Object.entries({
    response_type: 'code', client_id: client.clientId, redirect_uri: redirectUri, code_challenge: codeChallenge,
    code_challenge_method: 'S256', state, scope, resource: indicator,
  })) {
    if (value !== undefined) authorization.searchParams.set(key, value);
    else authorization.searchParams.delete(key);
  }
  const pending: Pending = { ...client, resource, resourceIndicator: indicator, issuer, issRequired,
    tokenEndpoint, revocationEndpoint, redirectUri, codeVerifier, scope, createdAt: Date.now() };
  return { state, pending, view: { authorizeUrl: authorization.href, resource, issuer, scope } };
}

const formEncode = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);

function clientForm(parameters: Record<string, string>, client: ClientAuth): RequestInit {
  const body = new URLSearchParams({ ...parameters, client_id: client.clientId });
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  if (client.tokenEndpointAuthMethod === 'client_secret_post') body.set('client_secret', client.clientSecret!);
  if (client.tokenEndpointAuthMethod === 'client_secret_basic') {
    headers.authorization = 'Basic ' + Buffer.from(formEncode(client.clientId) + ':' + formEncode(client.clientSecret!)).toString('base64');
  }
  return { method: 'POST', body, headers };
}

function grant(data: unknown, scope?: string) {
  if (!record(data) || typeof data.token_type !== 'string' || data.token_type.toLowerCase() !== 'bearer' ||
      !validToken(data.access_token) || (data.refresh_token !== undefined && !validToken(data.refresh_token)) ||
      (data.scope !== undefined && !validScope(data.scope))) throw new OAuthError('invalid_token_response');
  const obtainedAt = Date.now();
  const expiresAt = typeof data.expires_in === 'number' && Number.isSafeInteger(data.expires_in) && data.expires_in > 0
    ? obtainedAt + data.expires_in * 1000 : undefined;
  return { accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt, obtainedAt, scope: data.scope ?? scope };
}

export async function exchangeCode(pending: Pending, code: string, fetcher: typeof fetch): Promise<Tokens> {
  const { codeVerifier, redirectUri, scope, issRequired: _issRequired, createdAt: _createdAt, ...binding } = pending;
  try {
    const response = await oauthFetch(fetcher, pending.tokenEndpoint, clientForm({
      grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: codeVerifier,
      resource: pending.resourceIndicator,
    }, pending));
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new OAuthError('token_exchange_failed');
    }
    const data = await boundedJson(response, jsonLimit).catch(() => { throw new OAuthError('invalid_token_response'); });
    return { ...binding, v: 1, ...grant(data, scope) };
  } catch (error) {
    throw error instanceof OAuthError || error instanceof McpNetworkError ? error : new OAuthError('token_exchange_failed');
  }
}

export function nearingExpiry(tokens: Tokens) {
  // Short-lived grants cannot be refreshed 60 seconds early without continuously
  // rotating. For those, refresh at expiry and let concurrent callers reuse the grant.
  const window = tokens.expiresAt !== undefined && tokens.expiresAt - tokens.obtainedAt <= refreshWindowMs
    ? 0 : refreshWindowMs;
  return tokens.expiresAt !== undefined && tokens.expiresAt - Date.now() <= window;
}

type Refresh = { status: 'ok'; tokens: Tokens } | { status: 'signed-out' | 'transient' };

async function markAgain(resource: string, error: 'refresh_failed' | 'insufficient_scope', scope?: string) {
  await updateAuthEntry(resource, row => {
    if (row.status !== 'signed-in') return;
    row.status = 'sign-in-again';
    row.lastError = error;
    if (validScope(scope)) row.stepUpScope = scope;
  });
}

export async function rejectAccess(resource: string, accessToken: string, store: SecretStore, scope?: string) {
  await withServerLock(resource, async () => {
    const loaded = await loadSignedIn(resource, store);
    if (loaded?.tokens.accessToken !== accessToken || authEntry(resource)?.status !== 'signed-in') return;
    if (scope === undefined) {
      try { await deleteTokens(resource, store); }
      finally { await markAgain(resource, 'refresh_failed'); }
    } else {
      await markAgain(resource, 'insufficient_scope', scope);
    }
  });
}

export async function refreshTokens(resource: string, failedAccessToken: string, store: SecretStore, fetcher: typeof fetch): Promise<Refresh> {
  return withServerLock(resource, async () => {
    const loaded = await loadSignedIn(resource, store);
    if (!loaded || authEntry(resource)?.status !== 'signed-in') return { status: 'signed-out' };
    const { tokens, key } = loaded;
    if (tokens.accessToken !== failedAccessToken && !nearingExpiry(tokens)) return { status: 'ok', tokens };
    if (tokens.refreshToken) {
      try {
        const response = await oauthFetch(fetcher, tokens.tokenEndpoint, clientForm({
          grant_type: 'refresh_token', refresh_token: tokens.refreshToken, resource: tokens.resourceIndicator ?? resource,
        }, tokens));
        const data = await boundedJson(response, jsonLimit);
        if (response.ok) {
          const next = grant(data, tokens.scope);
          const updated = { ...tokens, ...next, refreshToken: next.refreshToken ?? tokens.refreshToken };
          writeTokens(updated, key);
          await updateAuthEntry(resource, row => {
            if (row.status === 'signed-in') Object.assign(row, {
              refreshedAt: timestamp(), scope: updated.scope, lastError: undefined,
            });
          });
          return authEntry(resource)?.status === 'signed-in' ? { status: 'ok', tokens: updated } : { status: 'signed-out' };
        }
        if (response.status >= 500 || !record(data) ||
            !['invalid_grant', 'invalid_client', 'unauthorized_client'].some(code => code === data.error)) return { status: 'transient' };
      } catch { return { status: 'transient' }; }
    }
    // A sign-out that started during the fetch owns revocation and deletion.
    if (authEntry(resource)?.status === 'signed-in') {
      try { await deleteTokens(resource, store); }
      finally { await markAgain(resource, 'refresh_failed'); }
    }
    return { status: 'signed-out' };
  });
}

export async function signOut(resource: string, store: SecretStore, fetcher: typeof fetch) {
  await updateAuthEntry(resource, row => Object.assign(row, {
    status: 'needs-sign-in', signedInAt: undefined, refreshedAt: undefined, lastError: undefined, probedAt: timestamp(),
  }));
  return withServerLock(resource, () => deleteOAuthSignIn(resource, store, fetcher));
}

// The caller holds the per-server lock. Staged cleanup already proved that the grant is unused.
export async function deleteOAuthSignIn(resource: string, store: SecretStore, fetcher: typeof fetch, staged = false) {
  if (!staged && authEntry(resource)?.status === 'signed-in') return { status: 'signed-in', revoked: false } as const;
  let revoked = false;
  try {
    const key = await store.getKey(sha256(resource));
    const tokens = key && readTokens(resource, key);
    if (tokens?.revocationEndpoint) {
      const results = [];
      const toRevoke = [
        ...(tokens.refreshToken ? [['refresh_token', tokens.refreshToken]] : []),
        ['access_token', tokens.accessToken],
      ];
      for (const [kind, token] of toRevoke) {
        try {
          const response = await oauthFetch(fetcher, tokens.revocationEndpoint, clientForm({
            token, token_type_hint: kind,
          }, tokens), 5000);
          void response.body?.cancel().catch(() => {});
          results.push(response.status === 200);
        } catch { results.push(false); }
      }
      revoked = results.every(Boolean);
    }
  } catch { /* Unreadable credentials cannot be revoked. */ }
  await deleteTokens(resource, store);
  return { status: 'needs-sign-in', revoked } as const;
}

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { lstatSync, opendirSync, unlinkSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRequiredTool } from './host-tools.js';
import { claudeConfigServers, type McpConfig, type McpServer } from './mcp.js';
import { endpointUrl, lockedNetworkEnv, loopbackHostname, record, validScope, validToken } from './mcp-network.js';
import { keyExists, keyHint, keyStore, recoverOrphanKeys } from './mcp-keys.js';
import type { SecretStore } from './secret-store.js';
import { statePath } from './state.js';
import { atomicJson, InvalidPrivateFileError, readPrivate, withLock } from './storage.js';

const statuses = ['unknown', 'needs-sign-in', 'open', 'signed-in', 'sign-in-again', 'unsupported'] as const;
export const authErrors = [
  'no_metadata', 'resource_mismatch', 'issuer_mismatch', 'insecure_endpoint', 'no_pkce',
  'no_registration', 'registration_failed', 'access_denied', 'expired_state', 'iss_mismatch',
  'token_exchange_failed', 'invalid_token_response', 'refresh_failed', 'insufficient_scope', 'network',
  'unsafe_environment', 'keychain_unavailable', 'token_file_invalid', 'index_full', 'key_rejected',
] as const;
export type McpAuthStatus = typeof statuses[number];
export type McpAuthError = typeof authErrors[number];
const hosts = ['multica', 'acp', 'cli', 'switchboard'] as const;
type Host = typeof hosts[number];
export type McpAuthEntry = {
  resource: string;
  names: string[];
  hosts: Host[];
  lastSeen: string;
  status: McpAuthStatus;
  auth?: 'oauth' | 'key';
  staged?: true;
  keyHeader?: string;
  keyScheme?: string | null;
  probedAt?: string;
  signedInAt?: string;
  refreshedAt?: string;
  issuer?: string;
  scope?: string;
  stepUpScope?: string;
  lastError?: McpAuthError;
};
export type McpAuthIndex = { v: 1; servers: McpAuthEntry[] };
export type ClientAuth = {
  clientId: string;
  clientSecret?: string;
  tokenEndpointAuthMethod: 'none' | 'client_secret_basic' | 'client_secret_post';
};
export type Tokens = ClientAuth & {
  v: 1;
  resource: string;
  resourceIndicator?: string;
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  scope?: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  obtainedAt: number;
};

export const mcpName = /^[a-z\d_-]{1,64}$/i;
export const mcpAuthSupported = process.platform === 'darwin';
const idPattern = /^[a-f0-9]{64}$/;
const cap = 50;
// Recovery reserves room beyond the host cap, and saved servers have their own catalog limit.
const maxIndexEntries = 2 * cap + 30;
const maxIndexBytes = 256 * 1024;
const hourMs = 60 * 60 * 1000;
const indexPath = () => statePath('mcp-auth.json');
const tokenDir = () => statePath('mcp-auth/tokens');
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
export const tokenPath = (resource: string) => statePath(`mcp-auth/tokens/${sha256(resource)}.json`);
export const authEntry = (resource: string, index = readMcpAuthIndex()) => index.servers.find(row => row.resource === resource);
const timestamp = () => new Date().toISOString();

export function canonicalUrl(value: string): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return;
  const url = endpointUrl(value, true, true);
  if (!url || url.pathname.endsWith('//')) return;
  const canonical = url.origin + url.pathname.replace(/\/$/, '');
  return canonical.length <= 2048 ? canonical : undefined;
}

export function oauthResource(server: McpServer): string | undefined {
  return server.type === 'http' && !Object.keys(server.headers ?? {}).some(name => name.toLowerCase() === 'authorization')
    ? canonicalUrl(server.url) : undefined;
}

function member<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return allowed.some(item => item === value);
}

const isoDate = (value: unknown): value is string => typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));

function indexEntry(value: unknown): McpAuthEntry {
  if (!record(value)) throw new Error('Invalid MCP auth index');
  const { resource, names, hosts: from, lastSeen, status, probedAt, signedInAt, refreshedAt,
    issuer, scope, stepUpScope, lastError, auth, staged, keyHeader, keyScheme } = value;
  if (typeof resource !== 'string' || canonicalUrl(resource) !== resource || !Array.isArray(names) || names.length > 30 ||
      !names.every(name => typeof name === 'string' && mcpName.test(name) && !/\s/.test(name)) ||
      !Array.isArray(from) || from.length > hosts.length || !from.every(host => member(host, hosts)) ||
      !isoDate(lastSeen) || !member(status, statuses) ||
      (auth !== undefined && !member(auth, ['oauth', 'key'])) || (staged !== undefined && staged !== true) ||
      (keyHeader !== undefined && (auth !== 'key' || typeof keyHeader !== 'string' ||
        keyHeader !== keyHeader.toLowerCase() || !managedKeyHeader(keyHeader))) ||
      (keyHeader !== undefined && keyScheme !== undefined && !keyHint(keyHeader, keyScheme)) ||
      [probedAt, signedInAt, refreshedAt].some(date => date !== undefined && !isoDate(date)) ||
      (issuer !== undefined && !endpointUrl(issuer, loopbackHostname(new URL(resource).hostname), true)) ||
      (scope !== undefined && !validScope(scope)) || (stepUpScope !== undefined && !validScope(stepUpScope)) ||
      (lastError !== undefined && !member(lastError, authErrors))) throw new Error('Invalid MCP auth index');
  return { resource, names, hosts: from, lastSeen, status, auth, staged, keyHeader, keyScheme: keyHeader === undefined ? undefined : keyScheme as string | null | undefined, issuer: issuer as string | undefined, scope, stepUpScope, lastError,
    probedAt: probedAt as string | undefined, signedInAt: signedInAt as string | undefined, refreshedAt: refreshedAt as string | undefined };
}

export function readMcpAuthIndex(): McpAuthIndex {
  try {
    const raw = readPrivate(indexPath(), { maxBytes: maxIndexBytes, requireMode: true });
    if (raw !== undefined) {
      const value: unknown = JSON.parse(raw);
      if (record(value) && value.v === 1 && Array.isArray(value.servers) && value.servers.length <= maxIndexEntries) {
        const servers = value.servers.map(indexEntry);
        if (new Set(servers.map(row => row.resource)).size === servers.length) return { v: 1, servers };
      }
    }
  } catch { /* An unreadable index grants no access. */ }
  return { v: 1, servers: [] };
}

async function updateIndex(update: (index: McpAuthIndex) => void): Promise<void> {
  await withLock(indexPath(), () => {
    const index = readMcpAuthIndex();
    const before = JSON.stringify(index);
    update(index);
    if (JSON.stringify(index) === before) return;
    if (index.servers.length > maxIndexEntries || Buffer.byteLength(JSON.stringify(index, null, 2)) >= maxIndexBytes) {
      throw new Error('MCP auth index is full');
    }
    atomicJson(indexPath(), index);
  });
}

export async function updateAuthEntry(resource: string, update: (entry: McpAuthEntry) => void): Promise<void> {
  await updateIndex(index => {
    const entry = authEntry(resource, index);
    if (entry) update(entry);
  });
}

export function tokenExists(resource: string): boolean {
  try { return !!lstatSync(tokenPath(resource), { throwIfNoEntry: false }); }
  catch { return true; }
}

function droppable(row: McpAuthEntry) {
  return !row.staged && !keyExists(row.resource) && row.status !== 'signed-in' && row.status !== 'sign-in-again' &&
    !row.hosts.includes('switchboard') && !tokenExists(row.resource);
}

export function authIndexFull(index: McpAuthIndex): boolean {
  return index.servers.length > cap || (index.servers.length === cap && !index.servers.some(droppable));
}

const newEntry = (resource: string, status: McpAuthStatus): McpAuthEntry =>
  ({ resource, status, names: [], hosts: [], lastSeen: timestamp() });

export class CredentialConflict extends Error {
  constructor() { super('Sign out first'); }
}

export async function stageAuthEntry(resource: string, name: string, auth: 'oauth' | 'key') {
  return withServerLock(resource, async () => {
    let result: McpAuthEntry | undefined;
    await updateIndex(index => {
      let row = authEntry(resource, index);
      if (!row) {
        if (authIndexFull(index)) return;
        if (index.servers.length === cap) {
          const oldest = index.servers.filter(droppable).sort((a, b) => a.lastSeen.localeCompare(b.lastSeen))[0];
          index.servers.splice(index.servers.indexOf(oldest), 1);
        }
        row = { ...newEntry(resource, 'needs-sign-in'), staged: true, auth };
        index.servers.push(row);
      } else if (!tokenExists(resource) && !keyExists(resource)) {
        Object.assign(row, { auth, status: 'needs-sign-in', lastError: undefined });
        if (auth !== 'key') {
          delete row.keyHeader;
          delete row.keyScheme;
        }
      }
      row.names = [...new Set([...row.names, name])].slice(0, 30);
      result = row;
    });
    return result;
  });
}

// The caller holds the per-server lock.
export async function removeStagedEntry(resource: string) {
  await updateIndex(index => {
    index.servers = index.servers.filter(row => row.resource !== resource || !row.staged || row.hosts.some(host => host !== 'switchboard'));
  });
}

export async function recordMcpServers(servers: McpServer[], host: Exclude<Host, 'switchboard'>): Promise<McpAuthIndex> {
  const seen = servers.flatMap(server => {
    const resource = oauthResource(server);
    return resource && mcpName.test(server.name) && !/\s/.test(server.name) ? [{ resource, name: server.name }] : [];
  });
  if (!seen.length) return readMcpAuthIndex();
  try {
    await updateIndex(index => {
      const current = new Map(index.servers.map(row => [row.resource, row]));
      for (const { resource, name } of seen) {
        let row = current.get(resource);
        if (!row) {
          if (index.servers.length > cap) continue;
          if (index.servers.length === cap) {
            const oldest = index.servers.filter(droppable).sort((a, b) => a.lastSeen.localeCompare(b.lastSeen))[0];
            if (!oldest) continue;
            current.delete(oldest.resource);
            index.servers.splice(index.servers.indexOf(oldest), 1);
          }
          row = newEntry(resource, 'unknown');
          index.servers.push(row);
          current.set(resource, row);
        }
        const configured = row.hosts.includes('switchboard');
        const nameSeen = configured ? row.names.includes(name) : row.names[0] === name;
        if (!row.hosts.includes(host) || !nameSeen || Date.now() - Date.parse(row.lastSeen) >= hourMs) {
          row.lastSeen = timestamp();
          if (!nameSeen) {
            row.names = [name, ...row.names.filter(previous => previous !== name)].slice(0, configured ? 30 : 5);
          }
          if (!row.hosts.includes(host)) row.hosts.push(host);
        }
      }
    });
  } catch { /* Host tools still work when recording fails. */ }
  return readMcpAuthIndex();
}

export async function syncClassMcpServers(savedServers: () => McpServer[]): Promise<void> {
  await updateIndex(index => {
    // Read after taking the lock so an older settings request cannot undo a newer save.
    const configured = new Map<string, string[]>();
    for (const server of savedServers()) {
      const resource = oauthResource(server);
      if (resource) configured.set(resource, [...configured.get(resource) ?? [], server.name]);
    }
    for (const row of index.servers) {
      if (!configured.has(row.resource)) row.hosts = row.hosts.filter(host => host !== 'switchboard');
    }
    const current = new Map(index.servers.map(row => [row.resource, row]));
    for (const [resource, names] of configured) {
      let row = current.get(resource);
      if (!row) {
        row = newEntry(resource, 'unknown');
        index.servers.push(row);
      }
      if (!row.hosts.includes('switchboard')) row.hosts.push('switchboard');
      row.names = [...new Set([...names, ...row.names])].slice(0, 30);
    }
    const oldest = index.servers.filter(droppable).sort((a, b) => a.lastSeen.localeCompare(b.lastSeen));
    const prune = new Set(oldest.slice(0, Math.max(0, index.servers.length - cap)));
    index.servers = index.servers.filter(row => !prune.has(row));
  });
}

export function privateAuthDirectory(path: string): boolean {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new InvalidPrivateFileError('MCP sign-ins require private state directories');
  }
  return true;
}

export function withServerLock<T>(resource: string, write: () => T | Promise<T>): Promise<T> {
  privateAuthDirectory(statePath('mcp-auth'));
  privateAuthDirectory(statePath('mcp-auth/locks'));
  return withLock(statePath(`mcp-auth/locks/${sha256(resource)}`), write, { timeoutMs: 20_000 });
}

const aad = (resource: string) => Buffer.from(`switchboard.mcp-oauth:v1:${resource}`);
const maxTokenFile = 64 * 1024;
const tokenReadOptions = { maxBytes: maxTokenFile, requireMode: true };
const ciphertext = (value: unknown, bytes?: number): value is string => typeof value === 'string' &&
  Buffer.from(value, 'base64').toString('base64') === value && (bytes === undefined || Buffer.from(value, 'base64').length === bytes);

function validTokens(value: unknown, resource: string): value is Tokens {
  const loopback = loopbackHostname(new URL(resource).hostname);
  return record(value) && value.v === 1 && value.resource === resource &&
    (value.resourceIndicator === undefined ||
      (typeof value.resourceIndicator === 'string' && canonicalUrl(value.resourceIndicator) === resource)) &&
    !!endpointUrl(value.issuer, loopback, true) && !!endpointUrl(value.tokenEndpoint, loopback) &&
    (value.revocationEndpoint === undefined || !!endpointUrl(value.revocationEndpoint, loopback)) &&
    typeof value.clientId === 'string' && !!value.clientId && value.clientId.length <= 4096 &&
    member(value.tokenEndpointAuthMethod, ['none', 'client_secret_basic', 'client_secret_post']) &&
    (value.tokenEndpointAuthMethod === 'none' || (typeof value.clientSecret === 'string' && !!value.clientSecret && value.clientSecret.length <= 4096)) &&
    validToken(value.accessToken) && (value.refreshToken === undefined || validToken(value.refreshToken)) &&
    (value.scope === undefined || validScope(value.scope)) &&
    typeof value.obtainedAt === 'number' && Number.isFinite(value.obtainedAt) &&
    (value.expiresAt === undefined || (typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt)));
}

function readEnvelope(path: string) {
  if (!privateAuthDirectory(statePath('mcp-auth')) || !privateAuthDirectory(tokenDir())) return;
  const raw = readPrivate(path, tokenReadOptions);
  if (raw === undefined) return;
  let envelope: unknown;
  try { envelope = JSON.parse(raw); }
  catch { throw new InvalidPrivateFileError('Invalid token file'); }
  if (!record(envelope) || envelope.v !== 1 || typeof envelope.resource !== 'string' ||
      !ciphertext(envelope.iv, 12) || !ciphertext(envelope.tag, 16) || !ciphertext(envelope.data)) {
    throw new InvalidPrivateFileError('Invalid token file');
  }
  return { resource: envelope.resource, iv: envelope.iv, tag: envelope.tag, data: envelope.data };
}

function decryptTokens(resource: string, key: Buffer, envelope: NonNullable<ReturnType<typeof readEnvelope>>): Tokens {
  const decrypt = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
  decrypt.setAAD(aad(resource));
  decrypt.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  const value: unknown = JSON.parse(Buffer.concat([decrypt.update(Buffer.from(envelope.data, 'base64')), decrypt.final()]).toString());
  if (envelope.resource !== resource || !validTokens(value, resource)) throw new Error('Invalid token file');
  return value;
}

export function readTokens(resource: string, key: Buffer): Tokens | undefined {
  const envelope = readEnvelope(tokenPath(resource));
  return envelope && decryptTokens(resource, key, envelope);
}

function encryptTokens(tokens: Tokens, key: Buffer) {
  const iv = randomBytes(12);
  const encrypt = createCipheriv('aes-256-gcm', key, iv);
  encrypt.setAAD(aad(tokens.resource));
  const data = Buffer.concat([encrypt.update(JSON.stringify(tokens)), encrypt.final()]);
  const envelope = { v: 1, resource: tokens.resource, iv: iv.toString('base64'),
    tag: encrypt.getAuthTag().toString('base64'), data: data.toString('base64') };
  if (Buffer.byteLength(JSON.stringify(envelope, null, 2)) >= maxTokenFile) throw new Error('Token file too large');
  return envelope;
}

export function writeTokens(tokens: Tokens, key: Buffer): void {
  privateAuthDirectory(tokenDir());
  atomicJson(tokenPath(tokens.resource), encryptTokens(tokens, key));
}

function unlinkToken(path: string): void {
  if (!privateAuthDirectory(statePath('mcp-auth')) || !privateAuthDirectory(tokenDir())) return;
  try { unlinkSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

// The caller holds the per-server lock.
export async function deleteTokens(resource: string, store: SecretStore): Promise<void> {
  unlinkToken(tokenPath(resource));
  await store.deleteKey(sha256(resource));
}

export async function storeSignIn(tokens: Tokens, store: SecretStore, signal?: AbortSignal): Promise<void> {
  const { resource, issuer, scope } = tokens;
  await withServerLock(resource, async () => {
    signal?.throwIfAborted();
    const entry = authEntry(resource);
    if (!entry) throw new Error('Server entry was removed');
    if (entry.auth === 'key' || keyExists(resource)) throw new CredentialConflict();

    const key = randomBytes(32);
    privateAuthDirectory(tokenDir());
    const envelope = encryptTokens(tokens, key);
    await store.setKey(sha256(resource), key);
    atomicJson(tokenPath(resource), envelope);
    await updateIndex(index => {
      let row = authEntry(resource, index);
      if (!row) {
        if (index.servers.length >= 2 * cap) throw new Error('MCP auth index is full');
        row = newEntry(resource, 'signed-in');
        index.servers.push(row);
      }
      Object.assign(row, { status: 'signed-in', issuer, scope, signedInAt: timestamp(), refreshedAt: undefined,
        stepUpScope: undefined, lastError: undefined });
    });
  });
}

// Call under the server lock, including from refresh, so a new sign-in cannot
// be mistaken for a mismatched file and key.
export async function loadSignedIn(resource: string, store: SecretStore) {
  const entry = authEntry(resource);
  if (entry?.status !== 'signed-in' || entry.auth === 'key') return;
  let envelope;
  try { envelope = readEnvelope(tokenPath(resource)); }
  catch (error) {
    if (!(error instanceof InvalidPrivateFileError)) throw error;
    await invalidateTokens(resource, store);
    return;
  }
  if (!envelope) return;
  const key = await store.getKey(sha256(resource));
  if (!key) {
    unlinkToken(tokenPath(resource));
    await updateAuthEntry(resource, row => {
      if (row.status === 'signed-in') Object.assign(row, {
        status: 'needs-sign-in', signedInAt: undefined, refreshedAt: undefined, lastError: undefined,
      });
    });
    return;
  }
  try { return { key, tokens: decryptTokens(resource, key, envelope) }; }
  catch { await invalidateTokens(resource, store); }
}

async function invalidateTokens(resource: string, store: SecretStore) {
  try { await deleteTokens(resource, store); }
  finally {
    await updateAuthEntry(resource, row => {
      if (row.status === 'signed-in') Object.assign(row, { status: 'sign-in-again', lastError: 'token_file_invalid' });
    });
  }
}

export async function recoverOrphanTokens(store: SecretStore, keys = keyStore()): Promise<void> {
  await recoverOrphanKeys(keys);

  if (!privateAuthDirectory(statePath('mcp-auth')) || !privateAuthDirectory(tokenDir())) return;
  const indexed = (entry: McpAuthEntry, id: string) => entry.auth !== 'key' && entry.status !== 'unknown' && sha256(entry.resource) === id;
  const existing = readMcpAuthIndex().servers;
  const dir = opendirSync(tokenDir());
  let files: string[] = [];
  try {
    for (let count = 0; count < cap; count++) {
      const file = dir.readSync();
      if (!file) break;
      if (file.name.endsWith('.json') && idPattern.test(file.name.slice(0, -5))) files.push(file.name);
    }
  } finally { dir.closeSync(); }
  files = files.filter(file => !existing.some(row => indexed(row, file.slice(0, -5))));
  privateAuthDirectory(statePath('mcp-auth/locks'));
  for (const file of files) {
    const id = file.slice(0, -5);
    await withLock(statePath(`mcp-auth/locks/${id}`), async () => {
      const entries = readMcpAuthIndex().servers;
      if (entries.some(row => indexed(row, id))) return;
      const path = statePath(`mcp-auth/tokens/${file}`);
      if (entries.some(row => row.auth === 'key' && sha256(row.resource) === id)) {
        await store.deleteKey(id);
        unlinkToken(path);
        return;
      }
      let envelope;
      try { envelope = readEnvelope(path); }
      catch (error) {
        // Leave an unreadable credential available for the next recovery pass.
        if (!(error instanceof InvalidPrivateFileError)) return;
      }
      if (envelope && canonicalUrl(envelope.resource) === envelope.resource && sha256(envelope.resource) === id) {
        const { resource } = envelope;
        const key = await store.getKey(id);
        let tokens: Tokens | undefined;
        if (key) {
          try { tokens = decryptTokens(resource, key, envelope); } catch { /* Invalid envelope. */ }
        }
        if (tokens) {
          const { issuer, scope } = tokens;
          const recovered = { ...newEntry(resource, 'signed-in'), issuer, scope };
          await updateIndex(index => {
            const row = authEntry(recovered.resource, index);
            if (row?.status === 'unknown') Object.assign(row, { status: 'signed-in', issuer, scope });
            else if (!row && index.servers.length < 2 * cap) index.servers.push(recovered);
          });
          return;
        }
      }
      unlinkToken(path);
      await store.deleteKey(id);
    });
  }
}

const headerToken = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const deniedHeaders = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'host', 'content-length', 'content-type', 'accept',
  'connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'expect',
  'mcp-session-id', 'mcp-protocol-version', 'last-event-id',
  'forwarded', 'via', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto',
  'x-http-method-override', 'x-http-method', 'x-method-override', 'x-original-url', 'x-rewrite-url',
]);
const denied = (name: string) => deniedHeaders.has(name) || name.startsWith('proxy-') || name.startsWith('sec-');
export function managedKeyHeader(name: string): boolean {
  return name.length <= 64 && headerToken.test(name) && !/\s/.test(name) &&
    (name === 'authorization' || !denied(name));
}
export function proxyHeaders(value: unknown, dropDenied = false): Record<string, string> | undefined {
  if (!record(value)) return;
  const entries = Object.entries(value).map(([name, value]) => [name.toLowerCase(), value] as const)
    .filter(([name]) => !dropDenied || !denied(name));
  if (entries.length > 32 || entries.some(([name, value]) => denied(name) || !headerToken.test(name) ||
    /\s/.test(name) || typeof value !== 'string' || value.length > 8192 || /[\r\n\0]/.test(value))) return;
  return Object.fromEntries(entries) as Record<string, string>;
}

const proxyPath = fileURLToPath(new URL('./mcp-proxy.js', import.meta.url));

export function proxyServer({ name, resource, auth, apps, headers }: {
  name: string;
  resource: string;
  auth: 'oauth' | 'key' | 'none';
  apps?: readonly string[];
  headers?: Record<string, string> | null;
}): McpServer {
  const env: Record<string, string> = {
    SWITCHBOARD_MCP_URL: resource,
    SWITCHBOARD_MCP_NAME: name,
    ...(auth === 'oauth' ? {} : { SWITCHBOARD_MCP_AUTH: auth }),
    ...(apps?.length ? { SWITCHBOARD_MCP_APPS: apps.join(',') } : {}),
    ...(headers === undefined || (headers !== null && !Object.keys(headers).length)
      ? {} : { SWITCHBOARD_MCP_HEADERS: JSON.stringify(headers) }),
    HOME: userInfo().homedir,
    // Pin the state root before the provider applies its account environment and working directory.
    XDG_STATE_HOME: dirname(resolve(statePath(''))),
    ...lockedNetworkEnv,
  };
  return { type: 'stdio', name, command: process.execPath, args: [proxyPath], env };
}

export function applyMcpSignIns(servers: McpServer[], index: McpAuthIndex, requiredHostTools?: readonly string[]) {
  const withheld: { name: string; required: boolean; auth?: 'key' }[] = [];
  const substituted = servers.flatMap((server): McpServer[] => {
    if (server.type !== 'http' || !mcpName.test(server.name) || /\s/.test(server.name)) return [server];
    const resource = canonicalUrl(server.url);
    if (!resource) return [server];
    const entry = authEntry(resource, index);
    const key = entry?.auth === 'key';
    if (!key && !oauthResource(server)) return [server];
    const status = entry?.status;
    if (status === 'sign-in-again' || (key && status === 'needs-sign-in')) {
      withheld.push({ name: server.name, required: isRequiredTool(requiredHostTools, server.name), ...(key ? { auth: 'key' } : {}) });
      return [];
    }
    if (status !== 'signed-in') return [server];
    const headers = proxyHeaders(server.headers ?? {}, true);
    if (key && headers) {
      // Keep a host's copy of the managed credential out of the provider config as well.
      if (entry.keyHeader) delete headers[entry.keyHeader];
      else for (const header of Object.keys(headers)) delete headers[header];
    }
    return [proxyServer({ name: server.name, resource, auth: key ? 'key' : 'oauth', headers: headers ?? null })];
  });
  return { servers: substituted, withheld };
}

export function applyClaudeMcpSignIns(config: McpConfig, index = readMcpAuthIndex()): McpConfig {
  const translated = new Map(claudeConfigServers(config).servers.map(server => [server.name, server]));
  return { mcpServers: Object.fromEntries(Object.entries(config.mcpServers).flatMap(([name, raw]) => {
    const original = translated.get(name);
    if (!original || original.type !== 'http') return [[name, raw]];
    const [server] = applyMcpSignIns([original], index).servers;
    if (!server) return [];
    if (server.type === 'http') return [[name, raw]];
    const { name: _name, ...proxy } = server;
    return [[name, proxy]];
  })) };
}

export const keySignInAgain = (name: string) => `${name} needs its key re-entered in Switchboard → Connect apps`;
export const signInAgain = (name: string, auth?: 'key') => auth === 'key' ? keySignInAgain(name) : `${name} needs you to sign in again in Switchboard → Connect apps`;

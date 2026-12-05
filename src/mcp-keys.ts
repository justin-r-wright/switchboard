import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { lstatSync, opendirSync, unlinkSync } from 'node:fs';
import {
  authEntry, canonicalUrl, CredentialConflict, managedKeyHeader, privateAuthDirectory, readMcpAuthIndex,
  sha256, tokenExists, updateAuthEntry, withServerLock,
} from './mcp-auth.js';
import { record } from './mcp-network.js';
import { keychainStore, type SecretStore } from './secret-store.js';
import { statePath } from './state.js';
import { atomicJson, InvalidPrivateFileError, readPrivate, withLock } from './storage.js';

export type KeyHint = { header: string; scheme: string | null };
export type KeyCredential = KeyHint & { v: 1; kind: 'key'; resource: string; value: string; savedAt: number };

const service = 'switchboard.mcp-key';
const maxBytes = 16 * 1024;
const directory = () => statePath('mcp-auth/keys');
const pathForId = (id: string) => statePath(`mcp-auth/keys/${id}.json`);
export const keyPath = (resource: string) => pathForId(sha256(resource));
export const keyStore = () => keychainStore({ service });
const aad = (resource: string) => Buffer.from(`${service}:v1:${resource}`);

export function keyHint(header: unknown, scheme: unknown): KeyHint | undefined {
  if (header !== undefined && typeof header !== 'string') return;
  const normalized = (header ?? 'authorization').toLowerCase();
  if (!managedKeyHeader(normalized)) return;
  if (scheme === undefined) scheme = normalized === 'authorization' ? 'Bearer' : null;
  if (scheme !== null && (typeof scheme !== 'string' || !/^[A-Za-z][A-Za-z0-9._-]{0,31}$/.test(scheme) || /\s/.test(scheme))) return;
  return { header: normalized, scheme };
}

export function keyCredential(resource: string, { value, header, scheme }: Record<string, unknown>): KeyCredential | undefined {
  const hint = keyHint(header, scheme);
  if (!hint || typeof value !== 'string' || value.length < 8 || value.length > 4096 || /[^\x21-\x7e]/.test(value)) return;
  return { v: 1, kind: 'key', resource, ...hint, value, savedAt: Date.now() };
}

export const keyHeader = ({ header, scheme, value }: KeyCredential) => ({ [header]: scheme ? `${scheme} ${value}` : value });

export function keyExists(resource: string) {
  try { return !!lstatSync(keyPath(resource), { throwIfNoEntry: false }); }
  catch { return true; }
}

function privateKeys() {
  return privateAuthDirectory(statePath('mcp-auth')) && privateAuthDirectory(directory());
}

function unlinkKey(id: string) {
  if (!privateKeys()) return;
  try { unlinkSync(pathForId(id)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

// The caller holds the per-server lock.
export async function deleteKeyCredential(resource: string, store: SecretStore) {
  const id = sha256(resource);
  await store.deleteKey(id);
  unlinkKey(id);
}

// The caller holds the per-server lock unless reading a legacy header preview.
export async function loadKeyCredential(resource: string, store: SecretStore, { readOnly = false } = {}): Promise<KeyCredential | undefined> {
  if (!privateKeys()) return;
  const id = sha256(resource);
  const invalidate = async () => {
    if (readOnly) return;
    try {
      unlinkKey(id);
      await store.deleteKey(id);
    } finally {
      await updateAuthEntry(resource, row => {
        if (row.auth === 'key') Object.assign(row, {
          status: 'needs-sign-in', signedInAt: undefined, lastError: 'token_file_invalid',
        });
      });
    }
  };
  let raw;
  try { raw = readPrivate(pathForId(id), { maxBytes, requireMode: true }); }
  catch (error) {
    if (!(error instanceof InvalidPrivateFileError)) throw error;
    await invalidate();
    return;
  }
  if (raw === undefined) return;
  let envelope;
  try { envelope = JSON.parse(raw) as unknown; } catch { /* invalid envelope */ }
  if (!record(envelope) || envelope.v !== 1 || envelope.resource !== resource ||
      typeof envelope.iv !== 'string' || typeof envelope.tag !== 'string' || typeof envelope.data !== 'string') {
    await invalidate();
    return;
  }
  const key = await store.getKey(id);
  if (key) {
    try {
      const decrypt = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
      decrypt.setAAD(aad(resource));
      decrypt.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      const plaintext: unknown = JSON.parse(Buffer.concat([
        decrypt.update(Buffer.from(envelope.data, 'base64')), decrypt.final(),
      ]).toString());
      if (record(plaintext) && plaintext.v === 1 && plaintext.kind === 'key' && plaintext.resource === resource &&
          typeof plaintext.header === 'string' && plaintext.scheme !== undefined &&
          typeof plaintext.savedAt === 'number' && Number.isFinite(plaintext.savedAt)) {
        const credential = keyCredential(resource, plaintext);
        if (credential) return { ...credential, savedAt: plaintext.savedAt };
      }
    } catch { /* corrupt or swapped credential */ }
  }
  await invalidate();
}

function assertKeyEntry(resource: string) {
  if (authEntry(resource)?.auth !== 'key' || tokenExists(resource)) throw new CredentialConflict();
}

export async function storeKeyCredential(credential: KeyCredential, store: SecretStore, verify: () => Promise<void>) {
  const { resource } = credential;
  await withServerLock(resource, async () => {
    assertKeyEntry(resource);
    await verify();
    privateKeys();
    const id = sha256(resource);
    const previous = keyExists(resource) ? await store.getKey(id) : undefined;
    const key = randomBytes(32);
    const iv = randomBytes(12);
    const encrypt = createCipheriv('aes-256-gcm', key, iv);
    encrypt.setAAD(aad(resource));
    const data = Buffer.concat([encrypt.update(JSON.stringify(credential)), encrypt.final()]);
    try {
      await store.setKey(id, key);
      atomicJson(pathForId(id), { v: 1, resource, iv: iv.toString('base64'),
        tag: encrypt.getAuthTag().toString('base64'), data: data.toString('base64') });
    } catch (error) {
      if (previous) await store.setKey(id, previous);
      else await store.deleteKey(id);
      throw error;
    }
    await updateAuthEntry(resource, row => {
      Object.assign(row, { auth: 'key', keyHeader: credential.header, keyScheme: credential.scheme, status: 'signed-in', signedInAt: new Date().toISOString(),
        lastError: undefined, issuer: undefined, scope: undefined, stepUpScope: undefined });
    });
  });
}

export async function recoverOrphanKeys(store: SecretStore): Promise<void> {
  if (!privateKeys()) return;
  const ids: string[] = [];
  const dir = opendirSync(directory());
  try {
    for (let count = 0; count < 50; count++) {
      const file = dir.readSync();
      if (!file) break;
      if (/^[a-f0-9]{64}\.json$/.test(file.name)) ids.push(file.name.slice(0, -5));
    }
  } finally { dir.closeSync(); }
  const indexed = (id: string) => readMcpAuthIndex().servers.some(row => row.auth === 'key' && sha256(row.resource) === id);
  privateAuthDirectory(statePath('mcp-auth/locks'));
  for (const id of ids.filter(id => !indexed(id))) {
    await withLock(statePath(`mcp-auth/locks/${id}`), async () => {
      if (indexed(id)) return;
      await store.deleteKey(id);
      unlinkKey(id);
    });
  }
}

export async function rejectKey(credential: KeyCredential, store: SecretStore) {
  const { resource } = credential;
  await withServerLock(resource, async () => {
    if (authEntry(resource)?.status !== 'signed-in') return;
    const current = await loadKeyCredential(resource, store);
    if (!current || current.savedAt !== credential.savedAt || current.value !== credential.value ||
        current.header !== credential.header || current.scheme !== credential.scheme || canonicalUrl(resource) !== resource) return;
    await updateAuthEntry(resource, row => {
      if (row.auth === 'key' && row.status === 'signed-in') {
        Object.assign(row, { status: 'sign-in-again', lastError: 'key_rejected' });
      }
    });
  });
}

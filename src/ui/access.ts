import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { linkSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { statePath } from '../state.js';
import { atomicJson, privateDirectory, readPrivate } from '../storage.js';

export const loopback = '127.0.0.1';
export const defaultUiPort = 24719;

const hex = /^[0-9a-f]{64}$/;
export const newSecret = () => randomBytes(32).toString('hex');

function matches(value: string | null | undefined, expected: string) {
  return value?.length === expected.length && Buffer.byteLength(value) === expected.length &&
    timingSafeEqual(Buffer.from(value), Buffer.from(expected));
}

function sign(secret: string, purpose: string) {
  return createHmac('sha256', Buffer.from(secret, 'hex')).update(purpose).digest('hex');
}

export function uiSecret(port: number, create = false): string | undefined {
  const root = statePath('');
  const dir = join(root, 'ui');
  for (const [path, forbiddenMode] of [[root, 0o022], [dir, 0o077]] as const) {
    if (create) privateDirectory(path);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & forbiddenMode) !== 0) {
      throw new Error('Settings require an owner-controlled Switchboard state directory');
    }
  }
  const path = join(dir, `${port}.json`);
  if (create && !lstatSync(path, { throwIfNoEntry: false })) {
    try { atomicJson(path, newSecret(), linkSync); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || (info.mode & 0o777) !== 0o600 || info.size > 128) {
    throw new Error('Settings require a regular 0600 state file');
  }
  const secret: unknown = JSON.parse(readPrivate(path, { readOnly: true }) ?? 'null');
  if (typeof secret !== 'string' || !hex.test(secret)) throw new Error('Invalid settings secret');
  return secret;
}

export function uiAccess(secret: string) {
  const instance = newSecret();
  const connectKey = sign(secret, 'connect');
  const browserCredential = sign(secret, 'browser');
  const cookie = (port: number) => `switchboard_ui_${port}=${browserCredential}`;
  // Cookies are shared by ports on the same hostname. The browser keeps this
  // second proof in origin-scoped storage so a cookie alone cannot open the API.
  const browserProof = sign(secret, 'browser-proof');
  const signProbe = (challenge: string) => sign(secret, `probe:${challenge}`);
  const signInstance = (challenge: string, id: string) => sign(secret, `instance:${challenge}:${id}`);
  const signStop = (id: string) => sign(secret, `stop:${id}`);
  const stopAuthorization = `Switchboard ${signStop(instance)}`;
  return {
    connectKey,
    cookie: (port: number) => `${cookie(port)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`,
    hasCookie: (port: number, value?: string) => value?.split(';').some(part => matches(part.trim(), cookie(port))) ?? false,
    browserProof,
    hasBrowserProof: (value: string | string[] | undefined) => typeof value === 'string' && matches(value, browserProof),
    canConnect: (value?: string) => matches(value, `Bearer ${connectKey}`),
    canStop: (value?: string) => matches(value, stopAuthorization),
    prove(value?: string) {
      const probe = /^Switchboard ([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(value ?? '');
      if (!probe || !matches(probe[2], signProbe(probe[1]))) return;
      return { 'Switchboard-Instance': instance, 'Switchboard-Proof': signInstance(probe[1], instance) };
    },
    // Prove the listener knows the on-disk secret before printing its link or
    // asking it to stop. An unrelated listener never receives the secret or cookie.
    async find(origin: string) {
      const challenge = newSecret();
      const send = (path: string, authorization: string) => fetch(origin + path, {
        method: 'POST', headers: { Origin: origin, Authorization: authorization },
        redirect: 'error', signal: AbortSignal.timeout(1500),
      });
      let response: Response;
      try { response = await send('/api/ui-instance', `Switchboard ${challenge}.${signProbe(challenge)}`); }
      catch { return; }
      void response.body?.cancel().catch(() => {});
      const id = response.headers.get('Switchboard-Instance');
      if (response.status !== 204 || !id || !hex.test(id) ||
          !matches(response.headers.get('Switchboard-Proof'), signInstance(challenge, id))) return;
      return {
        async stop() {
          const stopped = await send('/api/ui-stop', `Switchboard ${signStop(id)}`);
          void stopped.body?.cancel().catch(() => {});
          if (stopped.status !== 204) throw new Error('Switchboard settings could not be stopped');
        },
      };
    },
  };
}

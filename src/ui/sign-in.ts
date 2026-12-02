import { createHmac, timingSafeEqual } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, realpathSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { object } from '../config.js';
import { atomicJson, readPrivate, withLock } from '../storage.js';
import type { Account } from '../types.js';

const go = 'opencode-go';

function inHome(path: string) {
  const name = relative(homedir(), path);
  return name === '..' || name.startsWith('..' + sep) || isAbsolute(name) ? undefined : name;
}

function display(path: string) {
  const name = inHome(path);
  return name === undefined ? path : name ? '~/' + name : '~';
}

function quote(path: string) {
  const name = isAbsolute(path) ? inHome(path) : undefined;
  if (name === undefined) return "'" + path.replaceAll("'", "'\"'\"'") + "'";
  return '"$HOME' + (name ? '/' + name.replace(/["$`\\]/g, '\\$&') : '') + '"';
}

export function signInInstructions(account: Account) {
  const { home, bin, provider } = account;
  const folder = quote(home);
  const launch = bin ? quote(bin) : provider === go ? 'opencode' : provider;
  const steps = {
    claude: ['Claude Code', `CLAUDE_CONFIG_DIR=${folder} ${launch}`, 'In Claude, enter /login and choose your subscription.'],
    codex: ['ChatGPT', `CODEX_HOME=${folder} ${launch} login`, 'Choose Sign in with ChatGPT.'],
    agy: ['Antigravity', inHome(home) === '' ? launch : `HOME=${folder} ${launch}`,
      'Sign in with your personal Google Account in the browser.'],
    [go]: ['OpenCode Go', `go_account=${folder}\nXDG_DATA_HOME="$go_account/data" XDG_CONFIG_HOME="$go_account/config" \\\nXDG_CACHE_HOME="$go_account/cache" XDG_STATE_HOME="$go_account/state" ${launch}`,
      'In OpenCode, enter /connect and choose OpenCode Go.'],
  };
  const [service, command, next] = steps[provider];
  return { reason: `No ${service} sign-in in`, folder: display(home), command, next };
}

function defaultStore() {
  const data = process.env.XDG_DATA_HOME;
  return join(data && isAbsolute(data) ? data : join(homedir(), '.local', 'share'), 'opencode', 'auth.json');
}

function resolveAccountRoot(path: string): string {
  if (lstatSync(path, { throwIfNoEntry: false })) return realpathSync(path);
  return join(resolveAccountRoot(dirname(path)), basename(path));
}

function storePaths(account: Account) {
  const from = defaultStore();
  // Resolve the account root, but require its credential directories to be isolated.
  const home = resolveAccountRoot(resolve(account.home));
  const data = join(home, 'data');
  const config = join(data, 'opencode');
  for (const directory of [data, config]) {
    const info = lstatSync(directory, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw new Error('OpenCode account data must be an isolated directory');
  }
  const to = join(config, 'auth.json');
  if (to === resolve(from) || to === realpathSync(from)) throw new Error('The OpenCode stores must be distinct');
  return { from, to, shownTo: join(account.home, 'data', 'opencode', 'auth.json') };
}

function readStore(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.size > 1024 * 1024)) throw new Error('Invalid OpenCode credential store');
  const raw = readPrivate(path, { readOnly: true });
  const value: unknown = raw === undefined ? {} : JSON.parse(raw);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid OpenCode credential store');
  return { raw, entries: object(value) };
}

function source(account: Account, secret: Buffer) {
  const paths = storePaths(account);
  const entry = object(readStore(paths.from).entries[go]);
  const api = entry.type === 'api' && typeof entry.key === 'string' && entry.key.trim();
  const oauth = entry.type === 'oauth' && typeof entry.access === 'string' && entry.access &&
    typeof entry.refresh === 'string' && entry.refresh && typeof entry.expires === 'number';
  if (!api && !oauth) throw new Error('Default OpenCode Go sign-in unavailable');
  const proof = createHmac('sha256', secret).update(JSON.stringify([account.id, paths.from, paths.to, entry])).digest('hex');
  return { ...paths, proof, entry };
}

export function reuseOffer(account: Account, secret: Buffer) {
  if (account.provider !== go) return;
  try {
    const { from, to, shownTo, proof } = source(account, secret);
    if (Object.hasOwn(readStore(to).entries, go)) return;
    return { from: display(from), to: display(shownTo), proof };
  } catch { /* Missing, unreadable, or non-isolated stores have only manual recovery. */ }
}

export async function copySignIn(account: Account, secret: Buffer, proof: unknown, stillSaved: () => boolean) {
  if (account.provider !== go || typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof)) return false;
  const { to } = storePaths(account);
  return withLock(to, () => {
    const current = source(account, secret);
    if (!stillSaved() || current.to !== to || !timingSafeEqual(Buffer.from(current.proof, 'hex'), Buffer.from(proof, 'hex'))) return false;
    const { raw, entries } = readStore(to);
    if (Object.hasOwn(entries, go)) return false;
    atomicJson(to, { ...entries, [go]: current.entry }, temporary => {
      chmodSync(temporary, 0o600);
      if (raw === undefined) linkSync(temporary, to);
      else {
        if (readStore(to).raw !== raw) throw new Error('OpenCode credential store changed');
        renameSync(temporary, to);
      }
    });
    return true;
  });
}

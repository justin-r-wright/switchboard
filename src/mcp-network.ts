import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

export type AddressClass = 'public' | 'private' | 'blocked';
export class McpNetworkError extends Error {
  constructor(readonly code: 'private_address' | 'unsafe_environment' | 'redirect' | 'timeout' | 'unreachable',
    readonly address?: AddressClass) { super(code); }
}

function subnets(v4: string[], v6: string[]) {
  const list = new BlockList();
  for (const [family, ranges] of [['ipv4', v4], ['ipv6', v6]] as const) {
    for (const range of ranges) {
      const [address, prefix] = range.split('/');
      list.addSubnet(address, Number(prefix), family);
    }
  }
  return list;
}

const blocked = subnets(['0.0.0.0/8', '169.254.0.0/16', '224.0.0.0/4', '240.0.0.0/4'],
  ['::/128', 'fe80::/10', 'ff00::/8', '2001::/32', '64:ff9b:1::/48']);
const privateAddresses = subnets(['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16',
  '100.64.0.0/10', '192.0.0.0/24', '198.18.0.0/15'], ['::1/128', 'fc00::/7']);
const embedded = subnets([], ['::ffff:0:0/96', '64:ff9b::/96', '2002::/16']);
const sixToFour = subnets([], ['2002::/16']);
const unbracket = (host: string) => host.replace(/^\[(.*)\]$/, '$1');

export function addressClass(ip: string): AddressClass {
  ip = unbracket(ip);
  const family = isIP(ip);
  if (!family || ip.includes('%')) return 'blocked';
  const kind = family === 4 ? 'ipv4' : 'ipv6';
  if (blocked.check(ip, kind)) return 'blocked';
  if (family === 6 && embedded.check(ip, kind)) {
    const canonical = unbracket(new URL(`https://[${ip}]/`).hostname);
    const [prefix, suffix] = canonical.split('::');
    const left = prefix ? prefix.split(':') : [];
    const right = suffix ? suffix.split(':') : [];
    const parts = suffix === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
    const at = sixToFour.check(ip, kind) ? 1 : 6;
    const words = parts.slice(at, at + 2).map(word => Number.parseInt(word, 16));
    return addressClass(words.flatMap(word => [word >> 8, word & 255]).join('.'));
  }
  return privateAddresses.check(ip, kind) ? 'private' : 'public';
}

export function literalAddress(host: string): AddressClass | undefined {
  if (host.toLowerCase().replace(/\.$/, '') === 'localhost') return 'private';
  return isIP(unbracket(host)) ? addressClass(host) : undefined;
}

export type NetworkDeps = {
  fetch?: typeof fetch;
  lookup?: (hostname: string, options: { all: true; verbatim: true }) => Promise<{ address: string }[]>;
};

export async function resolveAddress(input: string | URL, deps: NetworkDeps = {}, signal?: AbortSignal): Promise<AddressClass> {
  if (unsafeNetworkEnv(process.env)) throw new McpNetworkError('unsafe_environment');
  const host = unbracket(new URL(input).hostname);
  if (isIP(host)) return addressClass(host);
  const deadline = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
  let onAbort: () => void = () => {};
  try {
    deadline.throwIfAborted();
    const addresses = await Promise.race([
      deps.lookup ? deps.lookup(host, { all: true, verbatim: true }) : dnsLookup(host, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(deadline.reason);
        deadline.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
    if (!addresses.length) throw new McpNetworkError('unreachable');
    const classes = addresses.map(({ address }) => addressClass(address));
    if (classes.includes('blocked')) return 'blocked';
    if (classes.includes('private') || literalAddress(host) === 'private') return 'private';
    return 'public';
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    throw new McpNetworkError(deadline.aborted || (error instanceof Error && error.name === 'TimeoutError') ? 'timeout' : 'unreachable');
  } finally { deadline.removeEventListener('abort', onAbort); }
}

export function guardedFetch({ allowPrivate, redirect = 'manual' }: { allowPrivate: boolean; redirect?: 'manual' | 'error' },
  deps: NetworkDeps = {}): typeof fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : input;
    const target = endpointUrl(String(url), true);
    if (!target) throw new McpNetworkError('unreachable');
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const address = await resolveAddress(target, deps, signal);
    if (address === 'blocked' || (address === 'private' && !allowPrivate)) {
      throw new McpNetworkError('private_address', address);
    }
    // Manual exposes the status for classification without ever following Location.
    const response = await (deps.fetch ?? globalThis.fetch)(input, { ...init, redirect });
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {});
      throw new McpNetworkError('redirect');
    }
    return response;
  };
}

const tlsFlag = 'NODE_TLS_REJECT_UNAUTHORIZED';
const overrideFlags = [
  'NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS', 'NODE_USE_ENV_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'OPENSSL_CONF', 'HOSTALIASES', 'LOCALDOMAIN', 'RES_OPTIONS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy',
];
export const lockedNetworkEnv = {
  ...Object.fromEntries(overrideFlags.map(name => [name, ''])),
  [tlsFlag]: '1',
};

export function unsafeNetworkEnv(env: NodeJS.ProcessEnv): string | undefined {
  if (env[tlsFlag] && env[tlsFlag] !== '1') return tlsFlag;
  return overrideFlags.find(name => Boolean(env[name]));
}

export const loopbackHostname = (hostname: string) => ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);

export function endpointUrl(value: unknown, allowLoopback: boolean, noQuery = false): URL | undefined {
  if (typeof value !== 'string' || !value || value.length > 8192 || /[\x00-\x20\x7f\\]/.test(value)) return;
  try {
    const url = new URL(value);
    if (url.href.includes('#') || (noQuery && url.href.includes('?')) || url.username || url.password ||
        !/^https?:\/\/[^/]/i.test(value) || /^https?:\/\/[^/?#]*@/i.test(value)) return;
    if (url.protocol === 'https:' || (url.protocol === 'http:' && allowLoopback && loopbackHostname(url.hostname))) return url;
  } catch { /* malformed URL */ }
}

export const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// RFC 6749 A.12 and A.17 allow printable ASCII in opaque tokens.
// Exclude spaces so the token can be sent unchanged as a single Bearer credential.
export const validToken = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 16 * 1024 && !/[^\x21-\x7e]/.test(value);

export function validScope(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 1024) return false;
  const tokens = value.split(' ');
  return tokens.length <= 32 && tokens.every(token => /^[\x21\x23-\x5b\x5d-\x7e]+$/.test(token) && !/\s/.test(token));
}

export async function boundedJson(response: Response, limit: number): Promise<unknown> {
  if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    await response.body?.cancel();
    throw new Error('Expected JSON');
  }
  if (!response.body) throw new Error('Missing body');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('Response too large');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// Parse auth-params only within a Bearer challenge. Other schemes may share the header.
export function bearerChallenge(value: string | null): Map<string, string> | undefined {
  if (!value) return;
  const parts = value.match(/(?:[^",]|"(?:[^"\\]|\\.)*")+/g) ?? [];
  let result: Map<string, string> | undefined;
  for (const part of parts) {
    const segment = part.trim();
    const start = /^bearer(?:\s+|$)/i.exec(segment);
    if (start) {
      if (result) break;
      result = new Map();
    }
    if (!result) continue;
    const param = /^([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s"]+))$/.exec(start ? segment.slice(start[0].length) : segment);
    if (!param) {
      if (!start) break;
      continue;
    }
    result.set(param[1].toLowerCase(), param[2] === undefined ? param[3] : param[2].replace(/\\(.)/g, '$1'));
  }
  return result;
}

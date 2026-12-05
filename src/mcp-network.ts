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

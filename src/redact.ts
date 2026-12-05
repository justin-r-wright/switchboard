import type { McpServer } from './mcp.js';

export const redacted = '[redacted]';

export function displayText(value: string, max: number): string {
  return value.normalize('NFC').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/gu, ' ').trim().slice(0, max);
}

const minimumSecretLength = 8;
const streamTailLimit = 2048;

const dqValue = '"(?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])*(?:"|\\\\?(?=\\r|\\n|$))';
const sqValue = "'(?:\\\\[^\\r\\n]|[^'\\\\\\r\\n])*(?:'|\\\\?(?=\\r|\\n|$))";
const dqClosed = '"(?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])*"';
const sqClosed = "'(?:\\\\[^\\r\\n]|[^'\\\\\\r\\n])*'";

const privateKeyPatternSource = '-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)';
const authHeaderPatternSource = '(\\b(?:proxy-)?authorization["\']?[ \\t]*[:=][ \\t]*["\']?)(?:Bearer|Basic)[ \\t]+[a-z0-9._~+/=-]+';
const urlCredentialPatternSource = '(\\b[a-z][\\w+.-]*:\\/\\/)[^/\\s:@]+:[^/\\s@]+@';
const cookiePatternSource = [
  "('(?:set-)?cookie[ \\t]*:[ \\t]*)(?:\\\\[^\\r\\n]|[^'\\\\\\r\\n])+",
  '("(?:set-)?cookie[ \\t]*:[ \\t]*)(?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])+',
  `(\\b(?:set-)?cookie["'][ \\t]*:[ \\t]*)(?:${dqValue}|${sqValue}|\\[[ \\t]*(?:${dqValue}(?:[ \\t]*,[ \\t]*${dqValue})*|${sqValue}(?:[ \\t]*,[ \\t]*${sqValue})*)(?:[ \\t]*\\]|(?:[ \\t]*,[ \\t]*)?(?=\\r|\\n|$)))`,
  `(\\b(?:set-)?cookie[ \\t]*:[ \\t]*)(?:(?:${dqClosed}|${sqClosed})(?=[ \\t]*[,}\\]])|[^\\r\\n]+)`,
].join('|');
const keyValuePatternSource = `\\b((?:[\\w-]*[-_]?)?(?:token|password|passwd|secret|api[-_]?key|access[-_]?key(?:[-_]?id)?|credentials?|cookie|authorization)(?:["'])?[ \\t]*[:=][ \\t]*)(?:${dqValue}|${sqValue}|[^\\s,;}"']+)`;
const cliFlagPatternSource = `(--(?:token|password|secret|api-key)[ \\t]+)(?:${dqValue}|${sqValue}|\\S+)`;
const tokenPrefixPatternSource = '\\b(?:(?:sk-|sk_live_|rk_live_|oc_sk_|gh[pousr]_|github_pat_|mat_|xox[baprs]-|AIza)[a-z0-9_-]{8,}|npm_(?!(?:config|package|lifecycle)_|(?:execpath|node_execpath)\\b)[a-z0-9_-]{8,}|glpat-[a-z0-9_-]{8,}(?:\\.[a-z0-9_-]+)*|eyJ[\\w-]+\\.[\\w-]+\\.[\\w-]+)';

const intakeTokenPattern = new RegExp(tokenPrefixPatternSource +
  '|\\b(?:pypi-|hf_|SG\\.|whsec_)[a-z0-9_-]{8,}|\\b(?:AKIA[0-9A-Z]{16}|bearer\\s+\\S{8,}|eyJ[\\w-]+\\.[\\w-]+)', 'i');

export function looksLikeSecret(text: string): boolean {
  if (text.search(privateKeyBeginPattern) !== -1 || intakeTokenPattern.test(text)) return true;
  for (const match of text.matchAll(/[A-Za-z0-9_-]{32,}/g)) {
    const before = text.slice(Math.max(0, match.index - 7), match.index);
    if (/sha(?:256|512):$/i.test(before) && /^[a-f0-9]+$/i.test(match[0])) continue;
    if (/[a-z]/i.test(match[0]) && /\d/.test(match[0])) return true;
  }
  return false;
}

const privateKeyPattern = new RegExp(privateKeyPatternSource, 'g');
const authHeaderPattern = new RegExp(authHeaderPatternSource, 'gi');
const urlCredentialPattern = new RegExp(urlCredentialPatternSource, 'gi');
const cookiePattern = new RegExp(cookiePatternSource, 'gi');
const keyValuePattern = new RegExp(keyValuePatternSource, 'gi');
const cliFlagPattern = new RegExp(cliFlagPatternSource, 'gi');
const tokenPrefixPattern = new RegExp(tokenPrefixPatternSource, 'gi');

const privateKeyBeginPattern = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const privateKeyEndPattern = /-----END [A-Z ]*PRIVATE KEY-----/g;

type StreamCarry =
  | { kind: 'none' }
  | { kind: 'line' }
  | { kind: 'quote'; quote: '"' | "'"; keepClose: boolean; escaped: boolean }
  | { kind: 'privateKey' };

function hasTrailingOddBackslashes(value: string): boolean {
  let count = 0;
  for (let i = value.length - 1; i >= 0 && value[i] === '\\'; i--) count++;
  return count % 2 === 1;
}

function isClosedQuotedValue(value: string, quote: '"' | "'"): boolean {
  return value.length >= 2 && value.startsWith(quote) && value.endsWith(quote) && !hasTrailingOddBackslashes(value.slice(0, -1));
}

function findUnclosedPrivateKey(slice: string): boolean {
  privateKeyBeginPattern.lastIndex = 0;
  let lastBeginEnd = -1;
  let beginMatch: RegExpExecArray | null;
  while ((beginMatch = privateKeyBeginPattern.exec(slice)) !== null) {
    lastBeginEnd = beginMatch.index + beginMatch[0].length;
  }
  if (lastBeginEnd === -1) return false;
  privateKeyEndPattern.lastIndex = lastBeginEnd;
  return !privateKeyEndPattern.test(slice);
}

function consumeCarry(slice: string, carry: StreamCarry): { prefix: string; rest: string; carry: StreamCarry } {
  if (carry.kind === 'none') return { prefix: '', rest: slice, carry };
  if (carry.kind === 'privateKey') {
    privateKeyEndPattern.lastIndex = 0;
    const endMatch = privateKeyEndPattern.exec(slice);
    if (!endMatch) return { prefix: '', rest: '', carry };
    return { prefix: '', rest: slice.slice(endMatch.index + endMatch[0].length), carry: { kind: 'none' } };
  }
  if (carry.kind === 'line') {
    const newline = slice.search(/[\r\n]/);
    if (newline === -1) return { prefix: '', rest: '', carry };
    return { prefix: '', rest: slice.slice(newline), carry: { kind: 'none' } };
  }
  let escaped = carry.escaped;
  for (let i = 0; i < slice.length; i++) {
    const ch = slice[i];
    if (ch === '\r' || ch === '\n') {
      return { prefix: '', rest: slice.slice(i), carry: { kind: 'none' } };
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === carry.quote) {
      return {
        prefix: carry.keepClose ? ch : '',
        rest: slice.slice(i + 1),
        carry: { kind: 'none' },
      };
    }
  }
  return { prefix: '', rest: '', carry: { ...carry, escaped } };
}

function detectOpenCarry(slice: string): StreamCarry {
  if (findUnclosedPrivateKey(slice)) return { kind: 'privateKey' };
  if (slice.endsWith('\n') || slice.endsWith('\r')) return { kind: 'none' };

  const lastLine = slice.slice(Math.max(slice.lastIndexOf('\n'), slice.lastIndexOf('\r')) + 1);
  const candidates: Array<{ index: number; carry: StreamCarry }> = [];

  const cookie = new RegExp(cookiePatternSource, 'gi');
  let match: RegExpExecArray | null;
  while ((match = cookie.exec(lastLine)) !== null) {
    if (match.index + match[0].length !== lastLine.length) continue;
    if (match[1] !== undefined) {
      candidates.push({
        index: match.index,
        carry: { kind: 'quote', quote: "'", keepClose: true, escaped: hasTrailingOddBackslashes(match[0]) },
      });
    } else if (match[2] !== undefined) {
      candidates.push({
        index: match.index,
        carry: { kind: 'quote', quote: '"', keepClose: true, escaped: hasTrailingOddBackslashes(match[0]) },
      });
    } else if (match[3] !== undefined) {
      const value = match[0].slice(match[3].length);
      if (value.startsWith('"') && !isClosedQuotedValue(value, '"')) {
        candidates.push({
          index: match.index,
          carry: { kind: 'quote', quote: '"', keepClose: false, escaped: hasTrailingOddBackslashes(value) },
        });
      } else if (value.startsWith("'") && !isClosedQuotedValue(value, "'")) {
        candidates.push({
          index: match.index,
          carry: { kind: 'quote', quote: "'", keepClose: false, escaped: hasTrailingOddBackslashes(value) },
        });
      } else if (value.startsWith('[') && !value.endsWith(']')) {
        candidates.push({ index: match.index, carry: { kind: 'line' } });
      }
    } else if (match[4] !== undefined) {
      candidates.push({ index: match.index, carry: { kind: 'line' } });
    }
  }

  for (const source of [keyValuePatternSource, cliFlagPatternSource]) {
    const pattern = new RegExp(source, 'gi');
    while ((match = pattern.exec(lastLine)) !== null) {
      if (match.index + match[0].length !== lastLine.length) continue;
      const value = match[0].slice(match[1].length);
      if (value.startsWith('"') && !isClosedQuotedValue(value, '"')) {
        candidates.push({
          index: match.index,
          carry: { kind: 'quote', quote: '"', keepClose: false, escaped: hasTrailingOddBackslashes(value) },
        });
      } else if (value.startsWith("'") && !isClosedQuotedValue(value, "'")) {
        candidates.push({
          index: match.index,
          carry: { kind: 'quote', quote: "'", keepClose: false, escaped: hasTrailingOddBackslashes(value) },
        });
      }
    }
  }

  candidates.sort((a, b) => a.index - b.index);
  return candidates[0]?.carry ?? { kind: 'none' };
}

export function redact(value: string): string {
  return value
    .replace(privateKeyPattern, redacted)
    .replace(authHeaderPattern, '$1' + redacted)
    .replace(urlCredentialPattern, '$1' + redacted + '@')
    .replace(
      cookiePattern,
      (_match, sq: string | undefined, dq: string | undefined, qk: string | undefined, bare: string | undefined) =>
        (sq ?? dq ?? qk ?? bare ?? '') + redacted,
    )
    .replace(keyValuePattern, '$1' + redacted)
    .replace(cliFlagPattern, '$1' + redacted)
    .replace(tokenPrefixPattern, redacted);
}

export function omitPrompt(value: string, prompt: string): string {
  if (!prompt) return value;
  const marker = '[prompt omitted]';
  const escaped = JSON.stringify(prompt).slice(1, -1);
  return escaped === prompt ? value.replaceAll(prompt, marker)
    : value.replaceAll(escaped, marker).replaceAll(prompt, marker);
}

export function redactEnvSecrets(value: string, marker = redacted): string {
  const secrets = Object.entries(process.env)
    .filter(([key, secret]) => /TOKEN|SECRET|PASSWORD|API_KEY|_KEY$/.test(key) && (secret?.length ?? 0) >= minimumSecretLength)
    .map(([, secret]) => secret!)
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    const escaped = JSON.stringify(secret).slice(1, -1);
    value = value.replaceAll(escaped, marker);
    if (escaped !== secret) value = value.replaceAll(secret, marker);
  }
  return value;
}

export function mcpRedactor(servers: readonly McpServer[] = [], classServers: readonly McpServer[] = []): (value: string) => string {
  const literals = new Set<string>();
  function collect(secret: string) {
    if (!secret) return;
    literals.add(secret);
    literals.add(JSON.stringify(secret).slice(1, -1));
  }
  for (const server of [...servers, ...classServers]) {
    const values = server.type === 'http' ? server.headers : server.env;
    for (const value of Object.values(values)) {
      collect(value);
      const authToken = /^(?:Bearer|Basic)\s+(\S+)$/i.exec(value)?.[1];
      if (authToken) collect(authToken);
    }
    if (server.type === 'http') {
      collect(server.url);
    } else {
      for (const arg of server.args) {
        if (arg.length >= minimumSecretLength && !/^--?[A-Za-z][\w-]*$/.test(arg)) collect(arg);
        const value = /^--[\w-]+=([\s\S]*)$/.exec(arg)?.[1];
        if (value && value.length >= minimumSecretLength) collect(value);
      }
    }
  }
  for (const server of classServers) {
    if (server.type !== 'stdio') continue;
    for (const value of [server.command, server.cwd, ...server.args]) {
      if (value) collect(value);
    }
  }
  if (!literals.size) return redact;
  const byLength = [...literals].sort((a, b) => b.length - a.length).map(secret =>
    // Match numeric values as whole numbers so longer numbers survive.
    /^\d+$/.test(secret) ? new RegExp(`(?<!\\d)${secret}(?!\\d)`, 'g') : secret);
  return value => redact(byLength.reduce<string>((text, secret) => text.replaceAll(secret, redacted), value));
}

export function createStreamRedactor(): { push(chunk: string): string; flush(): string } {
  let buffer = '';
  let carry: StreamCarry = { kind: 'none' };

  function processSlice(slice: string, isFlush: boolean): string {
    const consumed = consumeCarry(slice, carry);
    carry = consumed.carry;
    if (!consumed.rest) {
      if (isFlush) carry = { kind: 'none' };
      return consumed.prefix;
    }
    const output = consumed.prefix + redact(consumed.rest);
    carry = isFlush ? { kind: 'none' } : detectOpenCarry(consumed.rest);
    return output;
  }

  return {
    push(chunk: string): string {
      if (chunk) buffer += chunk;
      let cut = buffer.lastIndexOf('\n') + 1;
      if (buffer.length - cut > streamTailLimit) {
        for (let i = buffer.length - 1; i >= cut; i--) {
          if (/\s/.test(buffer[i])) {
            const prefix = buffer.slice(cut, i);
            if (/(?:[:=]|--(?:token|password|secret|api-key)|\b(?:bearer|basic))[ \t]*$/i.test(prefix)) continue;
            cut = i + 1;
            break;
          }
        }
      }
      if (cut === 0) return '';
      const ready = buffer.slice(0, cut);
      buffer = buffer.slice(cut);
      return processSlice(ready, false);
    },
    flush(): string {
      if (!buffer) {
        carry = { kind: 'none' };
        return '';
      }
      const ready = buffer;
      buffer = '';
      return processSlice(ready, true);
    },
  };
}

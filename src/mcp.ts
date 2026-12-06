import { isAbsolute } from 'node:path';
import { object } from './config.js';

type StdioServer = {
  type: 'stdio';
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
};
type HttpServer = { type: 'http'; name: string; url: string; headers: Record<string, string> };
export type McpServer = StdioServer | HttpServer;
export type McpConfig = { mcpServers: Record<string, unknown> };

function invalid(): never {
  throw new Error('Invalid mcpServers: expected unique, valid stdio or HTTP server definitions');
}

const safeString = (value: unknown): value is string => typeof value === 'string' && !value.includes('\0');
const reservedKey = /^(?:__proto__|constructor|prototype)$/i;
const serverName = /^[a-z\d_-]+$/i;
const headerName = /^[!#$%&'*+.^_`|~\w-]+$/;
const envName = /^[^=\0]+$/;

function stringEntries(pairs: [unknown, unknown][], namePattern: RegExp, headerLimit?: number): Record<string, string> | undefined {
  const entries: [string, string][] = [];
  const seen = new Set<string>();
  for (const [name, value] of pairs) {
    if (typeof name !== 'string' || !namePattern.test(name) || reservedKey.test(name) || !safeString(value) ||
        (headerLimit !== undefined && (/[\r\n]/.test(value) || value.length > headerLimit))) return;
    const key = headerLimit === undefined ? name : name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    entries.push([name, value]);
  }
  return Object.fromEntries(entries);
}

function entries(value: unknown, namePattern: RegExp, headerLimit?: number): Record<string, string> {
  if (value === undefined) return {};
  if (!Array.isArray(value)) invalid();
  const result = stringEntries(value.map(raw => {
    const { name, value } = object(raw);
    return [name, value];
  }), namePattern, headerLimit);
  return result ?? invalid();
}

export function parseMcpServers(value: unknown): McpServer[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid();
  const names = new Set<string>();
  return value.map(raw => {
    const { type, name, command, args, env, cwd, url, headers } = object(raw);
    if (typeof name !== 'string' || !serverName.test(name) || reservedKey.test(name) || names.has(name)) invalid();
    names.add(name);
    if (type === 'http') {
      if (!safeString(url) || !/^https?:\/\//i.test(url) || !URL.canParse(url)) invalid();
      return { type, name, url, headers: entries(headers, headerName, Infinity) };
    }
    if ((type !== undefined && type !== 'stdio') || !safeString(command) || !command ||
        (args !== undefined && (!Array.isArray(args) || !args.every(safeString))) ||
        (cwd !== undefined && (!safeString(cwd) || !isAbsolute(cwd)))) invalid();
    return { type: 'stdio', name, command, args: args ?? [], env: entries(env, envName), cwd };
  });
}

function configEntries(value: unknown, namePattern: RegExp, headerLimit?: number) {
  if (value === undefined) return {};
  const record = object(value);
  if (record !== value) return;
  return stringEntries(Object.entries(record), namePattern, headerLimit);
}

function claudeConfigServer(name: string, raw: unknown): McpServer | undefined {
  if (!serverName.test(name) || reservedKey.test(name)) return;
  const entry = object(raw);
  if (Object.hasOwn(entry, 'headersHelper') || Object.hasOwn(entry, 'oauth')) return;
  const { type, url, headers, command, args, env } = entry;
  if (type === 'http') {
    const values = configEntries(headers, headerName, 8192);
    if (typeof url === 'string' && URL.canParse(url) && values) return { type, name, url, headers: values };
  } else if ((type === undefined || type === 'stdio') && safeString(command) && command &&
      (args === undefined || (Array.isArray(args) && args.every(safeString)))) {
    const values = configEntries(env, envName);
    if (values) return { type: 'stdio', name, command, args: args ?? [], env: values };
  }
}

export function claudeConfigServers(config: McpConfig): { servers: McpServer[]; skipped: string[] } {
  const servers: McpServer[] = [];
  const skipped: string[] = [];
  for (const [name, raw] of Object.entries(config.mcpServers)) {
    const server = claudeConfigServer(name, raw);
    if (server) servers.push(server);
    else skipped.push(name);
  }
  return { servers, skipped };
}

// Claude and OpenCode v1 lack a stdio cwd field. The fixed shell program
// treats the host's command and arguments as positional data.
export function stdioCommand({ cwd, command, args }: Pick<StdioServer, 'cwd' | 'command' | 'args'>): [string, ...string[]] {
  return cwd === undefined ? [command, ...args]
    : ['/bin/sh', '-c', 'cd "$1" && shift && exec "$@"', 'switchboard-mcp', cwd, command, ...args];
}

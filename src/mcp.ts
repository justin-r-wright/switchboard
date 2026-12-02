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

function invalid(): never {
  throw new Error('Invalid mcpServers: expected unique, valid stdio or HTTP server definitions');
}

const safeString = (value: unknown): value is string => typeof value === 'string' && !value.includes('\0');
const reservedKey = /^(?:__proto__|constructor|prototype)$/i;

function entries(value: unknown, validName: RegExp, headers = false): Record<string, string> {
  if (value === undefined) return {};
  if (!Array.isArray(value)) invalid();
  const seen = new Set<string>();
  return Object.fromEntries(value.map(raw => {
    const { name, value } = object(raw);
    if (typeof name !== 'string' || !validName.test(name) || reservedKey.test(name) || !safeString(value) ||
        (headers && /[\r\n]/.test(value))) invalid();
    const key = headers ? name.toLowerCase() : name;
    if (seen.has(key)) invalid();
    seen.add(key);
    return [name, value];
  }));
}

export function parseMcpServers(value: unknown): McpServer[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid();
  const names = new Set<string>();
  return value.map(raw => {
    const { type, name, command, args, env, cwd, url, headers } = object(raw);
    if (typeof name !== 'string' || !/^[a-z\d_-]+$/i.test(name) || reservedKey.test(name) || names.has(name)) invalid();
    names.add(name);
    if (type === 'http') {
      if (!safeString(url) || !/^https?:\/\//i.test(url) || !URL.canParse(url)) invalid();
      return { type, name, url, headers: entries(headers, /^[!#$%&'*+.^_`|~\w-]+$/, true) };
    }
    if ((type !== undefined && type !== 'stdio') || !safeString(command) || !command ||
        (args !== undefined && (!Array.isArray(args) || !args.every(safeString))) ||
        (cwd !== undefined && (!safeString(cwd) || !isAbsolute(cwd)))) invalid();
    return { type: 'stdio', name, command, args: args ?? [], env: entries(env, /^[^=\0]+$/), cwd };
  });
}

// Claude and OpenCode v1 lack a stdio cwd field. The fixed shell program
// treats the host's command and arguments as positional data.
export function stdioCommand({ cwd, command, args }: Pick<StdioServer, 'cwd' | 'command' | 'args'>): [string, ...string[]] {
  return cwd === undefined ? [command, ...args]
    : ['/bin/sh', '-c', 'cd "$1" && shift && exec "$@"', 'switchboard-mcp', cwd, command, ...args];
}

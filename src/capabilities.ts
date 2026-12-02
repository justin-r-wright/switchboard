import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { absoluteAccount, object } from './config.js';
import type { Account, Provider } from './types.js';

const serversByCapability = {
  browser: [
    'playwright', 'puppeteer', 'chrome', 'chrome-devtools', 'browser-use',
    'computer-use', 'cua-driver', 'ego-browser',
  ],
};

const sources = {
  codex: { name: 'Codex config', files: ['config.toml'] },
  claude: { name: 'Claude settings', files: ['settings.json', '.claude.json'] },
  'opencode-go': { name: 'OpenCode config', files: ['config/opencode/opencode.json', 'config/opencode/opencode.jsonc'] },
  agy: { name: 'Antigravity config', files: ['.gemini/config/mcp_config.json'] },
} satisfies Record<Provider, { name: string; files: string[] }>;

export type CapabilityDetection = {
  source: string;
  detected: { name: string; servers: string[] }[];
  unreadable: boolean;
};

const maxConfigBytes = 8 * 1024 * 1024;

function readConfigText(file: string): string {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maxConfigBytes) throw new Error('Provider config is not a supported file');
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (!count) return buffer.toString('utf8', 0, offset);
      offset += count;
    }
    throw new Error('Provider config changed while reading');
  } finally {
    closeSync(fd);
  }
}

function codexServers(text: string): Map<string, boolean> {
  // Only inspect MCP table headers and enabled flags. Mask multiline strings
  // before scanning so instructions and comments cannot look like tables.
  const structure = text.replace(/"""[\s\S]*?(?<!\\)"""+|'''[\s\S]*?'''+|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*/g,
    token => token.startsWith('#') ? '' : token.startsWith('"""') || token.startsWith("'''") ? '""' : token);
  const configured = new Map<string, boolean>();
  let server: string | undefined;
  for (const line of structure.split(/\r?\n/)) {
    const header = line.trim();
    if (header.startsWith('[')) {
      const match = /^\[\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:"([\w-]+)"|'([\w-]+)'|([\w-]+))\s*\]$/.exec(header);
      server = match && (match[1] ?? match[2] ?? match[3]) || undefined;
      if (server) configured.set(server, true);
    } else if (server && /^(?:enabled|"enabled"|'enabled')\s*=\s*false$/.test(header)) {
      configured.set(server, false);
    }
  }
  return configured;
}

function jsonServers(text: string, provider: Provider, jsonc: boolean) {
  const json = jsonc ? text
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, token => token.startsWith('/') ? ' ' : token)
    .replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, token => token === ',' ? '' : token) : text;
  const config: unknown = JSON.parse(json.replace(/^\uFEFF/, ''));
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Expected a provider config object');
  const servers = object(object(config)[provider === 'opencode-go' ? 'mcp' : 'mcpServers']);
  return Object.entries(servers).filter(([, entry]) => entry && typeof entry === 'object' && !Array.isArray(entry))
    .map(([name, entry]) => [name, object(entry).enabled !== false] as const);
}

export function detectCapabilities(configured: Account): CapabilityDetection {
  const { provider, home } = absoluteAccount(configured);
  const { name: source, files } = sources[provider];
  const servers = new Map<string, boolean>();
  let unreadable = false;
  for (const file of files) {
    try {
      const text = readConfigText(join(home, file));
      const entries = provider === 'codex' ? codexServers(text) : jsonServers(text, provider, file.endsWith('.jsonc'));
      for (const [name, enabled] of entries) servers.set(name, enabled);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unreadable = true;
    }
  }
  const detected = Object.entries(serversByCapability).flatMap(([name, aliases]) => {
    const evidence = aliases.filter(alias => servers.get(alias));
    return evidence.length ? [{ name, servers: evidence }] : [];
  });
  return { source, detected, unreadable };
}

export function effectiveCapabilities(account: Account, { detected }: CapabilityDetection): Set<string> {
  const disabled = new Set(account.disabledCapabilities);
  return new Set([...detected.map(item => item.name), ...(account.provides ?? [])].filter(name => !disabled.has(name)));
}

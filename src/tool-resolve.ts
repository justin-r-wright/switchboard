import { execFile } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { defaultBins, gitLookupEnv } from './adapters/process.js';
import { absoluteAccount, object, settingsSnapshot } from './config.js';
import { childPath, resolveExecutable } from './executables.js';
import { canonicalUrl, readMcpAuthIndex } from './mcp-auth.js';
import { keyHint, type KeyHint } from './mcp-keys.js';
import { boundedJson, guardedFetch, literalAddress, record, type NetworkDeps } from './mcp-network.js';
import { claudeConfigServers } from './mcp.js';
import { displayText, looksLikeSecret } from './redact.js';
import { safeSourceLabel } from './tool-agent-view.js';
import type { ToolAddCandidate, ToolAddSource } from './tool-adds.js';
import { packageSpec } from './tool-runners.js';
import type { Account, Config } from './types.js';

export type ResolvedTool = {
  candidate?: ToolAddCandidate; source: ToolAddSource;
  keyHint?: KeyHint; needsEnv?: true; unsupported?: true;
};
export type HostTool = ResolvedTool & { name: string };
type HostConfigs = { candidates: HostTool[]; diagnostics: string[] };
export type ToolResolveDeps = NetworkDeps & {
  config?: Config;
  hostConfigs?: () => Promise<HostConfigs>;
  signal?: AbortSignal;
};

const mib = 1024 ** 2;
const exec = promisify(execFile);
const normalize = (name: string) => name.toLowerCase().replace(/[\s_.-]/g, '').replace(/(?:mcp|server)$/, '');
const slug = (name: string) => name.toLowerCase().replace(/[^a-z\d_-]/g, '-').slice(0, 64);
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const template = (value: unknown) => typeof value === 'string' && value.includes('${');
const string = (value: unknown): value is string => typeof value === 'string';
const hostSource = (label: string, fallback = label, publisher?: string): ToolAddSource => ({
  kind: 'host-config', label: safeSourceLabel(label) ? label : fallback, publisher,
});
const registryEndpoint = 'https://registry.modelcontextprotocol.io/v0.1/servers';
const registryMeta = 'io.modelcontextprotocol.registry/official';
const commonSchemes = new Map([['bearer', 'Bearer'], ['basic', 'Basic'], ['token', 'Token']]);

function safeHint(header: unknown, scheme: string | null): KeyHint | undefined {
  if (typeof header !== 'string' || looksLikeSecret(header) || !keyHint(header, scheme)) return;
  return { header, scheme };
}

function http(name: string, raw: unknown, source: ToolAddSource, hint?: KeyHint): ResolvedTool {
  const url = typeof raw === 'string' && !looksLikeSecret(raw) ? canonicalUrl(raw) : undefined;
  if (!url || looksLikeSecret(url)) return { source, unsupported: true };
  return { source, candidate: { type: 'http', name: slug(name), url }, keyHint: hint };
}

function hostHttp(name: string, raw: unknown, source: ToolAddSource, headers: unknown, dynamic = false): HostTool {
  const pairs = Object.entries(object(headers));
  if (dynamic || template(raw) || pairs.length > 1 || (headers != null && !record(headers))) {
    return { name, source, needsEnv: true };
  }
  const [header, value] = pairs[0] ?? [];
  const scheme = typeof value === 'string' ? commonSchemes.get(value.trimStart().split(/\s/, 1)[0].toLowerCase()) ?? null : null;
  const hint = safeHint(header, scheme);
  if (pairs.length && !hint) return { name, source, needsEnv: true };
  return { name, ...http(name, raw, source, hint) };
}

function hostCommand(name: string, command: unknown, args: unknown, cwd: unknown,
  source: ToolAddSource, environment: boolean): HostTool {
  const argv = array(args);
  const parts = [command, ...argv, cwd];
  if (environment || parts.some(template)) return { name, source, needsEnv: true };
  if (typeof command !== 'string' || !command || args != null && !Array.isArray(args) || !argv.every(string) ||
      cwd != null && typeof cwd !== 'string' || parts.some(part => typeof part === 'string' && looksLikeSecret(part))) {
    return { name, source, unsupported: true };
  }
  return { name, source, candidate: { type: 'stdio', name: slug(name), command, args: argv, cwd: cwd ?? undefined } };
}

function claudeServers(servers: Record<string, unknown>, source: ToolAddSource): HostTool[] {
  const parsed = new Map(claudeConfigServers({ mcpServers: servers }).servers.map(server => [server.name, server]));
  return Object.entries(servers).flatMap(([name, raw]) => {
    if (!record(raw)) return [];
    const server = parsed.get(name);
    if (raw.type === 'http') {
      const configHeader = Object.hasOwn(raw, 'headersHelper') || Object.hasOwn(raw, 'oauth');
      const tool = hostHttp(name, raw.url, source, raw.headers, configHeader);
      return [server?.type === 'http' || tool.needsEnv ? tool : { name, source, unsupported: true }];
    }
    if (raw.type === undefined || raw.type === 'stdio') {
      const local = server?.type === 'stdio' ? server : raw;
      const tool = hostCommand(name, local.command, local.args, raw.cwd, source,
        Object.hasOwn(raw, 'env') || Object.hasOwn(raw, 'environment'));
      return [server?.type === 'stdio' || tool.needsEnv ? tool : { name, source, unsupported: true }];
    }
    return [{ name, source, unsupported: true }];
  });
}

function inside(root: string, target: string) {
  const path = relative(root, target);
  return path !== '' && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

function containedPath(root: string, path: string) {
  const target = realpathSync.native(path);
  if (!inside(root, target)) throw new Error('Path outside plugin directory');
  return target;
}

async function codexServers(account: Account, signal?: AbortSignal): Promise<HostTool[]> {
  const { home, bin, id } = absoluteAccount(account);
  const checkout = process.cwd();
  const executable = resolveExecutable(bin ?? defaultBins.codex, bin?.includes('/') ? undefined : checkout);
  if (!executable) throw new Error('Codex executable unavailable');
  const env = gitLookupEnv();
  const { stdout } = await exec(executable, ['mcp', 'list', '--json'], {
    cwd: homedir(), env: { ...env, PATH: childPath(env.PATH, checkout), CODEX_HOME: home },
    timeout: 10_000, maxBuffer: mib, killSignal: 'SIGKILL', signal,
  });
  const entries: unknown = JSON.parse(stdout);
  if (!Array.isArray(entries)) throw new Error('Expected Codex MCP list');
  const source = hostSource(`Codex (${id})`, 'Codex');
  return entries.flatMap((entry): HostTool[] => {
    if (!record(entry) || typeof entry.name !== 'string' || !record(entry.transport)) {
      throw new Error('Invalid Codex MCP list');
    }
    const { name, transport } = entry;
    if (transport.type === 'streamable_http') {
      return [hostHttp(name, transport.url, source, transport.http_headers,
        transport.bearer_token_env_var != null || transport.env_http_headers != null ||
        transport.http_headers_helper != null || array(transport.http_headers_helper_env_vars).length > 0)];
    }
    if (transport.type === 'stdio') {
      return [hostCommand(name, transport.command, transport.args, transport.cwd, source,
        transport.env != null || transport.environment != null || array(transport.env_vars).length > 0)];
    }
    return [{ name, source, unsupported: true }];
  });
}

export async function readHostToolConfigs(config: Config, signal?: AbortSignal): Promise<HostConfigs> {
  const diagnostics = new Set<string>();
  const candidates: HostTool[] = [];
  let remaining = 8 * mib;
  let budgetExceeded = false;
  let pluginsRead = 0;

  function read(path: string, label: string, root?: string): Record<string, unknown> | undefined {
    if (budgetExceeded) return;
    try {
      const file = root ? containedPath(root, path) : path;
      const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        const info = fstatSync(fd);
        if (!info.isFile() || info.size > mib) throw new Error('Invalid host config file');
        if (info.size > remaining) {
          budgetExceeded = true;
          diagnostics.add('Stopped reading host configs: 8 MiB limit');
          return;
        }
        const data = Buffer.alloc(info.size);
        let offset = 0;
        while (offset < data.length) {
          const count = readSync(fd, data, offset, data.length - offset, null);
          if (!count) break;
          offset += count;
          remaining -= count;
        }
        if (offset !== info.size || fstatSync(fd).size !== info.size) throw new Error('Host config changed while reading');
        const parsed: unknown = JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''));
        if (!record(parsed)) throw new Error('Invalid host config JSON');
        return parsed;
      } finally { closeSync(fd); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') diagnostics.add(`Skipped ${label}: could not read its config`);
    }
  }

  function readPlugins(home: string) {
    const path = join(home, 'plugins');
    let root: string;
    try { root = realpathSync.native(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') diagnostics.add('Skipped Claude Code plugins: could not read their directory');
      return;
    }
    const installed = read(join(root, 'installed_plugins.json'), 'Claude Code plugin index', root);
    for (const [name, installs] of Object.entries(object(installed?.plugins))) {
      for (const install of array(installs)) {
        if (budgetExceeded) return;
        if (pluginsRead === 200) {
          diagnostics.add('Stopped reading Claude Code plugins: 200 entry limit');
          return;
        }
        pluginsRead++;
        if (!record(install) || typeof install.installPath !== 'string' || !isAbsolute(install.installPath)) continue;
        let folder: string;
        try { folder = containedPath(root, install.installPath); }
        catch {
          diagnostics.add('Skipped Claude Code plugin: install path is unavailable or outside the plugins directory');
          continue;
        }
        const index = read(join(folder, '.mcp.json'), 'Claude Code plugin MCP file', folder);
        const manifest = index ? undefined : read(join(folder, '.claude-plugin', 'plugin.json'), 'Claude Code plugin manifest', folder);
        const configured = index ? index.mcpServers ?? index : manifest?.mcpServers;
        const servers = typeof configured === 'string' && !isAbsolute(configured)
          ? read(join(folder, configured), 'Claude Code plugin MCP file', folder) : configured;
        const source = hostSource(`Claude Code plugin ${name}`, 'Claude Code plugin', name.split('@')[1]);
        for (const server of claudeServers(object(object(servers).mcpServers ?? servers), source)) candidates.push(server);
      }
    }
  }

  for (const account of config.accounts.filter(account => account.provider === 'claude')) {
    if (budgetExceeded) break;
    const { home, id } = absoluteAccount(account);
    const source = hostSource(`Claude Code (${id})`, 'Claude Code');
    const settings = read(join(home, '.claude.json'), 'Claude Code');
    for (const server of claudeServers(object(settings?.mcpServers), source)) candidates.push(server);
    if (!budgetExceeded) readPlugins(home);
  }

  const openCode = read(join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode', 'opencode.json'), 'OpenCode');
  const openCodeSource = hostSource('OpenCode');
  for (const [name, value] of Object.entries(object(openCode?.mcp))) {
    if (!record(value)) continue;
    if (value.type === 'remote') candidates.push(hostHttp(name, value.url, openCodeSource, value.headers));
    else if (value.type === 'local') {
      const [command, ...args] = array(value.command);
      candidates.push(hostCommand(name, command, args, value.cwd, openCodeSource,
        Object.hasOwn(value, 'env') || Object.hasOwn(value, 'environment')));
    }
  }

  const codexAccounts = config.accounts.filter(account => account.provider === 'codex');
  for (const account of codexAccounts) {
    signal?.throwIfAborted();
    try {
      for (const server of await codexServers(account, signal)) candidates.push(server);
    }
    catch {
      signal?.throwIfAborted();
      diagnostics.add('Skipped Codex: could not read its MCP list');
    }
  }
  return { candidates, diagnostics: [...diagnostics] };
}

export function registryRemoteUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.includes('{') || !canonicalUrl(raw)) return false;
  const url = new URL(raw);
  const dnsName = url.hostname.replace(/\.$/, '');
  return url.protocol === 'https:' && literalAddress(url.hostname) === undefined && dnsName.length <= 253 &&
    dnsName.split('.').every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label));
}

function registryRemote(name: string, remote: Record<string, unknown>, source: ToolAddSource): ResolvedTool {
  if (!registryRemoteUrl(remote.url)) return { source, unsupported: true };
  const result = http(name, remote.url, source);
  const headers = array(remote.headers).filter(record);
  const needed = headers.filter(header => header.isSecret === true || header.isRequired === true);
  if (needed.length > 1) return { source, needsEnv: true };
  if (needed.length === 1 && needed[0].isSecret === true) {
    const hint = safeHint(needed[0].name, null);
    return hint ? { ...result, keyHint: hint } : { source, needsEnv: true };
  }
  return result;
}

function registryPackage(name: string, pkg: Record<string, unknown>, source: ToolAddSource): ResolvedTool[] {
  const { registryType, identifier, version, registryBaseUrl, transport } = pkg;
  if ((registryType !== 'npm' && registryType !== 'pypi') || object(transport).type !== 'stdio' ||
      typeof identifier !== 'string' || packageSpec(registryType, identifier)?.name !== identifier ||
      registryBaseUrl !== undefined && registryBaseUrl !== (registryType === 'npm' ? 'https://registry.npmjs.org' : 'https://pypi.org')) {
    return [{ source, unsupported: true }];
  }
  if (version === 'latest') return [];
  const npm = registryType === 'npm';
  const spec = identifier + (npm ? '@' : '==') + (typeof version === 'string' ? version : '');
  if (!packageSpec(registryType, spec)?.pinned) return [{ source, unsupported: true }];
  if ([pkg.runtimeHint, ...array(pkg.runtimeArguments), ...array(pkg.packageArguments), ...array(pkg.environmentVariables)]
    .some(value => object(value).isRequired === true)) return [{ source, needsEnv: true }];
  const candidate: ToolAddCandidate = { name, type: 'stdio', command: npm ? 'npx' : 'uvx',
    args: npm ? ['-y', '--', spec] : ['--', spec] };
  return [{ source, candidate }];
}

function registryEntry(entry: unknown, query: string): ResolvedTool[] {
  const row = object(entry);
  const meta = object(object(row._meta)[registryMeta]);
  const server = object(row.server);
  if (meta.status !== 'active' || meta.isLatest !== true || typeof server.name !== 'string') return [];
  const slash = server.name.lastIndexOf('/');
  if (slash < 1) return [];
  const namespace = server.name.slice(0, slash);
  const leaf = server.name.slice(slash + 1);
  const labels = namespace.split('.');
  const org = namespace.startsWith('io.github.') ? labels[2] : labels[1];
  if (![server.title, leaf, org].some(value => typeof value === 'string' && normalize(value) === query)) return [];
  const name = slug(normalize(leaf) ? leaf : org ?? leaf) || 'tool';
  const source: ToolAddSource = {
    kind: 'registry', label: 'MCP Registry', publisher: displayText(namespace, 300),
    registryName: displayText(server.name, 300),
    website: typeof server.websiteUrl === 'string' ? displayText(server.websiteUrl, 2048) : undefined,
  };
  const remotes = array(server.remotes).filter(record).filter(remote => remote.type === 'streamable-http')
    .map(remote => registryRemote(name, remote, source));
  if (remotes.some(remote => remote.candidate)) return remotes;
  return [...remotes, ...array(server.packages).filter(record).flatMap(pkg => registryPackage(name, pkg, source))];
}

export async function resolveToolName(name: string, deps: ToolResolveDeps = {}): Promise<{ candidates: ResolvedTool[]; diagnostics: string[] }> {
  if (looksLikeSecret(name)) return { candidates: [], diagnostics: [] };
  const query = normalize(name);
  if (!query) return { candidates: [], diagnostics: [] };
  const config = deps.config ?? settingsSnapshot({ readOnly: true }).config;
  const catalog = (config.toolServers ?? []).filter(server => normalize(server.name) === query)
    .map((server): ResolvedTool => {
      const source = { kind: 'switchboard', label: 'Already in Switchboard' } as const;
      return server.type === 'http' ? http(server.name, server.url, source)
        : { source, candidate: { ...server, args: server.args ?? [] } };
    });
  if (catalog.length) return { candidates: catalog, diagnostics: [] };

  const index = readMcpAuthIndex().servers.flatMap(row => {
    const host = row.hosts.find(host => host !== 'switchboard');
    if (row.staged || !host) return [];
    const label = { multica: 'Seen in Multica runs', acp: 'Seen in OpenBot runs', cli: 'Seen in CLI runs' }[host];
    const source = { kind: 'switchboard', label } as const;
    return row.names.filter(name => normalize(name) === query).map(name => http(name, row.resource, source));
  });
  if (index.length) return { candidates: index, diagnostics: [] };

  const hosts = await (deps.hostConfigs?.() ?? readHostToolConfigs(config, deps.signal));
  const matches = hosts.candidates.filter(server => normalize(server.name) === query);
  if (matches.length) return { candidates: matches, diagnostics: hosts.diagnostics };
  try {
    const url = new URL(registryEndpoint);
    url.search = new URLSearchParams({ search: query, version: 'latest', limit: '30' }).toString();
    const signals = [AbortSignal.timeout(10_000), ...(deps.signal ? [deps.signal] : [])];
    const response = await guardedFetch({ allowPrivate: false, redirect: 'error' }, deps)(url, {
      method: 'GET', headers: { accept: 'application/json' }, signal: AbortSignal.any(signals),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error('Registry request failed');
    }
    const body = await boundedJson(response, 256 * 1024);
    if (!record(body) || !Array.isArray(body.servers)) throw new Error('Invalid registry response');
    return { candidates: body.servers.slice(0, 30).flatMap(entry => registryEntry(entry, query)), diagnostics: hosts.diagnostics };
  } catch {
    deps.signal?.throwIfAborted();
    return { candidates: [], diagnostics: [...hosts.diagnostics, 'Skipped MCP Registry: could not read its server list'] };
  }
}

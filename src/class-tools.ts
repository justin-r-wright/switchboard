import { isDeepStrictEqual } from 'node:util';
import { dirname } from 'node:path';
import { splitToolRef } from './config.js';
import { gitMarkerRoot, resolveExecutable } from './executables.js';
import { classToolOwnsFailure } from './host-tools.js';
import { canonicalUrl, proxyServer, type McpAuthEntry, type McpAuthStatus } from './mcp-auth.js';
import type { McpServer } from './mcp.js';
import { statePath, type RunLog } from './state.js';
import type { Class, Config, Provider, ToolServer } from './types.js';

export type ToolSource = { kind: 'direct' } | { kind: 'set'; set: string };
export type ClassTool = { server: McpServer; from: ToolSource[]; apps?: string[] };
export type RunTools = {
  host: string[];
  class: string[];
  replaced?: string[];
  apps?: { name: string; apps: string[] }[];
  narrowed?: string[];
  withheld?: { name: string; cause: 'sign-in required' | 'name conflict' }[];
  skipped?: { name: string; provider: Provider; cause: 'unsupported by this provider' }[];
};

export const defaultToolCwd = () => statePath('mcp-tools');

export function classToolServer(tool: ToolServer): McpServer {
  const { name } = tool;
  return tool.type === 'http' ? { type: 'http', name, url: canonicalUrl(tool.url)!, headers: {} }
    : { type: 'stdio', name, command: tool.command, args: tool.args ?? [], env: {}, cwd: tool.cwd ?? defaultToolCwd() };
}

export function resolveClassTools(config: Config, cls: Class): ClassTool[] {
  const servers = new Map(config.toolServers?.map(server => [server.name, server]));
  const sets = new Map(config.toolSets?.map(set => [set.name, set.servers]));
  const effective = new Map<string, { server: McpServer; from: ToolSource[]; apps?: Set<string>; whole?: boolean }>();
  for (const ref of cls.tools ?? []) {
    const from: ToolSource = 'server' in ref ? { kind: 'direct' } : { kind: 'set', set: ref.set };
    const members = 'server' in ref ? [ref.server] : sets.get(ref.set)!;
    for (const member of members) {
      const { server: name, app } = splitToolRef(member);
      let existing = effective.get(name);
      if (!existing) {
        existing = { server: classToolServer(servers.get(name)!), from: [from] };
        effective.set(name, existing);
      } else if (!existing.from.some(source => isDeepStrictEqual(source, from))) {
        existing.from.push(from);
      }
      if (app === undefined) {
        existing.whole = true;
      } else if (!existing.whole) {
        (existing.apps ??= new Set()).add(app);
      }
    }
  }
  return [...effective.values()].map(({ server, from, apps, whole }) => ({
    server,
    from,
    ...(!whole && apps?.size ? { apps: [...apps].sort() } : {}),
  }));
}

export function toolReferences(config: Config | null, names: ReadonlySet<string>) {
  const sets = (config?.toolSets ?? [])
    .filter(set => set.servers.some(member => names.has(splitToolRef(member).server)))
    .map(set => set.name).sort();
  const classes = (config?.classes ?? []).filter(cls => cls.tools?.some(ref =>
    'server' in ref ? names.has(splitToolRef(ref.server).server) : sets.includes(ref.set))).map(cls => cls.name).sort();
  return { classes, sets };
}

export function appReferences(config: Config | null, server: string, app: string): { classes: string[]; sets: string[] } {
  const matches = (raw: string) => {
    const ref = splitToolRef(raw);
    return ref.server === server && (ref.app === undefined || ref.app === app);
  };
  const sets = (config?.toolSets ?? []).filter(set => set.servers.some(matches)).map(set => set.name).sort();
  const setNames = new Set(sets);
  const classes = (config?.classes ?? []).filter(cls => cls.tools?.some(ref =>
    'server' in ref ? matches(ref.server) : setNames.has(ref.set))).map(cls => cls.name).sort();
  return { classes, sets };
}

export function mergeRunTools(
  host: McpServer[] = [], hostSkipped: string[] = [], tools: ClassTool[],
  auth: (resource: string) => { status?: McpAuthStatus; auth?: 'oauth' | 'key' } | undefined,
): { servers: McpServer[]; classServers: McpServer[]; appResources: string[]; record: RunTools } {
  const byName = new Map(host.map(server => [server.name, server]));
  const skipped = new Set(hostSkipped);
  const replaced = new Set<string>();
  const appResources = new Set<string>();
  const appsRecord: NonNullable<RunTools['apps']> = [];
  const withheld: NonNullable<RunTools['withheld']> = [];
  const classServers: McpServer[] = [];
  for (const { server, apps } of tools) {
    const { name } = server;
    const row = server.type === 'http' ? auth(server.url) : undefined;
    const status = row?.status;
    const original = byName.get(name);
    if (apps?.length) {
      if (server.type === 'http') appResources.add(server.url);
      if (server.type !== 'http' || (status !== 'signed-in' && status !== 'open')) {
        withheld.push({ name, cause: 'sign-in required' });
        continue;
      }
      const sameTarget = original?.type === 'http' && canonicalUrl(original.url) === server.url;
      if (skipped.has(name) || (original && !sameTarget)) {
        withheld.push({ name, cause: 'name conflict' });
        continue;
      }
      if (original) replaced.add(name);
      classServers.push(proxyServer({
        name,
        resource: server.url,
        auth: status === 'open' ? 'none' : row?.auth === 'key' ? 'key' : 'oauth',
        apps,
      }));
      appsRecord.push({ name, apps: [...apps] });
      continue;
    }
    if (status === 'needs-sign-in' || status === 'sign-in-again') {
      withheld.push({ name, cause: 'sign-in required' });
      continue;
    }
    const sameTarget = server.type === 'http'
      ? original?.type === 'http' && status === 'signed-in' && canonicalUrl(original.url) === server.url
      : original?.type === 'stdio' && original.command === server.command && original.cwd === server.cwd &&
        isDeepStrictEqual(original.args, server.args) && Object.keys(original.env).length === 0;
    if (skipped.has(name) || (original && !sameTarget)) {
      withheld.push({ name, cause: 'name conflict' });
      continue;
    }
    if (original) replaced.add(name);
    classServers.push(server);
  }
  const narrowed = new Set<string>();
  if (appResources.size) {
    for (const server of host) {
      if (replaced.has(server.name) || server.type !== 'http') continue;
      const resource = canonicalUrl(server.url);
      if (resource && appResources.has(resource)) narrowed.add(server.name);
    }
  }
  return {
    servers: [...host.filter(server => !replaced.has(server.name) && !narrowed.has(server.name)), ...classServers],
    classServers,
    appResources: [...appResources],
    record: {
      host: [...new Set([...byName.keys(), ...hostSkipped])],
      class: tools.map(({ server }) => server.name),
      ...(replaced.size ? { replaced: [...replaced] } : {}),
      ...(appsRecord.length ? { apps: appsRecord } : {}),
      ...(narrowed.size ? { narrowed: [...narrowed] } : {}),
      ...(withheld.length ? { withheld } : {}),
    },
  };
}

type CatalogServer = ToolServer & {
  saved: boolean;
  inDraft: boolean;
  status: McpAuthStatus | 'local';
  auth?: McpAuthEntry['auth'];
  seenAs: string[];
  hosts: McpAuthEntry['hosts'];
  sets: string[];
  classes: string[];
  resolvedCommand?: string | null;
  cwdDefault?: boolean;
  inCheckout?: { command: boolean; cwd: boolean };
};

function lastRunTools(run: RunLog & { tools: RunTools }) {
  type Unavailable = { name: string; cause: string; provider?: Provider; source: 'host' | 'class' };
  const unavailable: Unavailable[] = [
    ...(run.tools.withheld ?? []).map(tool => ({ ...tool, source: 'class' as const })),
    ...(run.tools.skipped ?? []).map(tool => ({ ...tool, source: 'class' as const })),
    ...run.attempts.flatMap(({ provider, hostTools }) => (hostTools?.unavailable ?? []).map(({ name, cause }) => ({
      name, cause, provider, source: classToolOwnsFailure(run, provider, name) ? 'class' as const : 'host' as const,
    }))),
  ];
  return { run: run.run, started: run.started, platform: run.platform,
    providers: [...new Set(run.attempts.map(attempt => attempt.provider))],
    host: run.tools.host, replaced: run.tools.replaced ?? [],
    ...(run.tools.apps?.length ? { apps: run.tools.apps } : {}),
    ...(run.tools.narrowed?.length ? { narrowed: run.tools.narrowed } : {}),
    unavailable: [...new Map(unavailable.map(tool => [JSON.stringify(tool), tool])).values()] };
}

export function classToolsView(config: Config, saved: Config, entries: McpAuthEntry[], runs: RunLog[], oauthSupported: boolean) {
  const index = new Map(entries.map(entry => [entry.resource, entry]));
  const savedServers = (saved.toolServers ?? []).map(classToolServer);
  const draftUrls = new Set<string>();
  const catalog: CatalogServer[] = (config.toolServers ?? []).map(tool => {
    const server = classToolServer(tool);
    const fields = { saved: savedServers.some(entry => isDeepStrictEqual(entry, server)), inDraft: true,
      ...toolReferences(config, new Set([tool.name])) };
    if (tool.type === 'http' && server.type === 'http') {
      draftUrls.add(server.url);
      const entry = index.get(server.url);
      return { ...tool, ...fields, url: server.url, status: entry?.status ?? 'unknown', auth: entry?.auth, hosts: entry?.hosts ?? [],
        seenAs: entry?.names ?? [] };
    }
    if (tool.type !== 'stdio' || server.type !== 'stdio') throw new Error('Invalid class tool');
    const resolvedCommand = resolveExecutable(server.command) ?? null;
    const cwd = server.cwd!;
    return { ...tool, ...fields, status: 'local', hosts: [], seenAs: [], resolvedCommand, cwd, cwdDefault: tool.cwd === undefined,
      inCheckout: { command: Boolean(resolvedCommand && gitMarkerRoot(dirname(resolvedCommand))), cwd: Boolean(gitMarkerRoot(cwd)) } };
  });
  for (const { resource, names, hosts, status } of entries) {
    if (draftUrls.has(resource) || !names.length) continue;
    catalog.push({ name: names[0], type: 'http', url: resource, status, hosts, seenAs: names, inDraft: false,
      saved: savedServers.some(server => server.type === 'http' && server.url === resource), sets: [], classes: [] });
  }
  const draftCatalog = new Map(catalog.filter(server => server.inDraft).map(server => [server.name, server]));
  const providers = new Map(config.accounts.map(account => [account.id, account.provider]));
  const firstGroupAccount = new Map(config.groups?.map(group => [group.name, group.accounts[0]]));
  const classes = config.classes.map(cls => {
    const run = runs.find((run): run is RunLog & { tools: RunTools } => run.class === cls.name && !!run.tools);
    const warnsAboutAgy = cls.routes.some(route =>
      providers.get('account' in route ? route.account : firstGroupAccount.get(route.group)!) === 'agy');
    const warnings = warnsAboutAgy ? [{ provider: 'agy', cause: 'unsupported by this provider' }] : [];
    const tools = resolveClassTools(config, cls).map(({ server, from, apps }) => {
      const { name } = server;
      const status = draftCatalog.get(name)!.status;
      const url = server.type === 'http' ? server.url : undefined;
      const entry = url ? index.get(url) : undefined;
      const hostCopies = entry && entry.hosts.some(host => host !== 'switchboard')
        ? entry.names.filter(candidate => candidate !== name) : [];
      const matchingHostUrls = entries.filter(entry => entry.names.includes(name) &&
        entry.hosts.some(host => host !== 'switchboard')).map(entry => entry.resource).sort();
      const hostUrls = matchingHostUrls.filter(resource => resource !== url);
      const sameUrlConflict = url !== undefined && !apps?.length && ['open', 'unknown', 'unsupported'].includes(status) && matchingHostUrls.includes(url);
      const lastRun = run?.tools.withheld?.some(tool => tool.name === name && tool.cause === 'name conflict') ?? false;
      return { name, from, status, warnings,
        ...(apps?.length ? { apps } : {}),
        ...(hostCopies.length ? { hostCopies } : {}),
        ...(hostUrls.length || sameUrlConflict || lastRun ? { conflict: { hostUrls, lastRun } } : {}) };
    });
    return { class: cls.name, tools, ...(run ? { lastRun: lastRunTools(run) } : {}) };
  });
  return { oauthSupported, catalog, classes };
}

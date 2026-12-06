import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { adapters, capScope } from './adapters/index.js';
import { probeAgy } from './adapters/agy.js';
import { probeOpenCodeGo } from './adapters/opencode-go.js';
import { optIn } from './adapters/shared.js';
import { absoluteAccount, autoOrder, configPath, loadConfig, memberReset, validateConfig, type AutoReason } from './config.js';
import type { CapabilityDetection } from './capabilities.js';
import { findCandidates } from './discover.js';
import { staleHostWarnings } from './host-builds.js';
import { hostToolHealth } from './host-tools.js';
import { canonicalUrl, readMcpAuthIndex } from './mcp-auth.js';
import { blockedReason, recordProviderBlock, routeRestriction } from './router.js';
import { activeCaps, liftRecoveredCaps, readRuns, startCapRecheck } from './state.js';
import type { Class, Account, Failure, Group, Preflight, Provider, Route, UsageFailure, Window } from './types.js';
import { matchesUsageScope } from './usage.js';

export { loadConfig, validateConfig, saveConfig } from './config.js';
export { readRuns } from './state.js';
export type { Cap, RouteLog, RunLog } from './state.js';
export type { Account, Class, ClaudeRefusalKind, Config, Group, GroupRoute, Model, Preflight, Provider, Route } from './types.js';
export type { ToolRef, ToolServer, ToolSet } from './types.js';

export async function listModels(accountId: string) {
  const config = loadConfig({ settingsDraft: true });
  if (!config) throw new Error(`No config exists yet at ${configPath()}`);
  const account = config.accounts.find(account => account.id === accountId);
  if (!account) throw new Error(`Unknown account: ${accountId}`);
  if (account.provider === 'agy' && (!account.riskAccepted || blockedReason(account))) {
    throw new Error(blockedReason(account)?.reason ?? 'agy risk not accepted');
  }
  return adapters[account.provider].listModels(absoluteAccount(account));
}

export type AccountStatus = Pick<Failure, 'claudeRefusalKind' | 'claudeUsageDiagnostic'> & {
  usable: boolean;
  subscription: boolean | null;
  overageGuard: string;
  failureKind?: string;
  usageFailure?: UsageFailure;
  failedResetAt?: string;
  reason?: string;
  windows: Window[];
};

function probe(account: Account, route: Route, probeOptIn: boolean): Promise<Preflight> {
  if (probeOptIn && account.provider === 'opencode-go') return probeOpenCodeGo(account);
  if (probeOptIn && account.provider === 'agy') return probeAgy(account, route);
  return adapters[account.provider].preflight(account, route);
}

async function check(account: Account, { caps = activeCaps(), probeOptIn = false, trackCapCheck = false } = {}) {
  const blocked = blockedReason(account, caps);
  const pendingOptIn = blocked ? undefined : optIn(account);
  const restriction = blocked?.reason ?? pendingOptIn;
  const route: Route = { account: account.id, model: '', effort: null };
  const shouldProbe = !blocked && (!pendingOptIn || probeOptIn);
  const recheck = shouldProbe && trackCapCheck && account.provider !== 'agy' &&
    caps.some(cap => cap.account === account.id && cap.scope !== 'blocked') ? await startCapRecheck(account) : undefined;
  const checkedAt = recheck?.checkedAt ?? Date.now();
  const result = shouldProbe ? await probe(account, route, probeOptIn) : undefined;
  const failedProbe = result && !result.ok ? result : undefined;
  const status: AccountStatus = {
    usable: !restriction && result?.ok === true,
    subscription: result?.ok === true || failedProbe?.subscription === true
      ? true : failedProbe?.subscription === false ? false : null,
    overageGuard: !restriction && result?.ok === true && account.provider !== 'codex'
      ? 'ok' : failedProbe?.alarm ? 'blocked' : restriction ?? 'unknown',
    failureKind: failedProbe?.kind,
    usageFailure: failedProbe?.usageFailure,
    claudeRefusalKind: failedProbe?.claudeRefusalKind,
    claudeUsageDiagnostic: failedProbe?.claudeUsageDiagnostic,
    failedResetAt: failedProbe?.resetAt,
    reason: blocked?.reason ?? failedProbe?.reason ?? pendingOptIn,
    windows: result?.windows ?? [],
  };
  return { blocked: Boolean(blocked || failedProbe?.blockProvider), checkedAt, result, status };
}

export async function doctor({ accountId, probeOptIn = false, includeClaudeEmail = false }: {
  accountId?: string; probeOptIn?: boolean; includeClaudeEmail?: boolean;
} = {}) {
  const path = configPath();
  const config = loadConfig({ settingsDraft: true });
  const classUrls = new Set(config?.toolServers?.flatMap(server => server.type === 'http' ? [canonicalUrl(server.url)] : []));
  const mcpSignIns = readMcpAuthIndex().servers.map(({ resource, hosts, names, status, lastError }) => ({
    resource: classUrls.has(resource) || hosts.includes('switchboard') || !hosts.length ? undefined : resource,
    names, status, lastError,
  }));
  if (!config) {
    const hostBuildWarnings = staleHostWarnings();
    return { configPath: path, configured: false, accounts: [], warnings: hostBuildWarnings, hostBuildWarnings, hostTools: [], mcpSignIns };
  }
  const warnings = config.accounts.filter(account => account.provider === 'opencode-go').length > 1
    ? ['OpenCode Go terms forbid using multiple accounts to circumvent usage limits.'] : [];
  const accounts = [];
  for (const configured of config.accounts) {
    if (accountId !== undefined && configured.id !== accountId) continue;
    const account = absoluteAccount(configured);
    const { blocked, checkedAt, result, status } = await check(account, { probeOptIn, trackCapCheck: true });
    if (result?.ok) await liftRecoveredCaps(account.id, checkedAt, result.accountWindows ?? result.windows);
    if (result && !result.ok) await recordProviderBlock(config, account, result);
    const caps = activeCaps().filter(cap => cap.account === account.id);
    accounts.push({
      id: account.id, provider: account.provider, ...status,
      claudeAccountEmail: includeClaudeEmail ? result?.claudeAccountEmail : undefined,
      caps,
      accountCap: caps.find(cap => cap.scope === '*'),
      exhaustedWindow: result?.windows?.find(window => !window.appliesTo && window.remainingPercent === 0),
      blocked: Boolean(blocked || caps.some(cap => cap.scope === 'blocked')),
    });
  }
  const hostBuildWarnings = staleHostWarnings();
  warnings.push(...hostBuildWarnings);
  return { configPath: path, configured: true, accounts, warnings, hostBuildWarnings, mcpSignIns, hostTools: hostToolHealth(readRuns(200, { readOnly: true })) };
}

export type DiscoveredAccount = {
  provider: Provider;
  home: string;
  suggestedId: string;
  configuredAs?: string;
  check?: AccountStatus & { blocked: boolean };
};

function real(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

export async function discoverAccounts(
  existing: Account[] = loadConfig({ settingsDraft: true, readOnly: true })?.accounts ?? [],
): Promise<DiscoveredAccount[]> {
  const ids = new Set(existing.map(account => account.id));
  const configured = new Map<string, string>();
  for (const { id, provider, home } of existing) {
    const key = `${provider}:${real(absoluteAccount({ id, provider, home }).home)}`;
    if (!configured.has(key)) configured.set(key, id);
  }

  const probes: { account: Account; result: DiscoveredAccount }[] = [];
  const results = findCandidates().map(({ provider, home, display, bin }): DiscoveredAccount => {
    const configuredAs = configured.get(`${provider}:${real(home)}`);
    if (configuredAs !== undefined) return { provider, home: display, suggestedId: configuredAs, configuredAs };

    const slug = basename(home).toLowerCase().replace(/^\.+/, '').replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '');
    const base = provider !== 'agy' && /^[a-z0-9][a-z0-9_-]*$/.test(slug) ? slug : provider;
    let suggestedId = base;
    for (let suffix = 2; ids.has(suggestedId); suffix++) suggestedId = `${base}-${suffix}`;
    ids.add(suggestedId);
    const result = { provider, home: display, suggestedId };
    probes.push({ account: { id: suggestedId, provider, home, ...(bin === undefined ? {} : { bin }) }, result });
    return result;
  });

  if (!probes.length) return results;
  const caps = activeCaps({ readOnly: true });
  for (let index = 0; index < probes.length; index += 4) {
    await Promise.all(probes.slice(index, index + 4).map(async ({ account, result }) => {
      const { blocked, status } = await check(account, { caps, probeOptIn: true });
      result.check = { ...status, blocked };
    }));
  }
  return results;
}

export type DoctorResult = Awaited<ReturnType<typeof doctor>>;
export type RouteStatus = {
  state: 'ready' | 'capped' | 'blocked' | 'skipped' | 'not-usable' | 'unchecked';
  percentLeft?: number;
  window?: string;
  resetAt?: string;
  reason?: string;
  capability?: string;
  missingCapabilities?: string[];
  tick?: true;
  modelOnly?: boolean;
  account?: string;
  members?: (RouteStatus & { account: string })[];
  auto?: AutoReason;
};

function applies(window: Window, account: Account, route: Route): boolean {
  const scope = window.appliesTo;
  if (!scope) return true;
  return matchesUsageScope(scope, 'pool' in scope ? capScope(account, route) : route.model);
}

export function routeStatus(
  selected: Class, report: DoctorResult, accounts = loadConfig({ settingsDraft: true })?.accounts ?? [],
  detection?: ReadonlyMap<Account, CapabilityDetection>, groups: Group[] = [],
): RouteStatus[] {
  const caps = activeCaps();
  const accountById = new Map(accounts.map(account => [account.id, account]));
  const reports = new Map(report.accounts.map(result => [result.id, result]));
  const groupByName = new Map(groups.map(group => [group.name, group]));
  function memberStatus(route: Route): RouteStatus {
    const account = accountById.get(route.account);
    if (!account) return { state: 'unchecked' };
    const restriction = routeRestriction(selected, account, route, caps, detection?.get(account));
    const result = reports.get(route.account);
    const checked = result?.provider === account.provider ? result : undefined;
    const windows = (checked?.windows ?? []).filter(window => applies(window, account, route));
    const lowest = windows.reduce<Window | undefined>((current, window) =>
      (window.remainingPercent ?? Infinity) < (current?.remainingPercent ?? Infinity) ? window : current, undefined);
    if (restriction?.state === 'capped') {
      const modelOnly = restriction.cap.scope !== '*';
      const exhaustedWindow = windows.find(window =>
        window.remainingPercent === 0 && Boolean(window.appliesTo) === modelOnly);
      return {
        state: 'capped', reason: restriction.reason, resetAt: restriction.cap.resetAt,
        modelOnly, window: exhaustedWindow?.name,
      };
    }
    if (restriction) return restriction;
    if (!checked) return { state: 'unchecked' };
    if (!checked.usable) {
      return { state: checked.failureKind === 'cap' ? 'capped' : 'not-usable', reason: checked.reason,
        window: lowest?.remainingPercent === 0 ? lowest.name : undefined, resetAt: checked.failedResetAt };
    }
    if (lowest?.remainingPercent === 0) {
      return { state: 'capped', modelOnly: Boolean(lowest.appliesTo), window: lowest.name, resetAt: lowest.resetAt };
    }
    return { state: 'ready', percentLeft: lowest?.remainingPercent, window: lowest?.name, resetAt: lowest?.resetAt };
  }
  return selected.routes.map(route => {
    if ('account' in route) return memberStatus(route);
    const group = groupByName.get(route.group);
    if (!group?.accounts.length) return { state: 'unchecked' };
    let members = group.accounts.map(account => ({ ...memberStatus({ ...route, account }), account }));
    let auto: AutoReason | undefined;
    if (group.mode === 'auto') {
      const byAccount = new Map(members.map(member => [member.account, member]));
      const { order, reason } = autoOrder(members.map(({ account, state }) => ({
        account, hasQuota: state === 'ready', resetAt: memberReset(reports.get(account)?.windows ?? []),
      })));
      members = order.map(account => byAccount.get(account)!);
      auto = reason;
    }
    const chosen = members.find(member => member.state === 'ready') ?? members[0];
    return { ...chosen, members, ...(auto === undefined ? {} : { auto }) };
  });
}

export function listTemplates() {
  const directory = new URL('../templates/', import.meta.url);
  return readdirSync(directory).filter(name => name.endsWith('.json')).sort().map(name =>
    validateConfig(JSON.parse(readFileSync(new URL(name, directory), 'utf8'))));
}

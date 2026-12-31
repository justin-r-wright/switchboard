import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { capacityScheduler } from './capacity.js';
import { modelCatalogs } from './catalogs.js';
import { analyticsHistory } from './analytics.js';
import { capScope } from '../adapters/index.js';
import { isLevel, scopedCapacity, type Facts } from '../adaptive-policy.js';
import { evidenceSources, verdicts, type Evidence } from '../adaptive.js';
import {
  AdaptiveConflict, AdaptiveInvalid, AdaptiveStateError, adaptiveAction, adaptiveView, availability, evidenceFor, reconcileSavedRoutes, recordEvidence,
  enrollWaiting, finishStop, modes, setWorkspace, type Action, type Mode, type RoutePair, type WorkspaceAction,
} from '../adaptive-state.js';
import { detectCapabilities } from '../capabilities.js';
import { classToolServer, classToolsView } from '../class-tools.js';
import { cliVersions, type IdleTimings, type LatestLookup } from '../cli-versions.js';
import { absoluteAccount, autoOrder, ConfigError, configPath, memberReset, object, settingsSnapshot as configSnapshot, validateClassToolsDraft } from '../config.js';
import { uiGatewayApps } from '../gateway-apps.js';
import { staleHostWarnings } from '../host-builds.js';
import { findBinary, hosts, hostStatuses } from '../hosts.js';
import {
  discoverAccounts, doctor, listTemplates, loadConfig, readRuns, routeStatus, saveConfig, validateConfig,
  type Account, type Class, type Config, type DoctorResult, type Group,
} from '../index.js';
import { canonicalUrl, CredentialConflict, readMcpAuthIndex, syncClassMcpServers } from '../mcp-auth.js';
import { unsafeNetworkEnv } from '../mcp-network.js';
import { SecretStoreError } from '../secret-store.js';
import { applyToolAdd, checkToolAdd, chooseToolAdd, dismissToolAdd, listToolAdds, prepareToolAdd, setSavedToolKey,
  setToolAddKey, sweepStagedCredentials, ToolAddError } from '../tool-adds.js';
import { toolChat } from '../tool-chat.js';
import { activeCaps, keepParsedRuns, readClaudePreflights, withConfigWrite, type RunLog } from '../state.js';
import { hasProviderLog, readProviderLog, readTimeline, runIdPattern } from '../timeline.js';
import type { UsageFailure } from '../types.js';
import { usageCacheMs, usageConnection as connection } from '../usage.js';
import { defaultUiPort, loopback, newSecret, uiAccess, uiSecret } from './access.js';
import { uiMcpAuth, type McpAuthOptions } from './mcp-auth.js';
import { copySignIn, reuseOffer, signInInstructions } from './sign-in.js';

export { defaultUiPort };
const empty: Config = { version: 1, accounts: [], classes: [] };
// Bound draft uploads and concurrent CLI calls independently.
const maxBody = 1024 * 1024;
const maxDrain = maxBody * 2;
const drainTimeoutMs = 1000;

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function digest(value: string, encoding: 'hex' | 'base64') {
  return createHash('sha256').update(value).digest(encoding);
}

const connectHelp = 'Run switchboard ui and open the link it prints.';
const connectScript = `
const secret = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
if (/^[0-9a-f]{64}$/.test(secret)) {
  fetch('/api/session', { method: 'POST', headers: { Authorization: 'Bearer ' + secret } })
    .then(async response => {
      if (!response.ok) return;
      localStorage.setItem('switchboard-browser-proof', (await response.json()).proof);
      location.replace('/');
    })
    .catch(() => {});
}
`;

function json(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

function rejectLarge(request: IncomingMessage, response: ServerResponse, message: string) {
  // Reply 413 only after the client stops sending (capped at 2 MiB / 1 s)
  // so closing the socket never races with an in-flight request body.
  response.setHeader('Connection', 'close');
  if (request.complete || request.readableEnded) {
    if (!response.destroyed && !response.writableEnded) json(response, 413, { error: message });
    return;
  }
  let drained = 0;
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    request.off('data', onData);
    request.off('end', done);
    request.off('close', done);
    request.off('error', done);
    response.off('close', done);
    if (!response.destroyed && !response.writableEnded) json(response, 413, { error: message });
    if (!request.complete) request.socket?.destroy();
  };
  const onData = (chunk: Buffer | string) => {
    drained += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
    if (drained > maxDrain) done();
  };
  const timer = setTimeout(done, drainTimeoutMs);
  timer.unref();
  request.on('data', onData);
  request.once('end', done);
  request.once('close', done);
  request.once('error', done);
  response.once('close', done);
  request.resume();
}

async function body(request: IncomingMessage, limit = maxBody): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new HttpError(415, 'Expected JSON');
  }
  if (Number(request.headers['content-length']) > limit) throw new HttpError(413, 'Draft is too large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Draft is too large');
    chunks.push(chunk);
  }
  try {
    return object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

const adaptiveBody = 16 * 1024;

// The settings page never needs a hand-off text or where an API key came from.
function listedRun(run: RunLog) {
  const listed = (attempts: RunLog['attempts']) =>
    attempts.map(({ routeKey: _routeKey, adaptiveExcluded: _excluded, handoffText: _handoffText, apiKeySource: _apiKeySource, ...attempt }) => attempt);
  return { ...run, attempts: listed(run.attempts), ...(run.fusion && { fusion: {
    ...run.fusion, members: run.fusion.members.map(member => ({ ...member, attempts: listed(member.attempts) })),
  } }) };
}

function only(input: Record<string, unknown>, keys: string[]) {
  const extra = Object.keys(input).find(key => !keys.includes(key));
  if (extra) throw new HttpError(400, `Unexpected field: ${extra.slice(0, 40)}`);
}

function className(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 128) throw new HttpError(400, 'Expected a class name.');
  return value;
}

function routeNumber(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new HttpError(400, 'Invalid route index.');
  return value;
}

function routePairs(value: unknown): RoutePair[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new HttpError(400, 'Expected route choices.');
  return value.map(pair => {
    if (!pair || typeof pair !== 'object' || Array.isArray(pair)) throw new HttpError(400, 'Invalid route choice.');
    only(pair, ['class', 'routeIndex', 'candidate', 'catalogRevision']);
    if (!isLevel(pair.candidate) || typeof pair.catalogRevision !== 'string' || !/^[a-f0-9]{64}$/.test(pair.catalogRevision)) {
      throw new HttpError(400, 'Invalid route choice.');
    }
    return { class: className(pair.class), routeIndex: routeNumber(pair.routeIndex), candidate: pair.candidate, catalogRevision: pair.catalogRevision };
  });
}

function workspaceRequest(input: Record<string, unknown>): WorkspaceAction | { action: 'retry'; id: string } {
  const { revision, action, mode, keep, pairs, confirm, id, included } = input;
  if (action === 'retry') {
    only(input, ['action', 'id']);
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new HttpError(400, 'Invalid stop ID.');
    return { action, id };
  }
  if (confirm !== true || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
    throw new HttpError(400, 'This mode needs a separate confirmation.');
  }
  if (action === 'stop') {
    only(input, ['action', 'revision', 'confirm']);
    return { action, revision };
  }
  only(input, ['revision', 'mode', 'confirm', 'keep', 'pairs', 'included', 'routePairs']);
  if (included !== undefined && ((mode !== 'experiment' && mode !== 'automatic') ||
      !Array.isArray(included) || !included.every(name => typeof name === 'string'))) {
    throw new HttpError(400, 'Invalid class selection.');
  }
  if (!modes.includes(mode as Mode) || typeof keep !== 'boolean' || typeof pairs !== 'object' || !pairs ||
      Array.isArray(pairs) || !Object.values(pairs).every(isLevel)) throw new HttpError(400, 'Invalid settings.');
  return { action: 'set', revision, routePairs: routePairs(input.routePairs), mode: mode as Mode, keep, included, pairs: pairs as Record<string, string> };
}

function adaptiveRequest(input: Record<string, unknown>): { name: string; revision: number; configRevision: string; action: Action } {
  const { revision, configRevision, action, mode, levels, evidence, confirm } = input;
  const fields = action === 'policy' ? ['policy', 'confirm', ...(input.policy === 'pin' ? ['levels', 'catalogRevision'] : [])]
    : action === 'restart' ? ['levels', 'confirm', 'catalogRevision']
    : action === 'mode' ? mode === 'experiment' ? ['mode', 'levels', 'confirm', 'catalogRevision', 'routePairs']
    : mode === 'automatic' ? ['mode', 'evidence', 'confirm', 'routePairs'] : ['mode']
    : action === 'apply' || action === 'dismiss' ? ['evidence'] : [];
  if (action !== 'stop' && !(action === 'mode' && mode === 'recommend')) fields.push('routeIndex');
  only(input, ['class', 'revision', 'configRevision', 'action', ...fields]);
  const routeIndex = input.routeIndex === undefined ? 0 : routeNumber(input.routeIndex);
  if (!Number.isSafeInteger(revision) || (revision as number) < 0 || typeof configRevision !== 'string') {
    throw new HttpError(400, 'Expected the class and config revisions.');
  }
  const base = { name: className(input.class), revision: revision as number, configRevision };
  const evidenceId = () => {
    if (typeof evidence !== 'string' || !/^[0-9a-f]{16}$/.test(evidence)) throw new HttpError(400, 'Expected an evidence revision.');
    return evidence;
  };
  const confirmed = () => {
    if (confirm !== true) throw new HttpError(400, 'This mode needs a separate confirmation.');
    return true as const;
  };
  switch (action) {
    case 'policy': {
      const { policy, catalogRevision } = input;
      if (input.routeIndex === undefined || (policy !== 'auto' && policy !== 'pin' && policy !== 'exclude')) {
        throw new HttpError(400, 'Choose a route and policy.');
      }
      if (policy !== 'pin') return { ...base, action: { action, routeIndex, policy, confirm: confirmed() } };
      if (!Array.isArray(levels) || levels.length !== 2 || !levels.every(isLevel) ||
          typeof catalogRevision !== 'string' || !/^[a-f0-9]{64}$/.test(catalogRevision)) throw new HttpError(400, 'Choose a checked pair.');
      return { ...base, action: { action, routeIndex, policy, levels, catalogRevision, confirm: confirmed() } };
    }
    case 'restart':
    case 'mode':
      if (action === 'mode' && mode === 'recommend') return { ...base, action: { action, mode } };
      if (action === 'restart' || mode === 'experiment') {
        if (!Array.isArray(levels) || levels.length !== 2 || !levels.every(isLevel)) throw new HttpError(400, 'Choose both levels.');
        const { catalogRevision } = input;
        if (levels[0] === levels[1] || typeof catalogRevision !== 'string' || !/^[a-f0-9]{64}$/.test(catalogRevision)) {
          throw new HttpError(400, 'Choose one neighbour from the checked levels.');
        }
        const pair = { routeIndex, levels, catalogRevision, confirm: confirmed() };
        return { ...base, action: action === 'restart' ? { action, ...pair }
          : { action, mode: 'experiment', ...pair, routePairs: routePairs(input.routePairs) } };
      }
      if (mode === 'automatic') return { ...base, action: { action, mode, routeIndex, routePairs: routePairs(input.routePairs), evidence: evidence === undefined ? undefined : evidenceId(), confirm: confirmed() } };
      throw new HttpError(400, 'Unknown mode. Use Stop & revert to turn Adaptive Thinking off.');
    case 'apply':
    case 'dismiss':
      return { ...base, action: { action, routeIndex, evidence: evidenceId() } };
    case 'undo':
    case 'stop':
    case 'resume':
      return { ...base, action: { action, routeIndex } };
    default:
      throw new HttpError(400, 'Unknown action.');
  }
}

function evidenceRequest(input: Record<string, unknown>): Omit<Evidence, 'at'> {
  only(input, ['run', 'source', 'id', 'revision', 'verdict', 'changeSha', 'rootRun', 'accepted', 'confirmed']);
  const { run, source, id, revision, verdict, changeSha, rootRun, accepted, confirmed } = input;
  if (typeof run !== 'string' || !runIdPattern.test(run)) throw new HttpError(400, 'Invalid run');
  if (!evidenceSources.includes(source as Evidence['source'])) throw new HttpError(400, 'Invalid source');
  if (id !== 'first-pass' && id !== 'check' && id !== 'fix') throw new HttpError(400, 'Invalid feedback ID');
  if (!Number.isSafeInteger(revision) || (revision as number) < 1) throw new HttpError(400, 'Invalid revision');
  if (verdict !== null && !verdicts.includes(verdict as Evidence['verdict'] & string)) throw new HttpError(400, 'Invalid result');
  if (changeSha !== undefined && (typeof changeSha !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(changeSha))) {
    throw new HttpError(400, 'Invalid change ID');
  }
  if (rootRun !== undefined && (typeof rootRun !== 'string' || !runIdPattern.test(rootRun))) throw new HttpError(400, 'Invalid run');
  if (accepted !== undefined && typeof accepted !== 'boolean') throw new HttpError(400, 'Invalid acceptance');
  if (confirmed !== undefined && confirmed !== true) throw new HttpError(400, 'Invalid confirmation');
  return {
    run, source: source as Evidence['source'], id, revision: revision as number, verdict: verdict as Evidence['verdict'],
    ...(changeSha === undefined ? {} : { changeSha: changeSha as string }),
    ...(rootRun === undefined ? {} : { rootRun: rootRun as string }),
    ...(accepted === undefined ? {} : { accepted: accepted as boolean }),
    ...(confirmed === undefined ? {} : { confirmed: true as const }),
  };
}

function indexSavedTools() {
  return syncClassMcpServers(() => (loadConfig({ settingsDraft: true, readOnly: true })?.toolServers ?? []).map(classToolServer));
}

async function savedToolConfig() {
  const read = () => loadConfig({ settingsDraft: true, readOnly: true });
  try {
    const saved = read();
    if (!saved?.toolServers?.some(server => server.type === 'http')) return saved;
    // Keep Connect apps available so tokens can be removed even if the index is full.
    await indexSavedTools().catch(() => {});
    return read();
  } catch { return null; }
}

function optionalStrings(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every(item => typeof item === 'string'));
}

function validAccounts(accounts: unknown): accounts is Account[] {
  return Array.isArray(accounts) && accounts.every(account => {
    const a = object(account);
    return typeof a.id === 'string' && typeof a.home === 'string' &&
      ['claude', 'codex', 'agy', 'opencode-go'].some(provider => a.provider === provider) &&
      optionalStrings(a.provides) && optionalStrings(a.disabledCapabilities);
  });
}

function statusDraft(value: Record<string, unknown>) {
  const { accounts, selected, groups = [] } = value;
  const includeCapabilities = value.includeCapabilities === true;
  const cls = object(selected);
  if (!validAccounts(accounts) || !Array.isArray(groups) || !groups.every(entry => {
    const group = object(entry);
    return typeof group.name === 'string' && Array.isArray(group.accounts) &&
      group.accounts.every(account => typeof account === 'string') &&
      (group.mode === undefined || group.mode === 'manual' || group.mode === 'auto');
  })) throw new HttpError(400, 'Invalid route draft');
  if (includeCapabilities && selected === undefined) return { accounts, includeCapabilities };
  if (!optionalStrings(cls.requires) || !Array.isArray(cls.routes) || !cls.routes.every(route => {
    const r = object(route);
    return typeof r.model === 'string' && (Object.hasOwn(r, 'group')
      ? typeof r.group === 'string' && !Object.hasOwn(r, 'account')
      : typeof r.account === 'string');
  })) throw new HttpError(400, 'Invalid route draft');
  return { accounts, selected: selected as Class, includeCapabilities, groups: groups as Group[] };
}

function isGroupConfigError(field: string, config: unknown): boolean {
  if (field === 'groups' || field.startsWith('groups[')) return true;
  const match = /^classes\[(\d+)\]\.routes\[(\d+)\](?:\.(group|model|effort))?$/.exec(field);
  if (!match) return false;
  // A route field is reported only after its enclosing class and routes array have been validated.
  const classes = object(config).classes as unknown[];
  const routes = object(classes[Number(match[1])]).routes as unknown[];
  const entry = routes[Number(match[2])];
  const route = object(entry);
  return Object.hasOwn(route, 'group') || (route === entry && !Object.hasOwn(route, 'account'));
}

export function createUiServer({ latest, secret = newSecret(), mcpAuth, cliIdle }: {
  latest?: LatestLookup; secret?: string; mcpAuth?: McpAuthOptions; cliIdle?: IdleTimings;
} = {}) {
  // Runs, Analytics, Classes and account checks all read the run history; parse only what was appended.
  keepParsedRuns();
  const gatewayApps = uiGatewayApps(mcpAuth);
  const oauth = uiMcpAuth({ ...mcpAuth, onAuthChange: resource => gatewayApps.invalidate(resource) });
  const page = readFileSync(new URL('../../src/ui/index.html', import.meta.url), 'utf8');
  const hash = (tag: string) => `'sha256-${digest(page.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))![1], 'base64')}'`;
  const csp = "default-src 'none'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  const pageCsp = `${csp}; script-src ${hash('script')}; style-src ${hash('style')}`;
  const connectCsp = `${csp}; script-src 'sha256-${digest(connectScript, 'base64')}'`;
  const access = uiAccess(secret);
  const recoverySecret = randomBytes(32);
  type AccountReport = DoctorResult['accounts'][number];
  type UsageReading = Pick<AccountReport, 'windows'> & { updatedAt: number; capped: boolean; poolCapped: boolean };
  type Report = { result: DoctorResult; revision: string; connections: Set<string> };
  type Recovery = UsageFailure | 'sign_in' | 'unknown';
  type UsageStatus = {
    startedAt: number; attemptedAt: number; recovery?: Recovery; reason?: string; cap: ReturnType<typeof capState>; reading?: UsageReading;
  };
  let report: Report | undefined;
  const usageStatuses = new Map<string, UsageStatus>();
  let checking: { revision: string; accountId?: string; pending: ReturnType<typeof checkSnapshot> } | undefined;
  let discovering = false;
  const catalogs = modelCatalogs(() => {
    if (report) void enrollWaiting(primaryCapacity).catch(() => {}); // Dispatch can still enroll.
  });
  const cli = cliVersions(latest, provider => catalogs.refresh(provider));

  function primaryCapacity(snapshot: ReturnType<typeof configSnapshot>, cls: Class, routeIndex: number,
    caps = activeCaps({ readOnly: true })): Facts {
    const route = cls.routes[routeIndex];
    if (!route) return {};
    const group = 'group' in route ? snapshot.config.groups?.find(item => item.name === route.group) : undefined;
    const ids = 'account' in route ? [route.account] : group?.accounts ?? [];
    const members = ids.map(id => {
      const account = snapshot.config.accounts.find(item => item.id === id)!;
      const { catalog, check } = catalogs.facts(account);
      const model = catalog?.find(entry => entry.id === route.model)?.comparison?.exactModel ?? route.model;
      const resolved = { account: id, model, effort: route.effort };
      const status = usageStatuses.get(connection(account));
      const row = report?.revision === snapshot.revision && report.result.accounts.find(item => item.id === id);
      if (!row || !status || Date.now() < status.startedAt || Date.now() - status.startedAt >= usageCacheMs || row.blocked) return { catalog, check };
      const cap = caps.find(item => item.account === id &&
        (item.scope === '*' || item.scope === route.model || item.scope === capScope(account, resolved)));
      if (cap || row.failureKind === 'cap') {
        return { catalog, check, checkedAt: status.startedAt, capacity: { code: 'cap' as const, remaining: 0, resetAt: cap?.resetAt ?? row.failedResetAt,
          modelOnly: !!cap && cap.scope !== '*' } };
      }
      // Never reuse a retained account-card reading after a failed check.
      if (status.recovery || !row.usable || status.reading?.updatedAt !== status.attemptedAt) return { catalog, check };
      return { catalog, check, checkedAt: status.startedAt, capacity: scopedCapacity(account, resolved, row.windows), reset: memberReset(row.windows) };
    });
    if (!group) return members[0];
    const selected = group.mode === 'auto' ? autoOrder(members.map((member, i) => ({
      account: ids[i], hasQuota: !!member.capacity && member.capacity.code !== 'cap', resetAt: member.reset,
    }))).order[0] : ids[0];
    return { members, selected: ids.indexOf(selected) + 1 };
  }

  function viewFor(name: string) {
    const snapshot = configSnapshot({ readOnly: true });
    const caps = activeCaps({ readOnly: true });
    return adaptiveView(name, (snapshot, cls, index) => primaryCapacity(snapshot, cls, index, caps), snapshot);
  }

  function savedAccount(snapshot: ReturnType<typeof configSnapshot>, id: unknown, revision: unknown) {
    if (revision !== snapshot.revision) throw new HttpError(409, 'Save or reload this account before checking its sign-in.');
    const account = snapshot.config.accounts.find(account => account.id === id);
    if (!account) throw new HttpError(404, 'Save this account before checking its sign-in.');
    return account;
  }

  function canOfferSignIn(row: AccountReport) {
    return row.subscription === false && !row.blocked && !/api[- ]?key/i.test(row.reason ?? '');
  }

  function claudeSignIn(kind: AccountReport['claudeRefusalKind']) {
    return kind === 'signed_out' || kind === 'identity_mismatch';
  }

  async function checkSnapshot(snapshot: ReturnType<typeof configSnapshot>, accountId?: string) {
    // A provider check started before a passing run must not restore an older refusal.
    const startedAt = Date.now();
    const result = await doctor({ accountId, probeOptIn: true, includeClaudeEmail: true }).catch(error => {
      // A failed probe must not leave the last successful account check eligible.
      if (report?.revision === snapshot.revision) {
        report.result.accounts = report.result.accounts.filter(row => accountId && row.id !== accountId);
      }
      throw error;
    });
    if (configSnapshot().revision !== snapshot.revision) throw new HttpError(409, 'Saved accounts changed. Try Check again.');
    const connections = new Map(snapshot.config.accounts.map(account => [account.id, connection(account)]));
    const connectionSet = new Set(connections.values());
    const checkedAt = Date.now();
    const other = accountId && report?.revision === snapshot.revision ? report.result.accounts.filter(row => row.id !== accountId) : [];
    report = { result: { ...result, accounts: [...other, ...result.accounts] }, revision: snapshot.revision, connections: connectionSet };
    for (const identity of usageStatuses.keys()) {
      if (!connectionSet.has(identity)) usageStatuses.delete(identity);
    }
    for (const account of result.accounts) {
      const identity = connections.get(account.id);
      if (!identity) continue;
      // A cap can be a verified reading, including a measured 0%.
      const verified = !account.blocked && (account.failureKind === undefined || account.failureKind === 'cap');
      const available = verified && account.windows.some(window => Number.isFinite(window.remainingPercent));
      const cap = capState(account, verified);
      const reading = available ? { windows: account.windows, updatedAt: checkedAt, ...cap } :
        usageStatuses.get(identity)?.reading;
      const recovery = available ? undefined : account.usageFailure ?? (canOfferSignIn(account) ? 'sign_in' : 'unknown');
      // Keep why this read failed, so the card can say so after later requests.
      const reason = recovery ? account.reason : undefined;
      usageStatuses.set(identity, { startedAt, attemptedAt: checkedAt, recovery, reason, cap, reading });
    }
    await enrollWaiting(primaryCapacity).catch(() => {}); // Account reporting remains independent of adaptive state.
    return {
      ...result, checkedAt, revision: snapshot.revision,
      accounts: result.accounts.map(row => {
        const checked = { ...row, checkedAt, startedAt };
        if (!claudeSignIn(row.claudeRefusalKind) && !canOfferSignIn(row)) return checked;
        const account = absoluteAccount(savedAccount(snapshot, row.id, snapshot.revision));
        return { ...checked, signIn: signInInstructions(account), reuse: reuseOffer(account, recoverySecret) };
      }),
    };
  }

  async function check(
    accountId?: string, revision?: unknown, { coalesceFull = false } = {},
  ): ReturnType<typeof checkSnapshot> {
    const snapshot = configSnapshot();
    if (accountId !== undefined) savedAccount(snapshot, accountId, revision);
    if (checking?.revision === snapshot.revision &&
      (checking.accountId === accountId || (coalesceFull && !checking.accountId))) {
      return checking.pending;
    }
    if (checking) {
      // Keep provider probes serial while an older config snapshot finishes.
      await checking.pending.catch(() => {});
      return check(accountId, revision, { coalesceFull });
    }
    const pending = checkSnapshot(snapshot, accountId).finally(() => { checking = undefined; });
    checking = { revision: snapshot.revision, accountId, pending };
    return pending;
  }

  function capState(account: AccountReport, verified: boolean) {
    return {
      capped: Boolean(account.accountCap || (verified && (account.exhaustedWindow || account.failureKind === 'cap'))),
      poolCapped: (verified && account.windows.some(window => window.appliesTo && window.remainingPercent === 0)) ||
        account.caps.some(cap => cap.scope !== 'blocked' && cap.scope !== '*'),
    };
  }

  async function usage(refresh: boolean, accountId?: string) {
    const snapshot = configSnapshot();
    const selected = snapshot.config.accounts.filter(account => accountId === undefined || account.id === accountId);
    if (accountId !== undefined && !selected.length) throw new HttpError(404, 'Unknown account');
    const stale = selected.some(account => Date.now() - (usageStatuses.get(connection(account))?.attemptedAt ?? 0) >= usageCacheMs);
    if (selected.length && (refresh || stale)) {
      await check(accountId, accountId === undefined ? undefined : snapshot.revision, { coalesceFull: true }).catch(error => {
        if (!(error instanceof HttpError && error.status === 409)) throw error;
      });
    }
    const current = configSnapshot();
    const accounts = current.config.accounts.map(account => {
      const status = usageStatuses.get(connection(account));
      const reading = status?.reading;
      const recovery = status?.recovery;
      return {
        id: account.id, provider: account.provider,
        unavailable: recovery !== undefined, recovery,
        attemptedAt: recovery ? status?.attemptedAt : undefined,
        reason: recovery === 'unknown' ? status?.reason : undefined,
        signIn: recovery === 'sign_in' ? signInInstructions(absoluteAccount(account)) : undefined,
        updatedAt: reading?.updatedAt, windows: reading?.windows ?? [],
        capped: status?.cap.capped === true || reading?.capped === true,
        poolCapped: status?.cap.poolCapped === true || reading?.poolCapped === true,
      };
    });
    const byId = new Map(accounts.map(account => [account.id, account]));
    const groups = (current.config.groups ?? []).map(group => ({
      name: group.name,
      ...autoOrder(group.accounts.map(account => {
        const { capped, unavailable, windows } = byId.get(account)!;
        return { account, hasQuota: !capped && !unavailable, resetAt: memberReset(windows) };
      })),
    }));
    return { revision: current.revision, accounts, groups };
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', csp);
    const address = server.address();
    const port = address && typeof address !== 'string' ? address.port : undefined;
    const host = request.headers.host;
    if (port === undefined || (host !== `${loopback}:${port}` && host !== `localhost:${port}`)) {
      return json(response, 403, { error: 'Invalid Host' });
    }
    const origin = request.headers.origin;
    if ((request.method === 'POST' || request.method === 'PUT' || request.method === 'DELETE') &&
        origin !== `http://${loopback}:${port}` && origin !== `http://localhost:${port}`) {
      return json(response, 403, { error: 'Invalid Origin' });
    }
    const url = new URL(request.url ?? '/', `http://${host}`);
    const endpoint = `${request.method} ${url.pathname}`;
    if (endpoint === 'GET /oauth/callback') return oauth.callback(url.searchParams, response);
    const authorization = request.headers.authorization;
    if (endpoint === 'GET /connect') {
      response.setHeader('Content-Security-Policy', connectCsp);
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return response.end(`<!doctype html><title>Switchboard settings</title><p>${connectHelp}</p><script>${connectScript}</script>`);
    }
    const unauthorized = () => json(response, 401, { error: 'Switchboard settings access is required' });
    switch (endpoint) {
      case 'POST /api/session':
        if (!access.canConnect(authorization)) return unauthorized();
        response.setHeader('Set-Cookie', access.cookie(port));
        return json(response, 200, { proof: access.browserProof });
      case 'POST /api/ui-instance': {
        const proof = access.prove(authorization);
        return proof ? response.writeHead(204, proof).end() : unauthorized();
      }
      case 'POST /api/ui-stop':
        if (!access.canStop(authorization)) return unauthorized();
        // Stop accepting new requests and let work already in progress finish.
        server.close();
        return response.writeHead(204, { Connection: 'close' }).end();
    }
    const authenticated = access.hasCookie(port, request.headers.cookie);
    if (endpoint === 'GET /') {
      if (authenticated) response.setHeader('Content-Security-Policy', pageCsp);
      response.writeHead(authenticated ? 200 : 401, {
        'Content-Type': authenticated ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8',
      });
      return response.end(authenticated ? page : connectHelp + '\n');
    }
    if (!authenticated || !access.hasBrowserProof(request.headers['switchboard-browser-proof'])) return unauthorized();

    const addRoute = request.method === 'POST' && /^\/api\/tool-adds\/([a-f0-9]{32})\/(choose|check|sign-in|key|apply|dismiss)$/.exec(url.pathname);
    if (addRoute) {
      const [, id, action] = addRoute;
      const options = await body(request);
      switch (action) {
        case 'choose': return json(response, 200, await chooseToolAdd(id, options.choice, mcpAuth));
        case 'check': return json(response, 200, await checkToolAdd(id, options.allowPrivate, mcpAuth));
        case 'key': {
          const result = await setToolAddKey(id, options, mcpAuth);
          if (result.candidate?.type === 'http') gatewayApps.invalidate(result.candidate.url);
          return json(response, 200, result);
        }
        case 'apply': {
          const result = await applyToolAdd(id, options, mcpAuth);
          if (result.add.candidate?.type === 'http') gatewayApps.invalidate(result.add.candidate.url);
          report = undefined;
          return json(response, 200, result);
        }
        case 'dismiss': return json(response, 200, await dismissToolAdd(id, mcpAuth));
        case 'sign-in': {
          const result = await oauth.startAdd(id, port);
          if (result.status === 429) response.setHeader('Retry-After', '2');
          return json(response, result.status, result.body);
        }
      }
    }

    switch (endpoint) {
      case 'GET /api/tool-adds': {
        const cleanupFailed = await sweepToolAdds();
        return json(response, 200, { adds: listToolAdds(mcpAuth), cleanupFailed, networkOverride: unsafeNetworkEnv(process.env) });
      }
      case 'POST /api/tool-adds': {
        const { input, name, targets, note } = await body(request);
        if (typeof input !== 'string') throw new ToolAddError(400, 'invalid_input');
        return json(response, 200, await prepareToolAdd(input, { origin: 'ui', name, targets, note }, mcpAuth));
      }
      case 'POST /api/tool-chat': {
        const controller = new AbortController();
        const requestClosed = () => { if (!request.complete) controller.abort(); };
        const responseClosed = () => { if (!response.writableFinished) controller.abort(); };
        request.once('close', requestClosed);
        // IncomingMessage also closes after a complete upload. A later client disconnect closes the response.
        response.once('close', responseClosed);
        try {
          const { message, class: className } = await body(request, 16 * 1024);
          if (typeof message !== 'string' || message.length > 2000) {
            throw new HttpError(400, 'Expected a message of at most 2000 characters.');
          }
          if (className !== undefined && typeof className !== 'string') throw new HttpError(400, 'Expected a class name.');
          const result = await toolChat(message, className, mcpAuth, controller.signal);
          if (!controller.signal.aborted && !response.destroyed) return json(response, 200, result);
          return;
        } finally {
          request.off('close', requestClosed);
          response.off('close', responseClosed);
        }
      }
      case 'POST /api/mcp-auth/key': {
        const result = await setSavedToolKey(await body(request), mcpAuth);
        gatewayApps.invalidate(result.resource);
        return json(response, 200, result);
      }
      case 'GET /api/mcp-auth':
        return json(response, 200, await oauth.list(await savedToolConfig()));
      case 'GET /api/gateway-apps':
        return json(response, 200, await gatewayApps.list(await savedToolConfig(), { refresh: url.searchParams.get('refresh') === '1' }));
      case 'POST /api/mcp-auth/sign-in':
      case 'POST /api/mcp-auth/sign-out': {
        const { resource } = await body(request, 8192);
        const result = endpoint.endsWith('/sign-in') ? await oauth.start(resource, port, await savedToolConfig()) : await oauth.end(resource);
        if (result.status === 429) response.setHeader('Retry-After', '2');
        return json(response, result.status, result.body);
      }
      case 'GET /api/config':
        return json(response, 200, configSnapshot());
      case 'GET /api/adaptive/availability': {
        const caps = activeCaps({ readOnly: true });
        return json(response, 200, availability(configSnapshot({ readOnly: true }), (snapshot, cls, index) => primaryCapacity(snapshot, cls, index, caps)));
      }
      case 'PUT /api/adaptive/all': {
        const action = workspaceRequest(await body(request, adaptiveBody));
        if (action.action === 'retry') await finishStop(action.id);
        else {
          const caps = activeCaps({ readOnly: true });
          const pending = await setWorkspace(action, (snapshot, cls, index) => primaryCapacity(snapshot, cls, index, caps));
          if (action.action === 'set' && (action.mode === 'experiment' || action.mode === 'automatic')) catalogs.refresh();
          for (const id of pending) {
            // A failed write remains pending. A concurrent newer choice already retired its ID.
            await finishStop(id).catch(() => {});
          }
        }
        return json(response, 200, { ok: true });
      }
      case 'GET /api/adaptive': {
        const name = className(url.searchParams.get('class'));
        return json(response, 200, viewFor(name));
      }
      case 'PUT /api/adaptive': {
        const { name, revision, configRevision, action } = adaptiveRequest(await body(request, adaptiveBody));
        await adaptiveAction(name, revision, configRevision, action, primaryCapacity);
        return json(response, 200, viewFor(name));
      }
      case 'GET /api/adaptive/evidence': {
        const run = url.searchParams.get('run') ?? '';
        if (!runIdPattern.test(run)) throw new HttpError(400, 'Invalid run');
        return json(response, 200, evidenceFor(run));
      }
      case 'POST /api/adaptive/evidence': {
        const input = evidenceRequest(await body(request, adaptiveBody));
        const { changed } = await recordEvidence(input, Date.now(), primaryCapacity);
        return json(response, 200, { changed, ...evidenceFor(input.run) });
      }
      case 'POST /api/class-tools': {
        const { config } = await body(request);
        let draft: Config;
        try { draft = validateClassToolsDraft(config); }
        catch (error) {
          if (!(error instanceof ConfigError)) throw error;
          return json(response, 400, { error: error.message, field: error.path });
        }
        const saved = await savedToolConfig();
        oauth.scheduleProbes(saved, true);
        return json(response, 200, classToolsView(draft, saved ?? empty, readMcpAuthIndex().servers,
          readRuns(Number.MAX_SAFE_INTEGER, { readOnly: true }), oauth.supported));
      }
      case 'PUT /api/config': {
        const { config, revision } = await body(request);
        return withConfigWrite(async () => {
          const previousSnapshot = configSnapshot();
          if (previousSnapshot.revision !== revision) {
            throw new HttpError(409, 'config.json changed. Copy any edits you want to keep, then Discard to reload.');
          }
          let validated: Config;
          try {
            validated = validateConfig(config);
          } catch (error) {
            if (!(error instanceof ConfigError) || (!/^(?:toolServers\b|toolSets\b|classes\[\d+\]\.(?:tools|fusion)\b)/.test(error.path) &&
                !isGroupConfigError(error.path, config))) throw error;
            return json(response, 400, { error: error.message, field: error.path, configPath: configPath() });
          }
          for (const [classIndex, cls] of validated.classes.entries()) {
            const routeIndex = cls.routes.findIndex(route => route.model.startsWith('opencode/'));
            if (routeIndex !== -1) {
              throw new ConfigError(`classes[${classIndex}].routes[${routeIndex}].model`,
                'Pay-as-you-go OpenCode Zen models are outside the Go subscription');
            }
          }
          const prevHttp = new Map((previousSnapshot.config.toolServers ?? []).flatMap(server =>
            server.type === 'http' ? [[server.name, canonicalUrl(server.url)!]] : []));
          const nextHttp = new Map((validated.toolServers ?? []).flatMap(server =>
            server.type === 'http' ? [[server.name, canonicalUrl(server.url)!]] : []));
          // Retire edited route bindings before the new routes can run.
          await reconcileSavedRoutes(validated);
          saveConfig(validated);
          await indexSavedTools();
          for (const [name, oldUrl] of prevHttp) {
            if (nextHttp.get(name) !== oldUrl) gatewayApps.invalidate(oldUrl);
          }
          for (const [name, newUrl] of nextHttp) {
            if (prevHttp.get(name) !== newUrl) gatewayApps.invalidate(newUrl);
          }
          report = undefined;
          const next = configSnapshot();
          catalogs.refresh(undefined, true);
          return json(response, 200, next);
        });
      }
      case 'GET /api/templates':
        return json(response, 200, listTemplates());
      case 'GET /api/claude-refusals': {
        const { config, revision } = configSnapshot();
        const accounts = config.accounts.filter(account => account.provider === 'claude').map(absoluteAccount);
        const rows = readClaudePreflights(accounts).map(row => ({
          ...row,
          signIn: claudeSignIn(row.runRefusal?.kind)
            ? signInInstructions(accounts.find(account => account.id === row.id)!) : undefined,
        }));
        return json(response, 200, { revision, accounts: rows });
      }
      case 'GET /api/runs':
        return json(response, 200, readRuns(200).map(listedRun));
      case 'GET /api/run': {
        // One run of any age, so results can open evidence older than the latest 200.
        const id = url.searchParams.get('run') ?? '';
        if (!runIdPattern.test(id)) throw new HttpError(400, 'Invalid run');
        const run = readRuns(Number.MAX_SAFE_INTEGER, { readOnly: true }).find(item => item.run === id);
        if (!run) throw new HttpError(404, 'Run not found');
        return json(response, 200, listedRun(run));
      }
      case 'GET /api/timeline':
      case 'GET /api/log': {
        const run = url.searchParams.get('run') ?? '';
        if (!runIdPattern.test(run)) throw new HttpError(400, 'Invalid run');
        if (endpoint === 'GET /api/log') {
          const log = readProviderLog(run);
          if (log) return json(response, 200, log);
        } else {
          const events = readTimeline(run);
          if (events) return json(response, 200, { events, rawLog: hasProviderLog(run) });
        }
        throw new HttpError(404, 'No timeline kept for this run');
      }
      case 'GET /api/doctor':
        return json(response, 200, await check());
      case 'POST /api/account-check': {
        const { account, revision } = await body(request);
        if (typeof account !== 'string') throw new HttpError(400, 'Expected a saved account ID.');
        return json(response, 200, await check(account, revision));
      }
      case 'POST /api/account-sign-in': {
        const { account, revision, confirmed, proof } = await body(request);
        if (confirmed !== true) throw new HttpError(400, 'Confirm before copying the sign-in.');
        const saved = savedAccount(configSnapshot(), account, revision);
        const copied = await copySignIn(absoluteAccount(saved), recoverySecret, proof,
          () => configSnapshot().revision === revision).catch(() => false);
        if (!copied) throw new HttpError(409, 'Couldn’t copy the sign-in. Sign in from Terminal or check again.');
        if (report && report.revision === revision) report.result.accounts = report.result.accounts.filter(row => row.id !== account);
        return json(response, 200, { copied: true });
      }
      case 'GET /api/models': {
        const account = url.searchParams.get('account') ?? '';
        const snapshot = configSnapshot({ readOnly: true });
        const target = snapshot.config.accounts.find(item => item.id === account);
        if (!target) throw new HttpError(422, 'Model list unavailable');
        const models = catalogs.read(target);
        if (!models) {
          response.setHeader('Retry-After', '2');
          throw new HttpError(429, 'Other model lists are loading. Try again in a moment.');
        }
        const result = await models.catch(() => { throw new HttpError(422, 'Model list unavailable'); });
        if (configSnapshot({ readOnly: true }).revision !== snapshot.revision) throw new HttpError(409, 'Saved classes changed.');
        return json(response, 200, result);
      }
      case 'POST /api/discover': {
        const { accounts } = await body(request);
        if (!validAccounts(accounts)) throw new HttpError(400, 'Invalid accounts');
        if (discovering) {
          response.setHeader('Retry-After', '2');
          throw new HttpError(429, 'Already finding accounts.');
        }
        discovering = true;
        try {
          const rows = await discoverAccounts(accounts);
          const saved = configSnapshot().config.accounts;
          return json(response, 200, rows.map(row => {
            const account = saved.find(account => account.id === row.configuredAs &&
              accounts.some(draft => connection(draft) === connection(account)));
            return account?.provider === 'opencode-go'
              ? { ...row, reuse: reuseOffer(absoluteAccount(account), recoverySecret) ?? null } : row;
          }));
        } finally {
          discovering = false;
        }
      }
      case 'POST /api/route-status': {
        const { selected, accounts, includeCapabilities, groups } = statusDraft(await body(request));
        const checked = report
          ? { ...report.result, accounts: report.result.accounts.filter(result =>
            accounts.some(account => account.id === result.id && report?.connections.has(connection(account)))) }
          : { configPath: configPath(), configured: false, accounts: [], warnings: [], hostBuildWarnings: [], hostTools: [], mcpSignIns: [] };
        const detection = includeCapabilities
          ? new Map(accounts.map(account => [account, detectCapabilities(account)])) : undefined;
        const routes = selected ? routeStatus(selected, checked, accounts, detection, groups) : [];
        return json(response, 200, detection ? {
          routes, capabilities: accounts.map(account => [account.id, detection.get(account)]),
        } : routes);
      }
      case 'GET /api/analytics': {
        const period = url.searchParams.get('period') ?? 'today';
        const capRun = url.searchParams.get('capRun') ?? undefined;
        const capAttemptParam = url.searchParams.get('capAttempt');
        const capAttempt = capAttemptParam === null ? undefined : Number(capAttemptParam);
        if (!['today', 'yesterday', 'week'].includes(period) ||
          (capRun !== undefined && (!capRun || capRun.length > 128)) ||
          (capAttempt !== undefined && (capRun === undefined || !/^\d+$/.test(capAttemptParam!) || !Number.isSafeInteger(capAttempt)))) {
          throw new HttpError(400, 'Invalid Analytics range');
        }
        const history = analyticsHistory(period, capRun, undefined, capAttempt);
        if (!history) throw new HttpError(404, 'Cap-reporting run not found');
        return json(response, 200, history);
      }
      case 'GET /api/usage':
      case 'POST /api/usage':
        return json(response, 200, await usage(request.method === 'POST', url.searchParams.get('account') ?? undefined));
      case 'GET /api/cli-versions':
      case 'POST /api/cli-versions':
        return json(response, 200, await cli.list(configSnapshot().config.accounts, request.method === 'POST'));
      case 'GET /api/hosts': {
        const statuses = hostStatuses();
        return json(response, 200, {
          hostBuildWarnings: staleHostWarnings(),
          binaries: {
            switchboard: findBinary('switchboard'),
            switchboardClaude: findBinary('switchboard-claude'),
          },
          path: process.env.PATH ?? '',
          classes: configSnapshot().config.classes.map(cls => cls.name),
          hosts: hosts.map(host => ({ ...host, status: statuses[host.id] })),
        });
      }
      case 'POST /api/cli-update': {
        const { tool, confirmActive, confirmMajor, whenIdle } = await body(request);
        if (typeof tool !== 'string' ||
            [confirmActive, confirmMajor, whenIdle].some(choice => choice !== undefined && typeof choice !== 'boolean')) {
          throw new HttpError(400, 'Expected a saved CLI tool and optional boolean choices.');
        }
        if (confirmActive && whenIdle) {
          throw new HttpError(400, 'Choose to update now or once the runs finish, not both.');
        }
        const { config, revision } = configSnapshot();
        const result = await cli.update(config.accounts, tool,
          { confirmActive: confirmActive === true, confirmMajor: confirmMajor === true, whenIdle: whenIdle === true },
          () => configSnapshot().revision === revision);
        return json(response, result.status, result.data);
      }
      case 'POST /api/cli-update-cancel': {
        const { tool } = await body(request);
        if (typeof tool !== 'string') throw new HttpError(400, 'Expected a CLI tool.');
        if (!await cli.cancelWait(tool)) {
          throw new HttpError(409, 'This CLI has no waiting update. It may have just started.');
        }
        return json(response, 200, { cancelled: true });
      }
      case 'POST /api/cli-dismiss': {
        const { tool, version } = await body(request);
        if (typeof tool !== 'string' || typeof version !== 'string' ||
            !await cli.dismissVersion(configSnapshot().config.accounts, tool, version)) {
          throw new HttpError(400, 'Expected a saved CLI tool and its current notice version.');
        }
        return json(response, 200, { dismissed: true });
      }
      default:
        return json(response, 404, { error: 'Unknown request' });
    }
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 5_000 }, (request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (response.destroyed) return;
      if (error instanceof HttpError) {
        if (error.status === 413) return rejectLarge(request, response, error.message);
        return json(response, error.status, { error: error.message });
      }
      if (error instanceof ToolAddError) return json(response, error.status, { error: error.code, ...error.details });
      if (error instanceof CredentialConflict) return json(response, 409, { error: error.message });
      if (error instanceof AdaptiveConflict) return json(response, 409, { error: error.message });
      if (error instanceof AdaptiveInvalid) return json(response, 400, { error: error.message });
      if (error instanceof AdaptiveStateError) return json(response, 409, { error: 'Adaptive Thinking couldn’t read its saved state.' });
      if (error instanceof SecretStoreError) return json(response, 400, { error: error.code });
      if (error instanceof ConfigError) {
        return json(response, 422, { error: error.message, field: error.path, configPath: configPath() });
      }
      return json(response, 500, { error: 'Switchboard could not complete the request.' });
    });
  });
  let sweep: Promise<number> | undefined;
  function sweepToolAdds() {
    sweep ??= sweepStagedCredentials(mcpAuth?.now?.() ?? Date.now(), mcpAuth).finally(() => { sweep = undefined; });
    return sweep;
  }
  server.once('listening', () => {
    const capacity = capacityScheduler(async (account, snapshot, members) => {
      await check(account.id, snapshot.revision, { coalesceFull: true });
      // Revalidate levels and pinned CLI versions before a scheduled resume.
      for (const item of snapshot.config.accounts) {
        if (!members.has(item.id) || item.provider === 'agy') continue;
        const pending = catalogs.read(item, true);
        if (!pending) throw new Error('Model checks busy');
        await pending;
      }
    }, primaryCapacity);
    server.once('close', capacity.close);
    server.once('close', catalogs.close);
    server.once('close', cli.installWhenIdle(() => configSnapshot({ readOnly: true }), cliIdle).close);
    catalogs.refresh();
    void capacity.run();
    const run = () => { void sweepToolAdds().catch(() => {}); };
    const timer = setInterval(run, 60 * 60_000).unref();
    server.once('close', () => clearInterval(timer));
    run();
  });
  return { server, connectKey: access.connectKey };
}

function validatePort(port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid port: expected an integer between 1 and 65535');
  }
}

export async function startUi({ port = defaultUiPort, latest }: { port?: number; latest?: LatestLookup } = {}) {
  validatePort(port);
  const secret = uiSecret(port, true);
  if (!secret) throw new Error('Switchboard could not load the settings secret');
  const origin = `http://${loopback}:${port}`;
  const access = uiAccess(secret);
  const url = `${origin}/connect#${access.connectKey}`;
  const { server } = createUiServer({ latest, secret });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, loopback, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    if (!await access.find(origin)) {
      throw new Error(`Port ${port} is already in use on ${loopback}. Pass --port N to use a different port.`);
    }
  }
  console.log(url);
}

export async function stopUi(port = defaultUiPort) {
  validatePort(port);
  const secret = uiSecret(port);
  const running = secret && await uiAccess(secret).find(`http://${loopback}:${port}`);
  if (!running) throw new Error(`No Switchboard settings server for this state directory on port ${port}.`);
  await running.stop();
  console.log(`Stopped Switchboard settings on port ${port}.`);
}

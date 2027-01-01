// CLI arguments and stream parsing adapted from rodolfonobrega/agentbridge
// @4cbffb1, src/adapters/claude.ts (MIT). Control requests follow Claude Code.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { object } from '../config.js';
import { redact, redacted } from '../redact.js';
import type { Account, Adapter, Attempt, Failure, Job, Model, NormEvent, Preflight, Route, TokenCounts, Window } from '../types.js';
import { counter, counts, requestId, totalCounts } from '../usage.js';
import { cap, claudeFailure, outage } from './errors.js';
import { collect, launch, probeMs, processFailure, ProviderError, type Process } from './process.js';
import { claudeLaunchPolicy, claudeOutage, claudeRefusal, dictionary, verifyClaudeSettings, verifyClaudeVersion,
  type ClaudeLaunch, type ClaudeLaunchPolicy } from './claude-policy.js';
import { date, effortRejected, failed, json, latestReset, preflightError, records, resumeId, strings, text, validateModel } from './shared.js';

const streamArgs = ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose'];
const probeArgs = [
  ...streamArgs, '--tools', '', '--disable-slash-commands',
  '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-session-persistence',
];

type Identity = { email: string; organization: string; subscriptionLabel: string };
export type ClaudeBinding = { policy: ClaudeLaunchPolicy; identity: Identity };

class SignedOut extends ProviderError {
  constructor() {
    super(claudeRefusal('sign in to the selected Claude configuration directory with a claude.ai subscription.', 'signed_out').failure);
  }
}

function normalized(value: unknown) {
  return text(value)?.trim().normalize('NFC').toLowerCase() || undefined;
}

const usageDiagnosticFields = new Set([
  'rate_limits_available', 'rate_limits', 'five_hour', 'seven_day', 'model_scoped',
  'extra_usage', 'spend', 'is_enabled', 'enabled', 'utilization', 'monthly_limit',
  'used_credits', 'credits_can_pay', 'resets_at',
  'subtype', 'response', // Preserve the control envelope for unsuccessful requests.
]);

function usageDiagnostic(payload: Record<string, unknown>): string {
  try {
    const diagnostic = JSON.stringify(payload, (key, value: unknown) => {
      if (key === 'subtype') return value === 'success' || value === 'error' ? value : redacted;
      if (key === 'response' && !dictionary(value)) return redacted;
      if (Array.isArray(value)) return key === 'model_scoped' ? value.filter(dictionary) : redacted;
      if (typeof value === 'string') {
        if (['yes', 'no', 'true', 'false', 'success', 'error'].includes(value)) return value;
        if (key === 'resets_at' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return value;
        return redacted;
      }
      if (!dictionary(value)) return value;
      return Object.fromEntries(Object.entries(value).filter(([field]) => usageDiagnosticFields.has(field)));
    });
    return diagnostic.length > 4096 ? `${diagnostic.slice(0, 4096)}…` : diagnostic;
  } catch {
    return '[payload omitted: could not safely record]';
  }
}

async function authenticate(policy: ClaudeLaunch, signal?: AbortSignal): Promise<Identity> {
  policy.verify();
  const status = await collect(policy.account, [...policy.settingsArgs, 'auth', 'status', '--json'], {
    cwd: policy.cwd, env: policy.env, signal, maxOutputBytes: 64 * 1024,
  });
  if (status.aborted) throw claudeRefusal('the sign-in check was cancelled.');
  const auth = json(status.output);
  if (status.code === 1 && auth.loggedIn === false) throw new SignedOut();
  if (status.code !== 0 || auth.loggedIn !== true || auth.authMethod !== 'claude.ai' || auth.storedClaudeAiLogin !== true ||
      auth.apiProvider !== 'firstParty' || (auth.apiKeySource !== undefined && auth.apiKeySource !== 'none')) {
    throw claudeRefusal('sign in to the selected Claude configuration directory with a claude.ai subscription.', 'signed_out');
  }
  if (auth.organizationSignInOrgId !== undefined || ['team', 'enterprise'].includes(String(auth.subscriptionType))) {
    throw claudeRefusal('this account can load organization-managed routing. Use an unmanaged Claude subscription.');
  }
  const email = normalized(auth.email), organization = normalized(auth.orgName);
  const subscription = normalized(auth.subscriptionType);
  if (auth.configDirectory !== policy.account.home || !email || !organization || !subscription ||
      !['pro', 'max'].includes(subscription) || !text(auth.orgId) ||
      (auth.storedLoginOrganizationUuid !== undefined && auth.orgId !== auth.storedLoginOrganizationUuid)) {
    throw claudeRefusal('the CLI did not confirm the selected subscription identity. Sign in again to that directory.', 'identity_mismatch');
  }
  // Claude's print process labels the Max 20x tier "Claude Ultra".
  const subscriptionLabel = subscription === 'max' && normalized(auth.planTier) === 'max_20x'
    ? 'claude ultra' : `claude ${subscription}`;
  return { email, organization, subscriptionLabel };
}

async function handshake(child: Process, lines: AsyncIterator<string>, policy: ClaudeLaunch, identity: Identity,
  usage: boolean, signal?: AbortSignal) {
  let step = 'initialize';
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; child.stop(); }, probeMs).unref();
  async function request(subtype: string) {
    step = subtype;
    const id = randomUUID();
    const kind = subtype === 'get_usage' ? 'unreadable' : 'route_policy';
    child.send({ type: 'control_request', request_id: id, request: {
      subtype, ...(subtype === 'get_usage' && { skip_behaviors: true }),
    } });
    for (;;) {
      const line = await lines.next();
      if (line.done || child.signal.aborted) throw claudeRefusal('Claude exited during its control handshake. Check the selected CLI and sign-in.', kind);
      const event = json(line.value);
      if (typeof event.type !== 'string' || Buffer.byteLength(line.value) > 1024 ** 2) {
        throw claudeRefusal('the CLI returned a malformed control frame. Check the selected CLI.', kind);
      }
      if (event.type === 'result') throw claudeRefusal('Claude exited before verifying the route. Check the sign-in or resume session.', kind);
      if (event.type !== 'control_response') continue;
      const response = object(event.response);
      if (response.request_id !== id) continue;
      if (response.subtype !== 'success' || !dictionary(response.response)) {
        const refusal = claudeRefusal(`the CLI did not confirm ${step}. Check the selected CLI and sign-in.`, kind);
        if (subtype === 'get_usage') refusal.failure.claudeUsageDiagnostic = usageDiagnostic(response);
        throw refusal;
      }
      return response.response;
    }
  }
  try {
    const models = await request('initialize');
    verifyClaudeVersion(models.claude_code_version, policy.version);
    const account = object(models.account);
    if (models.auth_conflict !== undefined || account.apiProvider !== 'firstParty' ||
        (account.apiKeySource !== undefined && account.apiKeySource !== 'none') ||
        (account.tokenSource !== undefined && account.tokenSource !== 'claude.ai') ||
        normalized(account.email) !== identity.email || normalized(account.organization) !== identity.organization ||
        normalized(account.subscriptionType) !== identity.subscriptionLabel) {
      throw claudeRefusal('the CLI subscription identity differs from sign-in or could not be confirmed. Sign in again to the selected directory.',
        'identity_mismatch');
    }
    const override = verifyClaudeSettings(await request('get_settings'), policy);
    const allowance = usage ? await request('get_usage') : undefined;
    policy.verify();
    if (child.signal.aborted || signal?.aborted) throw claudeRefusal('the CLI stopped before the route was verified.');
    const setting = policy.effortOverride ?? override;
    return { models, usage: allowance, cliVersion: policy.version, effortOverride: !!setting, setting };
  } catch (error) {
    if (signal?.aborted) throw claudeRefusal('the control handshake was cancelled.');
    if (timedOut) throw claudeOutage(`the CLI timed out during ${step}. Retry shortly; the host may be overloaded.`);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export function claudeProbeArgs(policy: ClaudeLaunch): string[] {
  return [...policy.settingsArgs, ...probeArgs];
}

async function controls(policy: ClaudeLaunch, identity: Identity, usage: boolean, signal?: AbortSignal) {
  policy.verify();
  const child = launch(policy.account, claudeProbeArgs(policy), { cwd: policy.cwd, env: policy.env, signal });
  try {
    return await handshake(child, child.lines[Symbol.asyncIterator](), policy, identity, usage, signal);
  } finally {
    child.stop();
    await child.closed;
  }
}

function modelsFrom(response: Record<string, unknown>) {
  const models = new Map<string, Model>();
  const resolved = new Map<string, string>();
  for (const entry of records(response.models)) {
    const value = text(entry.value);
    const id = text(entry.resolvedModel) ?? value;
    if (!id) continue;
    const efforts = strings(entry.supportedEffortLevels);
    const label = text(entry.displayName) ?? id;
    // 2.1.348 omitted both root init.effort and result.effort at Low and Medium.
    // No verified stream version yet. A saved session's assistant.effort is insufficient.
    const rank = ['low', 'medium', 'high', 'xhigh', 'max'];
    const ordered = efforts.every(level => rank.includes(level)) ? rank.filter(level => efforts.includes(level)) : [];
    const comparison = { exactModel: id, ordered, confirmable: false };
    if (value && value !== 'default') {
      models.set(value, { id: value, label, efforts, comparison });
      resolved.set(value, id);
    }
    models.set(id, { id, label, efforts, comparison });
  }
  return { models: [...models.values()], resolved };
}

export function claudeAllowance(response: Record<string, unknown>, model: string) {
  const usage = response.rate_limits;
  if (!dictionary(usage)) {
    const failure: Failure = {
      ...outage('Claude Code returned no subscription usage data'),
      claudeRefusalKind: 'unreadable',
      claudeUsageDiagnostic: usageDiagnostic(response),
    };
    return { windows: [], failure };
  }
  const extra = object(usage.extra_usage);
  const spend = object(usage.spend);
  const scopes = [
    { name: 'five_hour', scope: '*', ...object(usage.five_hour) },
    { name: 'seven_day', scope: '*', ...object(usage.seven_day) },
    ...records(usage.model_scoped).filter(entry => text(entry.display_name)).map(entry => ({
      name: String(entry.display_name), scope: model, ...entry,
    })),
    ...['opus', 'sonnet'].map(family => ({
      name: `seven_day_${family}`, scope: model, ...object(usage[`seven_day_${family}`]),
    })),
  ] as Array<{ name: string; scope: string; utilization?: number; resets_at?: unknown }>;
  const family = (name: string) => name.split('_').at(-1)!.toLowerCase();
  const windows: Window[] = scopes.filter(scope => typeof scope.utilization === 'number').map(scope => ({
    name: scope.name, remainingPercent: 100 - scope.utilization!, resetAt: date(scope.resets_at),
    appliesTo: scope.scope === '*' ? undefined : { family: family(scope.name) },
  }));
  const capped = scopes.filter(scope => Number(scope.utilization) >= 100 &&
    (scope.scope === '*' || model.toLowerCase().includes(family(scope.name))));
  const overageUnverified = extra.is_enabled !== false || (spend.enabled !== undefined && spend.enabled !== false);
  let failure: Failure | undefined;
  if (extra.is_enabled === true || spend.enabled === true || (text(extra.credits_can_pay) && extra.credits_can_pay !== 'no')) {
    failure = failed('Claude extra usage or spend is enabled', {
      alarm: true, usageFailure: 'paid_usage_enabled', claudeUsageDiagnostic: usageDiagnostic(response),
      claudeRefusalKind: spend.enabled === true ? 'spend_on' : 'overage_on',
    });
  } else if (overageUnverified || response.rate_limits_available === false) {
    failure = { ...outage('Claude overage settings could not be confirmed'),
      usageFailure: overageUnverified ? 'extra_usage_unverified' : undefined,
      claudeRefusalKind: 'unreadable',
      claudeUsageDiagnostic: usageDiagnostic(response) };
  } else if (capped.length) {
    const accountWindows = capped.filter(scope => scope.scope === '*');
    const scoped = accountWindows.length ? accountWindows : capped;
    failure = { ...cap('Claude usage window exhausted', latestReset(scoped.map(scope => date(scope.resets_at))), scoped[0].scope),
      claudeRefusalKind: 'usage_cap' };
  }
  return { windows, failure };
}

export function claudeTurnArgs(route: Route, policy: ClaudeLaunch, session?: string): string[] {
  const args = [
    ...policy.settingsArgs,
    ...policy.mcpArgs,
    ...streamArgs,
    '--permission-mode', 'bypassPermissions',
    '--model', route.model,
  ];
  if (route.effort) args.push('--effort', route.effort);
  args.push(...policy.forwarded);
  if (session) args.push('--resume', session);
  return args;
}

const readOnlyTools = ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch'];

// `--tools` removes every other tool, and `dontAsk` denies anything that isn't pre-approved.
// A read-only turn never resumes, because an earlier conversation could carry wider permissions.
// It isn't saved either, because its prompt can hold issue text or a diff.
export function claudeReadOnlyTurnArgs(route: Route, policy: ClaudeLaunch): string[] {
  const tools = readOnlyTools.join(',');
  const args = [
    ...policy.settingsArgs,
    ...policy.mcpArgs,
    ...streamArgs,
    '--permission-mode', 'dontAsk',
    '--tools', tools,
    '--allowedTools', tools,
    '--disable-slash-commands', '--no-session-persistence',
    '--model', route.model,
  ];
  if (route.effort) args.push('--effort', route.effort);
  args.push(...policy.forwarded);
  return args;
}

/** Fails closed: a missing field in the init event is as bad as a wrong one. */
function heldToReadOnly(init: Record<string, unknown>): boolean {
  return Array.isArray(init.tools) && init.tools.every(tool => readOnlyTools.includes(tool)) &&
    Array.isArray(init.mcp_servers) && !init.mcp_servers.length && init.permissionMode === 'dontAsk';
}

export function claudeNoToolsTurnArgs(route: Route, policy: ClaudeLaunch): string[] {
  const args = [...claudeProbeArgs(policy), '--model', route.model];
  if (route.effort) args.push('--effort', route.effort);
  return args;
}

function input(job: Job) {
  const original = object(job.claudeInput?.message);
  let content: unknown = job.prompt;
  if (Array.isArray(original.content)) {
    const previous = records(original.content).filter(block => block.type === 'text')
      .map(block => text(block.text) ?? '').join('\n');
    content = previous === job.prompt ? original.content
      : job.prompt.startsWith(previous)
        ? [...original.content, { type: 'text', text: job.prompt.slice(previous.length) }]
        : [{ type: 'text', text: job.prompt }];
  }
  return { ...job.claudeInput, type: 'user', message: { role: 'user', content } };
}

function tokenCounts(raw: unknown): TokenCounts {
  const value = object(raw);
  return counts(value.input_tokens, value.output_tokens, value.cache_creation_input_tokens, value.cache_read_input_tokens);
}

async function run(account: Account, route: Route, job: Job, emit: (event: NormEvent) => void,
  observeSession?: (id: string) => void, binding?: ClaudeBinding): Promise<Attempt> {
  if (!binding || binding.policy.accountId !== account.id) {
    return { ...claudeRefusal('the selected subscription was not bound during preflight. Retry the route.').failure,
      sideEffects: 'none', uncertainActions: [] };
  }
  let sent = false;
  try {
    return await binding.policy.use(job.signal, async policy => {
      const args = job.readOnly ? claudeReadOnlyTurnArgs(route, policy)
        : job.noTools ? claudeNoToolsTurnArgs(route, policy) : claudeTurnArgs(route, policy, resumeId(job, account));
      const process = launch(policy.account, args, {
        cwd: policy.cwd, env: policy.env, signal: job.signal,
      });
      const lines = process.lines[Symbol.asyncIterator]();
      try {
        const response = await handshake(process, lines, policy, binding.identity, true, job.signal);
        const { failure } = claudeAllowance(response.usage!, route.model);
        if (failure) {
          if (failure.outcome === 'cap' || failure.alarm) throw new ProviderError(failure);
          const refusal = claudeRefusal('the execution CLI could not confirm the included allowance. Check Claude usage settings.', 'unreadable');
          refusal.failure.claudeUsageDiagnostic = failure.claudeUsageDiagnostic;
          throw refusal;
        }
        if (job.requestedVersion && (policy.version !== job.requestedVersion || response.effortOverride)) {
          return { ...failed('Claude trial settings changed before execution'), sideEffects: 'none', uncertainActions: [],
            setting: response.setting, reportedVersion: policy.version,
            trialIssue: response.effortOverride ? 'override' : 'version_changed' };
        }
        if (job.signal?.aborted || process.signal.aborted) throw claudeRefusal('the turn stopped before sending the prompt.');
        process.send(input(job));
        sent = true;
        return await runTurn(process, lines, policy, binding.identity, route, job, emit, observeSession);
      } catch (error) {
        if (!sent && job.requestedVersion && error instanceof ProviderError) {
          const issue = effortRejected(process.stderr()) ? 'rejected'
            : /version|executable/.test(error.failure.reason) ? 'version_unknown' : undefined;
          if (issue) return { ...error.failure, sideEffects: 'none', uncertainActions: [], trialIssue: issue };
        }
        throw error;
      } finally {
        process.stop();
        await process.closed;
      }
    });
  } catch (error) {
    if (sent) throw error;
    const failure = error instanceof ProviderError ? error.failure
      : claudeRefusal('the CLI could not safely start. Check the selected CLI and settings.').failure;
    return { ...failure, sideEffects: 'none', uncertainActions: [],
      trialIssue: job.requestedVersion && /version|executable/.test(failure.reason) ? 'version_unknown' : undefined };
  }
}

async function runTurn(process: Process, lines: AsyncIterableIterator<string>, policy: ClaudeLaunch, identity: Identity,
  route: Route, job: Job, emit: (event: NormEvent) => void, observeSession?: (id: string) => void): Promise<Attempt> {
  let providerSession: string | undefined;
  let apiKeySource: string | undefined;
  let root: string | undefined;
  const models = new Set<unknown>();
  const levels = new Set<unknown>();
  let finalText = '';
  let result: Record<string, unknown> | undefined;
  let conflictingResult = false;
  let failure: Failure | undefined;
  let availableTools = new Set<string>();
  const reported = new Set<string>();
  function tool(block: Record<string, unknown>, result?: Record<string, unknown>) {
    const id = text(block.id);
    if (id && reported.has(id)) return;
    if (id) reported.add(id);
    const name = text(block.name) ?? 'unknown Claude tool';
    const output = text(result?.content) ?? records(result?.content)
      .filter(part => part.type === 'text').slice(0, 4).map(part => text(part.text) ?? '').join('\n');
    emit({ type: 'tool', tool: {
      id, name, input: block.input, providerKind: 'claude',
      verifiedCompletion: Boolean(result && availableTools.has(name)),
      output: redact(output).slice(0, 800),
    } });
  }
  const unfinished = new Map<string, Record<string, unknown>>();
  const pending = new Map<string, Record<string, unknown>>();
  const responses = new Map<string, TokenCounts>();
  const activeResponses = new Map<string | undefined, string>();
  const requestIds = new Set<string>();
  function recordUsage(id: string | undefined, usage: unknown) {
    if (id) responses.set(id, { ...responses.get(id), ...tokenCounts(usage) });
  }
  for await (const line of lines) {
    const event = json(line);
    const type = text(event.type);
    if (!type || type.startsWith('control_')) continue;
    const session = text(event.session_id);
    if (session) observeSession?.(session);
    const top = event.parent_tool_use_id == null;
    if (top && type === 'system' && event.subtype === 'init') root ??= session;
    const onRoot = top && !!root && session === root;
    providerSession ||= session;
    if (type === 'assistant' || type === 'stream_event' || type === 'result') {
      const id = requestId(event.request_id ?? event.requestId);
      if (id) requestIds.add(id);
    }
    if (type === 'system' && event.subtype === 'init') {
      apiKeySource = text(event.apiKeySource);
      if (apiKeySource !== 'none') {
        failure = failed('Claude init did not confirm subscription authentication', { alarm: true });
        process.stop();
        break;
      }
      if (job.readOnly && !heldToReadOnly(event)) {
        failure = failed('Claude did not confirm read-only limits', { alarm: true });
        process.stop();
        break;
      }
      if (onRoot && event.effort !== undefined) levels.add(event.effort);
      availableTools = new Set(strings(event.tools));
    }
    if (type === 'rate_limit_event') {
      failure = claudeFailure(event, '', route.model);
      emit({ type: 'claude', raw: event });
      if (failure) {
        process.stop();
        break;
      }
      continue;
    }
    if (type === 'assistant') {
      const message = object(event.message);
      if (message.model !== '<synthetic>') recordUsage(text(message.id), message.usage);
      if (onRoot && message.model !== '<synthetic>' && event.isSynthetic !== true && message.model !== undefined) {
        models.add(message.model);
      }
      const blocks = records(message.content);
      for (const block of blocks) {
        if (block.type === 'tool_use') {
          const id = text(block.id);
          if (!id || !providerSession || event.session_id !== providerSession) tool(block);
          else {
            unfinished.delete(id);
            if (!reported.has(id) && !pending.has(id)) {
              pending.set(id, block);
              process.toolStarted(id);
              // The timeline sees the call now. Routing waits for a verified result.
              emit({ type: 'tool_start', tool: { id, name: text(block.name) ?? 'unknown Claude tool', input: block.input } });
            }
          }
        }
      }
      const reply = blocks.filter(block => block.type === 'text').map(block => text(block.text) ?? '').join('');
      if (reply) {
        finalText = reply;
        emit({ type: 'text', text: reply });
      }
    }
    if (type === 'user' && providerSession && event.session_id === providerSession) {
      const message = object(event.message);
      for (const block of records(message.content)) {
        const id = text(block.tool_use_id);
        if (message.role !== 'user' || block.type !== 'tool_result' || !id) continue;
        const call = pending.get(id);
        if (call) {
          pending.delete(id);
          process.toolFinished(id);
          tool(call, block);
        }
        const content = block.content;
        const output = typeof content === 'string' ? content : Array.isArray(content)
          ? records(content).filter(part => part.type === 'text').map(part => text(part.text) ?? '').join('\n')
          : undefined;
        emit({ type: 'tool_end', id, ok: block.is_error !== true, output });
      }
    }
    if (type === 'stream_event') {
      const stream = object(event.event);
      const parent = text(event.parent_tool_use_id);
      if (stream.type === 'message_start') {
        const message = object(stream.message);
        const id = text(message.id);
        if (id) {
          activeResponses.set(parent, id);
          recordUsage(id, message.usage);
        }
      } else if (stream.type === 'message_delta') {
        recordUsage(activeResponses.get(parent), stream.usage);
      } else if (stream.type === 'message_stop') {
        activeResponses.delete(parent);
      }
      if (stream.type === 'content_block_start' && object(stream.content_block).type === 'tool_use') {
        const block = object(stream.content_block);
        const id = text(block.id);
        if (id && !pending.has(id) && !reported.has(id)) unfinished.set(id, block);
        else if (!id) tool(block);
      }
    }
    if (type === 'result') {
      if (!top || (root && session && session !== root)) continue;
      process.toolsFinished();
      if (result && (object(result.usage).thinking_tokens !== object(event.usage).thinking_tokens ||
          object(result.usage).output_tokens !== object(event.usage).output_tokens || result.session_id !== session)) conflictingResult = true;
      result = event;
      finalText = text(event.result) ?? finalText;
      if (onRoot && event.effort !== undefined) levels.add(event.effort);
      if (event.is_error === true) {
        failure = claudeFailure(event, [event.result, ...strings(event.errors)].join('\n'), route.model)
          ?? failed(strings(event.errors).some(message => message.includes('No conversation found'))
            ? 'No conversation found' : 'Claude returned an error result');
      }
      process.endInput();
      continue;
    }
    if (type !== 'stream_event') emit({ type: 'claude', raw: event });
  }
  for (const block of [...pending.values(), ...unfinished.values()]) tool(block);
  const exit = await process.closed;
  const stopped = processFailure(exit);
  failure = stopped?.watchdogTimeout ? stopped : failure ?? stopped;
  if (!failure && exit.code !== 0) {
    const diagnostic = process.stderr();
    failure = claudeFailure(result ?? {}, diagnostic, route.model)
      ?? failed(diagnostic.includes('No conversation found') ? 'No conversation found' : `Claude exited ${exit.code}`);
  }
  if (!failure && (!result || result.is_error !== false)) failure = outage('Claude stream ended without a result');
  if (!failure && apiKeySource !== 'none') failure = failed('Claude did not report an authentication source', { alarm: true });
  if (failure?.outcome === 'cap' && !failure.resetAt) {
    try {
      const allowance = claudeAllowance((await controls(policy, identity, true, job.signal)).usage!, route.model);
      if (allowance.failure?.outcome === 'cap') Object.assign(failure, allowance.failure);
    } catch { /* a cap still has the short cache default */ }
  }
  // A result can aggregate several models. Only the root assistant identifies this turn's model.
  const complete = !!root && result?.session_id === root && !failure;
  const modelRan = models.size === 1 ? text([...models][0]) : undefined;
  const effortRan = levels.size === 1 ? text([...levels][0]) : undefined;
  const usage = object(result?.usage);
  const kind = Object.hasOwn(usage, 'thinking_tokens') ? 'thinking' : 'output';
  const tokens = counter(usage[kind + '_tokens']);
  const rejected = effortRejected(process.stderr()) || (failure && effortRejected(strings(result?.errors).join(' ') + ' ' + finalText));
  const conflict = conflictingResult ? 'tokens' : models.size > 1 ? 'models'
    : levels.size && effortRan !== route.effort ? 'levels' : undefined;
  const finalUsage = tokenCounts(result?.usage);
  const partialUsage = totalCounts(responses.values());
  const hasFinal = Object.keys(finalUsage).length > 0;
  return {
    ...failure ?? { outcome: 'ok', reason: 'completed' },
    providerSession, apiKeySource, modelRan, effortRan, finalText, claudeResult: result,
    signal: complete && tokens !== undefined ? { kind, tokens } : undefined,
    conflict, trialIssue: rejected ? 'rejected' : conflict ? 'contradiction' : undefined,
    modelConfirmed: complete && modelRan === route.model,
    effortConfirmed: complete && effortRan !== undefined && effortRan === route.effort,
    usage: {
      ...(hasFinal ? finalUsage : partialUsage),
      source: hasFinal ? 'final' : Object.keys(partialUsage).length ? 'partial' : 'none',
      promptBytes: Buffer.byteLength(job.prompt), requestCount: Math.max(responses.size, requestIds.size) || undefined,
      requestIds: [...requestIds],
    },
    sideEffects: 'none', uncertainActions: [],
  };
}

export const claude: Adapter = {
  async listModels(account) {
    return claudeLaunchPolicy(account, undefined, true).use(undefined, async launch => {
      const identity = await authenticate(launch);
      const { models, cliVersion, effortOverride, setting } = await controls(launch, identity, false);
      return modelsFrom(models).models.map(entry => ({ ...entry, cliVersion, effortOverride, setting }));
    });
  },
  async preflight(account, route, job) {
    const first = await check(account, route, job);
    const signal = job?.signal;
    if (first.ok || first.kind !== 'outage' || signal?.aborted) return first;
    // One retry after a pause: a loaded host recovers in seconds, and a second outage fails over to the next route.
    await delay(retryMs, undefined, { signal }).catch(error => {
      if (!signal?.aborted) throw error;
    });
    return signal?.aborted ? first : check(account, route, job);
  },
  run,
};

const retryMs = 3_000;

async function check(account: Account, route: Route, job?: Job): Promise<Preflight> {
  let claudeAccountEmail: string | undefined;
  try {
    const policy = claudeLaunchPolicy(account, job, !!route.effort);
    return await policy.use(job?.signal, async launch => {
      const identity = await authenticate(launch, job?.signal);
      if (!job) claudeAccountEmail = identity.email;
      const response = await controls(launch, identity, true, job?.signal);
      const catalog = modelsFrom(response.models);
      const entry = route.model ? validateModel(catalog.models, route) : undefined;
      const model = catalog.resolved.get(route.model) ?? route.model;
      const { windows, failure } = claudeAllowance(response.usage!, model);
      return failure
        ? { ...failure, ok: false, kind: failure.outcome, windows, subscription: true, claudeAccountEmail }
        : { ok: true, model, windows, efforts: entry?.efforts, comparison: entry?.comparison, cliVersion: response.cliVersion,
          effortOverride: response.effortOverride, setting: response.setting, claudeAccountEmail, ...(job && { binding: { policy, identity } }) };
    });
  } catch (error) {
    if (error instanceof SignedOut) return {
      ok: false, kind: 'other', subscription: false, claudeRefusalKind: 'signed_out',
      reason: job ? error.failure.reason : 'Claude is not signed in on a first-party subscription',
    };
    const refusal = error instanceof ProviderError ? error
      : claudeRefusal('could not verify the route. Check the selected CLI and settings.');
    if (refusal.failure.outcome !== 'outage') refusal.failure.claudeRefusalKind ??= 'route_policy';
    return { ...preflightError(refusal), claudeAccountEmail };
  }
}

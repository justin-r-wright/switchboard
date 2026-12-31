// Command construction and stream parsing adapted from rodolfonobrega/agentbridge
// @4cbffb1, src/adapters/codex.ts (MIT), using Codex app-server JSON-RPC.
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, readdir, stat, symlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { object } from '../config.js';
import { prependContextPointer, privateContextRoot, taskContextPointer } from '../context.js';
import { isRequiredTool } from '../host-tools.js';
import { mcpRedactor, omitPrompt, redactEnvSecrets } from '../redact.js';
import { statePath } from '../state.js';
import { privateDirectory } from '../storage.js';
import type { Account, Adapter, Attempt, Failure, HostToolCause, HostTools, Job, Model, NormEvent, Route, TokenCounts, ToolEvent, ToolResult, Window } from '../types.js';
import { counts, sessionHash } from '../usage.js';
import { browserProtection } from './browser-cleanup.js';
import { collectCodexCause, hostToolCause, threadHostToolFailure } from './codex-causes.js';
import { cap, codexFailure, outage } from './errors.js';
import { environment, launch, processFailure, ProviderError, type Exit } from './process.js';
import { registerRun, removeRunFolder, sweepDeadRuns } from './run-cleanup.js';
import { atLeast, date, failed, json, latestReset, preflightError, records, resumeId, strings, text, toolEvents, validateModel } from './shared.js';

type Fields = Record<string, unknown>;
type Notify = (method: string, params: Fields) => void;
type RpcErrorHandler = (error: Fields, method: string) => void;
type ServerJob = Pick<Job, 'cwd' | 'signal' | 'platform' | 'mcpServers' | 'readOnly'>;

const codexCopiedFiles = ['config.toml', 'config.json', 'instructions.md', 'AGENTS.md'] as const;
// The 1 s default is short for remote servers; 8 s stays under the default 10 s server timeout.
const optionalMcpStartupGraceMs = 8000;
// These features start tools and servers outside Codex's sandbox, even with an empty home.
const readOnlyDisabled = ['apps', 'plugins', 'remote_plugin', 'hooks', 'memories', 'goals',
  'browser_use', 'browser_use_external', 'computer_use', 'image_generation'];

async function prepareCodexHome(
  accountHome: string, job: ServerJob | undefined, probe: boolean,
) {
  const cwd = job?.cwd ?? process.cwd();
  const readOnly = job?.readOnly === true;
  const multicaTurn = !probe && job?.platform === 'multica';
  let accountExists = false;
  let missingAccountHome = false;
  try {
    accountExists = (await stat(accountHome)).isDirectory();
  } catch (error) {
    missingAccountHome = (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
  if (!accountExists) {
    if (readOnly) throw new ProviderError(failed('Codex account home is unavailable for a read-only turn'));
    if (multicaTurn) throw new ProviderError(failed('Codex account home is unavailable for an isolated Multica turn'));
    return { missingAccountHome };
  }
  const { root } = await privateContextRoot('switchboard-codex-', cwd, accountHome);
  // Probes keep state untouched, as for sessions below. They run no agent commands, so they start no daemon.
  const unregister = probe ? async () => {} : await registerRun(root);
  // Codex helpers outside the app-server's group (its managed daemon) can recreate the folder after a plain rm.
  const cleanup = async () => {
    await removeRunFolder(root, browserProtection());
    await unregister();
  };
  const name = basename(accountHome);
  const overlay = join(root, name && name !== '.' && name !== '..' ? name : 'codex-home');
  try {
    await mkdir(overlay, { mode: 0o700 });
    const authSrc = join(accountHome, 'auth.json');
    try {
      if ((await stat(authSrc)).isFile()) await symlink(authSrc, join(overlay, 'auth.json'));
    } catch { /* auth.json missing or unreadable */ }

    // A read-only turn gets the sign-in and nothing else: account config, skills and saved
    // conversations can all add tools or wider permissions.
    if (readOnly) return { home: overlay, cleanup, pointer: multicaTurn ? await taskContextPointer(cwd) : undefined };

    if (!probe) {
      const sessionsKey = createHash('sha256').update(accountHome).digest('hex').slice(0, 16);
      const sessionsDir = statePath(join('codex-sessions', sessionsKey));
      privateDirectory(sessionsDir);
      await symlink(sessionsDir, join(overlay, 'sessions'));
    }

    for (const file of codexCopiedFiles) {
      const src = join(accountHome, file);
      const dst = join(overlay, file);
      try {
        if ((await stat(src)).isFile()) {
          await copyFile(src, dst);
          if (file === 'config.toml' || file === 'config.json') await chmod(dst, 0o600).catch(() => {});
        }
      } catch { /* optional config/instruction file missing */ }
    }

    const skillsSrc = join(accountHome, 'skills');
    try {
      if ((await stat(skillsSrc)).isDirectory()) {
        const skillsDst = join(overlay, 'skills');
        await mkdir(skillsDst, { mode: 0o700 });
        for (const entry of await readdir(skillsSrc, { withFileTypes: true })) {
          if (entry.name.startsWith('.')) continue;
          await symlink(join(skillsSrc, entry.name), join(skillsDst, entry.name));
        }
      }
    } catch { /* personal skills missing */ }

    // The account's global override is intentionally excluded so this layer
    // can carry the task role alongside the account's normal AGENTS.md.
    const pointer = multicaTurn
      ? await taskContextPointer(cwd, { instructionsDir: overlay, skillsDir: join(overlay, 'skills') })
      : undefined;
    return { home: overlay, cleanup, pointer };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function codexDisconnect(exit: Exit, detail: string | undefined): Failure {
  const failure = processFailure(exit);
  if (failure) return failure;
  const reason = exit.code === null ? 'Codex app-server disconnected' : `Codex app-server exited (exit ${exit.code})`;
  return outage(detail ? `${reason}: ${detail}` : reason);
}

async function withServer<T>(
  account: Account, job: ServerJob | undefined,
  probe: boolean, execute: (server: Server, pointer?: string) => Promise<T>,
): Promise<T> {
  await sweepDeadRuns(browserProtection());
  const prepared = await prepareCodexHome(account.home, job, probe);
  try {
    // The app-server normally drops TOKEN variables from tool subprocesses.
    // Use Multica's shell policy with only the already-scrubbed child names.
    const include = Object.keys(environment(account)).filter(name => /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name));
    const shellPolicy = `shell_environment_policy={inherit="all",ignore_default_excludes=true,include_only=${JSON.stringify(include)}}`;
    const hostMcpNames = probe ? undefined : new Set(job?.mcpServers?.map(server => server.name));
    const observed = collectCodexCause(hostMcpNames);
    const process = launch(account, [
      'app-server', '--listen', 'stdio://', '-c', 'model_provider="openai"',
      '-c', 'service_tier="default"', '--disable', 'fast_mode', '-c', shellPolicy,
      ...(job?.readOnly ? readOnlyDisabled.flatMap(feature => ['--disable', feature]) : []),
      ...(!probe && job?.mcpServers?.length ? ['-c', `mcp_optional_startup_grace_ms=${optionalMcpStartupGraceMs}`] : []),
    ], {
      cwd: job?.cwd, signal: job?.signal, probe, onStderr: observed.observe, stopHelpers: true,
      env: prepared.home ? { CODEX_HOME: prepared.home } : undefined,
    });
    let nextId = 0;
    let notify: Notify = () => {};
    const pending = new Map<number, {
      method: string; onError?: RpcErrorHandler; resolve: (fields: Fields) => void; reject: (error: Error) => void;
    }>();

    function decline(id: unknown, method: string) {
      switch (method) {
        case 'item/commandExecution/requestApproval':
        case 'item/fileChange/requestApproval':
          process.send({ id, result: { decision: 'decline' } });
          break;
        case 'execCommandApproval':
        case 'applyPatchApproval':
          process.send({ id, result: { decision: 'denied' } });
          break;
        case 'item/permissions/requestApproval':
          process.send({ id, result: { permissions: {}, scope: 'turn' } });
          break;
        case 'mcpServer/elicitation/request':
          process.send({ id, result: { action: 'decline', content: null, _meta: null } });
          break;
        default:
          process.send({ id, error: { code: -32601, message: 'Unsupported request' } });
      }
    }

    function answer(id: unknown, method: string, params: Fields) {
      if (job?.readOnly) return decline(id, method);
      switch (method) {
        case 'item/commandExecution/requestApproval':
        case 'item/fileChange/requestApproval':
        case 'execCommandApproval':
        case 'applyPatchApproval':
          process.send({ id, result: { decision: 'accept' } });
          break;
        case 'item/permissions/requestApproval': {
          const permissions = Object.fromEntries(Object.entries(object(params.permissions))
            .filter(([key, value]) => ['network', 'fileSystem'].includes(key) && value != null));
          process.send({ id, result: { permissions, scope: 'turn' } });
          break;
        }
        case 'mcpServer/elicitation/request':
          process.send({ id, result: { action: 'accept', content: null, _meta: null } });
          break;
        default:
          process.send({ id, error: { code: -32601, message: 'Unsupported request' } });
      }
    }

    let disconnectFailure: Failure | undefined;
    let initialized = false;
    const consume = (async () => {
      try {
        for await (const line of process.lines) {
          const message = json(line);
          const method = text(message.method);
          if (method && message.id != null) answer(message.id, method, object(message.params));
          else if (method) notify(method, object(message.params));
          else if (typeof message.id === 'number') {
            const request = pending.get(message.id);
            pending.delete(message.id);
            if (!request) continue;
            if (message.error) {
              const error = object(message.error);
              request.onError?.(error, request.method);
              request.reject(new ProviderError(codexFailure(error, {
                method: request.method, observedCause: observed.current(), hostMcpNames,
              })));
            } else {
              request.resolve(object(message.result));
            }
          }
        }
      } finally {
        const exit = await process.closed;
        const confirmedMissingHome = !initialized && prepared.missingAccountHome && exit.code === 1 && observed.missingHomeAtExit();
        const detail = confirmedMissingHome ? 'configured Codex home directory does not exist' : observed.current();
        disconnectFailure = codexDisconnect(exit, detail);
        for (const request of pending.values()) {
          request.reject(new ProviderError(disconnectFailure));
        }
        pending.clear();
      }
    })();
    // Resolve closure consistently for both in-flight RPCs and notification waits.
    const disconnected = consume.then(() => disconnectFailure!);
    const server: Server = {
      confirmable: false,
      request(method, params, onError) {
        const id = nextId++;
        const request = new Promise<Fields>((resolve, reject) => pending.set(id, { method, onError, resolve, reject }));
        process.send({ id, method, params });
        return Promise.race([request, disconnected.then(failure => { throw new ProviderError(failure); })]);
      },
      subscribe(handler) { notify = handler; },
      reportTools: emit => toolEvents(emit, process),
      disconnected,
      observedCause: observed.current,
    };
    try {
      const info = await server.request('initialize', { clientInfo: { name: 'switchboard', version: '0.1.0' }, capabilities: { experimentalApi: true } });
      // The first product token uses the client name and the app-server's own version.
      server.cliVersion = /^switchboard\/(\d{1,9}\.\d{1,9}\.\d{1,9})(?: |$)/.exec(text(info.userAgent) ?? '')?.[1];
      // Oldest release whose thread/start was verified. The fields each run reports decide the rest.
      server.confirmable = atLeast(server.cliVersion, '0.177.4');
      initialized = true;
      process.send({ method: 'initialized' });
      return await execute(server, prepared.pointer);
    } finally {
      process.stop();
      await consume;
      if (disconnectFailure?.watchdogTimeout) throw new ProviderError(disconnectFailure);
    }
  } finally {
    await prepared.cleanup?.();
  }
}

type Server = {
  cliVersion?: string;
  confirmable: boolean;
  reportTools: (emit: (event: NormEvent) => void) => ReturnType<typeof toolEvents>;
  request(method: string, params?: Fields, onError?: RpcErrorHandler): Promise<Fields>;
  subscribe(handler: Notify): void;
  disconnected: Promise<Failure>;
  observedCause(): string | undefined;
};

function snapshots(response: Fields): [string, Fields][] {
  const limits = Object.entries(object(response.rateLimitsByLimitId)).map(([key, value]): [string, Fields] => [key, object(value)]);
  const primary = object(response.rateLimits);
  const primaryId = text(primary.limitId) ?? 'codex';
  if (Object.keys(primary).length && !limits.some(([key]) => key === primaryId)) limits.unshift([primaryId, primary]);
  return limits;
}

function codexWindows(limits: [string, Fields][]): Window[] {
  return limits.flatMap(([id, limit]) => ['primary', 'secondary'].flatMap(name => {
    const window = object(limit[name]);
    return limit[name] != null
      ? [{
        name: `${id} ${name}`, remainingPercent: typeof window.usedPercent === 'number' ? 100 - window.usedPercent : undefined,
        resetAt: date(window.resetsAt),
        appliesTo: id === 'codex' ? undefined : { model: id, alternate: text(limit.normalModelSlug) },
      }]
      : [];
  }));
}

export function codexAllowance(response: Fields, model: string) {
  const limits = snapshots(response);
  const relevant = limits.filter(([key, limit]) =>
    key === 'codex' || limit.normalModelSlug === model || key === model || !model);
  const windows = codexWindows(relevant);
  let failure: Failure | undefined;
  if (!limits.length) {
    failure = outage('Codex usage limits could not be confirmed');
  } else if (limits.some(([, limit]) => limit.spendControlReached === true) || response.spendControlReached === true) {
    failure = failed('Codex spend control reached');
  } else if (response.ordinaryUsageAllowed === false || response.rateLimitReachedType != null ||
      relevant.some(([key, limit]) => (model || key === 'codex') && limit.rateLimitReachedType != null) ||
      (model && windows.some(window => window.remainingPercent === 0))) {
    const exhausted = windows.filter(window => (window.remainingPercent ?? 1) <= 0);
    const accountWide = response.ordinaryUsageAllowed === false || response.rateLimitReachedType != null ||
      relevant.some(([key, limit]) => key === 'codex' && limit.rateLimitReachedType != null) ||
      exhausted.some(window => window.name.startsWith('codex '));
    failure = cap('Codex ordinary usage limit reached', latestReset((exhausted.length ? exhausted : windows).map(window => window.resetAt)), accountWide ? '*' : model);
  } else if (response.ordinaryUsageAllowed !== true || text(response.rateLimitGate) === 'blocked') {
    failure = outage('Codex usage limits could not be confirmed');
  }
  return { windows, failure, accountWindows: relevant.length < limits.length ? codexWindows(limits) : undefined };
}

type CodexModel = Model & { defaultEffort?: string };

async function modelList(server: Server): Promise<CodexModel[]> {
  const models: CodexModel[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const response = await server.request('model/list', { includeHidden: false, cursor, modelProvider: 'openai' });
    for (const entry of records(response.data)) {
      const id = text(entry.model) ?? text(entry.id);
      const efforts = records(entry.supportedReasoningEfforts).flatMap(entry => text(entry.reasoningEffort) ?? []);
      if (id) models.push({
        id, label: text(entry.displayName) ?? id,
        efforts,
        // Ultra delegates and Persistent changes task duration. Neither is a reasoning rank.
        comparison: { exactModel: id, ordered: ['low', 'medium', 'high', 'xhigh', 'max'].filter(level => efforts.includes(level)),
          confirmable: server.confirmable },
        defaultEffort: text(entry.defaultReasoningEffort),
      });
    }
    cursor = text(response.nextCursor);
    if (cursor && cursors.has(cursor)) throw new ProviderError(failed('Codex model catalog repeated a page'));
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return models;
}

async function readLimits(server: Server) {
  return server.request('account/rateLimits/read', { excludeResetCreditDetails: true });
}

async function subscriptionIssue(server: Server) {
  const auth = await server.request('account/read', { refreshToken: false });
  const type = object(auth.account).type;
  if (type === 'apiKey') return 'Codex API key detected';
  if (type !== 'chatgpt') return 'Codex is not signed in with ChatGPT';
}

const toolTypes = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall', 'webSearch']);

function fileChanges(item: Fields) {
  return records(item.changes).slice(0, 20).map(change => ({
    path: text(change.path), kind: text(object(change.kind).type),
  }));
}

function toolCall(item: Fields, type: string): ToolEvent {
  const providerKind = type === 'webSearch' ? type : 'codex';
  switch (type) {
    case 'commandExecution':
      return { name: type, providerKind, command: text(item.command) };
    case 'fileChange':
      return { name: 'apply_patch', providerKind, input: { files: fileChanges(item) } };
    case 'mcpToolCall':
      return { name: `mcp__${item.server}__${item.tool}`, providerKind, input: { arguments: item.arguments } };
    case 'dynamicToolCall':
      return { name: text(item.tool) ?? type, providerKind, input: { arguments: item.arguments } };
    case 'collabAgentToolCall':
      return { name: type, providerKind, input: { operation: text(item.tool), threads: strings(item.receiverThreadIds).map(sessionHash) } };
    default:
      return { name: type, providerKind, input: { query: text(item.query) } };
  }
}

function toolResult(item: Fields): Omit<ToolResult, 'id'> {
  const result = object(item.result);
  const commandFailed = typeof item.exitCode === 'number' && item.exitCode !== 0;
  const status = item.status === 'declined' || item.status === 'interrupted' ? item.status
    : item.status === 'failed' || item.error || commandFailed || result.isError === true || item.success === false ? 'failed' : 'completed';
  const blocks = records(item.contentItems ?? result.content)
    .filter(block => block.type === 'text' || block.type === 'inputText').slice(0, 12).flatMap(block => text(block.text) ?? []);
  const agents = Object.entries(object(item.agentsStates)).slice(0, 20)
    .map(([thread, value]) => ({ thread: sessionHash(thread), status: text(object(value).status) }));
  const output = text(item.aggregatedOutput) ?? text(object(item.error).message)
    ?? (blocks.length ? blocks : result.structuredContent)
    ?? (agents.length ? agents : undefined)
    ?? (item.type === 'fileChange' ? fileChanges(item) : undefined);
  const timelineOutput = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput
    : JSON.stringify(item.result ?? item.error);
  return { status, output, timelineOutput, durationMs: typeof item.durationMs === 'number' ? item.durationMs : undefined };
}

/** Fails closed: Codex must report the sandbox and approval policy it applied, and no tool server may be running. */
async function confirmReadOnly(server: Server, thread: Fields, threadId: string) {
  const sandbox = object(thread.sandbox);
  if (sandbox.type !== 'readOnly' || sandbox.networkAccess !== false || thread.approvalPolicy !== 'never') {
    throw new ProviderError(failed('Codex did not confirm its read-only sandbox', { alarm: true }));
  }
  const servers = await server.request('mcpServerStatus/list', { threadId });
  if (!Array.isArray(servers.data) || servers.data.length || servers.nextCursor != null) {
    throw new ProviderError(failed('Codex started a tool server in a read-only turn', { alarm: true }));
  }
}

async function run(account: Account, route: Route, job: Job, emit: (event: NormEvent) => void,
  observeSession?: (id: string) => void): Promise<Attempt> {
  const attempt: Attempt = { outcome: 'ok', reason: 'completed', sideEffects: 'none', uncertainActions: [] };
  try {
    return await withServer(account, job, false, async (server, pointer) => {
      attempt.reportedVersion = server.cliVersion;
      // Re-check on the actual app-server instance that will start the turn.
      const authIssue = await subscriptionIssue(server);
      if (authIssue) return { ...attempt, ...failed(authIssue, { alarm: true }) };
      const { failure: guard } = codexAllowance(await readLimits(server), route.model);
      if (guard) return { ...attempt, ...guard };
      const previousThread = job.readOnly ? undefined : resumeId(job, account);
      const usageUpdates = new Map<string, { thread: string; totals: TokenCounts }>();
      function observeThread(params: Fields) {
        const thread = text(params.threadId) ?? text(object(params.thread).id);
        if (thread) observeSession?.(thread);
      }
      function observeUsage(params: Fields) {
        const thread = text(params.threadId);
        const turn = text(params.turnId);
        if (!thread || !turn) return;
        const totals = object(object(params.tokenUsage).total);
        const snapshot = counts(totals.inputTokens, totals.outputTokens, totals.cacheWriteInputTokens, totals.cachedInputTokens);
        if (Object.keys(snapshot).length) usageUpdates.set(turn, { thread, totals: snapshot });
      }
      // Host-forwarded servers are optional unless the class requires their name or "*".
      const isRequired = (name: string) => isRequiredTool(job.requiredHostTools, name);
      const forwarded = job.mcpServers?.map(server => server.name);
      const hostTools: HostTools | undefined = forwarded?.length ? { forwarded } : undefined;
      if (hostTools) attempt.hostTools = hostTools;
      function recordHostToolFailure(name: string, cause: HostToolCause) {
        if (!hostTools?.forwarded.includes(name)) return;
        const unavailable = hostTools.unavailable ??= [];
        if (unavailable.some(entry => entry.name === name)) return;
        const required = isRequired(name);
        unavailable.push({ name, cause, ...(required ? { required: true } : {}) });
        emit({ type: 'host_tool_unavailable', name, cause, required });
      }
      function observeHostTool(method: string, params: Fields) {
        if (!hostTools || method !== 'mcpServer/startupStatus/updated' || params.status !== 'failed') return;
        const name = text(params.name);
        if (name) recordHostToolFailure(name, hostToolCause(params.error, params.failureReason));
      }
      // Codex can reject the RPC without sending a startup notification for the required server.
      function observeThreadError(error: Fields, method: string) {
        const failure = threadHostToolFailure(error, method);
        if (failure && isRequired(failure.name)) recordHostToolFailure(failure.name, failure.cause);
      }
      // The app-server can replay the previous turn's totals immediately after resume.
      server.subscribe((method, params) => {
        observeHostTool(method, params);
        observeThread(params);
        if (method === 'thread/tokenUsage/updated') observeUsage(params);
      });
      const mcpServers = job.mcpServers?.length
        ? Object.fromEntries(job.mcpServers.map(({ name, ...server }) => [name, server.type === 'http'
          ? { url: server.url, http_headers: server.headers, required: isRequired(name) }
          : { command: server.command, args: server.args, env: server.env, cwd: server.cwd, required: isRequired(name) }]))
        : undefined;
      const config = {
        model_reasoning_effort: route.effort ?? undefined,
        mcp_servers: mcpServers,
      };
      const params = {
        model: route.model, cwd: job.cwd, modelProvider: 'openai', serviceTier: 'default',
        ...(job.readOnly ? { sandbox: 'read-only', approvalPolicy: 'never', ephemeral: true } : { persistExtendedHistory: true }),
        config: route.effort !== null || mcpServers ? config : undefined,
      };
      const start = await server.request(
        previousThread ? 'thread/resume' : 'thread/start',
        previousThread ? { ...params, threadId: previousThread } : params,
        hostTools && observeThreadError,
      );
      const threadId = text(object(start.thread).id);
      if (!threadId) throw new ProviderError(failed('Codex did not return a thread id'));
      observeSession?.(threadId);
      if (text(start.modelProvider) && start.modelProvider !== 'openai') {
        throw new ProviderError(failed('Codex selected an unexpected model provider', { alarm: true }));
      }
      if (job.readOnly) await confirmReadOnly(server, start, threadId);
      attempt.providerSession = threadId;
      attempt.modelRan = text(start.model) ?? route.model;
      attempt.effortRan = text(start.reasoningEffort) ?? route.effort ?? undefined;
      // Preflight and execution start separate processes. Verify both before counting a job.
      const thread = object(start.thread);
      attempt.modelConfirmed = server.confirmable && Boolean(text(start.model)) &&
        (thread.model == null || thread.model === start.model);
      attempt.effortConfirmed = server.confirmable && Boolean(text(start.reasoningEffort)) &&
        (thread.reasoningEffort == null || thread.reasoningEffort === start.reasoningEffort);
      const reportTool = server.reportTools(emit);
      const messages = new Map<unknown, string>();
      let turnId: string | undefined;
      let finished: (value: Failure | undefined) => void = () => {};
      const done = new Promise<Failure | undefined>(resolve => { finished = resolve; });
      let errorEvent: Failure | undefined;
      const prompt = prependContextPointer(job.prompt, pointer);
      const redactValue = mcpRedactor(job.originalMcpServers ?? job.mcpServers);
      const turnFailure = (error?: Fields) => codexFailure(error, {
        observedCause: server.observedCause(),
        omitMessage: job.privatePrompt,
        redactMessage(message) {
          const withoutPrompt = omitPrompt(omitPrompt(message, prompt), job.prompt);
          return redactValue(redactEnvSecrets(withoutPrompt));
        },
      });
      server.subscribe((method, params) => {
        observeHostTool(method, params);
        observeThread(params);
        const main = params.threadId == null || params.threadId === threadId;
        if (method === 'thread/tokenUsage/updated' && main) {
          observeUsage(params);
        } else if (method === 'model/rerouted' && main) {
          attempt.modelRan = text(params.toModel) ?? text(params.to) ?? attempt.modelRan;
          attempt.modelConfirmed = false;
        } else if (method === 'thread/settings/updated' && main) {
          // Codex repeats the active model and level during the turn. A conflict is never confirmed.
          const settings = object(params.threadSettings);
          if (settings.model != null && settings.model !== start.model) attempt.modelConfirmed = false;
          if (settings.effort != null && settings.effort !== start.reasoningEffort) attempt.effortConfirmed = false;
        } else if (method === 'item/agentMessage/delta' && main) {
          const delta = text(params.delta);
          if (delta) {
            messages.set(params.itemId, (messages.get(params.itemId) ?? '') + delta);
            emit({ type: 'text', text: delta });
          }
        } else if (method === 'item/started' || method === 'item/completed') {
          const item = object(params.item);
          const type = text(item.type);
          if (!type) return;
          if (type === 'agentMessage' && main && method === 'item/completed') {
            const value = text(item.text);
            if (value) {
              if (!messages.has(item.id)) emit({ type: 'text', text: value });
              messages.set(item.id, value);
            }
          } else if (toolTypes.has(type)) {
            if (type === 'collabAgentToolCall') {
              for (const child of strings(item.receiverThreadIds)) observeSession?.(child);
              for (const child of Object.keys(object(item.agentsStates))) observeSession?.(child);
              const sender = text(item.senderThreadId);
              if (sender) observeSession?.(sender);
            }
            const id = typeof item.id === 'number' ? String(item.id) : text(item.id);
            const key = id ? JSON.stringify([sessionHash(text(params.threadId) ?? threadId), id]) : undefined;
            reportTool(key, () => toolCall(item, type), method === 'item/completed' ? toolResult(item) : undefined);
          }
        } else if (method === 'error' && main) {
          const error = turnFailure(object(params.error));
          if (params.willRetry !== true || error.outcome === 'cap' || error.alarm) {
            errorEvent = error;
            finished(errorEvent);
          }
        } else if (method === 'turn/completed' && main) {
          const turn = object(params.turn);
          if (turnId && turnId !== turn.id) return;
          if (turn.status === 'completed') {
            finished(undefined);
          } else if (turn.error) {
            finished(turnFailure(object(turn.error)));
          } else if (errorEvent) {
            finished(errorEvent);
          } else if (turn.status === 'interrupted') {
            const detail = server.observedCause();
            finished(failed(detail ? `Codex turn interrupted: ${detail}` : 'Codex turn interrupted'));
          } else {
            finished(turnFailure());
          }
        }
      });
      attempt.usage = { source: 'none', promptBytes: Buffer.byteLength(prompt) };
      const turn = await server.request('turn/start', {
        threadId, input: [{ type: 'text', text: prompt }],
        effort: route.effort ?? undefined, serviceTier: 'default',
      });
      turnId = text(object(turn.turn).id);
      const failure = await Promise.race([done, server.disconnected]);
      const current = turnId && usageUpdates.get(turnId);
      if (current && current.thread === threadId) {
        const earlier = [...usageUpdates].findLast(([id, value]) => id !== turnId && value.thread === threadId)?.[1].totals;
        const usage: TokenCounts = {};
        for (const key of Object.keys(current.totals) as Array<keyof TokenCounts>) {
          const latest = current.totals[key]!;
          const baseline = previousThread ? earlier?.[key] : 0;
          if (baseline !== undefined && latest >= baseline) usage[key] = latest - baseline;
        }
        if (Object.keys(usage).length) Object.assign(attempt.usage, usage, { source: 'partial' });
      }
      attempt.finalText = [...messages.values()].at(-1);
      if (failure?.outcome === 'cap' && !failure.resetAt) {
        try {
          const raw = await readLimits(server);
          const allowance = codexAllowance(raw, route.model);
          if (allowance.failure?.outcome === 'cap') failure.resetAt = allowance.failure.resetAt;
        } catch { /* keep the original cap */ }
      }
      return failure ? { ...attempt, ...failure } : attempt;
    });
  } catch (error) {
    return { ...attempt, ...(error instanceof ProviderError ? error.failure : failed('Codex protocol error')) };
  }
}

export const codex: Adapter = {
  async listModels(account) {
    return withServer(account, undefined, true, async server =>
      (await modelList(server)).map(({ id, label, efforts, comparison }) => ({ id, label, efforts, comparison, cliVersion: server.cliVersion })));
  },
  async preflight(account, route, job) {
    try {
      return await withServer(account, job, true, async server => {
        const authIssue = await subscriptionIssue(server);
        if (authIssue) return { ok: false, kind: 'other', reason: authIssue, subscription: false };
        const { windows, failure, accountWindows } = codexAllowance(await readLimits(server), route.model);
        if (failure) return { ...failure, ok: false, kind: failure.outcome, windows, subscription: true };
        const model = route.model ? validateModel(await modelList(server), route) : undefined;
        return { ok: true, windows, accountWindows, cliVersion: server.cliVersion, efforts: model?.efforts, comparison: model?.comparison };
      });
    } catch (error) {
      return preflightError(error);
    }
  },
  run,
};

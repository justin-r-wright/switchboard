// SSE transport, tool parsing and model variant parsing adapted from
// rodolfonobrega/agentbridge @4cbffb1, src/adapters/opencode.ts (MIT).
import { randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { object, goModel } from '../config.js';
import { isRequiredTool } from '../host-tools.js';
import { stdioCommand, type McpServer } from '../mcp.js';
import { readPrivate } from '../storage.js';
import type { Account, Adapter, Attempt, Failure, HostToolCause, HostTools, Job, Model, NormEvent, Preflight, Route, TokenCounts, Window } from '../types.js';
import { counts, sessionHash, totalCounts } from '../usage.js';
import { cap, goFailure, outage } from './errors.js';
import { collect, launch, probeMs, processFailure, ProviderError, requireSuccess } from './process.js';
import { atLeast, date, failed, json, latestReset, optIn, preflightError, records, resumeId, text, toolEvents, validateModel } from './shared.js';

const goUsageUrl = 'https://opencode.ai/inference/go/v1/usage';
const maxUsageBytes = 64 * 1024;
const usageTimeoutMs = 5000;
const sizeLimitMessage = 'Response exceeded size limit';
const goKeyPattern = /^[A-Za-z0-9_-]{1,512}$/;
export const testedMajor = 2; // OpenCode 2.4.3 verified alongside 1.19.6.
type GoMajor = 1 | 2;
type GoVersion = { cliVersion?: string; major: GoMajor; confirmable: boolean };
type ProbeOptions = { signal?: AbortSignal };

async function installedMajor(account: Account, options?: ProbeOptions): Promise<GoVersion> {
  const result = await collect(account, ['--version'], options);
  const version = requireSuccess(result, 'OpenCode version check');
  const major = /^(?:opencode\s+v?)?(\d+)\.\d+\.\d+\b/im.exec(version)?.[1];
  if (major === '1' || major === '2') {
    const cliVersion = /^(?:opencode\s+v?)?(\d{1,9}\.\d{1,9}\.\d{1,9})$/i.exec(version.trim())?.[1];
    // Oldest release per major with matching root events and assistant exports at two levels.
    // confirmTurn still checks both reports on every run.
    const confirmable = atLeast(cliVersion, major === '1' ? '1.19.5' : '2.5.1');
    return { cliVersion, major: major === '1' ? 1 : 2, confirmable };
  }
  throw new ProviderError(failed('Switchboard supports OpenCode major versions 1 and 2'));
}

async function readBoundedText(response: Response, limit: number): Promise<string> {
  if (!response.body) {
    const raw = await response.text();
    if (Buffer.byteLength(raw, 'utf8') > limit) throw new Error(sizeLimitMessage);
    return raw;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw new Error(sizeLimitMessage);
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function readGoKey(account: Account): string | undefined {
  try {
    const authPath = join(account.home, 'data', 'opencode', 'auth.json');
    const info = lstatSync(authPath, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 1024 * 1024) return undefined;
    const raw = readPrivate(authPath, { readOnly: true });
    if (!raw) return undefined;
    const entry = object(object(JSON.parse(raw))['opencode-go']);
    if (entry.type === 'api' && typeof entry.key === 'string' && goKeyPattern.test(entry.key)) {
      return entry.key;
    }
  } catch { /* missing or unreadable auth store */ }
  return undefined;
}

/** Why a usage request failed, without its message: fetch errors can quote the request. */
function fetchCause(error: unknown, signal?: AbortSignal): string {
  if (signal?.aborted) return 'the check was cancelled';
  const name = error instanceof Error ? error.name : undefined;
  if (name === 'TimeoutError') return `timed out after ${usageTimeoutMs / 1000} s`;
  const cause = error instanceof Error ? error.cause as { code?: unknown } | undefined : undefined;
  const code = typeof cause?.code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(cause.code) ? cause.code : undefined;
  return code ? `network error (${code})` : 'network error';
}

export async function goUsage(
  account: Account, signal?: AbortSignal,
): Promise<{ windows: Window[]; failure?: Failure; subscription?: false }> {
  const key = readGoKey(account);
  if (!key) {
    return {
      windows: [],
      failure: failed('OpenCode Go key not found for this account. Sign in to OpenCode Go.'),
      subscription: false,
    };
  }
  // Each outage names its cause so the account card and doctor can say why the read failed.
  const unread = (cause: string) => ({ windows: [], failure: outage(`OpenCode Go usage could not be read: ${cause}`) });
  let response: Response;
  try {
    response = await fetch(goUsageUrl, {
      headers: { authorization: 'Bearer ' + key },
      redirect: 'error',
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(usageTimeoutMs)]),
    });
  } catch (error) {
    return unread(fetchCause(error, signal));
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401) {
      return {
        windows: [],
        failure: failed('OpenCode Go key was rejected (HTTP 401). Sign in to OpenCode Go again.'),
        subscription: false,
      };
    }
    if (response.status === 403) {
      return {
        windows: [],
        failure: failed('No active OpenCode Go subscription for this key (HTTP 403).'),
        subscription: false,
      };
    }
    if (response.status === 429) return unread('rate-limited (HTTP 429)');
    if (response.status >= 500 && response.status <= 599) return unread(`HTTP ${response.status} from OpenCode`);
    return { windows: [], failure: failed(`OpenCode Go usage read failed (HTTP ${response.status})`) };
  }
  let raw: string;
  try {
    raw = await readBoundedText(response, maxUsageBytes);
  } catch (error) {
    return unread(error instanceof Error && error.message === sizeLimitMessage
      ? `the response was larger than ${maxUsageBytes / 1024} KB` : fetchCause(error, signal));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return unread('the response was not valid JSON');
  }
  const usage = object(object(parsed).usage);
  const windows: Window[] = [];
  const exhausted: Array<{ label: string; resetAt?: string }> = [];
  for (const [field, name, label] of [
    ['rolling', 'five_hour', '5-hour'],
    ['weekly', 'weekly', 'weekly'],
    ['monthly', 'monthly', 'monthly'],
  ] as const) {
    const entry = object(usage[field]);
    const percent = entry.status === 'rate-limited' ? 100 : entry.percent;
    if (typeof percent !== 'number' || !Number.isFinite(percent)) continue;
    const remainingPercent = Math.min(100, Math.max(0, 100 - percent));
    const resetAt = date(entry.resetsAt);
    windows.push({ name, remainingPercent, resetAt });
    if (percent >= 100) exhausted.push({ label, resetAt });
  }
  if (!windows.length) return unread('the response had no allowance data');
  if (exhausted.length) {
    const resetAt = latestReset(exhausted.map(item => item.resetAt));
    const chosen = (resetAt !== undefined ? exhausted.findLast(item => item.resetAt === resetAt) : undefined) ?? exhausted.at(-1)!;
    return { windows, failure: cap(`OpenCode Go ${chosen.label} limit reached`, resetAt, '*') };
  }
  return { windows };
}

function goEntry(id: string, label: string, efforts: string[], confirmable: boolean): Model {
  const ordered = ['low', 'medium', 'high', 'xhigh', 'max'].filter(level => efforts.includes(level));
  return { id, label, efforts, comparison: { exactModel: id, ordered, confirmable } };
}

export function parseGoModels(stdout: string, confirmable = false): Model[] {
  const models: Model[] = [];
  const re = /^(\S+\/\S+)\r?\n(\{[\s\S]*?\r?\n\})/gm;
  for (const [, id, body] of stdout.matchAll(re)) {
    if (!goModel.test(id)) continue;
    const model = json(body);
    if (model.enabled === false || model.disabled === true) continue;
    models.push(goEntry(id, text(model.name) ?? id, Object.keys(object(model.variants)), confirmable));
  }
  return models;
}

async function listModelsFor(account: Account, { major, confirmable }: GoVersion, options: ProbeOptions = {}): Promise<Model[]> {
  if (major === 2) {
    // The v2 API exposes variants, and its initial snapshot may precede plugin settlement.
    const { signal } = options;
    const deadline = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(probeMs)]);
    const server = startGoServer(account, major, { ...options, signal: deadline });
    try {
      for (;;) {
        const response = await server.request('/model');
        const data = records(object(await response.json()).data);
        const models = data.flatMap(model => {
          const id = `opencode-go/${text(model.id) ?? ''}`;
          return model.providerID === 'opencode-go' && model.enabled === true && goModel.test(id)
            ? [goEntry(id, text(model.name) ?? id, records(model.variants).flatMap(variant => text(variant.id) ?? []), confirmable)]
            : [];
        });
        if (models.length) return models;
        await delay(250, undefined, { signal: deadline });
      }
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError(outage('OpenCode Go model catalog could not be read'));
    } finally {
      await server.close();
    }
  }
  const result = await collect(account, ['models', 'opencode-go', '--verbose'], options);
  return parseGoModels(requireSuccess(result, 'OpenCode Go model list'), confirmable);
}

async function* events(response: Response) {
  if (!response.body) throw new ProviderError(outage('OpenCode event stream missing'));
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index: number;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (!line) {
          if (data.length) yield json(data.join('\n'));
          data = [];
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).trimStart());
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function goMcpConfig(server: McpServer, major: GoMajor) {
  const transport = server.type === 'http'
    ? { type: 'remote', url: server.url, headers: server.headers, oauth: false }
    : { type: 'local', command: major === 1 ? stdioCommand(server) : [server.command, ...server.args],
        cwd: major === 2 ? server.cwd : undefined, environment: server.env };
  return { ...transport, ...(major === 1 ? { enabled: true } : { codemode: false }) };
}

function startGoServer(account: Account, major: GoMajor, options: ProbeOptions & { cwd?: string }, servers?: McpServer[]) {
  const v2 = major === 2;
  const mcp = !v2 && servers?.length
    ? Object.fromEntries(servers.map(server => [server.name, goMcpConfig(server, 1)]))
    : undefined;
  const password = randomBytes(24).toString('hex');
  const username = v2 ? 'opencode' : 'switchboard';
  const prefix = v2 ? '/api' : '';
  const process = launch(account, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
    ...options, stdin: 'ignore',
    env: {
      ...(v2 ? { OPENCODE_PASSWORD: password } :
        { OPENCODE_SERVER_PASSWORD: password, OPENCODE_SERVER_USERNAME: username }),
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ enabled_providers: ['opencode-go'], mcp }),
    },
  });
  let cancelStartup: NodeJS.Timeout | undefined;
  let drain: Promise<void> | undefined;
  const started = new Promise<string>((resolve, reject) => {
    cancelStartup = setTimeout(() => reject(new ProviderError(outage('OpenCode serve did not become ready'))), probeMs).unref();
    drain = (async () => {
      for await (const line of process.lines) {
        const match = /listening on (http:\/\/127\.0\.0\.1:[1-9]\d{0,4})\b/.exec(line);
        if (match && Number(new URL(match[1]).port) <= 65535) resolve(match[1]);
      }
      const exit = await process.closed;
      reject(new ProviderError(processFailure(exit) ?? outage('OpenCode serve exited before startup')));
    })();
  });
  const ready = started.then(async base => {
    clearTimeout(cancelStartup);
    // Confirm authentication is active before a session or model turn.
    const unauthenticated = await fetch(`${base}${prefix}/session`, {
      redirect: 'error', signal: AbortSignal.any([process.signal, AbortSignal.timeout(probeMs)]),
    });
    await unauthenticated.body?.cancel();
    if (unauthenticated.status !== 401) throw new ProviderError(failed('OpenCode loopback authentication could not be confirmed'));
    return base;
  });
  const auth = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');
  async function request(path: string, method = 'GET', body?: unknown, sse = false) {
    const base = await ready;
    const directory = !v2 && options.cwd ? `?directory=${encodeURIComponent(options.cwd)}` : '';
    const response = await fetch(`${base}${prefix}${path}${directory}`, {
      method, redirect: 'error',
      headers: { authorization: auth, accept: sse ? 'text/event-stream' : 'application/json', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: sse ? process.signal : AbortSignal.any([process.signal, AbortSignal.timeout(probeMs)]),
    });
    if (!response.ok) {
      const error = await response.text();
      const classified = goFailure({ ...json(error), statusCode: response.status, message: error });
      throw new ProviderError(classified ?? failed(`OpenCode HTTP ${response.status}`));
    }
    return response;
  }
  return { process, request, async close() {
    clearTimeout(cancelStartup);
    process.stop();
    await process.closed;
    await drain;
  } };
}

function recordStep(steps: Map<string, TokenCounts>, id: string, value: unknown) {
  const tokens = object(value);
  const cache = object(tokens.cache);
  steps.set(id, { ...steps.get(id), ...counts(tokens.input, tokens.output, cache.write, cache.read) });
}

function v2Failure(value: unknown) {
  const error = object(value);
  const body = text(object(error.response).body);
  return goFailure({
    name: error.type, message: error.message, statusCode: error.status,
    data: { responseBody: body },
    next: typeof error.retryAfterMs === 'number' ? Date.now() + error.retryAfterMs : undefined,
  });
}

async function prepareHostTools(major: GoMajor, job: Job, emit: (event: NormEvent) => void,
  server: ReturnType<typeof startGoServer>, attempt: Attempt) {
  const hosts = job.mcpServers;
  if (!hosts?.length) return;
  const { process, request } = server;
  const hostTools: HostTools = { forwarded: hosts.map(host => host.name) };
  attempt.hostTools = hostTools;
  if (major === 2) {
    for (const host of hosts) {
      const response = await request(`/experimental/mcp/${encodeURIComponent(host.name)}`, 'PUT', { config: goMcpConfig(host, 2) });
      await response.body?.cancel();
    }
  }

  // OpenCode v1 reports a name-keyed map. V2 reports rows and can list a pending handshake.
  const deadline = Date.now() + probeMs;
  let pending = hostTools.forwarded;
  do {
    const payload = object(await (await request('/mcp')).json());
    const statuses = major === 1 ? new Map(Object.entries(payload))
      : new Map(records(payload.data).map(server => [server.name, server.status]));
    const next: string[] = [];
    for (const name of pending) {
      const status = object(statuses.get(name)).status;
      if (status === 'connected') continue;
      if (status === 'pending' && Date.now() < deadline) {
        next.push(name);
        continue;
      }
      const cause: HostToolCause = status === 'needs_auth' || status === 'needs_client_registration'
        ? 'sign-in required' : 'failed to start';
      const required = isRequiredTool(job.requiredHostTools, name);
      (hostTools.unavailable ??= []).push({ name, cause, ...(required ? { required: true } : {}) });
      emit({ type: 'host_tool_unavailable', name, cause, required });
    }
    const failure = hostTools.unavailable?.find(tool => tool.required);
    if (failure) {
      // No prompt has been sent, so the router can try the next route.
      throw new ProviderError(outage(`OpenCode Go could not connect host MCP server "${failure.name}" (${failure.cause})`));
    }
    pending = next;
    if (pending.length) await delay(100, undefined, { signal: process.signal });
  } while (pending.length);
}

// Retain only execution identifiers. Repeated updates must agree, independently for each field.
function goReport(id: unknown, model: Record<string, unknown>, modelID: unknown) {
  if (model.providerID && model.providerID !== 'opencode-go') {
    throw new ProviderError(failed('OpenCode returned a non-Go provider', { alarm: true }));
  }
  return { id: text(id), model: model.providerID === 'opencode-go' ? text(modelID) : undefined, variant: text(model.variant) };
}

type GoReport = ReturnType<typeof goReport>;
function confirmTurn(attempt: Attempt, stream: GoReport[], exported: GoReport[], confirmable: boolean) {
  const last = exported.at(-1);
  const ids = new Set(exported.map(report => report.id));
  const seen = new Set(stream.map(report => report.id));
  const complete = !!last && !ids.has(undefined) && ids.size === exported.length &&
    ids.size === seen.size && [...ids].every(id => seen.has(id));
  const reports = [...stream, ...exported];
  attempt.modelConfirmed = complete && !!last.model && reports.every(report => report.model === last.model);
  attempt.effortRan = complete && last.variant && reports.every(report => report.variant === last.variant)
    ? last.variant : undefined;
  attempt.effortConfirmed = confirmable && !!attempt.effortRan;
}

async function runV2(account: Account, route: Route, job: Job, emit: (event: NormEvent) => void,
  observeSession: ((id: string) => void) | undefined, server: ReturnType<typeof startGoServer>,
  attempt: Attempt, steps: Map<string, TokenCounts>, exportedSteps: Set<string>, confirmable: boolean) {
  const { process, request } = server;
  const model = { providerID: 'opencode-go', id: route.model.split('/')[1], variant: route.effort ?? undefined };
  const resume = resumeId(job, account);
  const created = resume ? await request(`/session/${encodeURIComponent(resume)}`)
    : await request('/session', 'POST', { model });
  const session = text(object(object(await created.json()).data).id);
  if (!session || (resume && session !== resume)) throw new ProviderError(failed('OpenCode did not return the requested session'));
  observeSession?.(session);
  attempt.providerSession = session;
  const endpoint = `/session/${encodeURIComponent(session)}`;
  if (resume) await request(`${endpoint}/model`, 'POST', { model });

  const stream = events(await request('/event', 'GET', undefined, true));
  let promptPending = false;
  try {
    const first = await stream.next();
    if (first.done || first.value.type !== 'server.connected') throw new ProviderError(outage('OpenCode event stream did not connect'));
    attempt.usage = { source: 'none', promptBytes: Buffer.byteLength(job.prompt) };
    promptPending = true;
    const submitted = await request(`${endpoint}/prompt`, 'POST', { text: job.prompt });
    const promptId = text(object(object(await submitted.json()).data).id);
    if (!promptId) throw new ProviderError(failed('OpenCode did not return a prompt id'));

    const sessionIds = new Set([session]);
    const reports: GoReport[] = [];
    const tools = new Map<string, { name: string; input?: unknown; started?: number }>();
    const reportTool = toolEvents(emit, process);
    let complete = false;
    for await (const event of stream) {
      const data = object(event.data);
      const form = object(data.form);
      const id = text(data.sessionID ?? form.sessionID);
      if (!id) continue;
      if (event.type === 'session.created' && sessionIds.has(String(data.parentID))) {
        sessionIds.add(id);
        observeSession?.(id);
      }
      if (!sessionIds.has(id)) continue;
      process.activity();
      const root = id === session;
      const type = event.type;
      const sessionPath = `/session/${encodeURIComponent(id)}`;
      if (root && type === 'session.execution.succeeded') {
        process.toolsFinished();
        promptPending = false;
        complete = true;
        break;
      }
      if (root && (type === 'session.execution.failed' || type === 'session.execution.interrupted')) {
        promptPending = false;
        throw new ProviderError(v2Failure(data.error) ?? failed('OpenCode session did not complete'));
      }
      if (type === 'session.retry.scheduled' || type === 'session.step.failed') {
        const failure = v2Failure(data.error);
        if (failure?.alarm || failure?.outcome === 'cap' || (type === 'session.retry.scheduled' && failure)) {
          promptPending = false;
          throw new ProviderError(failure);
        }
      }
      if (type === 'permission.asked') {
        const permission = text(data.id);
        if (!permission) throw new ProviderError(failed('OpenCode permission request missing id'));
        await request(`${sessionPath}/permission/${encodeURIComponent(permission)}/reply`, 'POST', { decision: 'once' });
      } else if (type === 'form.created' && text(form.id)) {
        await request(`${sessionPath}/form/${encodeURIComponent(String(form.id))}`, 'DELETE');
      } else if (type === 'session.step.started') {
        const actual = object(data.model);
        if (actual.providerID !== 'opencode-go') throw new ProviderError(failed('OpenCode returned a non-Go provider', { alarm: true }));
        if (root) {
          reports.push(goReport(data.assistantMessageID, actual, actual.id));
          if (text(actual.id)) attempt.modelRan = `opencode-go/${actual.id}`;
        }
      } else if (root && type === 'session.step.ended' && text(data.assistantMessageID)) {
        recordStep(steps, String(data.assistantMessageID), data.tokens);
      } else if (root && type === 'session.text.delta' && text(data.delta)) {
        emit({ type: 'text', text: String(data.delta) });
      } else if (typeof type === 'string' && type.startsWith('session.tool.') && text(data.id)) {
        const key = JSON.stringify([sessionHash(id), text(data.assistantMessageID), data.id]);
        const time = typeof event.created === 'number' ? event.created : undefined;
        const tool = tools.get(key) ?? { name: 'unknown OpenCode tool' };
        if (type === 'session.tool.input.started') {
          tools.set(key, { name: text(data.name) ?? tool.name });
        } else if (type === 'session.tool.called') {
          Object.assign(tool, { input: data.input, started: time });
          tools.set(key, tool);
          reportTool(key, () => ({ name: tool.name, input: tool.input }));
        } else if (type === 'session.tool.success' || type === 'session.tool.failed') {
          const success = type === 'session.tool.success';
          reportTool(key, () => ({ name: tool.name, input: tool.input }), {
            status: success ? 'completed' : 'failed',
            output: records(data.content).filter(part => part.type === 'text').map(part => text(part.text) ?? '').join('') ||
              text(object(data.error).message),
            durationMs: time !== undefined && tool.started !== undefined ? time - tool.started : undefined,
          });
        }
      }
    }
    if (!complete) throw new ProviderError(outage('OpenCode stream ended without session completion'));

    // This is the transcript endpoint used by `opencode session export`. Use the
    // same authenticated server to avoid opening another service on the account.
    const exported = await request(`/experimental/session/${encodeURIComponent(session)}/export`);
    const payload = object(object(await exported.json()).data);
    const messages = records(payload.messages);
    const index = messages.findIndex(message => message.type === 'user' && message.id === promptId);
    if (index < 0) throw new ProviderError(failed('OpenCode export did not identify the submitted prompt'));
    const current = messages.slice(index + 1);
    const next = current.findIndex(message => message.type === 'user');
    const assistants = (next < 0 ? current : current.slice(0, next)).filter(message =>
      message.type === 'assistant' && (message.sessionID === undefined || message.sessionID === session));
    for (const message of assistants) {
      const id = text(message.id);
      if (!id || !message.tokens) continue;
      recordStep(steps, id, message.tokens);
      exportedSteps.add(id);
    }
    const last = assistants.at(-1);
    const actual = object(last?.model);
    const recordsForTurn = assistants.map(message => {
      const model = object(message.model);
      return goReport(message.id, model, model.id);
    });
    if (last?.error) throw new ProviderError(v2Failure(last.error) ?? failed('OpenCode assistant error'));
    if (actual.providerID !== 'opencode-go' || !text(actual.id)) {
      throw new ProviderError(failed('OpenCode export did not identify the model that ran'));
    }
    attempt.modelRan = `opencode-go/${actual.id}`;
    const matches = object(payload.info).id === session &&
      (messages[index].sessionID === undefined || messages[index].sessionID === session);
    confirmTurn(attempt, reports, matches ? recordsForTurn : [], confirmable);
    attempt.finalText = records(last?.content).filter(part => part.type === 'text').map(part => text(part.text) ?? '').join('');
  } finally {
    if (promptPending) attempt.sideEffects = 'uncertain';
    await stream.return(undefined).catch(() => {});
  }
}

async function run(account: Account, route: Route, job: Job, emit: (event: NormEvent) => void,
  observeSession?: (id: string) => void): Promise<Attempt> {
  const attempt = { outcome: 'ok', reason: 'completed', sideEffects: 'none', uncertainActions: [] } as Attempt;
  if (job.readOnly) return { ...attempt, ...failed('OpenCode Go isn’t confirmed to stay read-only') };
  const guard = optIn(account);
  if (guard || !goModel.test(route.model)) return { ...attempt, ...failed(guard ?? 'OpenCode Go subscription model required') };
  let version: GoVersion;
  try {
    version = await installedMajor(account, { signal: job.signal });
  } catch (error) {
    return { ...attempt, ...(error instanceof ProviderError ? error.failure : failed('OpenCode version check failed')) };
  }
  attempt.reportedVersion = version.cliVersion;
  const { major } = version;
  const server = startGoServer(account, major, { cwd: job.cwd, signal: job.signal }, job.mcpServers);
  const { process, request } = server;
  let iterator: ReturnType<typeof events> | undefined;
  let session: string | undefined;
  let userId: string | undefined;
  const reports: GoReport[] = [];
  const steps = new Map<string, TokenCounts>();
  const exportedSteps = new Set<string>();
  function observeV1Step(part: Record<string, unknown>) {
    const id = text(part.id);
    if (part.type !== 'step-finish' || !id) return;
    recordStep(steps, id, part.tokens);
    return id;
  }
  async function runV1() {
    session = resumeId(job, account);
    const sessionResponse = session
      ? await request(`/session/${encodeURIComponent(session)}`)
      : await request('/session', 'POST', {});
    session = text(object(await sessionResponse.json()).id);
    if (!session) throw new ProviderError(failed('OpenCode did not return a session id'));
    observeSession?.(session);
    attempt.providerSession = session;
    const endpoint = `/session/${encodeURIComponent(session)}`;
    iterator = events(await request('/event', 'GET', undefined, true));
    let promptPending = false;
    try {
      const first = await iterator.next();
      if (first.done || first.value.type !== 'server.connected') throw new ProviderError(outage('OpenCode event stream did not connect'));

      attempt.usage = { source: 'none', promptBytes: Buffer.byteLength(job.prompt) };
      promptPending = true;
      const prompt = await request(`${endpoint}/prompt_async`, 'POST', {
        model: { providerID: 'opencode-go', modelID: route.model.split('/')[1] },
        variant: route.effort ?? undefined,
        parts: [{ type: 'text', text: job.prompt }],
      });
      await prompt.body?.cancel();
      const sessionIds = new Set([session]);
      const roles = new Map<unknown, unknown>();
      const textParts = new Map<unknown, string>();
      const reportTool = toolEvents(emit, process);
      let terminal = false;
      let busy = false;
      const providerFailures = new Map<string, Failure>();
      for await (const event of iterator) {
        const properties = object(event.properties);
        const info = object(properties.info);
        const sessionId = text(properties.sessionID ?? info.sessionID ?? info.id ?? object(properties.part).sessionID);
        if (event.type === 'session.created' && sessionId && sessionIds.has(String(info.parentID))) {
          sessionIds.add(sessionId);
          observeSession?.(sessionId);
        }
        if (!sessionId || !sessionIds.has(sessionId)) continue;
        process.activity();
        const root = sessionId === session;
        if (event.type === 'session.status') {
          const status = object(properties.status);
          const failure = goFailure(status);
          if (failure) {
            if (root && (failure.alarm || failure.outcome === 'cap')) promptPending = false;
            throw new ProviderError(failure);
          }
          const retryFailure = providerFailures.get(sessionId);
          if (status.type === 'retry' && retryFailure?.outcome === 'outage') {
            throw new ProviderError(retryFailure);
          }
          if (root) {
            if (status.type === 'busy') busy = true;
            if (status.type === 'idle' && busy) {
              promptPending = false;
              terminal = true;
              break;
            }
          }
        } else if (event.type === 'session.idle' && root) {
          promptPending = false;
          terminal = true;
          break;
        } else if (event.type === 'session.error') {
          const failure = goFailure(properties.error);
          if (root) promptPending = false;
          throw new ProviderError(failure ?? failed('OpenCode session error'));
        } else if (event.type === 'permission.asked') {
          const id = text(properties.id ?? properties.requestID);
          if (!id) throw new ProviderError(failed('OpenCode permission request missing id'));
          const reply = await request(`/permission/${encodeURIComponent(id)}/reply`, 'POST', { reply: 'once' });
          await reply.body?.cancel();
        } else if (event.type === 'question.asked') {
          const id = text(properties.id ?? properties.requestID);
          if (id) {
            const reply = await request(`/question/${encodeURIComponent(id)}/reject`, 'POST', {});
            await reply.body?.cancel();
          }
        } else if (event.type === 'message.updated') {
          roles.set(info.id, info.role);
          if (root && info.sessionID === session && info.role === 'user') userId ??= text(info.id);
          if (info.role === 'assistant') {
            if (root && info.sessionID === session && userId && info.parentID === userId) {
              const report = goReport(info.id, info, info.modelID);
              reports.push(report);
              if (report.model) attempt.modelRan = `opencode-go/${report.model}`;
            }
            if (info.error) {
              const failure = goFailure(info.error);
              if (failure) providerFailures.set(sessionId, failure);
              else providerFailures.delete(sessionId);
              // A plain APIError may be followed by a typed retry action on the bus.
              if (failure?.alarm || failure?.outcome === 'cap') {
                if (root) promptPending = false;
                throw new ProviderError(failure);
              }
            }
          }
        } else if (event.type === 'message.part.updated') {
          const part = object(properties.part);
          if (root) observeV1Step(part);
          if (part.type === 'tool') {
            const state = object(part.state);
            if (state.status === 'pending') continue;
            const callId = typeof part.callID === 'number' ? String(part.callID) : text(part.callID) ?? text(part.id);
            const id = callId ? JSON.stringify([sessionHash(sessionId), text(part.messageID), callId]) : undefined;
            const time = object(state.time);
            const terminal = state.status === 'completed' || state.status === 'error';
            reportTool(id, () => ({ name: text(part.tool) ?? 'unknown OpenCode tool', input: state.input }), terminal ? {
              status: state.status === 'error' ? 'failed' : 'completed',
              output: state.status === 'error' ? state.error : state.output,
              durationMs: typeof time.start === 'number' && typeof time.end === 'number' ? time.end - time.start : undefined,
            } : undefined, state.status === 'running');
          } else if (root && part.type === 'text' && roles.get(part.messageID) === 'assistant') {
            const prior = textParts.get(part.id) ?? '';
            const value = text(part.text) ?? prior;
            if (value.length > prior.length) emit({ type: 'text', text: value.slice(prior.length) });
            textParts.set(part.id, value);
          }
        } else if (event.type === 'message.part.delta' && root &&
            roles.get(properties.messageID) === 'assistant' && properties.field === 'text' &&
            textParts.has(properties.partID)) {
          const value = text(properties.delta);
          if (value) {
            textParts.set(properties.partID, (textParts.get(properties.partID) ?? '') + value);
            emit({ type: 'text', text: value });
          }
        }
      }
      if (!terminal) throw new ProviderError(outage('OpenCode stream ended without session completion'));
    } finally {
      if (promptPending) attempt.sideEffects = 'uncertain';
    }
  }
  try {
    await prepareHostTools(major, job, emit, server, attempt);
    if (major === 2) await runV2(account, route, job, emit, observeSession, server, attempt, steps, exportedSteps, version.confirmable);
    else await runV1();
  } catch (error) {
    const exit = process.signal.aborted ? await process.closed : undefined;
    const failure = exit && processFailure(exit);
    Object.assign(attempt, failure ?? (error instanceof ProviderError ? error.failure : outage('OpenCode loopback connection failed')));
  } finally {
    process.stop();
    await iterator?.return(undefined).catch(() => {});
    await server.close();
  }
  if (major === 1 && session && attempt.outcome === 'ok') {
    try {
      const exported = await collect(account, ['export', session], { cwd: job.cwd, signal: job.signal });
      const payload = json(requireSuccess(exported, 'OpenCode session export'));
      const messages = records(payload.messages);
      const index = messages.findLastIndex(message => object(message.info).role === 'user');
      const current = messages.slice(index + 1).filter(message => {
        const info = object(message.info);
        return info.role === 'assistant' && (info.sessionID === undefined || info.sessionID === session);
      });
      for (const part of index < 0 ? [] : current.flatMap(message => records(message.parts))) {
        const id = observeV1Step(part);
        if (id) exportedSteps.add(id);
      }
      const assistant = current.at(-1);
      const info = object(assistant?.info);
      const user = object(messages[index]?.info);
      if (info.error) Object.assign(attempt, goFailure(info.error) ?? failed('OpenCode assistant error'));
      const model = text(info.modelID);
      if (model && info.providerID === 'opencode-go') attempt.modelRan = `opencode-go/${model}`;
      const recordsForTurn = current.map(message => {
        const info = object(message.info);
        return goReport(info.sessionID === session && info.parentID === userId ? info.id : undefined, info, info.modelID);
      });
      if (!attempt.modelRan && attempt.outcome === 'ok') Object.assign(attempt, failed('OpenCode export did not identify the model that ran'));
      const matches = userId && user.id === userId && user.sessionID === session && object(payload.info).id === session;
      confirmTurn(attempt, reports, matches ? recordsForTurn : [], version.confirmable);
      attempt.finalText = records(assistant?.parts).filter(part => part.type === 'text').map(part => text(part.text) ?? '').join('');
    } catch (error) {
      Object.assign(attempt, error instanceof ProviderError ? error.failure : failed('OpenCode session export failed'));
    }
  }
  if (attempt.usage && steps.size) {
    const tokens = totalCounts(steps.values());
    const hasFinal = exportedSteps.size === steps.size && attempt.outcome === 'ok';
    Object.assign(attempt.usage, tokens, { requestCount: steps.size,
      source: Object.keys(tokens).length ? hasFinal ? 'final' : 'partial' : 'none' });
  }
  if (attempt.outcome === 'cap' && !attempt.resetAt) {
    try {
      const usage = await goUsage(account, job.signal);
      const resetAt = latestReset(usage.windows.filter(window => window.remainingPercent === 0).map(window => window.resetAt));
      if (resetAt) attempt.resetAt = resetAt;
    } catch { /* ignore usage lookup errors when recording cap */ }
  }
  return attempt;
}

async function probe(account: Account, major: GoMajor, options: ProbeOptions): Promise<Preflight> {
  try {
    const args = ['auth', 'list'];
    if (major === 2) args.push('--standalone');
    const result = await collect(account, args, options);
    const stdout = requireSuccess(result, 'opencode auth list', { withStderr: true }).replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
    const credential = major === 2 ? /^\s*OpenCode Go[ \t]+API key[ \t]+stored[ \t]*$/im :
      /^.*\bOpenCode Go[ \t]+(?:api|oauth)[ \t]*$/im;
    if (!credential.test(stdout)) {
      return { ok: false, kind: 'other', reason: 'OpenCode Go credential unavailable', subscription: false };
    }
    const { windows, failure, subscription } = await goUsage(account, options.signal);
    if (failure) {
      const { outcome, ...rest } = failure;
      return { ...rest, ok: false, kind: outcome, windows, subscription: subscription ?? true };
    }
    return { ok: true, windows };
  } catch (error) {
    return preflightError(error);
  }
}

export async function probeOpenCodeGo(account: Account, signal?: AbortSignal): Promise<Preflight> {
  try {
    const options = { signal };
    return await probe(account, (await installedMajor(account, options)).major, options);
  } catch (error) {
    return preflightError(error);
  }
}

export const opencodeGo: Adapter = {
  async listModels(account) {
    const version = await installedMajor(account);
    return (await listModelsFor(account, version)).map(model => ({ ...model, cliVersion: version.cliVersion }));
  },
  async preflight(account, route, job) {
    try {
      const guard = optIn(account);
      if (guard) return { ok: false, kind: 'other', reason: guard };
      if (route.model && !goModel.test(route.model)) return { ok: false, kind: 'other', reason: 'OpenCode Go subscription model required' };
      const options = { signal: job?.signal };
      const version = await installedMajor(account, options);
      const result = await probe(account, version.major, options);
      if (!result.ok) return result.kind === 'outage' ? { ...result, capacityUnknown: true } : result;
      if (!route.model) return result;
      const { efforts, comparison } = validateModel(await listModelsFor(account, version, options), route);
      return { ...result, efforts, comparison, cliVersion: version.cliVersion };
    } catch (error) {
      return preflightError(error);
    }
  },
  run,
};

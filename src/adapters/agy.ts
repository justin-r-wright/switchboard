// Headless arguments and stream parsing adapted from rodolfonobrega/agentbridge
// @4cbffb1, src/adapters/agy.ts (MIT).
import { closeSync, constants, fchmodSync, fstatSync, openSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { object } from '../config.js';
import { prependContextPointer, privateContextRoot, taskContextPointer } from '../context.js';
import { privateDirectory } from '../storage.js';
import { pendingProviderLog, readPendingProviderLog, runIdPattern } from '../timeline.js';
import type { Account, Adapter, Attempt, Job, Model, NormEvent, Preflight, Route, Window } from '../types.js';
import { counter, counts, requestId, sessionHash, totalCounts } from '../usage.js';
import { agyFailure, cap, outage } from './errors.js';
import { launch, collect, processFailure, ProviderError, requireSuccess } from './process.js';
import { date, effortRejected, failed, effortSetting, json, latestReset, optIn, preflightError, records, resumeId, strings, text, toolEvents, validateModel } from './shared.js';

const geminiScope = 'Gemini Models';
const otherScope = 'Claude and GPT models';
const effortSuffix = /-(low|medium|high|xhigh|max)$/;
const creditsOff = '{"useG1Credits":false}';
const skillPluginName = 'switchboard-multica';

export function agyScope(model: string): string {
  return /^(?:claude-|gpt-)/i.test(model) ? otherScope : geminiScope;
}

async function command(account: Account, name: string, args: string[] = [], job?: Pick<Job, 'signal' | 'cwd' | 'requestedVersion'>) {
  let signedOut = false;
  const process = launch(account, ['-p', name, '--output-format', 'json', ...args], {
    probe: true, stdin: 'ignore', signal: job?.signal, cwd: job?.cwd,
    onStderr(line) {
      if (line.includes('Authentication required')) {
        signedOut = true;
        process.stop();
      }
    },
  });
  let output = '';
  for await (const line of process.lines) output += line + '\n';
  const exit = await process.closed;
  const diagnostic = process.stderr();
  const response = json(output);
  const error = diagnostic.split('\n').find(line => line.startsWith('AGY_ERROR:'));
  const failure = signedOut || diagnostic.includes('Authentication required') ? failed('agy not signed in') : processFailure(exit)
    ?? agyFailure(exit.code, error ? json(error.slice('AGY_ERROR:'.length)) : {}, diagnostic + ' ' + String(response.error ?? ''));
  if (job?.requestedVersion && name === '/model' && effortRejected(diagnostic) && !failure?.alarm && !failure?.blockProvider &&
      (!failure || failure.outcome === 'other')) {
    throw new ProviderError(failed('agy rejected --effort'));
  }
  if (failure) throw new ProviderError(failure);
  if (exit.code !== 0 || response.status !== 'SUCCESS' || object(response.command).name !== name.slice(1)) {
    throw new ProviderError(failed(`agy ${name} failed (exit ${exit.code})`));
  }
  return object(object(response.command).data);
}

export function agyAllowance(data: Record<string, unknown>, model: string) {
  const scope = agyScope(model);
  const groups = records(data.groups);
  const relevant: Array<{ scope: string; resetAt?: string }> = [];
  const windows: Window[] = [];
  let scopeFound = false;
  for (const group of groups) {
    if (!text(group.name)) continue;
    const name = String(group.name);
    for (const bucket of records(group.buckets)) {
      if (typeof bucket.remaining_fraction !== 'number') continue;
      const resetAt = date(bucket.reset_time);
      windows.push({
        name: `${name} ${text(bucket.window) ?? 'quota'}`, resetAt,
        remainingPercent: bucket.remaining_fraction * 100, appliesTo: { pool: name },
      });
      if (name !== scope) continue;
      scopeFound = true;
      if (bucket.remaining_fraction === 0) relevant.push({ scope: name, resetAt });
    }
  }
  const failure = model && relevant.length ? cap(`agy ${scope} quota exhausted`, latestReset(relevant.map(window => window.resetAt)), scope)
    : (model && !scopeFound) || !windows.length ? outage('agy subscription usage could not be confirmed') : undefined;
  return { failure, windows };
}

function modelFlags(route: Route): string[] {
  return ['--model', route.model, ...(route.effort ? ['--effort', route.effort] : [])];
}

function agyModel(id: string, label: string, effort: Record<string, unknown>): Model {
  const efforts = effort.adjustable === false ? [] : strings(effort.available);
  const ordered = effort.adjustable === true
    ? ['low', 'medium', 'high', 'xhigh', 'max'].filter(level => efforts.includes(level)) : [];
  // The catalog describes selectable settings. No verified agy root turn reports both fields yet.
  return { id, label, efforts, comparison: { exactModel: id, ordered, confirmable: false } };
}

async function localVersion(account: Account, job?: Pick<Job, 'signal' | 'cwd'>) {
  try {
    const result = await collect(account, ['--version'], { cwd: job?.cwd, signal: job?.signal, maxOutputBytes: 1024 });
    return /^(?:agy )?(\d{1,9}\.\d{1,9}\.\d{1,9})$/.exec(requireSuccess(result, 'agy version').trim())?.[1];
  } catch { return undefined; }
}

async function listModels(account: Account, job?: Pick<Job, 'signal' | 'cwd'>): Promise<Model[]> {
  const stdout = requireSuccess(await collect(account, ['models'], job), 'agy model list');
  const bases = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const [id, label] = line.split('\t');
    if (label && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id)) {
      bases.set(id.replace(effortSuffix, ''), label.replace(/ \((?:low|medium|high|xhigh|max)\)$/i, ''));
    }
  }
  // Limit simultaneous CLI probes to avoid opening many credential sessions.
  const models: Model[] = [];
  const items = [...bases];
  for (let offset = 0; offset < items.length; offset += 4) {
    models.push(...await Promise.all(items.slice(offset, offset + 4).map(async ([id, label]) => {
      const effort = await command(account, '/effort', ['--model', id], job);
      return agyModel(id, label, effort);
    })));
  }
  const cliVersion = await localVersion(account, job);
  const config = await command(account, '/config', [], job).catch(() => undefined);
  const setting = config && effortSetting('agy', config.config ?? config, true);
  const effortOverride = !config || !!setting;
  return models.map(entry => ({ ...entry, cliVersion, effortOverride, setting }));
}

function prepareLog(run: string) {
  const file = pendingProviderLog(run);
  privateDirectory(dirname(file));
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.()) throw new Error('agy log must be a regular file owned by the current user');
    if ((info.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    return { file, offset: info.size };
  } finally {
    closeSync(fd);
  }
}

const usageKeys = ['input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'cache_write_tokens', 'total_tokens'] as const;
type NativeUsage = Partial<Record<typeof usageKeys[number], number>>;

function nativeUsage(raw: unknown): NativeUsage {
  const usage = object(raw);
  return Object.fromEntries(usageKeys.flatMap(key => {
    const value = counter(usage[key]);
    return value === undefined ? [] : [[key, value]];
  }));
}

function generationCalls(run: string, offset: number): number | undefined {
  try {
    const log = readPendingProviderLog(run, offset);
    const traces = new Set<string>();
    for (const match of log?.matchAll(/^[IWEF]\d{4} [^\n]*? http_helpers\.go:\d+\] URL: https:\/\/\S+:streamGenerateContent\S* Trace: ([\w-]{1,128}) ResponseID:/gm) ?? []) {
      traces.add(match[1]);
    }
    return traces.size || undefined;
  } catch { /* diagnostic output can be unavailable without affecting the run */ }
}

async function prepareAgyContext(account: Account, job: Job) {
  const help = await collect(account, ['--help'], { signal: job.signal, cwd: job.cwd });
  const usage = help.output + '\n' + help.stderr;
  if (processFailure(help) || !/^\s*--add-dir(?:\s|=|$)/m.test(usage)) return;
  const context = await privateContextRoot('switchboard-agy-', job.cwd, account.home).catch(() => undefined);
  if (!context) return;
  try {
    let skillsDir: string | undefined;
    if (/^\s*plugin\s+\S/m.test(usage)) {
      // Antigravity deduplicates workspace skills by name across --add-dir
      // roots. A workspace plugin gives bound bundles their own native names.
      const plugin = join(context.root, '.agents', 'plugins', skillPluginName);
      try {
        await mkdir(plugin, { recursive: true, mode: 0o700 });
        await writeFile(join(plugin, 'plugin.json'), JSON.stringify({
          name: skillPluginName, version: '1.0.0', description: 'Multica task skills',
        }), { mode: 0o600, flag: 'wx' });
        skillsDir = join(plugin, 'skills');
      } catch { /* instructions can still load, with a skills pointer */ }
    }
    const pointer = await taskContextPointer(job.cwd, { instructionsDir: context.root, skillsDir });
    return { ...context, pointer };
  } catch (error) {
    await context.cleanup();
    throw error;
  }
}

async function run(account: Account, route: Route, job: Job, emit: (event: NormEvent) => void,
  observeSession?: (id: string) => void): Promise<Attempt> {
  const attempt: Attempt = { outcome: 'ok', reason: 'completed', sideEffects: 'none', uncertainActions: [] };
  if (job.readOnly) return { ...attempt, ...failed('Antigravity can’t be held to read-only') };
  const guard = optIn(account);
  if (guard) return { ...attempt, ...failed(guard) };
  let log: ReturnType<typeof prepareLog> | undefined;
  try {
    const reportedVersion = job.requestedVersion && await localVersion(account, job);
    if (job.requestedVersion && reportedVersion !== job.requestedVersion) {
      return { ...attempt, ...failed('agy version changed before execution'), reportedVersion,
        trialIssue: reportedVersion ? 'version_changed' : 'version_unknown' };
    }
    // Preserve the resolution check, but never promote it to a turn observation.
    const model = await command(account, '/model', modelFlags(route), job);
    if (!text(model.id)) return { ...attempt, ...failed('agy did not resolve the model') };
    if (job.runId && runIdPattern.test(job.runId)) log = prepareLog(job.runId);
  } catch (error) {
    const failure = error instanceof ProviderError ? error.failure : failed('agy could not prepare run');
    return { ...attempt, ...failure, trialIssue: failure.reason === 'agy rejected --effort' ? 'rejected' : undefined };
  }
  const multica = job.platform === 'multica';
  let context: Awaited<ReturnType<typeof prepareAgyContext>>;
  try {
    context = multica ? await prepareAgyContext(account, job) : undefined;
    const pointer = context ? context.pointer : multica ? await taskContextPointer(job.cwd) : undefined;
    const prompt = prependContextPointer(job.prompt, pointer);
    return await runTurn(account, route, job, emit, attempt, log, prompt, context?.root, observeSession);
  } catch (error) {
    if (error instanceof ProviderError && error.failure.reason === 'agy not signed in') {
      return { ...attempt, ...error.failure };
    }
    throw error;
  } finally {
    await context?.cleanup();
  }
}

async function runTurn(
  account: Account, route: Route, job: Job, emit: (event: NormEvent) => void,
  attempt: Attempt, log: ReturnType<typeof prepareLog> | undefined,
  prompt: string, contextRoot?: string, observeSession?: (id: string) => void,
): Promise<Attempt> {
  const args = [
    '-p', prompt, '--output-format', 'stream-json', ...modelFlags(route),
    '--dangerously-skip-permissions', '--settings', creditsOff, ...(log ? ['--log-file', log.file] : []), '--disable-slash-commands',
  ];
  const resume = resumeId(job, account);
  if (resume) {
    observeSession?.(resume);
    args.push('--conversation', resume);
  }
  if (contextRoot) args.push('--add-dir', contextRoot);
  let signedOut = false;
  const process = launch(account, args, {
    cwd: job.cwd, signal: job.signal, stdin: 'ignore',
    onStderr(line) {
      if (line.includes('Authentication required')) {
        signedOut = true;
        process.stop();
      }
    },
  });
  const reportTool = toolEvents(emit, process);
  const stepUsage = new Map<string, NativeUsage>();
  const requestIds = new Set<string>();
  function observeRequest(fields: Record<string, unknown>) {
    const id = requestId(fields.request_id ?? fields.requestId ?? fields.inference_request_id);
    if (id) requestIds.add(id);
  }
  function observeConversation(value: unknown): string | undefined {
    const id = text(value);
    if (id) observeSession?.(id);
    return id;
  }
  let result: Record<string, unknown> | undefined;
  let root: string | undefined;
  let model: unknown;
  let conflict: Attempt['conflict'];
  let finalText = '';
  try {
    for await (const line of process.lines) {
      const event = json(line);
      const conversation = observeConversation(event.conversation_id);
      attempt.providerSession ||= conversation;
      observeRequest(event);
      if (event.event === 'init') {
        const init = object(event.init);
        if (init.child || event.parent_conversation_id || init.parent_conversation_id) continue;
        if (!conversation || (root && (root !== conversation || model !== init.model))) conflict = 'models';
        if (init.effort !== undefined && init.effort !== route.effort) conflict = 'levels';
        root = conversation;
        model = init.model;
      } else if (event.event === 'step_update') {
        const step = object(event.step_update);
        observeRequest(step);
        const session = observeConversation(step.conversation_id) ?? attempt.providerSession;
        const children = records(object(step.subagent_info).subagents);
        for (const child of children) observeConversation(child.conversation_id);
        const stepId = typeof step.step_index === 'number'
          ? JSON.stringify([session ? sessionHash(session) : null, step.step_index]) : undefined;
        if (stepId && step.usage) stepUsage.set(stepId, { ...stepUsage.get(stepId), ...nativeUsage(step.usage) });
        if (step.step_type === 'agent_response') {
          const delta = text(step.text_delta);
          if (delta) {
            finalText += delta;
            emit({ type: 'text', text: delta });
          }
        } else if (step.step_type === 'tool' || step.subagent_info) {
          const info = object(step.tool_info);
          const name = text(step.tool_name ?? info.name) ?? (step.subagent_info ? 'spawn_agent' : undefined);
          if (!name && step.state === 'ACTIVE') continue;
          const terminal = step.state === 'DONE' || info.error != null;
          reportTool(stepId, () => {
            const fields = object(info.parameters);
            return name === 'call_mcp_tool' && fields.ToolName
              ? { name: `mcp__${fields.ServerName}__${fields.ToolName}`, input: fields.Arguments }
              : { name: name ?? 'unknown agy tool', input: info.parameters };
          }, terminal ? {
            status: info.error != null ? 'failed' : 'completed',
            output: text(object(info.error).message) ?? info.output ??
              (children.length ? children.slice(0, 20).map(child => {
                const id = text(child.conversation_id);
                return { role: text(child.role), conversation: id ? sessionHash(id) : undefined };
              }) : undefined),
            durationMs: typeof step.duration_seconds === 'number' ? step.duration_seconds * 1000 : undefined,
          } : undefined, step.state === 'ACTIVE');
        }
      } else if (event.event === 'result') {
        process.toolsFinished();
        const next = object(event.result);
        if (!root || (conversation && conversation !== root) || next.conversation_id !== root ||
            (next.model !== undefined && next.model !== model)) conflict = 'models';
        if (next.effort !== undefined && next.effort !== route.effort) conflict = 'levels';
        if (result && (object(result.usage).thinking_tokens !== object(next.usage).thinking_tokens ||
            result.status !== next.status || result.num_turns !== next.num_turns)) conflict = 'tokens';
        result = next;
        const session = observeConversation(result.conversation_id);
        attempt.providerSession ||= session;
        observeRequest(result);
      }
    }
  } catch (error) {
    process.stop();
    await process.closed;
    throw error;
  }
  const exit = await process.closed;
  const stderr = process.stderr();
  const error = stderr.split('\n').find(line => line.startsWith('AGY_ERROR:'));
  const diagnostic = [stderr, text(result?.error), text(object(result?.error).message)].filter(Boolean).join('\n');
  let failure = signedOut ? failed('agy not signed in') : processFailure(exit)
    ?? agyFailure(exit.code, error ? json(error.slice('AGY_ERROR:'.length)) : object(result?.error), diagnostic);
  if (!failure && (exit.code !== 0 || result?.status !== 'SUCCESS')) {
    failure = exit.code === 0 && !result ? outage('agy stream ended without a result')
      : failed(`agy run failed (exit ${exit.code}, status ${text(result?.status) ?? 'unknown'})`);
  }
  if (exit.code === 3 && (!failure || (!failure.alarm && !failure.blockProvider && !failure.watchdogTimeout))) {
    try {
      const quota = agyAllowance(await command(account, '/usage', [], job), route.model).failure;
      if (quota?.outcome === 'cap') failure = quota;
    } catch (error) {
      if (error instanceof ProviderError && error.failure.blockProvider) failure = error.failure;
    }
  }
  if (failure?.outcome === 'cap') failure.capScope = agyScope(route.model);
  if (failure) Object.assign(attempt, failure);
  attempt.modelConfirmed = !failure && !conflict && !!root && model === route.model;
  if (attempt.modelConfirmed) attempt.modelRan = route.model;
  if (effortRejected(diagnostic)) attempt.trialIssue = 'rejected';
  else if (conflict) {
    attempt.trialIssue = 'contradiction';
    attempt.conflict = conflict;
  }
  if (typeof model === 'string' && model !== route.model) attempt.reportedModel = model;
  attempt.effortConfirmed = false;
  attempt.finalText = text(result?.response) ?? finalText;
  const finalUsage = nativeUsage(result?.usage);
  const partialUsage = totalCounts(stepUsage.values());
  const hasFinal = Object.keys(finalUsage).length > 0;
  const turns = counter(result?.num_turns);
  // A result can carry the cumulative conversation. Steps describe the current invocation.
  const sessionTotal = hasFinal && (turns === undefined ? Boolean(resume) : turns > 1);
  const attemptFinal = hasFinal && !sessionTotal;
  if (attemptFinal && !resume && (result?.num_turns === undefined || turns === 1) && finalUsage.thinking_tokens !== undefined) {
    attempt.signal = { kind: 'thinking', tokens: finalUsage.thinking_tokens };
  }
  const usage = attemptFinal ? finalUsage : partialUsage;
  const native = hasFinal ? finalUsage : partialUsage;
  attempt.usage = {
    ...counts(usage.input_tokens, usage.output_tokens, usage.cache_write_tokens, usage.cache_read_tokens),
    source: attemptFinal ? 'final' : Object.keys(partialUsage).length ? 'partial' : 'none',
    agy: Object.keys(native).length ? native : undefined,
    agyScope: sessionTotal ? 'session' : undefined,
    promptBytes: Buffer.byteLength(prompt), requestCount: requestIds.size || undefined, requestIds: [...requestIds],
    generationCalls: log && job.runId ? generationCalls(job.runId, log.offset) : undefined,
  };
  return attempt;
}

export async function probeAgy(
  account: Account, route: Route = { account: account.id, model: '', effort: null }, job?: Job,
): Promise<Preflight> {
  let checkingUsage = true;
  try {
    const usage = agyAllowance(await command(account, '/usage', [], job), route.model);
    if (usage.failure) return { ...usage.failure, ok: false, kind: usage.failure.outcome, windows: usage.windows,
      capacityUnknown: usage.failure.outcome === 'outage', subscription: true };
    checkingUsage = false;
    const raw = await command(account, '/config', [], job);
    const config = object(raw.config ?? raw);
    const credits = await command(account, '/credits', [], job);
    if (config.useG1Credits === true || (typeof credits.remaining_credits === 'number' && credits.remaining_credits > 0)) {
      return { ok: false, kind: 'other', reason: 'agy AI credits are enabled or present', alarm: true, windows: usage.windows, subscription: true };
    }
    if (config.useG1Credits !== false || credits.remaining_credits !== 0) {
      return { ok: false, kind: 'outage', reason: 'agy credit settings could not be confirmed', windows: usage.windows, subscription: true };
    }
    if (route.model) {
      const effort = await command(account, '/effort', ['--model', route.model], job);
      const { efforts, comparison } = validateModel([agyModel(route.model, route.model, effort)], route);
      const setting = effortSetting('agy', config, !!route.effort);
      return { ok: true, windows: usage.windows, efforts, comparison,
        cliVersion: await localVersion(account, job), effortOverride: !!setting, setting };
    }
    return { ok: true, windows: usage.windows };
  } catch (error) {
    const failure = preflightError(error);
    if (!failure.ok && (failure.reason === 'agy not signed in' || failure.reason === 'agy exited in API-key mode')) {
      return { ...failure, subscription: false };
    }
    if (checkingUsage && !failure.ok && failure.kind === 'outage') return { ...failure, capacityUnknown: true };
    return failure;
  }
}

export const agy: Adapter = {
  listModels,
  async preflight(account, route, job) {
    const guard = optIn(account);
    if (guard) return { ok: false, kind: 'other', reason: guard };
    return probeAgy(account, route, job);
  },
  run,
};

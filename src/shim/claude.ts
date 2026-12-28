#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats, type Stats } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { describeTeam, expandRoutes, loadConfig, object, orderedRoutes } from '../config.js';
import { memberName } from '../fusion.js';
import { beginBrowserTurn, runInBrowserTurn } from '../adapters/browser-cleanup.js';
import { readHostMcpConfig } from '../adapters/claude-policy.js';
import { gitLookupEnv } from '../adapters/process.js';
import { json, records, text } from '../adapters/shared.js';
import { claudeConfigServers } from '../mcp.js';
import { runSignal } from '../gateway.js';
import { allAttempts, readSession, saveSession } from '../state.js';
import { createStreamRedactor, redact } from '../redact.js';
import type { Job, Origin } from '../types.js';
import { displayInput, displayOutput, fusionText, fusionTitle } from './display.js';
import { issueBackground, uuid } from './issue.js';

const noValue = new Set(['-p', '--print', '--verbose', '--strict-mcp-config', '--include-partial-messages']);
const withValue = new Set([
  '--model', '--effort', '--max-turns', '--resume', '--settings', '--mcp-config',
  '--disallowedTools', '--permission-mode', '--input-format', '--output-format',
]);
const forwarded = new Set(['--max-turns', '--settings', '--mcp-config', '--disallowedTools']);
const providerLabels = { claude: 'Claude Code', codex: 'Codex', 'opencode-go': 'OpenCode Go', agy: 'Antigravity' };
const contextLimit = 64 * 1024;
const taskContextDiscriminator = 'multica-daemon-task';
const runFile = promisify(execFile);
// Multica agents deliver their own work. In a reviewed run that waits until the review is back.
const holdDelivery = 'Don\'t post final comments, open or merge pull requests, or change the issue\'s status or assignee yet. ' +
  'List those steps at the end. You\'ll be asked to do them after the review.';

type FileStats = Stats | BigIntStats;

function isExactInteger(value: unknown): value is number | bigint {
  return typeof value === 'bigint' || (typeof value === 'number' && Number.isSafeInteger(value));
}

function hasTrustedOwnerAndMode(info: FileStats, uid: number): boolean {
  if (typeof info.uid === 'bigint') {
    return info.uid === BigInt(uid) && typeof info.mode === 'bigint' && (info.mode & 0o022n) === 0n;
  }
  return Number.isSafeInteger(info.uid) && info.uid === uid
    && typeof info.mode === 'number' && Number.isSafeInteger(info.mode) && (info.mode & 0o022) === 0;
}

function isTrustedDirectory(info: FileStats, uid: number): boolean {
  return info.isDirectory() && hasTrustedOwnerAndMode(info, uid);
}

function isTrustedFile(info: FileStats, uid: number): boolean {
  return info.isFile() && hasTrustedOwnerAndMode(info, uid);
}

function isWithinContextLimit(size: unknown): boolean {
  if (typeof size === 'bigint') return size >= 0n && size <= BigInt(contextLimit);
  return typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 && size <= contextLimit;
}

function sameIdentity(a: FileStats, b: FileStats): boolean {
  if (!isExactInteger(a.dev) || !isExactInteger(b.dev) || !isExactInteger(a.ino) || !isExactInteger(b.ino)) return false;
  const positiveIno = typeof a.ino === 'bigint' ? a.ino > 0n : a.ino > 0;
  return positiveIno && a.dev === b.dev && a.ino === b.ino;
}

function readIssueId(): string | undefined {
  try {
    const uid = process.getuid?.();
    if (typeof uid !== 'number' || !Number.isSafeInteger(uid) || uid < 0 || !constants.O_NOFOLLOW) return;
    const cwd = realpathSync(process.cwd());
    const dirPath = join(cwd, '.multica');
    const dirBefore = lstatSync(dirPath, { bigint: true });
    if (!isTrustedDirectory(dirBefore, uid) || realpathSync(dirPath) !== dirPath) return;
    const markerPath = join(dirPath, 'daemon_task_context.json');
    const fd = openSync(markerPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const dirAfter = lstatSync(dirPath, { bigint: true });
      if (!isTrustedDirectory(dirAfter, uid) || !sameIdentity(dirBefore, dirAfter) || realpathSync(dirPath) !== dirPath) return;
      const info = fstatSync(fd, { bigint: true });
      if (!isTrustedFile(info, uid) || !isWithinContextLimit(info.size)) return;
      const leaf = lstatSync(markerPath, { bigint: true });
      if (!isTrustedFile(leaf, uid) || !sameIdentity(leaf, info)) return;
      const buffer = Buffer.alloc(contextLimit + 1);
      let size = 0;
      while (size < buffer.length) {
        const count = readSync(fd, buffer, size, buffer.length - size, null);
        if (!count) break;
        size += count;
      }
      if (size > contextLimit) return;
      const context = json(buffer.toString('utf8', 0, size));
      if (context.managed_by !== taskContextDiscriminator) return;
      return uuid(context.issue_id);
    } finally {
      closeSync(fd);
    }
  } catch { /* a task context is optional */ }
}

async function multicaOrigin(): Promise<Origin | undefined> {
  const { MULTICA_AGENT_NAME, MULTICA_AGENT_ID, MULTICA_TASK_ID, MULTICA_SERVER_URL, MULTICA_CLI_PATH } = process.env;
  const name = MULTICA_AGENT_NAME?.replace(/\p{Cc}/gu, '') ?? '';
  const agentName = Array.from(name).slice(0, 100).join('') || undefined;
  const agentId = uuid(MULTICA_AGENT_ID);
  const taskId = uuid(MULTICA_TASK_ID);
  const issueId = readIssueId();
  if (!agentName && !agentId && !taskId && !issueId) return;
  const origin: Origin = { agentName, agentId, taskId, issueId };
  if (!issueId || !MULTICA_SERVER_URL || !MULTICA_CLI_PATH) return origin;
  try {
    const { hostname } = new URL(MULTICA_SERVER_URL);
    if (!hostname.startsWith('api.')) return origin;
    const webOrigin = new URL(`https://${hostname.slice(4)}`).origin;
    // ponytail: one CLI call per Multica run (≤3 s); cache the slug in state if that latency shows up; self-hosted hosts without an api. prefix get no link.
    const { stdout } = await runFile(MULTICA_CLI_PATH, ['workspace', 'get', '--output', 'json'], { timeout: 3000, maxBuffer: contextLimit });
    const slug = text(json(stdout).slug);
    if (slug && /^[a-z0-9-]{1,64}$/.test(slug)) origin.url = `${webOrigin}/${slug}/issues/${issueId}`;
  } catch { /* the run can proceed without an issue link */ }
  return origin;
}

function parseFlags(args: string[]) {
  let model: string | undefined;
  let resume: string | undefined;
  let effortOverride: true | undefined;
  let mcpConfig: string | null | undefined;
  const claudeArgs: string[] = [];
  const streamFormats = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const equal = args[i].indexOf('=');
    const flag = equal === -1 ? args[i] : args[i].slice(0, equal);
    if (noValue.has(flag) && equal === -1) {
      if (flag === '--strict-mcp-config') claudeArgs.push(flag);
      continue;
    }
    if (!withValue.has(flag)) {
      if (noValue.has(flag) || !/^--[a-z][a-z0-9-]*$/i.test(flag)) {
        throw new Error(`Unsupported Claude shim flag: ${flag}`);
      }
      // Multica sends the prompt on stdin. Skip extra options and any operands
      // so only explicitly supported options can reach the provider.
      console.error(`Ignoring unsupported Claude shim flag: ${flag}`);
      if (equal === -1) {
        while (args[i + 1] !== undefined && !args[i + 1].startsWith('-')) i++;
      }
      continue;
    }
    const value = equal === -1 ? args[++i] : args[i].slice(equal + 1);
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    if (flag === '--model') model = value;
    if (flag === '--resume') resume = value;
    if (flag === '--effort') effortOverride = true;
    if (flag === '--mcp-config') mcpConfig = mcpConfig === undefined ? value : null;
    if (flag === '--input-format' || flag === '--output-format') {
      if (value !== 'stream-json') throw new Error(`${flag} must be stream-json`);
      streamFormats.add(flag);
    }
    if (flag === '--permission-mode' && value !== 'bypassPermissions') {
      throw new Error('--permission-mode must be bypassPermissions');
    }
    if (forwarded.has(flag)) claudeArgs.push(flag, value);
  }
  return { model, resume, claudeArgs, mcpConfig, effortOverride, streamJson: streamFormats.size === 2 };
}

function hostMcp(value: string | null | undefined, cwd: string): Pick<Job, 'mcpServers' | 'hostMcpSkipped'> {
  if (!value) return {};
  try {
    const { servers, skipped } = claudeConfigServers(readHostMcpConfig(value, cwd, gitLookupEnv()));
    return { mcpServers: servers, hostMcpSkipped: skipped };
  } catch {
    // Claude still validates the original flag. Other providers proceed without host MCP.
    return {};
  }
}

function write(event: Record<string, unknown>) {
  process.stdout.write(JSON.stringify(event) + '\n');
}

function nativeMessage(event: Record<string, unknown>) {
  if (event.type !== 'assistant' && event.type !== 'user') return event;
  const message = object(event.message);
  const content = records(message.content).flatMap((block): Record<string, unknown>[] => {
    if (event.type === 'assistant' && block.type === 'text') {
      return [{ type: 'text', text: redact(text(block.text) ?? '') }];
    }
    if (event.type === 'assistant' && block.type === 'tool_use') {
      return [{ type: 'tool_use', id: block.id, name: block.name, input: displayInput(block.input) }];
    }
    if (event.type === 'user' && block.type === 'tool_result') {
      const output = Array.isArray(block.content)
        ? records(block.content).filter(part => part.type === 'text').map(part => text(part.text) ?? '').join('\n')
        : block.content;
      return [{ type: 'tool_result', tool_use_id: block.tool_use_id, is_error: block.is_error, content: displayOutput(output) }];
    }
    return [];
  });
  if (content.length) {
    return {
      type: event.type, uuid: event.uuid, parent_tool_use_id: event.parent_tool_use_id,
      message: {
        id: message.id, type: message.type, role: message.role, model: message.model,
        stop_reason: message.stop_reason, stop_sequence: message.stop_sequence, usage: message.usage, content,
      },
    };
  }
}

function answerModelList(requestId: string) {
  let response: Record<string, unknown>;
  try {
    const config = loadConfig({ readOnly: true });
    const accounts = Object.fromEntries(config?.accounts.map(({ id, provider }) => [id, providerLabels[provider]]) ?? []);
    const models = config?.classes.map(cls => {
      const { name } = cls;
      const routeLabel = describeTeam(cls) ?? expandRoutes(config, { ...cls, routes: orderedRoutes(cls) }).map(({ account, model }) => `${accounts[account]} ${model}`).join(' → ');
      return { value: name, resolvedModel: name, displayName: `${name} — ${routeLabel}`, supportsEffort: false };
    }) ?? [];
    response = { subtype: 'success', response: { models } };
  } catch (error) {
    response = { subtype: 'error', error: error instanceof Error ? error.message : 'Could not read Switchboard config' };
  }
  write({ type: 'control_response', response: { request_id: requestId, ...response } });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some(arg => arg === '--version' || arg === '-v')) {
    console.log('2.1.109 (Switchboard)');
    return;
  }
  const { model, resume, claudeArgs, mcpConfig, effortOverride, streamJson } = parseFlags(args);
  if (!model && (!streamJson || resume)) throw new Error('Pass a Switchboard class with --model');
  const previous = resume ? readSession(resume) : undefined;
  if (resume && (!previous || previous.class !== model)) {
    console.error('No conversation found');
    process.exitCode = 1;
    return;
  }
  const signal = runSignal();
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity, signal });
  const iterator = input[Symbol.asyncIterator]();
  const session = resume ?? `sb_${randomUUID()}`;
  let initSent = false;
  let resultSent = false;
  const openTools = new Map<string, string>();
  const textRedactor = createStreamRedactor();
  let pendingText = '';
  let pendingModel = '';
  let textTimer: NodeJS.Timeout | undefined;
  function init(raw: Record<string, unknown> = {}) {
    if (initSent) return;
    initSent = true;
    write({ ...raw, type: 'system', subtype: 'init', session_id: session });
  }
  function result(isError: boolean, message: string, raw: Record<string, unknown> = {}) {
    if (resultSent) return;
    flushText();
    closeOpenTools();
    resultSent = true;
    init();
    write({ ...raw, type: 'result', subtype: isError ? 'error_during_execution' : 'success', is_error: isError, result: redact(message), session_id: session });
    if (isError) process.exitCode = 1;
  }
  function log(message: string, level = 'info') {
    init();
    write({ type: 'log', log: { level, message: redact(message) }, session_id: session });
  }
  function assistant(block: Record<string, unknown>, model: string) {
    init();
    write({
      type: 'assistant', uuid: randomUUID(), session_id: session, parent_tool_use_id: null,
      message: { id: `msg_${randomUUID()}`, role: 'assistant', model, content: [block] },
    });
  }
  function flushPendingText() {
    clearTimeout(textTimer);
    textTimer = undefined;
    const chunk = pendingText + textRedactor.push('');
    pendingText = '';
    if (chunk) assistant({ type: 'text', text: chunk }, pendingModel);
  }
  function flushText() {
    clearTimeout(textTimer);
    textTimer = undefined;
    const chunk = pendingText + textRedactor.flush();
    pendingText = '';
    if (chunk) assistant({ type: 'text', text: chunk }, pendingModel);
  }
  function streamText(delta: string, model: string) {
    pendingText += textRedactor.push(delta);
    pendingModel = model;
    // Store readable chunks instead of sending a persisted message per token.
    if (pendingText.length >= 2048) flushPendingText();
    else textTimer ??= setTimeout(flushPendingText, 100);
  }
  function toolResult(id: string, content: string, isError: boolean) {
    write({
      type: 'user', uuid: randomUUID(), session_id: session, parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
    });
  }
  function closeOpenTools() {
    for (const id of openTools.values()) toolResult(id, 'Tool did not report completion', true);
    openTools.clear();
  }
  try {
    const line = await iterator.next();
    const message = json(line.value ?? '');
    if (streamJson && message.type === 'control_request' && object(message.request).subtype === 'list_models') {
      const requestId = text(message.request_id);
      if (!requestId) throw new Error('A list_models request requires a request_id');
      answerModelList(requestId);
      return;
    }
    if (!model) throw new Error('Pass a Switchboard class with --model');
    const content = object(message.message).content;
    const prompt = typeof content === 'string' ? content
      : records(content).filter(block => block.type === 'text').map(block => text(block.text) ?? '').join('\n');
    if (message.type !== 'user' || !prompt) throw new Error('Expected one stream-json user message with text');
    // Multica keeps stdin open through the result. Pausing this reader avoids
    // waiting for EOF before returning the result.
    input.pause();
    const cwd = process.cwd();
    const { runClass } = await import('../router.js');
    const origin = await multicaOrigin();
    const issueId = origin?.issueId;
    const members = new Map<number, string>();
    // Disposable browsers this turn starts are closed before the result. Registration also recovers interrupted turns.
    const browsers = await beginBrowserTurn(origin?.taskId);
    let outcome: Awaited<ReturnType<typeof runClass>>;
    try {
      outcome = await runInBrowserTurn(browsers, () => runClass(model, {
        prompt, cwd, platform: 'multica', origin,
        ...hostMcp(mcpConfig, cwd),
        claudeArgs, claudeInput: message, resume: previous, signal, effortOverride,
        holdDelivery,
        background: issueId ? () => issueBackground(process.env.MULTICA_CLI_PATH, issueId, signal) : undefined,
      }, {
        event(event, attempt) {
          if (event.type === 'host_tool_unavailable') return;
          if (event.type === 'claude') {
            if (event.raw.type === 'system') {
              init(event.raw);
            } else {
              const translated = nativeMessage(event.raw);
              if (!translated) return;
              init();
              write({ ...translated, session_id: session });
            }
            return;
          }
          if (attempt.provider === 'claude' || event.type === 'tool_start' || event.type === 'tool_end') return;
          const model = attempt.modelRan ?? attempt.model;
          if (event.type === 'text') {
            streamText(event.text, model);
            return;
          }
          flushText();
          if (event.type === 'tool') {
            const tool = event.tool;
            const id = `toolu_${randomUUID()}`;
            openTools.set(tool.id ?? id, id);
            assistant({
              type: 'tool_use', id, name: displayOutput(tool.name, 120),
              input: displayInput(tool.command ? { command: tool.command } : tool.input),
            }, model);
          } else {
            const { id, status, durationMs, output } = event.result;
            const wireId = openTools.get(id);
            if (!wireId) return;
            openTools.delete(id);
            const timing = durationMs != null && Number.isFinite(durationMs) && durationMs >= 0
              ? ` (${Math.round(durationMs)} ms)` : '';
            const description = `${status}${timing}`;
            const preview = displayOutput(output, 4096 - description.length - 1);
            toolResult(wireId, preview ? `${description}\n${preview}` : description, status !== 'completed');
          }
        },
        fusion(event) {
          if (event.type === 'start') {
            const id = `toolu_${randomUUID()}`;
            members.set(event.member, id);
            assistant({ type: 'tool_use', id, name: fusionTitle(event), input: {} }, event.model);
          } else if (event.type === 'progress') {
            // Multica stops a run that goes quiet.
            log(`${memberName(event.member, event.role)}: ${fusionText(event)}`);
          } else {
            toolResult(members.get(event.member)!, fusionText(event), event.outcome !== 'ok');
          }
        },
        complete(attempt) {
          flushText();
          closeOpenTools();
          if (attempt.alarm) log(`Switchboard alarm (${attempt.provider}/${attempt.account}): ${attempt.reason}`, 'error');
          else if (attempt.outcome !== 'ok' && attempt.outcome !== 'other') {
            log(`Switchboard ${attempt.provider}/${attempt.account}/${attempt.model}: ${attempt.reason}`);
          }
        },
      }));
    } finally {
      await browsers?.finish();
    }
    for (const { fusion, alarm, provider, account, reason } of allAttempts(outcome.log)) {
      if (fusion && alarm) log(`Switchboard alarm (${provider}/${account}): ${reason}`, 'error');
    }
    if (outcome.session) await saveSession(session, outcome.session);
    if (outcome.message.includes('No conversation found')) console.error('No conversation found');
    result(outcome.log.outcome !== 'ok', outcome.message, outcome.claudeResult);
  } catch (error) {
    if (!model) throw error;
    result(true, error instanceof Error ? error.message : 'Switchboard shim failed');
  } finally {
    input.close();
    process.stdin.pause();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Switchboard shim failed');
  process.exitCode = 1;
});

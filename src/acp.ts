import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { describeTeam, loadConfig, object, orderedRoutes } from './config.js';
import { outdatedGatewayBuild } from './gateway.js';
import { registerAcpHost } from './host-builds.js';
import { parseMcpServers, type McpServer } from './mcp.js';
import { createStreamRedactor, redact } from './redact.js';
import { runClass, runSignal } from './router.js';
import { displayInput, displayOutput, fusionText, fusionTitle } from './shim/display.js';
import { allAttempts } from './state.js';
import type { Class, NormEvent, Session, ToolEvent } from './types.js';

type JsonRpcId = string | number | null;

type AcpSession = {
  cwd: string;
  className: string;
  mcpServers: McpServer[];
  resume?: Session;
  running?: AbortController;
};

function cleanHostName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/\p{Cc}/gu, '');
  return Array.from(cleaned).slice(0, 100).join('') || undefined;
}

function isExistingDirectory(cwd: unknown): cwd is string {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return false;
  try {
    return statSync(cwd).isDirectory();
  } catch {
    return false;
  }
}

function extractPromptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) return '';
  const parts: string[] = [];
  for (const item of prompt) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const block = item as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'resource_link' && typeof block.name === 'string' && typeof block.uri === 'string') {
      parts.push(`${block.name}: ${block.uri}`);
    }
  }
  return parts.join('\n');
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === 'string' || typeof value === 'number';
}

function describeClass(cls: Class): string {
  const team = describeTeam(cls);
  if (team) return team;
  const routes = orderedRoutes(cls);
  const first = routes[0];
  const base = first.effort ? `${first.model} (${first.effort})` : first.model;
  if (routes.length <= 1) return base;
  const extra = routes.length - 1;
  return `${base}, +${extra} fallback${extra === 1 ? '' : 's'}`;
}

function defaultClassName(classes: Class[]): string {
  return classes.some(entry => entry.name === 'coding') ? 'coding' : classes[0].name;
}

function buildModels(classes: Class[], currentClass: string) {
  return {
    currentModelId: currentClass,
    availableModels: classes.map(cls => ({
      modelId: cls.name,
      name: cls.name,
      description: describeClass(cls),
      _meta: { supportsReasoningEffort: false },
    })),
  };
}

function buildConfigOptions(classes: Class[], currentClass: string) {
  return [
    {
      id: 'model',
      name: 'Model',
      description: 'Switchboard model class',
      category: 'model',
      type: 'select',
      currentValue: currentClass,
      options: classes.map(cls => ({
        value: cls.name,
        name: cls.name,
        description: describeClass(cls),
      })),
    },
  ];
}

function loadConfiguredClasses(): { ok: true; classes: Class[] } | { ok: false; message: string } {
  try {
    const config = loadConfig({ readOnly: true });
    if (!config || config.classes.length === 0) {
      return { ok: false, message: 'No Switchboard classes configured' };
    }
    return { ok: true, classes: config.classes };
  } catch (error) {
    return {
      ok: false,
      message: redact(error instanceof Error ? error.message : 'Failed to load Switchboard config'),
    };
  }
}

export async function serveAcp(fixedClass?: string): Promise<void> {
  const config = loadConfig({ readOnly: true });
  if (fixedClass !== undefined) {
    if (!config || !config.classes.some(entry => entry.name === fixedClass)) {
      console.error(`Unknown Switchboard class: ${fixedClass}`);
      process.exitCode = 1;
      return;
    }
  } else if (!config || config.classes.length === 0) {
    console.error('No Switchboard classes configured');
    process.exitCode = 1;
    return;
  }

  const processSignal = runSignal();
  process.stdout.on('error', () => { /* ignore broken pipe on client exit */ });

  let hostName: string | undefined;
  const sessions = new Map<string, AcpSession>();
  const inFlight = new Set<Promise<void>>();
  const hostRegistration = registerAcpHost();

  function send(message: Record<string, unknown>): void {
    if (!process.stdout.destroyed && process.stdout.writable) {
      process.stdout.write(JSON.stringify(message) + '\n');
    }
  }

  function sendResult(id: JsonRpcId, result: Record<string, unknown>): void {
    send({ jsonrpc: '2.0', id, result });
  }

  function sendError(id: JsonRpcId, code: number, message: string): void {
    send({ jsonrpc: '2.0', id, error: { code, message } });
  }

  function sendUpdate(sessionId: string, update: Record<string, unknown>): void {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
  }

  async function runPrompt(id: JsonRpcId, sessionId: string, session: AcpSession, prompt: string): Promise<void> {
    const controller = new AbortController();
    session.running = controller;

    const textRedactor = createStreamRedactor();
    const openTools = new Map<string, string>();
    let pendingText = '';
    let textTimer: NodeJS.Timeout | undefined;
    let sentAnyText = false;
    let finalAnswer = false;
    const noticed = new Set<string>();
    const members = new Map<number, string>();

    function emitText(chunk: string): void {
      if (!chunk) return;
      sentAnyText = true;
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: chunk },
      });
    }

    function flushPendingText(): void {
      clearTimeout(textTimer);
      textTimer = undefined;
      const chunk = pendingText + textRedactor.push('');
      pendingText = '';
      emitText(chunk);
    }

    function flushText(): void {
      clearTimeout(textTimer);
      textTimer = undefined;
      const chunk = pendingText + textRedactor.flush();
      pendingText = '';
      emitText(chunk);
    }

    function streamText(delta: string): void {
      pendingText += textRedactor.push(delta);
      if (pendingText.length >= 2048) flushPendingText();
      else textTimer ??= setTimeout(flushPendingText, 100);
    }

    function openTool(tool: ToolEvent): void {
      flushText();
      const toolCallId = `call_${randomUUID()}`;
      openTools.set(tool.id ?? toolCallId, toolCallId);
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: displayOutput(tool.name, 120),
        kind: 'other',
        status: 'in_progress',
        rawInput: displayInput(tool.command ? { command: tool.command } : tool.input),
      });
    }

    function closeOpenTools(): void {
      for (const toolCallId of openTools.values()) {
        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'failed',
          content: [{ type: 'content', content: { type: 'text', text: 'Tool did not report completion' } }],
        });
      }
      openTools.clear();
    }

    try {
      const outcome = await runClass(session.className, {
        prompt,
        cwd: session.cwd,
        platform: 'acp',
        origin: hostName ? { agentName: hostName } : undefined,
        resume: session.resume,
        mcpServers: session.mcpServers,
        signal: AbortSignal.any([processSignal, controller.signal]),
      }, {
        event(event: NormEvent, attempt) {
          if (event.type === 'host_tool_unavailable') {
            if (event.source === 'class' && event.cause === 'name conflict') return;
            const key = `${event.source ?? 'host'}:${event.name}`;
            if (!event.required && !noticed.has(key)) {
              noticed.add(key);
              flushText();
              let text = `Switchboard: continuing without ${event.name} (${event.cause}). Reconnect it in ${hostName ?? 'the host app'} to use its tools again.`;
              if (event.source === 'class' && event.cause === 'sign-in required') {
                text = `Switchboard: continuing without ${event.name} (sign-in required). Sign in to it in Switchboard → Connect apps.`;
              } else if (event.source === 'class' && event.cause === 'unsupported by this provider') {
                text = `Switchboard: continuing without ${event.name}. It isn't available on this route.`;
              } else if (event.source === 'class') {
                text = `Switchboard: continuing without ${event.name} (${event.cause}). Check it in Switchboard → Classes.`;
              }
              sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${text}\n\n` } });
            }
            return;
          }
          if (event.type === 'claude' || event.type === 'tool_end') return;
          if (event.type === 'text') {
            // The first pass's answer is already on screen. Start the final one on its own line.
            if (attempt.fusionPass && !finalAnswer) {
              finalAnswer = true;
              flushText();
              if (sentAnyText) emitText('\n\n');
            }
            streamText(event.text);
            return;
          }
          if (event.type === 'tool_start') {
            openTool(event.tool);
            return;
          }
          if (event.type === 'tool') {
            const tool = event.tool;
            if (tool.id !== undefined && openTools.has(tool.id)) {
              flushText();
              const toolCallId = openTools.get(tool.id)!;
              openTools.delete(tool.id);
              sendUpdate(sessionId, {
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: tool.verifiedCompletion ? 'completed' : 'failed',
                content: [{ type: 'content', content: { type: 'text', text: displayOutput(tool.output ?? '', 4096) } }],
              });
            } else {
              openTool(tool);
            }
            return;
          }
          flushText();
          const { id: providerId, status, durationMs, output } = event.result;
          const toolCallId = openTools.get(providerId);
          if (!toolCallId) return;
          openTools.delete(providerId);
          const timing = durationMs != null && Number.isFinite(durationMs) && durationMs >= 0
            ? ` (${Math.round(durationMs)} ms)` : '';
          const description = `${status}${timing}`;
          const preview = displayOutput(output, 4096 - description.length - 1);
          sendUpdate(sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId,
            status: status === 'completed' ? 'completed' : 'failed',
            content: [{ type: 'content', content: { type: 'text', text: preview ? `${description}\n${preview}` : description } }],
          });
        },
        fusion(event) {
          if (event.type === 'start') {
            const toolCallId = `call_${randomUUID()}`;
            members.set(event.member, toolCallId);
            sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId, title: fusionTitle(event), kind: 'other',
              status: 'in_progress', rawInput: {} });
            return;
          }
          sendUpdate(sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: members.get(event.member),
            status: event.type === 'progress' ? 'in_progress' : event.outcome === 'ok' ? 'completed' : 'failed',
            content: [{ type: 'content', content: { type: 'text', text: fusionText(event) } }],
          });
        },
        complete() {
          flushText();
          closeOpenTools();
        },
      });

      flushText();
      closeOpenTools();
      for (const attempt of allAttempts(outcome.log).filter(attempt => attempt.alarm)) {
        console.error(`Switchboard alarm (${attempt.provider}/${attempt.account}): ${attempt.reason}`);
      }
      if (outcome.session) session.resume = outcome.session;
      if (session.running === controller) session.running = undefined;

      if (controller.signal.aborted) {
        sendResult(id, { stopReason: 'cancelled' });
      } else if (outcome.log.outcome === 'ok') {
        if (!sentAnyText && outcome.message) emitText(redact(outcome.message));
        sendResult(id, { stopReason: 'end_turn' });
      } else {
        sendError(id, -32000, redact(outcome.message));
      }
    } catch (error) {
      flushText();
      closeOpenTools();
      if (session.running === controller) session.running = undefined;
      sendError(id, -32603, redact(error instanceof Error ? error.message : 'Switchboard ACP failed'));
    } finally {
      clearTimeout(textTimer);
      if (session.running === controller) session.running = undefined;
    }
  }

  function handleLine(line: string): void {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      sendError(null, -32700, 'Parse error');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendError(null, -32600, 'Invalid Request');
      return;
    }

    const message = parsed as Record<string, unknown>;
    const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;
    const id = hasId && isJsonRpcId(message.id) ? message.id : null;
    const method = typeof message.method === 'string' ? message.method : '';
    const params = object(message.params);

    if (!method) {
      if (hasId) sendError(id, -32600, 'Invalid Request');
      return;
    }

    if (!hasId) {
      if (method === 'session/cancel') {
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
        sessions.get(sessionId)?.running?.abort();
      }
      return;
    }

    if (method === 'initialize') {
      const clientInfo = object(params.clientInfo);
      hostName = cleanHostName(clientInfo.title) ?? cleanHostName(clientInfo.name);
      hostRegistration?.setHost(hostName);
      sendResult(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          mcpCapabilities: { http: true, sse: false },
        },
        authMethods: [],
        agentInfo: { name: 'switchboard', title: 'Switchboard', version: '0.1.0' },
      });
      return;
    }

    if (method === 'authenticate') {
      sendResult(id, {});
      return;
    }

    if (method === 'session/new') {
      // The host may close the transport to reconnect. Wait until every prompt
      // on this connection has finished before asking it to do that.
      if (!inFlight.size && outdatedGatewayBuild()) {
        sendError(id, -32000, 'This ACP connection is running an outdated Switchboard build. Let existing work finish, then reconnect the host before starting a new session.');
        return;
      }
      if (!isExistingDirectory(params.cwd)) {
        sendError(id, -32602, 'Invalid cwd: expected an existing absolute directory path');
        return;
      }
      let mcpServers: McpServer[];
      try {
        mcpServers = parseMcpServers(params.mcpServers);
      } catch (error) {
        sendError(id, -32602, (error as Error).message);
        return;
      }
      if (fixedClass !== undefined) {
        const sessionId = `sb_${randomUUID()}`;
        sessions.set(sessionId, { cwd: params.cwd, className: fixedClass, mcpServers });
        sendResult(id, { sessionId });
        return;
      }
      const loaded = loadConfiguredClasses();
      if (!loaded.ok) {
        sendError(id, -32603, loaded.message);
        return;
      }
      const selectedClass = defaultClassName(loaded.classes);
      const sessionId = `sb_${randomUUID()}`;
      sessions.set(sessionId, { cwd: params.cwd, className: selectedClass, mcpServers });
      sendResult(id, {
        sessionId,
        models: buildModels(loaded.classes, selectedClass),
        configOptions: buildConfigOptions(loaded.classes, selectedClass),
      });
      return;
    }

    function switchSessionClass(
      id: JsonRpcId,
      rawSessionId: unknown,
      rawClass: unknown,
      invalidLabel: string,
    ): Class[] | undefined {
      const sessionId = typeof rawSessionId === 'string' ? rawSessionId : '';
      const session = sessions.get(sessionId);
      if (!session) {
        sendError(id, -32602, 'Unknown session');
        return undefined;
      }
      if (session.running) {
        sendError(id, -32000, 'Cannot change model while a prompt is running in this session');
        return undefined;
      }
      const nextClass = typeof rawClass === 'string' ? rawClass.trim() : '';
      if (!nextClass) {
        sendError(id, -32602, `Invalid ${invalidLabel}: expected a non-empty string`);
        return undefined;
      }
      if (fixedClass !== undefined) {
        if (invalidLabel === 'modelId' && nextClass === fixedClass) return [];
        sendError(id, -32602, `Session class is fixed to ${fixedClass}`);
        return undefined;
      }
      const loaded = loadConfiguredClasses();
      if (!loaded.ok) {
        sendError(id, -32603, loaded.message);
        return undefined;
      }
      if (!loaded.classes.some(entry => entry.name === nextClass)) {
        sendError(id, -32602, `Unknown Switchboard class: ${nextClass}`);
        return undefined;
      }
      session.className = nextClass;
      return loaded.classes;
    }

    if (method === 'session/set_model') {
      const classes = switchSessionClass(id, params.sessionId, params.modelId, 'modelId');
      if (classes) sendResult(id, {});
      return;
    }

    if (method === 'session/set_config_option') {
      const configId = typeof params.configId === 'string' ? params.configId : '';
      if (configId !== 'model') {
        if (!sessions.has(typeof params.sessionId === 'string' ? params.sessionId : '')) {
          sendError(id, -32602, 'Unknown session');
        } else if (fixedClass !== undefined) {
          sendError(id, -32602, `Session class is fixed to ${fixedClass}`);
        } else {
          sendError(id, -32602, `Unknown config option: ${configId}`);
        }
        return;
      }
      const classes = switchSessionClass(id, params.sessionId, params.value, 'value');
      if (classes) {
        const nextClass = (params.value as string).trim();
        sendResult(id, { configOptions: buildConfigOptions(classes, nextClass) });
      }
      return;
    }

    if (method === 'session/prompt') {
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
      const session = sessions.get(sessionId);
      if (!session) {
        sendError(id, -32602, 'Unknown session');
        return;
      }
      if (session.running) {
        sendError(id, -32000, 'A prompt is already running in this session');
        return;
      }
      const prompt = extractPromptText(params.prompt);
      if (!prompt) {
        sendError(id, -32602, 'Prompt has no text');
        return;
      }
      const task = runPrompt(id, sessionId, session, prompt).finally(() => {
        inFlight.delete(task);
      });
      inFlight.add(task);
      return;
    }

    sendError(id, -32601, 'Method not found');
  }

  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const onAbort = () => input.close();
  processSignal.addEventListener('abort', onAbort, { once: true });

  try {
    await new Promise<void>(resolve => {
      input.on('line', handleLine);
      input.once('close', () => {
        processSignal.removeEventListener('abort', onAbort);
        for (const session of sessions.values()) session.running?.abort();
        void Promise.allSettled([...inFlight]).then(() => resolve());
      });
    });
  } finally {
    hostRegistration?.close();
  }
}

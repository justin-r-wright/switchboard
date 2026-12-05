import type { Readable, Writable } from 'node:stream';
import { record } from './mcp-network.js';
import { listToolAdds, prepareToolAdd, ToolAddError, type ToolAddDeps } from './tool-adds.js';
import { agentView, toolAddErrorMessage, toolAddSummary, waitingToolAdds } from './tool-agent-view.js';

const protocolVersion = '2025-06-18';
const maxLineBytes = 1024 ** 2;
const maxInput = 2048;
const maxTargets = 10;
const maxNote = 280;
const toolNames = ['prepare_tool_add', 'list_tool_adds'] as const;
const targetSchema = { type: 'array', maxItems: maxTargets, items: { type: 'string' } };
const tools = [
  {
    name: toolNames[0], description: 'Prepare a tool add for confirmation in Switchboard.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['input'],
      properties: {
        input: { type: 'string', maxLength: maxInput }, classes: targetSchema, sets: targetSchema,
        name: { type: 'string' }, note: { type: 'string', maxLength: maxNote },
      },
    },
  },
  {
    name: toolNames[1], description: 'List tools waiting for confirmation in Switchboard.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
];

type Id = string | number | null;
const validId = (id: unknown): id is Id => id === null || typeof id === 'string' || typeof id === 'number' && Number.isFinite(id);
const success = (id: Id, result: unknown) => ({ jsonrpc: '2.0', id, result });
const failure = (id: Id, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
const content = (text: string) => [{ type: 'text', text }];
const toolError = (message: string) => ({ isError: true, content: content(message) });
const targetArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= maxTargets && value.every(item => typeof item === 'string');

async function prepare(args: unknown, deps: ToolAddDeps) {
  if (!record(args) || !Object.keys(args).every(key => Object.hasOwn(tools[0].inputSchema.properties, key))) {
    return toolError('Invalid tool add arguments.');
  }
  const { input, classes = [], sets = [], name, note } = args;
  if (typeof input !== 'string' || input.length > maxInput || !targetArray(classes) || !targetArray(sets) ||
      name !== undefined && typeof name !== 'string' ||
      note !== undefined && (typeof note !== 'string' || note.length > maxNote)) return toolError('Invalid tool add arguments.');
  try {
    const add = agentView(await prepareToolAdd(input, { origin: 'mcp', name, note, targets: { classes, sets } }, deps));
    return { content: content(toolAddSummary(add)), structuredContent: add, ...(add.status === 'failed' ? { isError: true } : {}) };
  } catch (error) {
    return toolError(error instanceof ToolAddError ? toolAddErrorMessage(error) : 'Could not prepare a tool add.');
  }
}

async function request(frame: unknown, version: string, deps: ToolAddDeps) {
  if (!record(frame) || frame.jsonrpc !== '2.0' || typeof frame.method !== 'string' ||
      (Object.hasOwn(frame, 'id') && !validId(frame.id))) return failure(null, -32600, 'Invalid Request');
  if (!validId(frame.id)) return;
  const { id, method, params } = frame;
  switch (method) {
    case 'initialize': return success(id, { protocolVersion, serverInfo: { name: 'switchboard', version }, capabilities: { tools: {} } });
    case 'notifications/initialized':
    case 'ping': return success(id, {});
    case 'tools/list': return success(id, { tools });
    case 'tools/call': {
      if (!record(params)) return failure(id, -32602, 'Invalid params');
      if (params.name === toolNames[0]) return success(id, await prepare(params.arguments, deps));
      if (params.name !== toolNames[1]) return failure(id, -32602, 'Unknown tool');
      if (params.arguments !== undefined && (!record(params.arguments) || Object.keys(params.arguments).length)) {
        return success(id, toolError('Invalid list arguments.'));
      }
      try {
        const adds = waitingToolAdds(listToolAdds(deps));
        return success(id, {
          content: content(adds.length ? adds.map(toolAddSummary).join('\n') : 'No tools waiting to add.'),
          structuredContent: { adds },
        });
      } catch { return success(id, toolError('Could not read waiting adds.')); }
    }
    default: return failure(id, -32601, 'Method not found');
  }
}

async function* lines(input: Readable): AsyncGenerator<string | null> {
  let parts: Buffer[] = [];
  let size = 0;
  for await (const value of input) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      size += end - start;
      if (size <= maxLineBytes && end > start) parts.push(chunk.subarray(start, end));
      else if (size > maxLineBytes) parts = [];
      if (newline === -1) break;
      yield size > maxLineBytes ? null : Buffer.concat(parts, size).toString('utf8');
      size = 0;
      parts = [];
      start = newline + 1;
    }
  }
  if (size) yield size > maxLineBytes ? null : Buffer.concat(parts, size).toString('utf8');
}

export async function serveToolMcp(version: string, input: Readable = process.stdin, output: Writable = process.stdout, deps: ToolAddDeps = {}) {
  for await (const line of lines(input)) {
    let reply;
    if (line === null) reply = failure(null, -32700, 'Request line exceeds 1 MiB');
    else {
      let frame: unknown;
      try { frame = JSON.parse(line); }
      catch { reply = failure(null, -32700, 'Parse error'); }
      if (!reply) reply = await request(frame, version, deps);
    }
    if (reply) await new Promise<void>((resolve, reject) => {
      output.write(JSON.stringify(reply) + '\n', error => error ? reject(error) : resolve());
    });
  }
}

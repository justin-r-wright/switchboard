import { record } from './mcp-network.js';

export const maxListPages = 10;
export const maxListTools = 1000;
const maxCursorLength = 4096;

export const toolListRequestId = (pageNumber: number) => `switchboard-list-${pageNumber}`;

export type ListedTool = {
  name: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
};

export type ToolListing =
  | { ok: true; tools: ListedTool[] }
  | { ok: false; reason: 'request'; message: string }
  | { ok: false; reason: 'reply' | 'cursor' | 'pages' | 'tools' };

// The one definition of "list this server's tools". The run proxy's app filter and gateway discovery both
// call it, so the settings page can't offer a pick that the proxy would refuse to serve.
//
// `page` sends one tools/list request and resolves to its JSON-RPC reply, or to undefined when none came.
// A reply counts as a page only in the shape checked below. Anything else fails the whole listing:
// nothing is cut short and nothing is guessed. `tools` holds every counted entry, repeated names included.
export async function listAllTools(
  page: (cursor: string | undefined, pageNumber: number) => Promise<Record<string, unknown> | undefined>,
): Promise<ToolListing> {
  const tools: ListedTool[] = [];
  const sent = new Set<string>();
  let cursor: string | undefined;
  for (let request = 0; request < maxListPages; request++) {
    const reply = await page(cursor, request + 1);
    if (!reply) return { ok: false, reason: 'request', message: 'no reply' };
    if (record(reply.error)) {
      return { ok: false, reason: 'request', message: typeof reply.error.message === 'string' ? reply.error.message : 'request failed' };
    }
    if (!record(reply.result) || !Array.isArray(reply.result.tools)) return { ok: false, reason: 'reply' };
    for (const tool of reply.result.tools) {
      if (!record(tool) || typeof tool.name !== 'string') continue;
      if (tools.length === maxListTools) return { ok: false, reason: 'tools' };
      tools.push({
        name: tool.name,
        inputSchema: record(tool.inputSchema) ? tool.inputSchema : undefined,
        annotations: record(tool.annotations) ? tool.annotations : undefined,
      });
    }
    const next = reply.result.nextCursor;
    if (next === undefined || next === null || next === '') return { ok: true, tools };
    if (typeof next !== 'string' || next.length > maxCursorLength || sent.has(next)) return { ok: false, reason: 'cursor' };
    sent.add(next);
    cursor = next;
  }
  return { ok: false, reason: 'pages' };
}

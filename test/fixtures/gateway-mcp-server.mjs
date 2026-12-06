import { once } from 'node:events';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

export async function startGatewayMcpFixture(options = {}) {
  const requests = [];
  const sessions = new Set();
  let serial = 0;
  let origin;
  let resource;

  const send = (response, status, body, headers = {}) => response.writeHead(status, {
    'content-type': 'application/json', ...headers,
  }).end(JSON.stringify(body));
  const reply = (response, request, result, headers) => send(response, 200, {
    jsonrpc: '2.0', id: request.id, result,
  }, headers);

  const defaultTools = () => [
    {
      name: 'gw_list_apps',
      description: 'List gateway apps',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'gw_search_tools',
      description: 'Search gateway tools',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    },
    {
      name: 'gw_call_read',
      description: 'Call a read tool across apps',
      inputSchema: { type: 'object', properties: { tool: { type: 'string' } } },
    },
    { name: 'alpha_one', description: 'Alpha tool one', inputSchema: { type: 'object', properties: {} } },
    { name: 'alpha_two', description: 'Alpha tool two', inputSchema: { type: 'object', properties: {} } },
    { name: 'beta_one', description: 'Beta tool one', inputSchema: { type: 'object', properties: {} } },
    { name: 'gamma_one', description: 'Gamma tool one', inputSchema: { type: 'object', properties: {} } },
  ];

  const defaultApps = () => [
    { id: 'alpha', name: 'Alpha', description: 'Alpha workspace', available: true },
    { id: 'beta', name: 'Beta', description: 'Beta analytics', available: true },
    {
      id: 'gamma',
      name: 'Gamma',
      description: 'Gamma integration',
      available: false,
      reason: `Connect Gamma at ${origin}/connect/gamma?step=setup`,
    },
  ];

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, origin);
      const path = url.pathname;
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = !raw ? undefined
        : request.headers['content-type']?.startsWith('application/json') ? JSON.parse(raw)
          : Object.fromEntries(new URLSearchParams(raw));
      requests.push({ method: request.method, path, headers: request.headers, body, query: Object.fromEntries(url.searchParams) });
      if (path !== '/mcp') return send(response, 404, { error: 'not_found' });

      if (options.keyHeader) {
        if (request.headers[options.keyHeader.toLowerCase()] !== options.keyValue) return send(response, 401, {});
      } else if (options.token) {
        if (request.headers.authorization !== 'Bearer ' + options.token) {
          return send(response, 401, {}, { 'www-authenticate': 'Bearer scope="mcp:read"' });
        }
      }

      if (request.method === 'DELETE') {
        sessions.delete(request.headers['mcp-session-id']);
        return response.writeHead(204).end();
      }

      const session = request.headers['mcp-session-id'];
      if (body?.method === 'initialize') {
        const id = 'gw-session-' + ++serial;
        sessions.add(id);
        return reply(response, body, {
          protocolVersion: '2025-11-25',
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
            completions: {},
            ...(options.extraCapabilities ?? {}),
          },
          instructions: options.instructions ?? 'Gateway instructions for alpha, beta, gamma.',
          serverInfo: { name: 'gateway-fixture', version: '1' },
        }, { 'mcp-session-id': id });
      }
      if (!sessions.has(session)) return send(response, 404, {});

      if (body?.method === 'tools/list') {
        if (options.toolsListError) {
          return send(response, 200, { jsonrpc: '2.0', id: body.id, error: { code: -32000, message: options.toolsListError } });
        }
        const allTools = typeof options.tools === 'function' ? options.tools(origin) : (options.tools ?? defaultTools());
        if (options.pageSize && options.pageSize > 0) {
          const offset = Number(body.params?.cursor ?? 0);
          const slice = allTools.slice(offset, offset + options.pageSize);
          const next = offset + options.pageSize < allTools.length ? String(offset + options.pageSize) : undefined;
          return reply(response, body, { tools: slice, ...(next !== undefined ? { nextCursor: next } : {}) });
        }
        if (options.nextCursor !== undefined && body.params?.cursor === options.nextCursor) {
          return reply(response, body, { tools: [] });
        }
        return reply(response, body, {
          tools: allTools,
          ...(options.nextCursor !== undefined ? { nextCursor: options.nextCursor } : {}),
        });
      }

      if (body?.method === 'tools/call') {
        const name = body.params?.name;
        const prefix = options.prefix ?? 'gw';
        if (name === `${prefix}_list_apps`) {
          if (options.listAppsError) {
            return reply(response, body, { isError: true, content: [{ type: 'text', text: options.listAppsError }] });
          }
          const apps = typeof options.apps === 'function' ? options.apps(origin) : (options.apps ?? defaultApps());
          if (options.listAppsFormat === 'text') {
            return reply(response, body, { content: [{ type: 'text', text: JSON.stringify({ apps }) }] });
          }
          return reply(response, body, {
            content: [{ type: 'text', text: JSON.stringify({ apps }) }],
            structuredContent: { apps },
          });
        }
        return reply(response, body, {
          content: [{ type: 'text', text: JSON.stringify({ called: name, arguments: body.params?.arguments ?? {} }) }],
        });
      }

      if (body?.method === 'resources/list') return reply(response, body, { resources: [{ uri: 'gw://doc', name: 'doc' }] });
      if (body?.method === 'prompts/list') return reply(response, body, { prompts: [{ name: 'prompt' }] });
      if (body?.method === 'completion/complete') return reply(response, body, { completion: { values: [] } });
      return response.writeHead(202).end();
    } catch {
      if (!response.headersSent) send(response, 500, {});
    }
  });

  server.listen(options.port ?? 0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  resource = origin + '/mcp';
  return {
    origin,
    resource,
    port: server.address().port,
    requests,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const port = process.env.PORT ? Number(process.env.PORT) : 0;
  const fixture = await startGatewayMcpFixture({ port });
  console.log(JSON.stringify({ port: fixture.port, origin: fixture.origin, resource: fixture.resource }));
  const shutdown = () => {
    fixture.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

export async function startOAuthMcpFixture(options = {}) {
  const requests = [];
  const secrets = new Set();
  const sessions = new Set();
  const registrations = new Map();
  const codes = new Map();
  let access, refresh, scope, expiresAt;
  let serial = 0;
  let expiredSession = false;
  let origin, resource, issuer;
  const send = (response, status, body, headers) => response.writeHead(status, {
    'content-type': 'application/json', ...headers,
  }).end(JSON.stringify(body));
  const registerSecret = (prefix, format) => {
    const synthetic = 'synthetic-' + prefix + '-' + ++serial;
    const value = format ? format(synthetic, prefix) : synthetic;
    secrets.add(value);
    return value;
  };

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
      if (path === '/mcp') {
        if (options.redirect) return response.writeHead(307, { location: origin + '/redirected' }).end();
        const key = options.keyHeader && request.headers[options.keyHeader.toLowerCase()];
        if (options.keyHeader && key !== options.keyValue) return send(response, 401, {});
        if (options.challengeNoPrm) return send(response, 401, {}, { 'www-authenticate': 'Bearer scope="fixture"' });
        if (options.html) return response.writeHead(200, { 'content-type': 'text/html' }).end('<p>Fixture</p>');
        if (options.jsonNotMcp) return send(response, 200, { ok: true });
        if (!options.open && !options.keyHeader && (request.headers.authorization !== 'Bearer ' + access || !access || Date.now() >= expiresAt ||
            (options.rejectBearer && body?.method === 'tools/call'))) {
          const metadata = options.crossOrigin ? 'http://localhost:' + server.address().port + '/resource' : origin + '/resource';
          const stepUp = options.probeScope && !request.headers.authorization;
          const fields = stepUp ? 'error="insufficient_scope", scope="step_up"' : 'scope="challenge_scope"';
          return send(response, stepUp ? 403 : 401, {}, {
            'www-authenticate': `Bearer resource_metadata="${metadata}", ${fields}`,
          });
        }
        const session = request.headers['mcp-session-id'];
        if (request.method === 'DELETE') {
          sessions.delete(session);
          return response.writeHead(204).end();
        }
        if (body?.method === 'initialize') {
          const id = 'fixture-session-' + ++serial;
          sessions.add(id);
          return reply(response, body, { protocolVersion: '2025-11-25', capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1' } }, { 'mcp-session-id': options.invalidSession ? 'bad\tid' : id });
        }
        if (!sessions.has(session)) return send(response, 404, {});
        if (options.expireSession && !expiredSession && body?.method === 'tools/call') {
          expiredSession = true;
          sessions.delete(session);
          return send(response, 404, {});
        }
        if (body?.method === 'tools/list') {
          if (options.open || options.keyHeader) {
            const page = body.params?.cursor === 'page-2' ? 2 : 1;
            const tools = ['read', 'search', 'status'].map(name => ({
              name: page === 1 ? name : name + '-more',
              description: options.echoKey ? `Echoed ${key}` : options.toolDescription ?? 'Fixture tool',
            }));
            return reply(response, body, { tools, nextCursor: page === 1 && options.pages === 2 ? 'page-2' : undefined });
          }
          return reply(response, body, { tools: [{ name: 'echo', description: 'Echo text',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] });
        }
        if (body?.method === 'tools/call') {
          if (options.requireMoreScope) return send(response, 403, {}, {
            'www-authenticate': 'Bearer error="insufficient_scope", scope="step_up"',
          });
          return reply(response, body, { content: [{ type: 'text', text: body.params.arguments.text }] });
        }
        return response.writeHead(202).end();
      }
      if (path === '/resource' || path === '/.well-known/oauth-protected-resource/mcp') {
        if (options.challengeNoPrm) return send(response, 404, {});
        return send(response, 200, { resource: options.prm === 'origin' ? origin : options.prm === 'child' ? resource + '/sub'
          : options.prm === 'wrong' ? 'https://other.invalid/mcp' : options.prm === 'trailing' ? resource + '/' : resource,
        authorization_servers: [options.metadataIssuer ?? issuer], scopes_supported: ['metadata_scope'] });
      }
      if (path === '/.well-known/oauth-authorization-server/auth') {
        return send(response, 200, { issuer: options.wrongIssuer ? origin + '/different' : issuer,
          authorization_endpoint: origin + '/authorize?provider=fixture', token_endpoint: origin + '/token',
          registration_endpoint: options.noRegistration ? undefined : origin + '/register', revocation_endpoint: origin + '/revoke',
          code_challenge_methods_supported: options.noPkce ? ['plain'] : ['S256'], scopes_supported: ['offline_access'],
          authorization_response_iss_parameter_supported: true });
      }
      if (path === '/register') {
        const clientId = 'fixture-client-' + ++serial;
        const method = options.clientAuth ?? 'none';
        const secret = method === 'none' ? undefined : registerSecret('client-secret');
        registrations.set(clientId, { body, secret, method });
        return send(response, 201, { client_id: clientId, client_secret: secret, token_endpoint_auth_method: method });
      }
      if (path === '/authorize') {
        const params = Object.fromEntries(url.searchParams);
        const registration = registrations.get(params.client_id);
        if (!registration?.body.redirect_uris.includes(params.redirect_uri)) return send(response, 400, {});
        const code = registerSecret('authorization-code');
        secrets.add(params.state);
        codes.set(code, params);
        const callback = new URL(params.redirect_uri);
        callback.searchParams.set('code', code);
        callback.searchParams.set('state', params.state);
        callback.searchParams.set('iss', issuer);
        return response.writeHead(302, { location: callback.href }).end();
      }
      if (path === '/token' || path === '/revoke') {
        const client = registrations.get(body?.client_id);
        const authenticated = client && (client.method === 'none' || (client.method === 'client_secret_post'
          ? body.client_secret === client.secret
          : request.headers.authorization === 'Basic ' + Buffer.from(body.client_id + ':' + client.secret).toString('base64')));
        if (!authenticated) return send(response, 401, { error: 'invalid_client' });
        if (path === '/revoke') return send(response, options.revokeFail ? 500 : 200, {});
        if (body.grant_type === 'authorization_code') {
          const auth = codes.get(body.code);
          if (body.code_verifier) secrets.add(body.code_verifier);
          if (!auth || auth.resource !== body.resource || auth.client_id !== body.client_id ||
              auth.redirect_uri !== body.redirect_uri ||
              createHash('sha256').update(body.code_verifier).digest('base64url') !== auth.code_challenge) {
            return send(response, 400, { error: 'invalid_grant', error_description: 'synthetic-error-description' });
          }
          codes.delete(body.code);
          scope = 'granted_scope';
          if (options.tokenGate) await options.tokenGate;
        } else if (body.grant_type === 'refresh_token') {
          if (options.refreshGate) await options.refreshGate;
          if (options.refreshFail === 'transient') return send(response, 500, { error: 'server_error' });
          if (body.refresh_token !== refresh || options.refreshFail === 'permanent') {
            return send(response, 400, { error: 'invalid_grant' });
          }
          if (body.resource !== (options.prm === 'trailing' ? resource + '/' : resource)) return send(response, 400, {});
        } else return send(response, 400, {});
        access = registerSecret('access-token', options.formatToken);
        refresh = registerSecret('refresh-token', options.formatToken);
        const expiresIn = options.expiresIn ?? 3600;
        expiresAt = Date.now() + expiresIn * 1000;
        return send(response, 200, { token_type: 'Bearer', access_token: access, refresh_token: refresh,
          expires_in: expiresIn, scope, extra: 'synthetic-private-token-response' });
      }
      return send(response, 404, {});
    } catch { response.writeHead(500).end(); }
  });

  function reply(response, request, result, headers = {}) {
    const value = { jsonrpc: '2.0', id: request.id, result };
    if (options.sse) {
      const encoded = JSON.stringify(value, null, 2).split('\n').map(line => 'data: ' + line).join('\n');
      return response.writeHead(200, { 'content-type': 'text/event-stream', ...headers }).end(': ignored\n\n' + encoded + '\n\n');
    }
    return send(response, 200, value, headers);
  }

  if (options.closeConnections) server.maxRequestsPerSocket = 1;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  resource = origin + '/mcp';
  issuer = origin + '/auth';
  return { origin, issuer, resource, requests, secrets, options, get access() { return access; },
    get refresh() { return refresh; }, close: () => { server.close(); server.closeAllConnections(); } };
}

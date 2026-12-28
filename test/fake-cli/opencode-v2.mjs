import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

export function fakeOpenCodeV2(args, mode) {
  if (args[0] === 'auth') {
    assert.deepEqual(args, ['auth', 'list', '--standalone']);
    console.log(mode.endsWith('signed-out') ? 'OpenCode Zen  API key  stored' : 'OpenCode Go  API key  stored');
    return;
  }
  assert.deepEqual(args, ['serve', '--hostname', '127.0.0.1', '--port', '0']);
  assert.deepEqual(JSON.parse(process.env.OPENCODE_CONFIG_CONTENT), { enabled_providers: ['opencode-go'] });
  assert.equal(process.env.OPENCODE_SERVER_USERNAME, undefined);
  assert.match(process.env.OPENCODE_PASSWORD, /^[a-f0-9]{48}$/);
  const auth = 'Basic ' + Buffer.from('opencode:' + process.env.OPENCODE_PASSWORD).toString('base64');
  const home = join(process.env.XDG_DATA_HOME, '..');
  const fixture = mode === 'go-v2-adaptive' ? JSON.parse(readFileSync(join(home, 'go.json'))) : undefined;
  const model = { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'max' };
  const info = { id: 'ses_v2' };
  const location = join(process.env.XDG_DATA_HOME, 'opencode/fake-session');
  const tokens = { input: 12, output: 8, cache: { read: 2, write: 3 } };
  const initial = [{ type: 'user', id: 'msg_previous' }, {
    type: 'assistant', id: 'msg_old', model, tokens: { input: 800 }, content: [{ type: 'text', text: 'previous answer' }],
  }];
  let catalogRead = false;
  let stream;
  let current;
  let selected = false;
  let checked = false;
  const mcpNames = [];
  let mcpListed = 0;
  const captureMcp = mode.startsWith('go-v2-mcp-');
  const event = (type, data = {}, created = 100) =>
    stream.write(`event: ${type}\ndata: ${JSON.stringify({ type, data, created })}\n\n`);
  const server = createServer(async (req, res) => {
    assert.ok(req.url.startsWith('/api/'));
    if (!req.headers.authorization && req.url === '/api/session' && req.method === 'GET') {
      checked = true;
      return res.writeHead(mode === 'go-v2-open-server' ? 200 : 401).end();
    }
    assert.ok(checked);
    assert.equal(req.headers.authorization, auth);
    const send = data => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data }));
    const read = async () => JSON.parse(await Array.fromAsync(req).then(chunks => Buffer.concat(chunks)));
    if (captureMcp && req.url.startsWith('/api/experimental/mcp/')) {
      assert.equal(req.method, 'PUT');
      const { config } = await read();
      const name = req.url.split('/').at(-1);
      if (mode === 'go-v2-mcp-class-cap' && name === 'docs') {
        const [command, ...args] = config.command;
        const result = spawnSync(command, args, { cwd: config.cwd, env: { ...process.env, ...config.environment }, timeout: 3000 });
        assert.equal(result.status, 0);
      }
      mcpNames.push(name);
      appendFileSync('go-mcp.jsonl', JSON.stringify({ name, config }) + '\n');
      return res.writeHead(204).end();
    }
    if (captureMcp && req.url === '/api/mcp') {
      const status = mcpListed++ === 0 ? 'pending' : 'connected';
      return send(mcpNames.map(name => ({
        name,
        status: name === 'sentry' && status === 'connected' && ['go-v2-mcp-failed', 'go-v2-mcp-auth'].includes(mode)
          ? { status: mode.endsWith('-auth') ? 'needs_client_registration' : 'failed', error: 'fixture-private-startup-error' }
          : { status },
      })));
    }
    if (req.url === '/api/model') {
      const other = { id: 'zen', providerID: 'opencode', enabled: true };
      if (!catalogRead) {
        catalogRead = true;
        return send([other]);
      }
      return send([other, { ...model, enabled: true, name: 'DeepSeek v2', variants: (fixture?.levels ?? ['low', 'max']).map(id => ({ id })) },
        { ...model, id: 'disabled', enabled: false }]);
    }
    if (req.url === '/api/event') {
      stream = res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      event('server.connected');
      return;
    }
    if (req.url === '/api/session' && req.method === 'POST') {
      if (captureMcp) {
        assert.equal(mcpListed, 2);
      }
      const request = await read();
      if (fixture) model.variant = request.model.variant;
      assert.deepEqual(request, { model });
      selected = true;
      return send(info);
    }
    if (req.url === '/api/session/ses_v2' && req.method === 'GET') {
      assert.ok(existsSync(location), 'resume must reuse a session from the previous process');
      return send(info);
    }
    if (req.url === '/api/session/ses_v2/model') {
      const request = await read();
      if (fixture) model.variant = request.model.variant;
      assert.deepEqual(request, { model });
      selected = true;
      return res.writeHead(204).end();
    }
    if (req.url === '/api/session/ses_v2/prompt') {
      assert.ok(selected && stream);
      const { text } = await read();
      const resumed = text === 'resume here';
      const multicaPrompt = captureMcp && text.startsWith('Your operating instructions are in ./CLAUDE.md ') &&
        text.endsWith('\n\nstart here');
      if (fixture) appendFileSync(join(home, 'requests'), JSON.stringify(model) + '\n');
      assert.ok(fixture || resumed || text === 'start here' || multicaPrompt);
      current = resumed ? 'resumed answer' : 'fresh answer';
      writeFileSync(location, '');
      send({ id: 'msg_current' });
      const data = { sessionID: info.id, assistantMessageID: 'msg_assistant' };
      for (const patch of fixture?.stream ?? [{}]) event('session.step.started', { ...data, model: { ...model, ...patch } });
      if (fixture) event('session.step.started', { ...data, sessionID: 'other', model: { ...model, variant: 'low' } });
      if (mode === 'go-v2-cap' || mode === 'go-v2-mcp-class-cap') {
        event('session.retry.scheduled', { ...data, error: {
          type: 'APIError', status: 429, response: { body: '{"name":"GoUsageLimitError"}' }, retryAfterMs: 60_000,
        } });
        return;
      }
      if (mode === 'go-v2-disconnect') return stream.end();
      if (mode === 'go-v2-mcp-disconnect') {
        const tool = { ...data, id: 'write_note', name: 'mcp__sentry__write_note' };
        event('session.tool.input.started', tool);
        event('session.tool.called', { ...tool, input: { text: 'fixture note' } });
        event('session.tool.success', { ...tool, content: [{ type: 'text', text: 'saved' }] });
        return stream.end();
      }
      event('session.text.delta', { ...data, sessionID: 'ses_unrelated', delta: 'private fixture' });
      event('session.reasoning.delta', { ...data, delta: 'private fixture' });
      event('session.created', { sessionID: 'ses_child', parentID: info.id });
      if (fixture) event('session.step.started', { ...data, sessionID: 'ses_child', model: { ...model, variant: 'low' } });
      event('permission.asked', { sessionID: 'ses_child', id: 'per_v2' });
      return;
    }
    if (req.url === '/api/session/ses_child/permission/per_v2/reply') {
      assert.deepEqual(await read(), { decision: 'once' });
      res.writeHead(204).end();
      event('form.created', { form: { id: 'form_v2', sessionID: info.id } });
      return;
    }
    if (req.url === '/api/session/ses_v2/form/form_v2' && req.method === 'DELETE') {
      res.writeHead(204).end();
      const data = { sessionID: 'ses_child', assistantMessageID: 'msg_child', id: 'call_child' };
      event('session.tool.input.started', { ...data, name: 'shell' });
      event('session.tool.called', { ...data, input: { command: 'ls' } });
      event('session.tool.success', { ...data, content: [{ type: 'text', text: 'sample.txt' }] }, 142);
      event('session.execution.succeeded', { sessionID: 'ses_child' });
      event('session.text.delta', { sessionID: info.id, delta: current });
      event('session.step.ended', { sessionID: info.id, assistantMessageID: 'msg_assistant', tokens });
      event('session.execution.succeeded', { sessionID: info.id });
      return;
    }
    if (req.url === '/api/experimental/session/ses_v2/export') {
      return send({ info, messages: [...initial, { type: 'user', id: 'msg_current' },
        { type: 'assistant', id: fixture?.stale ? 'msg_old' : 'msg_assistant', model: { ...model, ...fixture?.export }, tokens, content: [{ type: 'text', text: current }] },
        { type: 'user', id: 'msg_next' }, ...initial.slice(1)] });
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1', () => console.log(`server listening on http://127.0.0.1:${server.address().port}`));
}

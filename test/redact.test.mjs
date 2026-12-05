import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveConfig } from '../dist/index.js';
import * as redactModule from '../dist/redact.js';
import { displayOutput } from '../dist/shim/display.js';

const shim = fileURLToPath(new URL('../dist/shim/claude.js', import.meta.url));

test('MCP literal redaction hides short header values and matches numeric values whole', () => {
  const redactMcp = redactModule.mcpRedactor([{
    type: 'http', name: 'host', url: 'https://fixture.invalid',
    headers: { 'X-Option': '1', 'X-Mode': 'abc', Authorization: 'Bearer 12345678', 'X-Private': 'opaque-1' },
  }]);
  assert.equal(redactMcp('mode=abc, count 1, bearer value 12345678, number 123456789, part opaque-123'),
    'mode=[redacted], count [redacted], bearer value [redacted], number 123456789, part [redacted]23');
  assert.equal(redactMcp('Authorization: Bearer 12345678'), 'Authorization: [redacted]');
});

test('createStreamRedactor buffers across KEY= and value pushes and carries state past 2048-char cuts', () => {
  assert.equal(typeof redactModule.createStreamRedactor, 'function');
  const redactor = redactModule.createStreamRedactor();
  const secret = 'synthetic-split-secret-value';

  const parts = [];
  const first = redactor.push('API_KEY=');
  assert.equal(first.includes(secret), false);
  parts.push(first);

  const timerTick = redactor.push('');
  assert.equal(timerTick.includes(secret), false);
  parts.push(timerTick);

  const second = redactor.push(`${secret}\nnext line`);
  assert.equal(second.includes(secret), false);
  parts.push(second);

  const tail = redactor.flush();
  assert.equal(tail.includes(secret), false);
  parts.push(tail);

  assert.equal(parts.join(''), 'API_KEY=[redacted]\nnext line');

  // Split without any trailing newline until flush().
  const noNewline = redactModule.createStreamRedactor();
  const a = noNewline.push('TOKEN=');
  const b = noNewline.push('synthetic-eof-secret');
  const c = noNewline.flush();
  assert.equal([a, b, c].some(text => text.includes('synthetic-eof-secret')), false);
  assert.equal(a + b + c, 'TOKEN=[redacted]');

  // Held tail > 2048 chars cuts at whitespace, skipping whitespace right after KEY=.
  const longStream = redactModule.createStreamRedactor();
  const prefix = 'x'.repeat(2040) + ' word TOKEN= ';
  const cutOutput = longStream.push(prefix + 'synthetic-long-secret');
  assert.equal(cutOutput.includes('synthetic-long-secret'), false);
  const remainder = longStream.flush();
  assert.equal(remainder.includes('synthetic-long-secret'), false);
  assert.equal(cutOutput + remainder, 'x'.repeat(2040) + ' word TOKEN= [redacted]');

  // Long bare Cookie header past 2048 chars carries line state across chunks.
  const longCookie = redactModule.createStreamRedactor();
  const cookieChunks = [
    longCookie.push('Cookie: session=' + 'a'.repeat(2048) + '; prefs=synthetic-tail'),
    longCookie.push(''),
    longCookie.push('\nDone.'),
    longCookie.flush(),
  ];
  assert.deepEqual(cookieChunks.map(chunk => chunk.includes('synthetic-tail')), [false, false, false, false]);
  assert.equal(cookieChunks.join(''), 'Cookie: [redacted]\nDone.');

  // Long Set-Cookie header past 2048 chars drained via flush() without trailing newline.
  const longSetCookie = redactModule.createStreamRedactor();
  const setCookieChunks = [
    longSetCookie.push('Set-Cookie: session=' + 'a'.repeat(2048) + '; prefs=synthetic-tail'),
    longSetCookie.flush(),
  ];
  assert.deepEqual(setCookieChunks.map(chunk => chunk.includes('synthetic-tail')), [false, false]);
  assert.equal(setCookieChunks.join(''), 'Set-Cookie: [redacted]');

  // Long JSON Cookie with escaped quotes past 2048 chars preserves Host field.
  const longJsonCookie = redactModule.createStreamRedactor();
  const jsonPayload = JSON.stringify({
    Cookie: 'session="' + 'a'.repeat(2048) + '"; prefs="synthetic-tail"',
    Host: 'example.com',
  });
  const jsonChunks = [
    longJsonCookie.push(jsonPayload.slice(0, jsonPayload.indexOf('synthetic-tail'))),
    longJsonCookie.push(jsonPayload.slice(jsonPayload.indexOf('synthetic-tail')) + '\n'),
    longJsonCookie.flush(),
  ];
  assert.equal(jsonChunks.some(chunk => chunk.includes('synthetic-tail')), false);
  assert.equal(jsonChunks.join(''), '{"Cookie":[redacted],"Host":"example.com"}\n');

  // Long curl -H "Cookie: ..." split across >2048 boundary keeps trailing URL readable.
  const longCurl = redactModule.createStreamRedactor();
  const curlLine = `curl -H "Cookie: session=${'a'.repeat(2048)}; prefs=synthetic-tail" https://example.com\n`;
  const curlChunks = [
    longCurl.push(curlLine.slice(0, curlLine.indexOf('synthetic-tail'))),
    longCurl.push(curlLine.slice(curlLine.indexOf('synthetic-tail'))),
    longCurl.flush(),
  ];
  assert.equal(curlChunks.some(chunk => chunk.includes('synthetic-tail')), false);
  assert.equal(curlChunks.join(''), 'curl -H "Cookie: [redacted]" https://example.com\n');

  // Long quoted secret preserves text after the closing quote.
  const longQuoted = redactModule.createStreamRedactor();
  const quotedLine = `TOKEN="${'a'.repeat(2048)} synthetic-tail" ok\n`;
  const quotedChunks = [
    longQuoted.push(quotedLine.slice(0, quotedLine.indexOf('synthetic-tail'))),
    longQuoted.push(quotedLine.slice(quotedLine.indexOf('synthetic-tail'))),
    longQuoted.flush(),
  ];
  assert.equal(quotedChunks.some(chunk => chunk.includes('synthetic-tail')), false);
  assert.equal(quotedChunks.join(''), 'TOKEN=[redacted] ok\n');

  // Multi-line PEM private key streamed line-by-line masks intermediate lines.
  const pemStream = redactModule.createStreamRedactor();
  const pemChunks = [
    pemStream.push('-----BEGIN PRIVATE KEY-----\n'),
    pemStream.push('synthetic-pem-body-line\n'),
    pemStream.push('-----END PRIVATE KEY-----\nDone.'),
    pemStream.flush(),
  ];
  assert.equal(pemChunks.some(chunk => chunk.includes('synthetic-pem-body-line')), false);
  assert.equal(pemChunks.join(''), '[redacted]\nDone.');
});

test('shim stream redacts split credentials, long streamed cookies, and JSON tool cookies', async t => {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-redact-'));
  const cwd = join(root, 'work');
  const configDir = join(root, 'config');
  const stateDir = join(root, 'state');
  const attemptsDir = join(root, 'attempts');
  const codexHome = join(configDir, 'switchboard', 'ok');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(attemptsDir, { recursive: true });

  const oldConfig = process.env.XDG_CONFIG_HOME;
  const oldState = process.env.XDG_STATE_HOME;
  process.env.XDG_CONFIG_HOME = configDir;
  process.env.XDG_STATE_HOME = stateDir;
  t.after(() => {
    if (oldConfig == null) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = oldConfig;
    if (oldState == null) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = oldState;
    rmSync(root, { recursive: true, force: true });
  });

  const fakeCodex = join(root, 'fake-codex.mjs');
  const splitSecret = 'synthetic-shim-split-value';
  const longCookieTail = 'synthetic-cookie-tail';
  const toolJsonOutput = JSON.stringify({
    Cookie: 'session="synthetic-a"; prefs="synthetic-b"',
    'Set-Cookie': 'session="synthetic-c"; prefs="synthetic-d"',
    Host: 'example.com',
  });
  writeFileSync(fakeCodex, [
    '#!/usr/bin/env node',
    "import { createInterface } from 'node:readline';",
    "const send = v => console.log(JSON.stringify(v));",
    `const longCookieHeader = 'Cookie: session=' + 'a'.repeat(2048) + '; prefs=${longCookieTail}';`,
    `const toolOutput = ${JSON.stringify(toolJsonOutput)};`,
    "for await (const line of createInterface({ input: process.stdin })) {",
    "  const req = JSON.parse(line);",
    "  if (req.method === 'initialize') send({ id: req.id, result: {} });",
    "  else if (req.method === 'account/read') send({ id: req.id, result: { account: { type: 'chatgpt' } } });",
    "  else if (req.method === 'account/rateLimits/read') send({ id: req.id, result: { ordinaryUsageAllowed: true, rateLimits: { limitId: 'codex', primary: { usedPercent: 5, resetsAt: 2147483647 }, credits: { hasCredits: false, unlimited: false }, spendControlReached: false, rateLimitReachedType: null } } });",
    "  else if (req.method === 'model/list') send({ id: req.id, result: { data: [{ model: 'gpt-6.2-sol', displayName: 'Sol', supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }] }] } });",
    "  else if (req.method === 'thread/start') send({ id: req.id, result: { thread: { id: 't-split' }, model: req.params.model, modelProvider: 'openai', reasoningEffort: 'xhigh' } });",
    "  else if (req.method === 'turn/start') {",
    "    send({ id: req.id, result: { turn: { id: 'turn-1' } } });",
    "    send({ method: 'item/agentMessage/delta', params: { threadId: 't-split', itemId: 'm1', delta: 'API_KEY=' } });",
    "    await new Promise(r => setTimeout(r, 180));",
    `    send({ method: 'item/agentMessage/delta', params: { threadId: 't-split', itemId: 'm1', delta: '${splitSecret}\\n' } });`,
    "    send({ method: 'item/agentMessage/delta', params: { threadId: 't-split', itemId: 'm1', delta: longCookieHeader } });",
    "    await new Promise(r => setTimeout(r, 180));",
    "    send({ method: 'item/agentMessage/delta', params: { threadId: 't-split', itemId: 'm1', delta: '\\nDone.' } });",
    "    const cmdItem = { type: 'commandExecution', id: 'cmd-1', command: 'curl -i https://example.com' };",
    "    send({ method: 'item/started', params: { threadId: 't-split', item: { ...cmdItem, status: 'inProgress' } } });",
    "    send({ method: 'item/completed', params: { threadId: 't-split', item: { ...cmdItem, status: 'completed', exitCode: 0, aggregatedOutput: toolOutput, durationMs: 10 } } });",
    "    send({ method: 'turn/completed', params: { threadId: 't-split', turn: { id: 'turn-1', status: 'completed' } } });",
    '  }',
    '}',
  ].join('\n'));
  chmodSync(fakeCodex, 0o700);

  saveConfig({
    version: 1,
    accounts: [{ id: 'codex', provider: 'codex', home: 'ok', bin: fakeCodex }],
    classes: [{ name: 'coding', routes: [{ account: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' }] }],
  });

  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('MULTICA_')));
  const child = spawn(process.execPath, [
    shim, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'bypassPermissions', '--model', 'coding',
  ], {
    cwd,
    timeout: 15_000,
    env: { ...inherited, XDG_CONFIG_HOME: configDir, XDG_STATE_HOME: stateDir, TMPDIR: attemptsDir },
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'fixture prompt' }] } }) + '\n');

  const result = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });

  assert.equal(result.code, 0, result.stderr);
  for (const forbidden of [splitSecret, longCookieTail, 'synthetic-a', 'synthetic-b', 'synthetic-c', 'synthetic-d']) {
    assert.equal(result.stdout.includes(forbidden), false, `${forbidden} leaked in shim stdout`);
  }
  const events = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  const assistantText = events
    .filter(event => event.type === 'assistant')
    .flatMap(event => event.message?.content ?? [])
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('');
  assert.match(assistantText, /API_KEY=\[redacted\]/);
  assert.match(assistantText, /Cookie: \[redacted\]/);
  assert.match(assistantText, /Done\./);

  const toolResults = events
    .filter(event => event.type === 'user')
    .flatMap(event => event.message?.content ?? [])
    .filter(block => block.type === 'tool_result');
  assert.equal(toolResults.length, 1);
  assert.match(toolResults[0].content, /^completed \(10 ms\)\n/);
  assert.match(toolResults[0].content, /example\.com/);
});

test('redact and displayOutput mask unlabeled sk_live_, rk_live_, oc_sk_, AIza, npm_, and glpat- tokens', () => {
  const tokens = [
    ['sk', 'live', 'synthetic0123456789abcdef'].join('_'),
    ['rk', 'live', 'synthetic0123456789abcdef'].join('_'),
    ['oc', 'sk', 'synthetic0123456789abcdef'].join('_'),
    ['AIza', 'SyntheticKey0123456789abcdef'].join(''),
    ['npm', 'SyntheticToken0123456789abcd'].join('_'),
    ['glpat', 'SyntheticPat0123456789'].join('-'),
    ['glpat', 'SyntheticRoutable01'].join('-') + '.01.0w1abcdef',
  ];

  for (const token of tokens) {
    const line = `Unlabeled token ${token}.`;
    const redactedText = redactModule.redact(line);
    assert.equal(redactedText.includes(token), false, `redact should mask ${token.slice(0, 8)}`);
    assert.equal(redactedText, 'Unlabeled token [redacted].');

    const displayed = displayOutput(line);
    assert.equal(displayed.includes(token), false, `displayOutput should mask ${token.slice(0, 8)}`);
    assert.equal(displayed, 'Unlabeled token [redacted].');
  }

  const goKey = ['oc', 'sk', 'synthetic0123456789abcdef'].join('_');
  const goAuthJson = JSON.stringify({ 'opencode-go': { type: 'api', key: goKey } });
  for (const fn of [redactModule.redact, displayOutput]) {
    const masked = fn(goAuthJson);
    assert.equal(masked.includes(goKey), false, 'Go auth.json key should be redacted');
    assert.match(masked, /\[redacted\]/);
  }

  // Standard npm env variable names should remain readable.
  assert.equal(redactModule.redact('Using npm_config_registry and npm_package_name'), 'Using npm_config_registry and npm_package_name');
});

test('redact and displayOutput mask all values in multi-value Cookie and Set-Cookie headers', () => {
  const cases = [
    {
      input: 'Cookie: session=synthetic-a; csrf=synthetic-b; prefs=synthetic-c',
      forbidden: ['synthetic-a', 'synthetic-b', 'synthetic-c'],
      keep: [],
    },
    {
      input: 'Set-Cookie: session=synthetic-a; Path=/; HttpOnly\r\nSet-Cookie: csrf=synthetic-b; Secure',
      forbidden: ['synthetic-a', 'synthetic-b'],
      keep: [],
    },
    {
      input: 'Set-Cookie: session="synthetic-a"; csrf="synthetic-b"; HttpOnly',
      forbidden: ['synthetic-a', 'synthetic-b'],
      keep: [],
    },
    {
      input: "curl -H 'Cookie: session=synthetic-a; csrf=synthetic-b' https://example.com",
      forbidden: ['synthetic-a', 'synthetic-b'],
      keep: ['https://example.com'],
    },
    {
      input: 'curl -H "Set-Cookie: session=synthetic-a; csrf=synthetic-b" https://example.com',
      forbidden: ['synthetic-a', 'synthetic-b'],
      keep: ['https://example.com'],
    },
    {
      input: 'curl -H "Cookie: session=\\"synthetic-a\\"; prefs=\\"synthetic-b\\"" https://example.com',
      forbidden: ['synthetic-a', 'synthetic-b'],
      keep: ['https://example.com'],
    },
    {
      input: '{"Cookie": "session=synthetic-a; csrf=synthetic-b", "Host": "example.com"}',
      forbidden: ['synthetic-a', 'synthetic-b'],
      keep: ['"Host": "example.com"'],
    },
    {
      input: JSON.stringify({
        Cookie: 'session="synthetic-a"; prefs="synthetic-b"',
        'Set-Cookie': 'session="synthetic-c"; prefs="synthetic-d"',
        Host: 'example.com',
      }),
      forbidden: ['synthetic-a', 'synthetic-b', 'synthetic-c', 'synthetic-d'],
      keep: ['"Host":"example.com"'],
    },
    {
      input: "{'Cookie': 'session=\\'synthetic-a\\'; prefs=\\'synthetic-b\\'', 'Host': 'example.com'}",
      forbidden: ['synthetic-a', 'synthetic-b'],
      keep: ["'Host': 'example.com'"],
    },
    {
      input: JSON.stringify({
        'Set-Cookie': ['session="synthetic-a"; HttpOnly', 'csrf="synthetic-b"; Secure'],
        Host: 'example.com',
      }),
      forbidden: ['synthetic-a', 'synthetic-b'],
      keep: ['"Host":"example.com"'],
    },
    {
      input: JSON.stringify({
        api_key: 'prefix-"synthetic-a"-suffix',
        Host: 'example.com',
      }),
      forbidden: ['synthetic-a'],
      keep: ['"Host":"example.com"'],
    },
  ];

  for (const { input, forbidden, keep } of cases) {
    for (const fn of [redactModule.redact, displayOutput]) {
      const output = fn(input);
      for (const secret of forbidden) {
        assert.equal(output.includes(secret), false, `${secret} leaked in: ${output}`);
      }
      assert.match(output, /\[redacted\]/);
      for (const visible of keep) {
        assert.equal(output.includes(visible), true, `expected ${visible} to stay readable in: ${output}`);
      }
    }
  }
});

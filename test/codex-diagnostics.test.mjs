import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { collectCodexCause, hostToolCause, messageCause } from '../dist/adapters/codex-causes.js';
import { codexFailure } from '../dist/adapters/errors.js';

test('hostToolCause maps Codex startup status to fixed phrases', () => {
  const notifications = JSON.parse(readFileSync(new URL('./fixtures/codex-0.173.0-mcp-startup-status.json', import.meta.url)));
  const failed = notifications.find(params => params.status === 'failed');
  const transport = 'handshaking with MCP server failed: Send message error Transport [rmcp::Worker] error: ';
  assert.equal(hostToolCause(failed.error, failed.failureReason), 'sign-in required');
  assert.equal(hostToolCause(null, 'reauthenticationRequired'), 'sign-in required');
  assert.equal(hostToolCause(`host: ${transport}Auth required, when send initialize request`, null), 'sign-in required');
  assert.equal(hostToolCause('host: timed out handshaking with MCP server after 10s', null), 'timed out while starting');
  assert.equal(hostToolCause('handshaking with MCP server failed: connection closed: EOF', null), 'connection closed');
  assert.equal(hostToolCause(`${transport}unexpected server response: HTTP 403: Bearer abc123 https://example.test/mcp?token=private`, null), 'HTTP 403');
  assert.equal(hostToolCause(`${transport}Client error: HTTP request failed: invalid response`, null), 'request failed');
  assert.equal(hostToolCause('host: No such file or directory (os error 2)', null), 'command not found');
  assert.equal(hostToolCause(null, null), 'failed to start');
  assert.equal(hostToolCause('unexpected error with Bearer abc123 and https://example.test/mcp?token=private', null), 'failed to start');
});

test('collectCodexCause captures auth.json parse header identically across 128 varied bodies', () => {
  const tokens = [
    'fatal', 'error', 'denied', 'invalid', 'failed', 'refused', 'token=secret-value-1',
    '"quoted"', "'single'", '`backtick`', 'password', '\x1b[31mred\x1b[0m', 'opaqueValue99',
  ];
  const causes = new Set();
  for (let i = 0; i < 128; i++) {
    const collector = collectCodexCause();
    collector.observe('booting codex app-server');
    const line1 = `${tokens[i % tokens.length]} ${tokens[(i * 3) % tokens.length]}`;
    const line2 = `${tokens[(i * 7) % tokens.length]} ${tokens[(i * 11) % tokens.length]}`;
    collector.observe(`fatal: cannot parse auth.json: Unexpected token ${line1}`);
    collector.observe(line2);
    collector.observe('fatal: keychain unavailable (OSStatus -25308) Authorization: Bearer secret');
    collector.observe('Node.js v22.23.1');
    causes.add(collector.current());
  }
  assert.deepEqual([...causes], ['fatal: cannot parse auth.json: invalid JSON']);
});

test('collectCodexCause captures recognized startup/session headers and ignores unrecognized unframed prose', () => {
  const keychain = collectCodexCause();
  keychain.observe('booting codex app-server');
  keychain.observe('fatal: keychain unavailable (OSStatus -25308) Authorization: Bearer sk-secret-123');
  keychain.observe('Node.js v22.23.1');
  assert.equal(keychain.current(), 'fatal: keychain unavailable (OSStatus -25308) Authorization: …');

  const keychainPlain = collectCodexCause();
  keychainPlain.observe('fatal: keychain unavailable (OSStatus -25308)');
  assert.equal(keychainPlain.current(), 'fatal: keychain unavailable (OSStatus -25308)');

  const frame = '\x1b[2m<TIME>\x1b[0m \x1b[31mERROR\x1b[0m \x1b[2mcodex_core::session\x1b[0m\x1b[2m:\x1b[0m Failed to create session: required MCP servers failed to initialize: secret-server: handshaking with MCP server failed: Send message error Transport [rmcp::Worker] error: unexpected server response: HTTP 500: {"secret":"leak"}, when send initialize request';
  const unknownMcp = collectCodexCause(new Set(['host']));
  unknownMcp.observe(frame);
  assert.equal(unknownMcp.current(), 'unexpected server response: HTTP 500');
  const hostMcp = collectCodexCause(new Set(['host']));
  hostMcp.observe(frame.replace('secret-server:', 'host:'));
  assert.equal(hostMcp.current(), 'Host MCP server "host" — unexpected server response: HTTP 500');

  const unknown = collectCodexCause();
  unknown.observe('unexpected panic with secret_token=abc123');
  unknown.observe('fatal: cannot parse auth.json: after opaque unframed line');
  assert.equal(unknown.current(), undefined);
});

test('messageCause recognizes safe RPC and turn causes without copying opaque details', () => {
  assert.equal(
    messageCause('connection timed out while reading response', undefined, undefined, 'internalServerError'),
    'connection timed out while reading response',
  );
  assert.equal(
    messageCause('arbitrary internal prose token=secret', undefined, undefined, 'internalServerError'),
    undefined,
  );
  assert.equal(
    messageCause('failed to load configuration: /private/var/codex/config.toml:12:3\nunknown variant `secretValue`', 'thread/start', -32600, 'other'),
    'failed to load configuration: config.toml:12:3 unknown configuration variant',
  );
});

test('codexFailure preserves outcomes, scopes, alarms, and safe fallback without leaking unrecognized prose', () => {
  const timeoutFailure = codexFailure({
    codexErrorInfo: 'internalServerError',
    message: 'connection timed out while reading response',
  });
  assert.equal(timeoutFailure.outcome, 'outage');
  assert.match(timeoutFailure.reason, /internalServerError/);
  assert.match(timeoutFailure.reason, /connection timed out while reading response/);

  const genericOutage = codexFailure({
    codexErrorInfo: 'internalServerError',
    message: 'raw server response body secret=xyz',
  });
  assert.deepEqual(genericOutage, { outcome: 'outage', reason: 'internalServerError' });

  const bareOutage = codexFailure({ codexErrorInfo: 'internalServerError' });
  assert.deepEqual(bareOutage, { outcome: 'outage', reason: 'internalServerError' });

  const accountCap = codexFailure({ codexErrorInfo: 'usageLimitExceeded' });
  assert.deepEqual(accountCap, { outcome: 'cap', reason: 'usageLimitExceeded', resetAt: undefined, capScope: '*' });

  const modelCap = codexFailure({ codexErrorInfo: 'usageLimitExceeded', message: 'You hit the usage limit for gpt-6.2-sol' });
  assert.deepEqual(modelCap, { outcome: 'cap', reason: 'usageLimitExceeded', resetAt: undefined, capScope: undefined });

  const alarm = codexFailure({ message: 'Quota exceeded. Check your plan and billing details.' });
  assert.equal(alarm.outcome, 'other');
  assert.equal(alarm.alarm, true);

  const httpOutage = codexFailure({ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } });
  assert.deepEqual(httpOutage, { outcome: 'outage', reason: 'httpConnectionFailed' });

  const httpFailed = codexFailure({ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } });
  assert.equal(httpFailed.outcome, 'other');
  assert.equal(httpFailed.reason, 'Codex HTTP 401');

  const fallbackRpc = codexFailure(
    { code: -32602, message: 'secret parameter foo=bar' },
    { method: 'thread/start', observedCause: 'fatal: cannot parse auth.json: invalid JSON' },
  );
  assert.deepEqual(fallbackRpc, { outcome: 'other', reason: 'Codex thread/start failed (JSON-RPC -32602)' });

  const fallbackEmpty = codexFailure(
    { code: -32603 },
    { method: 'thread/start', observedCause: 'No such file or directory (os error 2)' },
  );
  assert.deepEqual(fallbackEmpty, {
    outcome: 'other',
    reason: 'Codex thread/start failed (JSON-RPC -32603): No such file or directory (os error 2)',
  });
});

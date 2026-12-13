import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const diagnosticNodeArgs = ['--import', new URL('./fixtures/diagnostic-ids.mjs', import.meta.url).href];

const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
const recorded = fixture('codex-0.173.0-errors');
const recordedCauses = {
  'F required stdio MCP missing command': 'No such file or directory (os error 2)',
  'P resume unknown thread': 'no rollout found for thread id …',
  'T required http MCP answers 401': 'Auth required',
  'U required http MCP answers 500': 'unexpected server response: HTTP 500',
  'V required stdio MCP never answers': 'timed out handshaking with MCP server',
};

// Keep the expected location and diagnosis independent of the provider's rendered text.
const enumFixture = recorded.find(entry => entry.name === 'C approval_policy bad enum');
const variant = 'unknown configuration variant';
const configuration = 'failed to load configuration';
const sourceFixture = '/private<ROOT>/codex/config.toml';
function configCase(name, position, value, expected, options = {}) {
  const message = enumFixture.error.message
    .replace(sourceFixture + ':1:19: ', sourceFixture + position)
    .replace(enumFixture.planted[0], () => value);
  return {
    name: `source header: ${name}`, method: options.method ?? 'thread/start', mode: 'diagnostic-replay',
    outcome: 'error', error: { code: -32600, message }, expectedDetail: expected,
    attemptOutcome: 'other', planted: options.planted ?? [], stderr: options.stderr ?? '',
  };
}
const sameLocation = `${configuration}: config.toml:1:19 ${variant}`;
export const diagnostics = [
  ...fixture('codex-verifier-errors'),
  ...recorded.map(entry => ({ ...entry, mode: 'diagnostic-replay' })),
  configCase('plain value', ':1:19: ', 'drawings-amber', sameLocation, { planted: ['drawings-amber'] }),
  configCase('document reference', ':1:19: ', 'guide.md:18:7', sameLocation, { planted: ['guide.md'] }),
  configCase('short numeric value', ':1:19: ', '2:4', sameLocation),
  configCase('routing words in a value', ':1:19: ', 'Selected model is at capacity', sameLocation),
  configCase('config value shaped like a source location', ':1:19: ', '/config.toml:66391:74185: ', sameLocation, {
    planted: ['66391:74185'],
    stderr: enumFixture.stderr.replace(enumFixture.planted[0], () => '/config.toml:66391:74185: '),
  }),
  configCase('relocated source', ':12:7\r\n', 'drawings-amber', `${configuration}: config.toml:12:7 ${variant}`, { method: 'thread/resume', planted: ['drawings-amber'] }),
  configCase('invalid header', ':0:7: ', 'drawings-amber', configuration, { planted: ['drawings-amber'] }),
];

export function prepareDiagnostic(home, entry) {
  if (entry.file) writeFileSync(join(home, entry.file), entry.contents, { mode: 0o600 });
  else writeFileSync(join(home, 'config.json'), JSON.stringify(entry), { mode: 0o600 });
}

export function assertDiagnostic(output, entry, method = entry.method) {
  if (entry.expectedDetail) {
    const reason = `Codex ${method} failed (JSON-RPC -32600): ${entry.expectedDetail}`;
    assert.ok(output === reason || output.split('\n').some(line => line.endsWith(` — ${reason}`)), 'the entire route reason must match');
    return;
  }
  if (entry.mode === 'turn-read-timeout') {
    assert.match(output, /\b(?:timed out|time[- ]?out|ETIMEDOUT)\b/i);
    return;
  }
  const expected = entry.diagnostic ?? (entry.error
    ? `Codex ${method} failed (JSON-RPC ${entry.error.code}): `
    : 'Codex app-server exited (exit 0): ');
  assert.ok(output.includes(expected), `expected ${JSON.stringify(expected)} in ${JSON.stringify(output)}`);
  const cause = entry.cause ?? recordedCauses[entry.name];
  if (cause) assert.ok(output.includes(cause), `expected ${JSON.stringify(cause)} in ${JSON.stringify(output)}`);
}

export function assertSavedDiagnostic(attempt, timeline, entry, method = entry.method) {
  const end = timeline.find(event => event.type === 'attempt_end' && event.attempt === 0);
  assert.ok(end, 'missing attempt_end event');
  assertDiagnostic(end.reason, entry, method);
  assert.equal(end.reason, attempt.reason);
  if (entry.expectedDetail) {
    assert.equal(attempt.reason, `Codex ${method} failed (JSON-RPC -32600): ${entry.expectedDetail}`);
  }
  if (entry.attemptOutcome) {
    assert.equal(attempt.outcome, entry.attemptOutcome);
    assert.equal(end.outcome, entry.attemptOutcome);
  }
}

export function assertPrivateDiagnostic(artifacts, { planted }) {
  for (const [surface, artifact] of Object.entries(artifacts)) {
    for (const marker of planted) {
      for (let i = 0; i <= marker.length - 6; i++) {
        assert.ok(!artifact.includes(marker.slice(i, i + 6)), `${surface} exposed a fragment of a planted value`);
      }
    }
  }
}

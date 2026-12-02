import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { codexFailure } from '../dist/adapters/errors.js';

const family = 'failed to load configuration';
const unknownVariant = 'unknown configuration variant';
const methods = ['thread/start', 'thread/resume'];
const fields = ['message', 'additionalDetails'];
const expected = (method, detail) => ({
  outcome: 'other',
  reason: `Codex ${method} failed (JSON-RPC -32600): ${detail}`,
});
const contents = [
  'orange', 'blue', '', '23', '12:7', '東京', 'draft.md:3:1', 'folder/subfolder',
  '/config.toml:66391:74185: ', 'first\nsecond', 'first\r\nsecond', 'a'.repeat(4096),
  'stage: review', 'Selected model is at capacity',
  'usage limit for a project', 'Quota exceeded. Check your plan and billing details.',
];
const positions = [
  ['config.toml:1:19: ', '1:19'],
  ['/tmp/Shared Projects/config.toml:12:7: ', '12:7'],
  ['C:\\Shared Projects\\config.toml:3:4: ', '3:4'],
  ['\\\\server\\space here\\config.toml:5:6: ', '5:6'],
  ['./settings/config.toml:2:18\r\n', '2:18'],
  ['../réglages/config.toml:10:99999\n', '10:99999'],
  ['/config.toml:99999:1:\t', '99999:1'],
  ['profiles/local account/config.toml:7:11:  ', '7:11'],
];

test('config location and cause depend only on the source header and error kind', () => {
  for (const [header, position] of positions) {
    for (const method of methods) {
      for (const field of fields) {
        for (const value of contents) {
          const diagnostic = `${family}: ${header}unknown variant \`${value}\`, expected one of the configured variants`;
          const failure = codexFailure({ code: -32600, [field]: diagnostic }, { method });
          assert.deepEqual(failure, expected(method, `${family}: config.toml:${position} ${unknownVariant}`));
        }
      }
    }
  }
});

test('incomplete or unfamiliar source headers retain their configuration failure family', () => {
  const unrecognized = [
    '', 'unrecognized format: ', 'other.toml:1:19: ', 'config.toml:0:19: ',
    '/tmp/config.toml:1:100000: ', 'config.toml:x:3: ', 'config.toml:1: ',
    'config.toml:1:19x: ', '\n', '/tmp/a:b/config.toml:1:19: ',
    '/' + 'z'.repeat(2100) + '/config.toml:1:19: ',
  ];
  for (const header of unrecognized) {
    for (const value of contents) {
      const error = { code: -32600, message: `${family}: ${header}unknown variant \`${value}\`` };
      assert.deepEqual(codexFailure(error, { method: methods[0] }), expected(methods[0], family));
    }
  }
});

test('all location-bearing Codex 0.173.0 recordings preserve their real coordinates and cause', () => {
  const path = new URL('./fixtures/codex-0.173.0-errors.json', import.meta.url);
  const recordings = JSON.parse(readFileSync(path, 'utf8'));
  const integer = 'invalid type: integer … expected a string';
  const cases = [
    ['verifier-case-model-integer', '1:9', integer],
    ['B toml unterminated secret string', '4:29', 'invalid string'],
    ['C approval_policy bad enum', '1:19', unknownVariant],
    ['D sandbox_mode bad enum', '1:16', unknownVariant],
    ['H mcp command wrong type', '2:11', integer],
    ['K toml duplicate secret key', '5:1', 'duplicate key'],
    ['L mcp both url and command', '1:1', 'URL is unsupported for stdio'],
    ['N toml bare unquoted secret', '1:29', 'string values must be quoted'],
    ['R model_providers bad table', '3:11', 'invalid type: sequence, expected a string'],
    ['S mcp env non-string', '4:13', integer],
  ];
  for (const [name, position, cause] of cases) {
    const { error, method } = recordings.find(entry => entry.name === name);
    assert.deepEqual(codexFailure(error, { method }), expected(method, `${family}: config.toml:${position} ${cause}`));
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'switchboard-run-history-'));
process.env.XDG_STATE_HOME = root;
const state = join(root, 'switchboard');
mkdirSync(state, { recursive: true, mode: 0o700 });
const log = join(state, 'runs.jsonl');
const { appendRun, keepParsedRuns, readRuns } = await import('../dist/state.js');
test.after(() => rmSync(root, { recursive: true, force: true }));

const run = (id, minute) => ({
  run: `r_${id}`, class: 'coding', platform: 'cli', outcome: 'ok', attempts: [],
  started: new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString(), ended: new Date(Date.UTC(2026, 11, 1, 1, minute)).toISOString(),
});
const ids = limit => readRuns(limit).map(entry => entry.run);

test('kept run history matches the log after appends, a torn line, rewrites and removal', async () => {
  writeFileSync(log, [run('a', 1), run('b', 3)].map(entry => JSON.stringify(entry)).join('\n') + '\n', { mode: 0o600 });
  keepParsedRuns();
  assert.deepEqual(ids(10), ['r_b', 'r_a']);

  await appendRun(run('c', 2));
  assert.deepEqual(ids(10), ['r_b', 'r_c', 'r_a']);
  assert.deepEqual(ids(1), ['r_b']);

  // A crash mid-append leaves a partial line. It's skipped, and the next append starts a new line.
  appendFileSync(log, JSON.stringify(run('torn', 9)).slice(0, 30));
  assert.deepEqual(ids(10), ['r_b', 'r_c', 'r_a']);
  await appendRun(run('d', 4));
  assert.deepEqual(ids(10), ['r_d', 'r_b', 'r_c', 'r_a']);

  // A sorted read doesn't reorder the kept history, and a rewrite parses the log again.
  readRuns(10).length = 0;
  assert.deepEqual(ids(2), ['r_d', 'r_b']);
  writeFileSync(log, JSON.stringify(run('x', 5)) + '\n' + JSON.stringify(run('y', 6)) + '\n' + JSON.stringify(run('z', 7)) + '\n');
  assert.deepEqual(ids(10), ['r_z', 'r_y', 'r_x']);
  // A longer rewrite that doesn't extend the old log is parsed again too.
  writeFileSync(log, ['p', 'q', 'r', 's', 't', 'u'].map((id, minute) => JSON.stringify(run(id, minute))).join('\n') + '\n');
  assert.deepEqual(ids(10), ['r_u', 'r_t', 'r_s', 'r_r', 'r_q', 'r_p']);

  rmSync(log);
  assert.deepEqual(ids(10), []);
});

test('a rewrite that changes an early line but keeps the tail is parsed again', () => {
  // Enough later lines that the changed line sits well before the last 4,096 characters.
  const later = Array.from({ length: 60 }, (_, minute) => run(`k${String(minute).padStart(2, '0')}`, 10 + minute));
  const lines = runs => runs.map(entry => JSON.stringify(entry)).join('\n') + '\n';
  writeFileSync(log, lines([run('a', 1), ...later]));
  keepParsedRuns();
  assert.equal(ids(100).at(-1), 'r_a');

  // Same length, same tail: only the first run's id changed. Then a new run is appended.
  writeFileSync(log, lines([run('m', 1), ...later, run('n', 0)]));
  const after = ids(100);
  assert.deepEqual(after.slice(-2), ['r_m', 'r_n']);
  assert.ok(!after.includes('r_a'));
});

test('a log over the text length limit is read in full each time and not kept', async () => {
  const text = [run('a', 1), run('b', 2)].map(entry => JSON.stringify(entry)).join('\n') + '\n';
  writeFileSync(log, text);
  keepParsedRuns(text.length);
  assert.equal(readRuns(1)[0], readRuns(1)[0], 'a log within the limit is kept');
  await appendRun(run('c', 3));
  assert.deepEqual(ids(10), ['r_c', 'r_b', 'r_a']);
  assert.notEqual(readRuns(1)[0], readRuns(1)[0], 'a log over the limit is parsed on each read');
  keepParsedRuns();
});

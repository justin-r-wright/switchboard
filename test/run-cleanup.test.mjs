import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  descendantGroups, guarded, listProcesses, referencesPath, registerRun, stopTargets, sweepDeadRuns,
} from '../dist/adapters/run-cleanup.js';

test('referencesPath matches the folder itself or a path below it, never a sibling', () => {
  const root = '/private/tmp/switchboard-codex-AbC123';
  for (const [command, expected] of [
    [`node ${root}/x`, true],
    [`node ${root} -c`, true],
    [`node ${root}`, true],
    [`node ${root}\tnext`, true],
    [`node ${root}x/y`, false],
    [`node ${root}-other`, false],
    [`node ${root}-other ${root}/home`, true],
    ['node /private/tmp/switchboard-codex-AbC12', false],
    ['node -e setInterval(() => {}, 1000)', false],
  ]) {
    assert.equal(referencesPath(command, root), expected, command);
  }
});

function row(pid, ppid, pgid, command = 'node') {
  return { pid, ppid, pgid, uid: 501, command };
}

// Switchboard (process.pid) runs under an agent CLI (50) in the agent's group, under a daemon (40).
function syntheticRows(...extra) {
  return [
    row(40, 1, 40), row(50, 40, 50), row(process.pid, 50, 50),
    ...extra,
  ];
}

test('descendantGroups returns groups below the app-server, including other sessions, and never guarded ids', () => {
  const rows = syntheticRows(
    row(100, process.pid, 100), // app-server, its own group
    row(101, 100, 100), // shell in the app-server group
    row(200, 101, 200), // tool helper in its own session
    row(300, 200, 300), // grandchild in another session
    row(400, 1, 400), // unrelated daemon
    row(500, 100, 50), // descendant that joined a guarded group
    row(600, 100, 1), // descendant claiming group 1
    row(700, 300, 40), // deep descendant in the daemon's group
  );
  const groups = descendantGroups(rows, 100).sort((a, b) => a - b);
  assert.deepEqual(groups, [100, 200, 300]);
  for (const id of guarded(rows)) assert.ok(!groups.includes(id));
  assert.deepEqual(descendantGroups(rows, 999), []);
});

test('stopTargets signals a mixed group by member pid and never a kept or guarded process', () => {
  const rows = syntheticRows(
    row(60, 50, 60), row(61, 60, 60), // a plain group: one group signal
    row(70, 50, 70), row(71, 70, 70), row(72, 70, 70), // 71 is a kept browser in a launcher's group
    row(80, 50, 80), // a kept group leader with no other members
  );
  assert.deepEqual(stopTargets(rows, [60, 70, 80, 50, 1], new Set([71, 80])), [-60, 70, 72]);
  assert.deepEqual(stopTargets(rows, [70], new Set()), [-70]);
});

test('guarded holds 0, 1, this process, its ancestors and their groups', async () => {
  const synthetic = guarded(syntheticRows(row(100, process.pid, 100)));
  for (const id of [0, 1, process.pid, 50, 40]) assert.ok(synthetic.has(id), String(id));
  assert.ok(!synthetic.has(100));

  if (process.platform === 'win32') return;
  const rows = await listProcesses();
  assert.ok(rows?.length);
  const live = guarded(rows);
  for (const id of [0, 1, process.pid, process.ppid]) assert.ok(live.has(id), String(id));
  const parent = rows.find(entry => entry.pid === process.ppid);
  assert.ok(parent && live.has(parent.pgid));
});

test('sweepDeadRuns removes only validated, own, real run folders of dead owners', async t => {
  const base = mkdtempSync(join(tmpdir(), 'switchboard-sweep-'));
  const oldState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(base, 'state');
  t.after(() => {
    if (oldState == null) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = oldState;
    rmSync(base, { recursive: true, force: true });
  });
  const registry = join(base, 'state', 'switchboard', 'codex-runs');
  const exited = spawnSync(process.execPath, ['-e', '']);
  const dead = exited.pid;
  assert.equal(exited.status, 0);

  const folder = name => {
    const path = join(base, name);
    mkdirSync(path);
    writeFileSync(join(path, 'keep'), 'data');
    return path;
  };
  const run = folder('switchboard-codex-Abc123');
  const misnamed = folder('not-a-run');
  const target = folder('target');
  const linked = join(base, 'switchboard-codex-Lnk456');
  symlinkSync(target, linked);
  const live = folder('switchboard-codex-Liv789');

  mkdirSync(registry, { recursive: true });
  const entry = (name, root, pid = dead) => writeFileSync(join(registry, `${name}.json`),
    JSON.stringify({ version: 1, root, pid, createdAt: new Date().toISOString() }));
  entry('run', run);
  entry('misnamed', misnamed);
  entry('relative', 'switchboard-codex-Rel000');
  entry('linked', linked);
  entry('live', live, process.ppid);
  writeFileSync(join(registry, 'broken.json'), '{');
  writeFileSync(join(registry, 'shape.json'), JSON.stringify({ version: 2, root: run, pid: dead }));
  const unregister = await registerRun(join(base, 'switchboard-codex-Own000'));

  await sweepDeadRuns();

  assert.equal(existsSync(run), false);
  assert.ok(existsSync(join(misnamed, 'keep')));
  assert.ok(existsSync(join(target, 'keep')));
  assert.ok(existsSync(linked));
  assert.ok(existsSync(join(live, 'keep')));
  const remaining = readdirSync(registry).sort();
  assert.equal(remaining.length, 2);
  assert.ok(remaining.includes('live.json'));
  await unregister();
  assert.deepEqual(readdirSync(registry), ['live.json']);
});

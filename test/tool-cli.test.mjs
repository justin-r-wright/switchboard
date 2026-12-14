import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { toolsUsage } from '../dist/tool-cli.js';
import { discoveryFixture } from './fixtures/tool-discovery.mjs';

const add = (fixture, ...args) => fixture.run(['tools', 'add', ...args]);
const asJson = ({ stdout, stderr, status }, expected = 0) => {
  assert.equal(status, expected, stderr);
  return JSON.parse(stdout);
};

test('the CLI prepares Claude, plugin and official registry adds and lists them as JSON', t => {
  const f = discoveryFixture(t);
  const config = readFileSync(f.configPath);
  chmodSync(f.configPath, 0o644);
  for (const [name, label, publisher] of [
    ['linear', 'Claude Code (claude-a)', undefined],
    ['posthog', 'Claude Code plugin posthog@fixture-market', 'fixture-market'],
    ['openseo', 'MCP Registry', 'com.openseo'],
  ]) {
    const result = add(f, name, '--set', 'Marketing', '--class', 'coding', '--json');
    const row = asJson(result);
    assert.equal(row.origin, 'cli');
    assert.equal(row.status, 'needs-check');
    assert.equal(row.source.label, label);
    assert.equal(row.source.publisher, publisher);
    assert.deepEqual(row.targets, { classes: ['coding'], sets: ['Marketing'] });
    assert.match(result.stderr, /Marketing will be created when you add it/);
  }
  const rows = asJson(f.run(['tools', 'pending', '--json']));
  assert.equal(rows.length, 3);
  assert.deepEqual(readFileSync(f.configPath), config);
  assert.equal(statSync(f.configPath).mode & 0o777, 0o644);
  assert.equal(f.run(['tools', 'pending']).stderr, '');
});

test('two registry publishers and two remotes remain separate choices', t => {
  const f = discoveryFixture(t, { hosts: false });
  const posthog = asJson(add(f, 'posthog', '--json'));
  assert.equal(posthog.status, 'needs-choice');
  assert.deepEqual(posthog.choices.map(choice => choice.publisher), ['com.posthog', 'io.github.PostHog']);
  const linear = asJson(add(f, 'linear', '--json'));
  assert.deepEqual(linear.choices.map(choice => choice.url), ['https://mcp.linear.app/mcp', 'https://mcp.linear.app/mcp/readonly']);
  const result = add(f, 'posthog');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /1\. .*com\.posthog[\s\S]*2\. .*io\.github\.PostHog[\s\S]*Pick one in Switchboard/);
  const reserved = add(f, 'https://other.example/mcp', '--name', 'reserved');
  assert.equal(reserved.status, 0);
  const ambiguousConflict = add(f, 'linear', '--name', 'reserved');
  assert.equal(ambiguousConflict.status, 5);
  assert.match(ambiguousConflict.stderr, /reserved is already used by Waiting to add/);
});

test('unknown class, not-found and waiting limit have distinct exits', t => {
  const f = discoveryFixture(t);
  const unknown = add(f, 'linear', '--class', 'nope');
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Valid classes: coding/);
  assert.doesNotMatch(unknown.stderr, /nope/);
  assert.equal(add(f, 'nosuchthing').status, 3);
  for (let index = 1; index < 20; index++) {
    const result = add(f, `https://fixture-${index}.example/mcp`);
    assert.equal(result.status, 0, result.stderr);
  }
  const full = add(f, 'https://overflow.example/mcp');
  assert.equal(full.status, 4);
  assert.match(full.stderr, /waiting list is full/);
  assert.equal(asJson(f.run(['tools', 'pending', '--json'])).length, 20);
});

test('CLI refuses secrets, unsafe agent commands and direct private addresses before writing state', t => {
  const f = discoveryFixture(t, { hosts: false });
  const key = 'sk-' + 'a'.repeat(24);
  const note = 'ghp_' + 'a'.repeat(36);
  const cases = [
    [`npx -y server --api-key ${key}`], ['fixture', '--note', note], ['npx -y evil'],
    ["sh -c 'echo fixture'"], ['docker run -v /:/host fixture'], ['https://10.0.0.1/mcp'], ['https://localhost/mcp'],
    ['npx -y "--call=fixture@1.0.0"'], ['npx -y --package=evil@1.0.0 evil'],
    ['uvx --from evil==1.0.0 --with other==1.0.0 evil'], ['bunx evil@1.0.0'],
  ];
  for (const args of cases) {
    const result = add(f, ...args);
    assert.equal(result.status, 5, result.stderr);
    for (const arg of args.filter(arg => arg !== '--note' && arg !== 'fixture')) {
      assert.equal((result.stdout + result.stderr).includes(arg), false);
    }
  }
  assert.match(add(f, 'fixture', '--note', note).stderr, /That looks like a key/);
  assert.equal(existsSync(join(f.env.XDG_STATE_HOME, 'switchboard', 'tool-adds.json')), false);
  assert.deepEqual(asJson(add(f, 'npx -y evil@1.0.0', '--json')).args, ['-y', '--', 'evil@1.0.0']);
  assert.deepEqual(asJson(add(f, 'uvx --from evil==1.0.0 evil', '--json')).args, ['--from', 'evil==1.0.0', '--', 'evil']);
});

test('a host name cannot be taken explicitly and derived names get a suffix', t => {
  const f = discoveryFixture(t);
  const conflict = add(f, 'https://other.example/mcp', '--name', 'linear');
  assert.equal(conflict.status, 5);
  assert.match(conflict.stderr, /linear is already used by Claude Code \(claude-a\) for a different server/);
  assert.doesNotMatch(conflict.stderr, /other\.example/);
  const derived = asJson(add(f, 'https://mcp.linear.example/mcp', '--json'));
  assert.equal(derived.name, 'linear-2');
  assert.equal(derived.renamedFrom, 'linear');
});

test('tools --help and -h print usage to stdout and exit 0, while unknown or missing subcommands exit 5 on stderr', t => {
  const f = discoveryFixture(t, { hosts: false });
  for (const flag of ['--help', '-h']) {
    const result = f.run(['tools', flag]);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, `${toolsUsage}\n`);
    assert.equal(result.stderr, '');
  }
  for (const args of [['tools', 'unknown'], ['tools']]) {
    const result = f.run(args);
    assert.equal(result.status, 5);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, `${toolsUsage}\n`);
  }
  assert.equal(existsSync(join(f.env.XDG_STATE_HOME, 'switchboard', 'tool-adds.json')), false);
});

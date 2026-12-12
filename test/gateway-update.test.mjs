import test from 'node:test';
import assert from 'node:assert/strict';
import { uiHeaders } from './ui-access.mjs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { launcherSource, legacyLauncherSource, nodePrologue } from '../dist/gateway.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
const installer = join(repo, 'scripts', 'activate-gateway.mjs');
const stream = ['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
  '--permission-mode', 'bypassPermissions', '--model', 'coding'];
const fixtureToken = 'fixture-gateway-tool-header';
const limit = 20_000;

function jsonLines(path) {
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}

async function until(read, expected) {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await delay(10);
  }
  assert.fail(`Timed out waiting for ${expected}`);
}

function candidate(root, label) {
  const checkout = join(root, label);
  for (const asset of ['package.json', 'dist', 'templates', 'src/ui/index.html', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const target = join(checkout, asset);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(repo, asset), target, { recursive: true });
  }
  const acp = join(checkout, 'dist', 'acp.js');
  const source = readFileSync(acp, 'utf8');
  assert.ok(source.includes("version: '0.1.0'"));
  writeFileSync(acp, source.replace("version: '0.1.0'", `version: 'fixture-${label}'`));
  return checkout;
}

function legacyCandidate(root) {
  const checkout = candidate(root, 'legacy');
  // Model the previous release's behavior while using the same provider fixtures.
  const acp = join(checkout, 'dist', 'acp.js');
  const source = readFileSync(acp, 'utf8');
  assert.ok(source.includes('const hostRegistration = registerAcpHost();'));
  writeFileSync(acp, source.replace('const hostRegistration = registerAcpHost();', 'const hostRegistration = undefined;')
    .replace('!inFlight.size && outdatedGatewayBuild()', 'false'));
  const router = join(checkout, 'dist', 'router.js');
  const routeSource = readFileSync(router, 'utf8');
  assert.ok(routeSource.includes('log.outdatedBy ??= outdatedGatewayBuild();'));
  writeFileSync(router, routeSource.replace('outdatedBy: outdatedGatewayBuild(), ', '')
    .replace('log.outdatedBy ??= outdatedGatewayBuild();', ''));
  return checkout;
}

async function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'switchboard-gateway-')));
  const home = join(root, 'home');
  const config = join(root, 'config');
  const state = join(root, 'state', 'switchboard');
  const prefix = join(root, 'install space');
  const cwd = join(root, 'worktree');
  const seed = join(root, 'seed');
  const cli = join(prefix, 'bin', 'switchboard');
  const shim = join(prefix, 'bin', 'switchboard-claude');
  const env = {
    PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
    HOME: home, XDG_CONFIG_HOME: config, XDG_STATE_HOME: dirname(state), GIT_CONFIG_NOSYSTEM: '1',
  };
  const children = [];
  const receipts = [];
  const server = createServer(async (req, res) => {
    const connection = req.headers['x-fixture-connection'];
    if (req.method !== 'POST' || req.headers.authorization !== fixtureToken || !connection) {
      res.writeHead(403).end();
      return;
    }
    let turn = '';
    for await (const chunk of req) turn += chunk;
    receipts.push({ connection, turn });
    res.end('fixture tool receipt');
  });
  t.after(async () => {
    for (const turn of ['acp-held', 'failed-activation-held', 'interrupted']) {
      if (existsSync(cwd)) writeFileSync(join(cwd, `release-${turn}`), '');
    }
    for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.all(children.map(({ closed }) => closed));
    if (server.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(home);
  mkdirSync(seed);
  const git = (...args) => execFileSync('git', args, { cwd: seed, env, timeout: limit, stdio: 'pipe' });
  git('init', '--quiet');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture', 'commit', '--allow-empty', '-qm', 'Fixture');
  git('worktree', 'add', '--quiet', '--detach', cwd, 'HEAD');
  mkdirSync(join(config, 'switchboard', 'gateway-update'), { recursive: true });
  writeFileSync(join(config, 'switchboard', 'config.json'), JSON.stringify({
    version: 1,
    accounts: [{ id: 'fake', provider: 'claude', bin: join(repo, 'test', 'fake-cli', 'claude'), home: 'gateway-update' }],
    classes: [{ name: 'coding', routes: [{ account: 'fake', model: 'haiku', effort: 'low' }] }],
  }), { mode: 0o600 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  function start(bin, args, overrides = {}) {
    const child = spawn(bin, args, { cwd, env: { ...env, ...overrides }, timeout: 120_000 });
    const lines = [];
    let stderr = '';
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    createInterface({ input: child.stdout }).on('line', line => lines.push(line));
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal, stderr, lines }));
    });
    const worker = {
      child, lines, closed,
      send(frame) { child.stdin.write(JSON.stringify(frame) + '\n'); },
      frame(find, expected) {
        return until(() => lines.map(JSON.parse).find(find), expected);
      },
      async finish() {
        child.stdin.end();
        const result = await closed;
        assert.equal(result.code, 0, result.stderr);
        return result.lines.map(JSON.parse);
      },
    };
    children.push(worker);
    return worker;
  }

  function acp(className, command = cli, name = 'Orca fixture') {
    const [bin, ...args] = Array.isArray(command) ? command : [command];
    const worker = start(bin, [...args, 'acp', ...(className ? [className] : [])]);
    let nextId = 0;
    function sendRequest(method, params) {
      const id = ++nextId;
      worker.send({ jsonrpc: '2.0', id, method, params });
      return () => worker.frame(frame => frame.id === id, method);
    }
    const request = (method, params) => sendRequest(method, params)();
    // Held prompts start their response deadline only once the test releases them.
    const startPrompt = (sessionId, turn) => sendRequest('session/prompt', {
      sessionId, prompt: [{ type: 'text', text: turn }],
    });
    return {
      ...worker, request, startPrompt,
      initialize: () => request('initialize', { protocolVersion: 1, clientInfo: { name } }),
      session: connection => request('session/new', { cwd, mcpServers: [{
        name: 'receipt', type: 'http', url: `http://127.0.0.1:${server.address().port}/receipt`,
        headers: [{ name: 'Authorization', value: fixtureToken }, { name: 'X-Fixture-Connection', value: connection }],
      }] }),
      prompt: (sessionId, turn) => startPrompt(sessionId, turn)(),
    };
  }

  async function shimTurn(turn, resume) {
    const worker = start(shim, resume ? [...stream, '--resume', resume] : stream);
    worker.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: turn }] } });
    const result = await worker.frame(frame => frame.type === 'result', 'Multica result with stdin open');
    const closed = await worker.closed;
    assert.equal(closed.code, 0, closed.stderr);
    const results = closed.lines.map(JSON.parse).filter(frame => frame.type === 'result');
    assert.deepEqual(results, [result]);
    assert.equal(result.result, `done-${turn}`);
    assert.equal(result.is_error, false);
    return result;
  }

  function activateRaw(from, target = prefix) {
    return spawnSync(process.execPath, [installer, '--from', from, '--prefix', target], {
      cwd, env, encoding: 'utf8', timeout: limit,
    });
  }
  function activate(from) {
    const result = activateRaw(from);
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    const build = result.stdout.trim();
    assert.match(build, /^[a-f0-9]{64}$/);
    assert.equal(readlinkSync(join(prefix, 'current')), `releases/${build}`);
    return build;
  }
  const output = (...args) => execFileSync(cli, args, { cwd, env, encoding: 'utf8', timeout: limit, stdio: 'pipe' });
  const recover = run => JSON.parse(output('recover', '--json', ...(run ? [run] : [])));
  const logs = () => JSON.parse(output('log', '--last', '100', '--json'));
  const starts = () => jsonLines(join(cwd, 'gateway-starts.jsonl'));
  const release = turn => writeFileSync(join(cwd, `release-${turn}`), '');
  return {
    root, cwd, env, prefix, state, cli, shim, acp, start, activate, activateRaw, shimTurn, receipts, output, recover, logs,
    starts, release,
  };
}

async function settingsWarnings(f, expected) {
  const settings = f.start(process.execPath, ['--input-type=module', '-e', `
    import { pathToFileURL } from 'node:url';
    const { createUiServer } = await import(pathToFileURL(process.argv[1]).href);
    const { server, connectKey } = createUiServer();
    server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port, connectKey })));
  `, join(f.prefix, 'current', 'dist', 'ui', 'server.js')]);
  const { port, connectKey } = await settings.frame(frame => frame.port, 'loopback settings');
  const origin = `http://127.0.0.1:${port}`;
  const access = await uiHeaders(origin, connectKey);
  for (const endpoint of ['doctor', 'hosts']) {
    const response = await fetch(`${origin}/api/${endpoint}`, { headers: access });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).hostBuildWarnings, expected);
  }
  settings.child.kill('SIGTERM');
  await settings.closed;
}

test('CLI inspection and class discovery start without loading provider adapters or tool discovery', t => {
  const root = mkdtempSync(join(tmpdir(), 'switchboard-startup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dist = join(candidate(root, 'local'), 'dist');
  // Leave only the run-time dependencies under test unavailable in this disposable build.
  rmSync(join(dist, 'adapters', 'index.js'));
  rmSync(join(dist, 'tool-adds.js'));
  const run = (entry, args, input = '') => execFileSync(process.execPath, [join(dist, entry), ...args], {
    cwd: root, env: { HOME: root }, encoding: 'utf8', timeout: limit, input,
  });
  assert.match(run('cli.js', ['--version']), /^switchboard \d/);
  assert.match(run('cli.js', ['--help']), /switchboard tools add[\s\S]+switchboard tools pending/);
  assert.deepEqual(JSON.parse(run('cli.js', ['log', '--json'])), []);
  assert.deepEqual(JSON.parse(run('cli.js', ['recover', '--json'])), []);
  const request = { type: 'control_request', request_id: 'list', request: { subtype: 'list_models' } };
  const reply = run('shim/claude.js', stream, JSON.stringify(request) + '\n');
  assert.deepEqual(JSON.parse(reply).response.response.models, []);
});

test('launchers and package bins start node only from absolute PATH entries outside the checkout', async t => {
  const f = await fixture(t);
  f.activate(candidate(f.root, 'a'));
  const cliEntry = join(repo, 'dist', 'cli.js');
  const shimEntry = join(repo, 'dist', 'shim', 'claude.js');
  for (const entry of [f.cli, f.shim, cliEntry, shimEntry]) {
    assert.ok(readFileSync(entry, 'utf8').startsWith(nodePrologue), entry);
  }

  const marker = join(f.root, 'repo-node-ran');
  const markerScript = `#!/bin/sh\n: > '${marker.replaceAll("'", "'\\''")}'\n`;
  const bin = join(f.cwd, 'bin');
  const sub = join(f.cwd, 'sub');
  mkdirSync(bin);
  mkdirSync(sub);
  for (const dir of [f.cwd, bin]) writeFileSync(join(dir, 'node'), markerScript, { mode: 0o755 });

  const nodeDir = dirname(process.execPath);
  const runners = [[f.cli], ['/bin/sh', f.cli], ['/bin/sh', cliEntry]];
  if (existsSync('/bin/dash')) runners.push(['/bin/dash', f.cli]);

  for (const [command, ...args] of runners) {
    function run(path, cwd = f.cwd) {
      const result = spawnSync(command, [...args, '--help'], {
        cwd, env: { ...f.env, PATH: path }, encoding: 'utf8', timeout: limit,
      });
      assert.ifError(result.error);
      assert.equal(existsSync(marker), false, `${command} ${args.join(' ')} with PATH=${path} from ${cwd}`);
      return result;
    }

    run(':/usr/bin:/bin');
    run('.:/usr/bin:/bin');
    for (const [path, cwd] of [
      [`:${nodeDir}:/usr/bin:/bin`], [`.:${nodeDir}`], [`${bin}:${nodeDir}`], [`${bin}:${nodeDir}`, sub],
      [`${nodeDir}:/usr/bin:/bin`],
    ]) {
      const result = run(path, cwd);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.startsWith('Usage:'), result.stdout);
    }
  }
});

test('activation upgrades launchers written by the previous release once', async t => {
  const f = await fixture(t);
  const launchers = [
    ['switchboard', f.cli, '2f654067e1beb67ae7919f54a40a626edb6b8551c87e56d74f01fa8fb553e290'],
    ['switchboard-claude', f.shim, '8930a1d9a38d5d45c6a8b6df1a7bf21dc4e1e1498b781ac06a1b6273508ba293'],
  ];
  mkdirSync(f.prefix, { mode: 0o700 });
  mkdirSync(join(f.prefix, 'bin'), { mode: 0o700 });
  for (const [name, path, hash] of launchers) {
    const legacy = legacyLauncherSource(name);
    assert.equal(createHash('sha256').update(legacy).digest('hex'), hash);
    writeFileSync(path, legacy, { mode: 0o700 });
  }

  f.activate(candidate(f.root, 'a'));
  for (const [name, path] of launchers) assert.equal(readFileSync(path, 'utf8'), launcherSource(name));
  assert.equal(f.output('run', 'coding', '--', 'after-migration').trim(), 'done-after-migration');

  const inode = lstatSync(f.cli).ino;
  f.activate(candidate(f.root, 'b'));
  assert.equal(lstatSync(f.cli).ino, inode);

  const foreignLauncher = '#!/bin/sh\necho other\n';
  rmSync(f.cli);
  writeFileSync(f.cli, foreignLauncher, { mode: 0o700 });
  const result = f.activateRaw(candidate(f.root, 'c'));
  assert.equal(result.status, 1, result.error?.message ?? result.stderr);
  assert.match(result.stderr, /Refusing to replace an existing launcher/);
  assert.equal(readFileSync(f.cli, 'utf8'), foreignLauncher);
});

test('first activation with build reporting warns about legacy ACP and marks its stale runs', async t => {
  const f = await fixture(t);
  const a = f.activate(legacyCandidate(f.root));
  const legacy = f.acp(undefined, f.cli, 'Legacy host fixture');
  const idle = f.acp('coding', [process.execPath, join(f.prefix, 'releases', a, 'dist', 'cli.js')]);
  const compat = join(f.root, 'compat bin', 'switchboard');
  mkdirSync(dirname(compat));
  symlinkSync(f.cli, compat);
  const symlinkWorker = f.acp(undefined, [process.execPath, '--', compat]);
  await legacy.initialize();
  await idle.initialize();
  await symlinkWorker.initialize();
  const { sessionId } = (await legacy.session('legacy')).result;
  assert.equal((await legacy.prompt(sessionId, 'before')).result.stopReason, 'end_turn');
  const finishHeld = legacy.startPrompt(sessionId, 'acp-held');
  await until(() => f.starts().find(({ turn }) => turn === 'acp-held'), 'legacy prompt to start');

  const b = f.activate(candidate(f.root, 'reporting'));
  const warnings = () => JSON.parse(f.output('doctor', '--json')).hostBuildWarnings;
  const staleWarnings = warnings();
  const symlinkWarning = staleWarnings.find(warning => warning.includes(`(PID ${symlinkWorker.child.pid})`));
  // ps has one-second precision, so a start during activation can leave the old build ID uncertain.
  assert.match(symlinkWarning ?? '', /outdated Switchboard build/);
  assert.deepEqual(staleWarnings.filter(warning => warning !== symlinkWarning).sort(), [
    `ACP host (PID ${idle.child.pid}) is running outdated Switchboard build ${a.slice(0, 8)}. Current build is ${b.slice(0, 8)}. Let existing work finish, then restart the host to reconnect on the current build.`,
    `Legacy host fixture (PID ${legacy.child.pid}) is running outdated Switchboard build ${a.slice(0, 8)}. Current build is ${b.slice(0, 8)}. Let existing work finish, then restart the host to reconnect on the current build.`,
  ]);
  await settingsWarnings(f, staleWarnings);
  await idle.finish();
  await symlinkWorker.finish();
  f.release('acp-held');
  assert.equal((await finishHeld()).result.stopReason, 'end_turn');
  const [stale, before] = f.logs();
  assert.equal(stale.build, a);
  assert.equal(stale.outdatedBy, b);
  assert.equal(before.outdatedBy, undefined);
  assert.match(warnings().join('\n'), new RegExp(`PID ${legacy.child.pid}.*restart the host`));
  assert.equal((await legacy.prompt(sessionId, 'after')).result.stopReason, 'end_turn');
  assert.equal(f.logs()[0].outdatedBy, b);
  assert.doesNotMatch(readFileSync(join(f.state, 'runs.jsonl'), 'utf8'), /"outdatedBy"/);

  // The old worker still owns its sessions. The warning prompts the host to
  // reconnect after its queue drains, through the same installed launcher.
  await legacy.finish();
  assert.deepEqual(warnings(), []);
  const fresh = f.acp();
  assert.equal((await fresh.initialize()).result.agentInfo.version, 'fixture-reporting');
  await fresh.finish();
  const c = f.activate(candidate(f.root, 'next'));
  assert.notEqual(c, b);
  assert.equal(f.logs()[0].outdatedBy, b);
});

test('activation reports stale ACP workers, drains existing sessions and switches new connections', async t => {
  const f = await fixture(t);
  const a = f.activate(candidate(f.root, 'a'));
  const resolved = realpathSync(f.cli);
  const launcherInodes = [lstatSync(f.cli).ino, lstatSync(f.shim).ino];
  const chatHistory = [await f.shimTurn('completed')];
  const [completed] = f.logs();
  assert.equal(completed.build, a);

  const dynamic = f.acp(undefined, resolved, 'OpenBot fixture');
  const fixed = f.acp('coding', resolved);
  const idle = f.acp(undefined, resolved, 'Idle fixture');
  assert.equal((await dynamic.initialize()).result.agentInfo.version, 'fixture-a');
  assert.equal((await fixed.initialize()).result.agentInfo.version, 'fixture-a');
  await idle.initialize();
  const warnings = () => JSON.parse(f.output('doctor', '--json')).warnings;
  assert.deepEqual(warnings(), []);
  const dynSession = (await dynamic.session('dynamic-original')).result;
  const fixedSession = (await fixed.session('fixed-original')).result;
  assert.equal(dynSession.models.currentModelId, 'coding');
  assert.equal(fixedSession.models, undefined);
  assert.equal((await dynamic.prompt(dynSession.sessionId, 'before')).result.stopReason, 'end_turn');

  const finishHeld = dynamic.startPrompt(dynSession.sessionId, 'acp-held');
  await until(() => f.starts().find(entry => entry.turn === 'acp-held'), 'held provider start');
  const queue = ['queued'];
  const [live] = f.recover();
  assert.deepEqual({ ...live, nextAction: undefined }, {
    run: live.run, state: 'live', build: a, cwd: f.cwd, platform: 'acp', nextAction: undefined,
  });
  assert.equal(f.receipts.some(receipt => receipt.turn === 'acp-held'), false);

  const b = f.activate(candidate(f.root, 'b'));
  assert.notEqual(b, a);
  assert.deepEqual([lstatSync(f.cli).ino, lstatSync(f.shim).ino], launcherInodes);
  const stale = warnings();
  assert.equal(stale.length, 3);
  for (const name of ['OpenBot fixture', 'Orca fixture', 'Idle fixture']) {
    const warning = stale.find(text => text.startsWith(name));
    assert.ok(warning, `missing warning for ${name}`);
    assert.ok(warning.includes(a.slice(0, 8)) && warning.includes(b.slice(0, 8)), warning);
  }
  assert.ok(f.output('doctor').includes(`Warning: ${stale[0]}`));
  await settingsWarnings(f, stale);
  idle.child.kill('SIGKILL');
  await idle.closed;
  assert.equal(warnings().length, 2);

  // A host asking for another session while a prompt runs must not receive a reconnect error.
  assert.ok((await dynamic.session('concurrent')).result.sessionId);
  const fresh = f.acp(undefined, resolved, 'OpenBot fixture');
  const initialize = await fresh.initialize();
  assert.equal(initialize.result.agentInfo.version, 'fixture-b');
  assert.equal(initialize.result.agentCapabilities.loadSession, false);
  assert.equal((await fresh.request('session/load', { sessionId: dynSession.sessionId, cwd: f.cwd })).error.code, -32601);
  assert.match((await fresh.prompt(dynSession.sessionId, 'old-session')).error.message, /Unknown session/);
  const freshSession = (await fresh.session('new-connection')).result;
  assert.equal((await fresh.prompt(freshSession.sessionId, 'fresh')).result.stopReason, 'end_turn');
  assert.equal(warnings().length, 2);
  await fresh.finish();
  const freshRun = f.logs().find(run => run.origin?.agentName === 'OpenBot fixture' && run.build === b);
  assert.equal(freshRun.outcome, 'ok');
  assert.equal(freshRun.outdatedBy, undefined);
  assert.equal(f.recover(live.run).state, 'live');
  assert.equal(f.starts().filter(({ turn }) => turn === 'queued').length, 0);
  assert.equal(f.starts().filter(({ turn }) => turn === 'old-session').length, 0);

  f.release('acp-held');
  const heldResult = await finishHeld();
  assert.equal(heldResult.result.stopReason, 'end_turn');
  assert.match((await dynamic.session('after-drain')).error.message, /outdated.*reconnect/i);
  assert.deepEqual((await dynamic.finish()).filter(frame => frame.id === heldResult.id), [heldResult]);
  assert.equal(f.recover(live.run).build, a);
  assert.equal(f.recover(live.run).state, 'terminal');
  assert.equal(f.logs().find(run => run.run === live.run).outdatedBy, b);
  assert.equal(warnings().length, 1);
  assert.match((await fixed.session('fixed-new-session')).error.message, /outdated.*reconnect/i);
  assert.equal((await fixed.prompt(fixedSession.sessionId, queue.shift())).result.stopReason, 'end_turn');
  assert.equal(f.logs()[0].outdatedBy, b);
  assert.ok(f.output('log', '--last', '1').includes(`Outdated Switchboard build ${a.slice(0, 8)}`));
  await fixed.finish();
  assert.deepEqual(warnings(), []);
  assert.deepEqual(f.logs().filter(run => run.origin?.agentName === 'Orca fixture').map(run => run.build), [a]);
  assert.equal(queue.length, 0);

  const nextMultica = await f.shimTurn('resumed', chatHistory[0].session_id);
  assert.equal(nextMultica.session_id, chatHistory[0].session_id);
  assert.equal(f.logs()[0].build, b);
  assert.equal(f.output('run', 'coding', '--', 'one-shot').trim(), 'done-one-shot');
  assert.equal(f.logs()[0].build, b);
  assert.equal(f.logs()[0].platform, 'cli');
  assert.equal(f.recover(completed.run).outcome, 'ok');
  assert.deepEqual(f.logs().find(run => run.run === completed.run), completed);
  assert.deepEqual(chatHistory.map(result => result.result), ['done-completed']);
  const starts = f.starts();
  assert.deepEqual(starts.map(start => start.turn), ['completed', 'before', 'acp-held', 'fresh', 'queued',
    'resumed', 'one-shot']);
  assert.equal(starts.find(({ turn }) => turn === 'resumed').resumed, 'fixture-session-completed');
  assert.equal(starts.find(({ turn }) => turn === 'acp-held').resumed, 'fixture-session-before');
  assert.deepEqual(f.receipts, [
    { connection: 'dynamic-original', turn: 'before' },
    { connection: 'new-connection', turn: 'fresh' },
    { connection: 'dynamic-original', turn: 'acp-held' },
    { connection: 'fixed-original', turn: 'queued' },
  ]);
});

test('recovery never resubmits an interrupted turn and prefers terminal persistence over a stale checkpoint', async t => {
  const f = await fixture(t);
  const build = f.activate(candidate(f.root, 'a'));
  const worker = f.acp('coding');
  await worker.initialize();
  const { sessionId } = (await worker.session('crash-original')).result;
  worker.send({ jsonrpc: '2.0', id: 20, method: 'session/prompt', params: {
    sessionId, prompt: [{ type: 'text', text: 'interrupted' }],
  } });
  await until(() => f.receipts.length, 'external receipt before terminal response');
  const [live] = f.recover();
  const checkpoint = join(f.state, 'checkpoints', `${live.run}.json`);
  const saved = readFileSync(checkpoint, 'utf8');
  assert.equal(lstatSync(checkpoint).mode & 0o777, 0o600);
  assert.equal(lstatSync(dirname(checkpoint)).mode & 0o777, 0o700);
  assert.equal(JSON.parse(saved).pid, worker.child.pid);
  assert.deepEqual(JSON.parse(saved).route, { provider: 'claude', account: 'fake', model: 'claude-haiku-example', effort: 'low' });
  for (const privateInput of [fixtureToken, sessionId, 'fixture-session-interrupted', '"interrupted"']) {
    assert.equal(saved.includes(privateInput), false);
  }
  worker.child.kill('SIGKILL');
  const crash = await worker.closed;
  assert.equal(crash.signal, 'SIGKILL');
  assert.ok(crash.lines.map(JSON.parse).every(frame => frame.id !== 20));
  const [interrupted] = f.recover();
  assert.deepEqual({ ...interrupted, nextAction: undefined }, { ...live, state: 'interrupted', nextAction: undefined });
  assert.match(interrupted.nextAction, /Review the host result, tool receipts, original worktree/);
  assert.match(interrupted.nextAction, /fresh ACP session/);
  assert.equal(f.logs().length, 0);
  assert.deepEqual(f.recover(live.run), interrupted);
  assert.deepEqual(f.recover(live.run), interrupted);
  const parallel = await Promise.all([
    f.start(f.cli, ['recover', live.run, '--json']).closed,
    f.start(f.cli, ['recover', live.run, '--json']).closed,
  ]);
  for (const result of parallel) {
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.lines.join('\n')), interrupted);
  }
  assert.equal(readFileSync(checkpoint, 'utf8'), saved);
  assert.deepEqual(f.receipts, [{ connection: 'crash-original', turn: 'interrupted' }]);
  assert.deepEqual(f.starts().map(start => start.turn), ['interrupted']);
  f.release('interrupted');

  // Kill the fixture worker at the real post-persistence cleanup boundary.
  const stop = join(f.root, 'stop-before-ack.mjs');
  writeFileSync(stop, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const remove = fs.rmSync;
    fs.rmSync = (path, ...args) => {
      if (/checkpoints\\/r_[a-z0-9-]+\\.json$/.test(path)) process.kill(process.pid, 'SIGKILL');
      return remove(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  const unacknowledged = f.start(f.shim, stream, { NODE_OPTIONS: `--import=${stop}` });
  unacknowledged.send({ type: 'user', message: { role: 'user', content: 'unacknowledged' } });
  const result = await unacknowledged.closed;
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  assert.ok(result.lines.map(JSON.parse).every(frame => frame.type !== 'result'));
  const [terminal] = f.logs();
  assert.equal(terminal.build, build);
  assert.ok(existsSync(join(f.state, 'checkpoints', `${terminal.run}.json`)));
  assert.ok(existsSync(join(f.state, 'active', `${terminal.run}.json`)));
  const final = f.recover(terminal.run);
  assert.equal(final.state, 'terminal');
  assert.equal(final.outcome, 'ok');
  assert.match(final.nextAction, /Reconcile the recorded result with the host history/);
  assert.deepEqual(f.recover(), [interrupted]);
  assert.equal(f.recover('r_unknown').state, 'unknown');
  assert.throws(() => f.output('recover', '../runs.jsonl', '--json'), /Invalid run ID/);
  assert.deepEqual(f.starts().map(start => start.turn), ['interrupted', 'unacknowledged']);
});

test('a failed or repeated activation preserves the selected build and shared state', async t => {
  const f = await fixture(t);
  const source = candidate(f.root, 'a');
  const build = f.activate(source);
  const olderLog = join(f.state, 'runs.jsonl');
  mkdirSync(f.state, { recursive: true, mode: 0o700 });
  writeFileSync(olderLog, JSON.stringify({
    run: 'r_legacy', class: 'coding', platform: 'multica',
    started: '2025-01-01T00:00:00.000Z', ended: '2025-01-01T00:00:01.000Z', outcome: 'ok', attempts: [],
  }) + '\n', { mode: 0o644 });
  assert.equal(f.recover('r_legacy').state, 'terminal');
  assert.equal(f.recover('r_legacy').build, undefined);
  assert.equal(lstatSync(olderLog).mode & 0o777, 0o644);
  const prior = await f.shimTurn('saved');
  const [savedRun] = f.logs();
  const timeline = join(f.state, 'timelines', `${savedRun.run}.jsonl`);
  const sessions = join(f.state, 'sessions.json');
  const history = [readFileSync(timeline, 'utf8'), readFileSync(sessions, 'utf8')];
  const pointer = join(f.prefix, 'current');
  const inode = lstatSync(pointer).ino;
  const worker = f.start(f.cli, ['run', 'coding', '--', 'failed-activation-held']);
  await until(() => f.starts().find(entry => entry.turn === 'failed-activation-held'), 'held job on A');
  const incomplete = candidate(f.root, 'incomplete');
  rmSync(join(incomplete, 'dist', 'acp.js'));
  const failed = f.activateRaw(incomplete);
  assert.equal(failed.status, 1, failed.error?.message ?? failed.stderr);
  assert.match(failed.stderr, /Release probe failed/);
  assert.equal(readlinkSync(pointer), `releases/${build}`);
  assert.equal(f.output('run', 'coding', '--', 'after-failure').trim(), 'done-after-failure');
  assert.equal(f.logs()[0].build, build);
  f.release('failed-activation-held');
  const held = await worker.closed;
  assert.equal(held.code, 0, held.stderr);
  assert.deepEqual(held.lines, ['done-failed-activation-held']);
  assert.equal(f.activate(source), build);
  assert.equal(lstatSync(pointer).ino, inode);
  assert.deepEqual([readFileSync(timeline, 'utf8'), readFileSync(sessions, 'utf8')], history);
  assert.deepEqual(f.logs().find(run => run.run === savedRun.run), savedRun);
  assert.equal((await f.shimTurn('resumed', prior.session_id)).session_id, prior.session_id);
  const next = f.activate(candidate(f.root, 'b'));
  assert.notEqual(next, build);
  assert.equal(f.activate(join(f.prefix, 'releases', build)), build);
  assert.equal(f.output('run', 'coding', '--', 'rollback').trim(), 'done-rollback');
  assert.equal(f.logs()[0].build, build);
});

test('activation refuses redirected install paths and leaves the current release usable', async t => {
  const f = await fixture(t);
  const source = candidate(f.root, 'a');
  const build = f.activate(source);
  const redirect = join(f.root, 'redirect');
  symlinkSync(f.prefix, redirect);
  const attempted = f.activateRaw(source, join(redirect, 'nested'));
  assert.equal(attempted.status, 1);
  assert.match(attempted.stderr, /Unsafe install path/);
  assert.equal(existsSync(join(f.prefix, 'nested')), false);
  symlinkSync(f.root, join(f.prefix, 'activation.lock'));
  const locked = f.activateRaw(source);
  assert.equal(locked.status, 1);
  assert.match(locked.stderr, /Refusing a redirected activation lock/);
  assert.equal(readlinkSync(join(f.prefix, 'current')), `releases/${build}`);
  assert.equal(f.output('run', 'coding', '--', 'after-refusal').trim(), 'done-after-refusal');
});

test('concurrent publishers install complete releases through one stable launcher', async t => {
  const f = await fixture(t);
  const publish = label => f.start(process.execPath, [
    installer, '--from', candidate(f.root, label), '--prefix', f.prefix,
  ]).closed;
  const results = await Promise.all([publish('a'), publish('b')]);
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  const builds = results.map(result => result.lines[0]);
  assert.equal(new Set(builds).size, 2);
  assert.deepEqual(readdirSync(join(f.prefix, 'releases')).sort(), builds.sort());
  const selected = readlinkSync(join(f.prefix, 'current')).slice('releases/'.length);
  assert.ok(builds.includes(selected));
  assert.equal(f.output('run', 'coding', '--', 'after-concurrent-update').trim(), 'done-after-concurrent-update');
  assert.equal(f.logs()[0].build, selected);
});

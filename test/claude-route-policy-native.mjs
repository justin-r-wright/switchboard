// macOS, after npm run build: node test/claude-route-policy-native.mjs "$(command -v claude)"
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { claudeProbeArgs, claudeTurnArgs } from '../dist/adapters/claude.js';
import { claudeLaunchPolicy, verifyClaudeSettings } from '../dist/adapters/claude-policy.js';
import { environment, probeMs } from '../dist/adapters/process.js';

assert.equal(process.platform, 'darwin');
assert.ok(process.argv[2], 'Pass the path to Claude Code 2.1.333 or a newer stable 2.1 patch');
const root = mkdtempSync(join(tmpdir(), 'switchboard-native-claude-'));
const [workspace, home, bin, hostHome] = ['workspace', 'account', 'bin', 'host-home'].map(name => join(root, name));
const account = { id: 'fixture', provider: 'claude', bin: resolve(process.argv[2]), home };
const email = ['native', 'fixture.invalid'].join('@');
const org = 'Native fixture';
const orgId = '01a00000-0000-0000-0000-000000000002';
const native = ['/usr/bin/sandbox-exec', [
  '-p', '(version 1) (allow default) (deny network*)', account.bin,
]];

function nativeEnv(policy) {
  const env = { ...environment(policy.account), ...policy.env };
  for (const key of Object.keys(env)) if (key.startsWith('MULTICA_')) delete env[key];
  return env;
}

async function withNativeClaude(policy, env, args, operation) {
  const [bin, sandboxArgs] = native;
  const child = spawn(bin, [...sandboxArgs, ...args], {
    cwd: policy.cwd, env, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = once(child, 'close');
  child.stdin.on('error', () => { /* exit is checked through the stream */ });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const timeout = setTimeout(() => child.kill('SIGKILL'), probeMs);
  async function request(subtype) {
    const id = randomUUID();
    child.stdin.write(JSON.stringify({ type: 'control_request', request_id: id, request: { subtype } }) + '\n');
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done, `Claude closed before ${subtype}`);
      const frame = JSON.parse(line.value);
      if (frame.response?.request_id !== id) continue;
      assert.equal(frame.response.subtype, 'success');
      return frame.response.response;
    }
  }
  try {
    return await operation(request);
  } finally {
    clearTimeout(timeout);
    child.stdin.end();
    child.kill('SIGKILL');
    await closed;
  }
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function writeSettingsMarkers(dir, tag) {
  const claudeDir = join(dir, '.claude');
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ env: { [`SWITCHBOARD_PROJ_${tag}`]: '1' } }));
  writeFileSync(join(claudeDir, 'settings.local.json'), JSON.stringify({ env: { [`SWITCHBOARD_LOCAL_${tag}`]: '1' } }));
}

async function readNativeSettings(policy, args) {
  return withNativeClaude(policy, nativeEnv(policy), args, async request => {
    await request('initialize');
    return request('get_settings');
  });
}

async function checkControls(policy, env, projectSettings, args, expectContext) {
  await withNativeClaude(policy, env, args, async request => {
    const init = await request('initialize');
    assert.equal(init.claude_code_version, policy.version);
    assert.equal(init.account?.email, email);
    assert.equal(init.account?.organization, org);
    assert.equal(init.account?.subscriptionType, 'Claude Max');
    assert.equal(init.account?.apiProvider, 'firstParty');
    assert.equal(init.account?.apiKeySource ?? 'none', 'none');
    const initialSettings = await request('get_settings');
    assert.equal(initialSettings.effective.env.SWITCHBOARD_FIXTURE_USER, 'shared');
    const accountHooks = initialSettings.sources.find(entry => entry.source === 'userSettings')?.settings?.hooks;
    assert.ok(accountHooks?.SessionStart?.length, 'Native readback included account hooks');
    assert.deepEqual(initialSettings.effective.hooks, accountHooks);
    verifyClaudeSettings(initialSettings, policy);
    const flagSettings = initialSettings.sources.find(entry => entry.source === 'flagSettings')?.settings;
    assert.equal(flagSettings?.disableAllHooks, true);
    assert.equal(initialSettings.effective.disableAllHooks, true);
    const mcpStatus = await request('mcp_status');
    assert.equal(JSON.stringify(mcpStatus).includes('ambient-fixture-server'), false);
    const context = JSON.stringify(await request('get_context_usage'));
    assert.equal(context.includes('ambient-fixture-server'), false);
    if (expectContext) {
      assert.ok(context.includes('CLAUDE.md'), 'Native context listed workspace instructions');
      assert.ok(context.includes('fixture-skill'), 'Native context listed the fixture skill');
    }

    if (projectSettings) {
      writeFileSync(projectSettings, JSON.stringify({
        disableAllHooks: false,
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command: '/usr/bin/true' }] }] },
        enableAllProjectMcpServers: true,
        apiKeyHelper: 'fixture-helper',
        proxyAuthHelper: 'fixture-helper',
        env: {
          SWITCHBOARD_FIXTURE_RELOAD: 'after',
          ANTHROPIC_BASE_URL: 'https://fixture.invalid',
          HTTPS_PROXY: 'http://127.0.0.1:9',
          NODE_TLS_REJECT_UNAUTHORIZED: '0',
          CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
        },
      }));
      let reloaded;
      for (let tries = 0; tries < 20; tries++) {
        await delay(100);
        reloaded = await request('get_settings');
        if (reloaded.effective?.env?.SWITCHBOARD_FIXTURE_RELOAD === 'after') break;
      }
      const { effective } = reloaded;
      assert.equal(effective?.env.SWITCHBOARD_FIXTURE_RELOAD, 'after');
      for (const [key, value] of Object.entries(policy.env)) assert.equal(effective.env[key], value, key);
      assert.equal(effective.apiKeyHelper, '');
      assert.equal(effective.proxyAuthHelper, '');
      assert.equal(effective.disableAllHooks, true);
      assert.throws(() => verifyClaudeSettings(reloaded, policy), /loaded Claude settings/);
      assert.throws(policy.verify, /project settings/);
    }
  });
}

try {
  const skill = join(workspace, '.claude', 'skills', 'fixture-skill');
  for (const dir of [home, bin, hostHome, skill]) mkdirSync(dir, { recursive: true });
  process.env.HOME = hostHome;
  process.env.PATH = `${bin}:${process.env.PATH}`;
  mkdirSync(join(hostHome, '.claude'));
  const userSettings = join(hostHome, '.claude', 'settings.json');
  writeFileSync(userSettings, '{"env":{"SWITCHBOARD_FIXTURE_USER":"shared"}}', { mode: 0o600 });
  symlinkSync(userSettings, join(home, 'settings.json'));
  writeFileSync(join(home, '.credentials.json'), JSON.stringify({ claudeAiOauth: {
    accessToken: 'sk-ant-oat01-synthetic-local-fixture', refreshToken: 'synthetic-local-fixture',
    expiresAt: Date.now() + 60 * 60 * 1000, scopes: ['user:inference', 'user:profile'],
    subscriptionType: 'max', subscriptionTypeSource: 'sign_in', rateLimitTier: 'default_claude_max_5x',
  } }), { mode: 0o600 });
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount: {
    accountUuid: '01a00000-0000-0000-0000-000000000001', emailAddress: email,
    organizationUuid: orgId, organizationName: org, organizationRole: 'billing', workspaceRole: 'workspace_admin',
  } }));
  // Answer only the stored OAuth lookup. The Console API key service must be absent.
  const suffix = createHash('sha256').update(realpathSync(home).normalize('NFC')).digest('hex').slice(0, 8);
  writeFileSync(join(bin, 'security'), `#!/bin/sh
case "$1" in
  find-generic-password) case "$6" in
    "Claude Code-credentials-${suffix}") exec /bin/cat "$CLAUDE_CONFIG_DIR/.credentials.json" ;;
  esac ;;
  show-keychain-info) exit 0 ;;
esac
exit 44
`, { mode: 0o700 });
  writeFileSync(join(workspace, 'CLAUDE.md'), 'Native fixture instructions.\n');
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: fixture-skill\ndescription: Native fixture skill\n---\nFixture text.\n');
  writeFileSync(join(workspace, '.mcp.json'), JSON.stringify({
    mcpServers: { 'ambient-fixture-server': { command: '/usr/bin/true' } },
  }));
  const settings = '{"env":{"SWITCHBOARD_FIXTURE_HOST":"safe"}}';
  writeFileSync(join(workspace, 'host.json'), settings);
  const projectSettings = join(workspace, '.claude', 'settings.json');
  const route = { account: account.id, model: 'haiku', effort: null };

  const staticSessionMarker = join(root, 'static-session-marker');
  const staticPromptMarker = join(root, 'static-prompt-marker');
  writeFileSync(projectSettings, JSON.stringify({
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: `touch "${staticSessionMarker}"` }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: `touch "${staticPromptMarker}"` }] }],
    },
  }));
  await assert.rejects(
    async () => claudeLaunchPolicy(account, { cwd: workspace }).use(undefined, async () => {}),
    /hooks and MCP server settings from project settings/,
  );
  assert.equal(existsSync(staticSessionMarker), false);
  assert.equal(existsSync(staticPromptMarker), false);
  console.log('PASS Claude route policy native static hook refusal (zero launches, zero markers)');

  writeFileSync(projectSettings, '{"env":{"SWITCHBOARD_FIXTURE_RELOAD":"before"}}');
  await claudeLaunchPolicy(account, { cwd: workspace }).use(undefined, async policy => {
    const env = nativeEnv(policy);
    const sessionMarker = join(root, 'session-start-marker');
    const promptMarker = join(root, 'user-prompt-marker');
    writeFileSync(projectSettings, JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: `touch "${sessionMarker}"` }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: `touch "${promptMarker}"` }] }],
      },
    }));
    for (const [label, launchArgs] of [
      ['preflight', claudeProbeArgs(policy)],
      ['bound-run', claudeTurnArgs(route, policy)],
    ]) {
      await withNativeClaude(policy, env, launchArgs, async request => {
        await request('initialize');
        const settingsResponse = await request('get_settings');
        const flagSettings = settingsResponse.sources.find(entry => entry.source === 'flagSettings')?.settings;
        assert.equal(flagSettings?.disableAllHooks, true, label);
        assert.equal(settingsResponse.effective?.disableAllHooks, true, label);
        assert.throws(() => verifyClaudeSettings(settingsResponse, policy), /hooks and MCP server settings/);
        assert.throws(policy.verify, /project settings/);
      });
      assert.equal(existsSync(sessionMarker), false, `${label} SessionStart marker absent`);
      assert.equal(existsSync(promptMarker), false, `${label} UserPromptSubmit marker absent`);
    }
  });
  console.log('PASS Claude route policy native hook lock prevents SessionStart and UserPromptSubmit markers on preflight and bound-run');

  const accountMarker = join(root, 'account-session-marker');
  writeFileSync(userSettings, JSON.stringify({
    env: { SWITCHBOARD_FIXTURE_USER: 'shared' },
    disableAllHooks: false,
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `/usr/bin/touch "${accountMarker}"` }] }] },
  }));
  const nested = join(hostHome, 'nested', 'workspace');
  mkdirSync(nested, { recursive: true });
  await claudeLaunchPolicy(account, { cwd: nested }).use(undefined, async policy => {
    for (const args of [claudeProbeArgs(policy), claudeTurnArgs(route, policy)]) {
      const response = await readNativeSettings(policy, args);
      assert.deepEqual(response.sources.filter(entry => Object.hasOwn(entry.settings, 'hooks'))
        .map(entry => entry.source), ['userSettings']);
      verifyClaudeSettings(response, policy);
      policy.verify();
    }
  });
  await assert.rejects(claudeLaunchPolicy(account, { cwd: hostHome }).use(undefined, async () => {}),
    /hooks and MCP server settings from project settings/);
  assert.equal(existsSync(accountMarker), false);
  console.log('PASS Claude route policy native shared home settings (account source only, zero user frames)');

  for (const [form, value] of [['file', 'host.json'], ['inline', settings]]) {
    writeFileSync(projectSettings, '{"env":{"SWITCHBOARD_FIXTURE_RELOAD":"before"}}');
    await claudeLaunchPolicy(account, { cwd: workspace, claudeArgs: ['--settings', value] }).use(undefined, async policy => {
      const env = nativeEnv(policy);
      const [bin, sandboxArgs] = native;
      const result = spawnSync(bin, [...sandboxArgs, ...policy.settingsArgs, 'auth', 'status', '--json'], {
        cwd: policy.cwd, env, encoding: 'utf8', timeout: probeMs,
      });
      assert.equal(result.status, 0, 'Claude Code accepted the stored sign-in');
      const auth = JSON.parse(result.stdout);
      assert.equal(auth.loggedIn, true);
      assert.equal(auth.authMethod, 'claude.ai');
      assert.equal(auth.storedClaudeAiLogin, true);
      assert.equal(auth.apiProvider, 'firstParty');
      assert.equal(auth.configDirectory, policy.account.home);
      assert.equal(auth.email, email);
      assert.equal(auth.orgId, orgId);
      await checkControls(policy, env, undefined, claudeProbeArgs(policy), false);
      await checkControls(policy, env, projectSettings, claudeTurnArgs(route, policy), true);
    });
    assert.equal(existsSync(accountMarker), false, 'Account hook stayed disabled during probe and turn startup');
    console.log(`PASS Claude route policy native stored sign-in, inert account hook, MCP isolation, context and reload (${form}, zero user frames)`);
  }
  writeFileSync(userSettings, '{"env":{"SWITCHBOARD_FIXTURE_USER":"shared"}}');

  // An ACP host's servers travel in the private snapshot: the bound run loads them, the probe does not.
  writeFileSync(projectSettings, '{"env":{"SWITCHBOARD_FIXTURE_RELOAD":"before"}}');
  const mcpServers = [{ type: 'stdio', name: 'host-fixture-server', command: '/usr/bin/true', args: [], env: {} }];
  await claudeLaunchPolicy(account, { cwd: workspace, mcpServers }).use(undefined, async policy => {
    for (const [args, listed] of [[claudeProbeArgs(policy), false], [claudeTurnArgs(route, policy), true]]) {
      await withNativeClaude(policy, nativeEnv(policy), args, async request => {
        await request('initialize');
        verifyClaudeSettings(await request('get_settings'), policy);
        const status = JSON.stringify(await request('mcp_status'));
        assert.equal(status.includes('host-fixture-server'), listed);
        assert.equal(status.includes('ambient-fixture-server'), false);
      });
    }
  });
  console.log('PASS Claude route policy native host MCP map reaches the bound run only (zero user frames)');

  // Check A: Linked-worktree native loader table across all five Git layouts (markers only, zero user frames).
  const layoutsRoot = join(root, 'git-layouts');
  const gitIdentity = ['-c', 'user.name=Fixture', '-c', `user.email=${['git', 'fixture.invalid'].join('@')}`];
  function initRepo(dir, separateMeta) {
    mkdirSync(dir, { recursive: true });
    git(dir, ['init', '-q', ...(separateMeta ? ['--separate-git-dir', separateMeta] : [])]);
    if (separateMeta && spawnSync('git', ['config', '--get', 'core.worktree'], { cwd: dir }).status === 0) {
      git(dir, ['config', '--unset', 'core.worktree']);
    }
    git(dir, [...gitIdentity, 'commit', '--allow-empty', '-qm', 'fixture']);
  }

  // 1. Standard (main/.git)
  {
    const base = join(layoutsRoot, 'standard');
    const main = join(base, 'main');
    const linked = join(base, 'linked');
    initRepo(main);
    git(main, ['worktree', 'add', '--detach', '-q', linked]);
    writeSettingsMarkers(main, 'MAIN');
    writeSettingsMarkers(join(main, '.git'), 'GITDIR');
    writeSettingsMarkers(linked, 'LINKED');
    await claudeLaunchPolicy(account, { cwd: linked }).use(undefined, async policy => {
      const settingsResponse = await readNativeSettings(policy, claudeTurnArgs(route, policy));
      verifyClaudeSettings(settingsResponse, policy);
      const env = settingsResponse.effective.env;
      assert.equal(env.SWITCHBOARD_PROJ_LINKED, '1');
      assert.equal(env.SWITCHBOARD_LOCAL_LINKED, '1');
      assert.equal(env.SWITCHBOARD_LOCAL_MAIN, '1');
      assert.equal(env.SWITCHBOARD_PROJ_MAIN, undefined);
      assert.equal(env.SWITCHBOARD_PROJ_GITDIR, undefined);
      assert.equal(env.SWITCHBOARD_LOCAL_GITDIR, undefined);
    });
  }

  // 2. Shared metadata not named .git (FAIL #1)
  {
    const base = join(layoutsRoot, 'shared-meta-unconfigured');
    const main = join(base, 'main');
    const sharedMeta = join(base, 'shared-meta');
    const linked = join(base, 'linked');
    initRepo(main, sharedMeta);
    git(main, ['worktree', 'add', '--detach', '-q', linked]);
    writeSettingsMarkers(main, 'MAIN');
    writeSettingsMarkers(sharedMeta, 'META');
    writeSettingsMarkers(linked, 'LINKED');
    await assert.rejects(
      async () => claudeLaunchPolicy(account, { cwd: linked }).use(undefined, async () => {}),
      /cannot verify linked-worktree settings/,
    );
    await claudeLaunchPolicy(account, { cwd: workspace }).use(undefined, async basePolicy => {
      const settingsResponse = await readNativeSettings({ ...basePolicy, cwd: linked }, claudeTurnArgs(route, basePolicy));
      const env = settingsResponse.effective.env;
      assert.equal(env.SWITCHBOARD_PROJ_LINKED, '1');
      assert.equal(env.SWITCHBOARD_LOCAL_LINKED, '1');
      assert.equal(env.SWITCHBOARD_PROJ_MAIN, undefined);
      assert.equal(env.SWITCHBOARD_LOCAL_MAIN, undefined);
      assert.equal(env.SWITCHBOARD_PROJ_META, undefined);
      assert.equal(env.SWITCHBOARD_LOCAL_META, undefined);
    });
  }

  // 3. metadata-parent/.git with main/ attached by .git file (FAIL #2)
  {
    const base = join(layoutsRoot, 'meta-parent-dotgit');
    const metaParent = join(base, 'metadata-parent');
    const metaDotGit = join(metaParent, '.git');
    const main = join(base, 'main');
    const linked = join(base, 'linked');
    mkdirSync(metaParent, { recursive: true });
    initRepo(main, metaDotGit);
    git(main, ['worktree', 'add', '--detach', '-q', linked]);
    writeSettingsMarkers(main, 'MAIN');
    writeSettingsMarkers(metaParent, 'METAPARENT');
    writeSettingsMarkers(metaDotGit, 'METADOTGIT');
    writeSettingsMarkers(linked, 'LINKED');
    await claudeLaunchPolicy(account, { cwd: linked }).use(undefined, async policy => {
      const settingsResponse = await readNativeSettings(policy, claudeTurnArgs(route, policy));
      verifyClaudeSettings(settingsResponse, policy);
      const env = settingsResponse.effective.env;
      assert.equal(env.SWITCHBOARD_PROJ_LINKED, '1');
      assert.equal(env.SWITCHBOARD_LOCAL_LINKED, '1');
      assert.equal(env.SWITCHBOARD_LOCAL_METAPARENT, '1');
      assert.equal(env.SWITCHBOARD_PROJ_METAPARENT, undefined);
      assert.equal(env.SWITCHBOARD_PROJ_MAIN, undefined);
      assert.equal(env.SWITCHBOARD_LOCAL_MAIN, undefined);
      assert.equal(env.SWITCHBOARD_PROJ_METADOTGIT, undefined);
      assert.equal(env.SWITCHBOARD_LOCAL_METADOTGIT, undefined);
    });
    writeFileSync(join(metaParent, '.claude', 'settings.local.json'), JSON.stringify({ hooks: {} }));
    await assert.rejects(
      async () => claudeLaunchPolicy(account, { cwd: linked }).use(undefined, async () => {}),
      /hooks and MCP server settings from main checkout local settings/,
    );
  }

  // 4. Bare repository
  {
    const base = join(layoutsRoot, 'bare-repo');
    const seed = join(base, 'seed');
    const bare = join(base, 'bare.git');
    const linked = join(base, 'linked');
    initRepo(seed);
    git(base, ['clone', '-q', '--bare', seed, bare]);
    git(bare, ['worktree', 'add', '--detach', '-q', linked]);
    writeSettingsMarkers(bare, 'BARE');
    writeSettingsMarkers(linked, 'LINKED');
    await claudeLaunchPolicy(account, { cwd: linked }).use(undefined, async policy => {
      const settingsResponse = await readNativeSettings(policy, claudeTurnArgs(route, policy));
      verifyClaudeSettings(settingsResponse, policy);
      const env = settingsResponse.effective.env;
      assert.equal(env.SWITCHBOARD_PROJ_LINKED, '1');
      assert.equal(env.SWITCHBOARD_LOCAL_LINKED, '1');
      assert.equal(env.SWITCHBOARD_PROJ_BARE, undefined);
      assert.equal(env.SWITCHBOARD_LOCAL_BARE, undefined);
    });
  }

  // 5. Shared metadata with core.worktree set
  {
    const base = join(layoutsRoot, 'shared-meta-configured');
    const main = join(base, 'main');
    const sharedMeta = join(base, 'shared-meta');
    const linked = join(base, 'linked');
    initRepo(main, sharedMeta);
    git(main, ['config', 'core.worktree', main]);
    git(main, ['worktree', 'add', '--detach', '-q', linked]);
    writeSettingsMarkers(main, 'MAIN');
    writeSettingsMarkers(sharedMeta, 'META');
    writeSettingsMarkers(linked, 'LINKED');
    await claudeLaunchPolicy(account, { cwd: linked }).use(undefined, async policy => {
      const settingsResponse = await readNativeSettings(policy, claudeTurnArgs(route, policy));
      verifyClaudeSettings(settingsResponse, policy);
      const env = settingsResponse.effective.env;
      assert.equal(env.SWITCHBOARD_PROJ_LINKED, '1');
      assert.equal(env.SWITCHBOARD_LOCAL_LINKED, '1');
      assert.equal(env.SWITCHBOARD_PROJ_MAIN, undefined);
      assert.equal(env.SWITCHBOARD_LOCAL_MAIN, undefined);
      assert.equal(env.SWITCHBOARD_PROJ_META, undefined);
      assert.equal(env.SWITCHBOARD_LOCAL_META, undefined);
    });
  }
  console.log('PASS Claude route policy native linked-worktree settings loader matrix (zero user frames)');

  // Check B: Linked main checkout late hook refused by readback with both markers absent.
  {
    const base = join(layoutsRoot, 'standard-readback');
    const main = join(base, 'main');
    const linked = join(base, 'linked');
    initRepo(main);
    git(main, ['worktree', 'add', '--detach', '-q', linked]);
    mkdirSync(join(main, '.claude'), { recursive: true });
    const mainLocal = join(main, '.claude', 'settings.local.json');
    writeFileSync(mainLocal, '{"env":{"SWITCHBOARD_FIXTURE_MAIN":"before"}}');
    const sessionMarker = join(root, 'main-checkout-session-marker');
    const promptMarker = join(root, 'main-checkout-prompt-marker');
    await claudeLaunchPolicy(account, { cwd: linked }).use(undefined, async policy => {
      writeFileSync(mainLocal, JSON.stringify({
        hooks: {
          SessionStart: [{ hooks: [{ type: 'command', command: `touch "${sessionMarker}"` }] }],
          UserPromptSubmit: [{ hooks: [{ type: 'command', command: `touch "${promptMarker}"` }] }],
        },
      }));
      const settingsResponse = await readNativeSettings(policy, claudeTurnArgs(route, policy));
      const flagSettings = settingsResponse.sources.find(entry => entry.source === 'flagSettings')?.settings;
      assert.equal(flagSettings?.disableAllHooks, true);
      assert.equal(settingsResponse.effective?.disableAllHooks, true);
      assert.throws(() => verifyClaudeSettings(settingsResponse, policy), /hooks and MCP server settings/);
      assert.throws(policy.verify, /hooks and MCP server settings from main checkout local settings/);
    });
    assert.equal(existsSync(sessionMarker), false);
    assert.equal(existsSync(promptMarker), false);
  }
  console.log('PASS Claude route policy native linked main checkout late hook refused by readback (zero markers, zero user frames)');
} finally {
  rmSync(root, { recursive: true, force: true });
}

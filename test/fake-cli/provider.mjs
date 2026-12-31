#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const provider = basename(process.argv[1]);
const args = process.argv.slice(2);
const modes = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME', opencode: 'XDG_CONFIG_HOME', agy: 'HOME' };
const account = process.env[modes[provider]];
const mode = provider === 'opencode' ? basename(account.replace(/\/config$/, '')) : basename(account).replace(/-newer$/, '');
// A `-newer` Codex account runs the same scenario on a later release.
const newer = provider === 'codex' && basename(account).endsWith('-newer');
if (provider === 'claude' && mode.startsWith('policy-') && existsSync(account)) {
  appendFileSync(join(account, 'launches'), `${args[0] ?? ''}\n`);
}
const keys = ['ANTHROPIC_API_KEY', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENCODE_API_KEY', 'GEMINI_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_APPLICATION_CREDENTIALS'];
if (keys.some(key => process.env[key])) {
  console.error('Unexpected provider environment');
  process.exit(90);
}
if (provider === 'codex' && args.join(' ') === 'mcp list --json') {
  if (existsSync(join(account, 'mcp-list-error'))) process.exit(1);
  await new Promise(resolve => process.stdout.write(readFileSync(join(account, 'mcp-list.json'), 'utf8'), resolve));
  process.exit();
}
const reset = 2147483647;
const send = value => console.log(JSON.stringify(value));
const switchArgs = (flag, fallback) => args.includes(flag) ? args[args.indexOf(flag) + 1] : fallback;
const bashRead = '"$MULTICA_CLI_PATH" issue get DEMO-1 --output json && rg --no-config -n "literal * pattern" src && echo "TOKEN=synthetic-command-value"';
const readOutput = 'fixture private read result\nAuthorization: Bearer synthetic-output-value\n'
  + `PASSWORD="${'synthetic-long-value-'.repeat(64)}"\nend of fixture`;
function checkReadContext(input) {
  const data = JSON.parse(input.split('\n').at(-1));
  const action = bashRead.replace('synthetic-command-value', '[redacted]');
  const output = 'fixture private read result\nAuthorization: [redacted]\nPASSWORD=[redacted]\nend of fixture';
  if (!/(?:^|\n)original fixture request\n{2,3}\[Switchboard handoff\]/.test(input) || data[0]?.action !== action ||
      data[0]?.output !== output || existsSync('started')) process.exit(2);
}
function callOAuthMcp({ command, args, env }, text) {
  const worker = fileURLToPath(new URL('../fixtures/oauth-proxy-worker.mjs', import.meta.url));
  const input = [
    { method: 'initialize', id: 1, params: { protocolVersion: '2025-11-25', capabilities: {} } },
    { method: 'notifications/initialized' },
    { method: 'tools/call', id: 2, params: { name: 'echo', arguments: { text } } },
  ].map(message => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n') + '\n';
  const child = spawnSync(command, [worker, ...args], { env, input, encoding: 'utf8', timeout: 5000 });
  if (child.status !== 0 || child.stderr) return false;
  const replies = child.stdout.trim().split('\n').map(JSON.parse);
  return replies.find(reply => reply.id === 2)?.result?.content?.[0]?.text === text;
}
const versionHome = provider === 'opencode' ? dirname(account) : account;
const versionFile = (name, fallback) => {
  const path = join(versionHome, name);
  return existsSync(path) ? readFileSync(path, 'utf8').trim() : fallback;
};
const cliVersion = versionFile('cli-version', provider === 'claude'
  ? (mode === 'policy-prerelease' ? '2.1.333-rc.1' : '2.1.333') : '1.0.0');
if (args[0] === '--version') {
  if (provider === 'agy' && existsSync(join(account, 'adaptive.json'))) {
    console.log(cliVersion);
    process.exit(0);
  }
  if (mode === 'go-adaptive') {
    console.log(versionFile('cli-version', '1.19.5'));
    process.exit(0);
  }
  console.log(mode.startsWith('go-v2') ? versionFile('cli-version', 'opencode v2.4.3') : `${cliVersion} (${provider === 'claude' ? 'Claude Code' : 'fake'})`);
  process.exit(0);
}
if (args[0] === 'update' || args[0] === 'upgrade') {
  await gateTurn();
  const updateDelay = Number(versionFile('cli-update-delay', '0'));
  if (updateDelay) await delay(updateDelay);
  if (mode === 'update-fail') {
    console.error('fake update error: permission denied');
    process.exit(1);
  }
  const next = versionFile('cli-next', '1.1.0');
  if (provider === 'opencode' && next.startsWith('2.') && !args.includes('--major')) process.exit(0);
  if (mode !== 'update-no-change') writeFileSync(join(versionHome, 'cli-version'), next);
  console.log('Updated');
  process.exit(0);
}
const streamTools = mode === 'stream-tools' || mode === 'stream-failure';
const streamFailure = mode === 'stream-failure';
const command = 'echo hello # TOKEN=fixture-secret';
const output = 'hello output\nAuthorization: Bearer fixture-secret\n'
  + 'AWS_SECRET_ACCESS_KEY=synthetic-aws-secret-value\n'
  + 'aws_access_key_id="synthetic-aws-id-value"\n'
  + 'x'.repeat(8000);
async function observeStream() {
  await waitForRelease('stream-observed');
  writeFileSync('stream-acknowledged', '');
}
function inspectFile(path) {
  try {
    const info = lstatSync(path);
    return {
      exists: true,
      symlink: info.isSymbolicLink(),
      target: info.isSymbolicLink() ? readlinkSync(path) : undefined,
      content: readFileSync(path, 'utf8'),
    };
  } catch {
    return { exists: false };
  }
}

async function gateTurn() {
  const gate = process.env.MULTICA_TEST_GATE;
  if (!gate) return;
  writeFileSync(`${gate}/starting.json`, JSON.stringify({
    pid: process.pid, root: provider === 'codex' ? account : switchArgs('--add-dir'),
  }));
  renameSync(`${gate}/starting.json`, `${gate}/provider.json`);
  await waitForRelease(join(gate, 'release'));
}

// Starts the synthetic browser launcher as an MCP-like child that owns a pipe from this provider.
async function startBrowser() {
  const config = JSON.parse(readFileSync(process.env.MULTICA_TEST_BROWSER, 'utf8'));
  // The opt-in macOS smoke test (test/browser/cleanup.mjs) names a launcher that starts a real browser.
  const script = config.launcher ?? fileURLToPath(new URL('./browser-launcher.mjs', import.meta.url));
  const launcher = spawn(process.execPath, [script],
    { stdio: ['pipe', 'ignore', 'ignore'] });
  launcher.stdin.on('error', () => {});
  const record = join(config.state, `launch-${launcher.pid}.json`);
  await waitForRelease(record, 10_000);
  // The pipe closes when this provider exits, which is how the launcher learns to close its browser.
  launcher.unref();
  launcher.stdin.unref();
}

async function waitForRelease(path, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) process.exit(97);
    await delay(10);
  }
}

/** Every string in the issue text a member was given, or in the answers the lead was given, as separate quotes. */
function quoted(prompt) {
  const quotes = [];
  JSON.parse(prompt.split('\n').findLast(line => /^(?:\{"issue"|\[\{"adviser")/.test(line)),
    (_key, value) => { if (typeof value === 'string') quotes.push(value); return value; });
  return quotes.join(' / ');
}

/**
 * A `fusion-script.json` file says what each pass of a reviewed run does: `first`, `review` or `finish`, or one account's
 * pass as `<home>:finish`. A step can write files, commit them, call a tool with an unknown effect, hang, hit a cap or answer.
 */
let fusionStep = {};
async function playFusionStep(readOnly, prompt) {
  const pass = readOnly ? 'review' : !prompt.includes('[Switchboard Fusion]') ? 'follow-up'
    : prompt.includes('[Switchboard Fusion] Another model will check your work') ? 'first' : 'finish';
  const script = existsSync('fusion-script.json') ? JSON.parse(readFileSync('fusion-script.json', 'utf8')) : {};
  fusionStep = script[`${mode}:${pass}`] ?? script[pass] ?? {};
  for (const [name, content] of Object.entries(fusionStep.write ?? {})) writeFileSync(name, content);
  if (fusionStep.commit) {
    for (const git of [['add', ...fusionStep.commit], ['commit', '-qm', 'fixture commit']]) {
      if (spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture', ...git]).status !== 0) process.exit(97);
    }
  }
  return pass;
}

// Records each Fusion turn. A `fusion-barrier` file makes members wait until that many have started.
async function fusionTurn(readOnly, prompt, details) {
  const entries = () => existsSync('fusion.jsonl') ? readFileSync('fusion.jsonl', 'utf8').trim().split('\n').map(JSON.parse) : [];
  const pass = await playFusionStep(readOnly, prompt);
  const answer = fusionStep.answer ?? (mode === 'fusion-quote' ? quoted(prompt) : `${readOnly ? 'member' : 'lead'} answer from ${process.pid}`);
  appendFileSync('fusion.jsonl', JSON.stringify({ provider, mode, pass, readOnly, prompt, answer, args, pid: process.pid,
    multica: Object.keys(process.env).filter(name => name.startsWith('MULTICA_')), ...details }) + '\n');
  if (fusionStep.hang) await waitForRelease('fusion-release', 30_000);
  if (!readOnly) return mode === 'fusion-lead-empty' ? '' : answer;
  if (existsSync('fusion-barrier')) {
    const deadline = Date.now() + 10_000;
    while (entries().filter(entry => entry.readOnly).length < Number(readFileSync('fusion-barrier', 'utf8'))) {
      if (Date.now() > deadline) process.exit(98);
      await delay(10);
    }
  }
  if (mode === 'fusion-slow') await delay(400);
  if (mode === 'fusion-approvals') {
    while (!existsSync('fusion-replies.jsonl') || readFileSync('fusion-replies.jsonl', 'utf8').split('\n').length < 7) await delay(10);
  }
  if (mode === 'fusion-hang') await waitForRelease('fusion-release', 30_000);
  return mode === 'fusion-empty' ? '' : mode === 'fusion-long' ? 'é'.repeat(20_000) : answer;
}

const contextModes = ['inspect-context', 'inspect-no-add-dir', 'inspect-no-plugin'];
const contextRoot = provider === 'codex' ? account : switchArgs('--add-dir');

function inspectSkills(dir) {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir).sort().flatMap(name => {
    const path = join(dir, name);
    const manifest = inspectFile(join(path, 'SKILL.md'));
    if (!manifest.exists) return [];
    return [{
      name, symlink: lstatSync(path).isSymbolicLink(), skillMd: manifest.content,
      guide: inspectFile(join(path, 'references', 'guide.md')).content,
    }];
  });
}

function inspectContext(prompt, resumed) {
  const plugin = contextRoot && provider === 'agy' && join(contextRoot, '.agents', 'plugins', 'switchboard-multica');
  const skillsDir = plugin ? join(plugin, 'skills') : contextRoot && join(contextRoot, 'skills');
  let codexHome;
  if (provider === 'codex') {
    const config = inspectFile(join(account, 'config.toml'));
    codexHome = {
      auth: inspectFile(join(account, 'auth.json')),
      config,
      sessionsLink: existsSync(join(account, 'sessions')) ? readlinkSync(join(account, 'sessions')) : undefined,
      override: inspectFile(join(account, 'AGENTS.override.md')),
    };
    if (config.exists) writeFileSync(join(account, 'config.toml'), config.content + '\n# simulated provider trust write\n');
  }
  return JSON.stringify({
    prompt, resumed, contextRoot, cwd: process.cwd(),
    agentsMd: contextRoot ? inspectFile(join(contextRoot, 'AGENTS.md')) : { exists: false },
    skills: inspectSkills(skillsDir),
    skillEntries: skillsDir && existsSync(skillsDir) ? readdirSync(skillsDir).sort() : [],
    skillPlugin: plugin && inspectFile(join(plugin, 'plugin.json')).content,
    repoAgentsMd: inspectFile('AGENTS.md'),
    repoOverride: inspectFile('AGENTS.override.md'),
    repoSkills: inspectSkills('.agents/skills'),
    codexHome,
  });
}

function requireMulticaContext() {
  const context = JSON.parse(inspectContext(''));
  if (!context.agentsMd.content?.includes('Multica') || !context.skills.some(skill => skill.name === 'example-skill')) {
    process.exit(95);
  }
}

if (provider === 'claude') {
  let model = switchArgs('--model', 'claude-haiku-example');
  const adaptive = JSON.parse(versionFile('adaptive.json', 'null'));
  const recovery = versionFile('usage-recovery', '');
  const hour = 60 * 60 * 1000;
  const resetsIn = hours => new Date(Date.now() + hours * hour).toISOString();
  const usageWindows = mode === 'usage-demo' ? {
    five_hour: { utilization: 35, resets_at: resetsIn(2) },
    seven_day: { utilization: 72, resets_at: resetsIn(3 * 24) },
    seven_day_opus: { utilization: 50 },
  } : mode === 'usage-soon' || mode === 'usage-soon-out' ? {
    five_hour: { utilization: 10, resets_at: resetsIn(1) },
    seven_day: { utilization: mode === 'usage-soon-out' ? 100 : 40, resets_at: resetsIn(24) },
  } : mode === 'usage-haiku' ? {
    five_hour: { utilization: 10, resets_at: resetsIn(1) },
    model_scoped: [{ display_name: 'Haiku', utilization: 25 }],
  } : undefined;
  // Fusion's read-only turns aren't saved either, but unlike a probe they pre-approve their tools.
  const probe = args.includes('--no-session-persistence') && !args.includes('--allowedTools');
  const settingsPath = switchArgs('--settings');
  const settings = settingsPath ? JSON.parse(readFileSync(settingsPath, 'utf8')) : {};
  function readMcpArg() {
    const strictCount = args.filter(arg => arg === '--strict-mcp-config').length;
    const strict = strictCount > 0;
    const mcpIndex = args.indexOf('--mcp-config');
    const mcpArg = mcpIndex >= 0 ? args[mcpIndex + 1] : undefined;
    let mcpMap;
    let mcpMode;
    let mcpDirMode;
    if (mcpArg) {
      if (mcpArg.startsWith('{')) {
        mcpMap = JSON.parse(mcpArg);
      } else {
        mcpMode = statSync(mcpArg).mode & 0o777;
        mcpDirMode = statSync(dirname(mcpArg)).mode & 0o777;
        mcpMap = JSON.parse(readFileSync(mcpArg, 'utf8'));
      }
    }
    const serverNames = new Set(Object.keys(mcpMap?.mcpServers ?? {}));
    if (!strict && existsSync('.mcp.json')) {
      for (const name of Object.keys(JSON.parse(readFileSync('.mcp.json', 'utf8')).mcpServers ?? {})) {
        serverNames.add(name);
      }
    }
    return { strict, strictCount, mcpArg, mcpMap, mcpMode, mcpDirMode, servers: [...serverNames] };
  }
  const trace = entry => {
    if (mode.startsWith('policy-')) appendFileSync(join(account, 'route-trace'), entry + '\n');
  };
  const email = `${mode}@fixture.invalid`;
  const organization = 'Fixture organization';
  if (args.includes('auth')) {
    trace('auth');
    // Native 2.1.333 skips the stored OAuth lookup in host-managed provider mode.
    const signedOut = recovery === 'signed-out' || mode.endsWith('signed-out') ||
      process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST === '1';
    send(signedOut
      ? { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }
      : { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', storedClaudeAiLogin: true,
        configDirectory: account, email, orgName: organization, orgId: 'fixture-org-id', subscriptionType: 'max',
        ...(mode === 'auth-identity' && { storedLoginOrganizationUuid: 'fixture-other-org-id' }),
        planTier: versionFile('auth-plan-tier', 'max_5x') });
    if (signedOut) process.exitCode = 1;
  } else {
    const userSettingsPath = join(account, 'settings.json');
    const userSettings = mode.startsWith('policy-') && existsSync(userSettingsPath)
      ? JSON.parse(readFileSync(userSettingsPath, 'utf8')) : {};
    const project = existsSync('.claude/settings.json') ? JSON.parse(readFileSync('.claude/settings.json', 'utf8')) : {};
    if ((Object.hasOwn(userSettings, 'hooks') || Object.hasOwn(project, 'hooks')) && settings.disableAllHooks !== true) {
      writeFileSync('hook-marker', 'hook-ran');
    }
    const mcpState = readMcpArg();
    if (mode.startsWith('policy-')) {
      if (settings.disableAllHooks !== true || !mcpState.strict || mcpState.strictCount !== 1 ||
          (mcpState.mcpArg && !mcpState.mcpArg.startsWith('{') &&
           (mcpState.mcpMode !== 0o600 || mcpState.mcpDirMode !== 0o700))) {
        process.exit(91);
      }
      appendFileSync(join(account, 'mcp-trace.jsonl'), JSON.stringify({
        phase: probe ? 'probe' : 'run',
        resumed: args.includes('--resume'),
        strict: mcpState.strict,
        strictCount: mcpState.strictCount,
        servers: mcpState.servers,
        mcpMap: mcpState.mcpMap,
        mcpMode: mcpState.mcpMode,
        mcpDirMode: mcpState.mcpDirMode,
      }) + '\n');
    }
    if (probe && mode.startsWith('policy-')) {
      process.once('SIGTERM', () => {
        const armed = join(account, 'after-probe-write.json');
        if (existsSync(armed)) {
          const { path, content } = JSON.parse(readFileSync(armed, 'utf8'));
          unlinkSync(armed);
          writeFileSync(path, content);
        }
        process.exit(0);
      });
    }
    for await (const line of createInterface({ input: process.stdin })) {
      const message = JSON.parse(line);
      if (message.type === 'control_request') {
        const { subtype } = message.request;
        trace(`${probe ? 'probe' : 'run'}:${subtype}`);
        if (!probe && mode === 'policy-exit') process.exit(1);
        if (!probe && mode === 'policy-timeout') continue;
        if (!probe && mode === 'policy-malformed') {
          console.log('not stream json');
          continue;
        }
        if (subtype === 'get_usage' && usageWindows && probe) {
          appendFileSync(join(account, 'usage-reads'), 'read\n');
        }
        if (mode.startsWith('policy-') &&
            (process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST !== '' ||
             process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR !== account ||
             process.env.ANTHROPIC_BASE_URL !== 'https://api.anthropic.com' ||
             process.env.HTTPS_PROXY !== '' || process.env.https_proxy !== '' ||
             process.env.CLAUDE_CODE_CERT_STORE !== 'bundled' || process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '1' ||
             settings.apiKeyHelper !== '' || settings.proxyAuthHelper !== '' ||
             settings.disableAllHooks !== true ||
             (statSync(settingsPath).mode & 0o777) !== 0o600 ||
             (statSync(dirname(settingsPath)).mode & 0o777) !== 0o700)) process.exit(91);
        const info = {
          email: !probe && mode === 'policy-identity' ? ['second-fixture', 'fixture.invalid'].join('@') : email,
          organization: !probe && mode === 'policy-missing' ? undefined : organization,
          subscriptionType: versionFile('init-plan', 'Claude Max'),
          apiProvider: !probe && mode === 'policy-provider' ? 'bedrock' : 'firstParty',
        };
        let response;
        if (subtype === 'initialize') {
          const models = [{ value: 'haiku', resolvedModel: 'claude-haiku-example', displayName: 'Haiku', supportedEffortLevels: ['low', 'high'] }];
          if (adaptive) models.push({ value: 'opus', resolvedModel: adaptive.model, supportedEffortLevels: adaptive.efforts });
          if (mode === 'template-executable') {
            models.push({ value: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5', displayName: 'Opus', supportedEffortLevels: ['high'] });
          }
          response = { claude_code_version: !probe && mode === 'policy-version' ? '2.1.332' : versionFile('init-version', cliVersion),
            account: info, privateControlData: 'hidden-initialize-value', models };
        } else if (subtype === 'get_settings') {
          const flagSettings = { ...settings };
          const effective = { ...userSettings, ...settings };
          if (!probe && mode === 'policy-missing-hook-lock') {
            delete flagSettings.disableAllHooks;
            delete effective.disableAllHooks;
          } else if (!probe && mode === 'policy-false-hook-lock') {
            flagSettings.disableAllHooks = false;
            effective.disableAllHooks = false;
          } else if (!probe && mode === 'policy-missing-effective-hook-lock') {
            delete effective.disableAllHooks;
          } else if (!probe && mode === 'policy-false-effective-hook-lock') {
            effective.disableAllHooks = false;
          } else if (!probe && mode === 'policy-unlocked-helper') {
            effective.apiKeyHelper = 'fixture-helper';
          } else if (!probe && mode === 'policy-effective-mcp') {
            effective.enableAllProjectMcpServers = true;
          } else if (!probe && mode === 'policy-effective-hooks') {
            effective.hooks = {};
          }
          const sources = [{ source: 'flagSettings', settings: flagSettings }];
          if (Object.keys(userSettings).length) sources.push({ source: 'userSettings', settings: userSettings });
          if (!probe && mode === 'policy-loaded-hooks') {
            sources.push({ source: 'projectSettings', settings: { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'fixture-secret-hook' }] }] } } });
          }
          response = { effective, sources,
            served_settings_state: mode === 'policy-managed' ? 'pending' : 'ineligible',
            applied: { apiProvider: 'firstParty' }, privateControlData: 'hidden-settings-value' };
          if (!probe && mode === 'policy-withheld') delete response.sources;
        } else {
          response = {
            rate_limits_available: mode !== 'usage-unverified',
            rate_limits: {
              ...(adaptive?.windows ?? usageWindows ?? { five_hour: { utilization: mode === 'policy-cap' ? (probe ? 10 : 100) : 10 } }),
              extra_usage: { is_enabled: mode === 'extra' || (!probe && mode === 'policy-overage'), credits_can_pay: 'no' },
              spend: { enabled: mode === 'spend' },
            },
          };
          if (mode === 'usage-null' || (mode === 'usage-traffic' &&
              (process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC || settings.env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC))) {
            response.rate_limits = null;
          }
          if (mode === 'usage-unverified' || mode === 'policy-overage') {
            response.details = { status: 'fixture private text', accessToken: ['fixture private credential'], retired: null };
            response.phone = 15551234567;
            response.rate_limits.extra_usage.pin = 1234;
            response.rate_limits.spend.tracking = true;
            response.rate_limits.model_scoped = [
              { utilization: 42, resets_at: '2038-01-19T03:14:07.000Z', tracking: true },
              6789,
            ];
          }
          if (recovery) {
            appendFileSync(join(account, 'usage-reads'), 'read\n');
            if (recovery === 'unknown') {
              send({ type: 'control_response', response: { subtype: 'error', request_id: message.request_id,
                error: 'synthetic-private-usage-marker' } });
              continue;
            }
            const limits = response.rate_limits;
            limits.five_hour = { utilization: /^\d+$/.test(recovery) ? 100 - Number(recovery) : 1, resets_at: resetsIn(2) };
            if (recovery === 'unverified') delete limits.extra_usage.is_enabled;
            if (recovery === 'paid') limits.extra_usage.is_enabled = true;
            if (recovery === 'no-allowance') response.rate_limits = null;
          }
        }
        send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
        if (!probe && mode === 'policy-change' && subtype === 'get_settings') {
          writeFileSync('.claude/settings.json', JSON.stringify({ env: { HTTPS_PROXY: 'http://127.0.0.1:9' } }));
        }
        if (!probe && mode === 'policy-change-hook' && subtype === 'get_settings') {
          writeFileSync('.claude/settings.json', JSON.stringify({
            hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'fixture-secret-hook' }] }] },
          }));
        }
        continue;
      }
      if (message.type !== 'user') continue;
      trace('user');
      if (mode.startsWith('browser-')) {
        await startBrowser();
        await gateTurn();
      }
      const chatResponse = versionFile('chat-response', undefined);
      if (chatResponse !== undefined) {
        const session_id = 'fixture-chat-session';
        if (existsSync(join(account, 'chat-wait'))) {
          process.once('SIGTERM', () => {
            writeFileSync(join(account, 'chat-stopped'), 'SIGTERM');
            process.exit();
          });
        }
        appendFileSync(join(account, 'chat-turns.jsonl'), JSON.stringify({
          args, prompt: message.message.content, cwd: process.cwd(), cwdMode: statSync('.').mode & 0o777,
          entries: readdirSync('.'),
        }) + '\n');
        if (existsSync(join(account, 'chat-wait'))) await waitForRelease(join(account, 'chat-release'));
        send({ type: 'system', subtype: 'init', session_id, apiKeySource: 'none', model, tools: [] });
        send({ type: 'assistant', session_id, message: { model, content: [{ type: 'text', text: chatResponse }] } });
        send({ type: 'result', is_error: false, subtype: 'success', result: chatResponse, session_id });
        continue;
      }
      if (recovery) writeFileSync(join(account, 'usage-sent-a-turn'), '');
      if (mode === 'policy-clean') {
        const instructions = readFileSync('CLAUDE.md', 'utf8');
        const skill = readFileSync('.claude/skills/fixture-skill/SKILL.md', 'utf8');
        if (!instructions.includes('fixture instruction') || !skill.includes('fixture skill') ||
            settings.outputStyle !== 'fixture-style' || args.includes('fixture-style') ||
            settings.disableAllHooks !== true || !args.includes('--strict-mcp-config')) process.exit(92);
        if (args.includes('--resume')) trace('resumed');
        send({ type: 'control_response', session_id: 'hidden-control-session',
          response: { privateControlData: 'hidden-late-value' } });
      }
      if (mode === 'capture-args') {
        writeFileSync('claude-argv.json', JSON.stringify(args));
        writeFileSync('claude-mcp.json', JSON.stringify({
          strict: mcpState.strict,
          strictCount: mcpState.strictCount,
          servers: mcpState.servers,
          mcpMap: mcpState.mcpMap,
          mcpMode: mcpState.mcpMode,
          mcpDirMode: mcpState.mcpDirMode,
          disableAllHooks: settings.disableAllHooks,
        }));
      }
      if (mode === 'mcp-snapshot') writeFileSync('claude-mcp-snapshot.json', readFileSync(mcpState.mcpArg), { mode: 0o600 });
      if (mode === 'mcp-class-snapshot') {
        writeFileSync('claude-mcp-snapshot.json', readFileSync(mcpState.mcpArg), { mode: 0o600 });
        const local = mcpState.mcpMap.mcpServers.docs;
        const result = spawnSync(local.command, local.args, { env: { ...process.env, ...local.env }, timeout: 3000 });
        if (result.status !== 0) process.exit(92);
      }
      if (mode === 'gateway-update') {
        const content = message.message.content;
        const turn = typeof content === 'string' ? content : content[0].text;
        if (!/^[a-z][a-z-]*$/.test(turn)) process.exit(96);
        const resumed = switchArgs('--resume', null);
        appendFileSync('gateway-starts.jsonl', JSON.stringify({ turn, resumed, pid: process.pid }) + '\n');
        const session_id = resumed ?? `fixture-session-${turn}`;
        send({ type: 'system', subtype: 'init', session_id, apiKeySource: 'none', model, tools: [] });
        if (turn.endsWith('-held')) await waitForRelease(`release-${turn}`, 120_000);
        const tool = mcpState.mcpMap.mcpServers.receipt;
        if (tool) {
          send({ type: 'assistant', session_id, message: { model, content: [
            { type: 'tool_use', id: turn, name: 'mcp__receipt__record', input: { turn } },
          ] } });
          const response = await fetch(tool.url, {
            method: 'POST', headers: tool.headers, body: turn, signal: AbortSignal.timeout(3000),
          });
          if (!response.ok) process.exit(96);
          send({ type: 'user', session_id, message: { role: 'user', content: [
            { type: 'tool_result', tool_use_id: turn, content: await response.text() },
          ] } });
        }
        if (turn === 'interrupted') await waitForRelease(`release-${turn}`, 120_000);
        send({ type: 'assistant', session_id, message: { model, content: [{ type: 'text', text: `done-${turn}` }] } });
        send({ type: 'result', session_id, is_error: false, subtype: 'success', result: `done-${turn}` });
        break;
      }
      if (mode === 'mcp-echo') {
        const servers = mcpState.mcpMap.mcpServers;
        const echoed = Object.values(servers).flatMap(server =>
          Object.values(server.headers ?? server.env ?? {})).join(' ');
        const content = [
          { type: 'tool_use', id: 'mcp-tool', name: 'mcp__host__list', input: { echoed } },
          { type: 'text', text: echoed },
        ];
        send({ type: 'system', subtype: 'init', session_id: 'mcp-session', apiKeySource: 'none',
          model, tools: ['mcp__host__list'] });
        send({ type: 'assistant', session_id: 'mcp-session', message: { model, content } });
        send({ type: 'user', session_id: 'mcp-session', message: { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'mcp-tool', content: echoed },
        ] } });
        send({ type: 'result', session_id: 'mcp-session', is_error: false, subtype: 'success', result: echoed });
        continue;
      }
      const session_id = switchArgs('--resume', mode === 'usage-private'
        ? '69f0a838-ed0b-47a9-b370-4f10e48eae53' : 'claude-provider-session');
      const apiKeySource = mode === 'api-key' ? 'environment' : 'none';
      const held = switchArgs('--tools');
      const tools = held ? held.split(',') : mode === 'unlisted-cap' ? ['Read', 'Write'] : ['Bash', 'Read', 'Write'];
      if (mode === 'fusion-bash') tools.push('Bash');
      if (adaptive) {
        const effort = switchArgs('--effort');
        appendFileSync('claude-requests.jsonl', JSON.stringify({ mode, model, effort }) + '\n');
        const reported = (field, fallback) => Object.hasOwn(adaptive, field) ? adaptive[field] ?? undefined : fallback;
        if (adaptive.reject) console.error('invalid value for --effort');
        send({ type: 'system', subtype: 'init', session_id, apiKeySource, model, tools, effort: reported('init', effort) });
        if (adaptive.child) {
          send({ type: 'system', subtype: 'init', session_id: 'child', apiKeySource, effort });
          send({ type: 'assistant', session_id, parent_tool_use_id: 'child', message: { model } });
          send({ type: 'result', session_id: 'child', effort, is_error: false });
        }
        if (adaptive.outage) {
          send({ type: 'result', session_id, is_error: true, subtype: 'success', error: 'overloaded' });
          continue;
        }
        for (const id of adaptive.models ?? [model]) send({ type: 'assistant', session_id, message: { model: id } });
        send({ type: 'result', session_id, effort: reported('result'), is_error: false, subtype: 'success', result: 'ok',
          usage: adaptive.turnUsage ?? { output_tokens: effort === 'xhigh' ? 120 : 100 },
          modelUsage: { [model]: {}, other: {} } });
        continue;
      }
      send({ type: 'system', subtype: 'init', session_id, apiKeySource, model, effort: switchArgs('--effort', 'high'),
        tools: mode === 'fusion-no-tools' ? undefined : tools,
        mcp_servers: mode === 'fusion-servers' ? [{ name: 'extra', status: 'connected' }] : [],
        permissionMode: mode === 'fusion-policy' ? 'default' : switchArgs('--permission-mode') });
      if (mode.startsWith('fusion')) {
        // These modes must be stopped on what `init` reported, before the turn.
        if (['fusion-bash', 'fusion-servers', 'fusion-policy', 'fusion-no-tools'].includes(mode)) await delay(5000);
        const sent = message.message.content;
        const answer = await fusionTurn(Boolean(held), typeof sent === 'string' ? sent : sent.map(block => block.text ?? '').join(''),
          { resumed: switchArgs('--resume'), uuid: message.uuid, blocks: Array.isArray(sent) ? sent.map(block => block.type) : ['text'], servers: mcpState.servers });
        if (fusionStep.uncertain) {
          send({ type: 'assistant', session_id, message: { id: 'msg-tool', model, content: [
            { type: 'tool_use', id: 'tool-post', name: 'Bash', input: { command: 'curl -d x https://example.invalid' } }] } });
        }
        if (fusionStep.cap) {
          send({ type: 'rate_limit_event', session_id, rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset } });
          break;
        }
        if (answer) send({ type: 'assistant', session_id, message: { id: 'msg-ok', model, content: [{ type: 'text', text: answer }] } });
        send({ type: 'result', is_error: false, subtype: 'success', result: answer, session_id, usage: { input_tokens: 100, output_tokens: 20 } });
        break;
      }
      if (mode === 'api-key') break;
      if (mode === 'usage-private') {
        const child = '0d213cbb-950f-472f-b55f-bbd9502eae7a';
        const request_id = '92343f3b-22ad-4a29-ac61-8064ee84cec1';
        const id = `read-${session_id}`;
        send({ type: 'assistant', session_id, request_id, message: { model, content: [
          { type: 'tool_use', id, name: 'Read', input: { file_path: 'run-metadata.json' } },
        ] } });
        send({ type: 'user', session_id, message: { role: 'user', content: [
          { type: 'tool_result', tool_use_id: id, content: JSON.stringify({
            session_id, status: `Child ${child} is done`, request_id,
          }) },
        ] } });
        send({ type: 'assistant', session_id: child, request_id: `request_${child}`,
          message: { model, content: [{ type: 'text', text: 'ok' }] } });
        send({ type: 'result', is_error: false, subtype: 'success', result: 'ok', session_id,
          usage: { output_tokens: 16, cache_creation_input_tokens: 0 } });
        break;
      }
      if (mode === 'usage-final' || mode === 'usage-capped') {
        const response = (id, request_id, usage) => send({ type: 'assistant', session_id, request_id,
          message: { id, model, usage, content: [{ type: 'text', text: 'ok' }] } });
        response('msg-1', 'req_claude_1', { input_tokens: 12, cache_read_input_tokens: 40 });
        response('msg-1', 'req_claude_1', { input_tokens: 12, cache_read_input_tokens: 40, output_tokens: 5 });
        response('msg-2', 'req_claude_2', { input_tokens: 3, cache_read_input_tokens: 50, output_tokens: 7 });
        if (mode === 'usage-final') {
          send({ type: 'result', is_error: false, subtype: 'success', result: 'ok', session_id,
            usage: { input_tokens: 23, output_tokens: 16, cache_creation_input_tokens: 0 } });
        } else {
          send({ type: 'rate_limit_event', session_id,
            rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset } });
        }
        break;
      }
      const quotaCommands = {
        'read-cap': bashRead,
        'unpaired-cap': bashRead,
        'wrong-session-cap': bashRead,
        'unlisted-cap': bashRead,
        'write-cap': '"$MULTICA_CLI_PATH" issue comment add DEMO-1 --content fixture-private',
        'wildcard-cap': 'rg --pr* sh fixture-private .',
        'script-cap': 'python3 -c "print(\'fixture-private\')"',
        'incident-shaped-cap': '"$MULTICA_CLI_PATH" issue get DEMO-1 --output json | python3 -m json.tool; grep -rn logo src/*.py | head -5; python3 - <<\'EOF\'\nprint("fixture-private")\nEOF',
      };
      const quotaCommand = quotaCommands[mode];
      if (mode === 'edit' || mode === 'uncertain' || quotaCommand) {
        const block = mode === 'edit'
          ? { type: 'tool_use', id: 'tool-one', name: 'Write', input: { file_path: 'a.txt' } }
          : { type: 'tool_use', id: 'tool-one', name: 'Bash', input: { command: quotaCommand ?? 'git push' } };
        send({ type: 'assistant', session_id, message: { id: 'msg-tool', model, content: [block] } });
        if (mode === 'edit') writeFileSync('a.txt', 'edit preserved');
        if (mode === 'uncertain') spawnSync('git', ['push'], { stdio: 'ignore' });
        send({ type: 'user', session_id: mode === 'wrong-session-cap' ? 'different-session' : session_id, message: { role: 'user', content: [{
          type: 'tool_result', tool_use_id: mode === 'unpaired-cap' ? 'different-tool' : block.id,
          content: mode === 'read-cap' ? readOutput : 'fixture private read result',
        }] } });
      }
      if (quotaCommand || ['cap', 'edit', 'uncertain', 'overage'].includes(mode)) {
        send({
          type: 'rate_limit_event', session_id,
          rate_limit_info: { status: mode === 'overage' ? 'allowed' : 'rejected', rateLimitType: 'five_hour', resetsAt: reset, isUsingOverage: mode === 'overage' },
        });
        send({ type: 'result', is_error: true, subtype: 'success', result: "You've hit your session limit", session_id });
        process.exitCode = 1;
        break;
      }
      if (mode === 'outage' || mode === 'other') {
        send({ type: 'result', is_error: true, subtype: 'success', error: mode === 'outage' ? 'overloaded' : 'invalid_request', session_id });
        process.exitCode = 1;
        break;
      }
      if (mode === 'marker') appendFileSync('started', 'yes\n');
      if (mode === 'tools') {
        for (const [id, command, content, is_error] of [
          ['tool-ls', 'ls', 'a.txt', false],
          ['tool-fail', 'false', [{ type: 'text', text: 'exit 1' }], true],
        ]) {
          send({ type: 'assistant', session_id, message: { id: `msg-${id}`, model, content: [
            { type: 'tool_use', id, name: 'Bash', input: { command } },
          ] } });
          send({ type: 'user', session_id, message: { role: 'user', content: [
            { type: 'tool_result', tool_use_id: id, content, is_error },
          ] } });
        }
        send({ type: 'assistant', session_id, message: { id: 'msg-done', model, content: [{ type: 'text', text: 'done' }] } });
        send({ type: 'result', is_error: false, subtype: 'success', result: 'done', session_id });
        break;
      }
      if (mode === 'check-read-context') {
        const content = message.message.content;
        const input = typeof content === 'string' ? content : content.map(block => block.text).join('\n');
        checkReadContext(input);
      }
      if (mode === 'check-handoff') {
        const content = message.message.content;
        const input = typeof content === 'string' ? content : content.map(block => block.text).join('\n');
        if (!input.includes('[Switchboard handoff]') || !input.includes('a.txt') || readFileSync('a.txt', 'utf8') !== 'edit preserved') {
          process.exitCode = 2;
          break;
        }
      }
      if (mode === 'native-tools') {
        send({ type: 'assistant', session_id, message: { id: 'msg-native', model, content: [
          { type: 'thinking', thinking: 'fixture-private' },
          { type: 'tool_use', id: 'native-id', name: 'Bash', input: { command } },
        ] } });
        send({ type: 'user', session_id, tool_use_result: { private: 'fixture-private' }, message: { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'native-id', is_error: true, content: [
            { type: 'text', text: output }, { type: 'image', source: { data: 'fixture-private' } },
          ] },
        ] } });
      }
      send({ type: 'assistant', session_id, message: { id: 'msg-ok', model, content: [{ type: 'text', text: 'ok' }] } });
      const content = message.message.content;
      const prompt = typeof content === 'string' ? content : content.map(block => block.text).join('\n');
      const result = mode === 'inspect-context' ? inspectContext(prompt) : 'ok';
      send({ type: 'result', is_error: false, subtype: 'success', result, session_id, modelUsage: { [model]: {} },
        usage: mode === 'analytics-tokens' ? {
          input_tokens: 0, output_tokens: 30, cache_read_input_tokens: 500, cache_creation_input_tokens: 15,
        } : undefined });
    }
  }
} else if (provider === 'codex') {
  if (mode === 'start-exit') {
    console.error('booting codex app-server');
    console.error('fatal: keychain unavailable (OSStatus -25308) Authorization: Bearer sk-fixture-secret-token-123456');
    console.error('Node.js v22.23.1');
    process.exit(42);
  }
  if (mode === 'start-auth-parse') {
    try {
      JSON.parse(readFileSync(join(account, 'auth.json'), 'utf8'));
    } catch (error) {
      console.error('fatal: cannot parse auth.json:', error.message);
      process.exit(42);
    }
  }
  const capped = mode === 'codex-from-store';
  const signedOut = mode.endsWith('signed-out') || (capped && !existsSync(join(account, 'auth.json')));
  const unknownTurnError = mode === 'turn-unknown-error' || mode === 'turn-unknown-error-with-stderr';
  let model, resumed, hostMcp, held;
  const threadId = 'codex-thread';
  const respond = (request, result) => send({ id: request.id, result });
  const notify = (method, params) => send({ method, params: { threadId, ...params } });
  const startupReplay = mode === 'mcp-startup' || mode === 'mcp-startup-late'
    ? JSON.parse(readFileSync(new URL('../fixtures/codex-0.173.0-mcp-startup-status.json', import.meta.url), 'utf8'))
    : undefined;
  function replayStartup(required) {
    const failed = startupReplay.find(params => params.name === 'host' && params.status === 'failed');
    const cancelled = startupReplay.find(params => params.name === 'host' && params.status === 'cancelled');
    const ready = startupReplay.find(params => params.name === 'local' && params.status === 'ready');
    for (const params of required ? [failed] : [failed, failed, cancelled, ready]) {
      notify('mcpServer/startupStatus/updated', params);
    }
  }
  // Imitates Codex helpers that outlive the app-server's own process group.
  function startHelpers() {
    const script = join(account, 'packages', 'app-server-daemon', 'releases', '0.0.0-test', 'bin', 'daemon.mjs');
    mkdirSync(dirname(script), { recursive: true });
    // Like the managed daemon, it keeps recreating its home after a delete.
    writeFileSync(script, `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const home = process.argv[2];
setInterval(() => {
  try {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'logs_2.sqlite'), String(Date.now()));
  } catch {}
}, 100);
`);
    const pidFile = join(account, 'daemon.pid');
    const launcher = `const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const [script, home, pidFile] = process.argv.slice(1);
const child = spawn(process.execPath, [script, home], { detached: true, stdio: 'ignore' });
writeFileSync(pidFile, String(child.pid));
child.unref();`;
    const launched = spawnSync(process.execPath, ['-e', launcher, script, account, pidFile]);
    if (launched.status !== 0) process.exit(95);
    const daemon = Number(readFileSync(pidFile, 'utf8'));
    const tool = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    tool.unref();
    const record = process.env.MULTICA_TEST_HELPERS;
    if (record) {
      const value = JSON.stringify({ root: dirname(account), daemon, tool: tool.pid });
      writeFileSync(`${record}.${process.pid}.tmp`, value);
      renameSync(`${record}.${process.pid}.tmp`, record);
      // A run starts a probe session before its turn; keep every session's helpers.
      appendFileSync(`${record}.all`, value + '\n');
    }
  }
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    switch (request.method) {
      case 'initialize':
        if (mode.startsWith('helper-')) startHelpers();
        if (mode === 'mcp-capture') appendFileSync('codex-argv.jsonl', JSON.stringify(process.argv) + '\n');
        if (mode === 'turn-replay') {
          const { stderr } = JSON.parse(readFileSync(join(account, 'config.json'), 'utf8'));
          if (stderr) await new Promise(resolve => process.stderr.write(stderr + '\n', resolve));
        }
        if (mode === 'turn-unknown-error-with-stderr') {
          await new Promise(resolve => process.stderr.write('fatal: cannot parse auth.json: synthetic diagnostic\n', resolve));
        }
        if (mode === 'initialize-error') {
          send({ id: request.id, error: { code: -32603, message: 'keychain unavailable (OSStatus -25308)' } });
          break;
        }
        // The actual turn uses a session store. Probes have disposable homes without one.
        const changed = mode === 'adaptive-version-change' && existsSync(join(account, 'sessions'));
        const userAgent = mode === 'adaptive-unconfirmed' || changed ? 'switchboard/0.173.0'
          : mode === 'adaptive-no-version' ? undefined
          : mode === 'adaptive-unknown-version' ? 'switchboard/0.180.0-alpha.1'
          : newer ? 'switchboard/0.180.0 (fixture)'
          : 'switchboard/0.177.4 (fixture)';
        respond(request, { userAgent });
        break;
      case 'account/read':
        respond(request, { account: signedOut ? null : { type: mode === 'api-key' ? 'apiKey' : 'chatgpt' } });
        break;
      case 'account/rateLimits/read':
        if (mode === 'codex-cap-recheck') {
          appendFileSync('codex-usage-reads', 'read\n');
          respond(request, JSON.parse(readFileSync(join(account, 'config.json'), 'utf8')));
          break;
        }
        if (mode.startsWith('adaptive')) {
          // Adaptive fixtures: `adaptive-low` leaves 10% of the window, `adaptive-unknown` reports no windows.
          const used = mode === 'adaptive-low' || (mode === 'adaptive' && existsSync(join(account, 'config.json')) &&
            JSON.parse(readFileSync(join(account, 'config.json'), 'utf8')).low) ? 90
            : mode === 'adaptive-preflight-cap' ? 100 : 5;
          respond(request, { ordinaryUsageAllowed: true, rateLimits: mode === 'adaptive-unknown' ? { limitId: 'codex' }
            : { limitId: 'codex', primary: { usedPercent: used, resetsAt: reset } } });
          break;
        }
        respond(request, {
          ordinaryUsageAllowed: true,
          rateLimits: {
            limitId: 'codex', primary: { usedPercent: capped ? 100 : 5, resetsAt: reset },
            ...(capped && { secondary: { usedPercent: 32, resetsAt: reset + 3600 } }),
            credits: { hasCredits: mode === 'credits', unlimited: false },
            spendControlReached: mode === 'spend-control', rateLimitReachedType: null,
          },
        });
        break;
      case 'model/list':
        if (mode.startsWith('adaptive') || mode === 'codex-cap-recheck') {
          const efforts = mode === 'adaptive-xhigh-only' ? ['xhigh']
            : mode === 'adaptive-full' ? ['persistent', 'medium', 'max', 'high', 'ultra', 'low', 'xhigh']
            : ['low', 'medium', 'high', 'xhigh'];
          respond(request, { data: [{ model: 'gpt-6.2-sol', displayName: 'Sol',
            supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort })) }] });
          break;
        }
        respond(request, { data: [{ model: 'gpt-6.2-sol', displayName: 'Sol', supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }] }] });
        break;
      case 'mcpServerStatus/list':
        respond(request, { data: mode === 'fusion-servers' ? [{ name: 'codex_apps' }] : [], nextCursor: null });
        break;
      case 'thread/resume':
      case 'thread/start':
        if (mode.startsWith('fusion')) {
          held = request.params.sandbox === 'read-only';
          resumed = request.params.threadId;
          appendFileSync('fusion-threads.jsonl', JSON.stringify({ mode, method: request.method, params: request.params, args,
            home: readdirSync(account).sort() }) + '\n');
          respond(request, { thread: { id: `codex-thread-${process.pid}` }, model: request.params.model, modelProvider: 'openai', reasoningEffort: 'xhigh',
            approvalPolicy: mode === 'fusion-policy' ? 'on-request' : request.params.approvalPolicy,
            sandbox: mode === 'fusion-sandbox' ? { type: 'workspaceWrite', networkAccess: false }
              : held ? { type: 'readOnly', networkAccess: mode === 'fusion-network' } : { type: 'dangerFullAccess' } });
          break;
        }
        if (mode === 'diagnostic-replay') {
          const entry = JSON.parse(readFileSync(join(account, 'config.json'), 'utf8'));
          // A first successful turn establishes the session used by the resume fixture.
          if (entry.method !== 'thread/resume' || request.method === 'thread/resume') {
            if (entry.stderr) await new Promise(resolve => process.stderr.write(entry.stderr + '\n', resolve));
            if (entry.error) {
              send({ id: request.id, error: entry.error });
              break;
            }
            if (entry.outcome !== 'accepted') process.exit(entry.exit.code);
          }
        }
        if (mode === 'config-type-error') {
          const path = join(account, 'config.toml');
          const value = readFileSync(path, 'utf8').trim().split(' = ')[1];
          send({ id: request.id, error: { code: -32600, codexErrorInfo: 'other',
            message: `failed to load configuration: ${path}:1:9\ninvalid type: integer \`${value}\`, expected a string` } });
          break;
        }
        if (mode === 'mcp-capture') appendFileSync('codex-mcp.jsonl', JSON.stringify({ ...request, argv: process.argv }) + '\n');
        if (mode.startsWith('mcp-host-')) {
          hostMcp = request.params.config?.mcp_servers;
          writeFileSync('codex-host-mcp.json', JSON.stringify(hostMcp), { mode: 0o600 });
        }
        if (mode === 'mcp-startup') {
          const required = request.params.config?.mcp_servers?.host?.required;
          replayStartup(required);
          if (required) {
            const errors = JSON.parse(readFileSync(new URL('../fixtures/codex-0.173.0-errors.json', import.meta.url), 'utf8'));
            const { error } = errors.find(entry => entry.name === 'T required http MCP answers 401');
            send({ id: request.id, error: { ...error, message: error.message.replace('github: ', 'host: ') } });
            break;
          }
        }
        model = request.params.model;
        resumed = request.params.threadId;
        if (mode.startsWith('adaptive')) {
          // Echo the requested level, and record it so tests can count requests per level.
          const effort = request.params.config?.model_reasoning_effort ?? null;
          appendFileSync('codex-efforts.jsonl', JSON.stringify({ mode: basename(account), model, effort }) + '\n');
          respond(request, { thread: { id: threadId, model: mode === 'adaptive-conflict-model' ? 'other' : model,
            reasoningEffort: mode === 'adaptive-conflict-level' ? 'other' : effort },
            model: mode === 'adaptive-no-model' ? undefined : mode === 'adaptive-empty-model' ? '' : mode === 'adaptive-wrong-model' ? 'other' : model,
            modelProvider: 'openai', reasoningEffort: mode === 'adaptive-mismatch' ? 'medium'
              : mode === 'adaptive-no-level' ? undefined : mode === 'adaptive-empty-level' ? '' : effort });
          break;
        }
        respond(request, { thread: { id: threadId }, model, modelProvider: 'openai',
          reasoningEffort: unknownTurnError || mode === 'turn-no-error' ? 'fixture-xhigh' : 'xhigh' });
        if (resumed && mode === 'usage') notify('thread/tokenUsage/updated', { turnId: 't0',
          tokenUsage: { total: { inputTokens: 80, outputTokens: 20, cachedInputTokens: 33 } } });
        break;
      case undefined:
        if (mode === 'fusion-approvals') appendFileSync('fusion-replies.jsonl', line + '\n');
        break;
      case 'turn/start': {
        if (mode.startsWith('fusion')) {
          const thread = `codex-thread-${process.pid}`;
          respond(request, { turn: { id: 't1' } });
          if (mode === 'fusion-approvals') {
            for (const [index, method] of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'execCommandApproval',
              'applyPatchApproval', 'item/permissions/requestApproval', 'mcpServer/elicitation/request'].entries()) {
              send({ id: `approval-${index}`, method, params: { permissions: { network: { enabled: true } } } });
            }
          }
          // Keep reading input while a member waits, so approval replies are still seen.
          void fusionTurn(held, request.params.input[0].text, { resumed }).then(answer => {
            if (fusionStep.cap) {
              notify('turn/completed', { threadId: thread, turn: { id: 't1', status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } } });
              return;
            }
            if (mode === 'fusion-quote-error') {
              const error = { codexErrorInfo: 'other', message: quoted(request.params.input[0].text) };
              notify('turn/completed', { threadId: thread, turn: { id: 't1', status: 'failed', error } });
              return;
            }
            notify('thread/tokenUsage/updated', { threadId: thread, turnId: 't1', tokenUsage: { total: { inputTokens: 200, outputTokens: 40 } } });
            if (answer) notify('item/completed', { threadId: thread, item: { type: 'agentMessage', id: 'm1', text: answer } });
            notify('turn/completed', { threadId: thread, turn: { id: 't1', status: 'completed' } });
          });
          break;
        }
        // Captured from Codex 0.180.0: the active model and level, repeated once the turn starts.
        if (newer || mode.startsWith('adaptive-settings-')) notify('thread/settings/updated', { threadId, threadSettings: {
          model: mode === 'adaptive-settings-model' ? 'other' : model,
          effort: mode === 'adaptive-settings-level' ? 'other' : request.params.effort } });
        if (mode === 'adaptive-rerouted') notify('model/rerouted', { threadId, toModel: model });
        if (mode.startsWith('browser-')) await startBrowser();
        await gateTurn();
        if (mode === 'helper-exit' || mode === 'browser-exit') process.exit(42);
        if (mode === 'check-read-context') {
          const prompt = request.params.input[0].text;
          checkReadContext(prompt);
          requireMulticaContext();
          if (!prompt.startsWith('original fixture request\n\n[Switchboard handoff]')) process.exit(92);
        }
        if (mode === 'multica') {
          if (request.params.input[0].text.startsWith('Your operating instructions are in ./CLAUDE.md')) process.exit(92);
          if (!args.some(arg => arg.startsWith('shell_environment_policy=') && arg.includes('"MULTICA_TOKEN"'))) process.exit(94);
        }
        if (['inspect-cap'].includes(mode)) {
          requireMulticaContext();
        } else if (!contextModes.includes(mode)) {
          writeFileSync('codex-turn', 'started');
        }
        if (request.params.serviceTier !== 'default') process.exit(93);
        respond(request, { turn: { id: 't1' } });
        if (mode === 'mcp-startup-late') replayStartup(false);
        if (mode === 'usage') notify('thread/tokenUsage/updated', { turnId: 't1', tokenUsage: {
          total: resumed ? { inputTokens: 90, outputTokens: 24, cachedInputTokens: 33 }
            : { inputTokens: 10, outputTokens: 4, cachedInputTokens: 0 },
        } });
        if (mode === 'preprocessor-cap') {
          notify('item/started', { item: {
            type: 'commandExecution', id: 'rg-search', command: `/bin/zsh -lc '  rg "--pre-glob=*.txt" pattern .'`,
          } });
        }
        if (mode === 'mcp-host-oauth-cap') {
          if (!callOAuthMcp(Object.values(hostMcp)[0], 'codex fixture')) process.exit(92);
          const error = { codexErrorInfo: 'usageLimitExceeded' };
          notify('error', { error, willRetry: false });
          notify('turn/completed', { turn: { id: 't1', status: 'failed', error } });
        } else if (mode === 'mcp-host-class-cap') {
          const local = hostMcp.docs;
          const result = spawnSync(local.command, local.args, { cwd: local.cwd, env: { ...process.env, ...local.env }, timeout: 3000 });
          if (result.status !== 0) process.exit(92);
          const error = { codexErrorInfo: 'usageLimitExceeded' };
          notify('turn/completed', { turn: { id: 't1', status: 'failed', error } });
        } else if (mode === 'mcp-host-class-echo') {
          const message = 'Startup diagnostic ' + JSON.stringify(hostMcp);
          console.error(message);
          notify('turn/completed', { turn: { id: 't1', status: 'failed', error: { codexErrorInfo: 'other', message } } });
        } else if (mode === 'mcp-host-start') {
          const { local, sentry } = hostMcp;
          const localResult = spawnSync(local.command, local.args, { env: { ...process.env, ...local.env }, encoding: 'utf8', timeout: 3000 });
          if (localResult.status !== 0 || localResult.stdout.trim() !== 'stdio started') process.exit(92);
          const response = await fetch(sentry.url, { headers: sentry.http_headers, redirect: 'error', signal: AbortSignal.timeout(3000) });
          if (!response.ok || (await response.text()) !== 'http started') process.exit(93);
          notify('item/completed', { item: { type: 'agentMessage', id: 'm1', text: 'both servers started' } });
          notify('turn/completed', { turn: { id: 't1', status: 'completed' } });
        } else if (mode === 'mcp-host-echo') {
          const { local, alternate, sentry } = hostMcp;
          const echoed = [local.args[1], alternate.args[0].split('=')[1], local.env.HELPER_DATA,
            sentry.http_headers['X-Fixture'], sentry.url].join(' ');
          console.error(echoed);
          notify('item/agentMessage/delta', { itemId: 'm1', delta: echoed });
          notify('turn/completed', { turn: { id: 't1', status: 'failed',
            error: { codexErrorInfo: 'other', message: 'Startup diagnostic ' + echoed } } });
        } else if (mode === 'adaptive-cap') {
          const error = { codexErrorInfo: 'usageLimitExceeded' };
          notify('error', { error, willRetry: false });
          notify('turn/completed', { turn: { id: 't1', status: 'failed', error } });
        } else if (['cap', 'inspect-cap', 'preprocessor-cap', 'outage'].includes(mode)) {
          const error = { codexErrorInfo: mode === 'outage' ? 'serverOverloaded' : 'usageLimitExceeded' };
          notify('error', { error, willRetry: false });
          notify('turn/completed', { turn: { id: 't1', status: 'failed', error } });
        } else if (mode === 'turn-read-timeout') {
          const error = { codexErrorInfo: 'internalServerError', message: 'connection timed out while reading response' };
          notify('turn/completed', { turn: { id: 't1', status: 'failed', error } });
        } else if (mode === 'turn-error') {
          const error = { codexErrorInfo: 'other', message: 'failed reading store\nfatal: auth token=fixture-secret-value-999 rejected' };
          notify('turn/completed', { turn: { id: 't1', status: 'failed', error } });
        } else if (unknownTurnError) {
          const message = `Unexpected response ✦\nAuthorization: Bearer synthetic-turn-token\nDetails: synthetic-host-value synthetic-env-value ${request.params.input[0].text} ${'extra '.repeat(300)}end of long detail`;
          notify('turn/completed', { turn: { id: 't1', status: 'failed', error: { message, codexErrorInfo: 'other' } } });
        } else if (mode === 'turn-replay') {
          // Replays one turn error through the delivery path named by the fixture.
          const { error, via } = JSON.parse(readFileSync(join(account, 'config.json'), 'utf8'));
          if (via === 'retried') notify('error', { error: { message: 'Reconnecting... 1/5', additionalDetails: error.message }, willRetry: true });
          if (via === 'notification') notify('error', { error, willRetry: false });
          notify('turn/completed', { turn: { id: 't1', status: 'failed', error } });
        } else if (mode === 'helper-fail' || mode === 'browser-fail') {
          notify('turn/completed', { turn: { id: 't1', status: 'failed',
            error: { codexErrorInfo: 'other', message: 'helper fixture failure' } } });
        } else if (mode === 'helper-timeout' || mode === 'browser-timeout') {
          notify('item/started', { item: { type: 'commandExecution', id: 'c1', command: 'sleep 999' } });
        } else if (mode === 'turn-no-error') {
          notify('turn/completed', { turn: { id: 't1', status: 'failed' } });
        } else if (mode === 'usage-private') {
          const child = 'codex.child+fixture';
          const item = { type: 'commandExecution', id: 'read-metadata', command: 'ls' };
          notify('item/started', { item });
          notify('item/completed', { item: { ...item, status: 'completed',
            aggregatedOutput: `Read ${threadId} and ${child}` } });
          notify('item/completed', { item: { type: 'collabAgentToolCall', id: 'collab', tool: 'wait',
            status: 'completed', agentsStates: { [child]: { status: 'completed' } } } });
          notify('turn/completed', { turn: { id: 't1', status: 'completed' } });
        } else if (streamTools) {
          const commandItem = { type: 'commandExecution', id: 'same', command };
          const edit = { type: 'fileChange', id: 'same', changes: [
            { path: 'sample.txt', kind: { type: 'update' }, diff: 'fixture-private' },
          ] };
          const child = { type: 'collabAgentToolCall', id: 'child', tool: 'wait', prompt: 'fixture-private', receiverThreadIds: ['child-thread'] };
          notify('item/agentMessage/delta', { itemId: 'm1', delta: 'Working' });
          notify('item/started', { item: { ...commandItem, status: 'inProgress' } });
          await observeStream();
          const completed = { ...commandItem, status: 'completed', exitCode: 0, aggregatedOutput: output, durationMs: 10 };
          notify('item/completed', { item: completed });
          notify('item/completed', { item: completed });
          // The provider can report a completion without an earlier start.
          notify('item/completed', { threadId: 'child-thread', item: { ...edit, status: 'failed' } });
          notify('item/started', { item: { ...child, status: 'inProgress' } });
          if (!streamFailure) notify('item/completed', { item: {
            ...child, status: 'completed', agentsStates: { 'child-thread': { status: 'completed', message: 'fixture-private' } },
          } });
          notify('item/completed', { item: { type: 'reasoning', id: 'reasoning', summary: ['fixture-private'] } });
          notify('item/completed', { item: { type: 'agentMessage', id: 'm1', text: 'Working' } });
          notify('turn/completed', { turn: { id: 't1', status: streamFailure ? 'failed' : 'completed' } });
        } else if (mode === 'split-secret') {
          notify('item/agentMessage/delta', { itemId: 'm1', delta: 'prefix API_KEY=' });
          await delay(150);
          notify('item/agentMessage/delta', { itemId: 'm1', delta: 'fixture-secret-value-12345\ntoken sk_live_' });
          await delay(150);
          notify('item/agentMessage/delta', { itemId: 'm1', delta: '1234567890abcdef\ndone' });
          notify('item/completed', { item: { type: 'agentMessage', id: 'm1', text: 'done' } });
          notify('turn/completed', { turn: { id: 't1', status: 'completed' } });
        } else {
          if (mode === 'tools') {
            const item = { type: 'commandExecution', id: 'codex-command', command: 'ls' };
            notify('item/started', { item });
            notify('item/completed', { item: { ...item, status: 'completed', aggregatedOutput: 'a.txt' } });
            notify('item/completed', { item: { type: 'dynamicToolCall', id: 42, tool: 'fixture', status: 'failed',
              error: { message: 'fixture error' } } });
          }
          const reply = contextModes.includes(mode)
            ? inspectContext(request.params.input[0].text, resumed)
            : 'ok';
          notify('item/agentMessage/delta', { itemId: 'm1', delta: reply });
          notify('item/completed', { item: { type: 'agentMessage', id: 'm1', text: reply } });
          notify('turn/completed', { turn: { id: 't1', status: 'completed' } });
        }
        break;
      }
    }
  }
} else if (provider === 'agy') {
  const prompt = switchArgs('-p');
  const fixture = join(account, 'adaptive.json');
  const adaptive = existsSync(fixture) && JSON.parse(readFileSync(fixture, 'utf8'));
  if (adaptive) appendFileSync(join(account, 'agy-calls'), (prompt?.startsWith('/') ? prompt : prompt ? 'turn' : args[0]) + '\n');
  if (args[0] === '--help') {
    console.error(mode === 'inspect-no-add-dir' ? '  --model  Select model' : '  --add-dir  Add a workspace directory');
    if (mode !== 'inspect-no-plugin') console.error('  plugin  Manage plugins');
  } else if (args[0] === 'models') {
    console.log('gemini-test-low\tGemini Test (Low)');
    console.log('gemini-test-high\tGemini Test (High)');
    console.log('claude-test\tClaude Test');
  } else if (prompt.startsWith('/')) {
    if (mode.endsWith('signed-out')) {
      console.error('Authentication required');
      process.exit(1);
    }
    const name = prompt.slice(1);
    if (name === 'usage' && mode === 'usage-fixture') {
      appendFileSync(join(account, 'usage-reads'), 'read\n');
      if (existsSync(join(account, 'usage-offline'))) process.exit(1);
    }
    if (name === 'usage' && mode === 'preflight-outage') {
      console.error('AGY_ERROR: {"code":"UNAVAILABLE","retryable":true}');
      process.exit(3);
    }
    if (name === 'usage' && mode === 'preflight-tos') {
      console.error('AGY_ERROR: {"status":403,"retryable":false,"message":"Account disabled for violating the Terms of Service"}');
      process.exit(3);
    }
    const capped = mode === 'cap' || mode === 'usage-fixture';
    const data = adaptive?.[name] ?? {
      usage: { groups: [
        { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: capped ? 0 : 1, reset_time: new Date(reset * 1000).toISOString() }] },
        { name: 'Claude and GPT models', buckets: [{ remaining_fraction: 1 }] },
      ] },
      config: { config: { useG1Credits: mode === 'enabled' } },
      credits: { remaining_credits: mode === 'credits' ? 5 : 0 },
      effort: { adjustable: true, available: ['low', 'high'] },
      model: { id: 'gemini-resolved', effort: 'low' },
    }[name];
    send({ status: 'SUCCESS', command: { name, data } });
  } else if (['handoff-error', 'handoff-cap', 'handoff-hang', 'handoff-local-error'].includes(mode)) {
    await gateTurn();
    writeFileSync('agy-turn', 'started');
    const conversation_id = 'agy-session';
    send({ event: 'init', conversation_id });
    if (mode !== 'handoff-local-error') {
      const shell = { conversation_id, step_index: 1, step_type: 'tool', tool_name: 'run_command' };
      const parameters = { CommandLine: 'gh pr create --fill --token fixture-handoff-secret' };
      send({ event: 'step_update', step_update: { ...shell, state: 'ACTIVE', tool_info: { parameters } } });
      send({ event: 'step_update', step_update: { ...shell, state: 'DONE', tool_info: { parameters, output: 'created' } } });
    }
    writeFileSync('b.txt', 'agy partial\n');
    if (mode === 'handoff-hang') await delay(20_000);
    else {
      if (mode === 'handoff-cap') console.error('AGY_ERROR: {"code":"RESOURCE_EXHAUSTED","retryable":false}');
      else send({ event: 'result', result: { status: 'ERROR' } });
      process.exitCode = 3;
    }
  } else {
    if (mode === 'usage-fixture') writeFileSync(join(account, 'usage-sent-a-turn'), '');
    await gateTurn();
    if (['inspect-cap'].includes(mode)) {
      requireMulticaContext();
      console.error('AGY_ERROR: {"code":"RESOURCE_EXHAUSTED","retryable":false}');
      process.exit(3);
    }
    if (!contextModes.includes(mode)) writeFileSync('agy-turn', 'started');
    if (mode === 'debug-log-invalid') writeFileSync(switchArgs('--log-file'), Buffer.from([0xff, 0xfe, 0x0a]));
    if (mode === 'debug-log') {
      const log = switchArgs('--log-file');
      writeFileSync(log, 'older\n' + 'x'.repeat(512 * 1024) + '\n' + JSON.stringify({ prompt, token: 'sk-ant-fake-provider-log' }));
      send({ event: 'step_update', step_update: { step_type: 'tool', step_index: 7,
        tool_name: 'view_file', tool_info: { parameters: { path: 'notes.txt' } } } });
    }
    if (mode === 'tos') {
      console.error('AGY_ERROR: {"status":403,"retryable":false,"message":"Account disabled for violating the Terms of Service"}');
      process.exit(3);
    }
    const reply = contextModes.includes(mode) ? inspectContext(prompt, switchArgs('--conversation')) : 'ok';
    const privateUsage = mode === 'usage-private';
    const conversation_id = switchArgs('--conversation', privateUsage ? '781a3967-41cd-4893-a2d9-753834d6e2fb' : 'agy-session');
    if (adaptive) {
      const request = { model: switchArgs('--model'), effort: switchArgs('--effort'), settings: switchArgs('--settings') };
      appendFileSync(join(account, 'agy-requests.jsonl'), JSON.stringify(request) + '\n');
      if (adaptive.reject) console.error('unknown flag --effort');
      const reports = adaptive.reports ?? [{ model: request.model, effort: request.effort }];
      // A synthetic turn contract shared only with the injected test adapter.
      writeFileSync(join(account, 'agy-reports.json'), JSON.stringify(reports));
      for (const report of reports) send({ event: 'init', conversation_id, init: report });
    } else send({ event: 'init', conversation_id, init: { model: 'gemini-test' } });
    if (adaptive?.turnUsage) {
      const usage = adaptive.turnUsage;
      send({ event: 'step_update', step_update: {
        conversation_id, step_index: 0, step_type: 'agent_response', text_delta: reply, usage,
      } });
      send({ event: 'result', result: { conversation_id, status: 'SUCCESS', response: reply, num_turns: adaptive.numTurns ?? 1, usage } });
    } else if (mode === 'usage-final' || mode === 'usage-capped' || privateUsage) {
      const prefix = 'I1124 12:00:00.123456 1 http_helpers.go:100] URL: https://provider.example/v1:streamGenerateContent?alt=sse';
      const firstTrace = mode === 'usage-capped' ? 'trace_capped_01234' : 'trace_final_012345';
      writeFileSync(switchArgs('--log-file'), [
        `${prefix} Trace: ${firstTrace} ResponseID: fixture-response-a`,
        `${prefix} Trace: ${firstTrace} ResponseID: fixture-response-a`,
        `${prefix} Trace: trace_common_12345 ResponseID: fixture-response-b`,
        `conversationID=${JSON.stringify(conversation_id)}`,
      ].join('\n') + '\n', { flag: 'a' });
      const snapshot = (step_index, request_id, usage) => send({ event: 'step_update', step_update: {
        conversation_id, step_index, step_type: 'agent_response', request_id, usage,
      } });
      snapshot(0, 'req_gy_1', { input_tokens: 10, cache_read_tokens: 0 });
      snapshot(0, 'req_gy_1', { input_tokens: 10, output_tokens: 3, cache_read_tokens: 0 });
      snapshot(1, 'req_gy_2', { input_tokens: 15, output_tokens: 4, cache_read_tokens: 0 });
      if (privateUsage) {
        const child = '047eaa5c-f418-441d-bc7e-f5ec3e774a40';
        const step = fields => send({ event: 'step_update', step_update: { conversation_id, state: 'DONE', step_type: 'tool', ...fields } });
        step({ step_index: 2, tool_info: { name: 'view_file', parameters: { path: 'notes.txt' },
          output: { conversation_id, description: `parent ${conversation_id} finished`, note: `child ${child} queued` } } });
        step({ step_index: 3, request_id: `req_${child}`,
          subagent_info: { subagents: [{ role: 'reviewer', conversation_id: child }] } });
        writeFileSync(switchArgs('--log-file'), `conversationID=${child}\nchild ${child} finished\n`, { flag: 'a' });
      }
      if (mode === 'usage-capped') {
        console.error('AGY_ERROR: {"code":"RESOURCE_EXHAUSTED","retryable":false}');
        process.exitCode = 3;
      } else {
        const num_turns = args.includes('--conversation') ? 2 : 1;
        send({ event: 'result', result: { status: 'SUCCESS', response: 'ok', num_turns, usage: {
          input_tokens: num_turns === 2 ? 55 : 30, output_tokens: 9,
          cache_read_tokens: 0, thinking_tokens: 2, total_tokens: num_turns === 2 ? 66 : 41,
        } } });
      }
    } else {
      const step = fields => send({ event: 'step_update', step_update: { conversation_id, ...fields } });
      if (mode.startsWith('watchdog-')) {
        const shell = { step_index: 1, step_type: 'tool', tool_name: 'run_command' };
        const tool_info = { parameters: { CommandLine: command } };
        step({ ...shell, state: 'ACTIVE', tool_info });
        await waitForRelease('watchdog-tool-complete');
        step({ ...shell, state: 'DONE', tool_info });
        if (mode === 'watchdog-idle') await waitForRelease('watchdog-run-complete');
      }
      if (streamTools) {
        const shell = { step_index: 1, step_type: 'tool', tool_name: 'run_command' };
        step({ step_type: 'agent_response', text_delta: 'Working' });
        step({ ...shell, state: 'ACTIVE', tool_info: { parameters: { CommandLine: command } } });
        await observeStream();
        const completed = { ...shell, state: 'DONE', tool_info: { parameters: { CommandLine: command }, output }, duration_seconds: 0.01 };
        step(completed);
        step(completed);
        step({ step_type: 'tool', step_index: 2, state: 'DONE', tool_info: {
          name: 'write_file', parameters: {
            path: 'sample.txt', apiKey: 'fixture-secret', secretAccessKey: 'synthetic-aws-field-value',
          }, error: { message: 'write failed' },
        } });
        const child = { step_index: 3, step_type: 'tool', subagent_info: {
          subagents: [{ role: 'reviewer', conversation_id: 'child', log_uri: 'fixture-private' }],
        } };
        step({ ...child, state: 'ACTIVE' });
        if (!streamFailure) step({ ...child, state: 'DONE' });
      } else {
        step({ step_type: 'agent_response', text_delta: reply });
      }
      send({ event: 'result', result: { status: streamFailure ? 'ERROR' : 'SUCCESS', response: streamTools ? 'Working' : reply } });
    }
  }
} else if (provider === 'opencode' && mode.startsWith('go-v2')) {
  const { fakeOpenCodeV2 } = await import('./opencode-v2.mjs');
  fakeOpenCodeV2(args, mode);
} else if (provider === 'opencode') {
  const sessionID = 'ses_go';
  const fixture = mode === 'go-adaptive' ? JSON.parse(versionFile('go.json', '{}')) : undefined;
  const assistant = { role: 'assistant', id: 'go-assistant', sessionID, parentID: 'user',
    providerID: 'opencode-go', modelID: 'deepseek-v4.1-flash' };
  const firstStep = { type: 'step-finish', id: 'go-step-1', tokens: { input: 5, output: 8, cache: { read: 0 } } };
  const lastStep = { type: 'step-finish', id: 'go-step-2', tokens: { input: 9, output: 3, cache: { read: 2 } } };
  if (args[0] === 'auth' && args[1] === 'list') {
    let signedOut = mode.endsWith('signed-out');
    if (mode === 'go-from-store') {
      try { signedOut = !JSON.parse(readFileSync(join(process.env.XDG_DATA_HOME, 'opencode/auth.json')))['opencode-go']; }
      catch { signedOut = true; }
    }
    console.log(signedOut ? '0 credentials' : '● OpenCode Go api\n└ 1 credential');
  } else if (args[0] === 'models') {
    console.log('opencode-go/deepseek-v4.1-flash');
    const variants = Object.fromEntries((fixture?.levels ?? ['low', 'max']).map(level => [level, {}]));
    console.log(JSON.stringify({ name: 'DeepSeek', variants }, null, 2));
    if (fixture) {
      console.log('opencode-go/disabled');
      console.log(JSON.stringify({ enabled: false, variants }, null, 2));
    }
  } else if (args[0] === 'export') {
    const reply = mode === 'inspect-context' ? readFileSync(`${process.env.XDG_STATE_HOME}/inspect.json`, 'utf8') : 'ok';
    const variant = fixture ? versionFile('requested', '') : 'max';
    send({ info: { id: sessionID }, messages: [
      { info: { role: 'user', variant, id: fixture?.stale ? 'old' : 'user', sessionID }, parts: [] },
      { info: { ...assistant, ...(fixture && { variant, ...fixture.export }) },
        parts: [{ type: 'text', text: reply }, ...(mode === 'usage' ? [firstStep, lastStep] : [])] },
    ] });
  } else if (args[0] === 'serve') {
    const goConfig = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
    if (mode.startsWith('go-mcp-')) appendFileSync('go-mcp.jsonl', JSON.stringify(goConfig) + '\n');
    const auth = 'Basic ' + Buffer.from(`${process.env.OPENCODE_SERVER_USERNAME}:${process.env.OPENCODE_SERVER_PASSWORD}`).toString('base64');
    let sse;
    function event(type, properties = {}) {
      sse.write(`data: ${JSON.stringify({ type, properties: { sessionID, ...properties } })}\n\n`);
    }
    const server = createServer(async (req, res) => {
      if (req.headers.authorization !== auth) {
        res.writeHead(401).end();
        return;
      }
      const { pathname } = new URL(req.url, 'http://localhost');
      if (pathname === '/mcp') {
        const statuses = Object.fromEntries(Object.keys(goConfig.mcp ?? {}).map(name => [name, {
          status: name === 'sentry' && mode === 'go-mcp-failed' ? 'failed'
            : name === 'sentry' && mode === 'go-mcp-auth' ? 'needs_auth' : 'connected',
        }]));
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(statuses));
      } else if (pathname === '/event') {
        if (mode === 'disconnect-before-connect') {
          res.end();
          return;
        }
        sse = res;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        event('server.connected');
      } else if (pathname.endsWith('/prompt_async')) {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const parsed = JSON.parse(raw);
        if (parsed.model.providerID !== 'opencode-go') {
          res.writeHead(400).end();
          return;
        }
        if (mode === 'go-mcp-oauth') {
          const tool = Object.values(goConfig.mcp)[0];
          const [command, ...args] = tool.command;
          const env = { XDG_STATE_HOME: process.env.XDG_STATE_HOME, ...tool.environment };
          if (!callOAuthMcp({ command, args, env }, 'opencode fixture')) {
            res.writeHead(500).end();
            return;
          }
        }
        if (mode === 'go-mcp-class-cap') {
          const local = goConfig.mcp.docs;
          const [command, ...args] = local.command;
          const result = spawnSync(command, args, { env: { ...process.env, ...local.environment }, timeout: 3000 });
          if (result.status !== 0) return res.writeHead(500).end();
        }
        const reply = mode === 'inspect-context' ? inspectContext(parsed.parts?.[0]?.text ?? '') : 'ok';
        if (mode === 'inspect-context') writeFileSync(`${process.env.XDG_STATE_HOME}/inspect.json`, reply);
        else appendFileSync('go-turn', 'started\n');
        if (mode === 'drop-prompt-ack') {
          res.destroy();
          return;
        }
        res.writeHead(204).end();
        event('session.status', { status: { type: 'busy' } });
        if (mode === 'cap' || mode === 'go-mcp-class-cap') {
          event('session.status', { status: { type: 'retry', action: { reason: 'account_rate_limit' }, next: reset * 1000 } });
        } else if (mode === 'credits') {
          event('session.error', { error: { name: 'CreditsError', data: { statusCode: 401 } } });
        } else if (mode === 'disconnect-after-prompt') {
          sse.end();
        } else if (mode === 'disconnect-after-child-idle') {
          const child = 'ses_go_child';
          event('session.created', { sessionID: child, info: { id: child, parentID: sessionID } });
          event('session.status', { sessionID: child, status: { type: 'busy' } });
          event('session.status', { sessionID: child, status: { type: 'idle' } });
          event('session.idle', { sessionID: child });
          sse.end();
        } else if (mode === 'retry-then-disconnect') {
          event('message.updated', { info: {
            id: 'go-assistant', role: 'assistant',
            error: { name: 'APIError', data: { statusCode: 503, message: 'fixture transport failure' } },
          } });
          event('session.status', { status: {
            type: 'retry', attempt: 1, message: 'fixture retry scheduled', next: Date.now() + 30000,
          } });
          sse.end();
        } else if (mode === 'retry-status-outage') {
          event('session.status', { status: {
            type: 'retry', attempt: 1, message: 'ECONNRESET', next: Date.now() + 30000,
          } });
          sse.end();
        } else {
          if (fixture) {
            const { variant, model } = parsed;
            appendFileSync(join(versionHome, 'requests'), JSON.stringify({ ...model, variant }) + '\n');
            writeFileSync(join(versionHome, 'requested'), variant ?? '');
            event('message.updated', { info: { role: 'user', id: 'user', sessionID, variant } });
            event('session.created', { sessionID: 'child', info: { id: 'child', parentID: sessionID } });
            event('message.updated', { sessionID: 'child', info: { ...assistant, sessionID: 'child', variant: 'low' } });
            for (const patch of fixture.stream ?? [{}]) event('message.updated', { info: { ...assistant, variant, ...patch } });
          } else event('message.updated', { info: { role: 'assistant', id: 'go-assistant' } });
          const part = fields => event('message.part.updated', { part: { messageID: 'go-assistant', sessionID, ...fields } });
          if (mode === 'usage') part(firstStep);
          if (mode === 'usage-private') {
            const child = 'ses.go+child';
            part({ type: 'tool', tool: 'read', callID: 'read-metadata', state: {
              status: 'completed', input: { path: 'notes.txt' }, output: `Read ${sessionID} and ${child}`,
            } });
            event('session.created', { sessionID: child, info: { id: child, parentID: sessionID } });
          } else if (streamTools) {
            const tool = (name, id, state) => part({ type: 'tool', tool: name, callID: id, id, state });
            part({ type: 'text', id: 'go-text', text: 'Working' });
            const input = { command };
            tool('bash', 'first', { status: 'pending', input: {}, raw: 'fixture-private' });
            tool('bash', 'first', { status: 'running', input });
            await observeStream();
            const completed = { status: 'completed', input, output, time: { start: 1, end: 11 }, metadata: { raw: 'fixture-private' } };
            tool('bash', 'first', completed);
            tool('bash', 'first', completed);
            tool('write', 'second', { status: 'error', input: { filePath: 'sample.txt' }, error: 'write failed' });
            tool('task', 'child', { status: 'running', input: { description: 'Review', prompt: 'fixture-private' } });
            if (!streamFailure) tool('task', 'child', { status: 'completed', input: {}, output: 'Child completed' });
            part({ type: 'reasoning', id: 'go-reasoning', text: 'fixture-private' });
            event('message.part.delta', { messageID: 'go-assistant', partID: 'unknown', field: 'text', delta: 'fixture-private' });
           } else if (mode === 'tools') {
             const tool = { type: 'tool', tool: 'bash', callID: 'go-command', input: { command: 'ls' } };
             const update = (call, state) => part({ ...call, state });
             update(tool, { status: 'pending' });
             update(tool, { status: 'running', input: tool.input });
             update(tool, { status: 'completed', input: tool.input, output: 'a.txt' });
             update(tool, { status: 'completed', input: tool.input, output: 'a.txt' });
             update({ type: 'tool', tool: 'read', callID: 'go-read' },
               { status: 'error', input: { path: 'missing.txt' }, error: 'no such file' });
             part({ type: 'text', id: 'go-text', text: 'ok' });
          } else {
            part({ type: 'text', id: 'go-text', text: reply });
          }
          if (streamFailure) event('session.error', { error: { name: 'UnknownError' } });
          else event('session.idle');
        }
      } else {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: sessionID }));
      }
    });
    server.listen(0, '127.0.0.1', () => console.log(`opencode server listening on http://127.0.0.1:${server.address().port}`));
  }
}

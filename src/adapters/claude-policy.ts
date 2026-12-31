import { execFileSync } from 'node:child_process';
import {
  accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync,
  realpathSync, statSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { privateContextRoot } from '../context.js';
import { childPath, resolveExecutable } from '../executables.js';
import { applyClaudeMcpSignIns, canonicalUrl } from '../mcp-auth.js';
import { claudeConfigServers, stdioCommand, type McpConfig, type McpServer } from '../mcp.js';
import { redact } from '../redact.js';
import type { Account, ClaudeRefusalKind, ClaudeSettingsRefusal, Job } from '../types.js';
import { collect, defaultBins, environment, ProviderError } from './process.js';
import { effortSetting, text } from './shared.js';

const claudeRelease = '2.1.333';
const [claudeMajor, claudeMinor, claudePatch] = claudeRelease.split('.');
const supportedRelease = `stable ${claudeRelease} or a later ${claudeMajor}.${claudeMinor} patch`;
const settingsLimit = 256 * 1024;
const settingsFlags = new Set(['--max-turns', '--disallowedTools']);
const sources = new Set(['userSettings', 'projectSettings', 'localSettings', 'flagSettings']);

// In 2.1.333 host-managed mode skips stored OAuth. Pin it off and use the
// private flag settings to keep transport, helpers, and hook locks fixed across reloads.
const lockedHelpers = { apiKeyHelper: '', proxyAuthHelper: '' };
const lockedSettings: Record<string, unknown> = { ...lockedHelpers, disableAllHooks: true };
const lockedEnv = {
  ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
  CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '',
  // Claude Code treats the subscription usage lookup as nonessential traffic.
  // Keep that lookup available in the probe and in the process that runs the turn.
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  DISABLE_FEEDBACK_COMMAND: '1',
  DISABLE_AUTOUPDATER: '1',
  FORCE_AUTOUPDATE_PLUGINS: '0',
  CLAUDE_CODE_DISABLE_FAST_MODE: '1',
  ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  CLAUDE_CODE_CERT_STORE: 'bundled',
  NODE_TLS_REJECT_UNAUTHORIZED: '1',
  ...Object.fromEntries([
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
    'CLAUDE_CODE_HTTP_PROXY', 'CLAUDE_CODE_HTTPS_PROXY', 'CLAUDE_CODE_PROXY_URL',
    'CLAUDE_CODE_PROXY_HOST', 'CLAUDE_CODE_HOST_HTTP_PROXY_PORT', 'CLAUDE_CODE_HOST_SOCKS_PROXY_PORT',
    'CLAUDE_CODE_PROXY_RESOLVES_HOSTS', 'CLAUDE_CODE_PROXY_AUTHENTICATE', 'CLAUDE_CODE_ENABLE_PROXY_AUTH_HELPER',
    'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_OPTIONS',
    'CLAUDE_CODE_CLIENT_CERT', 'CLAUDE_CODE_CLIENT_KEY', 'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
    'ANTHROPIC_UNIX_SOCKET', 'CLAUDE_CODE_RUNNER_MODEL_SOCKET',
    'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_OAUTH_SCOPES',
    'CLAUDE_CODE_OAUTH_CLIENT_ID', 'CLAUDE_CODE_HOST_CREDS_FILE', 'CLAUDE_CODE_HOST_AUTH_ENV_VAR',
    'CLAUDE_CODE_API_BASE_URL', 'CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL', 'CLAUDE_CODE_CUSTOM_OAUTH_URL',
    'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
    'CLAUDE_CODE_LAUNCHER_RUNS_API_KEY_HELPER', 'CLAUDE_CODE_SUBSCRIPTION_TYPE', 'CLAUDE_CODE_ORGANIZATION_UUID',
    'CLAUDE_CODE_MANAGED_SETTINGS_PATH', 'CLAUDE_CODE_REMOTE_SETTINGS_PATH',
    'CLAUDE_CODE_MOCK_REMOTE_SETTINGS', 'CLAUDE_CODE_DISABLE_ADMIN_ENV_UNION', 'XDG_CONFIG_HOME',
    'CLAUDE_BG_AUTH_SNAPSHOT_PATH', 'CCR_OAUTH_TOKEN_FILE', 'ANTHROPIC_FEDERATION_RULE_ID',
    'ANTHROPIC_PROFILE', 'ANTHROPIC_CONFIG_DIR', 'USE_LOCAL_OAUTH', 'USE_STAGING_OAUTH',
    'CLAUDE_LOCAL_OAUTH_API_BASE', 'CLAUDE_LOCAL_OAUTH_APPS_BASE', 'CLAUDE_LOCAL_OAUTH_CONSOLE_BASE',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_MANTLE',
    'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_GATEWAY', 'CLAUDE_CODE_USE_ANTHROPIC_AWS',
    'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  ].map(key => [key, ''])),
};
const credential = /(?:API_KEY|AUTH_TOKEN|OAUTH|CREDENTIAL|IDENTITY_TOKEN|_PROFILE$)/i;
const routingEnv = /^(?:_?ANTHROPIC_|_?CLAUDE_(?:CODE_)?(?:CONFIG_DIR|SECURESTORAGE|HOST_|USE_|SKIP_.*_AUTH|.*(?:PROXY|OAUTH|AUTH_ENV|ENDPOINT|BASE_URL|CERT|TLS|SOCKET|SETTINGS_PATH|CREDS|EXTRA_BODY|EXTRA_METADATA))|AWS_|AZURE_|GOOGLE_|VERTEX_|CLOUD_ML_|.*_PROXY$|SSL_CERT_|NODE_(?:OPTIONS|TLS_|EXTRA_CA_)|BUN_TLS_|OPENSSL_CONF$|HOSTALIASES$|LOCALDOMAIN$|RES_OPTIONS$)/i;
const routingSetting = /^(?:apiKeyHelper|proxyAuthHelper|awsAuthRefresh|awsCredentialExport|gcpAuthRefresh|processWrapper|forceLoginMethod|forceLoginOrgUUID|policyHelpers|managedSourcesBehavior|fallbackModel|modelOverrides)$/i;
const executionSettings = ['hooks', 'mcpServers', 'enableAllProjectMcpServers',
  'enabledMcpjsonServers', 'disabledMcpjsonServers'] as const;
const executionSetting = new RegExp(`^(?:${executionSettings.join('|')})$`, 'i');
const accountEnv = ['HOME', 'USER', 'PATH'];

type Settings = Record<string, unknown>;
export function dictionary(value: unknown): value is Settings {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function claudeRefusal(reason: string, claudeRefusalKind: ClaudeRefusalKind = 'route_policy',
  claudeSettingsRefusal?: ClaudeSettingsRefusal) {
  return new ProviderError({ outcome: 'other', reason: `Claude route policy: ${reason}`, claudeRefusalKind,
    ...(claudeSettingsRefusal && { claudeSettingsRefusal }) });
}

export function formatInspectCause(error: unknown, fallback?: { op?: string; path?: string }): string {
  const record = error && typeof error === 'object' ? error as Record<string, unknown> : undefined;
  const info = record?.info && typeof record.info === 'object' ? record.info as Record<string, unknown> : undefined;
  const op = text(info?.syscall) ?? text(record?.syscall) ?? fallback?.op;
  const rawPath = text(info?.path) ?? text(record?.path) ?? fallback?.path;
  const path = rawPath ? redact(rawPath).replace(/[\r\n]+/g, ' ') : undefined;
  const infoCode = text(info?.code);
  const errCode = text(record?.code);
  const code = infoCode && errCode && infoCode !== errCode ? `${errCode}/${infoCode}` : (infoCode ?? errCode);
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const keychain = /^SecKeychain\w+ failed: OSStatus (-?\d{1,6})\b/.exec(message);
  const detail = code ?? (keychain ? `OSStatus ${Number(keychain[1])}` : 'unknown error');
  const subject = [op, path].filter(Boolean).join(' ');
  return subject ? `${subject}: ${detail}` : detail;
}

// A busy host can time out the CLI or fail the passwd lookup. Those are outages to retry, not route policy.
export function claudeOutage(reason: string) {
  return new ProviderError({ outcome: 'outage', reason: `Claude preflight: ${reason}` });
}

// ponytail: the process user never changes, so one successful passwd lookup serves every run.
let cachedUser: { username: string; homedir: string } | undefined;
const currentUser = () => cachedUser ??= userInfo();

function cannotInspect(error: unknown, fallback?: { op?: string; path?: string }) {
  const cause = formatInspectCause(error, fallback);
  if (cause.includes('uv_os_get_passwd')) return claudeOutage(`could not look up the current user (${cause}). Retry shortly.`);
  return claudeRefusal(`cannot inspect Claude settings safely (${cause}). Check workspace and account file permissions.`);
}

function invalidSettings(source: string) {
  return claudeRefusal(`${source} settings must be readable JSON in a bounded regular file. Check the settings path and contents.`);
}

function invalidMcpConfig() {
  return claudeRefusal('host MCP config must be readable JSON in a bounded regular file or inline JSON object. Check the MCP config path and contents.');
}

function untrustedMcpConfig() {
  return claudeRefusal('nonempty host MCP configs must use inline JSON or a private operator-owned absolute file outside the workspace and any Git checkout.');
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function within(root: string, path: string) {
  const part = relative(root, path);
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}

function sameIdentity(a: BigIntStats, b: BigIntStats) {
  return a.ino > 0n && a.dev === b.dev && a.ino === b.ino;
}

function fileSignature({ dev, ino, size, ctimeNs, mtimeNs }: BigIntStats) {
  return [dev, ino, size, ctimeNs, mtimeNs].join(':');
}

function readBoundedFd(fd: number, limit: number): Buffer | undefined {
  const bytes = Buffer.alloc(limit + 1);
  let size = 0;
  for (;;) {
    const count = readSync(fd, bytes, size, bytes.length - size, null);
    if (!count) break;
    size += count;
  }
  if (size > limit) return undefined;
  return bytes.subarray(0, size);
}

function readSettings(path: string, root: string, source: string, optional = false, userHome?: string) {
  let file = path;
  try {
    const link = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (optional && !link) return;
    if (!link) throw invalidSettings(source);
    let initial = link;
    const shared = link.isSymbolicLink() && userHome !== undefined;
    if (shared) {
      try {
        file = realpathSync(path);
        initial = lstatSync(file, { bigint: true });
        if (!within(realpathSync(userHome), file) || !initial.isFile() ||
            initial.uid !== BigInt(process.getuid!()) || (initial.mode & 0o022n)) throw new Error();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ERR_SYSTEM_ERROR' || code === 'EACCES' || code === 'EPERM') {
          throw cannotInspect(error, { path: file });
        }
        throw claudeRefusal('account user settings.json must link to a regular file you own under your home directory, with group and other write access disabled.');
      }
    } else if (!initial.isFile() || !within(root, realpathSync(path))) {
      throw invalidSettings(source);
    }
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd, { bigint: true });
      if (!info.isFile() || info.size > BigInt(settingsLimit) || !sameIdentity(initial, info) ||
          (shared ? realpathSync(path) !== file || info.uid !== initial.uid || (info.mode & 0o022n)
            : !within(root, realpathSync(path)))) throw invalidSettings(source);
      const bytes = readBoundedFd(fd, settingsLimit);
      const signature = fileSignature(info);
      if (!bytes || fileSignature(fstatSync(fd, { bigint: true })) !== signature) throw invalidSettings(source);
      return { settings: parseSettings(bytes.toString('utf8'), source), info, signature };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw cannotInspect(error, { path: file });
  }
}

function parseSettings(value: string, source: string): Settings {
  try {
    if (Buffer.byteLength(value) > settingsLimit) throw invalidSettings(source);
    const data: unknown = JSON.parse(value);
    if (!dictionary(data)) throw invalidSettings(source);
    return data;
  } catch {
    throw invalidSettings(source);
  }
}

type HostMcpConfig = { config: McpConfig; source: string; empty: boolean };

function parseMcpConfig(value: string): HostMcpConfig {
  try {
    if (Buffer.byteLength(value) > settingsLimit) throw invalidMcpConfig();
    const data: unknown = JSON.parse(value);
    if (!dictionary(data) || !Object.keys(data).every(key => key === 'mcpServers')) throw invalidMcpConfig();
    const servers = data.mcpServers === undefined ? {} : data.mcpServers;
    if (!dictionary(servers) || !Object.values(servers).every(dictionary)) throw invalidMcpConfig();
    return { config: { mcpServers: servers }, source: value, empty: Object.keys(servers).length === 0 };
  } catch {
    throw invalidMcpConfig();
  }
}

// The source has already passed JSON.parse. Whole string tokens keep quoted
// delimiters out of the depth count, and repeated keys have the same last-wins rule.
function rawJsonMembers(source: string) {
  const members = new Map<string, { member: string; value: string }>();
  let depth = 0;
  let name: string | undefined;
  let memberStart = 0;
  let valueStart = 0;
  for (const { 0: token, index } of source.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\]:,]/g)) {
    if (depth === 1) {
      if (name === undefined && token.startsWith('"')) {
        name = JSON.parse(token);
        memberStart = index;
      } else if (token === ':') {
        valueStart = index + 1;
      } else if (name !== undefined && (token === ',' || token === '}')) {
        members.set(name, {
          member: source.slice(memberStart, index).trimEnd(),
          value: source.slice(valueStart, index).trim(),
        });
        name = undefined;
      }
    }
    if (token === '{' || token === '[') depth++;
    if (token === '}' || token === ']') depth--;
  }
  return members;
}

function serializeMcpConfig(config: McpConfig | undefined, host: HostMcpConfig | undefined): string {
  const resolved = config ? applyClaudeMcpSignIns(config) : { mcpServers: {} };
  if (!host || host.empty) return JSON.stringify(resolved);
  const hostServers = rawJsonMembers(host.source).get('mcpServers');
  if (!hostServers) throw invalidMcpConfig();
  const raw = rawJsonMembers(hostServers.value);
  const members = Object.entries(resolved.mcpServers).map(([name, server]) => {
    // The merge and sign-in substitution retain the original object for entries they keep.
    if (server === host.config.mcpServers[name]) {
      const original = raw.get(name);
      if (!original) throw invalidMcpConfig();
      return original.member;
    }
    return `${JSON.stringify(name)}:${JSON.stringify(server)}`;
  });
  return `{"mcpServers":{${members.join(',')}}}`;
}

// Servers an ACP host supplies with the session are explicit inline host definitions.
function acpMcpConfig(servers: McpServer[]): McpConfig {
  return { mcpServers: Object.fromEntries(servers.map(({ name, ...server }) => {
    if (server.type === 'http') return [name, server];
    const [command, ...args] = stdioCommand(server);
    return [name, { type: server.type, command, args, env: server.env }];
  })) };
}

function assertNoSymlinkComponents(targetPath: string, stopAt?: string) {
  let current = targetPath;
  for (;;) {
    if (stopAt !== undefined && current === stopAt) break;
    const info = lstatSync(current, { bigint: true });
    if (info.isSymbolicLink()) {
      const allowedDarwinRoot = stopAt === undefined && process.platform === 'darwin' &&
        ((current === '/var' && realpathSync(current) === '/private/var') ||
         (current === '/tmp' && realpathSync(current) === '/private/tmp'));
      if (!allowedDarwinRoot) throw invalidMcpConfig();
    }
    const parent = dirname(current);
    if (parent === current) {
      if (stopAt !== undefined) throw invalidMcpConfig();
      break;
    }
    current = parent;
  }
}

type ProjectSettings = Extract<ClaudeSettingsRefusal, { source: 'project' }>;

function inspectSettings(settings: Settings, source: string, allowAccountHooks = false, project?: ProjectSettings, inHome = false) {
  if (settings.env !== undefined && !dictionary(settings.env)) throw invalidSettings(source);
  const keys = Object.keys(settings).filter(key => routingSetting.test(key));
  for (const [key, value] of Object.entries(settings.env ?? {})) {
    if (typeof value !== 'string') throw invalidSettings(source);
    const upper = key.toUpperCase();
    if (routingEnv.test(key) || Object.hasOwn(lockedEnv, upper) || accountEnv.includes(upper)) keys.push(key);
  }
  if (keys.some(key => credential.test(key) || /apiKeyHelper/i.test(key))) {
    throw claudeRefusal(`remove credentials and credential helpers from ${source} settings and sign in to the selected Claude configuration directory.`);
  }
  if (keys.length) throw claudeRefusal(`remove provider, endpoint, proxy, or TLS overrides from ${source} settings.`);
  const blockedKey = Object.keys(settings).find(key => executionSetting.test(key) && !(allowAccountHooks && key === 'hooks'));
  if (blockedKey) {
    const key = executionSettings.find(allowed => allowed === blockedKey);
    const refusal = claudeRefusal(`remove hooks and MCP server settings from ${source} settings.`, 'route_policy',
      project && { ...project, key });
    if (inHome) refusal.failure.claudeHomeSettings = true;
    throw refusal;
  }
}

function linkedMainRoot(dotGit: boolean, query: (...args: string[]) => string): string | undefined {
  const top = ['--path-format=absolute', '--show-toplevel'];
  // Keep the standalone check first for separate metadata and typical bare repositories.
  if (!dotGit) {
    const bare = query('--is-bare-repository');
    if (bare === 'true') return;
    if (bare !== 'false') throw new Error();
    return query(...top);
  }

  // A normal .git directory can answer both questions in one Git process.
  let result: string;
  try {
    result = query('--is-bare-repository', ...top);
  } catch (error) {
    // A bare repository can itself be named .git. A failed --show-toplevel
    // is never proof of that. Require a successful independent confirmation.
    if (error instanceof Error && 'status' in error && error.status === 128 &&
        'stdout' in error && error.stdout === 'true\n' && query('--is-bare-repository') === 'true') return;
    throw error;
  }
  const lines = result.split('\n');
  if (lines.length !== 2 || lines[0] !== 'false') throw new Error();
  return lines[1];
}

function gitCheckoutRoots(cwd: string, gitEnvironment: () => NodeJS.ProcessEnv, roots?: Set<string>): { forbidden: string[]; mainCheckouts: string[] } {
  const ancestors = roots ?? new Set<string>();
  if (!roots) {
    for (let dir = cwd; !ancestors.has(dir); dir = dirname(dir)) ancestors.add(dir);
  }
  if (![...ancestors].some(root => exists(join(root, '.git')))) {
    return { forbidden: [cwd], mainCheckouts: [] };
  }
  try {
    const gitBin = resolveExecutable('git', cwd);
    if (!gitBin) throw new Error();
    const gitEnv = gitEnvironment();
    const env = { ...gitEnv, PATH: childPath(gitEnv.PATH, cwd) };
    const runGit = (directory: string, args: string[]) => execFileSync(gitBin, [
      '--no-optional-locks', '-c', 'core.fsmonitor=false', ...args,
    ], {
      cwd: directory, env, timeout: 2000, maxBuffer: 8192, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8',
    }).replace(/\n$/, '');
    const raw = runGit(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir']);
    const lines = raw.split('\n');
    if (lines.length !== 3 || lines.some(line => !isAbsolute(line))) throw new Error();
    const [toplevel, gitDir, commonDir] = lines.map(line => realpathSync(line));
    if (!within(toplevel, cwd)) throw new Error();
    const forbidden = [cwd, toplevel, gitDir, commonDir];
    if (gitDir === commonDir) return { forbidden, mainCheckouts: [] };

    // Linked worktree: distinguish bare repos from non-bare repos and verify the main checkout root.
    const dotGit = basename(commonDir) === '.git';
    const commonToplevelRaw = linkedMainRoot(dotGit, (...args) =>
      runGit(commonDir, ['--git-dir', commonDir, 'rev-parse', ...args]));
    if (commonToplevelRaw === undefined) return { forbidden, mainCheckouts: [] };
    if (!isAbsolute(commonToplevelRaw)) throw new Error();
    const mainCheckouts = new Set<string>();
    const commonToplevel = realpathSync(commonToplevelRaw);
    if (commonToplevel !== commonDir) {
      const rootInfo = runGit(commonToplevel, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir']);
      const rootPaths = rootInfo.split('\n');
      if (rootPaths.length !== 2 || rootPaths.some(path => !isAbsolute(path))) throw new Error();
      const [root, rootGitDir] = rootPaths.map(path => realpathSync(path));
      if (root !== commonToplevel || rootGitDir !== commonDir) throw new Error();
      mainCheckouts.add(root);
    }
    // Without an explicit core.worktree, --show-toplevel above reports its own cwd.
    if (dotGit) mainCheckouts.add(dirname(commonDir));
    if (!mainCheckouts.size) throw new Error();
    return { forbidden: [...forbidden, ...mainCheckouts], mainCheckouts: [...mainCheckouts] };
  } catch {
    throw claudeRefusal('cannot verify linked-worktree settings. Check the workspace Git metadata.');
  }
}

// Git keeps no record of a checkout attached through a .git file, so the workspace cannot list every
// checkout of its repository. Ask the file instead: no ancestor may be a working tree or a Git directory.
function insideGit(path: string) {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    if (exists(join(dir, '.git'))) return true;
    if (exists(join(dir, 'HEAD')) && (exists(join(dir, 'objects')) || exists(join(dir, 'commondir')))) return true;
    if (dir === dirname(dir)) return false;
  }
}

function readMcpConfigFile(value: string, cwd: string, gitEnvironment: () => NodeJS.ProcessEnv, hasWorkspace: boolean): HostMcpConfig {
  if (value.trim() !== value || value.split('/').includes('..') || value.split(sep).includes('..')) {
    throw invalidMcpConfig();
  }
  const absolute = isAbsolute(value);
  const path = absolute ? resolve(value) : resolve(cwd, value);
  if (!absolute && (!within(cwd, path) || path === cwd)) throw invalidMcpConfig();
  try {
    assertNoSymlinkComponents(path, absolute ? undefined : cwd);
    const dir = dirname(path);
    const dirBefore = lstatSync(dir, { bigint: true });
    if (!dirBefore.isDirectory()) throw invalidMcpConfig();
    const initial = lstatSync(path, { bigint: true });
    if (!initial.isFile()) throw invalidMcpConfig();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const dirAfter = lstatSync(dir, { bigint: true });
      const info = fstatSync(fd, { bigint: true });
      if (!dirAfter.isDirectory() || !sameIdentity(dirBefore, dirAfter) ||
          !info.isFile() || info.size > BigInt(settingsLimit) || !sameIdentity(initial, info)) {
        throw invalidMcpConfig();
      }
      const realPath = realpathSync(path);
      const realDir = realpathSync(dir);
      if (realPath !== join(realDir, basename(path))) throw invalidMcpConfig();
      if (!absolute && !within(cwd, realPath)) throw invalidMcpConfig();
      const bytes = readBoundedFd(fd, settingsLimit);
      if (!bytes) throw invalidMcpConfig();
      const host = parseMcpConfig(bytes.toString('utf8'));
      if (host.empty) return host;
      if (!absolute) throw untrustedMcpConfig();
      const uid = process.getuid?.();
      if (typeof uid !== 'number' || !Number.isSafeInteger(uid) || uid < 0) throw untrustedMcpConfig();
      if (info.uid !== BigInt(uid) || (info.mode & 0o022n) !== 0n ||
          dirAfter.uid !== BigInt(uid) || (dirAfter.mode & 0o077n) !== 0n) {
        throw untrustedMcpConfig();
      }
      const forbidden = hasWorkspace ? gitCheckoutRoots(cwd, gitEnvironment).forbidden : [cwd];
      if (forbidden.some(root => within(root, realPath)) || insideGit(realPath)) throw untrustedMcpConfig();
      return host;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw invalidMcpConfig();
  }
}

function readMcpConfig(value: string, cwd: string, gitEnvironment: () => NodeJS.ProcessEnv, hasWorkspace: boolean): HostMcpConfig {
  return /^\s*[\[{]/.test(value)
    ? parseMcpConfig(value)
    : readMcpConfigFile(value, cwd, gitEnvironment, hasWorkspace);
}

export function readHostMcpConfig(value: string, cwd: string, gitEnv: NodeJS.ProcessEnv): McpConfig {
  return readMcpConfig(value, cwd, () => gitEnv, true).config;
}

function hostOptions(account: Account, job: Job | undefined, cwd: string) {
  const forwarded: string[] = [];
  let settings: Settings | undefined;
  let mcpConfig: HostMcpConfig | undefined;
  const args = job?.claudeArgs ?? ['--disallowedTools', 'AskUserQuestion'];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    const equal = arg.indexOf('=');
    const flag = equal < 0 ? arg : arg.slice(0, equal);
    if (flag === '--strict-mcp-config' && equal < 0) continue;
    if (flag !== '--settings' && flag !== '--mcp-config' && !settingsFlags.has(flag)) {
      throw claudeRefusal('use a supported Claude host flag.');
    }
    const value = equal < 0 ? args[++index] : arg.slice(equal + 1);
    if (!value || value.startsWith('-') || value.includes('\0')) throw claudeRefusal('supply a value for each Claude host flag.');
    if (flag === '--mcp-config') {
      if (mcpConfig) throw claudeRefusal('supply --mcp-config only once.');
      mcpConfig = readMcpConfig(value, cwd, () => environment(account), Boolean(job));
      continue;
    }
    if (flag !== '--settings') {
      forwarded.push(flag, value);
      continue;
    }
    if (settings) throw claudeRefusal('supply --settings only once.');
    // An explicit absolute path may come from the embedding host. A relative path
    // must stay inside the workspace. In both cases disallow symlink indirection.
    if (/^\s*[\[{]/.test(value)) {
      settings = parseSettings(value, 'host');
    } else {
      const path = resolve(cwd, value);
      try {
        const root = isAbsolute(value) ? realpathSync(dirname(path)) : cwd;
        if (isAbsolute(value) || within(root, path)) settings = readSettings(path, root, 'host')?.settings;
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        throw cannotInspect(error, { path });
      }
    }
    if (!settings) throw invalidSettings('host');
    inspectSettings(settings, 'host');
  }
  return { forwarded, settings, mcpConfig };
}

function exists(path: string) {
  try { lstatSync(path); return true; } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

function checkManaged(home: string) {
  const directory = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code';
  const candidates = [join(directory, 'managed-settings.json'), join(directory, 'managed-settings.d'),
    join(home, 'remote-settings.json')];
  if (process.platform === 'darwin') {
    const base = '/Library/Managed Preferences';
    const plist = 'com.anthropic.claudecode.plist';
    candidates.push(join(base, plist), join(base, currentUser().username, plist));
  } else if (process.platform !== 'linux' || process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) {
    throw claudeRefusal('managed settings cannot be verified on this platform.');
  }
  if (candidates.some(exists)) {
    throw claudeRefusal('managed settings are unsupported. Use an unmanaged Claude configuration.');
  }
}

function localSettings(account: Account, cwd: string, workspace: boolean, userHome: string, inspectEffort: (settings: Settings) => void) {
  checkManaged(account.home);
  const user = readSettings(join(account.home, 'settings.json'), account.home, 'account user', true, userHome);
  if (user) inspectEffort(user.settings);
  if (user) inspectSettings(user.settings, 'account user', true);
  if (!workspace) return;
  const homeRoot = exists(userHome) ? realpathSync(userHome) : undefined;
  const hostHome = user ? homeRoot : undefined;
  let sharedHomeSignature: string | undefined;
  const roots = new Set<string>();
  for (let dir = cwd; !roots.has(dir); dir = dirname(dir)) roots.add(dir);
  for (const root of roots) {
    for (const [name, source] of [['settings.json', 'project'], ['settings.local.json', 'project-local']] as const) {
      const candidate = readSettings(join(root, '.claude', name), root, source, true);
      if (!candidate) continue;
      // This ancestor can be the account's shared user settings. A project source
      // in Claude's own settings readback is still inspected as project settings.
      const sharedHomeCandidate = root === hostHome && root !== cwd && source === 'project' && user &&
        sameIdentity(user.info, candidate.info);
      if (sharedHomeCandidate &&
          candidate.info.uid === BigInt(process.getuid!()) && !(candidate.info.mode & 0o022n) &&
          user.signature === candidate.signature) {
        sharedHomeSignature = candidate.signature;
        continue;
      }
      const project: ProjectSettings | undefined = sharedHomeCandidate ? undefined : {
        source: 'project', path: root === cwd ? `.claude/${name}` : root === hostHome ? `~/.claude/${name}` : undefined,
      };
      inspectEffort(candidate.settings);
      inspectSettings(candidate.settings, source, false, project, root === homeRoot && root !== cwd);
    }
  }
  const { mainCheckouts } = gitCheckoutRoots(cwd, () => environment(account), roots);
  for (const checkout of mainCheckouts) {
    if (roots.has(checkout)) continue;
    const local = readSettings(join(checkout, '.claude', 'settings.local.json'), checkout, 'main checkout local', true);
    if (local) inspectEffort(local.settings);
    if (local) inspectSettings(local.settings, 'main checkout local', false, { source: 'project' });
  }
  return sharedHomeSignature;
}

function resolveBinary(account: Account, cwd?: string) {
  const resolved = resolveExecutable(account.bin ?? defaultBins.claude, cwd);
  if (resolved) {
    try {
      const bin = realpathSync(resolved);
      accessSync(bin, constants.X_OK);
      if (statSync(bin).isFile()) return bin;
    } catch { /* Report the existing setup refusal if the selected executable changed. */ }
  }
  throw claudeRefusal(`cannot start CLI. Requires Claude Code ${supportedRelease}.`);
}

function versionParts(value: unknown) {
  return typeof value === 'string'
    ? /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})([-+][a-z0-9.+-]{1,48})?$/i.exec(value)
    : null;
}

export function verifyClaudeVersion(reported: unknown, expected: string) {
  if (reported !== expected) {
    throw claudeRefusal(`the execution CLI reported version ${versionParts(reported)?.[0] ?? 'unknown'}. Expected ${expected} from --version.`);
  }
}

function binaryChanged() {
  return claudeRefusal('the selected CLI executable changed or could not be verified. Retry the route.');
}

function fileIdentity(path: string) {
  try {
    return fileSignature(statSync(path, { bigint: true }));
  } catch {
    throw binaryChanged();
  }
}

export function claudeLaunchPolicy(account: Account, job?: Job, explicitEffort = false) {
  const bin = resolveBinary(account, job?.cwd);
  const signature = fileIdentity(bin);
  let home: string;
  let cwd: string | undefined;
  try {
    home = resolve(account.home);
    if (exists(home)) home = realpathSync(home);
    cwd = job ? realpathSync(job.cwd) : undefined;
  } catch {
    throw claudeRefusal('check the selected Claude configuration and workspace directories, then sign in again.');
  }
  const selected = { ...account, bin, home };
  const { forwarded, settings, mcpConfig: hostMcp } = hostOptions(selected, job, cwd ?? home);
  const flagMcp = hostMcp?.config;
  let mcpConfig = flagMcp ?? (job?.mcpServers?.length ? acpMcpConfig(job.mcpServers) : undefined);
  if (flagMcp && (job?.classMcpServers?.length || job?.classAppResources?.length)) {
    const additions = acpMcpConfig(job.classMcpServers ?? []).mcpServers;
    // Only replace entries still matching the host snapshot read by the shim.
    const original = new Map(claudeConfigServers(flagMcp).servers.map(server => [server.name, server]));
    const appResources = new Set(job.classAppResources);
    const added = new Set<string>();
    mcpConfig = { mcpServers: { ...flagMcp.mcpServers } };
    for (const [name, server] of Object.entries(additions)) {
      const replaced = job.classReplaced?.includes(name) && original.has(name) &&
        isDeepStrictEqual(original.get(name), job.hostMcpServers?.find(entry => entry.name === name));
      if (!Object.hasOwn(mcpConfig.mcpServers, name) || replaced) {
        mcpConfig.mcpServers[name] = server;
        added.add(name);
      }
    }
    if (appResources.size) {
      // Claude also accepts SSE entries that the shim's host snapshot skips.
      for (const [name, raw] of Object.entries(mcpConfig.mcpServers)) {
        if (added.has(name) || !dictionary(raw)) continue;
        const { type, url } = raw;
        if ((type !== 'http' && type !== 'sse') || typeof url !== 'string') continue;
        const canonical = canonicalUrl(url);
        if (canonical && appResources.has(canonical)) delete mcpConfig.mcpServers[name];
      }
    }
  }
  let env: Record<string, string>;
  try {
    const inherited = environment(selected);
    env = {
      ...lockedEnv,
      HOME: inherited.HOME ?? currentUser().homedir,
      USER: inherited.USER ?? currentUser().username,
      PATH: childPath(inherited.PATH, cwd),
      CLAUDE_CONFIG_DIR: home,
      CLAUDE_SECURESTORAGE_CONFIG_DIR: home,
    };
  } catch (error) {
    throw cannotInspect(error, { op: 'userInfo' });
  }

  // The preflight binding also checks this snapshot before and during execution.
  let effortOverride = effortSetting('claude', settings, explicitEffort);
  let sharedHomeSignature: string | null | undefined;
  function verify(cwd: string) {
    if (resolveBinary(account, job?.cwd) !== bin || fileIdentity(bin) !== signature) throw binaryChanged();
    try {
      const current = localSettings(selected, cwd, Boolean(job), env.HOME, source => {
        effortOverride ||= effortSetting('claude', source, explicitEffort);
      }) ?? null;
      if (sharedHomeSignature !== undefined && current !== sharedHomeSignature) {
        throw claudeRefusal('shared Claude home settings changed during the check. Retry the route.');
      }
      sharedHomeSignature = current;
      if ((exists(home) && realpathSync(home) !== home) || realpathSync(cwd) !== cwd) {
        throw claudeRefusal('the workspace or account directory changed. Check the route and retry.');
      }
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw cannotInspect(error);
    }
  }

  async function use<T>(signal: AbortSignal | undefined, operation: (launch: ClaudeLaunch) => Promise<T>) {
    const { root: dir, cleanup } = await privateContextRoot('switchboard-claude-', cwd ?? home, home);
    try {
      const workdir = cwd ?? dir;
      verify(workdir);
      const version = await collect(selected, ['--version'], { cwd: dir, signal, maxOutputBytes: 1024 });
      if (version.aborted) throw claudeRefusal('version check was cancelled.');
      const reported = /^(\S+) \(Claude Code\)$/.exec(version.output.trim())?.[1];
      const parts = versionParts(reported);
      if (version.code !== 0 || version.timedOut || !parts || parts[4] ||
          parts[1] !== claudeMajor || parts[2] !== claudeMinor || Number(parts[3]) < Number(claudePatch)) {
        throw claudeRefusal(`installed version ${parts?.[0] ?? 'unknown'}. Requires ${supportedRelease}.`);
      }
      const path = join(dir, 'settings.json');
      writeFileSync(
        path,
        JSON.stringify({ ...settings, ...lockedHelpers, disableAllHooks: true, env: { ...settings?.env as Settings, ...env } }),
        { mode: 0o600, flag: 'wx' },
      );
      const mcpPath = join(dir, 'mcp-config.json');
      writeFileSync(mcpPath, serializeMcpConfig(mcpConfig, hostMcp), {
        mode: 0o600, flag: 'wx',
      });
      verify(workdir);
      return await operation({
        account: selected,
        cwd: workdir,
        version: parts[0],
        explicitEffort,
        get effortOverride() { return effortOverride; },
        settingsArgs: ['--settings', path],
        mcpArgs: ['--strict-mcp-config', '--mcp-config', mcpPath],
        forwarded,
        env,
        verify: () => verify(workdir),
      });
    } finally {
      await cleanup();
    }
  }

  return { accountId: account.id, use };
}

export type ClaudeLaunchPolicy = ReturnType<typeof claudeLaunchPolicy>;
export type ClaudeLaunch = {
  explicitEffort: boolean;
  effortOverride?: string;
  account: Account;
  cwd: string;
  version: string;
  settingsArgs: string[];
  mcpArgs: string[];
  forwarded: string[];
  env: Record<string, string>;
  verify: () => void;
};

export function verifyClaudeSettings(response: Settings, policy: ClaudeLaunch) {
  if ((response.served_settings_state !== 'ineligible') || response.remote_control_policy_lock_reason != null ||
      (response.errors !== undefined && (!Array.isArray(response.errors) || response.errors.length))) {
    throw claudeRefusal('managed or invalid settings could not be cleared. Check Claude settings and use an unmanaged account.');
  }
  if (!dictionary(response.effective) || !dictionary(response.effective.env) || !Array.isArray(response.sources) ||
      !dictionary(response.applied) || response.applied.apiProvider !== 'firstParty') {
    throw claudeRefusal('the CLI did not confirm complete first-party settings.');
  }
  function hasLock(settings: Settings) {
    const env = settings.env;
    return dictionary(env) && Object.entries(policy.env).every(([key, value]) => env[key] === value) &&
      Object.entries(lockedHelpers).every(([key, value]) => settings[key] === value);
  }
  function stripLocked(settings: Settings): Settings {
    return {
      ...Object.fromEntries(Object.entries(settings).filter(([key]) => !Object.hasOwn(lockedSettings, key))),
      ...(settings.env !== undefined && {
        env: Object.fromEntries(
          Object.entries(dictionary(settings.env) ? settings.env : {}).filter(([key]) => !Object.hasOwn(policy.env, key)),
        ),
      }),
    };
  }
  const seen = new Set<string>();
  let override = effortSetting('claude', response.effective, policy.explicitEffort);
  let accountSettings: Settings | undefined;
  for (const source of response.sources) {
    if (!dictionary(source) || typeof source.source !== 'string' || !sources.has(source.source) ||
        seen.has(source.source) || !dictionary(source.settings)) {
      throw claudeRefusal('the CLI returned unsupported or incomplete settings sources.');
    }
    override ||= effortSetting('claude', source.settings, policy.explicitEffort);
    seen.add(source.source);
    if (source.source === 'flagSettings') {
      if (!hasLock(source.settings)) {
        throw claudeRefusal('the CLI did not apply the host transport and credential settings.');
      }
      if (source.settings.disableAllHooks !== true) {
        throw claudeRefusal('the CLI did not apply the locked hook disable setting.');
      }
      inspectSettings(stripLocked(source.settings), 'loaded Claude');
    } else if (source.source === 'userSettings') {
      accountSettings = source.settings;
      inspectSettings(accountSettings, 'loaded Claude', true);
    } else {
      inspectSettings(source.settings, 'loaded Claude', false, { source: 'project' });
    }
  }
  if (!seen.has('flagSettings') || !hasLock(response.effective)) {
    throw claudeRefusal('the CLI did not confirm the locked transport and credential settings.');
  }
  if (response.effective.disableAllHooks !== true) {
    throw claudeRefusal('the CLI did not confirm the locked hook disable setting.');
  }
  // Inspect keys that could differ from the exact host entries (including aliases
  // and different case). Effective hooks may only come from the account source.
  const accountHooksMatch = accountSettings !== undefined && Object.hasOwn(accountSettings, 'hooks') &&
    isDeepStrictEqual(accountSettings.hooks, response.effective.hooks);
  inspectSettings(stripLocked(response.effective), 'effective Claude', accountHooksMatch);
  return override;
}

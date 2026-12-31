// The settings server is long-lived and is often started from an agent session or a shell that
// carries tokens (MULTICA_TOKEN, CLAUDE_CODE_OAUTH_*, *_API_KEY) and stray settings such as an
// empty SSL_CERT_FILE. It keeps only the variables below. docs/configuration.md lists them too.
import { lockedNetworkEnv } from './mcp-network.js';

export const serverEnvNames: readonly string[] = [
  // Who and where: the account, its home, locale and the search path for the provider CLIs.
  'HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'TMPDIR', 'TZ', 'LANG',
  // Where Switchboard and the provider CLIs keep their config, state and sign-ins.
  'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME',
  // Network and certificate settings. The settings page warns about the ones that override TLS or DNS.
  ...Object.keys(lockedNetworkEnv), 'NO_PROXY', 'no_proxy',
  // Platform details: macOS text encoding, WSL detection, and the Windows system folders.
  '__CF_USER_TEXT_ENCODING', 'WSL_DISTRO_NAME', 'WSL_INTEROP',
  'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP',
];
export const serverEnvPrefixes: readonly string[] = ['LC_'];

// Marks the re-executed process so a platform that adds its own variables cannot cause a loop.
const marker = 'SWITCHBOARD_SERVER_ENV';

function allowed(name: string, windows: boolean): boolean {
  const key = windows ? name.toUpperCase() : name;
  const names = windows ? serverEnvNames.map(item => item.toUpperCase()) : serverEnvNames;
  return names.includes(key) || serverEnvPrefixes.some(prefix => key.startsWith(prefix));
}

/** The allowlisted, non-empty variables of `env`. An empty value counts as unset. */
export function serverEnvironment(env: NodeJS.ProcessEnv, platform = process.platform): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value && allowed(name, platform === 'win32')) clean[name] = value;
  }
  return clean;
}

type Execve = (file: string, args: string[], env: Record<string, string>) => never;

/**
 * Restarts this process in place (same PID and stdio) with only the allowlisted variables, so
 * nothing else stays in the server's environment. Returns only when no restart was needed or
 * possible; `process.env` is then cleaned in place, which still keeps the rest from child processes.
 */
export function useServerEnvironment(proc: NodeJS.Process = process) {
  const restarted = proc.env[marker] === '1';
  const clean = serverEnvironment(proc.env, proc.platform);
  const execve = (proc as { execve?: Execve }).execve;
  const extra = Object.keys(proc.env).some(name => !(name in clean));
  if (!restarted && extra && typeof execve === 'function' && proc.argv[1]) {
    try {
      execve.call(proc, proc.execPath,
        [proc.execPath, ...proc.execArgv, '--', proc.argv[1], ...proc.argv.slice(2)], { ...clean, [marker]: '1' });
    } catch {
      // execve failed before replacing the process; keep starting with the in-place cleanup below.
    }
  }
  for (const name of Object.keys(proc.env)) {
    if (!(name in clean)) delete proc.env[name];
  }
}

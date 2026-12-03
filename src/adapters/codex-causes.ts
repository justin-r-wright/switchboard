// Recognized Codex failure causes rendered in Switchboard's own words.
// Numeric locations, HTTP statuses, and OSStatus codes are parsed only from
// their explicit fields; file excerpts and opaque bodies are never copied.
import type { HostToolCause } from '../types.js';

const authParse = 'fatal: cannot parse auth.json: invalid JSON';
const timeout = 'connection timed out while reading response';
const keychain = 'keychain unavailable (OSStatus -25308)';
const mcpSetup = 'required MCP servers failed to initialize';
const configPrefix = 'failed to load configuration: ';
const aliasWarning = 'WARNING: proceeding, even though we could not create PATH aliases: ';
const missingHomeReport = /^CODEX_HOME points to "(?:[^"\\\r\n]|\\[^\r\n])+", but that path does not exist$/;
const mcpEnvelope = /^([A-Za-z0-9._-]+): /;

function threadMcpPayload(message: string, method: string | undefined, code: number | undefined): string | undefined {
  if (code !== -32603 || (method !== 'thread/start' && method !== 'thread/resume')) return;
  const action = method === 'thread/start' ? 'creating' : 'resuming';
  const prefix = `error ${action} thread: Fatal error: Failed to initialize session: ${mcpSetup}: `;
  if (message.startsWith(prefix)) return message.slice(prefix.length);
}

export function isThreadSetupError(message: string, method: string | undefined, code: number | undefined): boolean {
  return threadMcpPayload(message, method, code) !== undefined ||
    ((method === 'thread/start' || method === 'thread/resume') && code === -32600 && message.startsWith(configPrefix));
}

function mcpDetail(message: string, hostMcpNames?: ReadonlySet<string>): string {
  // Only trust the leading server label and only display a name supplied by the host.
  // Further semicolons and labels may be part of an upstream HTTP body.
  const envelope = mcpEnvelope.exec(message);
  if (!envelope) return mcpSetup;
  const cause = mcpCause(message.slice(envelope[0].length));
  const name = envelope[1];
  if (!hostMcpNames?.has(name)) return cause;
  const subject = `Host MCP server "${name}" — ${cause}`;
  return cause === 'Auth required' ? `${subject}. Reconnect this server in the ACP host and retry.` : subject;
}

function mcpCause(detail: string): string {
  if (detail === 'No such file or directory (os error 2)') return 'No such file or directory (os error 2)';
  if (detail.startsWith('timed out handshaking with MCP server after ')) return 'timed out handshaking with MCP server';
  if (detail.startsWith('handshaking with MCP server failed: connection closed:')) return 'MCP connection closed';
  const transport = /^handshaking with MCP server failed: Send message error Transport \[[A-Za-z0-9_:<>, ]+\] error: /.exec(detail);
  if (!transport) return mcpSetup;
  const response = detail.slice(transport[0].length);
  if (response.startsWith('Auth required, when send initialize request')) return 'Auth required';
  const status = /^unexpected server response: HTTP ([1-5]\d{2}):/.exec(response);
  if (status) return `unexpected server response: HTTP ${Number(status[1])}`;
  if (response.startsWith('Client error: HTTP request failed:')) return 'MCP HTTP request failed';
  return mcpSetup;
}

export function hostToolCause(error: unknown, failureReason: unknown): HostToolCause {
  if (failureReason === 'reauthenticationRequired') return 'sign-in required';
  if (typeof error !== 'string') return 'failed to start';
  const detail = error.replace(mcpEnvelope, '');
  // Startup notifications can carry a Codex sign-in hint instead of a transport error.
  if (detail === 'Auth required' || /^The ([\w-]+) MCP server is not logged in\. Run `codex mcp login \1`\.$/.test(detail)) {
    return 'sign-in required';
  }
  if (/^MCP client for `[\w-]+` timed out after \d+ seconds\./.test(detail)) return 'timed out while starting';
  const cause = mcpCause(detail.replace(/^MCP client for `[\w-]+` failed to start: (?:MCP startup failed: )?/, ''));
  switch (cause) {
    case 'Auth required': return 'sign-in required';
    case 'timed out handshaking with MCP server': return 'timed out while starting';
    case 'MCP connection closed': return 'connection closed';
    case 'MCP HTTP request failed': return 'request failed';
    case 'No such file or directory (os error 2)': return 'command not found';
  }
  const status = /^unexpected server response: HTTP ([1-5]\d{2})$/.exec(cause);
  return status ? `HTTP ${Number(status[1])}` : 'failed to start';
}

export function threadHostToolFailure(error: Record<string, unknown>, method: string) {
  const { message, code } = error;
  if (typeof message !== 'string' || typeof code !== 'number') return;
  const payload = threadMcpPayload(message, method, code);
  if (payload === undefined) return;
  const envelope = mcpEnvelope.exec(payload);
  if (envelope) return { name: envelope[1], cause: hostToolCause(payload, undefined) };
}

function configDetail(detail: string): string {
  const issue = 'failed to load configuration';
  if (detail.startsWith('legacy `profile =')) return `${issue}: legacy profile is unsupported`;
  if (/^Failed to read config file [^\r\n]*[/\\]config\.toml: Permission denied \(os error 13\)$/.test(detail)) {
    return `${issue}: Permission denied (os error 13)`;
  }
  // The source header ends at the first provider separator. Validate only that field.
  // The 32 extra characters cover the filename, both positions and the separator.
  const separator = /:[ \t]+|\r?\n/.exec(detail.slice(0, 2048 + 32));
  if (!separator) return issue;
  const header = detail.slice(0, separator.index);
  const location = /:([1-9]\d{0,4}):([1-9]\d{0,4})$/.exec(header);
  if (!location) return issue;
  const source = header.slice(0, location.index);
  const configPath = /^(?:[A-Za-z]:|[\p{L}\p{N}._-]+)?[/\\](?:[^:\r\n`"]*[/\\])?config\.toml$/u;
  if (source !== 'config.toml' && !configPath.test(source)) return issue;
  const where = `${issue}: config.toml:${Number(location[1])}:${Number(location[2])}`;
  const body = detail.slice(separator.index + separator[0].length);
  if (/^invalid type: integer `-?\d+`, expected a string$/.test(body)) {
    return `${where} invalid type: integer … expected a string`;
  }
  if (body === 'invalid type: sequence, expected a string') return `${where} invalid type: sequence, expected a string`;
  if (body.startsWith('unknown variant `')) return `${where} unknown configuration variant`;
  if (body.startsWith('invalid basic string,')) return `${where} invalid string`;
  if (body === 'duplicate key') return `${where} duplicate key`;
  if (body === 'url is not supported for stdio') return `${where} URL is unsupported for stdio`;
  if (body === 'string values must be quoted, expected literal string') return `${where} string values must be quoted`;
  return where;
}

/** Map a recognized Codex RPC or turn error message to a safe Switchboard phrase. */
export function messageCause(
  message: string, method: string | undefined, code: number | undefined, errorInfo: string | undefined,
  hostMcpNames?: ReadonlySet<string>,
): string | undefined {
  if (!method) {
    if (errorInfo === 'internalServerError' && message === timeout) return timeout;
    if (errorInfo === 'other' && /^failed reading store\r?\nfatal: auth token=\S+ rejected$/.test(message)) {
      return 'failed reading store fatal: auth … rejected';
    }
    return;
  }
  if (method === 'initialize' && message === keychain) return keychain;
  if (method !== 'thread/start' && method !== 'thread/resume') return;
  if (code === -32600 && message.startsWith(configPrefix)) return configDetail(message.slice(configPrefix.length));
  if (code === -32600 && message.startsWith('no rollout found for thread id ')) return 'no rollout found for thread id …';
  const payload = threadMcpPayload(message, method, code);
  if (payload !== undefined) return mcpDetail(payload, hostMcpNames);
}

/** Stream stderr line by line and capture the first recognized startup or session header. */
export function collectCodexCause(hostMcpNames?: ReadonlySet<string>) {
  let opaque = false;
  let cause: string | undefined;
  let expectedFatal: string | undefined;
  let missingHome = false;
  return {
    observe(line: string) {
      const plain = line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r$/, '');
      if (!plain) return;
      if (opaque) {
        // Only the matching fatal record can confirm the preceding PATH warning.
        missingHome = plain === expectedFatal;
        expectedFatal = undefined;
        return;
      }
      if (plain === 'booting codex app-server') return;
      const framed = /^(?:<TIME>|\d{4}-\d\d-\d\dT[\d:.+-]+Z?)\s+(?:TRACE|DEBUG|INFO|WARN|ERROR)\s+([\w:]+): /.exec(plain);
      if (framed) {
        const header = `Failed to create session: ${mcpSetup}: `;
        const record = plain.slice(framed[0].length);
        if (framed[1] === 'codex_core::session' && record.startsWith(header)) {
          cause = mcpDetail(record.slice(header.length), hostMcpNames);
        }
        return;
      }
      // An unframed record may consume the rest of stderr as a multi-line excerpt or footer.
      opaque = true;
      if (plain.startsWith(aliasWarning)) {
        const report = plain.slice(aliasWarning.length);
        if (missingHomeReport.test(report)) expectedFatal = 'Error: ' + report;
      } else if (plain.startsWith('Error: ') && missingHomeReport.test(plain.slice('Error: '.length))) {
        missingHome = true;
      } else if (plain.startsWith('fatal: cannot parse auth.json:')) cause = authParse;
      else if (plain.startsWith('fatal: keychain unavailable (OSStatus -25308) Authorization: ')) {
        cause = 'fatal: keychain unavailable (OSStatus -25308) Authorization: …';
      } else {
        const status = /^fatal: keychain unavailable \(OSStatus (-?\d{1,6})\)(?:$|\s)/.exec(plain);
        if (status) cause = `fatal: keychain unavailable (OSStatus ${Number(status[1])})`;
      }
    },
    current() { return cause; },
    missingHomeAtExit() { return missingHome; },
  };
}

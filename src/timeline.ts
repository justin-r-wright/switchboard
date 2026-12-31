import { randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, ftruncateSync, linkSync, lstatSync, openSync,
  readSync, readdirSync, renameSync, unlinkSync, writeSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import type { AutoReason } from './config.js';
import { omitPrompt, redactEnvSecrets } from './redact.js';
import { runIdPattern, statePath, type FusionLog, type FusionMemberLog, type RouteLog, type RunLog } from './state.js';
import { privateDirectory } from './storage.js';
import type { AttemptUsage, Failure, NormEvent, Origin, Provider, ToolEvent } from './types.js';
import { sessionHash, trackSessions } from './usage.js';

type Event =
  | { type: 'run_start'; v: 1 | 2; run: string; class: string; platform: RunLog['platform']; origin?: Origin }
  | { type: 'auto_order'; group: string; order: string[]; reason: AutoReason }
  | { type: 'attempt_start'; attempt: number; provider: Provider; account: string; model: string; effort: string | null }
  | { type: 'preflight'; attempt: number; ok: boolean; model?: string; outcome?: Failure['outcome']; reason?: string; resetAt?: string }
  | { type: 'failover'; attempt: number; from: string; to: string; outcome: string; reason: string; resetAt?: string }
  | { type: 'handoff'; attempt: number; text: string }
  | { type: 'tool'; attempt: number; id: string; name: string; summary: string; input?: string }
  | { type: 'tool_end'; attempt: number; id: string; status: 'ok' | 'error'; ms?: number; output?: string }
  | { type: 'host_tool_unavailable'; attempt: number; name: string; cause: string; required: boolean; source?: 'class' }
  | { type: 'text'; attempt: number; text: string }
  | { type: 'error'; attempt?: number; message: string }
  | ({ type: 'usage'; attempt: number; account: string; sessionMode?: 'fresh' | 'resumed' | 'failover_handoff';
      sessionHash?: string } & AttemptUsage)
  | ({ type: 'attempt_end'; attempt: number } & Pick<RouteLog,
      'outcome' | 'reason' | 'phase' | 'resetAt' | 'modelRan' | 'effortRan' | 'sideEffects' | 'alarm'>)
  | { type: 'review'; attempt: number; actions: string[] }
  | ({ type: 'fusion_member'; member: number; ms: number; provider?: Provider; account?: string; model: string;
      effort: string | null; tokens?: RouteLog['tokens']; answer?: string } & Pick<FusionMemberLog, 'role' | 'outcome' | 'reason'>)
  | ({ type: 'fusion_end' } & Pick<FusionLog, 'mode' | 'result' | 'reason'>)
  | { type: 'truncated'; reason: 'run size cap' }
  | { type: 'run_end'; outcome: RunLog['outcome']; result?: string };

export type TimelineEvent = { t: string } & Event;

export const retention = {
  runs: 500, days: 14, totalBytes: 100 * 1024 ** 2, runBytes: 1024 ** 2, reserveBytes: 16 * 1024,
  outputHead: 3000, outputTail: 1000, input: 4000, summary: 200,
  text: 2000, handoff: 4000, result: 2000, error: 1000, logBytes: 512 * 1024, logReadBytes: 16 * 1024 ** 2,
} as const;

export { runIdPattern };
const runPattern = runIdPattern.source.slice(1, -1);
const timelineName = new RegExp(`^(${runPattern})\\.jsonl$`);
const logName = new RegExp(`^agy-(${runPattern})\\.log$`);
const credentialFile = /^(?:\.credentials\.json|credentials\.json|auth\.json|\.netrc|\.npmrc|\.env(?:\..*)?|id_rsa.*|id_ed25519.*|.+\.(?:pem|key))$/i;
const token = '[token omitted]';
const structuralKeys = new Set(['type', 'run', 'platform', 'provider', 'outcome', 'phase',
  'sideEffects', 'agentId', 'taskId', 'issueId', 'url', 'source', 'sessionMode', 'sessionHash', 'agyScope',
  'model', 'effort', 'modelRan', 'effortRan']);

function redactOAuthValues(value: string): string {
  const key = /\b(?:access_token|refresh_token|id_token|accessToken|refreshToken)["']?\s*[:=]\s*/g;
  const bareValue = /[^\s,;}\]"']+/y;
  let result = '';
  let copied = 0;
  for (let match = key.exec(value); match; match = key.exec(value)) {
    const start = key.lastIndex;
    const quote = value[start];
    let end = start;
    let replacement = token;
    if (quote === '"' || quote === "'") {
      // Scan quoted values without regex backtracking, even for long or unterminated strings.
      end++;
      while (end < value.length && value[end] !== quote) {
        end += value[end] === '\\' && end + 1 < value.length ? 2 : 1;
      }
      replacement = quote + token;
      if (end < value.length) {
        end++;
        replacement += quote;
      }
    } else if (value.startsWith(token, start)) {
      end += token.length;
    } else {
      bareValue.lastIndex = start;
      if (!bareValue.test(value)) continue;
      end = bareValue.lastIndex;
    }
    result += value.slice(copied, start) + replacement;
    copied = key.lastIndex = end;
  }
  return result + value.slice(copied);
}

export function redact(value: string): string {
  return redactOAuthValues(redactEnvSecrets(value, token)
    .replace(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, '[private key omitted]')
    .replace(/\b(?:sk-[\w-]+|gh[pousr]_[\w-]+|github_pat_[\w-]+|xox[abprs]-[\w-]+|AIza[\w-]+|eyJ[\w-]*\.[\w-]+\.[\w-]+)/g, token)
    .replace(/\bBearer\s+[\w.~+/-]{16,}=*/gi, token));
}

// Retained files may predate session tracking. Recognize labelled Antigravity
// UUIDs in text and embedded JSON without rehashing existing SHA-256 values.
function hashLabelledConversations(value: string): string {
  return value.replace(
    /(\bconversation_?id(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\b/gi,
    (_match, label: string, id: string) => label + sessionHash(id),
  );
}

function clip(value: string, head: number, tail = 0): string {
  if (value.length <= head + tail) return value;
  return value.slice(0, head) + `\n…[${value.length - head - tail} chars omitted]…\n` + (tail ? value.slice(-tail) : '');
}

function detectsCredentialFile(value: unknown): boolean {
  if (typeof value === 'string') {
    if (credentialFile.test(basename(value.replaceAll('\\', '/')))) return true;
    // Shell adapters can report a credential-file path inside a command.
    return value.split(/[\s"'=;|&<>()]+/).some(word => credentialFile.test(basename(word.replaceAll('\\', '/'))));
  }
  return value !== null && typeof value === 'object' && Object.values(value).some(detectsCredentialFile);
}

function toolFields(tool: ToolEvent) {
  const input = tool.input;
  const fields = input !== null && typeof input === 'object' ? Object.values(input) : [];
  const args = (input ?? {}) as Record<string, unknown>;
  const summary = [tool.command, args.command, args.file_path, args.filePath, args.path,
    args.pattern, args.url, args.query, ...fields].find((value): value is string => typeof value === 'string') ?? '';
  return {
    summary,
    input: JSON.stringify(input ?? (tool.command === undefined ? undefined : { command: tool.command })),
  };
}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code;
}

function timelineDirectory(create = false): string {
  const directory = statePath('timelines');
  if (create) privateDirectory(directory);
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.()) {
    throw Object.assign(new Error('Invalid timeline directory'), { code: 'EACCES' });
  }
  if (create && (info.mode & 0o777) !== 0o700) chmodSync(directory, 0o700);
  return directory;
}

function openPrivate(path: string, flags: number): number {
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.()) {
      throw Object.assign(new Error('Invalid history file'), { code: 'EACCES' });
    }
    if ((flags & constants.O_CREAT) && (info.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function write(fd: number, data: Buffer): void {
  for (let offset = 0; offset < data.length;) {
    const count = writeSync(fd, data, offset, data.length - offset);
    if (!count) throw Object.assign(new Error('Incomplete history write'), { code: 'EIO' });
    offset += count;
  }
}

type SessionPrivacy = ReturnType<typeof trackSessions>;

const omittedDetail = '[detail omitted: could not be safely recorded]';
const isDetail = (event: Event) => event.type === 'tool' || event.type === 'tool_end' || event.type === 'text'
  || event.type === 'host_tool_unavailable';

export function openTimeline(run: string, prompt: string, sessions = trackSessions(), redactValue = redact,
  { omitContent = false } = {}) {
  let closed = !runIdPattern.test(run);
  const pending: Array<{ event: Event; now: number }> = [];
  let detailBytes = 0;
  let lifecycleBytes = 0;
  let detailOverflow = false;
  // Unclipped values may be larger than their published form. Reserve lifecycle space separately.
  const detailBudget = 4 * retention.runBytes;
  const textBufferLimit = retention.reserveBytes + retention.text;
  let textChunks: string[] = [];
  let textLength = 0;
  let textOverflow = false;
  let textStart: { attempt: number; now: number } | undefined;
  let sequence = 0;
  const tools = new Map<string, { time: number; credential: boolean }>();

  function bounded(value?: string) {
    return value !== undefined && Buffer.byteLength(value) > retention.runBytes ? omittedDetail : value;
  }

  function stage(event: Event, now: number): boolean {
    const size = Buffer.byteLength(JSON.stringify(event)) + 64;
    if (isDetail(event)) {
      if (detailOverflow) return false;
      if (detailBytes + size > detailBudget) {
        detailOverflow = true;
        tools.clear();
        pending.push({ event: { type: 'truncated', reason: 'run size cap' }, now });
        return false;
      }
      detailBytes += size;
    } else if (event.type !== 'run_end') {
      if (lifecycleBytes + size > retention.runBytes) {
        if (event.type === 'usage' && event.requestIds) return stage({ ...event, requestIds: undefined }, now);
        return false;
      }
      lifecycleBytes += size;
    }
    pending.push({ event, now });
    return true;
  }

  function flushText() {
    if (!textStart) return;
    const value = textOverflow ? '[text omitted: segment too long]' : textChunks.join('');
    if (value) stage({ type: 'text', attempt: textStart.attempt, text: value }, textStart.now);
    textStart = undefined;
    textChunks = [];
    textLength = 0;
    textOverflow = false;
  }

  function text(attempt: number, chunk: string) {
    if (closed || omitContent || detailOverflow || !chunk) return;
    if (textStart?.attempt !== attempt) {
      flushText();
      textStart = { attempt, now: Date.now() };
    }
    if (textOverflow) return;
    textLength += chunk.length;
    if (textLength > textBufferLimit) {
      textOverflow = true;
      textChunks = [];
    } else {
      textChunks.push(chunk);
    }
  }

  function record(event: Event) {
    if (closed) return;
    if (omitContent) {
      if (isDetail(event) || event.type === 'handoff' || event.type === 'review') return;
      if (event.type === 'error') event = { ...event, message: '[omitted]' };
      if (event.type === 'fusion_member') event = { ...event, answer: undefined };
      if (event.type === 'run_end') event = { type: 'run_end', outcome: event.outcome };
    }
    const now = Date.now();
    flushText();
    if (event.type === 'attempt_start') sequence = 0;
    if (event.type === 'usage' || event.type === 'attempt_end' || event.type === 'run_end') tools.clear();
    if (event.type === 'handoff' || event.type === 'text') event = { ...event, text: bounded(event.text)! };
    if (event.type === 'error') event = { ...event, message: bounded(event.message)! };
    if (event.type === 'run_end' && event.result !== undefined) event = { ...event, result: bounded(event.result) };
    stage(event, now);
  }

  function report(attempt: number, event: NormEvent) {
    if (closed || omitContent || detailOverflow || event.type === 'claude') return;
    if (event.type === 'text') return text(attempt, event.text);
    const now = Date.now();
    try {
      if (event.type === 'host_tool_unavailable') {
        flushText();
        stage({ ...event, attempt }, now);
        return;
      }
      if (event.type === 'tool' || event.type === 'tool_start') {
        const { tool } = event;
        const id = tool.id ?? `t${++sequence}`;
        const key = `${attempt}:${id}`;
        if (tools.has(key) || bounded(id) !== id) return;
        flushText();
        const { summary, input } = toolFields(tool);
        if (stage({ type: 'tool', attempt, id, name: bounded(tool.name)!, summary: bounded(summary)!, input: bounded(input) }, now)) {
          tools.set(key, { time: now, credential: detectsCredentialFile(tool.input) || detectsCredentialFile(tool.command) });
        }
        return;
      }
      const id = event.type === 'tool_end' ? event.id : event.result.id;
      if (bounded(id) !== id) return;
      const key = `${attempt}:${id}`;
      const start = tools.get(key);
      tools.delete(key);
      flushText();
      const status = (event.type === 'tool_end' ? event.ok : event.result.status === 'completed') ? 'ok' : 'error';
      const value = event.type === 'tool_end' ? event.output : event.result.timelineOutput ?? event.result.output;
      const output = start?.credential ? '[omitted: credential file]'
        : bounded(typeof value === 'string' ? value : JSON.stringify(value));
      stage({ type: 'tool_end', attempt, id, status, ms: start ? Math.max(0, now - start.time) : undefined, output }, now);
    } catch {
      // A value that cannot be normalized must not be partially recorded.
      stage({ type: 'error', attempt, message: omittedDetail }, now);
    }
  }

  function clean(event: Event): Event {
    const redactText = (value: string) => redactValue(omitPrompt(value, prompt));
    const sanitize = (value: string) => {
      try {
        const hashed = sessions.hash(redactText(value), detailBudget);
        return hashed === undefined ? omittedDetail : hashLabelledConversations(hashed);
      } catch {
        return omittedDetail;
      }
    };
    if (event.type === 'tool') {
      let input = event.input;
      if (input !== undefined && input !== omittedDetail) {
        // Redact embedded secrets before escaping the JSON, then hash both values and keys.
        try {
          input = sanitize(JSON.stringify(JSON.parse(input), (_key, value: unknown) =>
            typeof value === 'string' ? redactText(value) : value));
        } catch {
          input = omittedDetail;
        }
      }
      return { ...event, id: sanitize(event.id), name: sanitize(event.name),
        summary: sanitize(event.summary).replace(/[\r\n\u0085\u2028\u2029]+/g, ' ').slice(0, retention.summary),
        input: input === undefined ? undefined : clip(input, retention.input) };
    }
    if (event.type === 'tool_end') {
      return { ...event, id: sanitize(event.id),
        output: event.output === undefined ? undefined : clip(sanitize(event.output), retention.outputHead, retention.outputTail) };
    }
    if (event.type === 'usage') {
      const requestIds = event.requestIds?.filter(id => !sessions.contains(id)).slice(0, 100);
      event = { ...event, requestIds: requestIds?.length ? requestIds : undefined };
    }
    if (event.type === 'auto_order') {
      return { ...event, group: sanitize(event.group), order: event.order.map(sanitize) };
    }
    const safe = JSON.parse(JSON.stringify(event, (key, value: unknown) =>
      typeof value === 'string' && !structuralKeys.has(key) ? sanitize(value) : value)) as Event;
    if (safe.type === 'handoff') safe.text = safe.text.slice(0, retention.handoff);
    if (safe.type === 'text') safe.text = safe.text.slice(0, retention.text);
    if (safe.type === 'fusion_member') safe.answer = safe.answer?.slice(0, retention.text);
    if (safe.type === 'error') safe.message = safe.message.slice(0, retention.error);
    if (safe.type === 'run_end') safe.result = safe.result?.slice(0, retention.result);
    return safe;
  }

  function publish(fd: number) {
    let bytes = 0;
    let truncated = false;
    const encode = (event: Event, now: number) => Buffer.from(JSON.stringify({ t: new Date(now).toISOString(), ...event }) + '\n');
    function truncate(now: number) {
      if (truncated) return;
      truncated = true;
      const data = encode({ type: 'truncated', reason: 'run size cap' }, now);
      write(fd, data);
      bytes += data.length;
    }
    for (const { event, now } of pending) {
      const detail = isDetail(event);
      if (event.type === 'truncated' || (detail && sessions.overflow)) {
        truncate(now);
        continue;
      }
      if (detail && truncated) continue;
      const safe = clean(event);
      let data = encode(safe, now);
      // Leave space for the truncation marker and run_end even if lifecycle events exhaust the reserve.
      const limit = event.type === 'run_end' ? retention.runBytes
        : retention.runBytes - (detail ? retention.reserveBytes : retention.result * 6 + 512);
      if (safe.type === 'usage' && safe.requestIds?.length && bytes + data.length > limit - retention.error) {
        data = encode({ ...safe, requestIds: undefined }, now);
      }
      if (bytes + data.length > limit) {
        truncate(now);
        continue;
      }
      write(fd, data);
      bytes += data.length;
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    let temporary: string | undefined;
    try {
      flushText();
      const directory = timelineDirectory(true);
      const path = join(directory, `${run}.jsonl`);
      const candidate = join(directory, `.${run}.${randomUUID()}.tmp`);
      const fd = openPrivate(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
      temporary = candidate;
      try { publish(fd); } finally { closeSync(fd); }
      // Expose the complete timeline at once without following or replacing an existing path.
      linkSync(candidate, path);
    } catch (error) {
      console.error(`Switchboard timeline disabled for this run: ${code(error) ?? 'EIO'}`);
    } finally {
      pending.length = 0;
      tools.clear();
      if (temporary) {
        try { remove(temporary); } catch { /* a leftover file contains only sanitized data */ }
      }
    }
  }

  return { record, report, text, close };
}

function readBytes(fd: number, size: number, position: number): Buffer {
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const count = readSync(fd, buffer, offset, size - offset, position + offset);
    if (!count) break;
    offset += count;
  }
  return buffer.subarray(0, offset);
}

function readHistory<T>(path: () => string, read: (fd: number) => T): T | undefined {
  try {
    const fd = openPrivate(path(), constants.O_RDONLY);
    try { return read(fd); } finally { closeSync(fd); }
  } catch (error) {
    if (!['ENOENT', 'ELOOP', 'EACCES'].includes(code(error) ?? '')) throw error;
  }
}

export function readTimeline(run: string): TimelineEvent[] | undefined {
  if (!runIdPattern.test(run)) return;
  return readHistory(() => join(timelineDirectory(), `${run}.jsonl`), fd => {
    const size = Math.min(fstatSync(fd).size, retention.runBytes);
    return readBytes(fd, size, 0).toString('utf8').split('\n').flatMap(line => {
      if (!line) return [];
      try {
        return [JSON.parse(line, (key, value: unknown) =>
          typeof value === 'string' && !structuralKeys.has(key) ? hashLabelledConversations(value) : value) as TimelineEvent];
      } catch { return []; }
    });
  });
}

const providerLogPath = (run: string) => statePath(`agy-${run}.log`);
const legacyLogHeader = 'Switchboard: earlier provider log omitted\n';
const sanitizedLogHeader = 'Switchboard: earlier sanitized provider log omitted\n';
const omittedLog = 'Switchboard: provider log omitted because it could not be safely redacted\n';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function sanitizedLogTail(fd: number, prompt?: string, sessions?: SessionPrivacy): { text: string; truncated: boolean } {
  const omitted = { text: omittedLog, truncated: true };
  try {
    const before = fstatSync(fd);
    if (before.size > retention.logReadBytes) return omitted;
    const data = readBytes(fd, before.size, 0);
    const after = fstatSync(fd);
    if (data.length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) return omitted;
    let source = utf8.decode(data);
    if (source.startsWith(legacyLogHeader) || source === omittedLog) return omitted;
    // Only publication after full redaction writes this header. Pending provider output is always scanned in full.
    const previouslyTruncated = prompt === undefined && source.startsWith(sanitizedLogHeader);
    if (previouslyTruncated) source = source.slice(sanitizedLogHeader.length);
    source = omitPrompt(source, prompt ?? '');
    source = redact(source);
    const hashed = sessions ? sessions.hash(source, retention.logReadBytes) : source;
    if (hashed === undefined) return omitted;
    const clean = Buffer.from(hashLabelledConversations(hashed));
    let start = Math.max(0, clean.length - retention.logBytes);
    while ((clean[start] & 0xc0) === 0x80) start++;
    return {
      text: clean.subarray(start).toString('utf8'),
      truncated: previouslyTruncated || data.length > retention.logBytes || start > 0,
    };
  } catch {
    return omitted;
  }
}

export function hasProviderLog(run: string): boolean {
  return runIdPattern.test(run) && (readHistory(() => providerLogPath(run), () => true) ?? false);
}

export function readProviderLog(run: string): { text: string; truncated: boolean } | undefined {
  if (!runIdPattern.test(run)) return;
  return readHistory(() => providerLogPath(run), fd => sanitizedLogTail(fd));
}

export function pendingProviderLog(run: string): string {
  if (!runIdPattern.test(run)) throw new Error('Invalid provider log run ID');
  return statePath(`agy-${run}.pending.log`);
}

export function readPendingProviderLog(run: string, offset: number): string | undefined {
  return readHistory(() => pendingProviderLog(run), fd => {
    const size = fstatSync(fd).size - offset;
    if (size < 0 || size > retention.logReadBytes) return;
    const data = readBytes(fd, size, offset);
    if (data.length === size && fstatSync(fd).size === offset + size) return utf8.decode(data);
  });
}

export function publishProviderLog(run: string, prompt: string, sessions?: SessionPrivacy): void {
  if (!runIdPattern.test(run)) return;
  const path = pendingProviderLog(run);
  let fd: number;
  try {
    fd = openPrivate(path, constants.O_RDWR);
  } catch (error) {
    if (code(error) === 'ENOENT') return;
    throw error;
  }
  try {
    try {
      const { mode } = fstatSync(fd);
      if ((mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
      const { text, truncated } = sanitizedLogTail(fd, prompt, sessions);
      ftruncateSync(fd, 0);
      if (truncated && text !== omittedLog) write(fd, Buffer.from(sanitizedLogHeader));
      write(fd, Buffer.from(text));
    } finally {
      closeSync(fd);
    }
    renameSync(path, providerLogPath(run));
  } finally {
    remove(path);
  }
}

function remove(path: string) {
  try { unlinkSync(path); } catch (error) { if (code(error) !== 'ENOENT') throw error; }
}

export function pruneTimelines({ keep, runs = retention.runs, days = retention.days, totalBytes = retention.totalBytes }: {
  keep: string; runs?: number; days?: number; totalBytes?: number;
}) {
  const groups = new Map<string, { time: number; size: number; paths: string[] }>();
  function scan(directory: () => string, pattern: RegExp) {
    let path: string;
    let names: string[];
    try {
      path = directory();
      names = readdirSync(path);
    } catch (error) {
      if (['ENOENT', 'EACCES'].includes(code(error) ?? '')) return;
      throw error;
    }
    for (const name of names) {
      const run = pattern.exec(name)?.[1];
      if (!run) continue;
      const file = join(path, name);
      try {
        const info = lstatSync(file);
        if (!info.isFile() || info.uid !== process.getuid?.()) continue;
        const group = groups.get(run) ?? { time: 0, size: 0, paths: [] };
        group.time = Math.max(group.time, info.mtimeMs);
        group.size += info.size;
        group.paths.push(file);
        groups.set(run, group);
      } catch (error) {
        if (code(error) !== 'ENOENT') throw error;
      }
    }
  }

  scan(() => timelineDirectory(), timelineName);
  scan(() => statePath(''), logName);
  const oldest = Date.now() - days * 86_400_000;
  const protectedRun = groups.get(keep);
  groups.delete(keep);
  let count = protectedRun ? 1 : 0;
  let bytes = protectedRun?.size ?? 0;
  let full = false;
  for (const group of [...groups.values()].sort((a, b) => b.time - a.time)) {
    if (group.time >= oldest && count < runs && !full) {
      if (bytes + group.size <= totalBytes) {
        count++;
        bytes += group.size;
        continue;
      }
      full = true;
    }
    for (const path of group.paths) remove(path);
  }
}

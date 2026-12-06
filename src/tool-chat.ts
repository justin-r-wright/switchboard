import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expandRoutes, settingsSnapshot } from './config.js';
import { mcpName } from './mcp-auth.js';
import { record } from './mcp-network.js';
import { displayText, looksLikeSecret } from './redact.js';
import { runClass, type RunResult } from './router.js';
import { statePath } from './state.js';
import { privateDirectory } from './storage.js';
import { agentView } from './tool-agent-view.js';
import { checkToolAdd, listToolAdds, prepareToolAdd, ToolAddError, waitingAddLimit,
  type ToolAdd, type ToolAddDeps } from './tool-adds.js';
import type { Config } from './types.js';

const grammar = /^\s*(please\s+)?add\s+(.+?)\s+to\s+(the\s+)?(.+?)(\s+(tool\s+set|set|class))?\s*[.!]?\s*$/i;
const httpUrl = /^https?:\/\//i;
const example = 'Add PostHog and Linear to the Marketing set.';
const unclear = "I couldn't tell which tools you mean. Try: Add PostHog and Linear to the Marketing set.";
const budgetMs = 60_000;
const concurrency = 3;

type ChatReply = { reply: string; adds: ToolAdd[]; removed?: true };
type Targets = ToolAdd['targets'];
type ModelSelection = { names: string[]; set?: string; class?: string };
type ToolChatDeps = ToolAddDeps & { timeout?: (ms: number) => AbortSignal };

function phaseSignal({ timeout = AbortSignal.timeout }: ToolChatDeps, signal: AbortSignal) {
  return AbortSignal.any([signal, timeout(budgetMs)]);
}

function uniqueNames(names: string[]) {
  const seen = new Set<string>();
  return names.map(name => name.trim()).filter(name => {
    const key = httpUrl.test(name) ? name : name.toLowerCase();
    if (!name || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 10);
}

const findName = (names: string[], name?: string) => names.find(value => value.toLowerCase() === name?.toLowerCase());

function targetSelection(input: { set?: string; class?: string; implicit?: string }, config: Config) {
  const classes = config.classes.map(cls => cls.name);
  const sets = config.toolSets?.map(set => set.name) ?? [];
  const implicitClass = findName(classes, input.implicit);
  const implicitSet = findName(sets, input.implicit);
  const targets: Targets = { classes: [], sets: [] };
  if (implicitClass && implicitSet) return { targets, note: `Pick ${implicitSet} the set or the class on each card` };

  const cls = findName(classes, input.class) ?? implicitClass;
  if (input.class !== undefined && !cls) {
    const valid = classes.filter(name => !looksLikeSecret(name));
    return { error: valid.length ? `Unknown class. Valid classes: ${valid.join(', ')}.` : 'Unknown class. No classes are configured.' };
  }
  if (cls) targets.classes.push(cls);

  const set = input.set ?? implicitSet ?? (cls ? undefined : input.implicit);
  if (set === undefined) return { targets };
  if (!mcpName.test(set) || /\s/.test(set) || /^(?:__proto__|constructor|prototype)$/i.test(set) || looksLikeSecret(set)) {
    return { error: 'Use a tool set name of up to 64 letters, digits, hyphens or underscores.' };
  }
  const existing = findName(sets, set);
  targets.sets.push(existing ?? set);
  return { targets, note: existing ? undefined : `${set} doesn't exist yet. Add will create it.` };
}

// Locate the first complete object, respecting braces and escaping inside strings.
function firstObject(text: string): unknown {
  const start = text.indexOf('{');
  if (start < 0) return;
  let depth = 0;
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (quoted && char === '\\') i++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && char === '{') depth++;
    else if (!quoted && char === '}' && --depth === 0) {
      try { return JSON.parse(text.slice(start, i + 1)); } catch { return; }
    }
  }
}

function modelSelection(output: string, message: string): ModelSelection | undefined {
  const result = firstObject(output);
  if (!record(result)) return;
  const { names, set, class: cls } = result;
  const safe = (value: unknown): value is string =>
    typeof value === 'string' && value.length <= 64 && !/[\p{Cc}\p{Cf}]/u.test(value) && !looksLikeSecret(value);
  if (!Array.isArray(names) || !names.length || names.length > 10 ||
      !names.every(name => safe(name) && name.trim()) ||
      (set !== undefined && !safe(set)) || (cls !== undefined && !safe(cls))) return;

  const typedUrls = new Set([...message.matchAll(/\bhttps?:\/\/[^\s<>"']+/gi)].flatMap(([url]) =>
    [url, url.replace(/[),.!?]+$/, '')]));
  const verified = uniqueNames(names).filter(name => !httpUrl.test(name) || typedUrls.has(name));
  if (verified.length) return { names: verified, set: set?.trim() || undefined, class: cls?.trim() || undefined };
}

function unavailable(run: RunResult, signal: AbortSignal) {
  const attempts = run.log.attempts.filter(attempt => attempt.provider === 'claude');
  if (signal.aborted) return 'the request timed out';
  if (attempts.some(attempt => attempt.claudeRefusalKind === 'signed_out')) return 'Claude needs you to sign in';
  if (attempts.some(attempt => attempt.outcome === 'cap' || attempt.quotaSkipped)) return 'Claude reached its usage limit';
  if (attempts.some(attempt => attempt.outcome === 'outage')) return 'Claude is temporarily unavailable';
  return 'no Claude route could complete the request';
}

async function extractWithModel(message: string, className: string | undefined, config: Config,
  deps: ToolChatDeps, signal: AbortSignal): Promise<ModelSelection | { error: string }> {
  const selected = config.classes.find(cls => cls.name === className);
  if (!selected) return { error: `Pick a class for chat, or write: ${example}` };
  const claude = new Set(config.accounts.filter(account => account.provider === 'claude').map(account => account.id));
  if (!expandRoutes(config, selected).some(route => claude.has(route.account))) {
    return { error: 'Chat can only use a class with a Claude route, because only Claude runs here with no tools. ' +
      'Pick another class, or write: Add PostHog and Linear to the Marketing set.' };
  }

  const parent = statePath('tool-chat');
  privateDirectory(parent);
  const info = lstatSync(parent);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) {
    throw new Error('Invalid tool chat directory');
  }
  const cwd = mkdtempSync(join(parent, 'run-'));
  const deadline = phaseSignal(deps, signal);
  try {
    const prompt = 'Extract the requested tool names and targets. Return only JSON with "names" (an array of strings), ' +
      'optional "set" (a string), and optional "class" (a string). If the message is not asking to add tools, return {"names":[]}.' +
      '\nExisting classes: ' + JSON.stringify(config.classes.map(cls => cls.name).filter(name => !looksLikeSecret(name))) +
      '\nExisting sets: ' + JSON.stringify(config.toolSets?.map(set => set.name).filter(name => !looksLikeSecret(name)) ?? []) +
      '\nMessage: ' + JSON.stringify(message);
    const run = await runClass(selected.name, { prompt, cwd, platform: 'cli', noTools: true, omitContent: true, signal: deadline });
    signal.throwIfAborted();
    if (run.log.outcome !== 'ok' || deadline.aborted) {
      return { error: `Chat's model isn't available right now (${unavailable(run, deadline)}). Write: ${example}` };
    }
    return modelSelection(run.message, message) ?? { error: unclear };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function summary(add: ToolAdd, name: string) {
  const view = agentView(add);
  switch (add.status) {
    case 'needs-choice': return `${name}: ${add.choices?.length ?? 0} matches, pick one`;
    case 'not-found': return `${name}: not found, paste its URL`;
    case 'failed': {
      const reason = add.error === 'private_address' ? 'private address is unavailable'
        : add.error === 'needs_env' ? 'requires environment settings'
        : add.error === 'timeout' ? 'the server did not answer in time'
        : 'could not prepare, see the card';
      return `${name}: ${reason}`;
    }
    default: {
      const status = add.status === 'ready' ? 'ready to add'
        : add.status === 'needs-sign-in' ? 'needs sign-in'
        : add.status === 'needs-key' ? 'needs a key'
        : add.network === 'private' ? 'private network, review and click Check' : 'click Check';
      return `${view.name}: ${view.source ? `found in ${view.source.label}, ` : ''}${status}`;
    }
  }
}

async function prepareNames(names: string[], targets: Targets, fromModel: boolean, deps: ToolChatDeps, signal: AbortSignal) {
  const deadline = phaseSignal(deps, signal);
  const addDeps = { ...deps, signal: deadline };
  let full = listToolAdds(deps).filter(add => add.status !== 'added' && add.status !== 'dismissed').length >= waitingAddLimit;
  let skipped = 0;
  let next = 0;
  const checks: Promise<void>[] = [];
  const rows = names.map(input => ({
    input, name: fromModel ? 'Tool' : displayText(input, 64),
    add: undefined as ToolAdd | undefined, line: '',
  }));

  async function check(row: typeof rows[number], add: ToolAdd, previous?: Promise<void>) {
    await previous;
    try {
      deadline.throwIfAborted();
      row.add = await checkToolAdd(add.id, undefined, addDeps, deadline);
      row.line = summary(row.add, row.name);
    } catch (error) {
      if (deadline.aborted) row.line = `${row.name}: not checked in time; click Check`;
      else if (error instanceof ToolAddError) row.line = summary(add, row.name);
      else row.line = `${row.name}: could not check; click Check`;
    }
  }
  async function prepare() {
    while (next < rows.length) {
      const row = rows[next++];
      if (full) { skipped++; continue; }
      const isUrl = httpUrl.test(row.input);
      try {
        deadline.throwIfAborted();
        const input = isUrl ? { kind: 'url', url: row.input } : { kind: 'name', name: row.input };
        const add = await prepareToolAdd(input, { origin: 'chat', targets }, addDeps);
        row.add = add;
        if (fromModel) row.name = agentView(add).name;
        row.line = summary(add, row.name);
        if (!isUrl && add.status === 'needs-check' && add.candidate?.type === 'http') {
          // Each check waits for the one occupying its slot, independent of the lookup workers.
          checks.push(check(row, add, checks.at(-concurrency)));
        }
      } catch (error) {
        if (error instanceof ToolAddError && error.code === 'limit') { full = true; skipped++; }
        else if (deadline.aborted) row.line = `${row.name}: not looked up in time; ask again`;
        else if (error instanceof ToolAddError && error.status < 500) row.line = `${row.name}: could not prepare`;
        else throw error;
      }
    }
  }

  const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, rows.length) }, prepare));
  await Promise.all(checks);
  signal.throwIfAborted();
  for (const result of workers) {
    if (result.status === 'rejected') throw result.reason;
  }
  const lines = rows.flatMap(row => row.line ? [row.line] : []);
  if (skipped) lines.push(`The waiting list is full. Skipped ${skipped} of ${names.length} requested adds.`);
  return { lines, adds: rows.flatMap(row => row.add ? [row.add] : []) };
}

export async function toolChat(message: string, className?: string, deps: ToolChatDeps = {},
  signal: AbortSignal = new AbortController().signal): Promise<ChatReply> {
  if (looksLikeSecret(message)) {
    return { reply: 'That looks like a key. Keys go in the key field on a card, never in chat.', adds: [], removed: true };
  }
  signal.throwIfAborted();
  const { config } = settingsSnapshot({ readOnly: true });
  const match = grammar.exec(message);
  let names: string[];
  let selection: ReturnType<typeof targetSelection>;
  if (match) {
    // Capture URLs before splitting on ampersands so their query stays intact.
    names = uniqueNames(match[2].split(/(https?:\/\/[^\s,]+)|,|\s+and\s+|&/i).filter(Boolean));
    const kind = match[6]?.toLowerCase();
    const name = match[4].trim();
    selection = targetSelection(kind === 'class' ? { class: name } : kind ? { set: name } : { implicit: name }, config);
  } else {
    const extracted = await extractWithModel(message, className, config, deps, signal);
    if ('error' in extracted) return { reply: extracted.error, adds: [] };
    names = extracted.names;
    selection = targetSelection(extracted, config);
  }

  if (!names.length) return { reply: unclear, adds: [] };
  if (!selection.targets) return { reply: selection.error, adds: [] };
  const { lines, adds } = await prepareNames(names, selection.targets, !match, deps, signal);
  if (selection.note) lines.unshift(selection.note);
  return { reply: lines.join('\n'), adds };
}

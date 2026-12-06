import { looksLikeSecret } from './redact.js';
import type { ToolAdd, ToolAddCandidate, ToolAddError, ToolAddSource } from './tool-adds.js';

const labels = new Set([
  'Pasted', 'Already in Switchboard', 'Seen in Multica runs', 'Seen in OpenBot runs', 'Seen in CLI runs',
  'Claude Code', 'Claude Code plugin', 'Codex', 'OpenCode', 'MCP Registry',
]);
const fallback: Record<ToolAddSource['kind'], string> = {
  pasted: 'Pasted', switchboard: 'Already in Switchboard', 'host-config': 'Host app config', registry: 'MCP Registry',
};

export function safeSourceLabel(label: string) {
  if (labels.has(label)) return true;
  if (looksLikeSecret(label) || /[\r\n]/.test(label)) return false;
  return /^(?:Claude Code|Codex) \([a-z0-9][a-z0-9_-]{0,63}\)$/.test(label) ||
    /^Claude Code plugin [a-z0-9][a-z0-9._-]{0,63}(?:@[a-z0-9][a-z0-9._-]{0,63})?$/.test(label);
}

function sourceView({ kind, label, publisher }: ToolAddSource) {
  const safePublisher = publisher && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(publisher) &&
    !/\s/.test(publisher) && !looksLikeSecret(publisher) ? publisher : undefined;
  return { kind, label: safeSourceLabel(label) ? label : fallback[kind], ...(safePublisher ? { publisher: safePublisher } : {}) };
}

function candidateView(candidate?: ToolAddCandidate) {
  if (!candidate) return {};
  return candidate.type === 'http' ? { url: candidate.url } : { command: candidate.command, args: candidate.args };
}

export function agentView(add: ToolAdd) {
  const { id, status, error, candidate, source, input, origin, targets, renamedFrom, choices } = add;
  const name = candidate?.name ?? (input.kind === 'name' ? displayName(input.name) : 'tool');
  return {
    id, status, ...(error ? { error } : {}), name, origin, ...candidateView(candidate),
    ...(candidate?.type === 'stdio' && candidate.cwd ? { cwd: candidate.cwd } : {}),
    ...(source ? { source: sourceView(source) } : {}), targets, ...(renamedFrom ? { renamedFrom } : {}),
    ...(choices ? { choices: choices.map(({ candidate, source }) => {
      const { label, publisher } = sourceView(source);
      return { ...candidateView(candidate), label, ...(publisher ? { publisher } : {}) };
    }) } : {}),
  };
}

function displayName(name: string) {
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 64);
  return slug && !looksLikeSecret(slug) ? slug : 'tool';
}

export type AgentToolAdd = ReturnType<typeof agentView>;

export const waitingToolAdds = (adds: ToolAdd[]) =>
  adds.filter(add => add.status !== 'added' && add.status !== 'dismissed').map(agentView);

const quote = (argument: string) => /^[a-z\d/_@.=:~-]+$/i.test(argument) && !/\s/.test(argument)
  ? argument : JSON.stringify(argument);
const endpoint = ({ url, command, args }: ReturnType<typeof candidateView>) =>
  url ?? (command ? [command, ...args ?? []].map(quote).join(' ') : '');

export function toolAddSummary(add: AgentToolAdd): string {
  if (add.status === 'needs-choice') {
    return [
      ...(add.choices ?? []).map((choice, i) => `${i + 1}. ${endpoint(choice)} (${choice.label}${choice.publisher ? `, ${choice.publisher}` : ''})`),
      'Pick one in Switchboard.',
    ].join('\n');
  }
  if (add.status === 'not-found') return "Not found in your apps or the MCP Registry. Run again with the server's URL.";
  if (add.status === 'failed') return toolAddFailure(add.error);
  return `Prepared ${add.name}: ${endpoint(add)} (${add.source?.label}). Confirm it in Switchboard → Add a tool (run: switchboard ui).`;
}

export function toolAddFailure(code?: ToolAdd['error'] | 'unknown_server' | 'unknown_class') {
  switch (code) {
    case 'private_address': return 'This address cannot be prepared from here. Use Add a tool in Switchboard.';
    case 'needs_env': return 'This server needs environment settings. Keep it in the host app.';
    case 'unsupported': return "Switchboard can't add this server as listed.";
    case 'limit': return 'The waiting list is full. Review waiting adds in Switchboard.';
    case 'invalid_note': return 'The note must be at most 280 characters.';
    case 'name_taken': return 'That name is already used for a different server.';
    default: return 'Invalid tool add. Supply a server name, URL, or command and valid targets.';
  }
}

export function toolAddErrorMessage(error: ToolAddError) {
  if (error.details.reason === 'secret') return 'That looks like a key. Keys go in the key field on a card in Switchboard.';
  return error.details.message ?? error.details.reason ?? toolAddFailure(error.code);
}

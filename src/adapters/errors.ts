// Limit classification and Retry-After parsing adapted from rodolfonobrega/agentbridge
// @4cbffb1, src/core/errors.ts (MIT). Provider-specific signals take precedence.
import { object } from '../config.js';
import { redact, redactEnvSecrets } from '../redact.js';
import type { Failure } from '../types.js';
import { isThreadSetupError, messageCause, threadHostToolFailure } from './codex-causes.js';
import { date, failed, text } from './shared.js';

export function retryHeaderMs(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  if (/^\d+(\.\d+)?$/.test(String(value).trim())) return Math.round(Number(value) * 1000);
  const time = Date.parse(String(value));
  return Number.isFinite(time) ? Math.max(0, time - Date.now()) : undefined;
}

export function outage(reason: string): Failure {
  return { outcome: 'outage', reason };
}

export function cap(reason: string, resetAt?: string, capScope?: string): Failure {
  return { outcome: 'cap', reason, resetAt, capScope };
}

const serverStatus = (value: unknown) => Number(value) >= 500 && Number(value) <= 599;

export function claudeFailure(event: Record<string, unknown>, message: string, model: string): Failure | undefined {
  const info = object(event.rate_limit_info);
  if (info.status === 'rejected' || info.isUsingOverage === true || event.isUsingOverage === true) {
    const type = text(info.rateLimitType);
    const scope = type && /(?:sonnet|opus|haiku|fable)/i.test(type) ? model : '*';
    return cap(info.isUsingOverage === true || event.isUsingOverage === true
      ? 'Claude reported overage use' : 'Claude usage window rejected', date(info.resetsAt ?? event.resetsAt), scope);
  }
  const error = text(event.error) ?? text(object(event.error).type) ?? text(event.code);
  const status = event.api_error_status ?? event.status ?? object(event.error).status;
  const explicitOther = ['authentication_failed', 'authentication_error', 'billing_error', 'invalid_request', 'invalid_request_error', 'model_not_found'];
  if (error && explicitOther.includes(error)) return failed(error);
  if (status === 401 || status === 403) return failed(`Claude HTTP ${status}`);
  if (error && ['usage_limit_reached', 'model_requires_usage_credits', 'credits_required'].includes(error)) {
    return cap(error, undefined, error === 'usage_limit_reached' ? '*' : model);
  }
  if (error && ['overloaded', 'overloaded_error', 'server_error', 'connection_failed', 'no_response', 'stream_idle_timeout'].includes(error)) {
    return outage(error);
  }
  if (serverStatus(status) || Number(status) === 429) return outage(`Claude HTTP ${status}`);
  if (/\bYou['’]ve hit your [a-z -]{0,40}limit\b/i.test(message)) return cap('Claude usage limit reached', undefined, '*');
  return undefined;
}

function classifyCodexFailure(error: Record<string, unknown>, message: string): Failure | undefined {
  const raw = error.codexErrorInfo;
  const typed = object(raw);
  const info = text(raw) ?? Object.keys(typed)[0];
  if (message.includes('Quota exceeded. Check your plan and billing details.')) {
    return failed('Codex quota exceeded: API billing alarm', { alarm: true });
  }
  const modelCap = /\busage limit for\b/i.test(message);
  if (info === 'usageLimitExceeded') return cap(info, undefined, modelCap ? undefined : '*');
  if (info === 'serverOverloaded' || info === 'internalServerError') return outage(info);
  if (info?.startsWith('responseStream')) return outage('Codex response stream failed');
  if (info === 'httpConnectionFailed') {
    const rawStatus = object(typed[info]).httpStatusCode;
    if (rawStatus == null) return outage(info);
    const status = typeof rawStatus === 'number' || typeof rawStatus === 'string' ? Number(rawStatus) : NaN;
    if (serverStatus(status)) return outage(info);
    return failed(Number.isInteger(status) && status >= 100 && status <= 599
      ? `Codex HTTP ${status}` : 'Codex HTTP connection failed');
  }
  if (info && info !== 'other') return undefined;
  if (modelCap || /You['’]ve hit your usage limit/.test(message)) return cap('Codex usage limit reached', undefined, modelCap ? undefined : '*');
  if (message.includes('Selected model is at capacity')) return outage('Selected model is at capacity');
}

const codexMessageLimit = 512;
// Codex can report new error kinds. Only show plain, bounded identifiers.
const codexKind = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

function codexMessageExcerpt(message: string, redactMessage?: (value: string) => string) {
  if (!message) return;
  const safe = (redactMessage ? redactMessage(message) : redact(redactEnvSecrets(message)))
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
  return safe.length > codexMessageLimit ? safe.slice(0, codexMessageLimit - 1) + '…' : text(safe);
}

export function codexFailure(error: Record<string, unknown> | undefined,
  context?: { method?: string; observedCause?: string; hostMcpNames?: ReadonlySet<string>;
    redactMessage?: (value: string) => string; omitMessage?: boolean }): Failure {
  if (!error) {
    const reason = 'Codex turn failed without an error';
    return failed(context?.observedCause ? `${reason}: ${context.observedCause}` : reason);
  }
  const message = text(error.message) ?? '';
  const method = context?.method;
  const code = typeof error.code === 'number' && Number.isSafeInteger(error.code) ? error.code : undefined;
  // Thread setup errors can quote settings or MCP response bodies containing routing terms.
  const classification = classifyCodexFailure(error, isThreadSetupError(message, method, code) ? '' : message);
  const rawInfo = error.codexErrorInfo;
  const errorInfo = text(rawInfo) ?? Object.keys(object(rawInfo))[0];

  const subject = method ? `Codex ${method} failed` : 'Codex turn failed';
  const where = code === undefined ? subject : `${subject} (${method ? 'JSON-RPC' : 'code'} ${code})`;
  const primary = messageCause(message, method, code, errorInfo, context?.hostMcpNames);
  const additional = messageCause(text(error.additionalDetails) ?? '', method, code, errorInfo, context?.hostMcpNames);
  const classifiedTurn = classification && (classification.outcome !== 'other' || classification.alarm === true);
  // Preserve the existing reason for RPC errors, caps, outages and billing alarms.
  const detail = method || classifiedTurn
    ? primary ?? additional ?? (!message && !classification ? context?.observedCause : undefined)
    : [...new Set([
      primary ?? (context?.omitMessage ? undefined : codexMessageExcerpt(message, context?.redactMessage)),
      additional,
      context?.observedCause,
    ].filter(part => part !== undefined))].join('; ');
  if (classification && !method && !detail) return classification;
  const kind = !method && !classification && errorInfo && errorInfo !== 'other' && codexKind.test(errorInfo)
    && codexMessageExcerpt(errorInfo, context?.redactMessage) === errorInfo ? errorInfo : undefined;
  const label = classification ? `${where} (${classification.reason})` : kind ? `${where} (${kind})` : where;
  const reason = detail ? `${label}: ${detail}` : label;
  if (classification) return { ...classification, reason };
  if (method && context?.hostMcpNames?.size) {
    const hostTool = threadHostToolFailure(error, method);
    if (hostTool && context.hostMcpNames.has(hostTool.name)) return outage(reason);
  }
  return failed(reason);
}

export function goFailure(value: unknown): Failure | undefined {
  const error = object(value);
  const data = object(error.data);
  const action = object(error.action);
  const body = object(data.responseBody);
  const message = [error.name, error.message, data.message, data.responseBody, body.name, body.message].map(item => text(item) ?? '').join(' ');
  const status = error.statusCode ?? data.statusCode;
  if (/CreditsError|Insufficient balance/i.test(message)) {
    return failed('OpenCode Go attempted balance billing', { alarm: true });
  }
  if (action.reason === 'account_rate_limit' || /\bGoUsageLimitError\b/.test(message)) {
    const headers = object(data.responseHeaders ?? error.headers);
    const retryAfter = Object.entries(headers).find(([key]) => key.toLowerCase() === 'retry-after')?.[1];
    const delay = retryHeaderMs(retryAfter);
    const reset = typeof error.next === 'number' && error.next > 0 ? date(error.next / 1000)
      : delay !== undefined ? date((Date.now() + delay) / 1000) : undefined;
    return cap('OpenCode Go account_rate_limit', reset, '*');
  }
  if (serverStatus(status) || Number(status) === 429 || /\bToo Many Requests\b/i.test(message) || /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|connection failed)\b/i.test(message)) {
    return outage(status ? `OpenCode Go HTTP ${status}` : 'OpenCode Go connection failed');
  }
}

export function agyFailure(exit: number | null, error: Record<string, unknown>, message: string): Failure | undefined {
  const nested = object(error.error);
  const code = text(error.code ?? nested.code ?? error.reason ?? nested.reason ?? error.status ?? nested.status);
  const status = error.statusCode ?? nested.statusCode ?? error.http_status ?? error.status ?? nested.status;
  const retryable = error.retryable ?? nested.retryable;
  if (exit === 2) return failed('agy exited in API-key mode', { alarm: true });
  if ((Number(status) === 403 || /\b403\b/.test(message)) &&
      /(?:disabled|suspended).{0,100}(?:terms of service|terms violation)|(?:terms of service|terms violation).{0,100}(?:disabled|suspended)/is.test(message)) {
    return failed('agy account disabled for Terms of Service violation', { alarm: true, blockProvider: true });
  }
  if (message.includes('Your AI credits balance is too low to continue.')) {
    return { ...cap('agy AI credits balance is too low'), alarm: true };
  }
  if (exit === 3) {
    if (retryable === true || code === 'UNAVAILABLE' || code === 'MODEL_CAPACITY_EXHAUSTED' || serverStatus(status)) {
      return outage(code ?? 'agy temporary provider failure');
    }
    if (retryable === false && code && ['QUOTA_EXHAUSTED', 'RESOURCE_EXHAUSTED', 'MODEL_QUOTA_EXHAUSTED'].includes(code)) {
      return cap(code);
    }
  }
}

import { object } from '../config.js';
import type { Account, Failure, Job, Model, NormEvent, Preflight, Route, ToolEvent, ToolResult } from '../types.js';
import { ProviderError, type Process } from './process.js';

export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length ? value : undefined;
}

export function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(object) : [];
}

// A terminal snapshot may be the first update, and providers can repeat it.
export function toolEvents(emit: (event: NormEvent) => void, watchdog: Pick<Process, 'toolStarted' | 'toolFinished'>) {
  const calls = new Map<string, 'started' | 'finished'>();
  return (id: string | undefined, tool: () => ToolEvent, result?: Omit<ToolResult, 'id'>, active = true) => {
    if (id && calls.get(id) !== 'finished') {
      if (result) watchdog.toolFinished(id);
      else if (active) watchdog.toolStarted(id);
    }
    if (!id || !calls.has(id)) {
      emit({ type: 'tool', tool: { ...tool(), id } });
      if (id) calls.set(id, 'started');
    }
    if (id && result && calls.get(id) === 'started') {
      calls.set(id, 'finished');
      emit({ type: 'tool_result', result: { ...result, id } });
    }
  };
}

export function json(line: string): Record<string, unknown> {
  try { return object(JSON.parse(line)); } catch { return {}; }
}

export function date(value: unknown): string | undefined {
  const ms = typeof value === 'number' ? value * 1000
    : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : Number.NaN;
  if (Number.isFinite(ms) && ms > 0 && Math.abs(ms) <= 8.64e15) return new Date(ms).toISOString();
}

export function latestReset(dates: (string | undefined)[]): string | undefined {
  return dates.filter((time): time is string => time !== undefined).sort().at(-1);
}

// A missing or unreadable version is never verified.
export function atLeast(version: string | undefined, minimum: string): boolean {
  if (!version) return false;
  const [actual, floor] = [version, minimum].map(value => value.split('.').map(Number));
  const index = floor.findIndex((part, i) => actual[i] !== part);
  return index < 0 || actual[index] > floor[index];
}

export function failed(reason: string, extra: Partial<Failure> = {}): Failure {
  return { outcome: 'other', reason, ...extra };
}

export function preflightError(error: unknown): Preflight {
  const { outcome, ...failure } = error instanceof ProviderError ? error.failure : failed('invalid provider response');
  return { ok: false, kind: outcome, ...failure };
}

export function validateModel(models: Model[], route: Route): Model {
  const model = models.find(model => model.id === route.model);
  if (!model) throw new ProviderError(failed(`model unavailable: ${route.model}`));
  if (route.effort !== null && !model.efforts.includes(route.effort)) {
    throw new ProviderError(failed(`unsupported effort ${route.effort} for ${route.model}`));
  }
  return model;
}

export function resumeId(job: Job, account: Account): string | undefined {
  if (job.resume?.account === account.id && job.resume.provider === account.provider) return job.resume.id;
}

export function optIn(account: Account): string | undefined {
  if (account.provider === 'opencode-go' && !account.overageOffConfirmed) return 'overage attestation missing';
  if (account.provider === 'agy' && !account.riskAccepted) return 'agy risk not accepted';
}

// Catalogs assess trials with --effort. Only a key name can enter the trial record.
export function effortSetting(provider: 'claude' | 'agy', settings: unknown, explicitEffort: boolean): string | undefined {
  const modelSettings = object(settings).modelSettings;
  const pending = [{ item: settings, perModel: false }];
  while (pending.length) {
    const { item, perModel } = pending.pop()!;
    if (!item || typeof item !== 'object') continue;
    for (const [key, value] of Object.entries(item)) {
      // Claude's launch flag takes precedence over root and per-model defaults.
      if (provider === 'claude' && explicitEffort && (item === settings || perModel) &&
          key === 'effortLevel' && typeof value === 'string') continue;
      // agy includes this transcript display preference even when it is off.
      if (provider === 'agy' && explicitEffort && item === settings && key === 'showThinking' && typeof value === 'boolean') continue;
      if (/^(?:effort(?:Level|ByModel|Levels)?|modelEffort(?:Levels?)?|alwaysThinkingEnabled|thinking(?:Level|Budget|Enabled)?|reasoningEffort|CLAUDE_CODE_EFFORT_LEVEL|MAX_THINKING_TOKENS|CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING)$/i.test(key)) return key;
      if (/effort|thinking/i.test(key)) return /effort/i.test(key) ? 'effort' : 'thinking';
      if (typeof value === 'object' && value) pending.push({ item: value, perModel: item === modelSettings && !Array.isArray(item) });
    }
  }
}

export const effortRejected = (diagnostic: string) =>
  /(?:invalid|unknown|unsupported|unrecognized|unexpected|not supported|rejected)[^\n]{0,100}effort|effort[^\n]{0,100}(?:invalid|unknown|unsupported|unrecognized|not supported|rejected)/i.test(diagnostic);

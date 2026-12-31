import { duration, foundProblems, memberName, type FusionEvent } from '../fusion.js';
import { redact, redacted } from '../redact.js';

const truncated = '… [truncated]';

const privateFields = /(?:token|password|passwd|secret|apikey|accesskey(?:id)?|privatekey|credential|authorization|cookie)s?$|(?:prompt|reasoning|thinking|metadata)$|^(?:env|environment|headers|meta|raw|signature|attachments?)$/i;

function truncate(value: string, limit: number): string {
  return value.length <= limit ? value : value.slice(0, limit - truncated.length) + truncated;
}

function preview(value: unknown, limit: number): unknown {
  let budget = limit;
  function walk(item: unknown, depth: number): unknown {
    if (budget < 32 || depth > 4) return truncated;
    budget -= 16;
    if (typeof item === 'string') {
      const value = truncate(redact(item.slice(0, limit * 2)), budget);
      budget -= value.length;
      return value;
    }
    if (Array.isArray(item)) return item.slice(0, 20).map(entry => walk(entry, depth + 1));
    if (item && typeof item === 'object') {
      return Object.fromEntries(Object.entries(item).slice(0, 20).flatMap(([key, value]) => {
        if (budget < 32) return [];
        const label = truncate(redact(key), 64);
        budget -= label.length;
        return [[label, privateFields.test(key.replace(/[^a-z0-9]/gi, '')) ? redacted : walk(value, depth + 1)]];
      }));
    }
    return item;
  }
  return walk(value, 0);
}

export function displayInput(value: unknown): Record<string, unknown> {
  const safe = preview(value, 1800) ?? {};
  const json = JSON.stringify(safe);
  if (json.length > 2048) return { summary: truncate(json, 2000) };
  return typeof safe === 'object' && !Array.isArray(safe) ? safe as Record<string, unknown> : { value: safe };
}

export function displayOutput(value: unknown, limit = 4096): string {
  const safe = preview(value, limit);
  return truncate(typeof safe === 'string' ? safe : JSON.stringify(safe) ?? '', limit);
}

export function fusionTitle({ member, role, model, effort }: Extract<FusionEvent, { type: 'start' }>): string {
  return displayOutput(`${memberName(member, role)} · ${model} · ${effort ?? 'default'}`, 120);
}

export function fusionText(event: Exclude<FusionEvent, { type: 'start' }>): string {
  if (event.type === 'progress') return `Still working · ${duration(event.ms)}`;
  const reviewer = event.role === 'reviewer';
  if (event.outcome === 'ok' && reviewer) {
    return event.reason === foundProblems ? 'Found problems. The lead is fixing them.' : 'No problems found.';
  }
  if (event.outcome === 'ok') return `Answered in ${duration(event.ms)}`;
  if (event.outcome === 'cancelled') return 'Stopped: the run was cancelled.';
  return `No ${reviewer ? 'review' : 'answer'}: ${displayOutput(event.reason, 1000).replace(/\.$/, '')}. Continuing without it.`;
}

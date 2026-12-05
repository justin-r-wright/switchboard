import type { RunLog } from './state.js';
import type { Provider } from './types.js';

export function isRequiredTool(required: readonly string[] | undefined, name: string): boolean {
  return required?.includes('*') === true || required?.includes(name) === true;
}

export function classToolOwnsFailure(run: RunLog, provider: Provider, name: string): boolean {
  return provider !== 'agy' && run.tools?.class.includes(name) === true &&
    !run.tools.withheld?.some(tool => tool.name === name);
}

export type HostToolStatus = {
  name: string;
  host?: string;
  cause: string;
  required: boolean;
  lastFailed: string;
  run: string;
};

export function hostToolHealth(runs: RunLog[]): HostToolStatus[] {
  const latest = new Map<string, { time: number; unavailable?: HostToolStatus }>();
  for (const run of runs) {
    const host = run.origin?.agentName;
    for (const attempt of run.attempts.toReversed()) {
      if (!attempt.hostTools) continue;
      for (const name of attempt.hostTools.forwarded) {
        if (classToolOwnsFailure(run, attempt.provider, name)) continue;
        const failure = attempt.hostTools.unavailable?.find(entry => entry.name === name);
        // A failed attempt without a tool outcome does not demonstrate recovery.
        if (!failure && attempt.outcome !== 'ok') continue;
        const at = attempt.ended ?? attempt.started ?? run.ended ?? run.started;
        const time = Date.parse(at) || 0;
        const key = JSON.stringify([run.platform, host, name]);
        if ((latest.get(key)?.time ?? -Infinity) >= time) continue;
        const unavailable = failure && {
          name, host, cause: failure.cause, required: Boolean(failure.required), lastFailed: at, run: run.run,
        };
        latest.set(key, { time, unavailable });
      }
    }
  }
  return [...latest.values()].flatMap(({ unavailable }) => unavailable ? [unavailable] : []);
}

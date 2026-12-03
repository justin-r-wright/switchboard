import type { RunLog } from './state.js';

export type HostToolStatus = {
  name: string;
  host?: string;
  cause: string;
  required: boolean;
  lastFailed: string;
  run: string;
};

export function hostToolHealth(runs: RunLog[]): HostToolStatus[] {
  const seen = new Set<string>();
  const unavailable: HostToolStatus[] = [];
  for (const run of runs) {
    const host = run.origin?.agentName;
    for (const attempt of run.attempts.toReversed()) {
      if (!attempt.hostTools) continue;
      for (const name of attempt.hostTools.forwarded) {
        const key = `${host ?? ''}\0${name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const failure = attempt.hostTools.unavailable?.find(entry => entry.name === name);
        if (failure) {
          unavailable.push({ name, host, cause: failure.cause, required: Boolean(failure.required),
            lastFailed: attempt.ended ?? attempt.started ?? run.started, run: run.run });
        }
      }
    }
  }
  return unavailable;
}

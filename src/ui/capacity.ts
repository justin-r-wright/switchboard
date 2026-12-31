import { primaryKey, type Facts } from '../adaptive-policy.js';
import { autoPause, checkPause, readAdaptive, recheckPaused, routeAt } from '../adaptive-state.js';
import { settingsSnapshot } from '../config.js';
import { usageConnection } from '../usage.js';
import type { Account, Class } from '../types.js';

type Snapshot = ReturnType<typeof settingsSnapshot>;
const minute = 60_000;
const periodic = 15 * minute;

// Jobs run in other processes. Discover their pauses from private state, then wake at
// the earliest reset or periodic check. Only one pass can be in flight at a time.
export function capacityScheduler(
  check: (account: Account, snapshot: Snapshot, members: Set<string>) => Promise<void>,
  facts: (snapshot: Snapshot, cls: Class, routeIndex: number) => Facts,
) {
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  const checked = new Map<string, number>();

  async function scan() {
    const now = Date.now();
    let next = now + minute;
    const file = readAdaptive();
    const snapshot = settingsSnapshot({ readOnly: true });
    const { config } = snapshot;
    const targets = new Map<string, { account: Account; names: { name: string; routeIndex: number }[]; members: Set<string>; at: number }>();
    for (const cls of config.classes) for (const [routeIndex, route] of cls.routes.entries()) {
      const owner = file.classes[cls.name];
      const state = routeAt(owner, routeIndex);
      const pause = state?.paused;
      const trial = state?.trial;
      if (!pause || !autoPause(pause.code) || !Number.isFinite(Date.parse(pause.at)) ||
          !trial || trial.invalid || !route ||
          (trial.closed && !state.applied) || owner.source?.kind === 'pending' ||
          state.route !== primaryKey(config, cls, routeIndex)) continue;
      const ids = 'account' in route ? [route.account] :
        config.groups?.find(group => group.name === route.group)?.accounts ?? [];
      const account = config.accounts.find(item => item.id === ids[(pause.member ?? 1) - 1]);
      // Nothing re-reads agy’s model list on a schedule, so its check pauses wait for the next job.
      if (!account || (account.provider === 'agy' && checkPause(pause.code))) continue;
      // One account read returns all pools. Scope the windows separately for each class.
      const key = usageConnection(account);
      const target = targets.get(key) ?? { account, names: [], members: new Set<string>(), at: Infinity };
      target.names.push({ name: cls.name, routeIndex });
      for (const id of ids) target.members.add(id);
      const last = checked.get(key) ?? 0;
      const reset = pause.resetAt ? Date.parse(pause.resetAt) : 0;
      target.at = Math.min(target.at, Math.max(last, Date.parse(pause.at)) + periodic, reset > last ? reset : Infinity);
      targets.set(key, target);
    }
    for (const key of checked.keys()) if (!targets.has(key)) checked.delete(key);
    for (const [key, { account, names, members, at }] of targets) {
      if (at > now) {
        next = Math.min(next, at);
        continue;
      }
      checked.set(key, now);
      if (closed) break;
      try {
        // agy has no passive usage command. Only consume an existing fresh reading.
        if (account.provider !== 'agy') await check(account, snapshot, members);
        if (!closed) await recheckPaused(snapshot.revision, names, facts);
        next = now; // Pick up any reset time learned by this read.
      } catch { /* A failed check leaves the pause in place until the next pass. */ }
    }
    return next;
  }

  async function run() {
    clearTimeout(timer);
    const next = await scan().catch(() => Date.now() + minute);
    if (!closed) timer = setTimeout(run, Math.max(1, next - Date.now())).unref();
  }
  return { run, close() { closed = true; clearTimeout(timer); } };
}

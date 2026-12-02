import { agy, agyScope } from './agy.js';
import { claude } from './claude.js';
import { codex } from './codex.js';
import { opencodeGo } from './opencode-go.js';
import type { Account, Adapter, Route } from '../types.js';

export const adapters = { claude, codex, 'opencode-go': opencodeGo, agy } satisfies Record<Account['provider'], Adapter>;

export function capScope(account: Account, route: Route): string {
  return account.provider === 'agy' ? agyScope(route.model) : route.model;
}

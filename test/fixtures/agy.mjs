import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function fakeAgySignIn(home) {
  const dir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'antigravity-oauth-token'), 'fixture', { mode: 0o600 });
}

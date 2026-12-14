import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeAgySignIn } from './fixtures/agy.mjs';

const root = mkdtempSync(join(tmpdir(), 'switchboard-demo-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));

const isolated = {
  HOME: join(root, 'home'),
  XDG_CONFIG_HOME: join(root, 'config'),
  XDG_STATE_HOME: join(root, 'state'),
};
const fakeBin = fileURLToPath(new URL('./fake-cli', import.meta.url));
Object.assign(process.env, isolated, { PATH: [fakeBin, process.env.PATH].join(delimiter) });

const accounts = [
  { id: 'claude-a', provider: 'claude', home: '~/claude-a/usage-demo' },
  { id: 'claude-b', provider: 'claude', home: '~/claude-b/usage-soon' },
  { id: 'codex-a', provider: 'codex', home: '~/codex-a/update-fail' },
  { id: 'go-a', provider: 'opencode-go', home: '~/go-a/opencode', overageOffConfirmed: true },
  { id: 'agy-a', provider: 'agy', home: '~/agy-a/usage-fixture', riskAccepted: true },
].map(account => ({ ...account, bin: join(fakeBin, account.provider === 'opencode-go' ? 'opencode' : account.provider) }));
const classes = ['planning', 'coding', 'design', 'review'].map((name, index) => ({
  name,
  routes: [
    { account: 'claude-a', model: 'haiku', effort: 'high' },
    { account: 'claude-b', model: 'haiku', effort: index < 2 ? 'high' : 'low' },
    { account: 'codex-a', model: 'gpt-6.2-sol', effort: 'xhigh' },
  ],
}));

const { absoluteAccount, saveConfig } = await import('../dist/config.js');
for (const account of accounts) {
  const { home } = absoluteAccount(account);
  mkdirSync(home, { recursive: true });
  if (account.provider === 'agy') fakeAgySignIn(home);
  writeFileSync(join(home, 'cli-update-delay'), '2500');
  if (account.provider === 'opencode-go') {
    writeFileSync(join(home, 'cli-version'), '1.19.6');
    writeFileSync(join(home, 'cli-next'), '2.4.3');
    const authDir = join(home, 'data', 'opencode');
    mkdirSync(authDir, { recursive: true });
    writeFileSync(
      join(authDir, 'auth.json'),
      JSON.stringify({ 'opencode-go': { type: 'api', key: 'oc_sk_demo_fixture_00000000' } }),
      { mode: 0o600 },
    );
  }
}
saveConfig({ version: 1, accounts, classes });

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url !== 'https://opencode.ai/inference/go/v1/usage') return originalFetch(input, init);
  const hourMs = 3_600_000;
  return Response.json({
    usage: {
      rolling: { status: 'ok', percent: 30, resetsAt: new Date(Date.now() + 3 * hourMs).toISOString() },
      weekly: { status: 'ok', percent: 55, resetsAt: new Date(Date.now() + 4 * 24 * hourMs).toISOString() },
      monthly: { status: 'ok', percent: 15, resetsAt: new Date(Date.now() + 12 * 24 * hourMs).toISOString() },
    },
  });
};

const work = join(root, 'work');
mkdirSync(work);
const { startUi } = await import('../dist/ui/server.js');
const latest = {
  claude: { method: 'npm', latest: '1.1.0' },
  codex: { method: 'npm', latest: '1.1.0' },
  'opencode-go': { method: 'brew', latest: '2.4.3' },
  agy: { method: 'self', selfStatus: { success: false, message: 'The previous automatic update failed.' } },
};
console.log('Demo HOME', isolated.HOME);
console.log('Demo XDG_STATE_HOME', isolated.XDG_STATE_HOME);
console.log('Demo PID', process.pid);
await startUi({ port: process.argv[2] === undefined ? undefined : Number(process.argv[2]),
  latest: async ({ provider }) => latest[provider] });

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const env = Object.entries(isolated).map(([key, value]) => `${key}=${quote(value)}`).join(' ');
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
console.log(`env ${env} PATH=${quote(fakeBin)}:"$PATH" node ${quote(cli)} run ${classes[0].name} --cwd ${quote(work)} -- "hello"`);

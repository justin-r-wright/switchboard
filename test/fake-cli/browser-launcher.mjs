// A synthetic browser launcher in the place of a Playwright MCP server. It creates a disposable profile under
// TMPDIR, starts the test browser detached in its own process group, and on input EOF closes it over its own
// pipe, waits for it to exit and removes the profile. SIGTERM makes it abandon the browser, like a killed launcher.
// Config: the JSON file named by MULTICA_TEST_BROWSER.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const configPath = process.env.MULTICA_TEST_BROWSER;
const config = JSON.parse(readFileSync(configPath, 'utf8'));
const profile = mkdtempSync(join(process.env.TMPDIR, config.profilePrefix ?? 'playwright_chromiumdev_profile-'));
writeFileSync(join(profile, 'Local State'), '{}');
const browser = spawn(config.executable, [config.script, ...(config.headed ? [] : ['--headless']),
  `--user-data-dir=${profile}`, `--fixture-config=${configPath}`], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
browser.stdin.on('error', () => {});
// Report the launch only once the browser is running its own code, as a launcher waits for its browser to connect.
const ready = join(config.state, `browser-${browser.pid}.json`);
for (const deadline = Date.now() + 10_000; !existsSync(ready);) {
  if (Date.now() >= deadline || browser.exitCode !== null) process.exit(3);
  await delay(10);
}
const record = join(config.state, `launch-${process.pid}.json`);
writeFileSync(`${record}.tmp`, JSON.stringify({ launcher: process.pid, browser: browser.pid, profile }));
renameSync(`${record}.tmp`, record);
process.on('SIGTERM', () => process.exit(0));
process.stdin.on('end', () => {
  if (config.abandon) process.exit(0);
  browser.stdin.write('close\n');
  browser.once('exit', () => {
    rmSync(profile, { recursive: true, force: true });
    process.exit(0);
  });
});
process.stdin.resume();

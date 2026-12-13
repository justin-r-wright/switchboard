// A disposable test browser. It runs under a copy of the Node binary named like a browser, so the kernel reports
// a browser name, and takes Chromium-style flags. The main process owns a renderer-like helper and a synthetic
// code-sign clone. It closes on a "close" line from its launcher or on SIGTERM after a delay, writes a close
// marker and removes its clone before it exits. Stdin EOF alone does not close it, like a real detached browser.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const args = process.argv.slice(2);
const option = name => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const helperType = option('type');
const parent = Number(option('fixture-parent'));

if (helperType) {
  // Renderer-like helpers exit once their browser is gone. The clone cleanup helper outlives the main briefly.
  if (helperType === 'code-sign-clone-cleanup') {
    await delay(400);
    writeFileSync(join(option('fixture-state'), `cleanup-${parent}`), 'done');
    process.exit(0);
  }
  // Like a renderer on its IPC pipe, it exits as soon as the browser's end of its input closes.
  process.stdin.on('end', () => process.exit(0)).resume();
  setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 50);
} else {
  const config = JSON.parse(readFileSync(option('fixture-config'), 'utf8'));
  const clone = join(config.cloneDir, `code_sign_clone.${randomBytes(3).toString('hex')}`);
  mkdirSync(clone, { recursive: true });
  writeFileSync(join(clone, 'fixture'), 'clone');
  const helper = spawn(process.execPath, [process.argv[1], '--type=renderer', `--fixture-parent=${process.pid}`],
    { stdio: ['pipe', 'ignore', 'ignore'] });
  helper.stdin.on('error', () => {});
  const record = join(config.state, `browser-${process.pid}.json`);
  writeFileSync(`${record}.tmp`, JSON.stringify({ pid: process.pid, helper: helper.pid, clone }));
  renameSync(`${record}.tmp`, record);
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await delay(config.closeDelayMs ?? 0);
    rmSync(clone, { recursive: true, force: true });
    if (config.cleanupHelper) {
      spawn(process.execPath, [process.argv[1], '--type=code-sign-clone-cleanup', `--fixture-parent=${process.pid}`,
        `--fixture-state=${config.state}`], { stdio: 'ignore', detached: true }).unref();
    }
    writeFileSync(join(config.state, `closed-${process.pid}`), 'closed');
    process.exit(0);
  };
  process.on('SIGTERM', () => { if (!config.ignoreTerm) void close(); });
  process.on('SIGHUP', () => {});
  process.on('SIGINT', () => {});
  createInterface({ input: process.stdin }).on('line', line => { if (line === 'close') void close(); });
  setInterval(() => {}, 1000);
}

// The browser launcher for cleanup.mjs, started by the fake provider. Playwright launches a real headless
// browser with its own disposable profile under TMPDIR, opens a local blank page and answers page queries
// through files in the state folder. Input EOF closes the browser the way a Playwright MCP server does.
// No debugging port is opened: Playwright talks to the browser over its pipe.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const config = JSON.parse(readFileSync(process.env.MULTICA_TEST_BROWSER, 'utf8'));
const write = (name, value) => {
  const path = join(config.state, name);
  writeFileSync(`${path}.tmp`, JSON.stringify(value));
  renameSync(`${path}.tmp`, path);
};
try {
  const { chromium } = await import(config.module);
  const browser = await chromium.launch({ executablePath: config.executable });
  const page = await browser.newPage();
  await page.setContent('<title>switchboard-fixture</title><p>blank</p>');
  write(`launch-${process.pid}.json`, { launcher: process.pid, root: process.env.TMPDIR });
  let closing = false;
  process.stdin.on('end', async () => {
    closing = true;
    await browser.close().catch(() => {});
    process.exit(0);
  });
  process.stdin.resume();
  for (let query = 1; !closing; query++) {
    const path = join(config.state, `query-${process.pid}-${query}`);
    while (!existsSync(path) && !closing) await delay(20);
    if (closing) break;
    write(`answer-${process.pid}-${query}.json`, { title: await page.evaluate(() => document.title) });
  }
} catch (error) {
  appendFileSync(join(config.state, `error-${process.pid}.txt`), `${error?.message ?? error}\n`);
  process.exit(3);
}

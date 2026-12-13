// JRWP-980. Check that recorded fixes stay inspectable and belong to one original job.
// Every profile, run and verdict is synthetic and lives in a temporary folder. Only local HTTP and the fake Codex CLI run.
// Install Playwright separately, then run: node test/browser/adaptive-clear.mjs (PROBE_WIDTH=375 runs one width).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'switchboard-adaptive-browser-'));
const configHome = join(root, 'config');
const stateHome = join(root, 'state');
const cwd = join(root, 'work');
mkdirSync(join(root, 'home'), { recursive: true });
mkdirSync(cwd);
Object.assign(process.env, {
  HOME: join(root, 'home'),
  XDG_CONFIG_HOME: configHome,
  XDG_STATE_HOME: stateHome,
  XDG_CACHE_HOME: join(root, 'cache'),
});
for (const name of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'])
  delete process.env[name];

const { saveConfig } = await import('../../dist/config.js');
const { uiAccess } = await import('../../dist/ui/access.js');
const { createUiServer } = await import('../../dist/ui/server.js');
const { uiHeaders } = await import('../ui-access.mjs');
const { adaptiveConfig, makeCodexHomes, seededRun, seedTrial } =
  await import('../adaptive-fixtures.mjs');
const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');

const save = (config) => {
  saveConfig(config);
  makeCodexHomes(configHome, config);
};

test('Unlink keeps the timing, focus and ownership message in sync', async (t) => {
  const prev = process.cwd();
  process.chdir(cwd);
  t.after(() => {
    process.chdir(prev);
    rmSync(root, { recursive: true, force: true });
  });
  save(adaptiveConfig());
  const secret = (await import('../../dist/ui/access.js')).newSecret();
  const { server } = createUiServer({ secret, latest: async () => undefined });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(url, uiAccess(secret).connectKey);

  const browser = await chromium.launch({
    executablePath: process.env.SWITCHBOARD_BROWSER_EXECUTABLE || undefined,
  });
  t.after(() => browser.close());
  const errors = [];
  const open = async (width = 1280) => {
    const context = await browser.newContext({ viewport: { width, height: 960 } });
    const [name, value] = headers.Cookie.split('=');
    await context.addCookies([{ name, value, url }]);
    await context.addInitScript((proof) => {
      if (location.hostname === '127.0.0.1') localStorage.setItem('switchboard-browser-proof', proof);
    }, headers['Switchboard-Browser-Proof']);
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(url);
    return page;
  };
  const panel = (page) => page.locator('#adaptive-panel');
  const results = (page) => page.locator('#adaptive-results');
  const ready = async (where, text) => {
    try {
      await where.getByText(text, { exact: true }).first().waitFor();
    } catch (error) {
      error.message += '\nShown: ' + (await where.innerText().catch(() => '(missing)'));
      throw error;
    }
  };
  const analytics = async (page) => {
    await page.locator('#tab-analytics').click();
    await results(page).locator('.adp-trio').waitFor();
    await page.getByText('Loading run history…',{exact:true}).waitFor({state:'hidden'});
  };
  const widths = process.env.PROBE_WIDTH ? [Number(process.env.PROBE_WIDTH)] : [1280, 375];
  assert.ok(widths.every(width => [1280, 375].includes(width)));
  const failures = [];
  for (const width of widths) {
    const view = async () => (await fetch(url + '/api/adaptive?class=coding', { headers })).json();
    const cleanPage = async () => {
      const page = await open(width);
      if (width === 375) await page.locator('#class-select-0').click();
      await panel(page).locator('.adp-trio').waitFor();
      await page.waitForLoadState('networkidle');
      return page;
    };
    function check(id, ok, observed) {
      console.log(width, ok ? 'PASS' : 'FAIL', id, JSON.stringify(observed));
      if (!ok) failures.push(width + ' ' + id);
    }
    const onRuns = async (page) => {
      const loaded = page.waitForResponse((r) => r.url() === url + '/api/runs');
      await page.locator('#tab-runs').click();
      await (await loaded).finished();
      await page.waitForLoadState('networkidle');
    };
    const press = async (page, id, key = 'Enter') => page.locator('#' + id).press(key);
    const a = 'r_seed-99-0'; // XHigh
    const b = 'r_seed-99-1'; // High
    const show = async (page, run) => {
      await press(page, 'run-' + run + '-toggle');
      await ready(page.locator('#run-' + run + '-feedback'), 'Your feedback · Revision 1');
    };

    const shot = async (page, target, key) => {
      if (!process.env.SWITCHBOARD_BROWSER_SCREENSHOTS) return;
      const loc = typeof target === "string" ? page.locator(target) : target;
      await loc.waitFor();
      await page.getByText('Loading run history…',{exact:true}).waitFor({state:'hidden'});
      await loc.waitFor();
      const size = await loc.evaluate(n => [innerWidth, document.documentElement.scrollWidth, n.clientWidth, n.scrollWidth]);
      if (size[0] !== width || size[1] > size[0] || size[3] > size[2] + 1) throw Error(key+' overflow '+size);
      await loc.screenshot({animations:'disabled',path:join(process.env.SWITCHBOARD_BROWSER_SCREENSHOTS,key+'-'+width+'.png')});
    };

    const feedback = (id) => '#run-' + id + '-feedback';
    const control = (id, key) => 'run-' + id + '-' + key;
    const link = async (page, id, fix) => {
      await page.locator('#' + control(id, 'fix-run')).selectOption(fix);
      await press(page, control(id, 'fix-link'));
      await page.locator('#' + control(id, 'fix-accepted')).waitFor();
    };
    const accept = async (page, id) => {
      await press(page, control(id, 'fix-accepted'), 'Space');
      await ready(page.locator(feedback(id)), 'After a fix');
    };
    // The accepted fix runs for 600 seconds. When its job is Unknown, neither time belongs in evaluated totals.
    for (const [scenario, key] of [['needed','N'], ['worked','W'], ['clear','C'], ['conflict','X']]) {
      const fix = seededRun({ run: 'r_localfix', level: 'xhigh', started: new Date(Date.now() - 3_600_000).toISOString(),
        seconds: 600, attempt: { adaptive: undefined } });
      seedTrial(stateHome, { extraRuns: [fix], runPatch: (_, i, j) => i === 99 && j === 1 && scenario === 'conflict'
        ? { extra: { changeSha: 'c'.repeat(40) } } : {} });
      const page = await cleanPage();
      const card = page.locator(feedback(b));
      const field = name => page.locator('#' + control(b, name));
      const active = () => page.evaluate(() => document.activeElement.id || document.activeElement.tagName);
      await onRuns(page);
      await show(page, b);
      await press(page, control(b, 'verdict-fixes'));
      await ready(card, 'Your feedback · Revision 2');
      await link(page, b, fix.run);
      await accept(page, b);
      await shot(page, card, key + '1');
      if (scenario === 'worked' || scenario === 'clear') {
        await field('verdict-' + scenario).press('Enter');
        await ready(card, scenario === 'worked' ? 'Your feedback · Revision 3' : 'No feedback');
      } else if (scenario === 'conflict') {
        await field('check-summary').press('Enter');
        await field('check-source').selectOption('test');
        await field('check-verdict').selectOption('worked');
        await field('check-bound').press('Space');
        await field('check-save').press('Enter');
        await ready(card, 'Conflicting evidence');
      }
      await field('fix-unlink').waitFor();
      await shot(page, card, key + '2');
      const help = await card.locator('.adp-box p').innerText();
      await analytics(page);
      await page.locator('#adaptive-evidence > summary').press('Enter');
      await shot(page, results(page), key + '3');
      const arm = (await view()).result.candidate;
      const unknown = scenario === 'clear' || scenario === 'conflict';
      assert.equal(arm.evaluated, unknown ? 99 : 100);
      assert.equal(arm.linkedFixes, unknown ? 0 : 1);
      assert.equal(arm.seconds, unknown ? 7920 : 8600);
      assert.equal(arm.accepted, unknown ? 99 : 100);
      const listed = await results(page).locator('#adaptive-evidence').innerText();
      check(scenario + ' Inspect evidence marks an Unknown job\'s fix as excluded',
        listed.includes('Excluded while First pass is Unknown') === unknown, { unknown });
      if (unknown) {
        // Regression guard for the unconditional claim. Keep the link visible for a future correction.
        check(scenario + ' must not claim excluded time counts', !/still counts toward time/i.test(help),
          { help, evaluated: arm.evaluated, linked: arm.linkedFixes, seconds: arm.seconds, accepted: arm.accepted });
      }
      await onRuns(page);
      await field('fix-unlink').waitFor();
      // Reach Unlink through the real tab order, then observe focus without focusing anything else.
      await field('verdict-worked').focus();
      for (let i = 0; i < 12 && (await active()) !== control(b, 'fix-unlink'); ++i) await page.keyboard.press('Tab');
      assert.equal(await active(), control(b, 'fix-unlink'));
      await shot(page, card, key + '4');
      await page.keyboard.press('Enter');
      await field('fix-unlink').waitFor({ state: 'detached' });
      await card.locator('.adp-notice').waitFor();
      const focus = await active();
      check(scenario + ' Unlink keeps focus on this run', await card.evaluate(el => el.contains(document.activeElement)), { focus });
      await shot(page, card, key + '5');
      await page.keyboard.press('Tab');
      console.log(width, scenario, 'Next Tab', await active());
      await shot(page, card, key + '6');
      await analytics(page);
      await shot(page, results(page), key + '7');
      const after = (await view()).result.candidate;
      assert.equal(after.linkedFixes, 0);
      assert.equal(after.seconds, unknown ? 7920 : 8000);
      assert.equal(after.accepted, scenario === 'worked' ? 100 : 99);
      await page.context().close();
    }
    // Both cards stay open while the user follows the instruction in the refusal.
    {
      const fix = seededRun({ run: 'r_localfix', level: 'xhigh', started: new Date(Date.now() - 3_600_000).toISOString(),
        seconds: 600, attempt: { adaptive: undefined } });
      seedTrial(stateHome, { extraRuns: [fix] });
      const page = await cleanPage();
      await onRuns(page);
      for (const id of [b, a]) {
        await show(page, id);
        await press(page, control(id, 'verdict-fixes'));
        await ready(page.locator(feedback(id)), 'Your feedback · Revision 2');
      }
      await link(page, b, fix.run);
      await accept(page, b);
      await press(page, control(a, 'fix-link'));
      const attempted = page.locator(feedback(a));
      const original = page.locator(feedback(b));
      await attempted.locator('[role=alert]').waitFor();
      await shot(page, attempted, 'U1');
      await shot(page, original, 'U2');
      await press(page, control(b, 'fix-unlink'));
      await page.locator('#'+control(b,'fix-run')).waitFor();
      await shot(page, original, 'U3');
      await shot(page, attempted, 'U4');
      const warnings = await attempted.locator('[role=alert]').allInnerTexts();
      const owners = (await view()).result.jobs.filter(j => j.fixes.some(f => f.run === fix.run)).map(j => j.root);
      assert.deepEqual(owners, []);
      check('The other card keeps its chosen fix run', await page.locator('#' + control(a, 'fix-run')).inputValue() === fix.run, {});
      check('Remove the ownership warning once the original job releases this fix',
        !warnings.some(text => text.includes(fix.run) && text.includes(b) && text.includes('Unlink it there first')), { owners, warnings });
      await link(page, a, fix.run);
      await shot(page, attempted, 'U5');
      const linked = (await view()).result.jobs.filter(j => j.fixes.some(f => f.run === fix.run));
      assert.deepEqual(linked.map(j => [j.root, j.accepted]), [[a, null]]);
      await page.context().close();
    }
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
});

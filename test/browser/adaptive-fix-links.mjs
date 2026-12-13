// JRWP-980. Check that recorded fixes stay inspectable and belong to one original job.
// Every profile, run and verdict is synthetic and lives in a temporary folder. Only local HTTP and the fake Codex CLI run.
// Install Playwright separately, then run: node test/browser/adaptive-fix-links.mjs (PROBE_WIDTH=375 runs one width).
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

test('Correcting a verdict and reusing a fix must keep the visible evidence consistent with the trial', async (t) => {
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
    {
      // An unsaved fix run choice survives leaving Runs and coming back.
      const fixes = [0, 1].map(index => seededRun({ run: 'r_keepfix-' + index, level: 'xhigh',
        started: new Date(Date.now() - 3_600_000 + index * 60_000).toISOString(), seconds: 60, attempt: { adaptive: undefined } }));
      seedTrial(stateHome, { extraRuns: fixes });
      const page = await cleanPage();
      await onRuns(page);
      await show(page, b);
      await press(page, control(b, 'verdict-fixes'));
      await ready(page.locator(feedback(b)), 'Your feedback · Revision 2');
      const picker = page.locator('#' + control(b, 'fix-run'));
      const values = await picker.locator('option').evaluateAll(options => options.map(option => option.value));
      const choice = values.at(-1);
      await picker.selectOption(choice);
      await analytics(page);
      await onRuns(page);
      await ready(page.locator(feedback(b)), 'Your feedback · Revision 2');
      await shot(page, feedback(b), 'K1');
      const kept = await picker.inputValue();
      check('Leaving Runs keeps the chosen fix run', values.length > 1 && kept === choice, { values, choice, kept });
      await page.context().close();
    }
    for (const scenario of ['correct', 'reuse']) {
      const fix = seededRun({ run: 'r_localfix', level: 'xhigh', started: new Date(Date.now() - 3_600_000).toISOString(),
        seconds: 600, attempt: { adaptive: undefined } });
      seedTrial(stateHome, { extraRuns: [fix] });
      const page = await cleanPage();
      await onRuns(page);
      await show(page, b);
      if (scenario === 'reuse') await show(page, a);
      await press(page, control(b, 'verdict-fixes'));
      await ready(page.locator(feedback(b)), 'Your feedback · Revision 2');
      await link(page, b, fix.run);
      await accept(page, b);
      if (scenario === 'correct') {
        await shot(page, feedback(b), 'F1');
        await press(page, control(b, 'verdict-worked'));
        await ready(page.locator(feedback(b)), 'Your feedback · Revision 3');
        await shot(page, feedback(b), 'F2');
        await analytics(page);
        const v = await view();
        assert.equal(v.result.candidate.firstPass, 100);
        await page.locator('#adaptive-evidence > summary').press('Enter');
        await shot(page, results(page), 'F3');
        await page.locator('#adaptive-worked > summary').press('Enter');
        const evidence = page.locator('#adaptive-evidence');
        const visible = (await evidence.innerText()).includes(fix.run);
        await shot(page,evidence,'F4');
        await page.reload();
        await onRuns(page);
        await press(page, control(b,'toggle'));
        await ready(page.locator(feedback(b)), 'Your feedback · Revision 3');
        await shot(page, feedback(b), 'F5');
        const unlink = await page.locator('#' + control(b,'fix-unlink')).isVisible();
        check('All counted fixes are visible in Inspect evidence and can be unlinked',
          v.result.candidate.linkedFixes === 0 ? v.result.candidate.secondsPerAcceptance === 80 && v.suggested === 'high' : unlink && visible,
          { listed: visible, unlink, linked: v.result.candidate.linkedFixes, seconds: v.result.candidate.secondsPerAcceptance,
            suggested: v.suggested, failure: v.result.gates.failure });
        if (unlink) {
          // Unlinking under Worked must refresh the metrics, the winner and Inspect evidence without a reload.
          await press(page, control(b, 'fix-unlink'));
          await page.locator('#' + control(b, 'fix-unlink')).waitFor({ state: 'detached' });
          await ready(page.locator(feedback(b)), 'Your feedback · Revision 3');
          await shot(page, feedback(b), 'F6');
          await analytics(page);
          const clean = await view();
          await page.locator('#adaptive-evidence > summary').press('Enter');
          await page.locator('#adaptive-worked > summary').press('Enter');
          const shown = await results(page).innerText();
          await shot(page, results(page), 'F7');
          check('Unlinking under Worked refreshes time, the winner and the evidence',
            clean.result.candidate.secondsPerAcceptance === 80 && clean.suggested === 'high' &&
              shown.includes('High used 20% less time.') && !shown.includes(fix.run),
            { seconds: clean.result.candidate.secondsPerAcceptance, suggested: clean.suggested,
              time: shown.includes('High used 20% less time.'), listed: shown.includes(fix.run) });
        }
        if (!unlink && v.result.candidate.linkedFixes > 0) {
          await press(page, control(b, 'verdict-fixes'));
          await ready(page.locator(feedback(b)), 'Your feedback · Revision 4');
          await shot(page, feedback(b),'F6');
          if (await page.locator('#'+control(b,'fix-unlink')).isVisible()) {
            await press(page, control(b,'fix-unlink'));
            await page.locator('#'+control(b,'fix-run')).waitFor();
            await press(page, control(b,'verdict-worked'));
            await ready(page.locator(feedback(b)), 'Your feedback · Revision 5');
            await analytics(page);
            const clean = await view();
            console.log(width,'With explicit unlink',clean.result.candidate.secondsPerAcceptance, clean.suggested);
            await shot(page, results(page), 'F7');
          }
        }
      } else {
        await press(page, control(a, 'verdict-fixes'));
        await ready(page.locator(feedback(a)), 'Your feedback · Revision 2');
        await shot(page, feedback(a),'R1');
        const option = page.locator('#'+control(a,'fix-run')+' option[value="'+fix.run+'"]');
        if (await option.count() && await option.isEnabled()) {
          await page.locator('#'+control(a,'fix-run')).selectOption(fix.run);
          await press(page,control(a,'fix-link'));
          await page.locator(feedback(a)+' :is(.adp-box,[role=alert])').first().waitFor();
        }
        await shot(page, feedback(a), 'R2');
        const refusal = await page.locator(feedback(a) + ' [role=alert]').allInnerTexts();
        await shot(page, feedback(b), 'R3');
        const linked = await page.locator('.adp-run:visible .adp-box code').allInnerTexts();
        const v = await view();
        const jobs = v.result.jobs.filter(j => j.fixes?.some(f => f.run===fix.run));
        await analytics(page);
        await page.locator('#adaptive-evidence > summary').press('Enter');
        await shot(page, results(page),'R4');
        await onRuns(page);
        await ready(page.locator(feedback(b)), 'Your feedback · Revision 2');
        await shot(page, feedback(b), 'R5');
        await page.reload();
        await onRuns(page);
        await press(page, control(b,'toggle'));
        await ready(page.locator(feedback(b)), 'Your feedback · Revision 2');
        await shot(page, feedback(b),'R6');
        const afterReload = page.locator('#'+control(b,'fix-accepted'));
        const acceptedAfterReload = await afterReload.isVisible() && await afterReload.isChecked();
        check('Do not silently transfer an accepted fix or show it on two jobs',
          acceptedAfterReload && linked.length === 1 && jobs.length === 1 && jobs[0].root === b && jobs[0].accepted === 'fix' &&
            refusal.some(text => text.includes(fix.run + ' is already the fix for ' + b + '. Unlink it there first.')),
          { linked, actual:jobs.map(j => [j.root,j.accepted]), before:'accepted on '+b,
            acceptedAfterReload, refusal });
      }
      await page.context().close();
    }
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
});

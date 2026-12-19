// JRWP-980. Saved edits keep Automatic permission but retire old evidence. Classes,
// Analytics and announcements must name the level the current primary saves.
// Every profile, run and verdict is synthetic and lives in a temporary folder. Only local HTTP and the fake Codex CLI run.
// Install Playwright separately, then run: node test/browser/adaptive-route-change.mjs (PROBE_WIDTH=375 runs one width).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
const { runClass } = await import('../../dist/router.js');
const { uiAccess } = await import('../../dist/ui/access.js');
const { createUiServer } = await import('../../dist/ui/server.js');
const { uiHeaders } = await import('../ui-access.mjs');
const { adaptiveConfig, makeCodexHomes, requestedEfforts, seedTrial, writeState } =
  await import('../adaptive-fixtures.mjs');
const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');

const save = (config) => {
  saveConfig(config);
  makeCodexHomes(configHome, config);
};
const job = (taskId, className = 'coding') =>
  runClass(className, {
    cwd,
    platform: 'multica',
    prompt: 'fixture prompt',
    origin: { agentId: 'agent-1', taskId },
  });
const efforts = () => requestedEfforts(cwd);

test('Adaptive Thinking respects changed primaries after a return to the original route', async (t) => {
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
  const trio = async (where) =>
    (await where.locator('.adp-trio dd:not(.adp-eligible)').allInnerTexts()).map((text) => text.trim());
  const classes = async (page) => {
    await page.locator('#tab-classes').click();
    await panel(page).locator('.adp-trio').waitFor();
  };
  const analytics = async (page) => {
    await page.locator('#tab-analytics').click();
    await results(page).locator('.adp-trio').waitFor();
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
    async function capture(page, key, area = page.locator('#adaptive-panel')) {
      if (!process.env.SWITCHBOARD_BROWSER_SCREENSHOTS) return;
      await area.waitFor();
      await page.getByText('Loading run history…',{exact:true}).waitFor({ state:'hidden' });
      await area.waitFor();
      const overflow = await area.evaluate(n => Math.max(n.scrollWidth - n.clientWidth, document.documentElement.scrollWidth - innerWidth));
      assert.ok(overflow <= 1, key + ' overflow ' + overflow);
      const clip = await area.evaluate(n => {
        const r = n.getBoundingClientRect();
        return { x:r.left + scrollX, y:r.top + scrollY, width:r.width, height:r.height };
      });
      await page.screenshot({ animations: 'disabled', fullPage:true, clip,
        path: join(process.env.SWITCHBOARD_BROWSER_SCREENSHOTS, key + '-' + width + '.png') });
    }
    async function setEffort(page, level) {
      await page.locator('#route-0-summary').press('Enter');
      await page.locator('#route-0-effort-' + level).press('Space');
      await ready(panel(page), 'Save or discard your changes to change Adaptive Thinking.');
      // Route validation redraws the save bar. Send Enter only once the refreshed control is enabled.
      await page.waitForLoadState('networkidle');
      const saveButton = page.locator('#save-config:enabled');
      await saveButton.waitFor();
      const [saved] = await Promise.all([
        page.waitForResponse(r => r.url() === url + '/api/config' && r.request().method() === 'PUT'),
        saveButton.press('Enter'),
      ]);
      assert.equal(saved.status(), 200);
      await page.waitForLoadState('networkidle');
      await page.locator('#route-0-summary[aria-label*="' + level + '"]').waitFor();
      await panel(page).locator('.adp-trio').waitFor();
    }
    for (const [key, level, automatic] of [['J','medium',true], ['K','high',true], ['L','high',false]]) {
      save(adaptiveConfig());
      seedTrial(stateHome, automatic ? {} : { pairs: 2, closed: false });
      let page = await cleanPage();
      if (automatic) {
        await page.locator('#adaptive-auto-summary').press('Enter');
        await page.locator('#adaptive-enable').press('Enter');
        await ready(panel(page), 'Automatic is on. High runs next.');
      }
      await capture(page,key+'1');
      await setEffort(page, level);
      if (automatic) {
        const updated = await view();
        assert.equal(updated.configuredMode, 'automatic');
        assert.ok(updated.automatic && !updated.trial && !updated.applied);
        assert.ok(await page.locator('#adaptive-mode-automatic').isChecked());
      } else {
        await ready(panel(page), 'Turned off because the saved route changed.');
        assert.equal((await view()).mode, 'off');
      }
      await capture(page,key+'2');
      if (automatic) check(key+' The previous Automatic confirmation is gone',
        !(await panel(page).innerText()).includes('Automatic is on.'), await panel(page).locator('.adp-notice').allInnerTexts());
      await page.context().close();
      page = await cleanPage();
      await ready(panel(page), automatic ? 'Custom · Automatic' : 'Off');
      await capture(page,key+'3');
      const matches = async fields => {
        const live = await view();
        const next = live.next === 'random' ? level + ' or ' + live.automatic.pair[1] : level;
        return fields[0].toLowerCase() === level && fields[1].toLowerCase() === next;
      };
      const changed = await trio(panel(page));
      check(key+' Class reflects the new primary', await matches(changed),changed);
      await analytics(page);
      await page.waitForLoadState('networkidle');
      await capture(page,key+'4',results(page));
      const displayed = await trio(results(page));
      check(key+' Analytics reflects the current saved and next level', await matches(displayed),displayed);
      await classes(page);
      if (automatic) {
        await page.locator('#adaptive-stop').press('Enter');
        await page.locator('#adaptive-mode-off:checked').waitFor();
      }
      await setEffort(page,'xhigh');
      await capture(page,key+'5');
      const back = await view();
      check(key+' Restore XHigh without opting in again', back.mode==='off' && back.next==='xhigh', {mode:back.mode,next:back.next});
      await page.context().close();
      page = await cleanPage();
      await capture(page,key+'6');
      const reopened = await trio(panel(page));
      check(key+' Off survives reopening the class', (await view()).mode==='off' && reopened[1]==='XHigh',reopened);
      const before=efforts().length;
      await job('back-' + key + '-' + width);
      const attempt=(await import('../../dist/state.js')).readRuns(1)[0].attempts[0];
      assert.equal(efforts().length,before+1);
      check(key+' The next job uses saved XHigh without an adaptive assignment',
        efforts().at(-1)==='xhigh' && !attempt.adaptive, {requested:efforts().at(-1),adaptive:attempt.adaptive?.kind});
      await page.context().close();
    }
    save(adaptiveConfig({effort:'medium'}));
    writeState(stateHome,[],{version:1,classes:{},evidence:{}});
    const page=await cleanPage();
    await capture(page,'V1');
    assert.ok(await page.locator('#adaptive-mode-experiment').isEnabled());
    if (await page.locator('#adaptive-mode-recommend').isEnabled()) {
      await page.locator('#adaptive-mode-recommend').press('Space');
      await page.locator('#adaptive-recommend').press('Enter');
      await page.locator('#adaptive-stop').waitFor();
      const notice = () => page.locator('#announcer').textContent();
      await capture(page,'V2');
      check('Recommend message for Medium', !/— (still )?runs next/.test(await notice()), await notice());
      check('Recommend names Medium with no eligible-jobs note', await notice() === 'Recommend is on. Medium still runs next.', await notice());
      await page.locator('#adaptive-history').press('Enter');
      await page.locator('#adaptive-results-history[aria-pressed=true]').waitFor();
      await page.getByText('Loading run history…',{exact:true}).waitFor({state:'hidden'});
      await capture(page,'V3',results(page));
      await page.locator('#adaptive-results-trial').press('Enter');
      await capture(page,'V4',results(page));
      await page.locator('#adaptive-results-stop').press('Enter');
      await ready(results(page),'Off');
      await capture(page,'V5',results(page));
      check('Stop message for Medium', !/— (still )?runs next/.test(await notice()), await notice());
      check('Stop says Medium runs next', await notice() === 'Adaptive Thinking is off. Medium runs next.', await notice());
    }
    await page.context().close();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
});

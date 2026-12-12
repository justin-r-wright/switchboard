// Regression for JRWP-980, based on adaptive-route-change.mjs. Run from the built checkout:
// node test/browser/adaptive-recommend-change.mjs with the same browser variables as that test.
// Local settings, synthetic trial, no live provider requests. PROBE_WIDTH can restrict this to one viewport.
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
const { adaptiveConfig, makeCodexHomes, seedTrial, writeState } =
  await import('../adaptive-fixtures.mjs');
const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');

const save = (config) => {
  saveConfig(config);
  makeCodexHomes(configHome, config);
};


test('Recommend belongs to the current saved primary, with or without an earlier trial', async (t) => {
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
    page.setDefaultTimeout(30_000);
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
    async function capture(page, key, area = page.locator('.card.rt:has(#adaptive-panel)')) {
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
      // The route redraws once its model scan settles, which can move focus between Space keydown and keyup.
      await page.locator('#route-0-scan:enabled').waitFor({ state: 'attached' });
      await page.locator('#route-0-effort-' + level).press('Space');
      await ready(panel(page), 'Save or discard your changes to change Adaptive Thinking.');
      await page.locator('#save-config:enabled:not([aria-disabled=true])').waitFor();
      const [saved] = await Promise.all([
        page.waitForResponse(r => r.url() === url + '/api/config' && r.request().method() === 'PUT'),
        page.locator('#save-config').click(),
      ]);
      assert.equal(saved.status(), 200);
      await page.waitForLoadState('networkidle');
      await page.locator('#route-0-summary[aria-label*="' + level + '"]').waitFor();
      await panel(page).locator('.adp-trio').waitFor();
    }
    const optIn = async page => {
      await page.locator('#adaptive-mode-recommend').press('Space');
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === url + '/api/adaptive' && r.request().method() === 'PUT'),
        page.locator('#adaptive-recommend').press('Enter'),
      ]);
      assert.equal(response.status(), 200);
      await panel(page).locator('.adp-notice').waitFor();
      await page.waitForLoadState('networkidle');
      return (await response.json()).mode;
    };
    const read = async (page, key, where = panel(page)) => {
      const state = await view();
      const info = {
        mode:state.mode, next:state.next, saved:state.saved,
        choice:await where.locator('input[name=adaptive-mode]:checked').evaluateAll(nodes => nodes[0]?.value),
        stop:await where.locator('[id$="-stop"]').count(),
        banner:await where.locator('.adp-notice').allInnerTexts(),
        live:await page.locator('#announcer').textContent(),
        alert:await page.locator('#alerter').textContent(),
        oldTrial:state.trial?.saved,
      };
      await capture(page, key, where);
      return info;
    };
    for (const [key, level, start] of [['A','high','automatic'],['B','medium','automatic'],
        ['C','high','manual'],['D','high','open'],['E','high','fresh']]) {
      save(adaptiveConfig());
      if(start === 'fresh') writeState(stateHome,[],{version:1,classes:{},evidence:{}});
      else seedTrial(stateHome, start === 'open' ? { pairs:2, closed:false } : {});
      let page = await cleanPage();
      if(start === 'automatic'){
        await page.locator('#adaptive-auto-summary').press('Enter');
        await page.locator('#adaptive-enable').press('Enter');
        await ready(panel(page), 'Automatic is on. High runs next.');
      } else if(start === 'manual'){
        await analytics(page);
        await page.locator('#adaptive-results-apply').press('Enter');
        await ready(results(page),'High runs next.');
        await classes(page);
      } else if(start === 'fresh'){
        assert.equal(await optIn(page),'recommend');
      }
      await capture(page,key+'1');
      await setEffort(page,level);
      const changed = await read(page,key+'2');
      check(key+'2 Saving a changed primary turns the class Off',
        changed.mode==='off' && changed.next===level && changed.choice==='off', changed);
      if(start !== 'fresh') {
        const put = await optIn(page);
        const chosen = await read(page,key+'3');
        const selected = put==='recommend' && chosen.mode==='recommend' && chosen.choice==='recommend' &&
          chosen.next===level && chosen.stop===1;
        check(key+'3 Explicit Recommend works on the newly saved primary',selected,{put,...chosen});
        await analytics(page);
        await page.locator('#adaptive-results-history').press('Enter');
        const history = await read(page,key+'4',results(page));
        check(key+'4 History agrees and offers Stop',history.mode==='recommend' && history.stop===1,history);
        await page.context().close();
        page=await cleanPage();
        const reopened = await read(page,key+'5');
        check(key+'5 Recommend survives reopening',reopened.mode==='recommend' && reopened.choice==='recommend' &&
          reopened.stop===1 && reopened.saved===level,reopened);
      }
      await setEffort(page,'xhigh');
      const back = await read(page,key+'6');
      check(key+'6 Saving the original XHigh primary leaves the class Off',
         back.mode==='off' && back.choice==='off' && back.next==='xhigh',back);
      await page.context().close();
    }
    // The UI confirms only the mode the server returned. A response that says Off must not announce Recommend.
    save(adaptiveConfig());
    writeState(stateHome,[],{version:1,classes:{},evidence:{}});
    const page = await cleanPage();
    await page.route(url + '/api/adaptive', async route => {
      if (route.request().method() !== 'PUT') return route.continue();
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), mode: 'off', next: 'xhigh' } });
    });
    assert.equal(await optIn(page),'off');
    const missed = await read(page,'F1');
    check('F1 A mode the server did not return is not confirmed',
      missed.choice==='off' && missed.stop===0 && missed.banner.join(' ')==='Recommend didn’t turn on. Try again.' &&
      missed.alert==='Recommend didn’t turn on. Try again.' && !missed.live.includes('Recommend'),missed);
    await page.context().close();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
});

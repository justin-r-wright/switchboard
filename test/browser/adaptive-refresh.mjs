// Run like adaptive-acceptance.mjs. Return to an open Runs card and save as history finishes loading.
// Only response order is controlled. The app and the loopback server run unchanged.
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
const { adaptiveConfig, firstPass, makeCodexHomes, seedTrial, seededRun, writeState } =
  await import('../adaptive-fixtures.mjs');
const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');

const save = (config) => {
  saveConfig(config);
  makeCodexHomes(configHome, config);
};


test('A completed edit updates the current Runs card after a history refresh', async (t) => {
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
    const run = 'r_seed-99-1';
    const id = '#run-' + run + '-';
    const feedback = page => page.locator(id + 'feedback');
    const press = (page, selector, key = 'Enter') => page.locator(selector).press(key);
    const show = async page => {
      await press(page, '#tab-runs');
      await page.waitForLoadState('networkidle');
      await press(page, id + 'toggle');
      await feedback(page).locator('button:enabled').first().waitFor();
      await page.waitForLoadState('networkidle');
    };
    const summary = async () => {
      const { result: { candidate } } = await view();
      return { first: candidate.firstPass, accepted: candidate.accepted, seconds: candidate.secondsPerAcceptance,
        count: candidate.linkedFixes };
    };
    for (const action of ['Correction', 'Withdraw', 'Unlink', 'TwoFixes']) {
      const correction = action === 'Correction', two = action === 'TwoFixes';
      save(adaptiveConfig());
      const extraRuns = ['r_60s','r_600s'].map((run,i) => seededRun({
        run, level: 'xhigh', started: new Date(Date.now() - (3 - i) * 1_000_000).toISOString(),
        seconds: i ? 600 : 60, attempt: { adaptive: undefined },
      }));
      const built = seedTrial(stateHome, { extraRuns });
      if (!correction) {
        built.file.evidence[run+'|user|first-pass'] = firstPass(run,'fixes',2);
        for (const fix of extraRuns.slice(0,two ? 2 : 1)) {
          built.file.evidence[fix.run+'|user|fix'] = {run:fix.run, source:'user', id:'fix', revision:1,
            verdict:null, rootRun:run, accepted:fix.run === 'r_60s', at:new Date().toISOString()};
        }
        writeState(stateHome,built.runs,built.file);
      }
      const page = await cleanPage();
      if (correction) {
        await press(page,'#adaptive-auto-summary');
        await press(page,'#adaptive-enable');
        await ready(panel(page),'Automatic is on. High runs next.');
      }
      await show(page);
      await capture(page,action+'1',feedback(page));
      await press(page,'#tab-classes');
      await panel(page).locator('.adp-trio').waitFor();
      await page.waitForLoadState('networkidle');

      // The second visit paints the cached card while the fresh run list loads.
      // Deliver the list between the keystroke and its save response.
      const list = Promise.withResolvers(), post = Promise.withResolvers();
      const gotList = Promise.withResolvers(), gotPost = Promise.withResolvers();
      const bounded = promise => Promise.race([promise,new Promise((_,reject)=>
        setTimeout(()=>reject(Error('Expected a loopback request')),15000).unref())]);
      await page.route('**/api/runs', async route => {
        gotList.resolve();
        await list.promise;
        await route.continue();
      });
      await page.route('**/api/adaptive/evidence', async route => {
        gotPost.resolve();
        await post.promise;
        await route.continue();
      });
      const loaded = page.waitForResponse(r=>r.url()===url+'/api/runs');
      await press(page,'#tab-runs');
      await bounded(gotList.promise);
      const saved = page.waitForResponse(r=>r.url()===url+'/api/adaptive/evidence' && r.request().method()==='POST');
      const control = correction ? 'verdict-fixes' : action === 'Unlink' ? 'fix-unlink' : 'fix-accepted';
      try {
        const cached = page.locator(id+control);
        if (!await cached.isVisible() || !await cached.isEnabled()) {
          list.resolve();
          await page.waitForLoadState('networkidle');
        }
        await press(page,id+control,control === 'fix-accepted' ? 'Space' : 'Enter');
        await bounded(gotPost.promise);
        list.resolve();
        await (await loaded).finished();
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)))));
      } finally { list.resolve(); post.resolve(); }
      const status = (await saved).status();
      // View results stays enabled while the follow-up evidence read is pending.
      const restored = action === 'Unlink' ? 'fix-link' : control;
      await page.locator(id + restored + ':focus').waitFor();
      const read = async () => ({
        verdict: await feedback(page).locator('[aria-pressed=true]').allInnerTexts(),
        fixes: await feedback(page).getByRole('checkbox').evaluateAll(nodes => nodes.map(n=>n.checked)),
        accepted: (await feedback(page).innerText()).includes('After a fix'),
      });
      const immediate = await read();
      const focus = await page.evaluate(()=>document.activeElement.id);
      await capture(page,action+'2',feedback(page));
      const after = await summary();
      await press(page,id+'results');
      await results(page).locator('.adp-trio').waitFor();
      await page.waitForLoadState('networkidle');
      await capture(page,action+'3',results(page));
      const next = await results(page).locator('.adp-next').innerText();
      await page.reload();
      await show(page);
      const reloaded = await read();
      await capture(page,action+'4',feedback(page));
      const expected = {verdict:['Needed fixes'],fixes:two?[false,false]:correction||action==='Unlink'?[]:[false],accepted:false};
      const same = x=>JSON.stringify(x)===JSON.stringify(expected);
      check(action+' just after saving',status===200&&same(immediate),{status,immediate,after,next,focus});
      check(action+' after reload',same(reloaded)&&after.first===99&&after.accepted===99&&after.count===expected.fixes.length
        &&next==='XHigh',{reloaded,after,next});
      await page.context().close();
    }
  }
  assert.deepEqual(errors,[]);
  assert.deepEqual(failures,[]);
});

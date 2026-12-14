// Run in test/browser like adaptive-refresh.mjs, with provider stubs on an isolated PATH.
// Follow a Trial link. Delay the first evidence response without changing its contents.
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


test('A slow first read cannot replace a correction saved through Inspect evidence', async (t) => {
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
    const settled = async page => {
      await page.waitForLoadState('networkidle');
      await feedback(page).locator('button:enabled').first().waitFor();
    };

    save(adaptiveConfig());
    seedTrial(stateHome);
    const page = await cleanPage();
    await press(page,'#adaptive-auto-summary');
    await press(page,'#adaptive-enable');
    await ready(panel(page),'Automatic is on. High runs next.');
    await press(page,'#adaptive-results');
    await results(page).locator('.adp-trio').waitFor();
    await press(page,'#adaptive-evidence > summary');
    await press(page,'#adaptive-worked > summary');
    const target = results(page).getByRole('button',{name:'Run '+run,exact:true});
    await target.focus();
    await capture(page, 'A-link', target.locator('..'));
    const held = Promise.withResolvers(), release = Promise.withResolvers();
    let reads = 0;
    await page.route('**/api/adaptive/evidence?run='+run, async route => {
      if (++reads !== 1) return route.continue();
      const response = await route.fetch();
      held.resolve(response.status());
      await release.promise;
      await route.fulfill({response});
    });
    const read = () => feedback(page).evaluate(n => ({
      revision:n.querySelector('.between .adp-minor')?.textContent,
      selected:n.querySelector('[aria-pressed=true]')?.textContent,
      notice:n.querySelector('.adp-notice')?.textContent,
      focus:document.activeElement.id
    }));
    let saved;
    // If the app reuses the first request, release it once the list has refreshed.
    const refreshed=page.waitForResponse(r=>r.url()===url+'/api/runs');
    try {
      await target.press('Enter');
      assert.equal(await Promise.race([held.promise,new Promise((_,reject)=>
        setTimeout(()=>reject(Error('Missing initial read')),10000).unref())]),200);
      await (await refreshed).finished();
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)))));
      if (reads===1) release.resolve();
      await ready(feedback(page),'Your feedback · Revision 1');
      await capture(page,'B-refreshed',feedback(page));
      const post=page.waitForResponse(r=>r.url()===url+'/api/adaptive/evidence'&&r.request().method()==='POST');
      await press(page,id+'verdict-fixes');
      assert.equal((await post).status(),200);
      await ready(feedback(page),'Your feedback · Revision 2');
      await feedback(page).locator('button:enabled').first().waitFor();
      saved=await read();
      await capture(page,'C-saved',feedback(page));
    } finally { release.resolve(); }
    await settled(page);
    const after=await read();
    await capture(page,'D-late',feedback(page));
    const totals=await summary();
    await press(page,id+'results');
    await results(page).locator('.adp-trio').waitFor();
    await page.waitForLoadState('networkidle');
    await capture(page,'E-trial',results(page));
    const next=await results(page).locator('.adp-next').innerText();
    const readsBeforeReload=reads;
    await page.reload();
    await show(page);
    const reloaded=await read();
    await capture(page,'F-reload',feedback(page));
    check('Saved correction survives earlier read',
      [saved,after,reloaded].every(r=>r.selected==='Needed fixes'&&r.revision?.endsWith('Revision 2')) &&
        totals.first===99 && totals.accepted===99 && next==='XHigh',
      {readsBeforeReload,saved,after,totals,next,reloaded});
    await page.context().close();
  }
  assert.deepEqual(errors,[]);
  assert.deepEqual(failures,[]);
});

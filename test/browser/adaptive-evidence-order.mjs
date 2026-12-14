// Run in test/browser like adaptive-refresh.mjs, with provider stubs on an isolated PATH.
// Delay run history during keyboard navigation, then delay the first evidence read during a correction.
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
const { adaptiveConfig, buildHistory, makeCodexHomes, seedTrial, writeState } =
  await import('../adaptive-fixtures.mjs');
const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');

const save = (config) => {
  saveConfig(config);
  makeCodexHomes(configHome, config);
};


test('Analytics keeps keyboard focus, open explanations and saved corrections across late reads', async (t) => {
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

    const focused = node => node.evaluate(el => el === document.activeElement);
    async function tabTo(page, target) {
      await target.waitFor();
      for (let i = 0; i < 12 && !await focused(target); i++) await page.keyboard.press('Tab');
      assert.ok(await focused(target), 'Tab to ' + await target.innerText());
    }
    async function duringHistory(page, step, exercise, status = 200) {
      const release = Promise.withResolvers();
      await page.route('**/api/analytics?*', async route => {
        await release.promise;
        if (status === 500) await route.fulfill({ status, json: { error: 'History unavailable' } });
        else await route.continue();
      });
      try {
        const request = page.waitForRequest('**/api/analytics?*');
        await press(page, step === 'history' ? '#adaptive-history' : '#adaptive-results');
        assert.equal((await request).method(), 'GET');
        await exercise(async target => {
          assert.ok(await focused(target), 'Focus before refresh on ' + step);
          release.resolve();
          await page.locator(status === 500 ? '#retry-analytics' : '#analytics-coverage').waitFor();
          const dir = process.env.SWITCHBOARD_BROWSER_SCREENSHOTS;
          if (dir) await page.screenshot({ path: join(dir, 'focus-' + step + '-' + width + '.png') });
          assert.ok(await focused(target), 'Keep focus on ' + step);
        });
        console.log(width, 'PASS History refresh on', step);
      } finally {
        release.resolve();
        await page.context().close();
      }
    }

    for (const status of [200, 500]) {
      save(adaptiveConfig());
      seedTrial(stateHome, { classState: { source: { kind: 'follows' } } });
      const page = await open(width);
      await page.waitForLoadState('networkidle');
      await press(page, '#allAutomatic');
      await press(page, '#commitAll');
      await page.locator('#commitAll').waitFor({ state: 'detached' });
      if (width === 375) await press(page, '#class-select-0');
      await panel(page).locator('#adaptive-undo').waitFor();
      const before = await view();
      assert.deepEqual([before.workspace, before.saved, before.next], ['automatic', 'xhigh', 'high']);
      await duringHistory(page, 'undo-' + status, async finish => {
        const undo = results(page).locator('.event').getByRole('button', { name: 'Undo for coding' });
        const writes = [];
        page.on('request', request => {
          if (request.method() === 'PUT' && request.url() === url + '/api/adaptive') writes.push(request.postDataJSON());
        });
        await tabTo(page, undo);
        await finish(undo);
        // Locator.press would silently refocus a replaced control.
        await page.keyboard.press('Enter');
        await ready(results(page), 'Custom');
        assert.equal(await results(page).locator('.adp-next').innerText(), 'XHigh');
        assert.deepEqual(writes.map(w => [w.class, w.action]), [['coding', 'undo']]);
        const after = await view();
        assert.deepEqual([after.workspace, after.source.kind, after.next], ['automatic', 'custom', 'xhigh']);
      }, status);
    }

    const explanations = { quality: 'How quality is checked', rules: 'Trial rules',
      active: 'Trial rules', history: 'How history is compared' };
    for (const [step, label] of Object.entries(explanations)) {
      save(step === 'active' ? adaptiveConfig() : adaptiveConfig({ home: 'adaptive-unconfirmed' }));
      if (step === 'history') {
        const { runs, evidence } = buildHistory({ count: { high: 1, xhigh: 1 } });
        writeState(stateHome, runs, { version: 2, classes: {}, evidence });
      } else seedTrial(stateHome, step === 'active' ? { pairs: 1, closed: false } : { mode: 'off' });
      const page = await cleanPage();
      await duringHistory(page, step, async finish => {
        const target = results(page).getByText(label, { exact: true });
        const expanded = () => target.evaluate(el => el.parentElement.open);
        await tabTo(page, target);
        await page.keyboard.press('Enter');
        assert.ok(await expanded());
        await finish(target);
        assert.ok(await expanded(), 'Keep open ' + label);
        await page.keyboard.press('Enter');
        assert.equal(await expanded(), false);
      });
    }

    // A previous trial stays reviewable even when new trials are unavailable.
    save(adaptiveConfig({ home: 'adaptive-unconfirmed' }));
    seedTrial(stateHome, { mode: 'off' });
    for (const step of ['inspect', 'worked', 'run']) {
      const page = await cleanPage();
      assert.equal((await view()).mode, 'off');
      assert.ok(await page.locator('#allExperiment').isDisabled());
      await duringHistory(page, step, async finish => {
        await ready(results(page), 'First pass');
        const inspect = page.locator('#adaptive-evidence > summary');
        const worked = page.locator('#adaptive-worked > summary');
        const link = page.locator('#adaptive-worked button').nth(1);
        const target = { inspect, worked, run: link }[step];
        const key = value => page.keyboard.press(value);
        await tabTo(page, inspect);
        if (step !== 'inspect') {
          await key('Enter');
          await key('Tab');
        }
        if (step === 'run') {
          await key('Enter');
          await key('Tab');
          await key('Tab');
        }
        const label = await target.innerText();
        await finish(target);
        await key('Enter');
        if (step === 'run') {
          const selected = label.slice('Run '.length);
          await page.locator('#run-' + selected + '-feedback').waitFor();
        } else {
          assert.ok(await target.evaluate(el => el.parentElement.open), 'Expand ' + label);
        }
      });
    }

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

// Regression for JRWP-980, based on adaptive-recommend-change.mjs. Run from the built checkout:
// node test/browser/adaptive-prior-trial.mjs with the same browser variables as that test.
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


test('Past trial labels and immediate announcements when mode changes fail', async (t) => {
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
    // After explicit Recommend on an edited primary, switch from History back to Trial.
    for (const scenario of ['Win', 'Loss', 'Reverse', 'Model']) {
      const reverse = scenario === 'Reverse';
      const level = reverse ? 'xhigh' : 'high';
      const name = reverse ? 'XHigh' : 'High';
      const config = adaptiveConfig({ effort: reverse ? 'high' : 'xhigh' });
      save(config);
      seedTrial(stateHome, scenario === 'Loss'
        ? { verdict: (arm,i) => arm === 'high' && i === 99 ? 'fixes' : 'worked' }
        : reverse ? { saved:'high', candidate:'xhigh', seconds:{ high:100, xhigh:80 } } : {});
      let page = await cleanPage();
      const before = await view();
      assert.equal(before.trial.candidate, level);
      assert.equal(before.trial.model, 'gpt-6.2-sol');
      await analytics(page);
      await ready(results(page),'First pass');
      await capture(page,scenario+'1',results(page));
      if (scenario === 'Model') {
        // Save a new exact model through the loopback settings API. Same Codex account and effort.
        await page.context().close();
        const { revision } = await (await fetch(url + '/api/config', { headers })).json();
        config.classes[0].routes[0].model = 'gpt-other';
        const response = await fetch(url + '/api/config', {
          method:'PUT', headers: { ...headers, 'Content-Type':'application/json' },
          body:JSON.stringify({config,revision}),
        });
        assert.equal(response.status, 200);
        page = await cleanPage();
      } else {
        await classes(page);
        await setEffort(page, level);
      }
      assert.equal((await view()).mode, 'off');
      await capture(page,scenario+'2',panel(page));
      assert.equal(await optIn(page),'recommend');
      await capture(page,scenario+'3',panel(page));
      await page.locator('#adaptive-results').press('Enter');
      await page.locator('#adaptive-results-history[aria-pressed=true]').waitFor();
      await capture(page,scenario+'4',results(page));
      const historyScope = await results(page).locator('.adp-filter').innerText();
      if (scenario === 'Model') assert.match(historyScope, /gpt-other/);
      for (const stage of [5,6]) {
        if (stage === 6) {
          await page.context().close();
          page = await cleanPage();
          await analytics(page);
        }
        await page.locator('#adaptive-results-trial').press('Enter');
        await ready(results(page),'First pass');
        await page.waitForLoadState('networkidle');
        await capture(page,scenario+stage,results(page));
        const state = await view();
        const scope = await results(page).locator('.adp-filter').innerText();
        const reason = await page.locator('#adaptive-results-reason').innerText();
        const summary = await trio(results(page));
        const time = await results(page).locator('[aria-labelledby=adaptive-time] p').innerText();
        const observed = {scope,reason,summary,time,model:state.trial.model,level:state.result.candidate.level};
        assert.equal(state.mode,'recommend');
        assert.equal(state.next,scenario === 'Model' ? 'xhigh' : level);
        assert.equal(state.trial.model, 'gpt-6.2-sol');
        assert.equal(state.result.candidate.level,level);
        assert.equal(await page.locator('#adaptive-results-apply,#adaptive-results-dismiss,#adaptive-enable').count(),0);
        assert.equal(summary[2],scenario === 'Loss' ? 'Insufficient evidence' : name);
        if (scenario === 'Model') {
          check(scenario+stage+' Trial names the tested model',scope.includes('gpt-6.2-sol'),observed);
        } else {
          check(scenario+stage+' Trial explanation names its own candidate',reason.startsWith(name+' '),observed);
        }
      }
      await page.context().close();
    }
    // Simulate a successful response that confirms no state change.
    const press = (page, id, key='Enter') => page.locator('#'+id).press(key);
    for(const step of ['Recommend','Experiment','Automatic','Stop']){
      save(adaptiveConfig());
      if(step==='Automatic')seedTrial(stateHome);
      else writeState(stateHome,[],{version:1,classes:{},evidence:{}});
      const p=await cleanPage();
      if(step==='Stop')await optIn(p);
      const before=await view();
      await p.route(url+'/api/adaptive',route=>route.request().method()==='PUT'?route.fulfill({status:200,json:before}):route.continue());
      if(step==='Recommend')await optIn(p);
      if(step==='Experiment'){
        await press(p,'adaptive-mode-experiment','Space');
        for(const v of ['high','xhigh'])await p.locator('input[name=adaptive-levels][value='+v+']').press('Space');
        await press(p,'adaptive-start');
      }
      if(step==='Automatic'){
        await press(p,'adaptive-auto-summary');
        await press(p,'adaptive-enable');
      }
      if(step==='Stop')await press(p,'adaptive-stop');
      const message=step==='Stop'?'Adaptive Thinking is still on. Try again.':step+' didn’t turn on. Try again.';
      await ready(panel(p),message);
      await capture(p,step+'Error',panel(p));
      const live=await p.evaluate(msg=>[...document.querySelectorAll('[role=alert],[role=status],[aria-live]')].filter(n=>n.textContent.includes(msg)).map(n=>[n.id,n.getAttribute('role'),n.getAttribute('aria-live')]),message);
      check(step+' error should be immediate, once',live.length===1 &&
        (live[0][1]==='alert' || live[0][2]==='assertive'),{message,live});
      await p.context().close();
    }
    // A refused request is announced once as an alert. A later success is polite and clears the alert.
    {
      save(adaptiveConfig());
      writeState(stateHome,[],{version:1,classes:{},evidence:{}});
      const p=await cleanPage();
      const message='Adaptive Thinking is busy. Try again.';
      await p.route(url+'/api/adaptive',route=>route.request().method()==='PUT'
        ?route.fulfill({status:500,json:{error:message}}):route.continue());
      await p.locator('#adaptive-mode-recommend').press('Space');
      await p.locator('#adaptive-recommend').press('Enter');
      await ready(panel(p),message);
      const live=await p.evaluate(msg=>[...document.querySelectorAll('[role=alert],[role=status],[aria-live]')].filter(n=>n.textContent.includes(msg)).map(n=>[n.id,n.getAttribute('role'),n.getAttribute('aria-live')]),message);
      check('Server error is announced once as an alert',live.length===1&&live[0][1]==='alert',{message,live});
      await p.unroute(url+'/api/adaptive');
      await optIn(p);
      const regions=await p.evaluate(()=>({alert:document.getElementById('alerter').textContent,status:document.getElementById('announcer').textContent}));
      check('Success after an error is polite and clears the alert',regions.alert===''&&regions.status.startsWith('Recommend is on'),regions);
      await p.context().close();
    }
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
});


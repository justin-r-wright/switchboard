// Run as test/browser/adaptive-scope.mjs from the built checkout with the same browser variables as adaptive-prior-trial. Synthetic data only.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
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


test('Concurrent run corrections and retained trial scope', async (t) => {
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
    const key = (p,id,which='Enter') => p.locator('#'+id).press(which);
    const run='r_seed-99-1', id='run-'+run, box=p=>p.locator('#'+id+'-feedback');
    const openCard=async p=>{
      await key(p,'tab-runs');
      await key(p,id+'-toggle');
      await ready(box(p),'Your feedback · Revision 1');
      await p.waitForLoadState('networkidle');
    };
    const numbered=async (p,n)=>{
      await ready(box(p),'Your feedback · Revision '+n);
      await p.waitForLoadState('networkidle');
    };
    const shot=async(p,label,area=box(p))=>capture(p,label,area);
    const put=async(p,value)=>{
      const [r]=await Promise.all([
        p.waitForResponse(r=>r.url()===url+'/api/adaptive/evidence'&&r.request().method()==='POST'),
        key(p,id+'-verdict-'+value)
      ]);
      return r;
    };
    for (const mode of ['Automatic','Manual']) {
      save(adaptiveConfig());
      seedTrial(stateHome);
      const first=await cleanPage();
      if(mode==='Automatic'){
        await key(first,'adaptive-auto-summary');
        await key(first,'adaptive-enable');
        await ready(panel(first),'Automatic is on. High runs next.');
      }else{
        await analytics(first);
        await key(first,'adaptive-results-apply');
        await ready(results(first),'High runs next.');
        await classes(first);
      }
      const second=await cleanPage();
      await shot(first,mode+'1',panel(first));
      await openCard(first);
      await openCard(second);
      await shot(second,mode+'2');
      assert.equal((await put(first,'fixes')).status(),200);
      await numbered(first,2);
      await shot(first,mode+'3');
      const ref=await view();
      assert.equal(ref.next,mode==='Automatic'?'xhigh':'high');
      assert.equal(ref.suggested,null);
      const attempt=await put(second,'failed');
      const reply=await attempt.json();
      assert.equal(attempt.status(),409);
      await numbered(second,2);
      await shot(second,mode+'4');
      const live=await second.evaluate(()=>({
        status:document.querySelector('#announcer').textContent,
        alerts:[...document.querySelectorAll('[role=alert],[aria-live=assertive]')].map(n=>n.textContent).filter(Boolean),
        focused:document.activeElement.id}));
      const card=await box(second).innerText();
      assert.equal(await second.locator('#'+id+'-verdict-fixes').getAttribute('aria-pressed'),'true');
      check(mode+' rejected edit visibly explained',card.includes(reply.error),{reply,card});
      check(mode+' immediate error',live.alerts.filter(a=>a.includes(reply.error)).length===1&&!live.status.includes(reply.error),live);
      await classes(second);
      await second.waitForLoadState('networkidle');
      await shot(second,mode+'5',panel(second));
      const shown=await trio(panel(second));
      const reason=await second.locator('#adaptive-reason').innerText();
      const corrected = mode === 'Automatic'
        ? ref.automatic.state === 'paused' && !ref.automatic.pair && shown[2] === 'None' && reason.includes('quality limit')
        : shown[2] === 'Insufficient evidence';
      check(mode+' class reflects correction',shown[1].toLowerCase()===ref.next && corrected,{shown,reason,next:ref.next,suggested:ref.suggested});
      await analytics(second);
      await second.waitForLoadState('networkidle');
      await shot(second,mode+'6',results(second));
      const summary=await trio(results(second));
      const quality=await results(second).locator('[aria-labelledby=adaptive-first-pass] table:visible').innerText();
      check(mode+' trial reflects correction',summary[1].toLowerCase()===ref.next&&quality.includes('99/100'),{summary,quality});
      await second.reload();await analytics(second);
      await second.waitForLoadState('networkidle');
      await shot(second,mode+'7',results(second));
      check(mode+' reload recovers',(await trio(results(second)))[1].toLowerCase()===ref.next&&(await results(second).innerText()).includes('99/100'),await trio(results(second)));
      const {runClass}=await import('../../dist/router.js');
      const {requestedEfforts}=await import('../adaptive-fixtures.mjs');
      await runClass('coding',{cwd,platform:'multica',prompt:'fixture prompt',origin:{agentId:'agent-1',taskId:mode+'-'+width}});
      const sent=requestedEfforts(cwd).at(-1);
      check(mode+' fake Codex matches the updated decision',sent===(mode==='Automatic'?'xhigh':'high'),{sent,next:ref.next});
      await first.context().close();await second.context().close();
    }
    for(const effort of ['xhigh','medium','claude']){
      const config=adaptiveConfig();
      if(effort==='claude') config.accounts.push({ id:'claude', provider:'claude', home:'usage-demo', bin:fileURLToPath(new URL('../fake-cli/claude',import.meta.url)) });
      save(config);
      seedTrial(stateHome);
      const {revision}=await (await fetch(url+'/api/config',{headers})).json();
      Object.assign(config.classes[0].routes[0],effort==='claude' ? {account:'claude',model:'haiku',effort:'high'} : {effort,model:'gpt-other'});
      const response=await fetch(url+'/api/config',{method:'PUT',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({config,revision})});
      assert.equal(response.status,200);
      const p=await cleanPage();
      await shot(p,effort+'1',p.locator('#adaptive-panel'));
      await key(p,'adaptive-mode-recommend','Space');
      await key(p,'adaptive-recommend');
      await p.locator('#adaptive-stop').waitFor();
      await shot(p,effort+'2',p.locator('#adaptive-panel'));
      await key(p,'adaptive-history');
      await p.locator('#adaptive-results-history[aria-pressed=true]').waitFor();
      await p.waitForLoadState('networkidle');
      await shot(p,effort+'3',results(p));
      assert.equal(await p.locator('#adaptive-class').inputValue(),'coding');
      const scope=await results(p).locator('.adp-filter').innerText();
      check(effort+' history does not claim the trial model',!scope.includes('gpt-6.2-sol')&&(effort!=='claude'||!scope.includes('Codex')),{scope,saved:config.classes[0].routes[0],summary:await trio(results(p))});
      await key(p,'adaptive-results-trial');
      await shot(p,effort+'4',results(p));
      check(effort+' trial still names its exact model',(await results(p).locator('.adp-filter').innerText()).includes('gpt-6.2-sol'),await trio(results(p)));
      await p.reload();
      if(width===375) await key(p,'class-select-0');
      await panel(p).locator('.adp-trio').waitFor();
      await key(p,'adaptive-history');
      await p.locator('#adaptive-results-history[aria-pressed=true]').waitFor();
      assert.equal(await p.locator('#adaptive-class').inputValue(),'coding');
      await p.waitForLoadState('networkidle');
      await shot(p,effort+'5',results(p));
      const reopened=await results(p).locator('.adp-filter').innerText();
      check(effort+' history after reopening',!reopened.includes('gpt-6.2-sol')&&(effort!=='claude'||!reopened.includes('Codex')),{reopened});
      await p.context().close();
    }
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
});

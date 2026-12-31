// Adaptive Thinking beta, steps 1–4, against the built settings server, the real router and the fake Codex CLI.
// Every profile, run and verdict is synthetic and lives in a temporary folder. Nothing here calls a real provider.
// Install Playwright separately, then run: node test/browser/adaptive.mjs
import assert from 'node:assert/strict';
import { primaryKey } from '../../dist/adaptive-policy.js';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'switchboard-adaptive-browser-'));
const configHome = join(root, 'config');
const stateHome = join(root, 'state');
const cwd = join(root, 'work');
mkdirSync(join(root, 'home'), { recursive: true });
mkdirSync(cwd);
Object.assign(process.env, { HOME: join(root, 'home'), XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: stateHome,
  XDG_CACHE_HOME: join(root, 'cache') });
for (const name of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) delete process.env[name];

const { saveConfig } = await import('../../dist/config.js');
const { adaptivePath } = await import('../../dist/adaptive-state.js');
const { runClass } = await import('../../dist/router.js');
const { readRuns } = await import('../../dist/state.js');
const { uiAccess } = await import('../../dist/ui/access.js');
const { createUiServer } = await import('../../dist/ui/server.js');
const { uiHeaders } = await import('../ui-access.mjs');
const { adaptiveConfig, buildHistory, makeCodexHomes, requestedEfforts, seededRun, seedTrial, writeState } = await import('../adaptive-fixtures.mjs');
const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright');

const configPath = join(configHome, 'switchboard', 'config.json');
const save = config => { saveConfig(config); makeCodexHomes(configHome, config); };
const job = (taskId, className = 'coding') =>
  runClass(className, { cwd, platform: 'multica', prompt: 'fixture prompt', origin: { agentId: 'agent-1', taskId } });
const efforts = () => requestedEfforts(cwd);
const latest = () => readRuns(1)[0];

test('Adaptive Thinking in Classes, Runs and Analytics', async t => {
  t.after(() => rmSync(root, { recursive: true, force: true }));
  save(adaptiveConfig());
  const savedConfig = readFileSync(configPath, 'utf8');
  const secret = 'f'.repeat(64);
  const { server } = createUiServer({ secret, latest: async () => undefined });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const headers = await uiHeaders(url, uiAccess(secret).connectKey);
  const post = (path, data) => fetch(url + '/api/' + path, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });

  const browser = await chromium.launch({ executablePath: process.env.SWITCHBOARD_BROWSER_EXECUTABLE || undefined });
  t.after(() => browser.close());
  const errors = [];
  const open = async (width = 1280) => {
    const context = await browser.newContext({ viewport: { width, height: 960 } });
    const [name, value] = headers.Cookie.split('=');
    await context.addCookies([{ name, value, url }]);
    await context.addInitScript(proof => {
      if (location.hostname === '127.0.0.1') localStorage.setItem('switchboard-browser-proof', proof);
    }, headers['Switchboard-Browser-Proof']);
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    return page;
  };
  const shot = async (page, locator, name) => {
    if (!process.env.SWITCHBOARD_BROWSER_SCREENSHOTS) return;
    const path = join(process.env.SWITCHBOARD_BROWSER_SCREENSHOTS, name + '.png');
    // Results redraw when their data arrives, so a node can be replaced mid-capture. Wait and capture the new node.
    await page.waitForLoadState('networkidle');
    await page.locator(locator).screenshot({ path, animations: 'disabled' })
      .catch(() => page.locator(locator).screenshot({ path, animations: 'disabled' }));
  };
  const panel = page => page.locator('#adaptive-panel');
  const results = page => page.locator('#adaptive-results');
  const ready = async (where, text) => {
    try {
      await where.getByText(text, { exact: true }).first().waitFor();
    } catch (error) {
      error.message += '\nShown: ' + (await where.innerText().catch(() => '(missing)'));
      throw error;
    }
  };
  const trio = async where => (await where.locator('.adp-trio dd:not(.adp-eligible)').allInnerTexts()).map(text => text.trim());
  const focusedId = page => page.evaluate(() => document.activeElement?.id);
  const classes = async page => {
    await page.locator('#tab-classes').click();
    await panel(page).locator('.adp-trio').waitFor();
  };
  const analytics = async page => {
    await page.locator('#tab-analytics').click();
    await results(page).locator('.adp-trio').waitFor();
  };
  const openRun = async (page, run) => {
    await page.locator('#tab-runs').click();
    const toggle = page.locator(`#run-${run}-toggle`);
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    await page.locator(`#run-${run}-feedback h3`).waitFor();
    return page.locator(`#run-${run}-feedback`);
  };

  // Step 1: a clean profile starts Off, explains each mode and writes nothing on load.
  let page = await open();
  await panel(page).locator('.adp-trio').waitFor();
  await ready(panel(page), 'Beta');
  await ready(panel(page), 'Off');
  assert.deepEqual(await trio(panel(page)), ['XHigh', 'XHigh', 'None']);
  await ready(panel(page), 'No trial is running. Your saved level applies.');
  await ready(panel(page), 'Saved thinking runs. Nothing changes. Route order and overrides stay as saved.');
  assert.deepEqual(await panel(page).locator('.adp-modes label').allTextContents(), ['Off', 'Recommend', 'Experiment', 'Automatic']);
  assert.equal(await page.locator('#adaptive-mode-off').isChecked(), true);
  assert.equal(await page.locator('#adaptive-mode-automatic').isDisabled(), false, 'Automatic can wait for eligible jobs');
  assert.equal(existsSync(adaptivePath()), false, 'loading the page enrolls nothing');
  await analytics(page);
  await ready(results(page), 'No trial yet');
  await page.locator('#adaptive-results-history').click();
  await ready(results(page), 'No comparable past runs yet');
  await ready(results(page), 'History counts this route’s finished runs on gpt-6.2-sol from the last 30 days, at a confirmed level.');
  assert.equal(await results(page).getByText(/\d+\/\d+/).count(), 0, 'an empty profile shows no sample figures');

  // Off and Recommend send the same request and leave saved settings alone.
  await job('off-1');
  await classes(page);
  await page.locator('#adaptive-mode-recommend').check();
  await panel(page).getByText(/Awaiting confirmation/).waitFor();
  await page.locator('#adaptive-recommend').click();
  await ready(panel(page), 'Recommend is on. XHigh still runs next.');
  assert.equal(await focusedId(page), 'adaptive-heading');
  await ready(panel(page), 'Too few comparable past runs. Each level needs 100 in the last 30 days. XHigh still runs next.');
  await job('recommend-1');
  assert.deepEqual(efforts(), ['xhigh', 'xhigh']);
  assert.equal(readFileSync(configPath, 'utf8'), savedConfig);
  await analytics(page);
  await page.locator('#adaptive-results-history').click();
  await ready(results(page), 'History isn’t randomized, so it can only suggest. To switch levels, run an experiment. Apply appears if the trial picks a winner.');
  await ready(results(page), 'Insufficient evidence');
  await classes(page);
  await page.locator('#adaptive-stop').click();
  await ready(panel(page), 'Adaptive Thinking is off. XHigh runs next.');

  // Step 2: Experiment needs both levels and its own confirmation.
  await page.locator('#adaptive-mode-experiment').check();
  assert.equal(await page.locator('#adaptive-start').isDisabled(), true);
  await page.locator('input[name=adaptive-levels][value=high]').check();
  assert.equal(await page.locator('#adaptive-start').isEnabled(), true);
  await ready(panel(page), 'XHigh · saved');
  await page.locator('#adaptive-start').click();
  await ready(panel(page), 'Experiment started. XHigh and High run in random order. Each eligible job runs once.');
  assert.deepEqual(await trio(panel(page)), ['XHigh', 'XHigh or High', 'Trial in progress']);
  await ready(panel(page), '0/100 pairs');
  assert.equal(await page.locator('#adaptive-mode-off').isDisabled(), true, 'a running trial changes mode only through Stop & revert');
  await shot(page, '#adaptive-panel', 'adaptive-experiment');

  // 99 seeded pairs, then the last two jobs go through the real router and close the trial at 100 pairs.
  seedTrial(stateHome, { pairs: 99, closed: false });
  const before = efforts().length;
  await job('final-1');
  const finalA = latest();
  await job('final-2');
  const finalB = latest();
  assert.deepEqual(efforts().slice(before).sort(), ['high', 'xhigh'], 'one turn each, one at each level');
  assert.deepEqual([finalA, finalB].map(run => run.attempts.length), [1, 1]);
  await job('after-close');
  const later = latest();
  assert.equal(efforts().at(-1), 'xhigh', 'a closed trial assigns nothing more');
  await page.reload();
  await panel(page).locator('.adp-trio').waitFor();
  await ready(panel(page), 'Trial complete · XHigh');
  await ready(panel(page), 'Missing feedback. The worst-case quality check failed.');
  assert.deepEqual(await trio(panel(page)), ['XHigh', 'XHigh', 'Insufficient evidence']);

  // Step 3: mark, clear and correct outcomes in Runs. The last word per source counts.
  let box = await openRun(page, finalA.run);
  await ready(box, 'Finishing doesn’t mean it worked. Mark how it went.');
  await ready(box, 'No exact change recorded. Use First pass to leave feedback.');
  await box.locator(`#run-${finalA.run}-verdict-failed`).click();
  await ready(box, 'Your feedback · Revision 1');
  await box.locator(`#run-${finalA.run}-verdict-clear`).click();
  await ready(box, 'No feedback');
  await box.locator(`#run-${finalA.run}-verdict-fixes`).click();
  await ready(box, 'Your feedback · Revision 3');
  await box.locator(`#run-${finalA.run}-verdict-worked`).click();
  await ready(box, 'Your feedback · Revision 4');
  assert.equal(await box.locator(`#run-${finalA.run}-verdict-worked`).getAttribute('aria-pressed'), 'true');
  await ready(box, 'Eventually accepted');
  await ready(box, 'First pass');
  box = await openRun(page, finalB.run);
  await box.locator(`#run-${finalB.run}-verdict-worked`).click();
  await ready(box, 'Your feedback · Revision 1');
  await shot(page, `#run-${finalB.run}-feedback`, 'adaptive-run');

  // Step 4: a qualifying trial suggests High. Apply changes only what eligible jobs run.
  await analytics(page);
  await ready(results(page), 'High matched first-pass quality and used 20% less time.');
  assert.deepEqual(await trio(results(page)), ['XHigh', 'XHigh', 'High']);
  await ready(results(page), 'Meets quality checks');
  await ready(results(page).locator('.adp-breaks').first(), '96.30–100%');
  await shot(page, '#adaptive-results', 'adaptive-results');
  await page.locator('#adaptive-results-apply').click();
  await ready(results(page), 'High runs next.');
  assert.deepEqual(await trio(results(page)), ['XHigh', 'High', 'High']);
  await job('applied-1');
  assert.equal(efforts().at(-1), 'high');
  await job('applied-review', 'review');
  assert.equal(latest().attempts[0].adaptive, undefined, 'other classes keep their saved route');
  assert.equal(readFileSync(configPath, 'utf8'), savedConfig, 'Apply never rewrites saved settings');

  // The worked correction: one High job needed fixes, and a linked fix was accepted. The manual choice stays, flagged.
  const corrected = [finalA, finalB].find(run => run.attempts[0].adaptive.level === 'high');
  box = await openRun(page, corrected.run);
  await box.locator(`#run-${corrected.run}-verdict-fixes`).click();
  await ready(box, 'Needed fixes');
  await box.locator(`#run-${corrected.run}-fix-run`).selectOption(later.run);
  await box.locator(`#run-${corrected.run}-fix-link`).click();
  await ready(box, 'The fix adds to Accepted. First pass stays the same.');
  await box.locator(`#run-${corrected.run}-fix-accepted`).check();
  await ready(box, 'After a fix');
  await classes(page);
  await ready(panel(page), 'You chose High, so High still runs next. New feedback means it no longer qualifies.');
  await ready(panel(page), 'Manual choice · High');
  assert.equal(await panel(page).locator('.chip.warn', { hasText: 'Manual choice · High' }).count(), 1);
  await ready(panel(page), 'Quality check failed');
  await shot(page, '#adaptive-panel', 'adaptive-manual-warning');
  await page.locator('#adaptive-undo').click();
  await ready(panel(page), 'XHigh runs next. Adaptive Thinking is still on.');
  assert.deepEqual(await trio(panel(page)), ['XHigh', 'XHigh', 'Insufficient evidence']);
  await job('undone-1');
  assert.equal(efforts().at(-1), 'xhigh');
  await page.locator('#adaptive-stop').click();
  await ready(panel(page), 'Adaptive Thinking is off. XHigh runs next.');
  await page.reload();
  await panel(page).locator('.adp-trio').waitFor();
  await ready(panel(page), 'Off');
  assert.equal(JSON.parse(readFileSync(adaptivePath(), 'utf8')).classes.coding.mode, 'off', 'Stop persists Off');

  // Dismiss survives a reload. A stale Apply is refused once the results change.
  const seeded = seedTrial(stateHome);
  await page.reload();
  await analytics(page);
  await page.locator('#adaptive-results-dismiss').click();
  await ready(results(page), 'Suggestion dismissed for these results.');
  await page.reload();
  await analytics(page);
  assert.deepEqual(await trio(results(page)), ['XHigh', 'XHigh', 'Dismissed']);
  assert.equal(await page.locator('#adaptive-results-apply').count(), 0);
  seedTrial(stateHome);
  await page.reload();
  await analytics(page);
  await page.locator('#adaptive-results-apply').waitFor();
  await page.waitForLoadState('networkidle');
  const high = seeded.runs.find(run => run.attempts[0].adaptive.level === 'high');
  assert.equal((await post('adaptive/evidence', { run: high.run, source: 'user', id: 'first-pass', revision: 2, verdict: 'fixes' })).status, 200);
  await page.locator('#adaptive-results-apply').click();
  await ready(results(page), "Results changed. High wasn’t applied.");
  assert.equal(await page.locator('#adaptive-results-apply').count(), 0, 'the stale suggestion is withdrawn');

  // Automatic is its own opt-in. A correction in Runs pauses it, and every view shows XHigh without a reload.
  seedTrial(stateHome);
  await page.reload();
  await classes(page);
  await page.locator('#adaptive-auto-summary').click();
  await page.locator('#adaptive-enable').click();
  await ready(panel(page), 'Automatic is on. High runs next.');
  await ready(panel(page), 'High won');
  await ready(panel(page), 'Undo restores XHigh and excludes route 1 until you include it again.');
  await job('automatic-1');
  const automaticRun = latest();
  assert.equal(efforts().at(-1), 'high');
  const pausedText = 'Automatic paused because High fell below the quality limit. XHigh runs next.';
  const announced = () => page.locator('#announcer').innerText();
  const recentHigh = seeded.runs.filter(run => run.attempts[0].adaptive.level === 'high').at(-1);
  box = await openRun(page, recentHigh.run);
  await box.locator(`#run-${recentHigh.run}-verdict-fixes`).click();
  await ready(box, `Feedback saved. ${pausedText}`);
  assert.equal(await announced(), `Feedback saved. ${pausedText}`);
  await shot(page, `#run-${recentHigh.run}-feedback`, 'adaptive-automatic-correction');
  const showsOnlyXHigh = async where => {
    await ready(where, 'Paused');
    await ready(where, pausedText);
    assert.equal(await where.locator('.adp-notice').count(), 0, 'the earlier confirmation is gone');
    assert.doesNotMatch(await where.innerText(), /(^|[^X])High runs next/);
    const label = await where.locator('.adp-trio dt').last().innerText();
    assert.deepEqual(await trio(where), ['XHigh', 'XHigh', label === 'Next test' ? 'None' : 'XHigh held against High']);
  };
  await classes(page);
  await showsOnlyXHigh(panel(page));
  await analytics(page);
  await showsOnlyXHigh(results(page));
  // Accepting a linked fix keeps the pause and still announces only XHigh.
  box = await openRun(page, recentHigh.run);
  await box.locator(`#run-${recentHigh.run}-fix-run`).selectOption(automaticRun.run);
  await box.locator(`#run-${recentHigh.run}-fix-link`).click();
  await box.locator(`#run-${recentHigh.run}-fix-accepted`).waitFor();
  await box.locator(`#run-${recentHigh.run}-fix-accepted`).check();
  await ready(box, 'After a fix');
  assert.equal(await announced(), `Feedback saved. ${pausedText}`);
  await classes(page);
  await showsOnlyXHigh(panel(page));
  await shot(page, '#adaptive-panel', 'adaptive-automatic-paused');
  await job('automatic-2');
  assert.equal(efforts().at(-1), 'xhigh');

  // The correction links the run behind it.
  await panel(page).getByRole('button', { name: `Run ${recentHigh.run}` }).click();
  await page.waitForFunction(id => document.activeElement?.id === id, `run-${recentHigh.run}-toggle`);
  // Evidence opens runs older than the latest 200, and lists the jobs that worked.
  const oldest = seeded.runs[0];
  assert.equal((await post('adaptive/evidence', { run: oldest.run, source: 'user', id: 'first-pass', revision: 2, verdict: 'fixes' })).status, 200);
  await page.reload();
  await analytics(page);
  await results(page).getByText(/^Inspect evidence/).click();
  await results(page).getByText(/jobs worked on the first pass$/).click();
  assert.ok(await results(page).locator('.adp-worked .adp-runs button').count() > 0, 'jobs that worked are links');
  // Tokens are per acceptance: 1,000 input and 200 output per seeded run.
  const cells = await results(page).locator('td').allTextContents();
  assert.ok(cells.includes('1,000') && cells.includes('200'), `token cells: ${cells.join(' | ')}`);
  await shot(page, '#adaptive-results', 'adaptive-evidence-links');
  await results(page).locator('.adp-evidence').getByRole('button', { name: `Run ${oldest.run}` }).click();
  await page.waitForFunction(id => document.activeElement?.id === id, `run-${oldest.run}-toggle`);
  await ready(page.locator('.older-runs'), 'Older runs');
  await page.locator(`#run-${oldest.run}-feedback`).getByText('Needed fixes', { exact: true }).first().waitFor();
  await shot(page, '.older-runs', 'adaptive-older-run');

  // Two checks that disagree with no feedback of your own: the job stays Unknown and every control still works after a reload.
  const checked = seededRun({ run: 'r_checked', level: 'xhigh', trial: undefined, started: new Date().toISOString(),
    attempt: { adaptive: undefined }, extra: { changeSha: 'c'.repeat(40) } });
  writeState(stateHome, [...seeded.runs, checked]);
  await page.reload();
  box = await openRun(page, checked.run);
  const id = `run-${checked.run}`;
  const addCheck = async (source, verdict) => {
    await box.locator(`#${id}-check-summary`).click();
    await box.locator(`#${id}-check-source`).selectOption(source);
    await box.locator(`#${id}-check-verdict`).selectOption(verdict);
    await box.locator(`#${id}-check-bound`).check();
    await box.locator(`#${id}-check-save`).click();
  };
  await addCheck('test', 'worked');
  await ready(box, 'User-supplied check');
  await addCheck('verifier', 'failed');
  const conflict = async () => {
    await ready(box, 'Conflicting evidence');
    await ready(box, 'Independent test says Worked. Verifier says Failed. This job stays unknown while they disagree.');
    assert.equal(await box.locator('.chip', { hasText: /^Unknown$/ }).count() > 0, true);
    for (const value of ['worked', 'fixes', 'failed']) assert.equal(await box.locator(`#${id}-verdict-${value}`).isDisabled(), false);
    assert.equal(await box.locator(`#${id}-check-test-remove`).isDisabled(), false);
    assert.equal(await box.locator(`#${id}-check-verifier-remove`).isDisabled(), false);
  };
  await conflict();
  await shot(page, `#${id}-feedback`, 'adaptive-conflicting-checks');
  await page.reload();
  box = await openRun(page, checked.run);
  await conflict();
  assert.equal(await box.getByText('Loading feedback…').count(), 0);
  await box.locator(`#${id}-check-verifier-remove`).click();
  await ready(box, 'User-supplied check');
  assert.equal(await box.locator('.chip', { hasText: /^Worked$/ }).count() > 0, true);
  await box.locator(`#${id}-verdict-fixes`).click();
  await ready(box, 'Independent test says Worked. Your feedback says Needed fixes. This job stays unknown while they disagree.');

  // A failed save keeps what was saved, says so at once, and offers Retry for the same verdict.
  await page.route('**/api/adaptive/evidence', route => route.request().method() === 'POST' ? route.abort() : route.fallback());
  await box.locator(`#${id}-check-test-remove`).click();
  const failure = box.locator('.adp-notice.err[role=alert]');
  await failure.getByText(/^Couldn’t save feedback\./).waitFor();
  await ready(box, 'Conflicting evidence');
  await page.unroute('**/api/adaptive/evidence');
  await box.locator(`#${id}-feedback-save-retry`).click();
  await ready(box, 'Check removed.');
  await ready(box, 'Your feedback · Revision 1');
  await shot(page, `#${id}-feedback`, 'adaptive-check-removed');

  // Resume needs Codex to report more than 20% left, in Classes and Analytics alike.
  seedTrial(stateHome, { pairs: 99, closed: false,
    classState: { paused: { code: 'low_capacity', at: new Date().toISOString(), remaining: 10 } } });
  const low = join(configHome, 'switchboard', 'adaptive', 'config.json');
  const refreshCapacity = async () => {
    // A page reload starts a full check. A targeted check queues behind it instead of sharing its older reading.
    const { revision } = await (await fetch(url + '/api/config', { headers })).json();
    const check = await fetch(url + '/api/account-check', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: 'codex', revision }) });
    assert.equal(check.status, 200);
    return (await check.json()).accounts[0].windows[0].remainingPercent;
  };
  writeFileSync(low, JSON.stringify({ low: true }));
  assert.equal(await refreshCapacity(), 10);
  await page.reload();
  await classes(page);
  for (const [where, prefix, go] of [[panel, 'adaptive', classes], [results, 'adaptive-results', analytics]]) {
    await go(page);
    await where(page).locator(`#${prefix}-resume`).waitFor();
    assert.equal(await page.locator(`#${prefix}-resume`).isDisabled(), true, `${prefix} keeps Resume off at 10%`);
  }
  await results(page).getByText(/30 days of active time · .* paused for usage, not counted · Ends by day 60/).waitFor();
  await shot(page, '#adaptive-results', 'adaptive-paused-low');
  const viewNow = await (await fetch(url + '/api/adaptive?class=coding', { headers })).json();
  assert.equal(viewNow.resume.allowed, false);
  // Even without a Resume action, a usage pause must not be attributed to quality.
  const endpoint = '**/api/adaptive?class=coding';
  const paused = { ...viewNow.routes[0], resume: undefined };
  await page.route(endpoint, route => route.fulfill({ json: { ...viewNow, routes: [paused] } }));
  await page.reload();
  await classes(page);
  await ready(panel(page), 'Paused because Codex had 20% or less left. XHigh runs next.');
  paused.resume = viewNow.resume;
  paused.eligibility = { ...viewNow.eligibility, reason: 'unchecked' };
  await page.reload();
  await classes(page);
  await ready(panel(page), 'Paused · Checking models… XHigh runs next.');
  await page.unroute(endpoint);
  const refused = await fetch(url + '/api/adaptive', { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ class: 'coding', revision: viewNow.revision, configRevision: viewNow.configRevision, action: 'resume' }) });
  assert.equal(refused.status, 409);
  unlinkSync(low);
  assert.equal(await refreshCapacity(), 95);
  await page.reload();
  for (const [where, prefix, go] of [[panel, 'adaptive', classes], [results, 'adaptive-results', analytics]]) {
    await go(page);
    await page.waitForFunction(selector => document.querySelector(selector)?.disabled === false, `#${prefix}-resume`);
  }

  await job('capacity-recovered');
  await page.reload();
  await analytics(page);
  await ready(results(page), 'Route 1 · Resumed automatically: Codex back to 95%');
  assert.equal(await page.locator('#adaptive-results-resume').count(), 0);

  // A route edit wins over any older decision.
  const edited = adaptiveConfig({ effort: 'high' });
  save(edited);
  await page.reload();
  await panel(page).locator('.adp-trio').waitFor();
  await ready(panel(page), 'Turned off because the saved route changed.');
  await ready(panel(page), 'Off');

  // A level Codex didn't confirm pauses the trial with a reason that doesn't claim what Codex ran.
  save(adaptiveConfig());
  seedTrial(stateHome, { closed: false, classState: { paused: { code: 'mismatch', at: new Date().toISOString() } } });
  await page.reload();
  await panel(page).locator('.adp-trio').waitFor();
  await ready(panel(page), 'Paused because Codex didn’t confirm the assigned model and level. That job doesn’t count. XHigh runs next.');

  // Recommend: strong same-model history suggests High, XHigh still runs, and nothing offers to apply it.
  const history = buildHistory();
  writeState(stateHome, history.runs, { version: 1, classes: {}, evidence: history.evidence });
  save(adaptiveConfig());
  await page.reload();
  await panel(page).locator('.adp-trio').waitFor();
  assert.deepEqual(await trio(panel(page)), ['XHigh', 'XHigh', 'None'], 'Off shows no suggestion');
  await page.locator('#adaptive-mode-recommend').check();
  await page.locator('#adaptive-recommend').click();
  await ready(panel(page), 'Recommend is on. XHigh still runs next.');
  await classes(page);
  assert.deepEqual(await trio(panel(page)), ['XHigh', 'XHigh', 'High']);
  await ready(panel(page), 'Similar past runs suggest High. XHigh still runs next.');
  assert.equal(await page.locator('#adaptive-apply, #adaptive-enable').count(), 0, 'history is advisory');
  await shot(page, '#adaptive-panel', 'adaptive-recommend-suggests');
  const beforeRecommend = efforts().length;
  await job('recommend-strong');
  assert.deepEqual(efforts().slice(beforeRecommend), ['xhigh'], 'a history suggestion never changes what runs');
  await analytics(page);
  await page.locator('#adaptive-results-history').click();
  await ready(results(page), 'Suggests High');
  await ready(results(page), 'High matched first-pass quality in similar past runs and used 20% less time.');
  assert.deepEqual(await trio(results(page)), ['XHigh', 'XHigh', 'High']);
  assert.equal(await page.locator('#adaptive-results-apply, #adaptive-results-dismiss').count(), 0);
  await shot(page, '#adaptive-results', 'adaptive-history-suggests');
  // Sparse history: the same runs minus one High run give no suggestion.
  const sparse = buildHistory({ count: { high: 99, xhigh: 100 } });
  writeState(stateHome, sparse.runs);
  await page.reload();
  await analytics(page);
  await page.locator('#adaptive-results-history').click();
  await ready(results(page), 'Too few comparable past runs. Each level needs 100 in the last 30 days.');
  assert.deepEqual(await trio(results(page)), ['XHigh', 'XHigh', 'Insufficient evidence']);
  await shot(page, '#adaptive-results', 'adaptive-history-sparse');
  // History from a faster level that needed more fixes gives no suggestion either.
  const worse = buildHistory({ verdict: (level, index) => level === 'high' && index < 5 ? 'fixes' : 'worked' });
  writeState(stateHome, worse.runs, { ...JSON.parse(readFileSync(adaptivePath(), 'utf8')), evidence: worse.evidence });
  await page.reload();
  await classes(page);
  assert.deepEqual(await trio(panel(page)), ['XHigh', 'XHigh', 'Insufficient evidence']);
  await ready(panel(page), 'High had a lower first-pass rate in past runs. XHigh still runs next.');
  await page.locator('#adaptive-stop').click();
  await ready(panel(page), 'Adaptive Thinking is off. XHigh runs next.');

  // Narrow screens keep everything inside the card.
  seedTrial(stateHome);
  save(adaptiveConfig());
  const narrow = await open(375);
  await narrow.getByRole('button', { name: /coding/ }).first().click();
  await panel(narrow).locator('.adp-trio').waitFor();
  const fits = selector => narrow.locator(selector).evaluate(node =>
    [...node.querySelectorAll('*')].filter(child => child.getBoundingClientRect().right > window.innerWidth + 1).length);
  assert.equal(await fits('#adaptive-panel'), 0, 'the Classes panel fits at 375px');
  await analytics(narrow);
  await ready(results(narrow), '30 days of active time · Ends by day 60');
  for (const selector of ['#adaptive-results']) {
    const overflow = await narrow.locator(selector).evaluate(node =>
      [...node.querySelectorAll('*')].filter(child => child.getBoundingClientRect().right > window.innerWidth + 1).length);
    assert.equal(overflow, 0, `${selector} fits at 375px`);
  }
  await shot(narrow, '#adaptive-results', 'adaptive-results-375');
  // The History card fits too, with a suggestion on screen.
  const narrowHistory = buildHistory();
  writeState(stateHome, narrowHistory.runs, { version: 2, classes: { coding: { mode: 'recommend', revision: 1, route: primaryKey(adaptiveConfig(), adaptiveConfig().classes[0]) } },
    evidence: narrowHistory.evidence });
  await narrow.reload();
  await analytics(narrow);
  await narrow.locator('#adaptive-results-history').click();
  await ready(results(narrow), 'Suggests High');
  await ready(results(narrow), 'History isn’t randomized, so it can only suggest. To switch levels, run an experiment. Apply appears if the trial picks a winner.');
  assert.equal(await fits('#adaptive-results'), 0, 'History fits at 375px');
  await shot(narrow, '#adaptive-results', 'adaptive-history-375');
  assert.equal(await narrow.locator('.adp-transpose').first().isVisible(), true);
  assert.equal(await narrow.locator('.adp-breaks').first().isVisible(), false);

  // Only a mix of missing confirmations needs a breakdown. Never show a zero chip.
  for (const [missing, reason, chips] of [
    [['model'], 'which model these runs used', []],
    [['level'], 'which level these runs used', []],
    [['both'], 'which model or level these runs used', []],
    [['model', 'level'], 'the model, the level or both for these runs', ['Model · 1', 'Level · 1']],
    [['level', 'both', 'both'], 'the model, the level or both for these runs', ['Level · 1', 'Both · 2']],
  ]) {
    const sample = buildHistory({ count: { high: missing.length }, patch: (_, index) => ({
      attempt: { modelConfirmed: missing[index] === 'level', effortConfirmed: missing[index] === 'model' },
    }) });
    writeState(stateHome, sample.runs, { version: 2, classes: {}, evidence: sample.evidence });
    await narrow.reload();
    await analytics(narrow);
    await narrow.locator('#adaptive-results-history').click();
    const block = results(narrow).locator('.adp-stack').filter({ hasText: 'Unconfirmed ·' });
    await ready(block, `Codex didn’t confirm ${reason}, so they aren’t counted.`);
    assert.deepEqual(await block.locator('.chip').allTextContents(), chips);
    assert.equal(await fits('#adaptive-results'), 0);
  }
  // Run feedback fits at 375px with two checks that disagree and a failed save waiting for Retry.
  writeState(stateHome, [...seeded.runs, checked]);
  for (const [source, verdict] of [['test', 'worked'], ['verifier', 'failed']]) {
    assert.equal((await post('adaptive/evidence', { run: checked.run, source, id: 'check', revision: 1, verdict,
      changeSha: checked.changeSha, confirmed: true })).status, 200);
  }
  await narrow.reload();
  const narrowBox = await openRun(narrow, checked.run);
  await ready(narrowBox, 'Conflicting evidence');
  await narrow.route('**/api/adaptive/evidence', route => route.request().method() === 'POST' ? route.abort() : route.fallback());
  await narrowBox.locator(`#${id}-verdict-worked`).click();
  await narrowBox.locator(`#${id}-feedback-save-retry`).waitFor();
  assert.equal(await fits(`#${id}-feedback`), 0, 'run feedback fits at 375px');
  await shot(narrow, `#${id}-feedback`, 'adaptive-conflicting-checks-375');

  assert.deepEqual(errors, []);
});

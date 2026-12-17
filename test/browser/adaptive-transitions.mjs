// Adaptive Thinking decisions across feedback edits, tab changes, Undo, Stop and account checks, at 1280px and 375px.
// Every profile, run and verdict is synthetic and lives in a temporary folder. Only local HTTP and the fake Codex CLI run.
// Install Playwright separately, then run: node test/browser/adaptive-transitions.mjs (PROBE_WIDTH=375 runs one width).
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
const { adaptiveConfig, buildHistory, makeCodexHomes, requestedEfforts, buildTrial, seedTrial, writeState } =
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

test('Adaptive Thinking decisions across edits, tab changes and account checks', async (t) => {
  const prev = process.cwd();
  process.chdir(cwd);
  t.after(() => {
    process.chdir(prev);
    rmSync(root, { recursive: true, force: true });
  });
  save(adaptiveConfig());
  const secret = 'f'.repeat(64);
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
  const focusedId = (page) => page.evaluate(() => document.activeElement?.id);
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
    const onRuns = async (page) => {
      const loaded = page.waitForResponse((r) => r.url() === url + '/api/runs');
      await page.locator('#tab-runs').click();
      await (await loaded).finished();
      await page.waitForLoadState('networkidle');
    };
    // In pair 99, A ran XHigh and B ran High. Keep both on screen.
    const [a, b] = ['r_seed-99-0', 'r_seed-99-1'];
    const pause = 'Automatic paused because High fell below the quality limit. XHigh runs next.';
    const promiseHigh = /\bHigh (?:still )?runs next\b|You applied High\.|Automatic is on\./;
    const box = (page, id) => page.locator('#run-' + id + '-feedback');
    async function show(page, id) {
      const toggle = page.locator('#run-' + id + '-toggle');
      if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
      await box(page, id).locator('h3').waitFor();
    }
    async function inspectRuns(page, point, expect, mode, expectedNext = 'xhigh') {
      await ready(box(page, a), 'Independent test · Worked');
      const printed = await page.locator('.adp-run:visible .adp-notice').allInnerTexts();
      const marks = await page.locator('.adp-run:visible .adp-verdict [aria-pressed=true]').allInnerTexts();
      const current = await view();
      const live = await page.locator('#announcer').textContent();
      const promises = [...printed, live].filter((s) => promiseHigh.test(s)).length;
      assert.equal(current.mode, mode);
      assert.equal(current.next, expectedNext);
      assert.deepEqual(marks.sort(), ['Worked', expect].sort());
      assert.equal(await page.locator('#run-' + a + '-verdict-worked').getAttribute('aria-pressed'), 'true');
      check(point, expectedNext === 'high' ? promises > 0 : !promises, {
        mode: current.mode,
        next: current.next,
        marks,
        printed,
        live,
      });
    }
    for (const scenario of ['correction', 'undo', 'stop']) {
      save(adaptiveConfig());
      seedTrial(stateHome, {
        runPatch: (level, i, j) => (i === 99 && j === 0 ? { extra: { changeSha: 'b'.repeat(40) } } : {}),
      });
      const page = await cleanPage();
      if (scenario === 'undo') {
        await analytics(page);
        await page.locator('#adaptive-results-apply').click();
        await ready(results(page), 'High runs next.');
      } else {
        await page.locator('#adaptive-auto-summary').click();
        await page.locator('#adaptive-enable').click();
        await ready(panel(page), 'Automatic is on. High runs next.');
      }
      await onRuns(page);
      await show(page, a);
      await show(page, b);
      const aa = box(page, a);
      await aa.locator('#run-' + a + '-check-summary').click();
      await aa.locator('#run-' + a + '-check-source').selectOption('test');
      await aa.locator('#run-' + a + '-check-verdict').selectOption('worked');
      await aa.locator('#run-' + a + '-check-bound').check();
      await aa.locator('#run-' + a + '-check-save').click();
      await ready(aa, 'Independent test · Worked');
      if (scenario === 'correction') {
        await box(page, b)
          .locator('#run-' + b + '-verdict-fixes')
          .click();
        await ready(box(page, b), 'Feedback saved. ' + pause);
        assert.equal(await page.locator('#announcer').textContent(), 'Feedback saved. ' + pause);
        assert.equal((await view()).result.candidate.firstPass, 99);
        await inspectRuns(page, 'F1 open', 'Needed fixes', 'automatic');
        await page.locator('#run-' + a + '-toggle').click();
        await show(page, a);
        await inspectRuns(page, 'F1 reopened', 'Needed fixes', 'automatic');
        await classes(page);
        await ready(panel(page), pause);
        await analytics(page);
        await ready(results(page), pause);
        await onRuns(page);
        await inspectRuns(page, 'F1 returned', 'Needed fixes', 'automatic');
        await job('after-correction');
        assert.equal(efforts().at(-1), 'xhigh');
        console.log('Checked actual fake CLI request after correction', efforts().at(-1));
      } else {
        if (scenario === 'undo') {
          await box(page, b)
            .locator('#run-' + b + '-verdict-fixes')
            .click();
          await ready(box(page, b), 'Your feedback · Revision 2');
          await ready(
            box(page, b),
            'Feedback saved. You chose High, so High still runs next. New feedback means it no longer qualifies.',
          );
          await inspectRuns(page, 'Manual warning before Undo', 'Needed fixes', 'experiment', 'high');
        }
        await classes(page);
        await page.locator('#adaptive-' + scenario).click();
        await ready(
          panel(page),
          scenario === 'undo'
            ? 'XHigh runs next. Adaptive Thinking is still on.'
            : 'Adaptive Thinking is off. XHigh runs next.',
        );
        await onRuns(page);
        await inspectRuns(
          page,
          'F1 ' + scenario,
          scenario === 'undo' ? 'Needed fixes' : 'Worked',
          scenario === 'undo' ? 'experiment' : 'off',
        );
      }
      await page.context().close();
    }

    // Hold A’s class read after its check has committed. Release only once B’s correction is announced.
    seedTrial(stateHome, {
      runPatch: (_level, i, j) => (i === 99 && j === 0 ? { extra: { changeSha: 'b'.repeat(40) } } : {}),
    });
    {
      const p = await cleanPage();
      await p.locator('#adaptive-auto-summary').click();
      await p.locator('#adaptive-enable').click();
      await ready(panel(p), 'Automatic is on. High runs next.');
      await onRuns(p);
      await show(p, a);
      await show(p, b);
      await p.locator('#run-' + a + '-check-summary').click();
      await p.locator('#run-' + a + '-check-source').selectOption('test');
      await p.locator('#run-' + a + '-check-verdict').selectOption('worked');
      await p.locator('#run-' + a + '-check-bound').check();
      const held = Promise.withResolvers();
      const release = Promise.withResolvers();
      let first = true;
      await p.route(url + '/api/adaptive?class=coding', async (route) => {
        if (!first) return route.continue();
        first = false;
        const response = await route.fetch();
        held.resolve((await response.json()).next);
        await release.promise;
        await route.fulfill({ response });
      });
      const clicked = '#run-' + b + '-verdict-fixes';
      const live = p.locator('#announcer');
      try {
        await p.locator('#run-' + a + '-check-save').click();
        const timeout = AbortSignal.timeout(8000);
        assert.equal(
          await Promise.race([
            held.promise,
            new Promise((_, reject) =>
              timeout.addEventListener('abort', () => reject(Error('Missing class read after check'))),
            ),
          ]),
          'high',
        );
        await p.locator(clicked).click();
        await ready(box(p, b), 'Feedback saved. ' + pause);
        assert.equal(await live.textContent(), 'Feedback saved. ' + pause);
      } finally {
        release.resolve();
      }
      await ready(box(p, a), 'Independent test · Worked');
      const focused = await focusedId(p);
      const announced = await live.textContent();
      const notes = await p.locator('.adp-run:visible .adp-notice').allInnerTexts();
      check(
        'Delayed read',
        focused === clicked.slice(1) &&
          announced === 'Feedback saved. ' + pause &&
          !notes.some((n) => promiseHigh.test(n)),
        { focused, announced, notes },
      );
      await p.context().close();
    }

    const history = buildHistory();
    // The same strong history is available with a failed trial and with no trial.
    for (const hasTrial of [true, false]) {
      const trial =
        hasTrial && buildTrial({ verdict: (level, i) => (level === 'high' && i === 99 ? 'fixes' : 'worked') });
      writeState(stateHome, [...history.runs, ...(trial?.runs ?? [])], {
        version: 2,
        classes: trial?.file?.classes ?? {},
        evidence: { ...history.evidence, ...(trial?.file?.evidence ?? {}) },
      });
      const page = await cleanPage();
      if (hasTrial) {
        await page.locator('#adaptive-stop').click();
        await ready(panel(page), 'Adaptive Thinking is off. XHigh runs next.');
      }
      await analytics(page);
      await page.locator('#adaptive-results-history').click();
      const before = await view();
      assert.equal(before.mode, 'off');
      assert.equal(before.history.gates.qualifies, true);
      assert.equal(before.history.suggested, null);
      assert.equal(before.next, 'xhigh');
      assert.deepEqual(await trio(results(page)), ['XHigh', 'XHigh', 'None']);
      const hcard = results(page).locator('[aria-labelledby=adaptive-history]');
      const warning = await hcard.locator('.adp-warn,.chip').allInnerTexts();
      const passedGap = (before.history.gates.quality.gap * 100).toFixed(2);
      check(
        'Off ' + (hasTrial ? 'retained' : 'empty'),
        !/missed the quality limit|Insufficient evidence|Suggests High/.test(await hcard.innerText()),
        { gap: passedGap, qualifies: before.history.gates.qualifies, warning },
      );
      await classes(page);
      await page.locator('#adaptive-mode-recommend').check();
      await page.locator('#adaptive-recommend').click();
      await ready(panel(page), 'Recommend is on. XHigh still runs next.');
      assert.deepEqual(await trio(panel(page)), ['XHigh', 'XHigh', 'High']);
      await analytics(page);
      await page.locator('#adaptive-results-history').click();
      await ready(results(page), 'Suggests High');
      assert.deepEqual(await trio(results(page)), ['XHigh', 'XHigh', 'High']);
      await page.locator('#adaptive-results-trial').click();
      const trialTrio = await trio(results(page));
      const trialReason = await page.locator('#adaptive-results-reason').innerText();
      const act = await page.locator('#adaptive-results-apply,#adaptive-results-dismiss,#adaptive-enable').count();
      const on = await view();
      assert.equal(on.suggestedSource, 'history');
      assert.equal(on.next, 'xhigh');
      assert.equal(act, 0);
      if (hasTrial) assert.equal(on.result.gates.failure, 'first_pass');
      else {
        assert.equal(on.trial, undefined);
        await ready(results(page), 'No trial yet');
      }
      check(
        'Trial ' + (hasTrial ? 'failed' : 'absent'),
        trialTrio[2] === (hasTrial ? 'Insufficient evidence' : 'None') &&
          trialTrio[0] === 'XHigh' &&
          trialTrio[1] === 'XHigh' &&
          !/past runs|history/i.test(trialReason),
        { source: on.suggestedSource, trialFailure: on.result?.gates.failure, trialTrio, trialReason, act },
      );
      await page.locator('#adaptive-results-history').click();
      assert.deepEqual(await trio(results(page)), ['XHigh', 'XHigh', 'High']);
      await page.context().close();
    }
    // Recheck the same account without a page reload. Zero is a real reading.
    save(adaptiveConfig({ home: 'codex-cap-recheck' }));
    const day = 86400000;
    const now = Math.floor(Date.now() / 1000) * 1000;
    const cutoff = now + 2 * day;
    const reset = now + 7 * day;
    const date = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric' });
    const warning = 'Trial ends ' + date.format(cutoff) + ' · Codex resets ' + date.format(reset);
    seedTrial(stateHome, {
      pairs: 99,
      closed: false,
      start: now - 58 * day,
      classState: { paused: { code: 'low_capacity', at: new Date(now - 31 * day).toISOString(), remaining: 10 } },
    });
    const meter = (remaining, resetsAt) =>
      writeFileSync(
        join(configHome, 'switchboard', 'codex-cap-recheck', 'config.json'),
        JSON.stringify({
          ordinaryUsageAllowed: true,
          rateLimits: {
            limitId: 'codex',
            ...(remaining === undefined ? {} : { primary: { usedPercent: 100 - remaining, resetsAt } }),
          },
        }),
        { mode: 0o600 },
      );
    meter(10, reset / 1000);
    const page = await cleanPage();
    await page.locator('#availability-0').getByText(warning).waitFor({ state: 'attached' });
    await analytics(page);
    const card = results(page).locator('section').first();
    await ready(card, '30 days of active time · 31d paused for usage, not counted · Ends by day 60');
    await card.getByText(warning).waitFor();
    assert.ok(await card.evaluate(node => node.scrollWidth <= node.clientWidth));
    if (process.env.SWITCHBOARD_BROWSER_SCREENSHOTS) {
      await page.screenshot({ fullPage: true, path: join(process.env.SWITCHBOARD_BROWSER_SCREENSHOTS, 'cutoff-' + width + '.png') });
    }
    for (const [remaining, resetsAt] of [[10], [21], [undefined], [0], [0, cutoff / 1000], [20], [95]]) {
      if (remaining !== 10) {
        meter(remaining, resetsAt);
        await page.locator('#tab-accounts').click();
        const checkDone = page.waitForResponse((r) => r.url() === url + '/api/doctor');
        const refreshed = page.waitForResponse((r) => r.url() === url + '/api/adaptive?class=coding');
        await page.locator('#check-accounts[aria-disabled=false]').click();
        assert.equal((await checkDone).status(), 200);
        await (await refreshed).finished();
        await page.waitForLoadState('networkidle');
      }
      const current = await view();
      const expected = (remaining ?? 0) > 20;
      assert.equal(current.resume.allowed, expected);
      assert.equal(current.resume.remaining, remaining);
      assert.equal(current.next, 'xhigh');
      if (!expected) {
        const res = await fetch(url + '/api/adaptive', {
          method: 'PUT',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            class: 'coding',
            revision: current.revision,
            configRevision: current.configRevision,
            action: 'resume',
          }),
        });
        assert.equal(res.status, 409);
      }
      const notes = [];
      for (const [go, prefix] of [
        [classes, 'adaptive'],
        [analytics, 'adaptive-results'],
      ]) {
        await go(page);
        const button = page.locator('#' + prefix + '-resume');
        assert.equal(await button.isEnabled(), expected);
        const ids = (await button.getAttribute('aria-describedby')).split(' ');
        notes.push((await Promise.all(ids.map((id) => page.locator('#' + id).innerText()))).join(' '));
      }
      check(
        'Resume ' + (remaining ?? 'unknown'),
        notes.every((n) =>
          remaining === undefined
            ? /hasn.t reported|unknown|unavailable|not reported/i.test(n) && !/has (?:10|0)% left/.test(n)
            : remaining > 20 ? n.includes(remaining + '% left · resumes at the next check')
            : remaining === 10 ? n.includes('Codex 10% left') && n.includes(warning)
            : n.includes('Paused · Codex ' + remaining + '% left · resumes after it’s above 20%' +
              (resetsAt ? ' (resets ' + date.format(cutoff) + ')' : '')),
        ),
        { api: current.resume, old: current.paused.remaining, notes },
      );
    }
    await page.context().close();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
});

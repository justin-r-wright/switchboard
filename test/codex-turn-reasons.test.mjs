// A failed Codex turn can describe itself in several places at once: the message, the error kind,
// additionalDetails, misalignment and stderr. These tests combine every source with every other
// one and assert one rule per source, so no source can hide another.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { codexFailure } from '../dist/adapters/errors.js';

const recorded = JSON.parse(readFileSync(new URL('./fixtures/codex-0.174.0-turn-errors.json', import.meta.url), 'utf8'));
const timeout = 'connection timed out while reading response';
const store = 'failed reading store\nfatal: auth token=fixture-token-value rejected';
const storePhrase = 'failed reading store fatal: auth … rejected';
const stderrCause = 'fatal: cannot parse auth.json: invalid JSON';
const limit = 512;

// `shown` is what the reason must contain when Switchboard does not recognize the message.
const messages = [
  { name: 'none' },
  { name: 'unrecognized', value: 'Unexpected turn response 51', shown: 'Unexpected turn response 51' },
  { name: 'recorded cyberPolicy', value: recorded[0].error.message, shown: recorded[0].error.message },
  { name: 'longer than the limit', value: 'Long provider text. '.repeat(60),
    shown: 'Long provider text. '.repeat(60).slice(0, limit - 1) + '…' },
  { name: 'with a credential and a line break', value: 'Rejected\nAuthorization: Bearer fixture-turn-credential',
    shown: 'Rejected Authorization: [redacted]', absent: 'fixture-turn-credential' },
  { name: 'timeout phrase', value: timeout, shown: timeout },
  { name: 'store phrase', value: store, shown: 'failed reading store fatal: auth token=[redacted] rejected', absent: 'fixture-token-value' },
  { name: 'usage limit phrase', value: 'You’ve hit your usage limit. Try again later.', shown: 'You’ve hit your usage limit. Try again later.' },
  { name: 'capacity phrase', value: 'Selected model is at capacity. Please try a different model.',
    shown: 'Selected model is at capacity. Please try a different model.' },
  { name: 'billing alarm phrase', value: 'Quota exceeded. Check your plan and billing details.' },
];
// `label` is the kind name the reason must show when Switchboard has no class for the kind.
const kinds = [
  { name: 'none' },
  { name: 'other', value: 'other' },
  { name: 'cyberPolicy', value: 'cyberPolicy', label: 'cyberPolicy' },
  { name: 'contextWindowExceeded', value: 'contextWindowExceeded', label: 'contextWindowExceeded' },
  { name: 'responseTooManyFailedAttempts', value: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
    label: 'responseTooManyFailedAttempts' },
  { name: 'unsafe kind name', value: 'not a kind: secret=value' },
  { name: 'usageLimitExceeded', value: 'usageLimitExceeded' },
  { name: 'serverOverloaded', value: 'serverOverloaded' },
  { name: 'internalServerError', value: 'internalServerError' },
  { name: 'responseStreamDisconnected', value: { responseStreamDisconnected: { httpStatusCode: null } } },
  { name: 'HTTP 503', value: { httpConnectionFailed: { httpStatusCode: 503 } } },
  { name: 'HTTP 401', value: { httpConnectionFailed: { httpStatusCode: 401 } }, label: 'Codex HTTP 401' },
];
const details = [
  { name: 'none' },
  { name: 'store phrase', value: store },
  { name: 'timeout phrase', value: timeout },
  { name: 'unrecognized', value: 'Opaque upstream detail', absent: 'Opaque upstream detail' },
];
const misalignments = [
  { name: 'none' },
  { name: 'present', value: { errorType: 'fixtureMisalignment', detailedExplanation: 'Opaque misalignment text', steer: null } },
];
const stderrs = [{ name: 'none' }, { name: 'present', value: stderrCause }];

const kindName = value => typeof value === 'string' ? value : value ? Object.keys(value)[0] : undefined;
// The only two turn phrases Switchboard renders in its own words, and the kind each one needs.
const recognized = (value, kind) => value === timeout && kind === 'internalServerError' ? timeout
  : value === store && kind === 'other' ? storePhrase : undefined;
const routing = failure => ({ outcome: failure.outcome, capScope: failure.capScope, alarm: failure.alarm, resetAt: failure.resetAt });

test('every Codex turn-error source keeps its place in the reason in all combinations', () => {
  const broken = [];
  let combinations = 0;
  for (const message of messages) for (const kind of kinds) {
    const primary = {};
    if (message.value !== undefined) primary.message = message.value;
    if (kind.value !== undefined) primary.codexErrorInfo = kind.value;
    const alone = codexFailure(primary);
    // A cap, outage or billing alarm is Switchboard's own answer and stands in for Codex's text.
    const routed = alone.outcome !== 'other' || alone.alarm === true;
    const phrase = recognized(message.value, kindName(kind.value));
    for (const detail of details) for (const misalignment of misalignments) for (const stderr of stderrs) {
      combinations += 1;
      const error = { ...primary };
      if (detail.value !== undefined) error.additionalDetails = detail.value;
      if (misalignment.value !== undefined) error.misalignment = misalignment.value;
      const failure = codexFailure(error, { observedCause: stderr.value });
      const { reason } = failure;
      const cell = `message=${message.name}, kind=${kind.name}, additionalDetails=${detail.name}, `
        + `misalignment=${misalignment.name}, stderr=${stderr.name} -> ${JSON.stringify(reason)}`;
      const check = (ok, rule) => { if (!ok) broken.push(`${rule}: ${cell}`); };

      check(JSON.stringify(routing(failure)) === JSON.stringify(routing(alone)), 'other sources must not change routing');
      if (phrase) check(reason.includes(phrase), 'a recognized message keeps its phrase');
      else if (message.shown) {
        check(routed !== reason.includes(message.shown),
          routed ? 'a cap or outage does not copy the message' : 'an unrecognized message is always kept');
      }
      if (message.value && !routed) check(!/^Codex turn failed( \(code \d+\))?$/.test(reason), 'the reason is not bare');
      if (kind.label) check(routed || reason.includes(kind.label), 'an unclassified kind is named');
      const detailPhrase = recognized(detail.value, kindName(kind.value));
      if (detailPhrase) check(reason.includes(detailPhrase), 'recognized additionalDetails keep their phrase');
      else if (routed) check(reason === alone.reason, 'other sources leave a cap or outage reason unchanged');
      if (stderr.value) check(routed !== reason.includes(stderr.value),
        routed ? 'a cap or outage does not add stderr' : 'the stderr cause is always kept');
      for (const absent of [message.absent, detail.absent, 'fixtureMisalignment', 'Opaque misalignment text', 'secret=value']) {
        if (absent) check(!reason.includes(absent), `"${absent}" is never copied`);
      }
      check(!/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(reason), 'the reason is a single line');
      check(reason.length <= limit + 200, 'the reason is bounded');
    }
  }
  assert.equal(combinations, messages.length * kinds.length * details.length * misalignments.length * stderrs.length);
  assert.deepEqual(broken.slice(0, 8), [], `${broken.length} rule checks failed across ${combinations} combinations`);
});

test('a recorded Codex turn error keeps its kind and message', () => {
  for (const { error, reason } of recorded) {
    assert.deepEqual(codexFailure(error), { outcome: 'other', reason });
    assert.deepEqual(codexFailure(error, { observedCause: stderrCause }), { outcome: 'other', reason: `${reason}; ${stderrCause}` });
  }
});

test('the adapter redactor is applied to the message in every unclassified combination', () => {
  const redactMessage = value => value.replaceAll('private prompt text', '[prompt omitted]');
  for (const additionalDetails of [undefined, store, 'Opaque upstream detail']) for (const observedCause of [undefined, stderrCause]) {
    const failure = codexFailure({ codexErrorInfo: 'other', message: 'Rejected private prompt text', additionalDetails },
      { observedCause, redactMessage });
    assert.match(failure.reason, /^Codex turn failed: Rejected \[prompt omitted\]/);
    assert.doesNotMatch(failure.reason, /private prompt text/);
  }
});

test('an error kind that matches a known credential is omitted', () => {
  const secret = 'fixtureCredentialValue';
  const redactMessage = value => value.replaceAll(secret, '[redacted]');
  const failure = codexFailure({ codexErrorInfo: secret, message: 'Unexpected request failure' }, { redactMessage });
  assert.equal(failure.reason, 'Codex turn failed: Unexpected request failure');
});

test('RPC errors still show recognized causes only', () => {
  for (const method of ['initialize', 'thread/start', 'thread/resume', 'turn/start']) {
    const failure = codexFailure({ code: -32602, message: 'Opaque parameter text', codexErrorInfo: 'cyberPolicy',
      additionalDetails: 'Opaque upstream detail' }, { method, observedCause: stderrCause });
    assert.deepEqual(failure, { outcome: 'other', reason: `Codex ${method} failed (JSON-RPC -32602)` });
  }
});

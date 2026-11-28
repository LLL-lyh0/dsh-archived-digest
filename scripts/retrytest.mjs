// Retry policy for digests that failed for reasons outside the session.
//
// The bug this pins: `state.failed[id].attempts` is the number of *routes* one
// distill call tried (a fallback chain can try four), but `needsDigest` compared
// it with `maxAttempts = 3` as if it were *runs*. One night of transport errors
// therefore retired 151 of 491 sessions forever — the sessions themselves were
// never the problem, the network was, at 08:16.
//
// Every check below is paired with a mutation in scripts/retry-mutate.mjs.
import assert from 'node:assert/strict';
import { needsDigest, retryDelayMs, RETRY_BASE_MS, RETRY_MAX_MS, RATE_LIMIT_BASE_MS, CREDIT_CODES } from '../lib/digester.js';
import { recordFailure } from '../lib/state.js';

const checks = [];
function check(name, fn) {
  try {
    const detail = fn();
    checks.push({ name, ok: true, detail });
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (error) {
    checks.push({ name, ok: false, detail: error.message });
    console.log(` FAIL  ${name} — ${error.message}`);
  }
}

const now = Date.parse('2026-11-28T12:00:00.000Z');
const session = (id, extra = {}) => ({
  sessionId: id,
  present: true,
  bytes: 4096,
  mtimeMs: now - 30 * 86400000,
  ...extra,
});
const stateWith = (id, row) => ({ digested: {}, skipped: {}, failed: { [id]: row }, runs: [], totals: {} });

check('a transport failure keeps the session in the queue', () => {
  const state = stateWith('s-transport', {
    code: 'TRANSPORT',
    message: 'Connection error.',
    attempts: 4,
    runs: 1,
    at: new Date(now - 24 * 3600000).toISOString(),
  });
  const ready = needsDigest([session('s-transport')], state, { retryFailed: true, now });
  assert.equal(ready.length, 1);
  return 'one bad night no longer retires a session';
});

check('the old shape of the record is retried too', () => {
  // Records written before `runs` existed must not stay stuck: the fallback is
  // the attempt count, and the pause that implies has long expired.
  const state = stateWith('s-legacy', {
    code: 'TRANSPORT',
    message: 'Connection error.',
    attempts: 4,
    at: new Date(now - 24 * 3600000).toISOString(),
  });
  const ready = needsDigest([session('s-legacy')], state, { retryFailed: true, now });
  assert.equal(ready.length, 1);
  return 'legacy rows are picked up rather than orphaned';
});

check('a transport failure waits before the next run', () => {
  const state = stateWith('s-soon', {
    code: 'TRANSPORT',
    message: 'Connection error.',
    attempts: 1,
    runs: 1,
    at: new Date(now - 60_000).toISOString(),
  });
  const ready = needsDigest([session('s-soon')], state, { retryFailed: true, now });
  assert.equal(ready.length, 0, 'a minute after a failure is too soon');
  const later = needsDigest([session('s-soon')], state, { retryFailed: true, now: now + RETRY_BASE_MS + 1000 });
  assert.equal(later.length, 1);
  return 'backs off, then comes back';
});

check('the pause grows with the number of runs but stops growing', () => {
  assert.equal(retryDelayMs({ runs: 1 }), RETRY_BASE_MS);
  assert.equal(retryDelayMs({ runs: 2 }), RETRY_BASE_MS * 2);
  assert.equal(retryDelayMs({ runs: 3 }), RETRY_BASE_MS * 4);
  assert.equal(retryDelayMs({ runs: 9 }), RETRY_MAX_MS);
  assert.equal(retryDelayMs({ runs: 40 }), RETRY_MAX_MS, 'must not overflow into a decade');
  assert.equal(retryDelayMs({ attempts: 4 }), RETRY_BASE_MS * 8, 'falls back to attempts');
  return `base ${RETRY_BASE_MS / 60000}min, cap ${RETRY_MAX_MS / 3600000}h`;
});

check('a timeout is transient as well', () => {
  const state = stateWith('s-timeout', {
    code: 'TIMEOUT',
    message: 'the call timed out',
    attempts: 2,
    runs: 2,
    at: new Date(now - 3 * 3600000).toISOString(),
  });
  assert.equal(needsDigest([session('s-timeout')], state, { retryFailed: true, now }).length, 1);
  return 'timeouts are retried, not retired';
});

check('a parse failure is still permanent', () => {
  const state = stateWith('s-parse', {
    code: 'PARSE_FAILED',
    message: 'the model wrote prose instead of JSON',
    attempts: 2,
    runs: 1,
    at: new Date(now - 24 * 3600000).toISOString(),
  });
  assert.equal(needsDigest([session('s-parse')], state, { retryFailed: true, now }).length, 0);
  return 'the model ignoring the format is not worth another call';
});

check('a rejected request gets more than one run, then stops', () => {
  const at = new Date(now - 48 * 3600000).toISOString();
  const first = stateWith('s-req', { code: 'INVALID_REQUEST', message: 'bad shape', attempts: 1, runs: 1, at });
  assert.equal(needsDigest([session('s-req')], first, { retryFailed: true, now }).length, 1);
  const late = stateWith('s-req', { code: 'INVALID_REQUEST', message: 'bad shape', attempts: 1, runs: 6, at });
  assert.equal(needsDigest([session('s-req')], late, { retryFailed: true, now }).length, 0);
  return 'runs 1..5 retried, 6 stops';
});

check('turning retries off still turns them off', () => {
  const state = stateWith('s-off', {
    code: 'TRANSPORT',
    message: 'Connection error.',
    attempts: 1,
    runs: 1,
    at: new Date(now - 24 * 3600000).toISOString(),
  });
  assert.equal(needsDigest([session('s-off')], state, { retryFailed: false, now }).length, 0);
  return 'the setting keeps its meaning';
});

check('recordFailure counts runs separately from routes', () => {
  const state = { digested: {}, skipped: {}, failed: {}, runs: [], totals: {} };
  recordFailure(state, 's1', { code: 'TRANSPORT', message: 'Connection error.', attempts: 4 });
  assert.equal(state.failed.s1.runs, 1, 'four routes in one call is one run');
  assert.equal(state.failed.s1.attempts, 4);
  recordFailure(state, 's1', { code: 'TRANSPORT', message: 'Connection error.', attempts: 2 });
  assert.equal(state.failed.s1.runs, 2);
  assert.equal(state.failed.s1.attempts, 2, 'the route count describes the latest call');
  return 'runs 1 -> 2 while routes stay per-call';
});

check('a session that failed many runs ago is ready again', () => {
  const state = stateWith('s-old', {
    code: 'TIMEOUT',
    message: 'the call timed out',
    attempts: 3,
    runs: 5,
    at: new Date(now - 7 * 86400000).toISOString(),
  });
  assert.equal(needsDigest([session('s-old')], state, { retryFailed: true, now }).length, 1);
  return 'seven days later the pause has certainly expired';
});

// ── "no credit" is not "try again in a minute" ───────────────────────────
// Measured on this machine: two providers answered QUOTA / ACCOUNT_QUOTA for
// weeks while the digest hammered them on every pass. Retrying soon is useless,
// retiring is wrong (a recharge fixes it), so the pause is long and final.
check("a balance rejection pauses for six hours", () => {
  assert.equal(retryDelayMs({ code: "QUOTA", runs: 1 }), RETRY_MAX_MS);
  assert.equal(retryDelayMs({ code: "ACCOUNT_QUOTA", runs: 4 }), RETRY_MAX_MS);
  return "6 h";
});

check("a balance rejection never retires the session", () => {
  const state = stateWith("s-broke", {
    code: "QUOTA",
    message: "Insufficient Balance",
    attempts: 4,
    runs: 99,
    at: new Date(now - RETRY_MAX_MS - 1000).toISOString(),
  });
  const ready = needsDigest([session("s-broke")], state, { retryFailed: true, now });
  assert.equal(ready.length, 1, "a recharge must put the session back in the queue");
  return "still queued after 99 runs";
});

check("a balance rejection waits out the pause", () => {
  const state = stateWith("s-broke2", {
    code: "ACCOUNT_QUOTA",
    message: "Insufficient Balance",
    attempts: 4,
    runs: 1,
    at: new Date(now - 60 * 1000).toISOString(),
  });
  assert.equal(needsDigest([session("s-broke2")], state, { retryFailed: true, now }).length, 0);
  return "not retried a minute later";
});

check("a 429 retries in a minute, not fifteen", () => {
  assert.equal(retryDelayMs({ code: "RATE_LIMIT", runs: 1 }), RATE_LIMIT_BASE_MS);
  assert.ok(RATE_LIMIT_BASE_MS < RETRY_BASE_MS, "a 429 must back off faster than a transport error");
  const state = stateWith("s-limited", {
    code: "RATE_LIMIT",
    message: "429 model at capacity",
    attempts: 4,
    runs: 1,
    at: new Date(now - 61 * 1000).toISOString(),
  });
  assert.equal(needsDigest([session("s-limited")], state, { retryFailed: true, now }).length, 1);
  return `${RATE_LIMIT_BASE_MS / 1000} s`;
});

check("the credit codes are the ones the providers actually send", () => {
  for (const code of ["QUOTA", "ACCOUNT_QUOTA"]) {
    assert.ok(CREDIT_CODES.has(code), `${code} is not treated as a balance failure`);
  }
  return [...CREDIT_CODES].join(",");
});

check("a cut-off reply is retried, not retired", () => {
  const state = stateWith("s-cut", {
    code: "TRUNCATED_REPLY",
    message: "model reply was cut off",
    attempts: 4,
    runs: 40,
    at: new Date(now - 7 * 3600000).toISOString(),
  });
  assert.equal(needsDigest([session("s-cut")], state, { retryFailed: true, now }).length, 1);
  return "still queued after 40 runs";
});

check("a 502 from the provider is retried, not retired", () => {
  const state = stateWith("s-502", {
    code: "SERVER",
    message: "DeepSeek Messages request failed (502)",
    attempts: 2,
    runs: 40,
    at: new Date(now - 7 * 3600000).toISOString(),
  });
  assert.equal(needsDigest([session("s-502")], state, { retryFailed: true, now }).length, 1);
  return "still queued after 40 runs";
});

const failed = checks.filter((item) => !item.ok);
if (failed.length > 0) {
  console.log(`\n${failed.length} of ${checks.length} checks FAILED:`);
  for (const item of failed) console.log(`  - ${item.name}`);
  process.exitCode = 1;
} else {
  console.log(`\nall ${checks.length} checks passed`);
}

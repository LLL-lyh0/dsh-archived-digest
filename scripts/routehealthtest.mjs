/**
 * The fallback chain must learn which routes actually answer.
 *
 * Measured cause (2026-11-28) of "digests fail every pass": the chain was walked
 * from the top each time. The first two providers had no balance for weeks
 * (QUOTA / ACCOUNT_QUOTA) and a third was at capacity (429), so every digest paid
 * for three refusals before reaching the only usable route — and recorded three
 * failures against the session while doing it.
 *
 * The policy under test is deliberately small: a route that answered goes first,
 * a balance rejection parks the route at the back for six hours, a 429 parks it
 * for a minute, and nothing is ever dropped.
 */
import assert from 'node:assert';
import { createRouteHealth, CREDIT_PAUSE_MS, RATE_LIMIT_PAUSE_MS } from '../lib/route-health.js';

const results = [];
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ name, ok: true });
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`  FAIL ${name} — ${error?.message ?? error}`);
  }
}

const chain = () => [
  { provider: 'deepseek-official', model: 'deepseek-flash' },
  { provider: 'deepseek-account', model: 'deepseek-flash' },
  { provider: 'amd', model: 'DeepSeek-V4.1-Flash' },
  { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
];
const names = (routes) => routes.map((route) => route.provider).join(',');

check('an untouched chain keeps its configured order', () => {
  const health = createRouteHealth({ now: () => 1000 });
  const order = health.order(chain());
  assert.strictEqual(names(order), 'deepseek-official,deepseek-account,amd,opencode-go');
  return names(order);
});

check('a route that just answered goes first', () => {
  const health = createRouteHealth({ now: () => 1000 });
  health.noteOk('opencode-go');
  const order = health.order(chain());
  assert.strictEqual(order[0].provider, 'opencode-go');
  return names(order);
});

check('a balance rejection sends the route to the back', () => {
  const health = createRouteHealth({ now: () => 1000 });
  health.noteFailure('deepseek-official', 'QUOTA');
  health.noteFailure('deepseek-account', 'ACCOUNT_QUOTA');
  const order = health.order(chain());
  assert.strictEqual(names(order), 'amd,opencode-go,deepseek-official,deepseek-account');
  return names(order);
});

check('the balance pause expires', () => {
  let now = 1000;
  const health = createRouteHealth({ now: () => now });
  health.noteFailure('deepseek-official', 'QUOTA');
  now += CREDIT_PAUSE_MS + 1;
  const order = health.order(chain());
  assert.strictEqual(order[0].provider, 'deepseek-official', 'a recharge must not need a restart');
  return names(order);
});

check('a 429 parks the route only briefly', () => {
  let now = 1000;
  const health = createRouteHealth({ now: () => now });
  health.noteFailure('amd', 'RATE_LIMIT');
  assert.strictEqual(health.order(chain())[3].provider, 'amd', 'the throttled route must move back');
  now += RATE_LIMIT_PAUSE_MS + 1;
  assert.strictEqual(health.order(chain())[2].provider, 'amd', 'the pause is over, order is restored');
  return `${RATE_LIMIT_PAUSE_MS} ms`;
});

check('a success clears a previous rejection', () => {
  let now = 1000;
  const health = createRouteHealth({ now: () => now });
  health.noteFailure('deepseek-official', 'QUOTA');
  health.noteOk('deepseek-official');
  // A stale six-hour stamp would keep the route parked long after it had answered.
  assert.strictEqual(health.order(chain())[0].provider, 'deepseek-official');
  const snap = health.snapshot().find((row) => row.provider === 'deepseek-official');
  assert.strictEqual(snap.brokeAgoMs, null, 'the rejection record must be dropped, not just outranked');
  return 'cleared';
});

check('nothing is dropped from the chain', () => {
  const health = createRouteHealth({ now: () => 1000 });
  for (const route of chain()) health.noteFailure(route.provider, 'QUOTA');
  const order = health.order(chain());
  assert.strictEqual(order.length, 4);
  assert.deepStrictEqual(order.map((route) => route.provider).sort(), chain().map((route) => route.provider).sort());
  return `${order.length} routes`;
});

check('an empty or single chain is returned unchanged', () => {
  const health = createRouteHealth({ now: () => 1000 });
  assert.deepStrictEqual(health.order([]), []);
  const one = [{ provider: 'solo', model: 'm' }];
  assert.deepStrictEqual(health.order(one), one);
  return 'no-op';
});

check('failures of unrelated kinds do not reorder anything', () => {
  const health = createRouteHealth({ now: () => 1000 });
  health.noteFailure('amd', 'TRANSPORT');
  health.noteFailure('amd', 'INVALID_REQUEST');
  assert.strictEqual(names(health.order(chain())), 'deepseek-official,deepseek-account,amd,opencode-go');
  return 'unchanged';
});

check("a 5xx parks the route for two minutes, not six hours", () => {
  let now = 1000;
  const health = createRouteHealth({ now: () => now });
  health.noteFailure("amd", "SERVER");
  assert.strictEqual(health.order(chain())[3].provider, "amd", "the broken route must move back");
  now += 61 * 1000;
  assert.strictEqual(health.order(chain())[3].provider, "amd", "a 502 is still a 502 a minute later");
  now += 60 * 1000;
  assert.strictEqual(health.order(chain())[2].provider, "amd", "two minutes later it is back in place");
  return "2 min";
});

const failed = results.filter((entry) => !entry.ok);
if (failed.length === 0) {
  console.log(`\nall ${results.length} checks passed`);
} else {
  console.log(`\n${failed.length} of ${results.length} checks FAILED:`);
  for (const entry of failed) console.log(`  - ${entry.name}`);
}
process.exitCode = failed.length === 0 ? 0 : 1;

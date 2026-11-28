/**
 * Remember which route answered last, and which ones are refusing for reasons
 * that will not change within the hour.
 *
 * Why this exists: the digest fallback chain is walked from the top on every
 * single call, and on this machine the top two providers have had no balance for
 * weeks while a third is routinely rate-limited. Every digest therefore paid for
 * three requests that could not possibly work before reaching the one that could
 * — and, worse, recorded three failures per session, which is what made a queue
 * of 192 sessions look like a queue of 500.
 *
 * The policy is deliberately small and explainable:
 *
 *   1. a route that just answered goes first,
 *   2. a route that just said "insufficient balance" goes last until the pause
 *      expires (a recharge is the only thing that changes that answer),
 *   3. a route that just said 429 goes last for a short pause (the upstream
 *      message on this machine said "please retry in 7 seconds"),
 *   4. everything else keeps the caller's original order — the fallback chain's
 *      ordering is a configuration decision, not a health decision.
 */

const CREDIT_CODES = new Set(['QUOTA', 'ACCOUNT_QUOTA', 'NO_CREDIT', 'BILLING']);

/** How long a balance rejection keeps a route at the back of the chain. */
export const CREDIT_PAUSE_MS = 6 * 60 * 60 * 1000;
/** How long a 429 keeps a route at the back of the chain. */
export const RATE_LIMIT_PAUSE_MS = 60 * 1000;

/**
 * A 5xx means this route is broken right now, not that the request was wrong.
 * Two minutes is long enough to try the next provider and short enough that a
 * blip does not remove a working route from the chain for the rest of the hour.
 */
export const SERVER_PAUSE_MS = 2 * 60 * 1000;

/**
 * @param {{now?: () => number, creditPauseMs?: number, rateLimitPauseMs?: number}} [options]
 */
export function createRouteHealth(options = {}) {
  const clock = typeof options.now === 'function' ? options.now : () => Date.now();
  const creditPauseMs = Number(options.creditPauseMs) > 0 ? Number(options.creditPauseMs) : CREDIT_PAUSE_MS;
  const rateLimitPauseMs = Number(options.rateLimitPauseMs) > 0 ? Number(options.rateLimitPauseMs) : RATE_LIMIT_PAUSE_MS;
  const serverPauseMs = Number(options.serverPauseMs) > 0 ? Number(options.serverPauseMs) : SERVER_PAUSE_MS;
  /** provider id -> timestamp of the last 5xx */
  const ailing = new Map();

  /** provider id -> timestamp of the last success */
  const answered = new Map();
  /** provider id -> timestamp of the last balance rejection */
  const broke = new Map();
  /** provider id -> timestamp of the last 429 */
  const throttled = new Map();

  const pausedAt = (map, provider, window) => {
    const at = map.get(provider);
    if (!at) return null;
    return clock() - at < window ? at : null;
  };

  return {
    noteOk(provider) {
      if (typeof provider !== 'string' || provider === '') return;
      answered.set(provider, clock());
      // A route that just answered is not broke or throttled any more. Leaving the
      // stale stamp would keep it at the back of the chain for six hours after a
      // recharge, which is the opposite of what the evidence says.
      broke.delete(provider);
      throttled.delete(provider);
      ailing.delete(provider);
    },
    noteFailure(provider, code) {
      if (typeof provider !== 'string' || provider === '') return;
      const key = String(code ?? '');
      if (CREDIT_CODES.has(key)) broke.set(provider, clock());
      else if (key === 'RATE_LIMIT') throttled.set(provider, clock());
      // A 5xx is about the route, not the request: park it briefly so the chain
      // moves to a provider that is up, without writing it off for the hour.
      else if (key === 'SERVER') ailing.set(provider, clock());
    },
    /** Reorder without dropping anything: every route is still tried. */
    order(routes) {
      if (!Array.isArray(routes) || routes.length < 2) return Array.isArray(routes) ? routes.slice() : [];
      const scored = routes.map((route, index) => {
        const provider = route?.provider;
        const brokeNow = pausedAt(broke, provider, creditPauseMs) !== null ? 1 : 0;
        const throttledNow = pausedAt(throttled, provider, rateLimitPauseMs) !== null ? 1 : 0;
        const ailingNow = pausedAt(ailing, provider, serverPauseMs) !== null ? 1 : 0;
        return { route, index, blocked: brokeNow + throttledNow + ailingNow, answeredAt: answered.get(provider) ?? 0 };
      });
      scored.sort((a, b) => {
        if (a.blocked !== b.blocked) return a.blocked - b.blocked;
        if (a.answeredAt !== b.answeredAt) return b.answeredAt - a.answeredAt;
        return a.index - b.index;
      });
      return scored.map((entry) => entry.route);
    },
    /** Read-only view for diagnostics; never contains secrets. */
    snapshot() {
      const now = clock();
      const rows = [];
      const providers = new Set([...answered.keys(), ...broke.keys(), ...throttled.keys(), ...ailing.keys()]);
      for (const provider of providers) {
        rows.push({
          provider,
          answeredAgoMs: answered.has(provider) ? now - answered.get(provider) : null,
          brokeAgoMs: broke.has(provider) ? now - broke.get(provider) : null,
          throttledAgoMs: throttled.has(provider) ? now - throttled.get(provider) : null,
          ailingAgoMs: ailing.has(provider) ? now - ailing.get(provider) : null,
        });
      }
      return rows;
    },
    reset() {
      answered.clear();
      broke.clear();
      throttled.clear();
      ailing.clear();
    },
  };
}

/** The process-wide health record used by the fallback chain. */
export const sharedRouteHealth = createRouteHealth();

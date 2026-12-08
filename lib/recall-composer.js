/**
 * Cross-tier de-duplication and budget allocation for the injected recall block.
 *
 * The recall tiers answer the same question independently: a topic, a fact, and
 * a session summary can all describe the same fix. Measured on the live ledger
 * (2026-12-06), a question about this plugin's recall produced a fact and a
 * topic with similarity 0.75 — the reader was paying twice for one statement.
 *
 * Both helpers here are pure so the behaviour can be pinned with fixtures; the
 * similarity threshold is deliberately high, because paraphrases of *different*
 * facts in the same project also share a lot of characters.
 */
import { similarity } from './relevance.js';

/** Two statements this close are the same statement, not two corroborations. */
export const DEDUPE_SIMILARITY = 0.7;

/**
 * Drop rows that repeat a row already emitted, keeping the earliest (the tiers
 * are ordered strongest-first: topics, facts, memories).
 *
 * @param {Array<{text: string}>} rows
 * @param {number} threshold
 * @returns {{rows: Array, dropped: number}}
 */
export function dedupeRecall(rows, threshold = DEDUPE_SIMILARITY) {
  const kept = [];
  let dropped = 0;
  for (const row of rows) {
    const text = String(row?.text ?? '');
    if (kept.some((prior) => similarity(prior.text, text) >= threshold)) {
      dropped += 1;
      continue;
    }
    kept.push({ ...row, text });
  }
  return { rows: kept, dropped };
}

/**
 * Split a character budget across the sections of a recall block.
 *
 * Facts carry the answer and get the largest share; topics are short signposts;
 * memories are verbose and get the least. Unused budget is handed to the next
 * section rather than wasted, so a turn with no facts still gets a full memory.
 * Rules are excluded here: they are hard constraints and their own budget is
 * handled before this block is composed.
 *
 * @param {number} total
 * @param {{topics?: number, facts?: number, memories?: number, excerpts?: number}} weights
 */
export function budgetSections(total, weights = {}) {
  const budget = Math.max(0, Math.floor(Number(total) || 0));
  const w = {
    topics: Math.max(0, weights.topics ?? 1),
    facts: Math.max(0, weights.facts ?? 3),
    memories: Math.max(0, weights.memories ?? 2),
    excerpts: Math.max(0, weights.excerpts ?? 1),
  };
  const sum = w.topics + w.facts + w.memories + w.excerpts;
  if (sum === 0) return { topics: 0, facts: budget, memories: 0, excerpts: 0 };
  const caps = {};
  let used = 0;
  for (const key of Object.keys(w)) {
    caps[key] = Math.floor(budget * w[key] / sum);
    used += caps[key];
  }
  // Give the remainder to the largest section (facts by default), so rounding
  // never silently loses characters.
  const largest = Object.keys(w).sort((a, b) => w[b] - w[a])[0];
  caps[largest] += budget - used;
  return caps;
}

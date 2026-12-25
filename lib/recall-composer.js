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

/** One-line clip with a visible ellipsis, used by compact recall output. */
export function clipLine(value, max = 200) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  const cap = Math.max(8, Math.floor(Number(max) || 200));
  return text.length <= cap ? text : `${text.slice(0, cap - 1)}…`;
}

/**
 * Page a ranked list by offset. The caller keeps the full ranked list and asks
 * for one page, so a follow-up call with nextOffset returns the rest without
 * re-ranking (or without re-buying the same rows in context).
 */
export function paginate(items, { limit = 8, offset = 0 } = {}) {
  const list = Array.isArray(items) ? items : [];
  const pageSize = Math.max(1, Math.min(100, Math.floor(Number(limit) || 8)));
  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const page = list.slice(start, start + pageSize);
  const hasMore = start + page.length < list.length;
  return {
    page,
    offset: start,
    limit: pageSize,
    total: list.length,
    hasMore,
    nextOffset: hasMore ? start + page.length : null,
  };
}

/** Compact one-line description of a fact's provenance for tool output. */
export function factMeta(fact) {
  const parts = [];
  if (fact?.id) parts.push(String(fact.id));
  if (fact?.kind) parts.push(String(fact.kind));
  const confidence = Number(fact?.confidence);
  if (Number.isFinite(confidence)) parts.push(`c=${confidence.toFixed(2)}`);
  else if (fact?.confirmation) parts.push(String(fact.confirmation));
  if (fact?.workspace) parts.push('ws');
  const date = fact?.lastSeenAt ?? fact?.createdAt;
  if (date) {
    const parsed = Date.parse(String(date));
    if (Number.isFinite(parsed)) parts.push(new Date(parsed).toISOString().slice(0, 10));
  }
  const source = Array.isArray(fact?.sources) ? fact.sources[0] : null;
  if (source) {
    const short = source.length > 28 ? `${source.slice(0, 27)}…` : source;
    parts.push(/^session:/.test(short) || short === 'manual' ? short : short);
  }
  return parts.join(' · ');
}

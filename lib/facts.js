/**
 * Fact-level memory: the layer mem0 popularised and Zep sharpened.
 *
 * What digesting one session gives you is prose. What makes memory *useful*
 * later is that each reusable statement is a separate row you can supersede:
 *
 *  - mem0's write pipeline decides ADD / UPDATE / DELETE / NOOP per extracted
 *    fact instead of appending another summary — so a corrected fact replaces
 *    the wrong one rather than sitting next to it forever.
 *    https://github.com/mem0ai/mem0 (ADD/UPDATE/DELETE extraction)
 *  - Zep keeps *temporal validity*: an invalidated fact is not deleted, it gets
 *    `validUntil`, so "what did we believe in August" stays answerable.
 *    https://arxiv.org/abs/2501.13956
 *
 * This file is that model without a vector database: facts are rows in one JSON
 * ledger, similarity is token-overlap (no embedding service required), and
 * consolidation rewrites topics rather than merging free text.
 *
 * Two invariants worth stating, because breaking either is silent:
 *  1. A fact is never dropped on supersede — `validUntil` is set and the row is
 *     kept, so decay and history are recoverable.
 *  2. Deleting (user intent) is different from superseding (newer knowledge);
 *     only the explicit path removes rows.
 */

import path from 'node:path';
import fs from 'node:fs/promises';
import { paths, ensureStore } from './memory-store.js';
import { factAuthority, authorityRank } from './authority.js';
import { similarity, relevanceOf, MIN_RELEVANCE, AUTHORITY_WEIGHT } from './relevance.js';
import { queryUnits, corpusStats, statsFromIndex, scoreAgainst } from './retrieval.js';
import { normalizeWorkspace, workspaceVisible } from './safety.js';

const FACTS_VERSION = 1;

/** Kinds decide how a fact decays and how it ranks in retrieval. */
export const FACT_KINDS = ['decision', 'fact', 'preference', 'pitfall', 'procedure', 'open'];

/**
 * Half-life in days. A decision stays relevant for a long time; an open issue
 * goes stale fast, and a preference should outlive both.
 */
const HALF_LIFE_DAYS = {
  decision: 120,
  preference: 180,
  fact: 90,
  pitfall: 90,
  procedure: 90,
  open: 21,
};

export function factsFile(storeRoot) {
  return path.join(paths(storeRoot).root, 'facts.json');
}

function emptyLedger() {
  return { version: FACTS_VERSION, updatedAt: null, seq: 0, facts: [], topics: [] };
}

/**
 * Last parsed ledger, keyed by file identity.
 *
 * The ledger is 3.4 MB and 4,000+ facts on this machine, and the automatic recall
 * path reads it on every turn: measured 15 ms per read, almost all of it JSON
 * parse. The stat call that guards the cache is far cheaper.
 *
 * Read-only callers get the cache. Anything that MUTATES the ledger before
 * writing it back must pass `{ fresh: true }`: a shared object that a writer
 * prunes in place is a shared object another reader can observe half finished.
 */
let ledgerCache = null;

/**
 * The fact texts of one ledger, cached on the facts array.
 *
 * `corpusStats` keys its statistics on the array identity, so this has to hand
 * back the same array every time — rebuilding it per query would re-tokenize
 * 6,000 facts and throw the cache away, which costs more than the search.
 */
const corpusCache = new WeakMap();
function factCorpus(ledger) {
  const facts = Array.isArray(ledger?.facts) ? ledger.facts : [];
  const hit = corpusCache.get(facts);
  if (hit !== undefined) return hit;
  const texts = facts.map((fact) => String(fact.text ?? ''));
  corpusCache.set(facts, texts);
  return texts;
}

export async function readFacts(storeRoot, { fresh = false } = {}) {
  const file = factsFile(storeRoot);
  if (!fresh) {
    try {
      const stat = await fs.stat(file);
      if (ledgerCache && ledgerCache.file === file
        && ledgerCache.mtimeMs === stat.mtimeMs && ledgerCache.size === stat.size) {
        return ledgerCache.ledger;
      }
    } catch {
      /* missing file: fall through to the empty ledger below */
    }
  }
  try {
    const text = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object') return emptyLedger();
    const ledger = {
      version: FACTS_VERSION,
      updatedAt: parsed.updatedAt ?? null,
      seq: Number(parsed.seq) || 0,
      facts: Array.isArray(parsed.facts) ? parsed.facts : [],
      topics: Array.isArray(parsed.topics) ? parsed.topics : [],
    };
    if (!fresh) {
      try {
        const stat = await fs.stat(file);
        ledgerCache = { file, mtimeMs: stat.mtimeMs, size: stat.size, ledger };
      } catch {
        /* a cache miss is not an error */
      }
    }
    return ledger;
  } catch {
    return emptyLedger();
  }
}

export async function writeFacts(storeRoot, ledger) {
  await ensureStore(storeRoot);
  const file = factsFile(storeRoot);
  const next = { ...ledger, version: FACTS_VERSION, updatedAt: new Date().toISOString() };
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);
  // Drop the cache instead of refreshing it: the caller's object may still be
  // mutated further, and a cache that outlives its writer is how stale state
  // gets served to the next reader.
  ledgerCache = null;
  return next;
}

// ── similarity (moved to relevance.js) ──────────────────────────────────────

// The text metrics and the relevance floor now live in one module so that no
// layer can quietly invent its own threshold. Re-exported here because facts
// is where callers have always found them; new code should import
// `./relevance.js` directly.
export {
  tokensOf,
  similarity,
  coverage,
  relevanceOf,
  MIN_RELEVANCE,
  AUTHORITY_WEIGHT,
} from './relevance.js';

/**
 * Default threshold for "this is the same statement, said again".
 *
 * Calibrated against measured pairs: restatements land in 0.55–0.80, unrelated
 * statements in 0.00–0.05. 0.5 sits in that empty band with margin on both
 * sides — high enough not to merge two different facts, low enough to catch a
 * paraphrase that changes half the wording.
 */
export const MERGE_THRESHOLD = 0.5;

// ── temporal decay and strength ─────────────────────────────────────────────

function daysBetween(fromIso, toMs) {
  const from = Date.parse(String(fromIso ?? ''));
  if (!Number.isFinite(from)) return 0;
  return Math.max(0, (toMs - from) / 86400000);
}

/**
 * Current weight of a fact in [0, 1].
 *
 * Recency is a half-life, corroboration adds a bounded bonus (a fact learned
 * from two sessions is likelier to matter than one), and use is rewarded — a
 * fact retrieved and not contradicted gets `hits` bumps. Fully invalidated facts
 * score 0 so they cannot outrank live ones, but they stay in the ledger.
 */
export function strengthOf(fact, nowMs = Date.now()) {
  if (fact.validUntil) return 0;
  if (fact.expiresAt) {
    const expires = Date.parse(String(fact.expiresAt));
    if (Number.isFinite(expires) && expires <= nowMs) return 0;
  }
  const halfLife = HALF_LIFE_DAYS[fact.kind] ?? 90;
  const age = daysBetween(fact.lastSeenAt ?? fact.createdAt, nowMs);
  const recency = Math.pow(0.5, age / halfLife);
  const corroboration = Math.min(0.25, Math.log2(1 + (Number(fact.sources?.length) || 1)) * 0.1);
  const use = Math.min(0.2, (Number(fact.hits) || 0) * 0.02);
  return Math.min(1, recency * 0.75 + corroboration + use);
}

/** Is this row no longer live (superseded or past its expiry)? */
export function factExpired(fact, nowMs = Date.now()) {
  if (fact?.validUntil) return true;
  if (fact?.expiresAt) {
    const expires = Date.parse(String(fact.expiresAt));
    if (Number.isFinite(expires) && expires <= nowMs) return true;
  }
  return false;
}

/** Effective confidence in [0,1]; older rows without the field get a grade. */
export function confidenceOf(fact) {
  const explicit = Number(fact?.confidence);
  if (fact?.confidence !== undefined && fact?.confidence !== null && Number.isFinite(explicit)) {
    return Math.min(1, Math.max(0, explicit));
  }
  if (fact?.confirmation === 'confirmed') return 1;
  if (fact?.confirmation === 'stated') return 0.9;
  if (fact?.confirmation === 'suggested') return 0.6;
  return 0.7;
}

function normalizeExpiry(value) {
  if (value === null || value === '') return null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

function expiryFromOptions(incoming, nowMs) {
  const direct = normalizeExpiry(incoming?.expiresAt);
  if (direct !== undefined) return direct;
  const days = Number(incoming?.expiresInDays);
  if (Number.isFinite(days) && days > 0) return new Date(nowMs + days * 86400000).toISOString();
  return undefined;
}

// ── the write pipeline: ADD / UPDATE / DELETE / NOOP ────────────────────────

function normalizeText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function factId(ledger) {
  ledger.seq = (Number(ledger.seq) || 0) + 1;
  return `f${String(ledger.seq).padStart(5, '0')}`;
}

/**
 * Decide what one incoming statement does to the ledger.
 *
 * Order matters: an explicit deletion first (the user said so), then an
 * invalidation (newer contradicts older), then an update (restatement with new
 * detail), then NOOP (identical), else ADD.
 */
export function planWrite(ledger, incoming, options = {}) {
  const threshold = Number(options.threshold) > 0 ? Number(options.threshold) : MERGE_THRESHOLD;
  const text = normalizeText(incoming.text);
  if (text === '') return { op: 'NOOP', reason: 'empty' };
  const incomingWorkspace = normalizeWorkspace(incoming?.workspace);

  let best = null;
  let bestScore = 0;
  for (const fact of ledger.facts) {
    // Two explicitly different workspaces are different scopes even when the
    // wording matches; merging them would leak one project's rule into another.
    const own = normalizeWorkspace(fact.workspace);
    if (incomingWorkspace && own && own !== incomingWorkspace) continue;
    // Compare raw text so the blended (latin-Dice + CJK-char-Dice) metric is
    // used. Passing pre-tokenized Sets here silently downgrades to coarse
    // bigram Jaccard, which scored two obvious restatements 0.33 and 0.21 —
    // below any sane threshold, so nothing ever merged.
    const score = similarity(text, fact.text);
    if (score > bestScore) {
      bestScore = score;
      best = fact;
    }
  }

  // Unrelated: this is genuinely new.
  if (best === null || bestScore < threshold) {
    return { op: 'ADD', fact: null, score: bestScore };
  }

  const sameKind = (incoming.kind ?? best.kind) === best.kind;
  // Same statement, nothing new to say.
  if (bestScore >= 0.92 && sameKind) {
    return { op: 'NOOP', fact: best, score: bestScore };
  }
  return { op: 'UPDATE', fact: best, score: bestScore };
}

/**
 * Apply one incoming fact.
 *
 * `supersede` keeps the old row with `validUntil` (history stays answerable);
 * `delete` is only used when the caller explicitly asked to forget.
 */
export function applyWrite(ledger, incoming, options = {}) {
  const nowIso = options.now ? new Date(options.now).toISOString() : new Date().toISOString();
  const nowMs = options.now ?? Date.now();
  const text = normalizeText(incoming?.text);
  const source = typeof incoming?.source === 'string' ? incoming.source : null;
  const kind = FACT_KINDS.includes(incoming?.kind) ? incoming.kind : 'fact';
  const workspace = incoming?.workspace !== undefined
    ? normalizeWorkspace(incoming.workspace)
    : undefined;
  const rawConfidence = incoming?.confidence;
  const confidence = rawConfidence !== null && rawConfidence !== undefined && rawConfidence !== ''
    && Number.isFinite(Number(rawConfidence))
    ? Math.min(1, Math.max(0, Number(rawConfidence)))
    : undefined;
  const expiresAt = expiryFromOptions(incoming, nowMs);
  const observedAt = incoming?.observedAt ? (normalizeExpiry(incoming.observedAt) ?? null) : undefined;
  const trust = typeof incoming?.trust === 'string' ? incoming.trust : undefined;
  const supersedesId = typeof incoming?.supersedes === 'string' ? incoming.supersedes : '';

  // An explicit supersede bypasses similarity: the caller said which row this
  // replaces. The old row stays as history with validUntil, and a new row is
  // added so an unrelated wording is not forced through the merge path.
  if (supersedesId) {
    const target = ledger.facts.find((fact) => fact.id === supersedesId);
    const ownTarget = normalizeWorkspace(target?.workspace);
    const conflict = workspace && ownTarget && workspace !== ownTarget;
    if (target && !conflict) {
      target.validUntil = nowIso;
      target.updatedAt = nowIso;
      const created = {
        id: factId(ledger),
        text,
        kind,
        topic: typeof incoming?.topic === 'string' ? incoming.topic : (target.topic ?? null),
        createdAt: nowIso,
        updatedAt: nowIso,
        lastSeenAt: nowIso,
        validUntil: null,
        supersededBy: null,
        sources: source ? [source] : [...(target.sources ?? [])],
        hits: 1,
        tags: [...new Set([...(target.tags ?? []), ...(Array.isArray(incoming?.tags) ? incoming.tags : [])])],
        authority: incoming?.authority ?? target.authority ?? factAuthority({ ...incoming, kind }),
        confirmation: typeof incoming?.confirmation === 'string' ? incoming.confirmation : (target.confirmation ?? null),
        confidence: confidence ?? target.confidence ?? null,
        expiresAt: expiresAt !== undefined ? expiresAt : null,
        observedAt: observedAt ?? target.observedAt ?? null,
        workspace: workspace !== undefined ? workspace : (target.workspace ?? null),
        trust: trust ?? target.trust ?? null,
      };
      target.supersededBy = created.id;
      ledger.facts.push(created);
      return { op: 'UPDATE', fact: created, previous: target, plan: { op: 'UPDATE', fact: target, reason: 'explicit-supersede' } };
    }
  }

  const plan = planWrite(ledger, { ...incoming, text }, options);

  if (plan.op === 'NOOP') {
    const fact = plan.fact;
    fact.hits = (Number(fact.hits) || 0) + 1;
    fact.lastSeenAt = nowIso;
    if (source && !fact.sources.includes(source)) fact.sources.push(source);
    if (confidence !== undefined) fact.confidence = confidence;
    if (expiresAt !== undefined) fact.expiresAt = expiresAt;
    if (observedAt) fact.observedAt = observedAt;
    if (workspace !== undefined) fact.workspace = workspace;
    if (trust !== undefined) fact.trust = trust;
    // A re-observation refreshes lastSeen, which is what keeps an old fact warm.
    fact.updatedAt = nowIso;
    return { op: 'NOOP', fact, plan };
  }

  if (plan.op === 'UPDATE' && plan.fact) {
    const previous = plan.fact;
    // Identical wording (same metric as planWrite): refresh in place, do not
    // supersede, or a re-digit of the same session would invalidate its own facts.
    const unchanged = similarity(text, previous.text) >= 0.92;
    if (!unchanged) {
      // Keep the old wording: it may be the only record of what used to be true.
      previous.validUntil = nowIso;
      previous.supersededBy = factId(ledger);
    }
    const mergedSources = [...new Set([...(previous.sources ?? []), ...(source ? [source] : [])])];
    const next = {
      id: unchanged ? previous.id : previous.supersededBy,
      text: unchanged ? previous.text : text,
      kind: incoming?.kind && FACT_KINDS.includes(incoming.kind) ? incoming.kind : previous.kind,
      topic: incoming?.topic ?? previous.topic ?? null,
      createdAt: unchanged ? previous.createdAt : nowIso,
      updatedAt: nowIso,
      lastSeenAt: nowIso,
      validUntil: null,
      supersededBy: null,
      sources: mergedSources,
      hits: (Number(previous.hits) || 0) + 1,
      tags: [...new Set([...(previous.tags ?? []), ...(incoming?.tags ?? [])])],
      // Authority is carried across supersession: a user-confirmed statement keeps
      // its grade when a newer wording replaces it, so the grader never loses
      // track of where a fact came from just because it was restated.
      authority: incoming?.authority ?? previous.authority ?? factAuthority({
        ...previous,
        kind: incoming?.kind && FACT_KINDS.includes(incoming.kind) ? incoming.kind : previous.kind,
      }),
      confirmation: incoming?.confirmation ?? previous.confirmation ?? null,
      confidence: confidence ?? previous.confidence ?? null,
      expiresAt: expiresAt !== undefined ? expiresAt : (previous.expiresAt ?? null),
      observedAt: observedAt ?? previous.observedAt ?? (previous.createdAt ?? null),
      workspace: workspace !== undefined ? workspace : (previous.workspace ?? null),
      trust: trust ?? previous.trust ?? null,
    };
    if (unchanged) {
      // Nothing new: treat as a refresh in place.
      Object.assign(previous, {
        lastSeenAt: nowIso,
        updatedAt: nowIso,
        hits: next.hits,
        sources: mergedSources,
        ...(confidence !== undefined ? { confidence } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(observedAt ? { observedAt } : {}),
        ...(workspace !== undefined ? { workspace } : {}),
        ...(trust !== undefined ? { trust } : {}),
      });
      return { op: 'NOOP', fact: previous, plan };
    }
    ledger.facts.push(next);
    return { op: 'UPDATE', fact: next, previous, plan };
  }

  const created = {
    id: factId(ledger),
    text,
    kind,
    topic: typeof incoming?.topic === 'string' ? incoming.topic : null,
    createdAt: nowIso,
    updatedAt: nowIso,
    lastSeenAt: nowIso,
    validUntil: null,
    supersededBy: null,
    sources: source ? [source] : [],
    hits: 1,
    tags: Array.isArray(incoming?.tags) ? [...new Set(incoming.tags)] : [],
    // Default grade from the authority chain; explicit `authority`/`confirmation`
    // from the caller overrides it. Stored once so ranking stays deterministic.
    authority: factAuthority(incoming),
    confirmation: typeof incoming?.confirmation === 'string' ? incoming.confirmation : null,
    confidence: confidence ?? null,
    expiresAt: expiresAt ?? null,
    observedAt: observedAt ?? nowIso,
    workspace: workspace && workspace !== '' ? workspace : null,
    trust: trust ?? null,
  };
  ledger.facts.push(created);
  void nowMs;
  return { op: 'ADD', fact: created, plan };
}

/**
 * Explicit forgetting. This is the only path that removes rows: everything else
 * supersedes, so a wrong deletion cannot be quietly baked in.
 */
export function forgetFact(ledger, { id, text, now = Date.now() }) {
  const before = ledger.facts.length;
  const nowIso = new Date(now).toISOString();
  if (typeof id === 'string' && id !== '') {
    ledger.facts = ledger.facts.filter((fact) => fact.id !== id);
  } else if (typeof text === 'string' && text.trim() !== '') {
    const tokens = tokensOf(text);
    ledger.facts = ledger.facts.filter((fact) => similarity(tokens, tokensOf(fact.text)) < 0.85);
  } else {
    return { removed: 0 };
  }
  return { removed: before - ledger.facts.length, at: nowIso };
}

// ── retrieval ───────────────────────────────────────────────────────────────

/**
 * Search facts by relevance × strength.
 *
 * Deliberately not pure similarity: an exact match on a fact that has fully
 * decayed should not beat a loose match on something learned yesterday. Strength
 * is multiplicative so a dead fact can never surface.
 */
export function searchFacts(ledger, query, {
  limit = 20,
  minScore = 0.05,
  minRelevance = 0,
  includeInvalid = false,
  now = Date.now(),
  kind = null,
  excludeKinds = null,
  authorityWeight = 0,
  index = null,
  since = null,
  before = null,
  workspace = null,
  crossWorkspace = false,
  minConfidence = null,
  confirmation = null,
} = {}) {
  const needle = String(query ?? '').trim();
  const hasQuery = needle !== '';
  // Rarity is measured over this ledger. Two ways to get it: the in-memory
  // `corpusStats` (tokenizes every fact, ~110 ms on the live ledger) or the
  // persisted document frequencies (`index`, from lib/search-index.js), which
  // cost one stat call when current. Passing `index` is optional on purpose —
  // every existing caller keeps the old behaviour, and a stale or unreadable
  // index simply falls through to the in-memory path.
  const units = hasQuery ? queryUnits(needle) : null;
  // Kinds to leave out. Automatic recall passes `['open']`: an "open" row is a
  // pending task from whichever project/session produced it, and injected into
  // an unrelated turn it reads as a fact about the current work. Measured
  // 2026-12-05: a context-trimmed continuation surfaced "ACTRobot 收尾清单" and
  // "WordWorld v1.44 中断点" as the top two rows for a DSH-plugin question.
  const excluded = Array.isArray(excludeKinds) ? new Set(excludeKinds) : null;
  const sinceMs = since !== null && since !== undefined && since !== '' ? Date.parse(String(since)) : NaN;
  const beforeMs = before !== null && before !== undefined && before !== '' ? Date.parse(String(before)) : NaN;
  const stats = hasQuery
    ? (statsFromIndex(index) ?? corpusStats(factCorpus(ledger)))
    : null;
  const results = [];
  for (const fact of ledger.facts) {
    if (!includeInvalid && factExpired(fact, now)) continue;
    if (kind && fact.kind !== kind) continue;
    if (excluded && excluded.has(fact.kind)) continue;
    if (!workspaceVisible(fact, workspace, { crossWorkspace })) continue;
    if (confirmation && fact.confirmation !== confirmation) continue;
    if (minConfidence !== null && Number.isFinite(Number(minConfidence))
      && confidenceOf(fact) < Number(minConfidence)) continue;
    if (Number.isFinite(sinceMs) || Number.isFinite(beforeMs)) {
      const seen = Date.parse(String(fact.lastSeenAt ?? fact.createdAt ?? ''));
      if (!Number.isFinite(seen)) continue;
      if (Number.isFinite(sinceMs) && seen < sinceMs) continue;
      if (Number.isFinite(beforeMs) && seen > beforeMs) continue;
    }
    // Relevance is rarity-weighted retrieval (lib/retrieval.js): a sentence
    // shares function characters with everything, so the old coverage-per-bigram
    // rule returned nothing for a question and everything for a keyword. The
    // gate stays a gate — a fact that shares only glue is not a hit.
    let relevance = 1;
    if (hasQuery) {
      const scored = scoreAgainst(units, stats, fact.text);
      if (!scored.passes) continue;
      relevance = scored.score;
      // A floor on relevance, not on the blended score. `minScore` compares
      // against `relevance*0.7 + strength*0.3`, and strength sits near 0.86 for
      // anything recently seen, so a 0.40-relevance row still scored 0.55 and
      // passed the 0.05 default — which is how a WordWorld build note was
      // injected into a question about this plugin's recall. The topic and
      // excerpt tiers already gate on the calibrated MIN_RELEVANCE; this is the
      // same bar for the fact tier, opt-in so explicit searches keep their reach.
      if (relevance < minRelevance) continue;
    }
    const strength = strengthOf(fact, now);
    let score = relevance * 0.7 + strength * 0.3;
    // Optional authority boost. Defaults to 0 so existing ranking is untouched;
    // enabling it makes a user-confirmed statement outrank a model suggestion
    // that matches just as well.
    if (authorityWeight > 0) {
      score += (authorityRank(factAuthority(fact)) / 6) * authorityWeight;
    }
    if (score < minScore) continue;
    results.push({ fact, relevance, strength, score });
  }
  results.sort((a, b) => b.score - a.score);
  return results.slice(0, Math.max(1, limit));
}

/**
 * Render a retrieval result as a compact block for injection or for a tool reply.
 * Facts are grouped by topic so the reader sees one subject at a time.
 */
export function renderFacts(results, { maxChars = 3000, heading = 'Relevant memory' } = {}) {
  if (results.length === 0) return '';
  const lines = [`## ${heading}`, ''];
  let used = heading.length;
  let shown = 0;
  for (const { fact } of results) {
    const line = `- [${fact.kind}] ${fact.text}`;
    if (used + line.length > maxChars && shown > 0) break;
    lines.push(line);
    used += line.length;
    shown += 1;
  }
  if (shown < results.length) lines.push(`- …${results.length - shown} more not shown`);
  return lines.join('\n');
}

/** Ledger statistics for the panel. */
export function factStats(ledger, now = Date.now()) {
  const live = ledger.facts.filter((fact) => !factExpired(fact, now));
  const invalid = ledger.facts.length - live.length;
  const superseded = ledger.facts.filter((fact) => Boolean(fact.validUntil)).length;
  const expired = ledger.facts.filter((fact) => !fact.validUntil && factExpired(fact, now)).length;
  const byKind = {};
  for (const fact of live) byKind[fact.kind] = (byKind[fact.kind] ?? 0) + 1;
  const avgStrength = live.length === 0
    ? 0
    : live.reduce((sum, fact) => sum + strengthOf(fact, now), 0) / live.length;
  return {
    total: ledger.facts.length,
    live: live.length,
    invalidated: invalid,
    superseded,
    expired,
    byKind,
    avgStrength: Number(avgStrength.toFixed(3)),
    topics: ledger.topics.length,
    updatedAt: ledger.updatedAt,
  };
}

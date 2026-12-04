/**
 * Persisted retrieval statistics for the fact ledger.
 *
 * Why this file exists — measured on the live store (6,962 facts, 5.76 MB):
 *
 *   searchFacts, first call in a process   117.9 ms   <- the cost
 *   searchFacts, every call after that      4–13 ms
 *   readFacts, cold                         19.8 ms
 *
 * The 117.9 ms is not the query. It is `corpusStats` tokenizing all 6,962 facts
 * to learn how rare every unit is. `corpusStats` caches that on the corpus array
 * (see lib/retrieval.js), so repeated calls are free — but `facts.json` is
 * rewritten after every digest, the mtime moves, `readFacts` re-parses, the array
 * identity changes, and the statistics are discarded. A long-lived recall loop
 * therefore pays the tokenization again on the first turn after each write —
 * exactly the turn that arrives with a question waiting for it.
 *
 * So the document frequencies — not the facts, which stay in `facts.json` as the
 * single source of truth — are written to `.index/facts.idx.json` and reused
 * until `facts.json` changes. The stamp is the triple `{seq, size, mtimeMs}`:
 * size and mtime catch a rewrite, `seq` catches a same-size rewrite on a
 * filesystem too coarse to always move the mtime.
 *
 * Everything here is best-effort. A missing, corrupt, stale or unwritable index
 * returns `null`, and the caller falls back to the in-memory `corpusStats` path,
 * so a derived file can never be the reason a recall fails.
 *
 * @module search-index
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { paths } from './memory-store.js';
import { factsFile } from './facts.js';
import { queryUnits } from './retrieval.js';

export const INDEX_VERSION = 1;

const INDEX_DIR = '.index';
const INDEX_FILE = 'facts.idx.json';

export function indexPath(storeRoot) {
  return path.join(paths(storeRoot).root, INDEX_DIR, INDEX_FILE);
}

/**
 * Identity of the ledger a set of statistics was built from.
 *
 * `seq` alone is not enough (a restore can reset it), and `mtimeMs` alone is not
 * enough either (an atomic rename inside the same clock tick, or a copied file
 * whose mtime was preserved). All three must agree.
 */
export function stampOf(stat, seq) {
  return {
    seq: Number(seq) || 0,
    size: Number(stat?.size) || 0,
    mtimeMs: Number(stat?.mtimeMs) || 0,
  };
}

export function sameStamp(a, b) {
  if (!a || !b) return false;
  return Number(a.seq) === Number(b.seq)
    && Number(a.size) === Number(b.size)
    && Number(a.mtimeMs) === Number(b.mtimeMs);
}

/**
 * Tokenize every fact once and count, per unit, how many facts contain it.
 *
 * Same units and same de-duplication rule as `corpusStats` in retrieval.js:
 * a fact that says 功能 twice still counts once for 功能. The two paths must
 * agree exactly or the ranking changes when the index appears — `scripts/
 * searchindex-test.mjs` pins that equality.
 *
 * Invalidated facts (`validUntil` set) are included on purpose: `corpusStats`
 * prices rarity over the whole ledger, and excluding them here would make a
 * unit look rarer to the index path than to the fallback path.
 */
export function buildIndex(ledger, stamp) {
  const facts = Array.isArray(ledger?.facts) ? ledger.facts : [];
  const df = Object.create(null);
  for (const fact of facts) {
    const { words, chars, bigrams } = queryUnits(String(fact?.text ?? ''));
    const seen = new Set();
    for (const unit of words) seen.add(unit.key);
    for (const unit of chars) seen.add(unit.key);
    for (const unit of bigrams) seen.add(unit.key);
    for (const key of seen) df[key] = (df[key] ?? 0) + 1;
  }
  return {
    version: INDEX_VERSION,
    builtAt: new Date().toISOString(),
    stamp: stamp ?? null,
    n: facts.length,
    df,
  };
}

/** Where the last load/build/save went, for /status and logs. */
let lastEvent = null;

export function indexStatus() {
  return lastEvent ? { ...lastEvent } : null;
}

export async function loadIndex(storeRoot, stamp) {
  try {
    const text = await fs.readFile(indexPath(storeRoot), 'utf8');
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.version !== INDEX_VERSION) return null;
    if (!sameStamp(parsed.stamp, stamp)) return null;
    if (!Number.isInteger(parsed.n) || parsed.n < 0) return null;
    if (!parsed.df || typeof parsed.df !== 'object') return null;
    lastEvent = {
      at: new Date().toISOString(),
      source: 'load',
      bytes: Buffer.byteLength(text, 'utf8'),
      target: indexPath(storeRoot),
    };
    return parsed;
  } catch {
    // Missing, half-written, or not JSON: rebuild rather than fail the recall.
    return null;
  }
}

export async function saveIndex(storeRoot, index) {
  const target = indexPath(storeRoot);
  const dir = path.dirname(target);
  await fs.mkdir(dir, { recursive: true });
  // Unique tmp name: `writeFileAtomic` uses a fixed suffix, and a panel request
  // plus a background pass could otherwise collide on the same temp file.
  const tmp = `${target}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(index)}\n`, 'utf8');
  await fs.rename(tmp, target);
  const stat = await fs.stat(target);
  lastEvent = { at: new Date().toISOString(), source: 'build', bytes: stat.size, target };
  return target;
}

/**
 * Per-process cache of the loaded index, keyed by store root.
 *
 * Without this, every recall would re-read and re-parse a 1 MB file (~10 ms) to
 * save 110 ms — better, but still a tax on the hot path. The stamp check below
 * is a single `stat`, which is what the facts cache already pays.
 */
const processCache = new Map();

/** Drop the process cache (tests, and after a store is moved or rebuilt). */
export function resetIndexCache() {
  processCache.clear();
}

function cacheKey(root, stamp) {
  return `${root}\u0000${stamp.seq}\u0000${stamp.size}\u0000${stamp.mtimeMs}`;
}

/**
 * Load the index for this ledger, rebuilding it when it is missing or stale.
 *
 * @param {string} storeRoot
 * @param {object} ledger  the parsed ledger, used only when a rebuild is needed
 * @param {{ stat?: {size:number, mtimeMs:number}, force?: boolean }} [options]
 * @returns {Promise<object|null>} `null` means "use the in-memory path"
 */
export async function ensureIndex(storeRoot, ledger, { stat = null, force = false } = {}) {
  try {
    const root = paths(storeRoot).root;
    const fileStat = stat ?? await fs.stat(factsFile(storeRoot));
    const stamp = stampOf(fileStat, ledger?.seq);
    const key = cacheKey(root, stamp);
    if (!force) {
      const hit = processCache.get(root);
      if (hit && hit.key === key) return hit.index;
    }
    let index = force ? null : await loadIndex(storeRoot, stamp);
    if (index === null) {
      index = buildIndex(ledger, stamp);
      await saveIndex(storeRoot, index);
    }
    processCache.set(root, { key, index });
    return index;
  } catch {
    return null;
  }
}

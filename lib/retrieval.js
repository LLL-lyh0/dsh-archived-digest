/**
 * Query-side retrieval: what a sentence is *about*, priced by how rare each unit
 * is in this store.
 *
 * The lexical layer used to score a candidate by the share of the query's
 * bigrams it contained. That is sound for a keyword query (`门禁脚本`, 3 units)
 * and hopeless for a sentence: 「检查记忆插件功能是否正常」produces a dozen units
 * — 检查/记忆/插件/功能/正常 plus the cross-boundary 查记/忆插/件功 — and a fact
 * that answers it contains maybe three of them, so it can never clear 0.5.
 * Measured on the live ledger (6,115 facts): four sentence-style questions
 * returned **0 hits each**, which is why the recall block fell through to raw
 * transcript excerpts.
 *
 * The fix is IDF, not a lower floor: a unit that appears in most facts (功能,
 * 检查, 门/本) says almost nothing, while a rare one (碰撞, zstd) is most of the
 * signal. Same formula background as BM25 — see the BM25/RAG references in
 * `docs/` — reduced to the part this store needs: no segments, no term
 * frequencies (facts are one sentence each), just rarity-weighted coverage.
 *
 * Two views are computed and the better one wins:
 *   - **bigrams** keep precision (`技能合并` must not match `合并` alone),
 *   - **content characters** survive rephrasing (`碰撞体会穿透` vs a fact about
 *     `碰撞`), which bigrams lose to boundary effects.
 *
 * @module retrieval
 */

const CJK_RUN = /[\u3400-\u9fff]+/g;
const LATIN_WORD = /[a-z0-9_][a-z0-9_.\-/]*/g;

/** Characters that carry no topical signal on their own. */
const FUNCTION_CHARS = new Set([...'的了在是我你他她它们这那有和与及或也就都而但很更最不没要会能可将把被让使对于为以从到向里上下中间个次些每各其所因如果虽然已经还可才再又只给对什么怎样吗呢吧啊请帮一下']);

/** English glue words, same list the similarity metric drops. */
const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'than', 'that', 'this', 'these', 'those',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am', 'to', 'of', 'in', 'on', 'at', 'by',
  'for', 'with', 'from', 'into', 'onto', 'over', 'under', 'it', 'its', 'as', 'so', 'such',
  'not', 'no', 'yes', 'do', 'does', 'did', 'done', 'should', 'would', 'could', 'can', 'may',
  'might', 'must', 'each', 'every', 'any', 'all', 'some', 'more', 'most', 'other', 'also',
  'just', 'only', 'we', 'you', 'they', 'he', 'she', 'them', 'our', 'your', 'their', 'has',
  'have', 'had', 'will', 'shall', 'very', 'too', 'here', 'there', 'when', 'where', 'how',
]);

/** Units a query is made of, before rarity is known. */
export function queryUnits(text) {
  const body = String(text ?? '').toLowerCase();
  const words = [];
  for (const raw of body.match(LATIN_WORD) ?? []) {
    if (raw.length < 2 || STOPWORDS.has(raw)) continue;
    words.push({ key: `w:${raw}`, kind: 'word' });
  }
  const chars = [];
  const bigrams = [];
  for (const run of body.match(CJK_RUN) ?? []) {
    for (const ch of run) if (!FUNCTION_CHARS.has(ch)) chars.push({ key: `c:${ch}`, kind: 'char' });
    for (let i = 0; i < run.length - 1; i += 1) {
      const gram = run.slice(i, i + 2);
      if (FUNCTION_CHARS.has(gram[0]) && FUNCTION_CHARS.has(gram[1])) continue;
      bigrams.push({ key: `b:${gram}`, kind: 'bigram' });
    }
  }
  return { words, chars, bigrams };
}

/** A document's units, for building the statistics. */
function documentUnits(text) {
  return { words: queryUnits(text).words, chars: queryUnits(text).chars, bigrams: queryUnits(text).bigrams };
}

/**
 * Document frequencies over a corpus of short documents (facts, memories).
 * A WeakMap keyed on the corpus array keeps this free after the first query:
 * `readFacts` hands back the same array object every time.
 */
const statsCache = new WeakMap();

/**
 * @param {readonly string[]} documents
 * @returns {{ n: number, df: Map<string, number>, idf: Map<string, number> }}
 */
export function corpusStats(documents) {
  const hit = statsCache.get(documents);
  if (hit !== undefined) return hit;
  const df = new Map();
  for (const text of documents) {
    const { words, chars, bigrams } = documentUnits(text);
    const seen = new Set([...words, ...chars, ...bigrams].map((unit) => unit.key));
    for (const key of seen) df.set(key, (df.get(key) ?? 0) + 1);
  }
  const n = documents.length;
  const idf = new Map();
  for (const [key, count] of df) {
    // BM25's idf, smoothed: a term in every document scores ~0, a term in one
    // document scores ~ln(n). Never negative, so absence cannot reward a hit.
    idf.set(key, Math.log(1 + (n - count + 0.5) / (count + 0.5)));
  }
  const stats = { n, df, idf };
  statsCache.set(documents, stats);
  return stats;
}

function idfOf(stats, key) {
  return stats.idf.get(key) ?? Math.log(1 + (stats.n + 0.5) / 0.5);
}

/**
 * Score one document against a query.
 *
 * @param {{words: object[], chars: object[], bigrams: object[]}} units
 * @param {ReturnType<typeof corpusStats>} stats
 * @param {string} text
 * @returns {{score: number, hits: number, bigram: number, char: number, rare: number}}
 */
export function scoreAgainst(units, stats, text) {
  const body = String(text ?? '').toLowerCase();
  const has = (unit) => unit.kind === 'word'
    ? new Set(body.match(LATIN_WORD) ?? []).has(unit.key.slice(2))
    : body.includes(unit.key.slice(2));

  const weigh = (list) => {
    let total = 0;
    let matched = 0;
    let hits = 0;
    let rare = 0;
    for (const unit of list) {
      const weight = idfOf(stats, unit.key);
      total += weight;
      if (!has(unit)) continue;
      hits += 1;
      matched += weight;
      rare = Math.max(rare, weight);
    }
    return {
      coverage: total === 0 ? 0 : matched / total,
      // Unweighted share of the query's units that appear. The gate reads this
      // and the ranking reads `coverage`: on a tiny corpus every shared term can
      // have a near-zero idf, and a threshold on the weighted number would then
      // reject a fact that plainly contains the query.
      raw: list.length === 0 ? 0 : hits / list.length,
      hits,
      rare,
      total,
    };
  };

  const bigram = weigh(units.bigrams);
  const char = weigh(units.chars);
  const word = weigh(units.words);
  // Which view leads, and whether it is enough to be a hit at all.
  //
  // Bigrams are precise, so a third of them is already a match. Characters
  // survive rephrasing but a sentence shares two or three with almost any fact
  // ("紫菜蛋花汤的做法" shares 做/法), so they only count as a hit when nearly
  // all of them are there. Measured on the live ledger: without the higher
  // character bar, junk queries returned 2 and 12 rows; with it, none.
  const best = Math.max(bigram.coverage, char.coverage * 0.92, word.coverage);
  // The gate reads the *unweighted* share, so it answers "does this text contain
  // the query's units" and not "are those units rare" — rarity only decides the
  // order. Bigrams are precise (a third is already a match); characters are
  // noisy, so a long query needs nearly all of them and a four-character query
  // needs three of four.
  const passes = (units.bigrams.length > 0 && bigram.raw >= 0.5)
    || (units.chars.length > 4 && char.raw >= 0.48)
    || (units.chars.length > 0 && units.chars.length <= 4 && char.raw >= 0.75)
    || (units.words.length > 0 && word.raw >= 0.5);
  const rareShare = bigram.total + char.total === 0
    ? 0
    : Math.max(bigram.rare, char.rare, word.rare) / Math.max(idfOf(stats, 'c:的'), 1);
  return {
    score: Math.min(1, best * 0.85 + Math.min(1, rareShare) * 0.15),
    passes,
    hits: bigram.hits + char.hits + word.hits,
    bigram: bigram.coverage,
    char: char.coverage,
    rare: rareShare,
  };
}

/**
 * The same `{n, df, idf}` shape as `corpusStats`, rebuilt from a persisted index
 * (`lib/search-index.js`).
 *
 * Why it exists: tokenizing every fact to price rarity costs ~110 ms on the live
 * ledger, and the ledger is rewritten after each digest, so that cost came back
 * on the first query after every write. The document frequencies are already in
 * the index file; this turns them back into the structure `scoreAgainst` reads.
 *
 * The idf formula is deliberately the same expression as `corpusStats` above —
 * two copies of it would be one copy too many, and the first clue that they had
 * drifted would be a ranking that changes when the index appears.
 *
 * Cached on the index object: an index is immutable once built.
 */
const indexStatsCache = new WeakMap();

/**
 * The idf table, computed on first use instead of up front.
 *
 * The live store has 50,884 distinct units. Materialising them into a Map cost
 * ~25 ms — more than the query the index was supposed to speed up, and it paid
 * that on the first query of every process. A query touches a few dozen units, so
 * price those and cache them; the rest are never looked at.
 */
class LazyIdf {
  constructor(n, df) {
    this.n = n;
    this.df = df;
    this.cache = new Map();
  }

  get(key) {
    const hit = this.cache.get(key);
    if (hit !== undefined) return hit;
    // Unit keys always carry a `w:` / `c:` / `b:` prefix, so a plain-object
    // lookup cannot collide with Object.prototype members.
    const raw = this.df[key];
    if (raw === undefined) return undefined;
    const count = Number(raw);
    if (!Number.isFinite(count) || count <= 0) return undefined;
    const value = Math.log(1 + (this.n - count + 0.5) / (count + 0.5));
    this.cache.set(key, value);
    return value;
  }
}

export function statsFromIndex(index) {
  if (!index || typeof index !== 'object' || !index.df || typeof index.df !== 'object') return null;
  const hit = indexStatsCache.get(index);
  if (hit !== undefined) return hit;
  const n = Number(index.n) || 0;
  // `df` stays the parsed object: nothing in the scoring path iterates it, and
  // copying it into a Map was the whole 25 ms.
  const stats = { n, df: index.df, idf: new LazyIdf(n, index.df) };
  indexStatsCache.set(index, stats);
  return stats;
}

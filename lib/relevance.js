/**
 * Text similarity and query relevance: one place that decides "is this about
 * the same thing", for every layer that has to answer that question.
 *
 * This used to live in `facts.js` with three separate floors in three files —
 * `MIN_RELEVANCE = 0.5` for facts, `MIN_MEMORY_RELEVANCE = 0.35` for memories,
 * `TOPIC_MIN_RELEVANCE = 0.5` for topics — each calibrated by hand against the
 * live store. Two things were wrong with that arrangement:
 *
 *  1. Three numbers that all mean "relevance floor" drift independently, and
 *     the loosest one silently becomes the real policy.
 *  2. The floors were measured, but nobody could re-measure them without
 *     reading three files to find out what "relevance" even meant per layer.
 *
 * Measured on the live store (94 memories, 10 queries spanning real topics and
 * deliberate nonsense), a single floor of 0.5 changes **nothing** on the memory
 * tier: every query keeps exactly the hits it had at 0.35. The looser number
 * was never doing work — it was just a second opinion about the same scale.
 *
 * Re-measure with `node scripts/relevancecalibrate.mjs` after touching anything
 * here; a floor that is not measured is a floor someone guessed.
 */

const LATIN_WORD = /[a-z0-9_][a-z0-9_.\-/]*/g;
const CJK_RUN = /[\u3400-\u9fff]+/g;

/**
 * Function words that carry no topical signal. Without removing them a
 * restatement scores low purely because English glue words differ
 * ("the panel **reads** … **at** call time" vs "panel **should** read … **on
 * each** use"). Deliberately short: over-removal destroys the sentence.
 */
const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'than', 'that', 'this', 'these', 'those',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am',
  'to', 'of', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'into', 'onto', 'over', 'under',
  'it', 'its', 'as', 'so', 'such', 'not', 'no', 'yes',
  'do', 'does', 'did', 'done', 'should', 'would', 'could', 'can', 'may', 'might', 'must',
  'each', 'every', 'any', 'all', 'some', 'more', 'most', 'other', 'also', 'just', 'only',
  'we', 'you', 'they', 'he', 'she', 'them', 'our', 'your', 'their',
  'has', 'have', 'had', 'will', 'shall', 'very', 'too', 'here', 'there', 'when', 'where', 'how',
]);

/**
 * Conservative suffix folding: plurals and the -ed/-ing forms that differ only by
 * inflection. Deliberately not a Porter stemmer — an aggressive stemmer merges
 * `decide`/`decision` (good) but also `port`/`portal` (bad), and a wrong merge
 * here silently loses a fact.
 */
function foldLatin(word) {
  if (word.length <= 3) return word;
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith('ses') || word.endsWith('xes') || word.endsWith('ches') || word.endsWith('shes')) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us')) return word.slice(0, -1);
  if (word.endsWith('ing') && word.length > 5) return word.slice(0, -3);
  if (word.endsWith('ed') && word.length > 4) return word.slice(0, -2);
  return word;
}

function latinTokensOf(text) {
  const out = new Set();
  for (const raw of String(text).toLowerCase().match(LATIN_WORD) ?? []) {
    if (raw.length < 2 || STOPWORDS.has(raw)) continue;
    out.add(foldLatin(raw));
  }
  return out;
}

/**
 * CJK **characters**, not bigrams.
 *
 * Bigrams looked reasonable and broke restatements: 「日志要先按」and「日志需要按」
 * share only the bigram 日志 because every later boundary shifts, so similarity
 * came out 0.33 for two sentences a human calls identical. A character set has no
 * such failure mode (0.84 for the same pair), and for short technical statements
 * the character is already the semantic unit.
 */
function cjkCharsOf(text) {
  const out = new Set();
  for (const run of String(text).match(CJK_RUN) ?? []) {
    for (const ch of run) out.add(ch);
  }
  return out;
}

/**
 * Coarse tokens used for *clustering* (topic grouping), where order sensitivity
 * helps a little: latin words plus CJK bigrams.
 */
export function tokensOf(text) {
  const out = new Set(latinTokensOf(text));
  for (const run of String(text).match(CJK_RUN) ?? []) {
    for (let i = 0; i < run.length - 1; i += 1) out.add(run.slice(i, i + 2));
    if (run.length === 1) out.add(run);
  }
  return out;
}

function dice(left, right) {
  if (left.size === 0 && right.size === 0) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return (2 * shared) / (left.size + right.size);
}

function jaccard(left, right) {
  if (left.size === 0 && right.size === 0) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/**
 * Similarity in [0, 1].
 *
 * Raw text goes through a blend: latin-word Dice (weighted up, since one word
 * carries more than one CJK character) plus CJK-character Dice. Two pre-tokenized
 * Sets get plain Jaccard — that is the clustering path, where coarse grouping is
 * the point.
 */
export function similarity(a, b) {
  if (a instanceof Set || b instanceof Set) {
    return jaccard(a instanceof Set ? a : tokensOf(a), b instanceof Set ? b : tokensOf(b));
  }
  const textA = String(a ?? '');
  const textB = String(b ?? '');
  if (textA === '' || textB === '') return 0;
  const latinA = latinTokensOf(textA);
  const latinB = latinTokensOf(textB);
  const cjkA = cjkCharsOf(textA);
  const cjkB = cjkCharsOf(textB);
  let weighted = 0;
  let weight = 0;
  if (latinA.size > 0 || latinB.size > 0) {
    weighted += dice(latinA, latinB) * 1.4;
    weight += 1.4;
  }
  if (cjkA.size > 0 || cjkB.size > 0) {
    weighted += dice(cjkA, cjkB);
    weight += 1;
  }
  return weight === 0 ? 0 : weighted / weight;
}

/**
 * How much of a *query* is present in a candidate, in [0, 1].
 *
 * `similarity` is symmetric, which is right for "are these two statements the
 * same" and wrong for "does this text answer my question": Dice divides by both
 * sizes, so a two-character query against a sixty-character fact caps out at
 * 2*2/(2+60) = 0.06 and can never clear MIN_RELEVANCE. Measured on the live
 * ledger, `合并` reached 2 facts that way, and only by accident — the top hit was
 * a C# listener line that happened to share characters.
 *
 * So queries get their own metric: the share of the query's bigrams (and latin
 * words) that appear anywhere in the candidate. Deliberately asymmetric — a long
 * fact is not penalised for being long. Bigrams, not single characters, because
 * 「技能合并」and a fact about `BDShipManager` both contain 合并 but only one of
 * them is about skills.
 */
export function coverage(query, text) {
  const needle = String(query ?? '').trim().toLowerCase();
  const body = String(text ?? '').toLowerCase();
  if (needle === '' || body === '') return 0;
  let units = 0;
  let hits = 0;

  const queryBigrams = new Set();
  for (const run of needle.match(CJK_RUN) ?? []) {
    for (let i = 0; i < run.length - 1; i += 1) queryBigrams.add(run.slice(i, i + 2));
    if (run.length === 1) queryBigrams.add(run);
  }
  if (queryBigrams.size > 0) {
    const bodyBigrams = new Set();
    const bodyChars = new Set();
    for (const run of body.match(CJK_RUN) ?? []) {
      for (let i = 0; i < run.length - 1; i += 1) bodyBigrams.add(run.slice(i, i + 2));
      if (run.length === 1) bodyBigrams.add(run);
      for (const ch of run) bodyChars.add(ch);
    }
    units += queryBigrams.size;
    // A one-character query produces a one-character unit, but a body run of
    // two or more characters only ever emits 2-grams — so `{"帧"}` and
    // `{"帧校","校验"}` never intersect and a single character scored 0.000
    // even when the body was literally about it. Measured on the live ledger:
    // 禁 appears in 44 live facts and returned 0 of them. Single-character
    // units are checked against the body's character set instead.
    for (const gram of queryBigrams) {
      if (gram.length === 1 ? bodyChars.has(gram) : bodyBigrams.has(gram)) hits += 1;
    }
  }

  // Single letters match nearly everything, so latin needs three characters.
  const queryWords = new Set((needle.match(LATIN_WORD) ?? []).filter((word) => word.length >= 3));
  if (queryWords.size > 0) {
    const bodyWords = new Set(body.match(LATIN_WORD) ?? []);
    units += queryWords.size;
    for (const word of queryWords) if (bodyWords.has(word)) hits += 1;
  }

  return units === 0 ? 0 : hits / units;
}

/**
 * The single relevance score for "does `text` answer `query`".
 *
 * Asymmetric coverage only. It used to be `max(coverage, similarity)` on the
 * theory that a close paraphrase which shares no wording still deserves a hit,
 * and that turned the recall block into noise. Measured on the live ledger
 * (6,115 live facts, four real prompts from the session that complained about
 * it), the symmetric term let **2 rows per query** through at 0.62 while their
 * coverage was **0.02** — rows about a Unity axis-sign bug matched a prompt
 * about memory recall, because CJK character Dice counts 的/是/不/在 as
 * evidence. Dropping the symmetric term took junk hits to **0/4 queries** and
 * changed the rank of every on-topic hit **not at all** (`zstd 多帧解码 校验`
 * rank 1, `门禁脚本` rank 1, `路由重试 退避` rank 2, before and after).
 * Re-run with `node scripts/_relevance-eval.mjs` against a live store.
 *
 * `similarity` is still the right metric for "are these two statements the
 * same" — merge decisions, duplicate skills, rule dedupe. It is the wrong
 * metric for "does this answer my question": that is coverage's job, and only
 * coverage's.
 *
 * Every retrieval layer calls this: fact search, recall's fact/memory/topic
 * tiers, the panel's memory list, and topic lookup. They used to each pick
 * their own combination, which is how one layer ended up ranking by
 * `hits / size`.
 */
export function relevanceOf(query, text) {
  const needle = String(query ?? '').trim();
  if (needle === '') return 1;
  return coverage(needle, text);
}

// ── relevance floors ────────────────────────────────────────────────────────

/**
 * The one relevance floor, shared by every retrieval layer.
 *
 * Below this, a row is not about what was asked; including it is how a memory
 * search degenerates into "return everything, newest first".
 *
 * Calibrated against `coverage`, not `similarity`: on the live ledger, real
 * queries (`zstd frame`, `交接文档`, `碰撞几何`, `门禁脚本`) top out at 1.00 while
 * queries about nothing in the store (`紫菜蛋花汤`, `量子引力波`) top out at 0.12.
 * 0.5 sits in that gap: a three-bigram query still passes on two of three
 * bigrams, so a paraphrase is not required to repeat every word, but sharing a
 * single common bigram is no longer enough.
 *
 * Measured on the memory tier, 0.35 and 0.5 returned identical hit counts for
 * all ten calibration queries — which is why there is one floor now, not three.
 */
export const MIN_RELEVANCE = 0.5;

/**
 * Weight for a statement whose *source authority* is higher than its rival's.
 *
 * Applied as `score += (rank / 6) * authorityWeight` in fact search and as a
 * tiebreak in recall, so a user-confirmed statement outranks a model suggestion
 * that matches just as well. Zero by default: ranking without authority is the
 * documented behaviour, and turning it on must be a caller's explicit choice.
 */
export const AUTHORITY_WEIGHT = 2;

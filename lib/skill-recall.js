/**
 * Semantic skill recall: one query in, a small ranked list of skills out.
 *
 * Why this exists rather than reusing `catalogueContext`
 * (`lib/distill.js:83`):
 *
 *  1. `catalogueContext` unconditionally takes the top N and is fed by a
 *     *transcript*. Here the query is a user's sentence, which is a different
 *     shape of text, and an unconditional top-N is actively harmful: measured on
 *     the live 688-skill store (2026-12-05), an unrelated prompt still yields ten
 *     "matches" whose best score is 0.13–0.20. Injecting those would recreate
 *     the very token bill this replaced, with none of the value.
 *  2. The corpus must be the **union** of the live registry and this plugin's
 *     store. The store alone cannot see bundled/plugin skills — `blender-modeling`,
 *     `github-manager`, `dsh-doc`, `office`, `lemonclaw` are all absent from it —
 *     while the registry alone cannot see the ~658 skills whose mirrors were
 *     withdrawn to save tokens. Either source by itself leaves a blind spot.
 *
 * The scoring metric is `relevanceOf` (asymmetric coverage), never `similarity`:
 * `lib/relevance.js:204-233` records what happened the last time the symmetric
 * term was allowed into a retrieval path.
 *
 * Measured on the live store (2026-12-05, 688 skills, description + whenToUse):
 *  - a full scoring pass over the store costs ~4.5 ms, so this is affordable per
 *    turn;
 *  - a query built from a skill's own wording recalls it at rank 1 in 99% of
 *    cases and inside the top 10 in 100%, so the ranking itself is sound;
 *  - but a realistic spoken sentence scores only 0.13–0.43 for its best match,
 *    while a 2-character query like 「继续」 scores 1.00 for dozens of unrelated
 *    skills. Hence a fixed top-N is wrong at both ends: the floor and the
 *    minimum query length carry the correctness, not the ranker.
 */

import { relevanceOf } from './relevance.js';

const CJK_RUN = /[\u3400-\u9fff]+/g;
const LATIN_WORD = /[a-z0-9_][a-z0-9_.\-/]*/g;

/** The CJK characters of a text, as a set. */
function cjkCharsOf(text) {
  const out = new Set();
  for (const run of String(text ?? '').toLowerCase().match(CJK_RUN) ?? []) {
    for (const ch of run) out.add(ch);
  }
  return out;
}

/** Latin words of a text, two characters and up (one letter matches everything). */
function latinWordsOf(text) {
  const out = new Set();
  for (const word of String(text ?? '').toLowerCase().match(LATIN_WORD) ?? []) {
    if (word.length >= 2) out.add(word);
  }
  return out;
}

/**
 * Loose coverage: how much of the query's CJK *characters* and latin *words*
 * appear anywhere in the candidate.
 *
 * `coverage` (`lib/relevance.js:161`) scores CJK by bigram, which is right for a
 * keyword query and wrong for a sentence: a user writes 「网格旋转坐标占格」with no
 * spaces, so the bigrams cross word boundaries (格旋, 转坐, 标占) and almost none
 * of them occur in a description that says 「网格化工程…旋转…占格」. Measured on the
 * live 688-skill store (2026-12-05): the same request scored **0.22** as a
 * natural sentence and **0.60** once spaces were inserted by hand. A user will
 * never insert them, so the spaced-query score was measuring a fiction.
 *
 * Characters are the right unit at this granularity, exactly as `lib/relevance.js:
 * 69-84` argues for restatements. Measured with this metric on the same store:
 * the natural sentence recovers to **0.68–0.79** while off-topic prompts stay at
 * **0.18–0.50**.
 *
 * This is a *recall* signal layered on top of `coverage`, never a replacement for
 * it: `coverage` still decides the score whenever it is higher (it is the more
 * precise of the two on spaced or technical queries), and the floor decides what
 * survives. Both numbers come from the same corpus, so neither can drift alone.
 */
export function looseCoverage(query, text) {
  const qc = cjkCharsOf(query);
  const qw = latinWordsOf(query);
  if (qc.size === 0 && qw.size === 0) return 0;
  const tc = cjkCharsOf(text);
  const tw = latinWordsOf(text);
  let hit = 0;
  let total = 0;
  for (const ch of qc) { total += 1; if (tc.has(ch)) hit += 1; }
  for (const word of qw) { total += 1; if (tw.has(word)) hit += 1; }
  return total === 0 ? 0 : hit / total;
}

/**
 * The one score a skill candidate gets.
 *
 * The maximum of the precise and the loose metric, because they fail in opposite
 * directions: bigrams shine on 「Unity 网格 旋转」and collapse on the unspaced
 * sentence, while characters do the reverse. Taking the higher of the two means
 * neither kind of query has to be written the way the implementation prefers.
 */
export function skillScore(query, text) {
  return Math.max(relevanceOf(query, text), looseCoverage(query, text));
}

/**
 * Queries shorter than this are not a topic.
 *
 * 「继续」「执行」are the most common inputs in a session and they score 1.00
 * against dozens of unrelated skills, because coverage divides by the query's
 * own unit count and a two-character query has exactly one bigram. Measured on
 * the live store: 「修」 matches 166 skills at full score, 「对」 matches 186.
 * The same reasoning that kept the old memory auto-recall (now removed) from
 * firing on 「继续」: a length gate, not a score gate, is what stops a short
 * command from matching everything.
 */
export const RECALL_MIN_QUERY_CHARS = 6;

/**
 * Below this a skill is not about what was asked.
 *
 * Calibrated against `skillScore`, not against `coverage` alone. On the live
 * 688-skill store (2026-12-05), natural-language on-topic prompts score
 * 0.50–0.79 and off-topic ones 0.18–0.50, so 0.5 sits in the overlap: it keeps
 * the prompts that are really about the skill and rejects the filler tail.
 *
 * Deliberately *at* 0.5 rather than above it, because the two failure modes are
 * not symmetric. A missed recall costs one `skill_recall` call; an injected
 * wrong skill is paid for on every turn and teaches the model to ignore the
 * block. Where a row lands exactly on 0.5 the tie goes to silence on the next
 * step, not to a longer prompt.
 */
export const RECALL_FLOOR = 0.5;

/** Hard cap on how many skills one recall may return. */
export const RECALL_MAX = 5;

/**
 * Chinese filler that carries no topical signal in a *request*.
 *
 * Short on purpose. This is not a stopword list for text similarity — it exists
 * because a spoken request wraps its subject in words the description never
 * repeats, and coverage(%) divides by the query's own units, so every filler
 * bigram silently shrinks the score. Measured effect on the live store: a
 * spoken prompt about a button rose 0.23 → 0.43 once the filler was dropped,
 * and one about a Tauri build 0.29 → 0.40.
 *
 * `的`, `了` and similar single characters matter far more here than in English,
 * because a one-character CJK unit is matched against a body's character set.
 */
const FILLER = [
  '帮我', '帮忙', '看看', '看一下', '这个', '那个', '一下', '怎么', '怎么办', '怎么回事',
  '为什么', '是不是', '有没有', '能不能', '可以', '应该', '到底', '一直', '还是', '然后',
  '现在', '这里', '那里', '什么', '一些', '有点', '感觉', '问题', '情况', '需要', '想要',
  '我想', '知道', '请问', '谢谢', '好的', '麻烦', '帮忙看看',
];

/** Filler, longest first, so 「帮忙看看」 is removed before 「帮忙」. */
const FILLER_BY_LENGTH = [...FILLER].sort((a, b) => b.length - a.length);

/**
 * The request with spoken filler removed.
 *
 * Only used to build the scoring key. The `query` itself is never rewritten in
 * anything returned to a caller, so a panel can still show what was asked.
 */
export function recallQuery(query) {
  let out = String(query ?? '');
  for (const word of FILLER_BY_LENGTH) out = out.split(word).join(' ');
  out = out.replace(/\s+/g, ' ').trim();
  // Never strip a query into nothing: fall back to the original text, which the
  // floor and the length gate will then judge on their own terms.
  return out === '' ? String(query ?? '').trim() : out;
}

/**
 * Whether a query is worth a recall at all.
 *
 * Judged on the *original* length, not the stripped one: 「帮我看看这个」 is long
 * and still carries no topic, and letting it through only to score 0 everywhere
 * is a wasted full-corpus pass.
 */
export function shouldRecallSkills(query, { minChars = RECALL_MIN_QUERY_CHARS } = {}) {
  return String(query ?? '').trim().length >= minChars;
}

/** The text a candidate is scored on: what it does, and when to reach for it. */
export function candidateText(candidate) {
  return [candidate?.description, candidate?.whenToUse].filter(Boolean).join(' ');
}

/**
 * Rank candidates against one query. Pure: same inputs, same output.
 *
 * Rows below `floor` are dropped rather than padded, and the result is capped at
 * `max`. An empty result is a legitimate answer — "nothing in the catalogue is
 * about this" — and the caller must be able to say nothing instead of injecting
 * the least-bad five.
 */
export function rankSkillCandidates(candidates, query, {
  floor = RECALL_FLOOR,
  max = RECALL_MAX,
} = {}) {
  const needle = recallQuery(query);
  if (String(needle).trim() === '') return [];
  const rows = [];
  for (const candidate of candidates ?? []) {
    const name = String(candidate?.name ?? '').trim();
    if (name === '') continue;
    const text = candidateText(candidate);
    if (text.trim() === '') continue;
    const score = skillScore(needle, text);
    if (!(score >= floor)) continue;
    rows.push({ name, score, source: candidate.source ?? 'store', description: String(candidate.description ?? ''), whenToUse: String(candidate.whenToUse ?? '') });
  }
  rows.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return rows.slice(0, Math.max(0, max));
}

/**
 * Merge the live registry's skills with this plugin's store entries.
 *
 * Registry first, so a skill that `skill` can actually load wins the name and
 * carries `source: 'registry'`; a store-only row (a withdrawn mirror) fills the
 * gap and is marked `source: 'store'`, which tells the caller it may need the
 * store's own text instead of the `skill` tool. Both sides are deduplicated by
 * name, and an empty description on one side never erases a non-empty one on the
 * other.
 */
export function mergeSkillCandidates(registrySkills = [], storeEntries = {}) {
  const byName = new Map();
  for (const skill of registrySkills) {
    const name = String(skill?.name ?? '').trim();
    if (name === '') continue;
    byName.set(name, {
      name,
      description: String(skill.description ?? ''),
      whenToUse: String(skill.whenToUse ?? ''),
      source: 'registry',
    });
  }
  for (const [slug, entry] of Object.entries(storeEntries ?? {})) {
    const name = String(slug ?? '').trim();
    if (name === '' || byName.has(name)) continue;
    if (!entry || typeof entry !== 'object') continue;
    byName.set(name, {
      name,
      description: String(entry.description ?? ''),
      whenToUse: String(entry.whenToUse ?? ''),
      source: 'store',
    });
  }
  return [...byName.values()];
}

/**
 * One line per recalled skill, for injection or for a tool result.
 *
 * Kept short deliberately: the whole point of the rebuild is that a skill costs
 * a *name and a sentence* until something actually loads it.
 */
export function renderSkillRecall(rows, { descriptionChars = 160 } = {}) {
  return (rows ?? []).map((row) => {
    const description = String(row.description ?? '').replace(/\s+/g, ' ').trim();
    const clipped = description.length > descriptionChars
      ? `${description.slice(0, descriptionChars - 1)}…`
      : description;
    const where = row.source === 'store' ? ' (库内存档)' : '';
    return `- \`${row.name}\`${where}: ${clipped}`;
  });
}

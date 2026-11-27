/**
 * Deciding whether two distilled skills teach the same lesson.
 *
 * The catalog only works if it stays small: every skill's name + description is
 * injected into *every* prompt, forever. Measured on a real store, 149 skills cost
 * ~3,600 tokens per turn whether or not one of them is relevant, and 146 of those
 * 149 came from a single session each — the catalog grows by one entry per useful
 * conversation and nothing ever folds them back together.
 *
 * The first detector compared only `slug + description + title`. That is the wrong
 * signal, and the store proves it: `resume-dsh-handover-session` and
 * `resume-dsh-session-handoff` walk through the same handover workflow step for
 * step, yet score 0.072 on their headings, because the headings were written by a
 * model paraphrasing two different conversations. Meanwhile two *different* lessons
 * that happen to share vocabulary score high.
 *
 * So this module compares what the skills actually instruct:
 *
 *  - **body** — whenToUse + steps + pitfalls + verification, i.e. the lesson itself.
 *  - **coverage** — how well each skill's steps explain the *other* skill's steps.
 *    Reworded-but-identical procedures score high; a narrow skill that merely
 *    overlaps a broad one scores low, because coverage is two-way and takes the
 *    minimum. This is what separates "same lesson, different words" from
 *    "related topic, different lesson".
 *
 * Both are measured, never guessed, and every threshold below was calibrated by
 * printing the real pairs with their texts (`scripts/skillcalibrate.mjs`).
 */

import { similarity } from './relevance.js';

/**
 * Report a pair at or above this as "the same lesson, probably".
 *
 * Measured on the real 526-skill catalog (2026-11-27): 0.45 surfaces 127 pairs
 * forming 34 clusters over 100 skills. Spot-checked, the multi-member clusters are
 * genuine duplicate families — the `delegated-review-*` family that all teach one
 * "tools missing, report skipped" lesson, the git-commit heredoc skills, the
 * Unity list-refresh diagnoses — and the store holds 0 pairs that share only a
 * heading, because headings are no longer part of the score.
 */
export const SKILL_DUPLICATE_THRESHOLD = 0.45;

/**
 * Merge a pair at or above this without asking.
 *
 * **Deliberately above the report threshold**, for the same reason
 * `FACT_DEDUPE_THRESHOLD` sits above `MERGE_THRESHOLD`: a false merge destroys a
 * distinct lesson, and the cost of a false *non*-merge is one extra catalog entry.
 *
 * The number is measured, and the measurement is why this is not 0.62 any more.
 * On the real catalog (526 skills, 2026-11-27) every skill's nearest neighbour was
 * scored: the **highest similar score anywhere in the store is 0.612**, and exactly
 * zero skills reach 0.62. The old threshold therefore sat above the store's entire
 * range — the automatic merge could never fire, on any catalog, and the "automatic
 * folding" feature was inert from the day it shipped.
 *
 * At 0.55 the same matrix yields 16 pairs forming 7 clusters over 21 skills, and the
 * largest of them is the one this was built for: eight `delegated-review-*` skills
 * that all say "when the mnemon tools are not bound, report skipped instead of
 * pretending to write". That is one lesson, not eight.
 */
export const SKILL_AUTO_MERGE_THRESHOLD = 0.55;

/**
 * The lesson: what the skill claims to solve, and everything it instructs.
 *
 * The description belongs here — it is the one-line statement of the problem
 * ("avoid corrupting Chinese commit messages through a heredoc"), which is exactly
 * the claim a duplicate restates. What stays out is the *naming*: slug and title.
 * Those are what a model rewrites most freely, and comparing them is what made the
 * old detector miss two skills that walk the identical handover procedure.
 */
export function skillBody(entry) {
  if (!entry || typeof entry !== 'object') return '';
  return [
    entry.description ?? '',
    entry.whenToUse ?? '',
    ...(Array.isArray(entry.steps) ? entry.steps : []),
    ...(Array.isArray(entry.pitfalls) ? entry.pitfalls : []),
    ...(Array.isArray(entry.verification) ? entry.verification : []),
  ].join(' ');
}

/** The heading: what the catalog shows, and what the old detector compared. */
export function skillHead(entry) {
  if (!entry || typeof entry !== 'object') return '';
  return `${entry.slug ?? ''} ${entry.description ?? ''} ${entry.title ?? ''}`;
}

/**
 * How well the steps of `a` explain the steps of `b`, and vice versa; the weaker
 * direction wins.
 *
 * Taking the minimum is the whole point. A one-way maximum would call
 * `diagnose-godot-probe-false-green` (which mentions probe scripts) a duplicate of
 * `probe-section-registry` (a whole probe discipline), because every step of the
 * narrower skill appears in the broader one. They are not the same lesson; one is
 * a special case of the other.
 */
export function stepCoverage(a, b) {
  const sa = Array.isArray(a?.steps) ? a.steps.filter((s) => String(s).trim() !== '') : [];
  const sb = Array.isArray(b?.steps) ? b.steps.filter((s) => String(s).trim() !== '') : [];
  if (sa.length === 0 || sb.length === 0) return 0;
  const oneWay = (from, to) =>
    from.reduce((sum, step) => sum + Math.max(...to.map((other) => similarity(step, other))), 0) / from.length;
  return Math.min(oneWay(sa, sb), oneWay(sb, sa));
}

/**
 * One number for "do these two teach the same thing".
 *
 * `body` is the broader signal (it also sees pitfalls and the "when to use"
 * condition); `coverage` is the sharper one but is blind when either skill
 * recorded no steps. Take the stronger of the two, and scale coverage slightly
 * down so a coincidental step overlap alone cannot outrank a real body match.
 */
export function skillSimilarity(a, b) {
  const body = similarity(skillBody(a), skillBody(b));
  const coverage = stepCoverage(a, b) * 0.95;
  return Math.max(body, coverage);
}

/**
 * Group near-duplicate skills and pick one survivor per group.
 *
 * Pairs are turned into clusters with union-find rather than merged one pair at a
 * time, because chained duplicates make pairwise merging order-dependent: with
 * A≈B≈C, merging B into A first leaves C pointing at a skill that no longer exists,
 * and merging C into B first leaves A orphaned while B is gone. Both outcomes are
 * wrong, and which one you get depends on the sort order.
 *
 * The survivor of a cluster is the skill with the most accumulated detail, then the
 * most sources (a lesson corroborated by more sessions is the better home), then
 * the slug — the last key only to keep the choice deterministic.
 */
export function findSkillDuplicates(skillIndex, {
  threshold = SKILL_DUPLICATE_THRESHOLD,
  autoMergeThreshold = SKILL_AUTO_MERGE_THRESHOLD,
} = {}) {
  const list = Object.entries(skillIndex?.entries ?? {}).map(([slug, entry]) => ({ slug, ...entry }));
  const parent = new Map(list.map((entry) => [entry.slug, entry.slug]));
  const find = (slug) => {
    let root = slug;
    while (parent.get(root) !== root) root = parent.get(root);
    let walk = slug;
    while (parent.get(walk) !== root) { const next = parent.get(walk); parent.set(walk, root); walk = next; }
    return root;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    // Attach the lexicographically larger root under the smaller one so the tree
    // shape, and therefore every downstream tie-break, is input-order independent.
    if (ra === rb) return;
    if (ra < rb) parent.set(rb, ra); else parent.set(ra, rb);
  };

  const weightOf = (entry) =>
    (entry.steps?.length ?? 0) + (entry.pitfalls?.length ?? 0) + (entry.verification?.length ?? 0);
  // Which of a pair is the better home. Shared by the pair records and the cluster
  // survivors so a pair never points at a skill the cluster would have dropped:
  // most detail, then most corroborating sessions, then slug for determinism.
  const survivorOf = (x, y) => {
    const rank = (entry) => [weightOf(entry), entry.sources?.length ?? 0];
    const [wx, sx] = rank(x);
    const [wy, sy] = rank(y);
    const xWins = wx !== wy ? wx > wy : sx !== sy ? sx > sy : String(x.slug) < String(y.slug);
    return xWins ? { keep: x.slug, drop: y.slug } : { keep: y.slug, drop: x.slug };
  };

  const pairs = [];
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      const score = skillSimilarity(list[i], list[j]);
      if (score < threshold) continue;
      pairs.push({
        score: Number(score.toFixed(3)),
        ...survivorOf(list[i], list[j]),
        mergeable: score >= autoMergeThreshold,
      });
      if (score >= autoMergeThreshold) union(list[i].slug, list[j].slug);
    }
  }

  const byslug = new Map(list.map((entry) => [entry.slug, entry]));
  const clusters = new Map();
  for (const pair of pairs) {
    if (!pair.mergeable) continue;
    const root = find(pair.keep);
    if (!clusters.has(root)) clusters.set(root, new Set());
    clusters.get(root).add(pair.keep);
    clusters.get(root).add(pair.drop);
  }

  const merges = [];
  for (const members of clusters.values()) {
    const ordered = [...members]
      .map((slug) => byslug.get(slug))
      .filter(Boolean)
      .sort((x, y) => {
        const w = weightOf(y) - weightOf(x);
        if (w !== 0) return w;
        const s = (y.sources?.length ?? 0) - (x.sources?.length ?? 0);
        if (s !== 0) return s;
        return String(x.slug).localeCompare(String(y.slug));
      });
    if (ordered.length < 2) continue;
    const [keep, ...drop] = ordered;
    const best = Math.max(...pairs
      .filter((pair) => members.has(pair.keep) && members.has(pair.drop))
      .map((pair) => pair.score));
    merges.push({ keep: keep.slug, drop: drop.map((entry) => entry.slug), score: best, members: ordered.map((e) => e.slug) });
  }

  return {
    pairs: pairs.sort((x, y) => y.score - x.score).map((pair) => ({
      score: pair.score, keep: pair.keep, drop: pair.drop, mergeable: pair.mergeable,
    })),
    merges,
  };
}

/**
 * The best existing home for a freshly distilled skill, or `null`.
 *
 * Used at write time so a new session extends the skill that already covers the
 * lesson instead of adding a 150th near-identical entry. Only ever answers with a
 * slug that is already in the index, so the caller cannot create anything new by
 * mistake.
 */
export function bestHomeFor(skill, skillIndex, { threshold = SKILL_AUTO_MERGE_THRESHOLD } = {}) {
  const candidate = {
    slug: skill?.slug || skill?.name || skill?.title || '',
    title: skill?.title ?? '',
    description: skill?.description ?? '',
    whenToUse: skill?.whenToUse ?? skill?.when_to_use ?? '',
    steps: skill?.steps ?? [],
    pitfalls: skill?.pitfalls ?? [],
    verification: skill?.verification ?? [],
  };
  if (String(candidate.slug).trim() === '') return null;
  let best = null;
  for (const [slug, entry] of Object.entries(skillIndex?.entries ?? {})) {
    // Never fold a skill into itself by name; `writeSkill` already extends that.
    if (slug === candidate.slug) continue;
    const score = skillSimilarity(candidate, { slug, ...entry });
    if (score < threshold) continue;
    if (best === null || score > best.score) best = { slug, score: Number(score.toFixed(3)) };
  }
  return best;
}

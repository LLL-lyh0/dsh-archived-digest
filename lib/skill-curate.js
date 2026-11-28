// Curation of the skill catalogue: what earns a shelf slot, what is a duplicate
// of another lesson, and what is only about the delegation protocol itself.
//
// The measurements behind these rules (this machine, 514 skills):
//
//   514 skills, 38 ever loaded (7.4%)         — most are real, just unused
//   495 came from a single session            — one lesson each
//    51 match "about the harness"             — of those, 25 are the same
//                                               delegated-review / mnemon
//                                               tool-binding lesson retold
//   343 pairs at similarity 0.35, 124 at 0.40 — the duplicates cluster there
//
// So the catalogue is not mostly junk; it is mostly *unused*. What can be removed
// without losing a lesson is the delegation-protocol family (one incident, retold
// twenty-five times) and the mechanically detected near-duplicates. Everything
// removed lands in `skill-trash/`.
import { findSkillDuplicates, skillSimilarity, stepCoverage, SKILL_DUPLICATE_THRESHOLD } from './skill-match.js';

/**
 * The family that must not be retold: "I was delegated a review, the mnemon tools
 * were not bound, so I reported skipped instead of faking a write". Twenty-five
 * skills say exactly that, some of them with near-identical descriptions.
 *
 * Deliberately narrow. "DSH plugin engineering" skills (how to add a sidebar, how
 * to debug a 404, how to upgrade a plugin) are *not* meta to this user: building
 * DSH plugins is the work. Retiring those would delete the most reusable lessons
 * in the catalogue.
 */
const DELEGATION_META = /(delegated[- ]?(review|memory|agent|subagent)|mnemon|unbound[- ]mcp|unreachable[- ]mcp|missing[- ]tools?[- ]in|tool[- ]binding|tool[- ]lockout|gated[- ]delegated|delegation)/i;

/** Similarity at which two skills are close enough to be one lesson. */
export const CURATION_MERGE_THRESHOLD = 0.4;

/**
 * Below this similarity the merge has to be corroborated by the procedures, not by
 * the wording — see the comment in `tightenMerges`.
 *
 * Calibrated on this store: `stepCoverage` is a two-way minimum over per-step Dice,
 * and its whole-catalogue maximum over same-topic pairs is **0.507**, so a floor of
 * 0.5 would never fire. 0.35 sits just above the p10 (0.358) of the 124 pairs at
 * similarity 0.40+: only the pairs whose steps genuinely overlap survive.
 */
export const STRONG_SCORE = 0.55;

/** Share of steps two skills must have in common for a weak score to count. */
export const PROCEDURE_FLOOR = 0.35;

// The name and the title, not the body: a description may legitimately mention
// `mnemon` while the lesson is about something else entirely ("a plugin click returns
// 404 even though the mnemon bridge is fine"). A skill *named* after the protocol is
// the thing this rule is after.
const textOf = (entry) => `${entry.slug ?? entry.name ?? ''} ${entry.title ?? ''}`;

/**
 * True for a skill whose only subject is the delegation protocol itself.
 *
 * Evidence of use always wins: a loaded skill is never retired, no matter what it
 * is about. That is the whole point of counting loads — the rule exists to drop
 * things nobody reads, not to overrule readers.
 */
/**
 * Should a freshly distilled skill be written at all?
 *
 * The catalogue is paid for on every turn, so a lesson that only restates the
 * delegation protocol is not worth a line — and digesting the sessions about
 * that protocol produces exactly those lessons. They used to be written and then
 * retired by the next compact, which cost a mirror slot and a catalogue line
 * until then, and came back on the next pass. A distilled skill has never been
 * loaded, so the "used once is never retired" escape does not apply.
 */
export function shouldPublish(skill) {
  // The name, not the title: a legitimate lesson is allowed to mention the
  // bridge in passing ("the panel 404s but the mnemon bridge is healthy"), and a
  // distilled name is the one thing the model chooses to describe the lesson.
  const name = String(skill?.name ?? skill?.slug ?? '');
  return !DELEGATION_META.test(name);
}

export function isDelegationMeta(entry, loads = 0) {
  if (Number(loads) > 0) return false;
  return DELEGATION_META.test(textOf(entry));
}

/**
 * Decide what to retire and what to merge. Pure: no disk writes, so the panel can
 * show the plan before anything moves.
 */
export function planCuration(skillIndex, usage = {}, { mergeThreshold = CURATION_MERGE_THRESHOLD, retireDelegationMeta = true } = {}) {
  const entries = Object.entries(skillIndex?.entries ?? {}).map(([slug, entry]) => ({ slug, ...entry }));
  const loadsOf = (slug) => Number(usage?.[slug]?.loads) || 0;

  const retire = [];
  if (retireDelegationMeta) {
    for (const entry of entries) {
      if (isDelegationMeta(entry, loadsOf(entry.slug))) {
        retire.push({ slug: entry.slug, reason: 'delegation-meta' });
      }
    }
  }

  const retired = new Set(retire.map((row) => row.slug));
  const survivors = {
    version: skillIndex?.version,
    updatedAt: skillIndex?.updatedAt,
    entries: Object.fromEntries(Object.entries(skillIndex?.entries ?? {}).filter(([slug]) => !retired.has(slug))),
  };
  const { pairs, merges } = findSkillDuplicates(survivors, {
    threshold: mergeThreshold,
    autoMergeThreshold: mergeThreshold,
  });

  return {
    retire,
    merges: tightenMerges(survivors, merges, mergeThreshold),
    pairs: pairs.length,
    survivors: Object.keys(survivors.entries).length,
    threshold: mergeThreshold,
  };
}

/**
 * Re-pick the survivor of each cluster as its **medoid** and cut the cluster down to
 * what that survivor actually covers.
 *
 * `findSkillDuplicates` clusters transitively (union-find) and picks the survivor by
 * amount of detail. Both choices are right for the interactive "show me duplicates"
 * view, and both are wrong for a bulk delete:
 *
 *   - Transitive chaining bridges unrelated topics. A is about docs, B and C are
 *     about sandboxed git, and B shares enough vocabulary with A to join the
 *     cluster. Applying the cluster deletes a valuable git lesson.
 *   - "Most detail" picks the wordiest skill, not the topical centre, so the
 *     survivor can be a doc-audit skill that merely mentions git.
 *
 * So the survivor becomes the member closest to all the others, and a member is
 * only dropped when it is close to *that* survivor — complete linkage against a
 * medoid rather than a chain. `score` reports the weakest link, not the best pair,
 * because that is what a bulk merge actually stakes the lesson on.
 */
function tightenMerges(skillIndex, merges, threshold) {
  const entries = Object.fromEntries(
    Object.entries(skillIndex?.entries ?? {}).map(([slug, entry]) => [slug, { slug, ...entry }]),
  );
  const out = [];
  for (const cluster of merges) {
    const members = [...new Set([cluster.keep, ...(cluster.drop ?? [])])].filter((slug) => entries[slug]);
    if (members.length < 2) continue;

    // Medoid: the member with the largest total similarity to the rest. Ties fall
    // back to detail, then corroborating sessions, then slug, so the plan is stable.
    const total = new Map();
    for (const a of members) {
      let sum = 0;
      for (const b of members) if (a !== b) sum += skillSimilarity(entries[a], entries[b]);
      total.set(a, sum);
    }
    const detail = (slug) => (entries[slug].steps?.length ?? 0) + (entries[slug].pitfalls?.length ?? 0) + (entries[slug].verification?.length ?? 0);
    const keep = members.slice().sort((a, b) => {
      const d = total.get(b) - total.get(a);
      if (Math.abs(d) > 1e-9) return d;
      const w = detail(b) - detail(a);
      if (w !== 0) return w;
      const s = (entries[b].sources?.length ?? 0) - (entries[a].sources?.length ?? 0);
      if (s !== 0) return s;
      return String(a).localeCompare(String(b));
    })[0];

    const scores = [];
    for (const slug of members) {
      if (slug === keep) continue;
      const score = skillSimilarity(entries[keep], entries[slug]);
      if (score < threshold) continue;
      // Weak similarity where the *procedures* do not overlap is shared vocabulary,
      // not a shared lesson: "verify the fix on main" and "audit a repo through a
      // sparse clone" both talk about git remotes and are still two different jobs.
      // So a modest score has to be backed by an overlap of the actual steps; only a
      // strong score may stand on wording alone.
      const coverage = stepCoverage(entries[keep], entries[slug]);
      if (coverage < PROCEDURE_FLOOR && score < STRONG_SCORE) continue;
      scores.push({ slug, score, coverage });
    }
    const drop = scores.filter((row) => row.score >= threshold);
    if (drop.length === 0) continue;
    out.push({
      keep,
      drop: drop.map((row) => row.slug),
      score: Number(Math.min(...drop.map((row) => row.score)).toFixed(3)),
      dropped: members.length - 1 - drop.length,
    });
  }
  return out;
}

/**
 * Apply a plan: retire first, then merge what is left.
 *
 * Retirement runs before merging so a cluster cannot fold a doomed skill's steps
 * into the survivor — that would keep the protocol story alive inside a skill that
 * is supposed to be about something else.
 */
export async function applyCuration(storeRoot, skillIndex, usage, options = {}) {
  const { removeSkill } = await import('./memory-store.js');
  const { mergeSkills } = await import('./selfcheck.js');
  const plan = planCuration(skillIndex, usage, options);
  const retired = [];
  for (const row of plan.retire) {
    const result = await removeSkill(storeRoot, row.slug);
    if (result?.removed) retired.push(row.slug);
  }
  const merged = plan.merges.length > 0
    ? await mergeSkills(storeRoot, skillIndex, plan.merges, { apply: options.apply !== false })
    : [];
  return {
    retired,
    merged: merged.filter((row) => row.action === 'merged'),
    plan,
  };
}

export { SKILL_DUPLICATE_THRESHOLD };

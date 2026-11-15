/**
 * Rule center: restricted conditions, conflict detection, adjudication.
 *
 * Migrated from @fuxing/dsh-brain's rule governance (`lib/loop.js`
 * `validateCondition` / `evaluateCondition` / `ruleConflicts` /
 * `resolveRuleConflict`). Two ideas are carried over verbatim because they are
 * the load-bearing safety properties:
 *
 *   1. A rule's condition is a *restricted JSON tree*, not free text or SQL.
 *      Operators are a closed whitelist (`and/or/not` + `eq/ne/gt/gte/lt/lte/
 *      in/exists`) and every leaf path must resolve against the ontology
 *      (`conditionPathErrors`). There is no `eval` and no query building, so a
 *      modelled rule cannot reach an arbitrary field or execute code.
 *
 *   2. A conflict adjudication *records* a decision and filters the context by
 *      it. The competing rules and their versions are kept — a resolution never
 *      destroys data — it only decides what the current context carries.
 *
 * The engine is pure and deterministic: given the same rules it produces the
 * same conflicts, and the same adjudication filters the same way every time.
 * It stores no state itself; the caller owns the ledger.
 */

import { AUTHORITY_RANK, authorityRank, factAuthority } from './authority.js';

export const RULE_TYPES = ['preference', 'boundary', 'workflow', 'principle'];

/** Condition operators that may appear in a rule tree. */
const CONDITION_OPS = new Set(['and', 'or', 'not', 'eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'exists']);

/** Condition tree nodes allowed by the ontology check. */
export const CONDITION_FIELDS = ['kind', 'topic', 'scope', 'object', 'source', 'state', 'priority'];

export const REVIEW_MODES = ['auto', 'semi', 'manual'];
export const RESOLUTIONS = ['prefer_a', 'prefer_b', 'keep_both', 'disable_both'];

/** Fields a condition path may address, and whether each is a scalar. */
const SCHEMA = {
  kind: { scalar: true },
  topic: { scalar: true },
  scope: { scalar: true },
  object: { scalar: true },
  source: { scalar: true },
  state: { scalar: true },
  priority: { scalar: true },
};

/**
 * Walk a condition tree and collect every leaf's `{path, op}`.
 * Combination nodes recurse; leaves stop.
 */
export function collectLeaves(node, acc = []) {
  if (!node || typeof node !== 'object') return acc;
  const op = node.op;
  if (op === 'and' || op === 'or') {
    for (const child of node.children ?? []) collectLeaves(child, acc);
    return acc;
  }
  if (op === 'not') {
    collectLeaves(node.child, acc);
    return acc;
  }
  acc.push({ path: node.path, op });
  return acc;
}

/**
 * Validate a condition tree against the ontology path whitelist.
 *
 * Returns an array of human-readable problems (empty means valid). A path's
 * first segment must be one of `CONDITION_FIELDS`; the remainder must address a
 * real field on a real entity class, so a modelled rule cannot smuggle an
 * arbitrary context path into the tree.
 */
export function conditionPathErrors(node, options = {}) {
  const fields = options.fields ?? CONDITION_FIELDS;
  const errors = [];
  const leaves = collectLeaves(node);
  for (const leaf of leaves) {
    if (!leaf.path || typeof leaf.path !== 'string') {
      errors.push(`missing condition path (op=${leaf.op})`);
      continue;
    }
    const parts = leaf.path.split('.');
    if (!fields.includes(parts[0])) {
      errors.push(`path '${leaf.path}' not in ontology fields ${fields.join('/')}`);
      continue;
    }
    // A single-segment path is a bare field on the entity; anything deeper must
    // be a real declared field of that entity class.
    if (parts.length > 1) {
      const [field, sub] = parts;
      if ((SCHEMA[field] ?? {}).scalar === true) {
        errors.push(`path '${leaf.path}' addresses a scalar field '${field}'`);
      } else if (!fields.includes(sub)) {
        errors.push(`path '${leaf.path}' references undeclared sub-field '${sub}'`);
      }
    }
    if (leaf.op === 'in' && node.value !== undefined && !Array.isArray(node.value)) {
      errors.push(`op 'in' requires an array value at '${leaf.path}'`);
    }
  }
  return errors;
}

/** Validate the whole condition tree: shape first, then ontology paths. */
export function validateCondition(node, options = {}) {
  const errors = [];
  if (!node || typeof node !== 'object') {
    errors.push('condition must be an object');
    return errors;
  }
  const op = node.op;
  if (op === 'and' || op === 'or') {
    if (!Array.isArray(node.children) || node.children.length === 0) {
      errors.push(`'${op}' requires a non-empty children array`);
    } else {
      for (const child of node.children) {
        errors.push(...validateCondition(child, options));
      }
    }
  } else if (op === 'not') {
    if (!node.child) {
      errors.push("'not' requires a child");
    } else {
      errors.push(...validateCondition(node.child, options));
    }
  } else if (CONDITION_OPS.has(op)) {
    errors.push(...conditionPathErrors(node, options));
  } else {
    errors.push(`unknown condition op '${op ?? '(missing)'}'`);
  }
  return errors;
}

/** Read a `.`-separated path off a context object. Never walks the prototype chain. */
function getPath(context, path) {
  let current = context;
  for (const part of String(path).split('.')) {
    if (current == null || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, part)) {
      return { value: undefined, unknown: true };
    }
    current = current[part];
  }
  return { value: current, unknown: false };
}

/**
 * Evaluate a condition tree against a context.
 *
 * Returns `{ matched, unknown }`: a condition that could not read its path is
 * `unknown`, not `false`, so a rule never silently pretends to match.
 */
export function evaluateCondition(node, context) {
  if (!node || typeof node !== 'object') return { matched: false, unknown: false };
  const op = node.op;
  if (op === 'and') {
    const results = (node.children ?? []).map((child) => evaluateCondition(child, context));
    return { matched: results.every((r) => r.matched), unknown: results.some((r) => r.unknown) };
  }
  if (op === 'or') {
    const results = (node.children ?? []).map((child) => evaluateCondition(child, context));
    return { matched: results.some((r) => r.matched), unknown: results.some((r) => r.unknown) };
  }
  if (op === 'not') {
    const inner = evaluateCondition(node.child, context);
    return { matched: !inner.matched, unknown: inner.unknown };
  }
  const { value, unknown } = getPath(context, node.path);
  if (op === 'exists') return { matched: !unknown && value !== undefined, unknown };
  if (unknown) return { matched: false, unknown: true };
  switch (op) {
    case 'eq': return { matched: value === node.value, unknown: false };
    case 'ne': return { matched: value !== node.value, unknown: false };
    case 'gt': return { matched: Number(value) > Number(node.value), unknown: false };
    case 'gte': return { matched: Number(value) >= Number(node.value), unknown: false };
    case 'lt': return { matched: Number(value) < Number(node.value), unknown: false };
    case 'lte': return { matched: Number(value) <= Number(node.value), unknown: false };
    case 'in': return { matched: Array.isArray(node.value) && node.value.includes(value), unknown: false };
    default: return { matched: false, unknown: false };
  }
}

/**
 * Structural state of a rule: a tree that fails validation is `invalid_condition`,
 * a tree with no readable leaves is `unstructured`, otherwise `structured`.
 */
export function ruleStructure(rule) {
  const errors = validateCondition(rule.condition);
  if (errors.length > 0) return { status: 'invalid_condition', errors };
  if (collectLeaves(rule.condition).length === 0) return { status: 'unstructured', errors: [] };
  return { status: 'structured', errors: [] };
}

/** Reason strings for why a rule counts as "important" under `semi` review. */
export function importantRuleReasons(rule) {
  const reasons = [];
  const strength = rule.strength;
  if (strength === 'must' || strength === 'must_not') reasons.push('硬性约束');
  const scope = rule.scope;
  if (scope === 'artifact' || scope === 'domain') reasons.push('高影响范围');
  return reasons;
}

/**
 * Whether a rule needs human confirmation under a review mode.
 * `auto` trusts structure; `manual` confirms everything; `semi` (the default)
 * only gates the rules that could actually hurt someone.
 */
export function ruleNeedsConfirmation(rule, mode = 'semi') {
  if (mode === 'manual') return true;
  if (mode === 'auto') return false;
  return importantRuleReasons(rule).length > 0;
}

/** The authority chain, strongest first — for display and for tests. */
export function authorityOrder() {
  return Object.entries(AUTHORITY_RANK)
    .sort((a, b) => b[1] - a[1])
    .map(([grade]) => grade);
}

/**
 * Which of two rules should win a conflict, purely by authority rank.
 * Equal authority leaves it `unresolved` for a human.
 */
export function authorityPrecedence(ruleA, ruleB) {
  if (!ruleA || !ruleB || typeof ruleA !== 'object' || typeof ruleB !== 'object') return 'unresolved';
  const rankA = authorityRank(ruleA.authority ?? factAuthority(ruleA));
  const rankB = authorityRank(ruleB.authority ?? factAuthority(ruleB));
  if (rankA === rankB) return 'unresolved';
  return rankA > rankB ? 'a' : 'b';
}

/** Recognise blocking vs allowing action phrasing. */
const BLOCK_WORDS = /block|deny|forbid|禁止|阻止/i;
const ALLOW_WORDS = /execute|allow|start|optimize|run|执行|允许|启用/i;

function isBlocking(rule) {
  return BLOCK_WORDS.test(String(rule.action ?? ''));
}
function isAllowing(rule) {
  return ALLOW_WORDS.test(String(rule.action ?? ''));
}

/**
 * Detect conflicts among a set of rules.
 *
 * Two active rules conflict when they are in the same scope (or address the same
 * object), share a condition subject, and either express opposite hardness
 * (`must` vs `must_not`) or contradict each other's action (block vs allow).
 * Returns the conflict pairs plus an auto-resolution derived from authority; a
 * human adjudication overrides it.
 */
export function ruleConflicts(rules) {
  const active = rules.filter((rule) => rule.status !== 'disabled' && rule.validUntil == null);
  const conflicts = [];
  for (let i = 0; i < active.length; i += 1) {
    for (let j = i + 1; j < active.length; j += 1) {
      const a = active[i];
      const b = active[j];
      if (a.scope && b.scope && a.scope !== b.scope) continue;
      if (a.object && b.object && a.object !== b.object) continue;

      const headsA = new Set(collectLeaves(a.condition).map((leaf) => String(leaf.path).split('.')[0]));
      const headsB = new Set(collectLeaves(b.condition).map((leaf) => String(leaf.path).split('.')[0]));
      let shared = [...headsA].some((head) => headsB.has(head));
      // Two conditions that address nothing share the same (empty) subject, so
      // they are comparable rather than silently incomparable.
      if (headsA.size === 0 && headsB.size === 0) shared = true;
      if (!shared) continue;

      let reason = null;
      if ((a.strength === 'must' || a.strength === 'must_not') && (b.strength === 'must' || b.strength === 'must_not') && a.strength !== b.strength) {
        reason = 'opposite';
      } else if ((isBlocking(a) && isAllowing(b)) || (isBlocking(b) && isAllowing(a))) {
        reason = 'action_conflict';
      }
      if (!reason) continue;

      const precedence = authorityPrecedence(a, b);
      conflicts.push({
        key: `${[a.id, b.id].sort().join('~')}`,
        a: a.id,
        b: b.id,
        reason,
        resolution: 'manual',
        auto_resolution: precedence === 'a' ? 'prefer_a' : precedence === 'b' ? 'prefer_b' : 'unresolved',
        adjudicated: false,
        manual: false,
        unresolved: precedence === 'unresolved',
      });
    }
  }
  return conflicts;
}

/**
 * Apply a human adjudication to a conflict pair.
 *
 * The competing rules are left exactly as they are; only the resolution record
 * changes. The `kept`/`excluded` lists tell the caller what context should carry.
 */
export function applyAdjudication(conflict, resolution) {
  if (!RESOLUTIONS.includes(resolution)) {
    return { ok: false, error: `invalid_resolution: ${resolution}` };
  }
  const kept = new Set();
  const excluded = new Set();
  // Choosing a side must *exclude* the other one; only recording a winner would
  // leave the losing rule in the context, which is the same as no adjudication.
  if (resolution === 'prefer_a') { kept.add(conflict.a); excluded.add(conflict.b); }
  else if (resolution === 'prefer_b') { kept.add(conflict.b); excluded.add(conflict.a); }
  else if (resolution === 'keep_both') { kept.add(conflict.a); kept.add(conflict.b); }
  else { excluded.add(conflict.a); excluded.add(conflict.b); }
  return {
    ok: true,
    resolution,
    kept: [...kept],
    excluded: [...excluded],
    winner: kept.size === 1 ? [...kept][0] : null,
    note_text: '裁决不删除规则，双方与版本保留；上下文按裁决结果执行。',
  };
}

/**
 * Filter a rule set by an adjudication map.
 *
 * `adjudications` is `{ [conflictKey]: resolution }`. Rules that a resolution
 * excluded are dropped from the active context; everything else is kept.
 */
export function rulesForContext(rules, adjudications = {}) {
  const conflicts = ruleConflicts(rules);
  const excluded = new Set();
  const applied = [];
  for (const conflict of conflicts) {
    const resolution = adjudications[conflict.key];
    if (!resolution) continue;
    const result = applyAdjudication(conflict, resolution);
    if (!result.ok) continue;
    for (const id of result.excluded) excluded.add(id);
    applied.push({ key: conflict.key, ...result });
  }
  // Only live rules reach the context: a disabled rule or one whose validity
  // window closed is history, and history must not steer the current prompt.
  const live = rules.filter((rule) => rule.status !== 'disabled' && rule.validUntil == null);
  return {
    rules: live.filter((rule) => !excluded.has(rule.id)),
    conflicts,
    adjudications: applied,
    excluded: [...excluded],
  };
}

/**
 * Compile a rule set into a context block.
 *
 * Hard rules (`must` / `must_not`) are always carried; soft rules are ranked
 * behind them. If the hard block alone exceeds `maxChars`, the function reports
 * `hard_constraints_exceed_budget` instead of silently dropping a constraint —
 * mirroring @fuxing/dsh-brain, which refuses to cut a hard rule to fit.
 *
 * Returns `{ ok, text, hard, soft, budget_exceeded, ... }`.
 */
export function compileRulesContext(rules, options = {}) {
  const maxChars = options.maxChars ?? 20000;
  const adjudications = options.adjudications ?? {};
  const { rules: usable, conflicts, adjudications: applied } = rulesForContext(rules, adjudications);
  const hard = usable.filter((rule) => rule.strength === 'must' || rule.strength === 'must_not');
  const soft = usable.filter((rule) => !hard.includes(rule));

  const hardSection = hard
    .map((rule) => `【硬约束 · ${rule.strength === 'must' ? '必须' : '禁止'}】${rule.action}${rule.reason ? `（${rule.reason}）` : ''}`)
    .join('\n');
  const softSection = soft
    .map((rule) => `- [${rule.type}] ${rule.action}${rule.reason ? `（${rule.reason}）` : ''}`)
    .join('\n');

  const text = `## 规则约束\n${hardSection ? `${hardSection}\n` : ''}${softSection}`;
  if (hardSection.length > maxChars) {
    // Report what the hard block actually needs so the caller can raise the
    // budget or narrow the rules, rather than only learning that it failed.
    return {
      ok: false,
      error: 'hard_constraints_exceed_budget',
      hardCount: hard.length,
      hardLength: hardSection.length,
      required: hardSection.length,
      budget: maxChars,
      overflow: hardSection.length - maxChars,
    };
  }
  return {
    ok: true,
    text,
    hard: hard.map((rule) => rule.id),
    soft: soft.map((rule) => rule.id),
    conflicts,
    adjudications: applied,
    budget: maxChars,
  };
}

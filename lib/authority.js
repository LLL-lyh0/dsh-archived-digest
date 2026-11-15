/**
 * Source authority chain: grade every fact and rule by where it came from.
 *
 * Migrated from @fuxing/dsh-brain (`lib/loop.js` `AUTHORITY_RANK` /
 * `ruleAuthority`). The point of a chain is that when two statements disagree,
 * one of them is *more authoritative*, and that answer must be deterministic —
 * derived from the fact's kind, confirmation and explicit override, never from
 * a model call — so the same ledger always ranks the same way and the same
 * conflict resolves the same way every time.
 *
 * The chain is intentionally conservative: a fact that says nothing about its
 * origin is graded as a model suggestion (the lowest default that is still
 * useful), so an un-graded statement can never outrank a user-confirmed one.
 */

export const AUTHORITY_RANK = {
  current_instruction: 6,
  task_constraint: 5,
  project_rule: 4,
  domain_rule: 3,
  personal_preference: 2,
  model_suggestion: 1,
  imported_unconfirmed: 0,
};

/** Map a source category onto a grade. */
export const SOURCE_AUTHORITY = {
  user_confirmation: 'current_instruction',
  user_statement: 'project_rule',
  tool_result: 'task_constraint',
  reference: 'domain_rule',
  system_inference: 'model_suggestion',
  model_suggestion: 'model_suggestion',
  imported_unconfirmed: 'imported_unconfirmed',
};

/** Default grade per fact kind. */
export const KIND_AUTHORITY = {
  decision: 'project_rule',
  preference: 'personal_preference',
  pitfall: 'domain_rule',
  procedure: 'domain_rule',
  fact: 'model_suggestion',
  open: 'model_suggestion',
};

export const AUTHORITY_LABELS = {
  current_instruction: '当前指令',
  task_constraint: '任务约束',
  project_rule: '项目规则',
  domain_rule: '领域规则',
  personal_preference: '个人偏好',
  model_suggestion: '模型建议',
  imported_unconfirmed: '未确认导入',
};

export function isAuthority(value) {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(AUTHORITY_RANK, value);
}

/**
 * The authority grade of a fact (or rule).
 *
 * Explicit `authority` wins; then an explicit confirmation / manual source; then
 * the kind's default. Anything unrecognised falls back to `model_suggestion`
 * rather than throwing, because this runs over every row in the ledger.
 */
export function factAuthority(fact) {
  if (!fact || typeof fact !== 'object') return 'model_suggestion';
  if (isAuthority(fact.authority)) return fact.authority;
  if (fact.confirmation === 'stated' || fact.userConfirmed === true) return 'current_instruction';
  if (fact.source === 'manual' || fact.confirmed === true) return 'project_rule';
  const kind = fact.kind;
  if (kind && KIND_AUTHORITY[kind]) return KIND_AUTHORITY[kind];
  return 'model_suggestion';
}

/** Numeric rank; unknown grades fall to the model-suggestion default. */
export function authorityRank(value) {
  return AUTHORITY_RANK[value] ?? AUTHORITY_RANK.model_suggestion;
}

/**
 * Sort facts by authority, then strength, then recency.
 *
 * Deterministic and stable: `strengthOf` is injected rather than imported so this
 * module stays free of the decay table and can be used over arbitrary rows.
 */
export function rankByAuthority(facts, strengthOf, now = Date.now()) {
  return facts.slice().sort((a, b) => {
    const ra = authorityRank(factAuthority(a));
    const rb = authorityRank(factAuthority(b));
    if (ra !== rb) return rb - ra;
    const sa = typeof strengthOf === 'function' ? strengthOf(a, now) : 0;
    const sb = typeof strengthOf === 'function' ? strengthOf(b, now) : 0;
    if (sb !== sa) return sb - sa;
    return String(b.id ?? '').localeCompare(String(a.id ?? ''));
  });
}

/**
 * Rule engine tests: the parts where being wrong is silent.
 *
 * The rule center's whole value is that a disagreement resolves deterministically
 * and that nothing is destroyed on the way. So these tests pin three properties
 * rather than individual outputs:
 *
 *   1. a malformed condition is rejected, never stored half-valid;
 *   2. the authority chain orders rules the same way regardless of input order;
 *   3. an adjudication never deletes a rule and never smuggles the losing side
 *      into the context.
 *
 * Run with `node scripts/rulestest.mjs`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  AUTHORITY_RANK,
  factAuthority,
  authorityRank,
  rankByAuthority,
} from '../lib/authority.js';
import {
  RULE_TYPES,
  REVIEW_MODES,
  validateCondition,
  evaluateCondition,
  ruleStructure,
  ruleNeedsConfirmation,
  ruleConflicts,
  applyAdjudication,
  compileRulesContext,
  authorityPrecedence,
  authorityOrder,
} from '../lib/rules.js';
import {
  readRules,
  writeRules,
  createRule,
  approveRule,
  withdrawRule,
  resolveConflict,
  listConflicts,
  activeRules,
} from '../lib/rules-store.js';

let passed = 0;
const failures = [];
function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// ── authority chain ─────────────────────────────────────────────────────────
check('the chain has a strict order', AUTHORITY_RANK.current_instruction > AUTHORITY_RANK.task_constraint
  && AUTHORITY_RANK.task_constraint > AUTHORITY_RANK.project_rule
  && AUTHORITY_RANK.project_rule > AUTHORITY_RANK.domain_rule
  && AUTHORITY_RANK.domain_rule > AUTHORITY_RANK.personal_preference
  && AUTHORITY_RANK.personal_preference > AUTHORITY_RANK.model_suggestion
  && AUTHORITY_RANK.model_suggestion > AUTHORITY_RANK.imported_unconfirmed, 'strict');

check('an explicit grade wins over the kind default',
  factAuthority({ kind: 'fact', authority: 'current_instruction' }) === 'current_instruction');

check('a stated confirmation outranks the kind default',
  factAuthority({ kind: 'fact', confirmation: 'stated' }) === 'current_instruction');

check('a kind with no grade falls back to the lowest useful grade',
  factAuthority({ kind: 'unknown-kind' }) === 'model_suggestion');

check('a missing fact does not throw', factAuthority(null) === 'model_suggestion');

// Determinism is the point: shuffling the input must not shuffle the answer.
const strengthOf = (fact) => (fact.id === 'b' ? 0.9 : 0.1);
const pool = [
  { id: 'a', kind: 'fact', text: 'model guess' },
  { id: 'b', kind: 'pitfall', text: 'documented trap' },
  { id: 'c', kind: 'decision', confirmation: 'stated', text: 'user decided' },
];
const ranked = rankByAuthority(pool, strengthOf);
check('authority outranks strength', ranked[0].id === 'c' && ranked[1].id === 'b' && ranked[2].id === 'a',
  ranked.map((entry) => entry.id).join('>'));
const reversed = rankByAuthority(pool.slice().reverse(), strengthOf);
check('ranking is order-independent', reversed.map((entry) => entry.id).join('') === ranked.map((entry) => entry.id).join(''));

// ── condition validation ────────────────────────────────────────────────────
check('a leaf condition is valid', validateCondition({ path: 'kind', op: 'eq', value: 'decision' }).length === 0);
check('an unknown field is rejected', validateCondition({ path: 'nonsense', op: 'eq', value: 1 }).length > 0);
check('an unknown operator is rejected', validateCondition({ path: 'kind', op: 'regex', value: '.*' }).length > 0);
check('a null condition is rejected, not defaulted-open', validateCondition(null).length > 0);
check('an empty and-group is rejected', validateCondition({ op: 'and', children: [] }).length > 0);
check('an unknown combinator is rejected', validateCondition({ op: 'xor', children: [{ path: 'kind', op: 'eq', value: 'x' }] }).length > 0);
check('a nested valid tree is accepted', validateCondition({
  op: 'and',
  children: [
    { path: 'kind', op: 'eq', value: 'preference' },
    { op: 'or', children: [{ path: 'topic', op: 'eq', value: 'commits' }, { op: 'not', child: { path: 'scope', op: 'eq', value: 'global' } }] },
  ],
}).length === 0);

// A condition never reaches into prototypes: `constructor` must read as absent.
check('a prototype key is not readable',
  evaluateCondition({ op: 'not', child: { path: 'constructor', op: 'exists' } }, {}).matched === true);
check('a missing field evaluates as unknown rather than matching',
  evaluateCondition({ path: 'topic', op: 'eq', value: 'x' }, {}).unknown === true);

check('a malformed tree is flagged as invalid structure',
  ruleStructure({ type: 'boundary', action: 'block', condition: { path: 'nonsense', op: 'eq', value: 1 } }).status === 'invalid_condition');
check('a well-formed hard rule is structured',
  ruleStructure({ type: 'boundary', action: 'block', strength: 'must_not', condition: { path: 'kind', op: 'eq', value: 'open' } }).status === 'structured');

// ── review modes ────────────────────────────────────────────────────────────
check('auto mode approves everything', REVIEW_MODES.includes('auto')
  && ruleNeedsConfirmation({ strength: 'must_not', type: 'boundary' }, 'auto') === false);
check('manual mode holds everything for review',
  ruleNeedsConfirmation({ strength: 'suggest', type: 'preference' }, 'manual') === true);
// The whole point of semi mode is that a hard rule is *gated* while a soft one is
// not: losing a suggestion is cheap, letting an unconfirmed constraint steer the
// prompt is not.
check('semi mode holds a hard boundary for review',
  ruleNeedsConfirmation({ strength: 'must_not', type: 'boundary', reason: 'stated' }, 'semi') === true);
check('semi mode lets a soft preference through',
  ruleNeedsConfirmation({ strength: 'prefer', type: 'preference', scope: 'project' }, 'semi') === false);

// ── conflicts and adjudication ──────────────────────────────────────────────
const conflictRules = [
  { id: 'r1', type: 'boundary', strength: 'must', action: 'allow force-push', condition: { path: 'scope', op: 'eq', value: 'shared' }, authority: 'model_suggestion', status: 'active', scope: 'project' },
  { id: 'r2', type: 'boundary', strength: 'must_not', action: 'never force-push a shared branch', condition: { path: 'scope', op: 'eq', value: 'shared' }, authority: 'current_instruction', status: 'active', scope: 'project' },
];
const conflicts = ruleConflicts(conflictRules);
check('an allow/block pair on the same scope is a conflict', conflicts.length === 1, `${conflicts.length}`);

const adjudicated = applyAdjudication(conflicts[0], 'prefer_b');
check('adjudication picks the named side', adjudicated.ok === true && adjudicated.winner === 'r2', adjudicated.winner);
check('adjudication says nothing is deleted', /不删除/.test(adjudicated.note_text), adjudicated.note_text);
check('an unknown resolution is refused', applyAdjudication(conflicts[0], 'delete_both').ok === false);

// The losing rule must survive in the ledger and stay out of the context. Both
// sides are checked because the two branches are symmetric — covering only one
// leaves the other free to regress silently.
const compiledB = compileRulesContext(conflictRules, { adjudications: { [conflicts[0].key]: 'prefer_b' } });
const compiledBText = JSON.stringify(compiledB);
check('prefer_b carries the winner', compiledBText.includes('never force-push'), 'winner present');
check('prefer_b drops the loser', !compiledBText.includes('allow force-push'), 'loser absent');

const compiledA = compileRulesContext(conflictRules, { adjudications: { [conflicts[0].key]: 'prefer_a' } });
const compiledAText = JSON.stringify(compiledA);
check('prefer_a carries the winner', compiledAText.includes('allow force-push'), 'winner present');
check('prefer_a drops the loser', !compiledAText.includes('never force-push'), 'loser absent');

const keptBoth = compileRulesContext(conflictRules, { adjudications: { [conflicts[0].key]: 'keep_both' } });
const keptBothText = JSON.stringify(keptBoth);
check('keep_both carries both sides', keptBothText.includes('never force-push') && keptBothText.includes('allow force-push'), 'both present');

const disabledBoth = compileRulesContext(conflictRules, { adjudications: { [conflicts[0].key]: 'disable_both' } });
const disabledBothText = JSON.stringify(disabledBoth);
check('disable_both carries neither side',
  !disabledBothText.includes('never force-push') && !disabledBothText.includes('allow force-push'), 'neither present');

check('both rules are still in the input', conflictRules.length === 2, `${conflictRules.length} kept`);

// ── hard-constraint budget protection ───────────────────────────────────────
const hardRules = [
  { id: 'h1', type: 'boundary', strength: 'must', action: `always ${'x'.repeat(400)}`, condition: { path: 'kind', op: 'eq', value: 'decision' }, status: 'active', authority: 'current_instruction' },
  { id: 'h2', type: 'boundary', strength: 'must_not', action: `never ${'y'.repeat(400)}`, condition: { path: 'kind', op: 'eq', value: 'open' }, status: 'active', authority: 'current_instruction' },
];
const squeezed = compileRulesContext(hardRules, { maxChars: 120 });
check('an over-budget hard constraint fails loudly', squeezed.ok === false && squeezed.error === 'hard_constraints_exceed_budget', JSON.stringify(squeezed).slice(0, 90));
check('the failure reports what it could not fit', typeof squeezed.required === 'number' && squeezed.required > 120, String(squeezed.required));

// Soft rules may be trimmed — losing a suggestion is acceptable, losing a
// constraint is not, and the two must not be conflated.
const softRules = [
  { id: 's1', type: 'preference', strength: 'prefer', action: `prefer ${'z'.repeat(300)}`, condition: { path: 'kind', op: 'eq', value: 'preference' }, status: 'active', authority: 'personal_preference' },
];
const softCompiled = compileRulesContext(softRules, { maxChars: 100 });
check('a soft rule may be trimmed under budget', softCompiled.ok === true, String(softCompiled.ok));

check('precedence is reported explicitly', Array.isArray(authorityOrder()) && authorityOrder()[0] === 'current_instruction',
  authorityOrder().join('>'));

// ── the store: nothing is destroyed ─────────────────────────────────────────
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-rules-'));
try {
  let store = await readRules(root);
  check('a missing ledger reads as empty', store.rules.length === 0 && store.adjudications.length === 0);

  const made = createRule(store, { type: 'boundary', strength: 'must_not', action: 'never force-push', condition: { path: 'scope', op: 'eq', value: 'shared' }, reason: 'stated' });
  check('a valid rule is created', made.ok === true, made.ok ? made.rule.id : made.errors?.join(','));
  store.rules.push(made.rule);

  const bad = createRule(store, { type: 'boundary', action: 'x', condition: { path: 'nonsense', op: 'eq', value: 1 } });
  check('an invalid rule is rejected before storage', bad.ok === false && bad.errors.length > 0, bad.errors?.join(','));

  const vague = createRule(store, { type: 'preference', strength: 'prefer', condition: { path: 'kind', op: 'eq', value: 'fact' } });
  check('a rule with no action is rejected', vague.ok === false && vague.errors.includes('missing_action'));

  // A second, opposing rule so there is something to adjudicate.
  const other = createRule(store, { type: 'boundary', strength: 'must', action: 'allow force-push', condition: { path: 'scope', op: 'eq', value: 'shared' }, reason: 'model guess' });
  store.rules.push(other.rule);
  store = await writeRules(root, store);
  check('the ledger round-trips', (await readRules(root)).rules.length === 2);

  const live = listConflicts(store);
  check('the conflict is visible through the store', live.length === 1, `${live.length}`);
  const resolved = resolveConflict(store, live[0].key, 'prefer_a');
  check('the store records the adjudication', resolved.ok === true && store.adjudications.length === 1);
  store = await writeRules(root, store);
  const reread = await readRules(root);
  check('the adjudication survives a round-trip', reread.adjudications.length === 1 && reread.adjudications[0].resolution === 'prefer_a');
  check('both rules still exist after adjudication', reread.rules.length === 2, `${reread.rules.length} kept`);

  // Withdraw is a status change, never a removal.
  const target = reread.rules[0].id;
  const withdrawn = withdrawRule(reread, target);
  check('withdrawing marks a status', withdrawn.ok === true && withdrawn.rule.status === 'disabled');
  check('withdrawing keeps a validUntil trail', typeof withdrawn.rule.validUntil === 'string');
  check('withdrawing keeps the rule in the ledger', reread.rules.some((rule) => rule.id === target));

  // A withdrawn rule must not reach the context.
  const afterWithdraw = activeRules(reread);
  check('a disabled rule is not compiled into the context',
    !JSON.stringify(afterWithdraw).includes('never force-push') || afterWithdraw.ok === false, 'filtered');

  const reapproved = approveRule(reread, target);
  check('a rule can be re-approved', reapproved.ok === true && reapproved.rule.status === 'active');

  // An approval of an unknown id is a refusal, not a crash.
  check('approving an unknown rule is refused', approveRule(reread, 'nope').ok === false);
  check('withdrawing an unknown rule is refused', withdrawRule(reread, 'nope').ok === false);
  check('resolving an unknown conflict is refused', resolveConflict(reread, 'nope', 'prefer_a').ok === false);
  check('an invalid resolution is refused', resolveConflict(reread, 'nope', 'nuke').ok === false);

  console.log('\nkey invariants');
  check('RULE_TYPES is a closed set', RULE_TYPES.every((type) => ['preference', 'boundary', 'workflow', 'principle'].includes(type)));
} finally {
  await fs.rm(root, { recursive: true, force: true });
}

console.log(`\n${passed}/${passed + failures.length} checks passed`);
if (failures.length > 0) {
  console.log('\nfailures:');
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exitCode = 1;
}

/**
 * Standing constraints: the rules a session asked for, re-stated every turn.
 *
 * Why this file exists. The memory was already able to *answer* a question, but
 * the thing that actually decays in a long session is not the answer — it is the
 * standard the user set at the beginning. Measured on a public design discussion
 * (chat.deepseek.com/share/4cvv38hiufqx9xe90q, 20 messages): without outside
 * memory the model's adherence to constraints set at the start fell from ~75% to
 * 15–28% once compaction started, and re-injecting the constraints verbatim held
 * it at 42–50%. The same thread rejected "let the user pin it by hand" outright,
 * so the constraints have to be *discovered* (lib/distill.js) and then repeated
 * without being asked (this file + the pre-step hook).
 *
 * Three properties are load-bearing:
 *
 *   1. Hard rules outrank soft ones and the budget is spent in that order. A
 *      `must` that gets cut to fit a `prefer` is worse than no block at all.
 *   2. The block is a *selection*, not the whole rule center: measured, a naive
 *      dump of 36,552 tokens vs 3,957 selected (89.2% saved). The budget is a
 *      constant, not a percentage, so the cost per turn is knowable in advance.
 *   3. Nothing here invents a constraint. `normalizeConstraint` only accepts
 *      what distillation heard verbatim from the user; an empty result is a
 *      normal outcome and must stay cheap.
 *
 * The engine is pure apart from `readStanding`/`applyConstraints`, which own the
 * ledger (rules.json) through lib/rules-store.js.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { rulesFile, readRules, writeRules, createRule } from './rules-store.js';
import { rulesForContext } from './rules.js';
import { authorityRank } from './authority.js';
import { similarity } from './facts.js';

/** Characters of standing block per turn. 700 ≈ 350 CJK chars ≈ 350 tokens. */
export const STANDING_MAX_CHARS = 700;

/** Two constraints are the same constraint above this similarity. */
export const STANDING_DEDUPE = 0.6;

export const STANDING_HEADER = '## 常驻规范（archived-digest）';
export const STANDING_REANCHOR_HEADER = '## 压缩前你要求的规范（原文）';
export const STANDING_NOTE = '这些是你此前明确要求过的约束；与现场代码、日志或事实冲突时，一律以现场为准。';

/** A constraint longer than this is a paragraph, not a rule. */
const MAX_ACTION_CHARS = 240;

const STRENGTH_LABEL = new Map([
  ['must', '必须'],
  ['must_not', '禁止'],
  ['prefer', '优先'],
  ['suggest', '建议'],
]);

const SCOPES = new Set(['session', 'project', 'global']);

/**
 * Accept one constraint as the distiller wrote it.
 *
 * Returns `null` for anything unusable — a missing sentence, a paragraph, or a
 * strength we do not implement. The caller counts nulls as "heard nothing",
 * which keeps a noisy model from filling the block with prose.
 */
export function normalizeConstraint(raw, options = {}) {
  // A model asked for objects often answers with bare strings. Accepting only
  // the object form meant `["提交前跑门禁"]` was dropped in silence — every
  // entry vanished and the rule centre stayed empty while the transcript above
  // it plainly contained the rule.
  const shape = typeof raw === 'string' ? { action: raw } : (raw ?? {});
  const text = String(shape.action ?? shape.text ?? shape.constraint ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text === '' || text.length > MAX_ACTION_CHARS) return null;
  const strength = STRENGTH_LABEL.has(shape.strength) ? shape.strength : 'prefer';
  const scope = SCOPES.has(shape.scope) ? shape.scope : (SCOPES.has(options.scope) ? options.scope : 'project');
  const evidence = Array.isArray(shape.evidence)
    ? shape.evidence.filter((line) => typeof line === 'string' && line.trim() !== '').map((line) => line.trim()).slice(0, 3)
    : (typeof shape.evidence === 'string' && shape.evidence.trim() !== '' ? [shape.evidence.trim()] : []);
  return {
    action: text,
    strength,
    scope,
    evidence,
    // The rule center's types describe *what* a rule is about; a constraint
    // heard in passing is a principle until someone reclassifies it.
    type: 'principle',
  };
}

export function normalizeConstraints(raw, options = {}) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    const constraint = normalizeConstraint(entry, options);
    if (constraint === null) continue;
    const key = constraint.action.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(constraint);
  }
  return out.slice(0, 24);
}

function ruleLine(rule) {
  const label = STRENGTH_LABEL.get(rule.strength) ?? rule.strength;
  const reason = typeof rule.reason === 'string' && rule.reason.trim() !== ''
    ? `（${rule.reason.trim().slice(0, 80)}）`
    : '';
  if (rule.strength === 'must' || rule.strength === 'must_not') {
    return `【${label}】${rule.action}${reason}`;
  }
  return `- [${rule.type ?? 'principle'}] ${rule.action}${reason}`;
}

/**
 * Compose the per-turn standing block.
 *
 * Hard rules first, then soft rules by authority and recency. The budget is
 * measured over the assembled text (not over rule counts), because a long
 * `must` costs the same as three short `prefer`s.
 *
 * Returns `{ ok, text, hard, soft, shown, dropped }`; `text` is `''` when the
 * rule center is empty, which is the normal state before distillation has run.
 */
export function composeStanding(store, options = {}) {
  const maxChars = Number(options.maxChars) > 0 ? Number(options.maxChars) : STANDING_MAX_CHARS;
  const adjudications = Object.fromEntries(
    (store?.adjudications ?? []).map((entry) => [entry.key, entry.resolution]),
  );
  const { rules } = rulesForContext(store?.rules ?? [], adjudications);
  if (rules.length === 0) return { ok: true, text: '', hard: 0, soft: 0, shown: 0, dropped: 0 };

  const hard = rules.filter((rule) => rule.strength === 'must' || rule.strength === 'must_not');
  const soft = rules
    .filter((rule) => rule.strength !== 'must' && rule.strength !== 'must_not')
    .slice()
    .sort((a, b) => authorityRank(b.authority) - authorityRank(a.authority)
      || String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''))
      || String(a.id ?? '').localeCompare(String(b.id ?? '')));

  const header = `${STANDING_HEADER}\n${STANDING_NOTE}`;
  const lines = [];
  let used = header.length;
  let dropped = 0;
  for (const rule of [...hard, ...soft]) {
    const line = ruleLine(rule);
    if (used + line.length + 1 > maxChars) {
      dropped += 1;
      continue;
    }
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length === 0) return { ok: true, text: '', hard: hard.length, soft: soft.length, shown: 0, dropped };
  const shown = lines.length;
  const tail = dropped > 0 ? `\n（还有 ${dropped} 条未列出，需要时调用 memory_recall。）` : '';
  return {
    ok: true,
    text: `${header}\n${lines.join('\n')}${tail}`,
    hard: hard.length,
    soft: soft.length,
    shown,
    dropped,
  };
}

/**
 * Merge one heard constraint into the ledger.
 *
 * A restatement is not a new rule: the same lesson said twice should keep one
 * entry and gain evidence, otherwise the block fills with paraphrases and the
 * budget goes to repetition. Strength can only escalate here (`prefer` heard as
 * `must` later upgrades the existing rule), never silently downgrade.
 */
export function mergeConstraint(store, constraint, options = {}) {
  const existing = (store.rules ?? []).find((rule) => rule.status !== 'disabled'
    && similarity(rule.action, constraint.action) >= STANDING_DEDUPE);
  if (existing) {
    const evidence = new Set([...(existing.evidence ?? []), ...(constraint.evidence ?? [])]);
    existing.evidence = [...evidence].slice(0, 8);
    if (constraint.strength === 'must' || constraint.strength === 'must_not') existing.strength = constraint.strength;
    existing.updatedAt = new Date(options.now ?? Date.now()).toISOString();
    existing.heardAgain = (Number(existing.heardAgain) || 1) + 1;
    return { ok: true, merged: true, rule: existing };
  }
  const created = createRule(store, {
    type: constraint.type,
    action: constraint.action,
    // `in` over the priority field is the weakest condition that is still a real
    // one; the rule applies wherever a priority is known.
    condition: { op: 'exists', path: 'priority' },
    strength: constraint.strength,
    scope: constraint.scope,
    // The authority is what makes this a constraint rather than a model hunch:
    // distillation is only allowed to pass on what the user said.
    authority: 'user_stated',
    reason: null,
    evidence: constraint.evidence,
  }, { reviewMode: options.reviewMode ?? 'auto', now: options.now });
  if (!created.ok) return { ok: false, error: created.errors?.[0] ?? 'invalid_rule' };
  store.rules.push(created.rule);
  return { ok: true, merged: false, rule: created.rule };
}

/**
 * Write heard constraints through the ledger.
 *
 * Returns counts rather than the whole store: the digester logs this, and a
 * digest that heard nothing must not look like a failure.
 */
export async function applyConstraints(storeRoot, constraints, options = {}) {
  const incoming = normalizeConstraints(constraints, options);
  if (incoming.length === 0) return { ok: true, added: 0, merged: 0, skipped: 0 };
  const store = await readRules(storeRoot);
  let added = 0;
  let merged = 0;
  for (const constraint of incoming) {
    const outcome = mergeConstraint(store, constraint, options);
    if (!outcome.ok) continue;
    if (outcome.merged) merged += 1;
    else added += 1;
  }
  if (added > 0 || merged > 0) await writeRules(storeRoot, store);
  return { ok: true, added, merged, skipped: incoming.length - added - merged };
}

/**
 * Per-turn read, cached on the file's stat.
 *
 * `rules.json` is small (tens of rules), but this runs on every step that could
 * inject, so re-parsing it every time is a cost the block does not justify.
 */
let standingCache = null;

export function invalidateStandingCache() {
  standingCache = null;
}

export async function readStanding(storeRoot, options = {}) {
  const file = rulesFile(storeRoot);
  let stamp = null;
  try {
    const info = await fs.stat(file);
    stamp = `${info.mtimeMs}:${info.size}`;
  } catch {
    return { ok: true, text: '', hard: 0, soft: 0, shown: 0, dropped: 0 };
  }
  if (!options.fresh && standingCache !== null && standingCache.file === file && standingCache.stamp === stamp) {
    return standingCache.value;
  }
  const store = await readRules(storeRoot);
  const value = composeStanding(store, options);
  standingCache = { file, stamp, value };
  return value;
}

/** Counts for the panel: what the block would carry right now. */
export function standingSummary(store) {
  const composed = composeStanding(store);
  return {
    ok: true,
    chars: composed.text.length,
    shown: composed.shown,
    dropped: composed.dropped,
    hard: composed.hard,
    soft: composed.soft,
  };
}

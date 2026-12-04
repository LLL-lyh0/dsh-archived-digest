/**
 * Rule persistence: a small JSON ledger that owns the rule center state.
 *
 * Mirrors `lib/facts.js`: one versioned file in the store root, atomic
 * write-then-rename, and no deletion on conflict resolution — adjudications are
 * appended to `adjudications` and only filter the context, never the rules.
 *
 * The pure logic (condition validation, conflict detection, compilation) lives
 * in `lib/rules.js`; this file is storage plus the CRUD that writes through it.
 */

import path from 'node:path';
import fs from 'node:fs/promises';
import { paths, ensureStore } from './memory-store.js';
import {
  RULE_TYPES,
  REVIEW_MODES,
  RESOLUTIONS,
  validateCondition,
  ruleStructure,
  ruleNeedsConfirmation,
  ruleConflicts,
  applyAdjudication,
  compileRulesContext,
} from './rules.js';

const RULES_VERSION = 1;
export const RULE_STRENGTHS = ['must', 'must_not', 'prefer', 'suggest'];

export function rulesFile(storeRoot) {
  return path.join(paths(storeRoot).root, 'rules.json');
}

function emptyRules() {
  return { version: RULES_VERSION, updatedAt: null, seq: 0, rules: [], adjudications: [] };
}

export async function readRules(storeRoot) {
  try {
    const parsed = JSON.parse(await fs.readFile(rulesFile(storeRoot), 'utf8'));
    if (!parsed || typeof parsed !== 'object') return emptyRules();
    return {
      version: RULES_VERSION,
      updatedAt: parsed.updatedAt ?? null,
      seq: Number(parsed.seq) || 0,
      rules: Array.isArray(parsed.rules) ? parsed.rules : [],
      adjudications: Array.isArray(parsed.adjudications) ? parsed.adjudications : [],
    };
  } catch {
    return emptyRules();
  }
}

export async function writeRules(storeRoot, store) {
  await ensureStore(storeRoot);
  const file = rulesFile(storeRoot);
  const next = { ...store, version: RULES_VERSION, updatedAt: new Date().toISOString() };
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);
  return next;
}

function ruleId(store) {
  store.seq = (Number(store.seq) || 0) + 1;
  return `r${String(store.seq).padStart(5, '0')}`;
}

/**
 * Create a rule. Validates the condition tree first — a malformed rule is
 * rejected, never stored — then applies the review mode: under `semi` an
 * important rule lands as `candidate`, everything else is auto-approved.
 */
/**
 * Where a rule was heard.
 *
 * A rule without provenance is a rule nobody can decide the scope of: the first
 * version of this ledger stamped every distilled constraint as `scope: project`
 * and then injected all of them into every session, so "this survey is read-only"
 * (heard while researching a Unity project) came back as a standing order in an
 * unrelated repository. The `project` label existed but nothing read it.
 *
 * `cwd` is the session's working directory (its project); `sessionId` narrows a
 * rule to the one conversation that asked for it. Both are optional — a rule
 * heard from a session we could not place keeps only what we know.
 */
export function normalizeOrigin(raw) {
  if (raw === null || typeof raw !== 'object') return null;
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
  const cwd = typeof raw.cwd === 'string' ? raw.cwd.trim() : '';
  if (sessionId === '' && cwd === '') return null;
  return { sessionId, cwd };
}

export function createRule(store, incoming, options = {}) {
  const mode = REVIEW_MODES.includes(options.reviewMode) ? options.reviewMode : 'semi';
  const errors = validateCondition(incoming?.condition);
  if (errors.length > 0) return { ok: false, errors };
  const type = RULE_TYPES.includes(incoming?.type) ? incoming.type : 'preference';
  const strength = RULE_STRENGTHS.includes(incoming?.strength) ? incoming.strength : 'suggest';
  const action = String(incoming?.action ?? '').trim();
  if (action === '') return { ok: false, errors: ['missing_action'] };

  const nowIso = options.now ? new Date(options.now).toISOString() : new Date().toISOString();
  const draft = { type, action, condition: incoming.condition, strength, scope: incoming.scope ?? 'project' };
  const needs = ruleNeedsConfirmation(draft, mode);
  const structure = ruleStructure(draft);
  const rule = {
    id: ruleId(store),
    type,
    action,
    condition: incoming.condition,
    strength,
    authority: incoming.authority ?? 'model_suggestion',
    scope: incoming.scope ?? 'project',
    object: incoming.object ?? null,
    reason: incoming.reason ?? null,
    evidence: Array.isArray(incoming.evidence) ? incoming.evidence : [],
    status: needs ? 'candidate' : 'active',
    autoApproved: !needs,
    reviewMode: mode,
    structure: structure.status,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const origin = normalizeOrigin(incoming?.origin);
  if (origin !== null) rule.origin = origin;
  return { ok: true, rule, errors: [] };
}

export function approveRule(store, id, options = {}) {
  const rule = store.rules.find((entry) => entry.id === id);
  if (!rule) return { ok: false, error: 'rule_not_found' };
  rule.status = 'active';
  rule.autoApproved = true;
  rule.updatedAt = options.now ? new Date(options.now).toISOString() : new Date().toISOString();
  return { ok: true, rule };
}

/**
 * Disable a rule. This is a *status* change, not a delete: the rule and its
 * version are retained, matching the "adjudication never deletes" principle.
 */
export function withdrawRule(store, id, options = {}) {
  const rule = store.rules.find((entry) => entry.id === id);
  if (!rule) return { ok: false, error: 'rule_not_found' };
  rule.status = 'disabled';
  rule.validUntil = options.now ? new Date(options.now).toISOString() : new Date().toISOString();
  rule.updatedAt = rule.validUntil;
  return { ok: true, rule };
}

/**
 * Record a human adjudication of a conflict. The two rules are untouched; the
 * resolution only decides what the context carries from here on.
 */
export function resolveConflict(store, key, resolution, options = {}) {
  if (!RESOLUTIONS.includes(resolution)) return { ok: false, error: `invalid_resolution: ${resolution}` };
  const conflict = ruleConflicts(store.rules).find((entry) => entry.key === key);
  if (!conflict) return { ok: false, error: 'conflict_not_found' };
  const result = applyAdjudication(conflict, resolution);
  if (!result.ok) return result;
  const record = {
    key,
    resolution,
    a: conflict.a,
    b: conflict.b,
    actor: options.actor ?? 'manual',
    at: options.now ? new Date(options.now).toISOString() : new Date().toISOString(),
    note: result.note_text,
  };
  store.adjudications = [...(store.adjudications ?? []), record];
  return { ok: true, ...result, record };
}

/** Conflicts among the active rules, with any recorded adjudication attached. */
export function listConflicts(store) {
  const adjudications = Object.fromEntries((store.adjudications ?? []).map((entry) => [entry.key, entry.resolution]));
  return ruleConflicts(store.rules).map((conflict) => ({
    ...conflict,
    resolution: adjudications[conflict.key] ?? conflict.resolution,
  }));
}

/** Rules after applying all recorded adjudications. */
export function activeRules(store) {
  const adjudications = Object.fromEntries((store.adjudications ?? []).map((entry) => [entry.key, entry.resolution]));
  return compileRulesContext(store.rules, { adjudications });
}

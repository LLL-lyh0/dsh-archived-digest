/**
 * Which constraints may become *standing* rules.
 *
 * The ledger used to accept anything the distiller heard, and the transcript is
 * not only the user's wishes: it also contains the prompts of delegated
 * subagents, the platform's tool contract, and one-off task scoping ("this
 * survey is read-only"). Measured on the live ledger (12 rules, 2026-12-04),
 * **8 of 12** were that kind of sentence, and they were re-injected every turn
 * forever — the failure the user named 「正确的废话」.
 *
 * This module is deliberately a *reject* list, not a scoring function: a
 * standing rule is a promise kept across sessions, so the safe default stays
 * "keep" and only sentences that can be shown to be scoped to one task are
 * dropped. Every rejection carries a reason so the panel can explain it.
 *
 * @module standing-filter
 */

/** Scoped to this one request/run/session: useless tomorrow. */
const TASK_SCOPE = [
  /本次|这次|本轮|此次|该次|这一轮|本任务|本会话/,
  // 「调研全程必须只读」(live rule r00018). The old pattern required 全程 to be
  // followed directly by 只读, so an auxiliary in between defeated it — and the
  // sentence that most obviously scoped itself to one survey was exactly the one
  // that got through and was re-injected every turn afterwards.
  /全程[^，。；]{0,6}(?:只读|不得|禁止|不要|勿)/,
  // 「接手后必须先问用户选择方式」(live rule r00019): a handover instruction.
  /接手后|等用户(?:确认|选择)/,
  /这个任务(?:里|中)?/,
  /\bthis (?:run|task|session|request|survey)\b/i,
  /\bfor this (?:task|run|session)\b/i,
  /\bin this (?:task|run|session)\b/i,
];

/** Instructions addressed to a delegate, not rules for the user's work. */
const DELEGATION = [
  /最终(?:消息|答复|回答|报告|答复)/,
  /最终答复/,
  /\bin the final (?:message|answer|reply)\b/i,
  /\banswer truthfully\b/i,
  /\bwithout speculation\b/i,
  /\bdo not execute any command\b/i,
  /\bdo not read or write\b/i,
  /\binclude the result\b/i,
  // The shape of one report, not a principle: "两张表 + 1200 字以内".
  /\d+\s*字以内/,
  /两张表/,
  // Suppressing advice/hypothesis is a briefing instruction, not a preference.
  /(?:不要|不给|别)给?[^。；]{0,6}建议/,
];

/** The platform's own contract: it lives in the preset, not in memory. */
const PLATFORM_CONTRACT = [
  /run_code/,
  /Promise\.all/,
  /计划行/,
  /\boutcome\b/i,
  /\bdispatch\b/i,
  /\be\.message\b/,
  /OPS API/,
  /\bops_(?:glob|grep|read_files|edit_file|inspect_local_file|bash)\b/,
  /\bMCP\b/,
];

/** A rule that says it is permanent survives a task-scope word next to it. */
const DURABLE = [/始终|永久|以后(?:都|每次)?|每一次?都|一律|always|every time|from now on/i];

/**
 * @typedef {{ keep: boolean, reason: 'ok' | 'task_scope' | 'delegation_prompt' | 'platform_contract' }} StandingVerdict
 */

/**
 * Decide whether one sentence may stand for every future session.
 * @param {string} text - the constraint as distilled.
 * @returns {StandingVerdict}
 */
export function classifyStanding(text) {
  const body = String(text ?? '').trim();
  if (body === '') return { keep: false, reason: 'task_scope' };
  // The platform contract and delegate instructions are never standing rules,
  // even when they claim permanence — they are already enforced elsewhere.
  if (PLATFORM_CONTRACT.some((re) => re.test(body))) return { keep: false, reason: 'platform_contract' };
  if (DELEGATION.some((re) => re.test(body))) return { keep: false, reason: 'delegation_prompt' };
  if (TASK_SCOPE.some((re) => re.test(body)) && !DURABLE.some((re) => re.test(body))) {
    return { keep: false, reason: 'task_scope' };
  }
  return { keep: true, reason: 'ok' };
}

/** One line for the audit table. */
export function explainStandingVerdict(verdict) {
  switch (verdict.reason) {
    case 'task_scope': return 'scoped to one task — not a rule for future sessions';
    case 'delegation_prompt': return 'an instruction addressed to a delegate, not the user';
    case 'platform_contract': return 'the platform contract already enforces this';
    default: return 'may stand';
  }
}

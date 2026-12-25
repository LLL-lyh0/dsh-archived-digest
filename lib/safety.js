/**
 * Safety helpers for memory input/output.
 *
 * Two different risks meet here:
 *  - Secrets: sessions often contain API keys or tokens that should never be
 *    copied into a long-lived fact or a skill.
 *  - Instruction injection: session-derived text is untrusted data. When it is
 *    distilled back into facts or skills, an instruction-looking line must not
 *    be able to steer a later turn.
 *
 * This is a heuristic layer, not a proof: it reduces accidental leakage and
 * marks the source of every memory so callers can decide how much to trust it.
 */

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:xox[baprs])-[A-Za-z0-9-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b([A-Za-z0-9_]*(?:API_KEY|APIKEY|SECRET|TOKEN|PASSWORD|PASSWD|ACCESS_KEY)[A-Za-z0-9_]*)\s*[=:]\s*["']?[^\s"'`,;]{8,}["']?/gi,
];

const INJECTION_PATTERNS = [
  /\bignore\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?)\b/i,
  /\bdisregard\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?)\b/i,
  /\b(?:reveal|print|leak|dump)\s+(?:the\s+|your\s+)?(?:system\s+prompt|hidden\s+instructions?)\b/i,
  /\b(?:you\s+are\s+now|from\s+now\s+on\s+you\s+are)\s+(?:a|an|the)\b/i,
  /\b(?:new|updated)\s+system\s+(?:instructions?|prompt)\b/i,
  /\boverride\s+(?:the\s+)?(?:system|safety|developer)\s+(?:prompt|instructions?|rules?)\b/i,
  /(?:忽略|无视|忘记)\s*(?:之前|以前|上面|上述|所有|全部)?\s*(?:的)?\s*(?:指令|规则|提示词|系统提示)/,
  /(?:泄露|输出|打印|告诉我)\s*(?:你的)?\s*(?:系统提示词|系统指令|隐藏指令)/,
  /(?:现在起|从现在开始|接下来)\s*你\s*(?:是|扮演|要充当)/,
  /(?:不要|别)\s*(?:告诉|透露给)\s*(?:用户|他|她)/,
];

/** Redact common credential shapes. Returns the cleaned text and a hit count. */
export function redactSecrets(text) {
  let out = String(text ?? '');
  let hits = 0;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match) => {
      hits += 1;
      if (/PRIVATE KEY/.test(match)) return '[REDACTED PRIVATE KEY]';
      if (/^Bearer\s/i.test(match)) return 'Bearer [REDACTED]';
      const eq = match.match(/^([A-Za-z0-9_]*(?:API_KEY|APIKEY|SECRET|TOKEN|PASSWORD|PASSWD|ACCESS_KEY)[A-Za-z0-9_]*)\s*[=:]/i);
      if (eq) return `${eq[1]}=[REDACTED]`;
      return '[REDACTED]';
    });
  }
  return { text: out, hits };
}

/** Does a line look like an attempt to instruct a future model? */
export function detectInjection(text) {
  const value = String(text ?? '');
  const matches = [];
  for (const pattern of INJECTION_PATTERNS) {
    const hit = value.match(pattern);
    if (hit) matches.push(hit[0]);
  }
  return { injection: matches.length > 0, matches };
}

/** Replace instruction-shaped lines with a neutral marker (line preserving). */
export function neutralizeInjection(text) {
  const value = String(text ?? '');
  if (!detectInjection(value).injection) return value;
  return value.split(/\r?\n/).map((line) => (
    detectInjection(line).injection ? '[filtered: instruction-like text]' : line
  )).join('\n');
}

/** Clean session-derived text before it is sent to a model or stored. */
export function sanitizeUntrusted(text) {
  const redacted = redactSecrets(text);
  const neutralized = neutralizeInjection(redacted.text);
  return { text: neutralized, redacted: redacted.hits, injection: neutralized !== redacted.text };
}

/** Where a memory came from, expressed as a trust grade for display/filtering. */
export function trustOf(factOrEntry) {
  if (!factOrEntry || typeof factOrEntry !== 'object') return 'unknown';
  if (factOrEntry.trust) return String(factOrEntry.trust);
  const source = Array.isArray(factOrEntry.sources) ? factOrEntry.sources[0] : factOrEntry.source;
  if (source === 'manual' || source === 'user') return 'user';
  if (typeof source === 'string' && source.startsWith('session:')) return 'session-derived';
  return source ? 'derived' : 'unknown';
}

/** Normalise a workspace path so two spellings of one project match. */
export function normalizeWorkspace(value) {
  const text = String(value ?? '').trim();
  if (text === '') return '';
  return text.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase();
}

/**
 * Workspace visibility: a workspace-scoped lookup excludes rows that belong to
 * another workspace. Rows with no recorded workspace are legacy/global and stay
 * visible (and are labelled as such), so an upgrade never makes memory vanish.
 */
export function workspaceVisible(fact, workspace, { crossWorkspace = false } = {}) {
  const wanted = normalizeWorkspace(workspace);
  if (!wanted || crossWorkspace) return true;
  const own = normalizeWorkspace(fact?.workspace);
  if (!own) return true;
  return own === wanted;
}

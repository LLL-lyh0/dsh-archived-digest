/**
 * Turn a de-noised conversation transcript into a memory + a set of skills.
 *
 * Two design decisions worth stating, because both are easy to get wrong:
 *
 *  1. The model is asked for JSON and the reply is parsed leniently, but a
 *     parse failure is *reported*, never silently turned into an empty digest.
 *     A digest that quietly stores nothing is worse than one that fails loudly:
 *     the caller then deletes the log and the information is gone for good.
 *  2. Only user/assistant text reaches the prompt. Tool results in these logs
 *     run up to ~13 KB each and carry no reusable knowledge — feeding them in
 *     would triple the token bill to teach the model that `glob` printed a file
 *     list.
 */

import { completeWithFallback, parseJsonReply } from './llm.js';
import { similarity } from './relevance.js';
import { normalizeConstraints } from './standing.js';

const SYSTEM_PROMPT = `You compress one finished coding session into durable memory.

You receive a transcript excerpt: the user's requests and the assistant's replies. Tool output has already been removed.

Produce a JSON object, and nothing else. No prose before or after.

{
  "title": "<= 60 chars, what this session was actually about",
  "summary": "3-6 sentences. The single most useful paragraph a future reader could get.",
  "decisions": ["one line each: the decision, then why it was chosen"],
  "facts": ["one string each, e.g. StarGateModuleId: 420 (SVManager.cs:1463)"],
  "constraints": [
    {
      "action": "one sentence: the standing requirement the USER stated",
      "strength": "must | must_not | prefer",
      "evidence": "the user's own words, copied verbatim"
    }
  ],
  "openIssues": ["what was left unfinished or unknown, one line each"],
  "tags": ["2-6 short topical tags, kebab-case"],
  "skills": [
    {
      "name": "kebab-case-skill-name",
      "description": "one sentence: what capability this gives, used to decide relevance",
      "whenToUse": "concrete trigger conditions",
      "steps": ["ordered, concrete, reproducible steps"],
      "pitfalls": ["things that silently break, and the fix"],
      "verification": ["how to prove the work actually succeeded"]
    }
  ]
}

Rules:
- "skills" is [] when the session taught no transferable procedure. Do not invent
  a skill from a one-off question.
- Never write a skill that only records where a file lives; that is "facts".
- If a lesson below is already in the catalogue, reuse that exact "name" instead of
  coining a near-synonym. Two names for one lesson is a bug: the catalogue is
  injected into every prompt, so each redundant entry costs every future turn.
- "constraints" only carries requirements the USER stated about how the work is
  done — wording, structure, tools to avoid, checks that must run before a
  commit. Copy the user's own words into "evidence"; paraphrase the rule itself
  only enough to make it a single sentence. Never promote your own suggestion,
  and never invent a rule from a one-off request. [] is the normal answer.
- Preserve exact identifiers verbatim: file paths, function names, error codes,
  version numbers. Paraphrasing them destroys the memory's value.
- If the transcript is truncated, say so inside "openIssues" instead of guessing.
- Write in the language the user used.`;

/**
 * A much smaller prompt for the optional separate skill-extraction route.
 *
 * The split route exists so skills can be extracted by a cheaper/different
 * model without paying for the full summary prompt twice. It asks only for the
 * skill catalogue delta and keeps the bar deliberately high: a skill is a
 * reusable procedure, not a fact, a file location, or a one-off command.
 */
const SKILLS_ONLY_PROMPT = `You extract reusable skills from one coding session.

You receive a transcript excerpt (user requests and assistant replies; tool output was removed).

Produce a JSON object and nothing else:
{
  "skills": [
    {
      "name": "kebab-case-skill-name",
      "description": "one sentence: what capability this gives, used to decide relevance",
      "whenToUse": "concrete trigger conditions",
      "steps": ["ordered, concrete, reproducible steps"],
      "pitfalls": ["things that silently break, and the fix"],
      "verification": ["how to prove the work actually succeeded"]
    }
  ]
}

Rules:
- Emit a skill only for a reusable, executable procedure likely to be needed
  again. A one-off command, a project fact, or a file location is not a skill.
  When in doubt, return {"skills": []}.
- If a lesson below is already in the catalogue, reuse that exact "name" instead
  of coining a near-synonym.
- Preserve exact identifiers verbatim: file paths, function names, error codes,
  version numbers.
- Write in the language the user used.`;

/**
 * The nearest existing skills, as a prompt block.
 *
 * The distiller used to see the transcript and nothing else, so every session
 * invented its own name for whatever it had just learned. Measured on this
 * machine (2026-11-27): 526 skills, 480 of them never loaded once, and ten
 * `delegated-review-*` entries all teaching "the mnemon tools are not bound, so
 * report skipped instead of pretending to write". The model was not being lazy —
 * it had no way to know the lesson already existed.
 *
 * Ranking is by token overlap with the transcript, because a 526-entry dump would
 * cost more than the transcript itself. Truncation is deliberate: a partial list
 * still kills most of the duplication, and the write path folds what it misses.
 */
export function catalogueContext(skillIndex, text, { max = 36, maxChars = 2200 } = {}) {
  const entries = skillIndex?.entries ?? {};
  const haystack = String(text ?? '');
  const scored = [];
  for (const [slug, entry] of Object.entries(entries)) {
    const description = String(entry?.description ?? entry?.title ?? '');
    const score = similarity(description, haystack);
    if (score > 0) scored.push({ slug, description, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const lines = [];
  let used = 0;
  for (const item of scored.slice(0, max)) {
    const description = item.description.length > 80 ? `${item.description.slice(0, 78)}…` : item.description;
    const line = `- ${item.slug}: ${description}`;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines;
}

function clip(text, max) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n…[truncated]`;
}

export function buildUserPrompt(source, { maxChars = 14000 } = {}) {
  const parts = [];
  parts.push(`Session: ${source.sessionId ?? 'unknown'}`);
  if (source.title) parts.push(`Existing title: ${source.title}`);
  if (source.cwd) parts.push(`Working directory: ${source.cwd}`);
  const started = source.startedAt ?? source.createdAt;
  if (started) parts.push(`Started: ${typeof started === 'number' ? new Date(started).toISOString() : started}`);
  if (source.turns !== undefined) parts.push(`User turns: ${source.turns}`);
  if (Array.isArray(source.toolNames) && source.toolNames.length > 0) {
    parts.push(`Tools used: ${source.toolNames.slice(0, 30).join(', ')}`);
  }
  if (Array.isArray(source.existingSkills) && source.existingSkills.length > 0) {
    parts.push('', 'Skills already in the catalogue (nearest matches first; reuse a name verbatim if it is the same lesson):', ...source.existingSkills);
  }
  parts.push('', 'Transcript (oldest first; it may have been trimmed):', '');
  // `extractDigestSource` hands us a pre-trimmed transcript string; callers that
  // build their own source may pass blocks instead. Accept both.
  const body = typeof source.transcript === 'string' && source.transcript !== ''
    ? source.transcript
    : (source.blocks ?? []).map((block) => `${block.role === 'user' ? '用户' : '助手'}：${clip(block.text, 2600)}`).join('\n\n');
  parts.push(clip(body, maxChars));
  return parts.join('\n');
}

function asStringArray(value, limit = 24) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed !== '') out.push(trimmed);
    } else if (item && typeof item === 'object') {
      // Models sometimes emit {text: "..."} for list items. A {label, value}
      // pair is also common for facts, and dropping one half of it silently
      // loses the number the reader actually needed — so join both.
      const label = typeof item.label === 'string' ? item.label.trim() : '';
      const value = typeof item.value === 'string' ? item.value.trim() : '';
      if (label !== '' && value !== '') {
        out.push(`${label}: ${value}`);
      } else {
        const text = item.text ?? item.value ?? item.label;
        if (typeof text === 'string' && text.trim() !== '') out.push(text.trim());
      }
    }
    if (out.length >= limit) break;
  }
  return out;
}

export function normalizeDigest(parsed, source) {
  const raw = parsed && typeof parsed === 'object' ? parsed : {};
  const title = typeof raw.title === 'string' && raw.title.trim() !== ''
    ? raw.title.trim().slice(0, 120)
    : (source.title || source.sessionId || 'Archived session');
  const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
  const skills = Array.isArray(raw.skills)
    ? raw.skills
      .filter((skill) => skill && typeof skill === 'object')
      .map((skill) => ({
        name: typeof skill.name === 'string' && skill.name.trim() !== '' ? skill.name.trim() : (typeof skill.title === 'string' ? skill.title.trim() : ''),
        description: typeof skill.description === 'string' ? skill.description.trim() : '',
        whenToUse: typeof skill.whenToUse === 'string' ? skill.whenToUse.trim() : '',
        steps: asStringArray(skill.steps),
        pitfalls: asStringArray(skill.pitfalls),
        verification: asStringArray(skill.verification),
      }))
      // A skill with no actionable steps is a note, not a skill.
      .filter((skill) => skill.steps.length > 0 || skill.pitfalls.length > 0)
    : [];
  return {
    title,
    summary,
    decisions: asStringArray(raw.decisions, 16),
    facts: asStringArray(raw.facts, 24),
    constraints: normalizeConstraints(raw.constraints),
    openIssues: asStringArray(raw.openIssues, 12),
    tags: asStringArray(raw.tags, 8).map((tag) => tag.toLowerCase().replace(/\s+/g, '-')),
    skills,
  };
}

/**
 * Is this reply a JSON document that was cut off mid-flight?
 *
 * `PARSE_FAILED` is treated as permanent, and that is right for a model that
 * answered in prose. It is wrong for a reply that simply ran out of room: the
 * panel showed one session failing with a reply that starts `{"title":"修复
 * dsh-archived-digest ...` and then stops inside the summary string. Ten sessions
 * were retired that way, and every one of them was a budget problem -- halve the
 * transcript and the same session digests fine.
 *
 * The test is structural, not statistical: walk the text, track brace depth and
 * string state, and call it truncated when something is still open at the end.
 * Braces inside strings do not count, which is why this cannot be a parenthesis
 * count.
 */
export function looksTruncated(text) {
  const body = String(text ?? "").trim();
  if (body === "") return false;
  if (!/^[{[]/.test(body)) return false;
  const QUOTE = String.fromCharCode(34);
  const BACKSLASH = String.fromCharCode(92);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const ch of body) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === BACKSLASH) escaped = true;
      else if (ch === QUOTE) inString = false;
      continue;
    }
    if (ch === QUOTE) inString = true;
    else if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") depth -= 1;
  }
  return depth > 0 || inString;
}

/**
 * Distill one session.
 *
 * Returns `{ ok: true, digest, route, usage }` or
 * `{ ok: false, code, message, attempts }`. The caller is expected to keep the
 * session un-digested on failure so a retry is possible.
 */
export async function distillSession(llm, routes, source, { maxSourceChars = 14000, maxTokens = 2400, signal, skillsOnly = false } = {}) {
  if (!Array.isArray(routes) || routes.length === 0) {
    return { ok: false, code: 'NO_ROUTE', message: 'no llm route available; configure provider/model for this plugin' };
  }
  const user = buildUserPrompt(source, { maxChars: maxSourceChars });
  const result = await completeWithFallback(llm, routes, {
    system: skillsOnly ? SKILLS_ONLY_PROMPT : SYSTEM_PROMPT,
    user,
    maxTokens,
    purpose: 'archived-digest',
    // The archived session's own id doubles as the routing identity. Gateways that
    // need one (opencode answers 400 MissingSessionID without it) get it here;
    // providers that ignore it are unaffected.
    sessionId: typeof source?.sessionId === 'string' ? source.sessionId : undefined,
    signal,
  });
  if (!result.ok) {
    return { ok: false, code: result.code, message: result.message, attempts: result.attempts, capture: result.capture };
  }
  const parsed = parseJsonReply(result.text);
  if (parsed === null) {
    // Keep the raw reply so the failure can be inspected from the panel instead
    // of vanishing into a log line. `capture` records what the stream actually
    // contained (chunk types and per-block sizes), which is the only way to tell
    // "the model wrote prose" from "reasoning leaked into the text channel".
    // A reply that stops inside the JSON is a budget problem, not a model that
    // answered in prose: it must not be retired, it must be retried with less
    // input to summarise (the digester halves the transcript on this code).
    const truncated = looksTruncated(result.text);
    return {
      ok: false,
      code: truncated ? 'TRUNCATED_REPLY' : 'PARSE_FAILED',
      message: truncated
        ? `model reply was cut off at ${result.text.length} chars: ${result.text.slice(-120)}`
        : `model reply was not JSON: ${result.text.slice(0, 400)}`,
      raw: result.text,
      route: result.route,
      attempts: result.attempts,
      capture: result.capture,
    };
  }
  return {
    ok: true,
    digest: normalizeDigest(parsed, source),
    route: result.route,
    usage: result.usage,
    raw: result.text,
    capture: result.capture,
  };
}

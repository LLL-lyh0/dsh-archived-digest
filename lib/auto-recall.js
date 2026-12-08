/**
 * Auto-recall.
 *
 * The plugin's memory was never *used*: measured over 524 sessions and 74,779
 * tool calls on this machine, `working_memory` was called 34 times — 19 of them
 * my own probes, and exactly one genuine `recall` in real work. The cause is not
 * the retrieval quality; it is that the only trigger was the tool description's
 * own sentence, "use when the user asks about history or wants something
 * remembered". A model reading that never calls it while it is busy solving the
 * problem in front of it, which is precisely when a memory would be worth
 * having.
 *
 * So the memory pushes instead of waiting to be pulled: at the start of each
 * turn the current prompt is used as a query and whatever the ledger already
 * knows is appended to the turn as a user message. Pushing costs a fixed number
 * of tokens per turn, so the budget here is hard — everything in this module is
 * about keeping the injected text small and honest.
 *
 * The functions are pure on purpose: `scripts/hosttest.mjs` drives them without
 * a host, and the host half only decides *when* to call them.
 */

/** Source kind stamped on injected messages, so they can be recognised later. */
export const RECALL_KIND = 'plugin:dsh-archived-digest:auto-recall';

/** Plugin id, as it appears in `source.plugin`. */
export const RECALL_PLUGIN = 'dsh-archived-digest';

/** Heading the recall block uses for rules; the standing block repeats it. */
export const RULES_HEADING = '## 规则约束';

/**
 * True for messages this plugin injected.
 *
 * The digest reads session logs to build memories, so an injected block that is
 * not recognisable would be re-digested as if the user had typed it — the same
 * leak the transcript scrubber exists to prevent.
 */
export function isOwnSource(source) {
  if (!source || typeof source !== 'object') return false;
  return source.kind === RECALL_KIND || source.plugin === RECALL_PLUGIN;
}

function textOfContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

/**
 * The prompt to search with: the most recent real user message.
 *
 * Only the last one is used. Concatenating the whole history would let a topic
 * the user abandoned an hour ago outvote the question they are asking now, and
 * the query is also the only thing whose relevance is actually known.
 */
export function promptTextOf(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index];
    if (!message || message.role !== 'user') continue;
    if (isOwnSource(message.source)) continue;
    const text = textOfContent(message.content);
    if (text !== '') return text;
  }
  return '';
}

/**
 * Whether a prompt is worth a lookup.
 *
 * Short prompts ("继续", "ok", "1") carry no topic, and a query with no topic
 * returns whichever rows happen to share a character — the failure mode that
 * once made "技能合并" match a C# click handler. A recall that fires on those is
 * worse than no recall: it spends tokens and teaches the model to ignore the
 * block.
 */
/**
 * Boilerplate that says *how* to continue, not *what* to look up.
 *
 * The previous version rejected any prompt containing 继续/接着/关于…规范 —
 * which also killed real questions like "请继续做 unity 的碰撞检测" and
 * "接着处理 zstd 多帧解压" (measured 2026-12-06: both wrongly gated off).
 * A keyword blacklist cannot tell a continuation nudge from a continuation
 * WITH a subject, so instead strip the boilerplate and ask whether anything
 * retrievable remains.
 *
 * Each pattern must be anchored to a phrase, not a single character, so an
 * ordinary word like 继 or 续 in a technical term is left alone.
 */
const META_PHRASES = [
  /请?继续(?:执[行]*|完成|处理|做|修复)?/g,
  /接着(?:执[行]*|完成|处理|做)?/g,
  // Whole parenthetical carry-over clauses, not just the trigger word: the
  // remnant "的回复在…处…的地方" was itself long enough to pass the gate.
  /[（(](?:[^）)]*?(?:上一轮|前一轮|截断|输出上限|任务没有做完|流断开|超时|宿主退出|继续|接着|做完)[^）)]*?)[）)]/g,
  /上一轮|前一轮|上一[个次]|的回复|被截断|截断|输出上限|任务没有做完|流断开|超时|宿主退出|关机|模型响应|这一轮|本轮/g,
  /请?接着(?:把|将|做|完成)?/g,
  /(?:关于|针对).{0,20}?(?:插件|规范|记忆|召回|工作记忆)/g,
  /的(?:要求|规范|问题|情况)|按建议|请完成|做完|请接着|请继续/g,
];

/** Remove conversation boilerplate, leaving only the subject the user named. */
export function stripMetaText(text) {
  let out = String(text ?? '');
  for (const re of META_PHRASES) {
    // Patterns are global; reset lastIndex so repeated calls are deterministic.
    re.lastIndex = 0;
    out = out.replace(re, ' ');
  }
  // Drop the punctuation that only wrapped the boilerplate: （）()【】、，。
  return out.replace(/[（）()【】\[\]，,。！!；;：:、\s]+/g, ' ').trim();
}

export function shouldRecall(text, options = {}) {
  const minChars = Number.isFinite(options.minChars) ? options.minChars : 6;
  const trimmed = String(text ?? '').trim();
  if (trimmed.length < minChars) return false;
  // A bare slash command is an instruction to the host, not a question.
  if (/^\/[a-z][a-z-]*$/i.test(trimmed)) return false;
  // Pure punctuation / whitespace.
  if (!/[\p{L}\p{N}]/u.test(trimmed)) return false;
  // Structural gate: after removing the "how to continue" boilerplate, is there
  // still a subject left to look up? A bare continuation ("继续（…请接着…）")
  // empties out and is rejected; a real question keep its technical nouns and
  // is recalled. This replaces the keyword blacklist that also killed real
  // questions beginning with 继续/接着.
  const subject = stripMetaText(trimmed);
  // Require both raw length (so a one-character subject can't slip through) and
  // a CJK/Latin content unit — punctuation + spaces don't count as a topic.
  if (subject.replace(/[\s]/g, '').length < Math.min(4, minChars)) return false;
  if (!/[\p{L}\p{N}]/u.test(subject)) return false;
  return true;
}

const HEADER = [
  '## 工作记忆自动召回（archived-digest）',
  '以下是长期记忆里与当前问题可能相关的历史结论，不是本轮对话的内容。只在确实相关时采用；与当前代码、日志或事实冲突时，一律以现场为准。',
].join('\n');

const FOOTER = '（需要原文片段、更多条数或跨会话细节时调用 `memory_recall`。）';

/**
 * Wrap a rendered recall block in the header/footer and hold it to `maxChars`.
 *
 * Truncation happens at a line boundary and says so. Silently cutting mid
 * sentence is how a block starts reading as a conclusion the source never
 * reached — and the footer still tells the model where the rest is.
 */
/**
 * Drop one `## heading` section from a markdown block.
 *
 * The recall block carries its own rules section, and the standing block
 * carries the same rules. Injecting both was harmless in a test and expensive
 * in reality: the model read the same five constraints twice, in two different
 * formats, in the same message.
 */
export function dropSection(text, heading) {
  const source = String(text ?? '');
  const at = source.indexOf(heading);
  if (at === -1) return source;
  const rest = source.slice(at + heading.length);
  const next = rest.indexOf('\n## ');
  const tail = next === -1 ? '' : rest.slice(next);
  return (source.slice(0, at) + tail).trim();
}

export function composeRecallBlock(body, options = {}) {
  const maxChars = Number.isFinite(options.maxChars) ? Math.max(200, options.maxChars) : 1400;
  // When the standing block already carries the rules, the copy inside the
  // recall block is a duplicate — drop it rather than paying for it twice.
  const stripped = options.dropRules === true ? dropSection(body, RULES_HEADING) : body;
  const text = String(stripped ?? '').trim();
  if (text === '') return '';
  const budget = Math.max(0, maxChars - HEADER.length - FOOTER.length - 8);
  if (text.length <= budget) return `${HEADER}\n\n${text}\n\n${FOOTER}`;
  const cut = text.slice(0, budget);
  const newline = cut.lastIndexOf('\n');
  // Only honour the line break when it does not throw away most of the budget.
  const kept = (newline > budget * 0.5 ? cut.slice(0, newline) : cut).trimEnd();
  return `${HEADER}\n\n${kept}\n\n…（内容超出本轮预算，已截断）\n\n${FOOTER}`;
}

/**
 * Build the injected message.
 *
 * `createUserMessage` is the host's own constructor and is preferred — it owns
 * identity and normalisation, and a hand-built object can drift from it. It is
 * a peer dependency that resolves inside the profile but not inside a bare
 * checkout, and `scripts/hosttest.mjs` imports this plugin from the checkout, so
 * the constructor is optional and the plain shape is the fallback. Both carry
 * the same `source`, which is what later passes key on to recognise their own
 * output.
 */
export function buildRecallMessage(text, options = {}) {
  const source = { kind: RECALL_KIND, plugin: RECALL_PLUGIN, form: 'auto-recall' };
  if (typeof options.createUserMessage === 'function') {
    return options.createUserMessage({ content: [{ type: 'text', text }], source });
  }
  return {
    id: options.id ?? `auto-recall-${Date.now().toString(36)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source,
  };
}

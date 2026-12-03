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
export function shouldRecall(text, options = {}) {
  const minChars = Number.isFinite(options.minChars) ? options.minChars : 6;
  const trimmed = String(text ?? '').trim();
  if (trimmed.length < minChars) return false;
  // A bare slash command is an instruction to the host, not a question.
  if (/^\/[a-z][a-z-]*$/i.test(trimmed)) return false;
  // Pure punctuation / whitespace.
  if (!/[\p{L}\p{N}]/u.test(trimmed)) return false;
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

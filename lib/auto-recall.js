/**
 * Injected messages.
 *
 * The plugin appends one user message to a turn when it has something to say
 * before the model acts: the session's standing rules (a rule set behind the
 * prompt must survive compaction without needing a similarity match) and, when
 * the prompt points at one, the skill that applies.
 *
 * Memory itself is pull-only: nothing from the ledger is composed into a turn
 * any more. The model calls `memory_recall` when it wants history, and
 * `memory_write` when it has a conclusion worth keeping.
 *
 * What still matters here is recognisability. The digest reads session logs, and
 * an injected message that looked like a user turn would be re-digested as one;
 * so every message built here carries `source.kind = RECALL_KIND`, and
 * `promptTextOf` (which decides what the next turn points at) skips anything
 * wearing that stamp.
 */

/** Source kind stamped on injected messages, so they can be recognised later. */
export const RECALL_KIND = 'plugin:dsh-archived-digest:auto-recall';

/** Plugin id, as it appears in `source.plugin`. */
export const RECALL_PLUGIN = 'dsh-archived-digest';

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
 * The turn's own words: the most recent real user message.
 *
 * Only the last one is used. Concatenating the whole history would let a subject
 * the user abandoned an hour ago outvote the one they are asking about now, and
 * it is the only message whose relevance is actually known.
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

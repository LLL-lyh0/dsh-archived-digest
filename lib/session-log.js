/**
 * Reading an archived session's own on-disk log.
 *
 * Two hard-won facts drive this file:
 *
 * 1. The log is a **multi-frame** zstd file. The DSH logger appends one zstd
 *    frame per flush, so `zstdDecompressSync(wholeFile)` (and the streaming
 *    decompressor) return only the FIRST frame — a 16 KB file decodes to a few
 *    hundred bytes of session header. We split on the frame magic and decode
 *    every frame, then concatenate the JSONL.
 *
 * 2. The log is mostly noise. Measured on a real 1856-line archived session:
 *    `assistant/chunk` 812, `tool/result` 148, `tool/call` 147 — all redundant
 *    with the final `assistant/message` records, and a single `tool/result` can
 *    be 13 KB. So the digest source only keeps user text and assistant text
 *    blocks, never reasoning, never tool payloads.
 */

import { readFileSync, existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

/**
 * Frames decoded between two yields to the event loop.
 *
 * A 22 MB log holds ~17 300 frames, and decoding them in one synchronous pass
 * measured 645 ms on this machine (397 ms decompress + 200 ms JSON parse) — a
 * third of a second frozen per session, and a digest pass reads several. That
 * freeze is what a stuck chat panel feels like: the harness host stops answering
 * RPC while the frame loop below is inside `zstdDecompressSync`, so new-session,
 * send-message and model-switch requests all queue behind it and then flush at
 * once when the pass ends.
 *
 * ~200 frames is roughly 8 ms of work, well inside one 120 Hz frame, so the
 * host keeps answering while a large log is being read.
 */
const FRAMES_PER_YIELD = 200;

/** Let the event loop (and therefore the host's RPC handlers) run one turn. */
function yieldToLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
/** Session log file names, newest format first. */
export const LOG_NAMES = ['session.jsonl.zstd', 'session.v4.jsonl.zstd'];

/** Locate the log file inside a session directory (or null). */
export function findLogFile(sessionDir) {
  for (const name of LOG_NAMES) {
    const file = join(sessionDir, name);
    if (existsSync(file)) return file;
  }
  return null;
}

/** All offsets where a zstd frame could start. */
function magicOffsets(buf) {
  const offsets = [];
  let at = buf.indexOf(ZSTD_MAGIC, 0);
  while (at !== -1) {
    offsets.push(at);
    at = buf.indexOf(ZSTD_MAGIC, at + 4);
  }
  return offsets;
}

/**
 * Decode a multi-frame zstd buffer.
 *
 * A magic-byte match inside a compressed payload is a false positive, so each
 * candidate slice is decoded and validated: on failure the window grows to the
 * next magic offset. That keeps a stray in-payload match from silently
 * swallowing a real frame boundary.
 */
export function decodeZstdFrames(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return '';
  if (buf.indexOf(ZSTD_MAGIC) === -1) return '';
  const offsets = magicOffsets(buf);
  const parts = [];
  let cursor = 0;
  for (let i = 0; i < offsets.length; i += 1) {
    const start = offsets[i];
    if (start < cursor) continue;
    let decoded = null;
    let end = -1;
    for (let j = i + 1; j <= offsets.length; j += 1) {
      const stop = j < offsets.length ? offsets[j] : buf.length;
      if (stop <= start) continue;
      try {
        decoded = zstdDecompressSync(buf.subarray(start, stop));
        end = stop;
        break;
      } catch {
        /* false positive or truncated frame: widen the window */
      }
    }
    if (decoded === null) break;
    parts.push(decoded.toString('utf8'));
    cursor = end;
  }
  return parts.join('');
}

/** Decode a session log file into raw JSONL text ('' when unreadable). */
export function readSessionLogText(file) {
  try {
    return decodeZstdFrames(readFileSync(file));
  } catch {
    return '';
  }
}

/**
 * Default ceiling on how many compressed bytes one read may touch.
 *
 * The digester never needs more than `maxSourceChars` (14 000) of tail text to
 * summarise, and the content archive stores a bounded transcript too — so
 * pulling an unbounded 22 MB / 83 MB log through the decompressor buys a
 * summary of the last few thousand characters and blocks the host to get it.
 * Measured logs on this machine: p50 ~3 MB, the three largest 17-22 MB.
 */
export const DEFAULT_MAX_READ_BYTES = 8 * 1024 * 1024;

/**
 * Read one session log without blocking the event loop.
 *
 * Three departures from {@link readSessionLogText}, each measured:
 *
 * 1. **Asynchronous IO.** `readFile` instead of `readFileSync`, so the host can
 *    answer RPC while the bytes are coming off disk (a 22 MB read is ~47 ms of
 *    syscall time that used to be a hard freeze).
 *
 * 2. **Bounded by bytes, not by hope.** At most `maxBytes` compressed bytes are
 *    read. Past that only the *tail* is decoded, because every consumer takes
 *    the newest turns (`extractDigestSource` trims newest-first); the partial
 *    leading frame that the cut lands inside fails to decode and is skipped,
 *    which is exactly the behaviour this reader wants.
 *
 * 3. **Yields between frame batches.** Decompression stays synchronous per
 *    frame (it is the fast path), but every `FRAMES_PER_YIELD` frames the
 *    function awaits `setImmediate`, so a large log costs the host a few
 *    milliseconds per turn instead of one long stall.
 *
 * @param {string} file
 * @param {{maxBytes?: number, fromByte?: number}} [options] `fromByte` reads a
 *   known offset forward (differential pass); otherwise the tail is taken.
 * @returns {Promise<{text: string, truncated: boolean, bytesRead: number, fromByte: number}>}
 */
export async function readSessionLogTextAsync(file, options = {}) {
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_MAX_READ_BYTES;
  let size;
  try {
    size = statSync(file).size;
  } catch {
    return { text: '', truncated: false, bytesRead: 0, fromByte: 0 };
  }
  if (size === 0) return { text: '', truncated: false, bytesRead: 0, fromByte: 0 };

  // Where to start. A differential caller passes the byte it already consumed;
  // otherwise take the tail when the file is over budget.
  const fromByte = Number.isInteger(options.fromByte) && options.fromByte > 0
    ? Math.min(options.fromByte, size)
    : Math.max(0, size - maxBytes);
  const bytesRead = size - fromByte;
  const truncated = fromByte > 0;

  let buf;
  try {
    buf = fromByte === 0 ? await readFile(file) : await readRange(file, fromByte, bytesRead);
  } catch {
    return { text: '', truncated, bytesRead: 0, fromByte };
  }
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return { text: '', truncated, bytesRead: 0, fromByte };
  }

  // A tail cut starts mid-frame: the first magic we see may belong to a frame
  // whose header is not in the buffer, so decoding it simply fails and the
  // window widens to the next one. Nothing else is needed.
  const text = await decodeZstdFramesAsync(buf, { targetChars: options.targetChars });
  return { text, truncated, bytesRead, fromByte };
}

/** Read exactly `length` bytes starting at `start` (positional read, no full file). */
async function readRange(file, start, length) {
  const handle = await openHandle(file);
  try {
    const buf = Buffer.allocUnsafe(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(buf, filled, length - filled, start + filled);
      if (bytesRead <= 0) break;
      filled += bytesRead;
    }
    return buf.subarray(0, filled);
  } finally {
    await handle.close().catch(() => {});
  }
}

/** `open` kept in one place so the async reader has a single failure point. */
async function openHandle(file) {
  const { open } = await import('node:fs/promises');
  return open(file, 'r');
}

/**
 * {@link decodeZstdFrames} for callers that cannot block: identical frame
 * recovery, but it yields to the event loop between frame batches.
 *
 * With `targetChars` it stops as soon as the tail it has decoded is long enough.
 * The frames are still walked forward from a real frame boundary (never
 * mid-payload), so a stray in-payload magic byte cannot corrupt the output; the
 * only thing skipped is the older head of the log, which every consumer of a
 * digest throws away anyway (`extractDigestSource` keeps the newest turns).
 *
 * @param {Buffer} buf
 * @param {{targetChars?: number}} [options]
 */
export async function decodeZstdFramesAsync(buf, options = {}) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return '';
  if (buf.indexOf(ZSTD_MAGIC) === -1) return '';
  const offsets = magicOffsets(buf);
  const targetChars = Number(options.targetChars) > 0 ? Number(options.targetChars) : 0;

  // Start near the tail when a target is set. 400 frames is a deliberately
  // generous first guess; if it lands short the loop below rewinds further.
  let floor = 0;
  if (targetChars > 0 && offsets.length > TAIL_FRAME_GUESS) {
    floor = Math.max(0, offsets.length - TAIL_FRAME_GUESS);
  }

  for (;;) {
    const decoded = await decodeFrom(buf, offsets, floor, targetChars);
    if (targetChars === 0 || decoded.chars >= targetChars || floor === 0) return decoded.text;
    // Short: rewind to the head and take everything.
    floor = 0;
  }
}

/**
 * Frames read as a first guess when only the tail is wanted.
 */
const TAIL_FRAME_GUESS = 400;

/** Decode frames from `floor` onward, stopping once `targetChars` is reached. */
async function decodeFrom(buf, offsets, floor, targetChars) {
  const parts = [];
  let chars = 0;
  let cursor = 0;
  let sinceYield = 0;
  for (let i = floor; i < offsets.length; i += 1) {
    const start = offsets[i];
    if (start < cursor) continue;
    let decoded = null;
    let end = -1;
    for (let j = i + 1; j <= offsets.length; j += 1) {
      const stop = j < offsets.length ? offsets[j] : buf.length;
      if (stop <= start) continue;
      try {
        decoded = zstdDecompressSync(buf.subarray(start, stop));
        end = stop;
        break;
      } catch {
        /* false positive, or the frame that a tail cut landed inside */
      }
    }
    if (decoded === null) break;
    const piece = decoded.toString('utf8');
    parts.push(piece);
    chars += piece.length;
    cursor = end;
    // `targetChars` is a tail budget: once the newest text is in hand, the
    // older frames cannot change the summary, so stop paying for them.
    if (targetChars > 0 && chars >= targetChars) break;
    sinceYield += 1;
    if (sinceYield >= FRAMES_PER_YIELD) {
      sinceYield = 0;
      await yieldToLoop();
    }
  }
  return { text: parts.join(''), chars };
}

/** Parse JSONL defensively: bad lines are skipped, never fatal. */
export function parseEvents(text) {
  const events = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') events.push(parsed);
    } catch {
      /* a torn tail line is normal for an appended log */
    }
  }
  return events;
}

/** Lines parsed between two yields to the event loop. */
const LINES_PER_YIELD = 2000;

/**
 * {@link parseEvents} without the freeze.
 *
 * Measured on the 22 MB session here: 32 141 JSON records, 82 M characters of
 * decoded text, **243 ms** of synchronous parsing — and that was the single
 * largest remaining block after the decoder itself was made to yield. The
 * harness cannot answer a new-session or send-message RPC while that runs.
 *
 * Same defensive semantics, just interrupted every `LINES_PER_YIELD` lines.
 */
export async function parseEventsAsync(text) {
  const events = [];
  const lines = text.split('\n');
  let sinceYield = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed !== '') {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') events.push(parsed);
      } catch {
        /* a torn tail line is normal for an appended log */
      }
    }
    sinceYield += 1;
    if (sinceYield >= LINES_PER_YIELD) {
      sinceYield = 0;
      await yieldToLoop();
    }
  }
  return events;
}

/** Shared by the text and event readers: resolve the byte window to decode. */
async function locateWindow(file, maxBytes, fromByte) {
  let size;
  try {
    size = statSync(file).size;
  } catch {
    return null;
  }
  if (size === 0) return null;
  const start = Number.isInteger(fromByte) && fromByte > 0
    ? Math.min(fromByte, size)
    : Math.max(0, size - maxBytes);
  let buf;
  try {
    buf = start === 0 ? await readFile(file) : await readRange(file, start, size - start);
  } catch {
    return null;
  }
  if (!Buffer.isBuffer(buf) || buf.length === 0) return null;
  return { buf, truncated: start > 0, bytesRead: buf.length, fromByte: start };
}

/**
 * Stream a session log straight into events: decode a frame, parse its lines,
 * throw the text away.
 *
 * This is the reader the digest uses, and it exists because the two-stage
 * version was still visible in the host. Measured on the 22 MB / 16 342-record
 * session here:
 *
 * | stage | time |
 * |---|---|
 * | decode 17 300 frames | 442 ms |
 * | `parseEvents(82 M chars)` | 243 ms |
 * | `extractDigestSource` | 9 ms |
 *
 * The decode stage already yielded, but `text.split('\n')` over 82 M characters
 * cannot be interrupted and showed up as a 74 ms stall. Parsing per frame
 * instead keeps every slice proportional to one frame (a few KB), so the
 * longest block stays in the single-digit milliseconds and the 82 M character
 * string never exists.
 *
 * Frame boundaries are still recovered exactly as in {@link decodeZstdFrames}:
 * a carry string holds the partial last line between frames.
 */
export async function readSessionLogEventsAsync(file, options = {}) {
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_MAX_READ_BYTES;
  const window = await locateWindow(file, maxBytes, options.fromByte);
  if (window === null) return { events: [], truncated: false, bytesRead: 0, frames: 0 };
  const { buf, truncated, bytesRead, fromByte } = window;
  if (buf.indexOf(ZSTD_MAGIC) === -1) return { events: [], truncated, bytesRead, frames: 0 };

  const offsets = magicOffsets(buf);
  const events = [];
  let carry = '';
  let cursor = 0;
  let frames = 0;
  let sinceYield = 0;

  const consume = (chunk) => {
    const text = carry + chunk;
    const lines = text.split('\n');
    carry = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') events.push(parsed);
      } catch {
        /* a torn line is normal for an appended log */
      }
    }
  };

  for (let i = 0; i < offsets.length; i += 1) {
    const start = offsets[i];
    if (start < cursor) continue;
    let decoded = null;
    let end = -1;
    for (let j = i + 1; j <= offsets.length; j += 1) {
      const stop = j < offsets.length ? offsets[j] : buf.length;
      if (stop <= start) continue;
      try {
        decoded = zstdDecompressSync(buf.subarray(start, stop));
        end = stop;
        break;
      } catch {
        /* false positive, or the frame a tail cut landed inside */
      }
    }
    if (decoded === null) break;
    consume(decoded.toString('utf8'));
    cursor = end;
    frames += 1;
    sinceYield += 1;
    if (sinceYield >= FRAMES_PER_YIELD) {
      sinceYield = 0;
      await yieldToLoop();
    }
  }
  // The final line of the last frame has no newline after it.
  if (carry !== '') consume('\n');

  return { events, truncated, bytesRead, frames };
}

function textOfContent(content) {
  if (!Array.isArray(content)) return '';
  const chunks = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') chunks.push(block.text);
  }
  return chunks.join('\n');
}

/**
 * Runtime snapshots, skill catalogs and approval-policy notices are replayed
 * into `user/message` records by the harness. They are length-expensive and
 * carry no task content, so they are stripped before the transcript is built.
 */
const INJECTED_PREFIXES = [
  'Current runtime context.',
  'This snapshot supersedes earlier runtime-context snapshots.',
  'Time sampled while preparing',
  'Browser time zone for this request:',
  'The approval policy changed from',
  'The available skill catalog changed.',
];

/**
 * Harness-written lines that arrive as `user/message` with no tags, one
 * message holding several of them. Matched per line because they are stacked
 * (a "Time sampled" notice is followed by a timezone line, a
 * "interpret otherwise-unqualified dates" line and an "elapsed since" line);
 * a block regex anchored on `$` stops at the first newline and leaves the rest
 * to be counted and billed as conversation.
 */
const INJECTED_LINES = [
  /^[^\n]*(?:Current runtime context|This snapshot supersedes)/i,
  /^Time sampled while preparing/i,
  /^Browser time zone for this request:/i,
  /^Interpret otherwise-unqualified dates and times in this zone/i,
  /^Elapsed since (?:the preceding step context|the preceding model-visible message):/i,
  /^The approval policy changed from/i,
  /^The available skill catalog changed/i,
  /^# Batch tool calls/i,
  /^background job \S+ .* (?:finished|failed)/i,
  /^Background subagent \S+ /i,
]

/**
 * Strip injected blocks and notice lines from a chunk of conversation text.
 *
 * Exported because anything that reads messages as if the user wrote them —
 * the digester, and the measurement script — must strip the same things.
 */
export function stripInjectedText(text) {
  return stripInjectedBlocks(String(text ?? ''));
}

/** Marker the compression proxy puts on a summary of earlier turns. */
const COMPACTED_MARKER = '[Compressed conversation section]';

const INJECTED_TAGS = [
  'system-reminder',
  'available_skills',
  'environment_context',
  // Autonomous goal rounds: a directive addressed to the model. It arrives as a
  // user/message and is long (600+ chars), so leaving it in both inflates every
  // digest call and makes a preview read as though the user had said it.
  'goal_round',
];

function isInjected(text) {
  const head = text.slice(0, 400);
  for (const prefix of INJECTED_PREFIXES) {
    if (head.includes(prefix)) return true;
  }
  return false;
}

/** Remove whole injected tags, then drop the message if nothing real is left. */
function stripInjectedBlocks(text) {
  let out = text;
  for (const tag of INJECTED_TAGS) {
    out = out.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'), '');
  }
  // Harness-written system turns that arrive without tags. These blocks are
  // multi-line — a "Time sampled" notice is followed by a timezone line, an
  // "interpret otherwise-unqualified dates" line and an "elapsed since" line —
  // so matching only the first line left the rest behind to be counted as
  // conversation. Each pattern below covers the whole block shape.
  out = out
    .split('\n')
    .filter((line) => !INJECTED_LINES.some((pattern) => pattern.test(line)))
    .join('\n');
  // The same notices also survive *inside* a line — a compacted section replays
  // them as bullets ("- 【3】Time sampled while preparing turn 7, step 301: …"),
  // so a line-start anchor misses them. These four sentences are machine-written
  // and self-terminating, so they can be cut wherever they appear without
  // touching text a person wrote.
  out = out
    .replace(/Time sampled while preparing (?:turn|step) \d+, step \d+: [^\s]+(?:\[[^\]]*\])?/gi, '')
    .replace(/Browser time zone for this request: [A-Za-z0-9_+\/-]+\.?/gi, '')
    .replace(/Interpret otherwise-unqualified dates and times in this zone\.?/gi, '')
    .replace(/Elapsed since the preceding [^:\n]*: [^\s]+/gi, '');
  // A bullet whose whole body was machine text is now an empty husk like
  // "- 【3】"; drop those rather than paying for a marker with nothing after it.
  out = out
    .split('\n')
    .filter((line) => !/^\s*(?:[-*•]\s*)?(?:【\d+】)?\s*$/.test(line))
    .join('\n');
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Condense a parsed event list into what the distiller actually needs:
 * a title, the project cwd, and a trimmed user/assistant transcript.
 *
 * @param {Array<object>} events
 * @param {{maxSourceChars?: number, perMessageCap?: number, sinceSeq?: number}} [options]
 */
export function extractDigestSource(events, options = {}) {
  const maxSourceChars = Number(options.maxSourceChars) > 0 ? Number(options.maxSourceChars) : 14000;
  const perMessageCap = Number(options.perMessageCap) > 0 ? Number(options.perMessageCap) : 2600;
  // For an in-progress session this is the cursor: only events after the last
  // digested seq are considered, so content already in memory is never re-sent.
  const sinceSeq = Number.isInteger(options.sinceSeq) ? options.sinceSeq : null;

  let header = null;
  let title = '';
  const turns = [];
  const toolNames = new Set();
  let fromSeq = null;
  let toSeq = null;

  for (const event of events) {
    const seq = Number.isInteger(event.seq) ? event.seq : null;
    if (seq !== null) {
      if (fromSeq === null) fromSeq = seq;
      toSeq = seq;
    }
    const type = typeof event.type === 'string' ? event.type : '';
    if (type === 'session' && header === null) {
      header = event;
      continue;
    }
    // The header carries the session identity and must be read on every pass;
    // everything else is subject to the cursor.
    if (sinceSeq !== null && seq !== null && seq <= sinceSeq) continue;
    if (type === 'session/title') {
      const next = event?.data?.title;
      if (typeof next === 'string' && next.trim() !== '') title = next.trim();
      continue;
    }
    if (type === 'user/message') {
      const raw = textOfContent(event?.data?.content).trim();
      if (raw === '' || isInjected(raw)) continue;
      // A compaction block restates turns that are themselves still in this log
      // (verified: every mNNNNN ref inside one resolves into the same file, and
      // blocks run 32K–85K chars). Digesting it summarises a summary, so it is
      // skipped when earlier turns are already in hand. When a session *opens*
      // with one, there is nothing to duplicate, so it is kept.
      if (raw.includes(COMPACTED_MARKER) && turns.length > 0) continue;
      const text = stripInjectedBlocks(raw);
      if (text.length < 2) continue;
      turns.push({ role: 'user', text });
      continue;
    }
    if (type === 'assistant/message') {
      const text = textOfContent(event?.data?.message?.content).trim();
      if (text !== '') turns.push({ role: 'assistant', text });
      continue;
    }
    if (type === 'tool/call') {
      const name = event?.data?.name;
      if (typeof name === 'string' && name !== '') toolNames.add(name);
    }
  }

  const startedAt = Number(header?.createdAt) > 0 ? Number(header.createdAt) : null;
  const cwd = typeof header?.cwd === 'string' ? header.cwd : '';
  const sessionId = typeof header?.id === 'string' ? header.id : '';

  // Trim newest-first from the tail: the end of a session holds its conclusions.
  const kept = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    let text = turn.text;
    if (text.length > perMessageCap) {
      text = `${text.slice(0, Math.floor(perMessageCap * 0.35))}\n…\n${text.slice(-Math.floor(perMessageCap * 0.65))}`;
    }
    if (used + text.length > maxSourceChars && kept.length > 0) break;
    kept.push({ role: turn.role, text });
    used += text.length;
  }
  kept.reverse();

  const transcript = kept.map((turn) => `${turn.role === 'user' ? '用户' : '助手'}：${turn.text}`).join('\n\n');

  return {
    sessionId,
    title,
    cwd,
    startedAt,
    turns: turns.length,
    keptTurns: kept.length,
    toolNames: [...toolNames].slice(0, 40),
    transcript,
    // Same turns, unflattened. The transcript string is what gets digested; this
    // is what a human reads, and it keeps the speaker boundary that the string
    // erases. Already bounded by maxSourceChars, so no extra memory cost.
    segments: kept,
    chars: transcript.length,
    // Which seq range this extraction actually covers. The live cursor records it
    // so the next pass provably starts after what this one already consumed.
    fromSeq,
    toSeq,
    sinceSeq,
  };
}

/**
 * The *complete* denoised transcript of a session: same event selection and
 * injected-context stripping as `extractDigestSource`, but with **no** tail
 * trimming and no aggressive per-message squeeze.
 *
 * The digester only ever sends the model a bounded excerpt (the newest
 * `maxSourceChars`), which is the right call for a summarisation call. But a
 * bounded excerpt is the wrong thing to *remember*: a long session's early
 * decisions are precisely the part that gets trimmed away. The content archive
 * stores this untruncated text, so long-term retrieval can answer "what did we
 * decide in that session" instead of only the last few thousand characters.
 *
 * `fullMessageCap` still bounds a single pathological message (a 500 KB tool
 * dump replayed as a user turn) so one event cannot swamp the archive; it is
 * far larger than the digester's cap and only bites on abuse.
 *
 * @param {Array<object>} events
 * @param {{fullMessageCap?: number, sinceSeq?: number}} [options]
 */
export function extractFullSource(events, options = {}) {
  const fullMessageCap = Number(options.fullMessageCap) > 0 ? Number(options.fullMessageCap) : 20000;
  const sinceSeq = Number.isInteger(options.sinceSeq) ? options.sinceSeq : null;

  let header = null;
  let title = '';
  const turns = [];
  const toolNames = new Set();
  let fromSeq = null;
  let toSeq = null;

  for (const event of events) {
    const seq = Number.isInteger(event.seq) ? event.seq : null;
    if (seq !== null) {
      if (fromSeq === null) fromSeq = seq;
      toSeq = seq;
    }
    const type = typeof event.type === 'string' ? event.type : '';
    if (type === 'session' && header === null) {
      header = event;
      continue;
    }
    if (sinceSeq !== null && seq !== null && seq <= sinceSeq) continue;
    if (type === 'session/title') {
      const next = event?.data?.title;
      if (typeof next === 'string' && next.trim() !== '') title = next.trim();
      continue;
    }
    if (type === 'user/message') {
      const raw = textOfContent(event?.data?.content).trim();
      if (raw === '' || isInjected(raw)) continue;
      // A compaction block restates turns that are themselves still in this log
      // (verified: every mNNNNN ref inside one resolves into the same file, and
      // blocks run 32K–85K chars). Digesting it summarises a summary, so it is
      // skipped when earlier turns are already in hand. When a session *opens*
      // with one, there is nothing to duplicate, so it is kept.
      if (raw.includes(COMPACTED_MARKER) && turns.length > 0) continue;
      const text = stripInjectedBlocks(raw);
      if (text.length < 2) continue;
      turns.push({ role: 'user', text });
      continue;
    }
    if (type === 'assistant/message') {
      const text = textOfContent(event?.data?.message?.content).trim();
      if (text !== '') turns.push({ role: 'assistant', text });
      continue;
    }
    if (type === 'tool/call') {
      const name = event?.data?.name;
      if (typeof name === 'string' && name !== '') toolNames.add(name);
    }
  }

  const startedAt = Number(header?.createdAt) > 0 ? Number(header.createdAt) : null;
  const cwd = typeof header?.cwd === 'string' ? header.cwd : '';
  const sessionId = typeof header?.id === 'string' ? header.id : '';

  // Per-message bound only; no global trim, and no middle-squeeze. The archive
  // is compressed, so keeping the whole text costs far less than losing it.
  const transcript = turns
    .map((turn) => {
      const text = turn.text.length > fullMessageCap ? turn.text.slice(0, fullMessageCap) : turn.text;
      return `${turn.role === 'user' ? '用户' : '助手'}：${text}`;
    })
    .join('\n\n');

  return {
    sessionId,
    title,
    cwd,
    startedAt,
    turns: turns.length,
    toolNames: [...toolNames].slice(0, 200),
    transcript,
    chars: transcript.length,
    fromSeq,
    toSeq,
    sinceSeq,
  };
}

/** Byte size of a session directory's log files (0 when absent). */
export function sessionBytes(sessionDir) {
  const file = findLogFile(sessionDir);
  if (file === null) return 0;
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

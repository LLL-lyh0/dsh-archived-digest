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
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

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

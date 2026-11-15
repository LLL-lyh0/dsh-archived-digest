/**
 * Long-term retention of the *full* conversation.
 *
 * The digest pipeline is deliberately lossy: it sends a bounded excerpt to the
 * model and stores only the structured result (summary / decisions / facts /
 * skills). That is exactly right for a summarisation call, and exactly wrong
 * for memory. After a session is digested and its log reclaimed, the only copy
 * of the original conversation is gone — and the part of a long session the
 * model never saw (the earliest turns, the middle of an over-cap message) is
 * unrecoverable.
 *
 * This module closes that hole. For every digested session it stores the
 * complete, denoised transcript (user + assistant text, injected runtime noise
 * stripped) as a zstd-compressed file under `content/`, plus a small index
 * entry. Compression matters: a session that occupies 5 MB of multi-frame
 * logs (most of it redundant streaming chunks and tool payloads) compresses to
 * a few tens of kilobytes of clean prose.
 *
 * The archive is a *retrieval* store, not a replacement for the digest: the
 * summary/facts/topics stay the coarse, clustered, high-signal layer, and the
 * archive is the deep layer a query can drill into when it needs the original
 * wording. Nothing here deletes or mutates the digest.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import {
  paths,
  ensureStore,
  sessionSlug,
  writeFileAtomic,
  readJsonOr,
  dirSize,
  TMP_SUFFIX,
} from './memory-store.js';

/** `<root>/content` — one compressed transcript per digested session. */
export function contentDir(storeRoot) {
  return paths(storeRoot).content;
}

export function contentIndexFile(storeRoot) {
  return path.join(contentDir(storeRoot), 'index.json');
}

/** The compressed transcript file for a session id. */
export function contentFile(storeRoot, sessionId) {
  return path.join(contentDir(storeRoot), `${sessionSlug(sessionId)}.txt.zstd`);
}

/** Atomic binary write: tmp + rename, so a crash cannot leave a half file. */
async function writeBufferAtomic(target, buffer) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}${TMP_SUFFIX}`;
  await fs.writeFile(tmp, buffer);
  await fs.rename(tmp, target);
}

/** Read an index whose shape is `{ version, updatedAt, entries: {} }`. */
export async function readContentIndex(storeRoot) {
  const index = await readJsonOr(contentIndexFile(storeRoot), null);
  if (!index || typeof index.entries !== 'object' || index.entries === null) {
    return { version: 1, updatedAt: null, entries: {} };
  }
  return { version: 1, updatedAt: index.updatedAt ?? null, entries: { ...index.entries } };
}

/** Persist one content-index entry. */
export async function writeContentEntry(storeRoot, entry) {
  const index = await readContentIndex(storeRoot);
  index.entries[entry.sessionId] = entry;
  index.updatedAt = new Date().toISOString();
  await writeFileAtomic(contentIndexFile(storeRoot), `${JSON.stringify(index, null, 2)}\n`);
  return index;
}

/** Look up a single content-index entry (or null). */
export async function contentEntryFor(storeRoot, sessionId) {
  const index = await readContentIndex(storeRoot);
  return index.entries[sessionId] ?? null;
}

/**
 * Store the full transcript of one digested session.
 *
 * `extracted` is what `lib/session-log.js`'s `extractFullSource` returned. The
 * caller owns the log decode; this function only writes the archive and its
 * index entry. Writing is idempotent in the useful sense: an unchanged
 * transcript does not rewrite the file (so a second digest of the same session
 * does not churn bytes), but a genuinely new or longer transcript replaces it.
 *
 * @returns {Promise<{ok: boolean, sessionId: string, file: string, bytes: number, chars: number, replaced: boolean, skipped?: boolean}>}
 */
export async function archiveTranscript(storeRoot, { sessionId, extracted, digestedAt, workspace, cwd, createdAt, title, live = false }) {
  const file = contentFile(storeRoot, sessionId);
  const previous = await contentEntryFor(storeRoot, sessionId);
  const text = String(extracted?.transcript ?? '');
  const nextChars = text.length;
  const nextToSeq = Number.isInteger(extracted?.toSeq) ? extracted.toSeq : null;
  // Already archived and nothing new arrived since the last write: keep bytes.
  if (
    previous
    && Number(previous.chars) === nextChars
    && (nextToSeq === null || Number(previous.toSeq) === nextToSeq)
  ) {
    return { ok: true, sessionId, file, bytes: Number(previous.bytes) || 0, chars: nextChars, replaced: false, skipped: true };
  }

  const payload = JSON.stringify({
    sessionId,
    title: extracted?.title ?? title ?? previous?.title ?? null,
    cwd: extracted?.cwd || cwd || null,
    workspace: workspace ?? previous?.workspace ?? null,
    sessionCreatedAt: (Number(extracted?.startedAt) > 0 ? new Date(extracted.startedAt).toISOString() : null) ?? createdAt ?? previous?.sessionCreatedAt ?? null,
    archivedAt: digestedAt ?? previous?.archivedAt ?? new Date().toISOString(),
    live: live === true,
    turns: Number(extracted?.turns) || 0,
    toolNames: Array.isArray(extracted?.toolNames) ? extracted.toolNames.slice(0, 200) : [],
    fromSeq: Number.isInteger(extracted?.fromSeq) ? extracted.fromSeq : null,
    toSeq: nextToSeq,
    transcript: text,
  });
  const compressed = zstdCompressSync(Buffer.from(payload, 'utf8'));
  await writeBufferAtomic(file, compressed);

  const entry = {
    sessionId,
    title: extracted?.title ?? title ?? previous?.title ?? null,
    file: path.relative(paths(storeRoot).root, file).split(path.sep).join('/'),
    bytes: compressed.length,
    chars: nextChars,
    turns: Number(extracted?.turns) || 0,
    cwd: extracted?.cwd || cwd || null,
    workspace: workspace ?? previous?.workspace ?? null,
    sessionCreatedAt: (Number(extracted?.startedAt) > 0 ? new Date(extracted.startedAt).toISOString() : null) ?? createdAt ?? previous?.sessionCreatedAt ?? null,
    archivedAt: digestedAt ?? previous?.archivedAt ?? new Date().toISOString(),
    live: live === true,
    fromSeq: Number.isInteger(extracted?.fromSeq) ? extracted.fromSeq : null,
    toSeq: nextToSeq,
    toolNames: Array.isArray(extracted?.toolNames) ? extracted.toolNames.slice(0, 200) : [],
  };
  await writeContentEntry(storeRoot, entry);
  return { ok: true, sessionId, file, bytes: compressed.length, chars: nextChars, replaced: true };
}

/**
 * Read back one archived transcript as plain text.
 *
 * Returns `{ ok:false, code:'NOT_ARCHIVED' }` when the session has no archive,
 * so a caller can distinguish "we never kept the content" from a read error.
 */
export async function readArchivedTranscript(storeRoot, sessionId) {
  const file = contentFile(storeRoot, sessionId);
  try {
    const buffer = await fs.readFile(file);
    const text = zstdDecompressSync(buffer).toString('utf8');
    const parsed = JSON.parse(text);
    return { ok: true, sessionId, title: parsed.title ?? null, transcript: parsed.transcript ?? '', entry: await contentEntryFor(storeRoot, sessionId) };
  } catch {
    return { ok: false, code: 'NOT_ARCHIVED', sessionId, file };
  }
}

/** All archived transcripts, newest first. */
export async function listArchives(storeRoot) {
  const index = await readContentIndex(storeRoot);
  return Object.values(index.entries ?? {}).sort((a, b) =>
    String(b.archivedAt ?? '').localeCompare(String(a.archivedAt ?? '')),
  );
}

/** Archive size + count, for the overview and the cleanup gate. */
export async function contentStats(storeRoot) {
  const index = await readContentIndex(storeRoot);
  const entries = index.entries ?? {};
  return {
    sessions: Object.keys(entries).length,
    bytes: await dirSize(contentDir(storeRoot)),
    updatedAt: index.updatedAt ?? null,
    archivedSessions: Object.keys(entries),
  };
}

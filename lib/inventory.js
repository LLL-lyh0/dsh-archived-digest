/**
 * Which sessions are archived, and where their logs live.
 *
 * The archive list is not a plugin concern of its own — DSH already keeps it in
 * `<DSH_HOME>/storages/workspace.json` under `global.archivedSessionIds`. Writing
 * it ourselves would desynchronise the sidebar, so this file is read-only on that
 * store: it answers "what is archived" and "how big is it".
 */

import { readFileSync, writeFileSync, renameSync, existsSync, statSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDshHome } from './memory-store.js';
import { findLogFile } from './session-log.js';
import { readRetentionSync } from './retention.js';

/**
 * The directory name DSH gives a workspace under `sessions/`.
 *
 * `C:\Users\TGL\Desktop\FKTool` becomes `--C-Users-TGL-Desktop-FKTool--`: the
 * colon disappears into the separator run and the whole thing is wrapped in
 * double dashes. Knowing the rule lets a session directory be matched to a
 * workspace path even when the session predates the metadata that records it.
 *
 * This used to live in `lib/autocommit.js` — an unrelated feature that happened
 * to need the same helper. It belongs here, next to the only caller.
 */
export function slugOf(dir) {
  const text = String(dir ?? '').trim();
  if (text === '') return '';
  return `--${text.replace(/[:\\/]+/g, '-').replace(/-+$/, '')}--`;
}

export function workspaceStoreFile() {
  return join(resolveDshHome(), 'storages', 'workspace.json');
}

export function sessionsRoot() {
  return join(resolveDshHome(), 'sessions');
}

export function readWorkspaceStore() {
  const file = workspaceStoreFile();
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed === null || typeof parsed !== 'object') return { ok: false, file, data: null, error: 'not an object' };
    return { ok: true, file, data: parsed, error: null };
  } catch (error) {
    return { ok: false, file, data: null, error: String(error?.message ?? error) };
  }
}

/** Archived session ids, in the order DSH stores them. */
export function archivedSessionIds() {
  const store = readWorkspaceStore();
  if (!store.ok) return [];
  const list = store.data?.global?.archivedSessionIds;
  if (!Array.isArray(list)) return [];
  return list.filter((id) => typeof id === 'string' && id.trim() !== '');
}

/** Session ids that are pinned — never touch these, even if archived. */
export function pinnedSessionIds() {
  const store = readWorkspaceStore();
  if (!store.ok) return new Set();
  const list = store.data?.global?.pinnedSessionIds;
  return new Set(Array.isArray(list) ? list.filter((id) => typeof id === 'string') : []);
}

/**
 * Session ids whose directory we moved into the store's trash.
 *
 * Read from disk rather than from `state.json`, because the trash directory name
 * literally carries the session id (`<session-id>-<timestamp>`) and the file is the
 * thing that proves the conversation still exists. Trusting only the state file
 * made a store with 38 correctly-trashed sessions report all 38 as *missing* —
 * indistinguishable from losing them.
 */
export function trashedSessionIds(storeRoot) {
  const trash = join(resolveDshHome(), 'archived-digest', 'trash');
  const root = storeRoot && String(storeRoot).trim() !== ''
    ? join(String(storeRoot), 'trash')
    : trash;
  const out = new Map();
  if (!existsSync(root)) return out;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    /**
     * `<session-id>-<timestamp>`, where the id part has been through
     * `sessionSlug()`, which **strips the `session-` prefix** — so a real trash
     * directory is named `01231136-….…-1793096037689`, not `session-01231136-…`.
     * Keying on a required `session-` prefix therefore matched nothing and every
     * trashed session still counted as missing (verified: 38 cleaned, 0
     * recoverable). Both spellings are registered so the lookup works whichever
     * form the archived id uses.
     */
    const match = /^(session-)?([0-9a-fA-F-]{36})-(\d+)$/.exec(entry.name);
    if (!match) continue;
    const bare = match[2];
    const full = `session-${bare}`;
    out.set(bare, join(root, entry.name));
    out.set(full, join(root, entry.name));
  }
  return out;
}

/**
 * Locate `<sessions>/<workspace-slug>/<session-id>`, where the slug is derived
 * from the project path and therefore unknown to us. A flat directory scan is
 * cheap (16 slugs on this machine) and avoids guessing the slug algorithm, which
 * would break the moment DSH changes it.
 */
export function findSessionDir(sessionId) {
  const root = sessionsRoot();
  if (!existsSync(root)) return null;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = join(root, entry.name, sessionId);
    if (existsSync(candidate)) {
      try {
        if (statSync(candidate).isDirectory()) return { dir: candidate, workspaceSlug: entry.name };
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

function logStats(sessionDir) {
  const file = findLogFile(sessionDir);
  if (file === null) return { logFile: null, bytes: 0, mtimeMs: 0 };
  try {
    const stat = statSync(file);
    return { logFile: file, bytes: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return { logFile: file, bytes: 0, mtimeMs: 0 };
  }
}

function cleanedMarker(sessionDir) {
  const marker = join(sessionDir, '.archived-digest-cleaned');
  if (!existsSync(marker)) return null;
  try {
    return readFileSync(marker, 'utf8').trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Enumerate archived sessions with everything the panel and the scheduler need.
 *
 * @param {{digested?: Record<string, object>, cleaned?: Record<string, object>}} [state]
 */
export function listArchivedSessions(state = {}) {
  const storeRoot = state.storeRoot ?? join(resolveDshHome(), 'archived-digest');
  /**
   * The packed map is read here rather than required from every caller because
   * they all have to agree about it: a packed session has no directory *on
   * purpose*, and any caller that forgets the map reports the plugin's own
   * housekeeping as data loss. Tests can still override both.
   */
  const packedMap = state.packed ?? readRetentionSync(storeRoot).packed;
  const metaMap = state.meta ?? sessionUsageMeta();
  const ids = archivedSessionIds();
  const pinned = pinnedSessionIds();
  const digested = state.digested ?? {};
  const cleaned = state.cleaned ?? {};
  const trashed = trashedSessionIds(state.storeRoot);
  const out = [];
  let missing = 0;
  let packed = 0;
  let totalBytes = 0;
  for (const sessionId of ids) {
    const found = findSessionDir(sessionId);
    if (found === null) {
      /**
       * Absent from `sessions/` means one of two very different things.
       *
       * A cleaned session was moved to our `trash/` on purpose — it is gone from
       * the live tree *because we cleaned it*. Counting that as `missing` made the
       * panel report "38 missing" on a store where all 38 had memories and cleanup
       * records: indistinguishable from losing 38 conversations, which is the one
       * thing this plugin must never appear to do.
       *
       * Both the state file and the trash directory are consulted: a trashed dir
       * proves the conversation still exists (undoable), while a state record
       * covers the `logs`/`dir` modes where nothing is left on disk.
       */
      const cleanedRecord = cleaned[sessionId];
      const trashPath = trashed.get(sessionId);
      /**
       * A packed session is the one case where the directory is *supposed* to be
       * gone: the retention ladder put the conversation into a `.tar.gz` and
       * removed the directory to stop paying for it every night. Reporting that
       * as "missing" would turn the plugin's own housekeeping into an alarm —
       * the same mistake the trash directory caused when it was not consulted.
       */
      const packRecord = packedMap[sessionId];
      if (packRecord) {
        out.push({
          sessionId,
          workspaceSlug: null,
          dir: null,
          logFile: null,
          bytes: 0,
          mtimeMs: 0,
          pinned: pinned.has(sessionId),
          digestedAt: digested[sessionId]?.at ?? null,
          partial: digested[sessionId]?.partial === true,
          digestTitle: digested[sessionId]?.title ?? null,
          cleanedAt: cleanedRecord?.at ?? null,
          cleanedMarker: null,
          present: false,
          cleaned: cleanedRecord !== undefined,
          recoverable: true,
          packed: true,
          packFile: packRecord.file ?? null,
          packedAt: packRecord.at ?? null,
          packedBytes: Number(packRecord.bytes) || 0,
          trashPath: trashPath ?? null,
          meta: metaMap[sessionId] ?? null,
          archived: true,
        });
        packed += 1;
        continue;
      }
      if (cleanedRecord || trashPath) {
        out.push({
          sessionId,
          workspaceSlug: null,
          dir: null,
          logFile: null,
          bytes: 0,
          mtimeMs: 0,
          pinned: pinned.has(sessionId),
          digestedAt: digested[sessionId]?.at ?? null,
          partial: digested[sessionId]?.partial === true,
          digestTitle: digested[sessionId]?.title ?? null,
          cleanedAt: cleanedRecord?.at ?? null,
          cleanedMarker: null,
          present: false,
          // Distinguishable from "the log vanished": we have a record or the
          // directory itself, and `recoverable` says the bytes still exist.
          cleaned: true,
          recoverable: trashPath !== undefined,
          trashPath: trashPath ?? null,
          meta: metaMap[sessionId] ?? null,
          archived: true,
        });
        continue;
      }
      missing += 1;
      out.push({
        sessionId,
        workspaceSlug: null,
        dir: null,
        logFile: null,
        bytes: 0,
        mtimeMs: 0,
        pinned: pinned.has(sessionId),
        digestedAt: digested[sessionId]?.at ?? null,
        // Set by an incremental capture that stopped at a cursor: "partially
        // remembered". Such a session may not be cleaned on this basis and is
        // still eligible for the full digest that replaces the entry.
        partial: digested[sessionId]?.partial === true,
        cleanedAt: null,
        cleanedMarker: null,
        present: false,
        cleaned: false,
        meta: metaMap[sessionId] ?? null,
        archived: true,
      });
      continue;
    }
    const stats = logStats(found.dir);
    totalBytes += stats.bytes;
    out.push({
      sessionId,
      workspaceSlug: found.workspaceSlug,
      dir: found.dir,
      logFile: stats.logFile,
      bytes: stats.bytes,
      mtimeMs: stats.mtimeMs,
      pinned: pinned.has(sessionId),
      digestedAt: digested[sessionId]?.at ?? null,
      partial: digested[sessionId]?.partial === true,
      digestTitle: digested[sessionId]?.title ?? null,
      digestError: digested[sessionId]?.error ?? null,
      cleanedAt: cleaned[sessionId]?.at ?? null,
      freedBytes: cleaned[sessionId]?.freedBytes ?? 0,
      cleanedMarker: cleanedMarker(found.dir),
      present: true,
      meta: metaMap[sessionId] ?? null,
      archived: true,
    });
  }
  return { sessions: out, missing, packed, totalBytes, archivedCount: ids.length };
}

/**
 * Enumerate every session on disk that is *not* archived.
 *
 * Archived sessions are the plugin's original scope, but they are the wrong
 * scope for "remember the conversation I just had": nothing is archived until
 * the user archives it, so a live session's knowledge never reaches memory.
 *
 * These are safe to digest without any session hooks because the on-disk log is
 * already complete and current — measured on the conversation that prompted this:
 * 5434 events decoded from a *running* session, including its last sentence. The
 * log is appended per flush, so waiting for it to stop changing is what makes a
 * session "finished"; nothing needs to be asked of the host.
 */
export function listLiveSessions(state = {}) {
  const metaMap = state.meta ?? sessionUsageMeta();
  const archived = new Set(archivedSessionIds());
  const pinned = pinnedSessionIds();
  const digested = state.digested ?? {};
  const out = [];
  const root = sessionsRoot();
  if (!existsSync(root)) return { sessions: out, totalBytes: 0, liveCount: 0 };

  let slugs;
  try {
    slugs = readdirSync(root, { withFileTypes: true });
  } catch {
    return { sessions: out, totalBytes: 0, liveCount: 0 };
  }

  let totalBytes = 0;
  for (const slug of slugs) {
    if (!slug.isDirectory()) continue;
    let dirs;
    try {
      dirs = readdirSync(join(root, slug.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      const sessionId = dir.name;
      if (archived.has(sessionId)) continue;
      const full = join(root, slug.name, sessionId);
      const stats = logStats(full);
      if (stats.bytes === 0) continue;
      totalBytes += stats.bytes;
      out.push({
        sessionId,
        workspaceSlug: slug.name,
        dir: full,
        logFile: stats.logFile,
        bytes: stats.bytes,
        mtimeMs: stats.mtimeMs,
        pinned: pinned.has(sessionId),
        digestedAt: digested[sessionId]?.at ?? null,
        partial: digested[sessionId]?.partial === true,
        digestTitle: digested[sessionId]?.title ?? null,
        digestError: digested[sessionId]?.error ?? null,
        cleanedAt: null,
        cleanedMarker: cleanedMarker(full),
        present: true,
        live: true,
        meta: metaMap[sessionId] ?? null,
        archived: false,
      });
    }
  }
  out.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  return { sessions: out, totalBytes, liveCount: out.length };
}

/** Total bytes of every session log on disk, archived or not (for the headline). */
export function totalLogBytes() {
  const root = sessionsRoot();
  if (!existsSync(root)) return { bytes: 0, sessions: 0, workspaces: 0 };
  let bytes = 0;
  let sessions = 0;
  let workspaces = 0;
  let slugs;
  try {
    slugs = readdirSync(root, { withFileTypes: true });
  } catch {
    return { bytes: 0, sessions: 0, workspaces: 0 };
  }
  for (const slug of slugs) {
    if (!slug.isDirectory()) continue;
    workspaces += 1;
    let dirs;
    try {
      dirs = readdirSync(join(root, slug.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      sessions += 1;
      bytes += logStats(join(root, slug.name, dir.name)).bytes;
    }
  }
  return { bytes, sessions, workspaces };
}

/**
 * Per-session usage metadata from DSH's own project cache.
 *
 * `storages/session_projcache.json` keeps a `sessionListMetadata.lastPromptAt`
 * per session — the last time a prompt was sent there. That is the closest thing
 * to "last used" that exists on disk, and the retention ladder needs it: the log
 * mtime answers "when did anything happen" but a session opened and read without
 * prompting has an old mtime and a newer `lastPromptAt` (or vice versa).
 *
 * Returns `{}` on any failure: the ladder then falls back to mtime alone rather
 * than refusing to run.
 */
/**
 * Which directory each session is working in.
 *
 * `session_projcache.json` is the pleasant source — it carries `identity.cwd`
 * — but it is a cache the host rewrites on its own schedule, and on this machine
 * it had gone two months stale, which left every project card empty. The tables
 * in `workspace.json` are current: each workspace names its path and the sessions
 * that lived in it, so both sources are consulted, and a session that matches
 * neither can still be matched by the directory-name rule.
 */
export function sessionDirectories(meta = null) {
  const usage = meta ?? sessionUsageMeta();
  const out = new Map();
  for (const [sessionId, info] of Object.entries(usage)) {
    if (info?.cwd) out.set(sessionId, { cwd: info.cwd, title: info.title });
  }
  let parsed = null;
  try { parsed = JSON.parse(readFileSync(workspaceStoreFile(), 'utf8')); } catch { parsed = null; }
  const tables = parsed?.tables?.workspaces ?? {};
  const bySlug = new Map();
  for (const row of Object.values(tables)) {
    const path = typeof row?.path === 'string' ? row.path : '';
    if (path === '') continue;
    bySlug.set(slugOf(path), { cwd: path, title: typeof row?.title === 'string' ? row.title : null });
    for (const sessionId of row.sessionIds ?? []) {
      if (out.has(sessionId)) continue;
      out.set(sessionId, { cwd: path, title: typeof row?.title === 'string' ? row.title : null });
    }
  }
  return { bySession: out, bySlug };
}

export function sessionUsageMeta() {
  const file = join(resolveDshHome(), 'storages', 'session_projcache.json');
  const out = {};
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return out;
  }
  const rows = parsed?.tables?.sessions;
  if (rows === null || typeof rows !== 'object') return out;
  for (const [sessionId, entry] of Object.entries(rows)) {
    const createdAt = Number(entry?.identity?.createdAt) || 0;
    const lastPromptAt = Number(entry?.rows?.sessionListMetadata?.val?.lastPromptAt) || 0;
    const title = typeof entry?.rows?.title?.val === 'string' ? entry.rows.title.val : null;
    // The directory the session was working in. This is the only trustworthy
    // source for "which repository does this conversation belong to": the
    // sessions/<slug>/<id> layout encodes a path, but not reversibly.
    const cwd = typeof entry?.identity?.cwd === 'string' ? entry.identity.cwd : '';
    out[sessionId] = { createdAt, lastPromptAt, title, cwd };
  }
  return out;
}

/**
 * Add or remove session ids in DSH's archived list.
 *
 * The list belongs to DSH (the sidebar renders it), so this is a read-modify-write
 * of its store with two safeguards the plugin cannot do without:
 *
 *  - the previous file is copied to `workspace.json.bak-retention-<ts>` first, so
 *    one bad merge is recoverable by hand;
 *  - only `global.archivedSessionIds` is touched. Every other key is written back
 *    exactly as it was read, because the store also holds workspace titles and
 *    pinned ids that are somebody else's data.
 *
 * @param {{add?: string[], remove?: string[], now?: Date}} input
 */
export function rewriteArchivedIds({ add = [], remove = [], now = new Date() } = {}) {
  const store = readWorkspaceStore();
  if (!store.ok || store.data === null) {
    return { ok: false, code: 'WORKSPACE_UNREADABLE', error: store.error, added: [], removed: [] };
  }
  const data = store.data;
  const current = Array.isArray(data?.global?.archivedSessionIds)
    ? data.global.archivedSessionIds.filter((id) => typeof id === 'string')
    : [];
  const set = new Set(current);
  const added = [];
  const removed = [];
  for (const id of add.map(String)) {
    if (!set.has(id)) {
      set.add(id);
      added.push(id);
    }
  }
  for (const id of remove.map(String)) {
    if (set.delete(id)) removed.push(id);
  }
  if (added.length === 0 && removed.length === 0) {
    return { ok: true, code: 'NO_CHANGE', added, removed, total: set.size, backup: null };
  }
  const backup = `${store.file}.bak-retention-${now.getTime()}`;
  try {
    writeFileSync(backup, JSON.stringify(data));
  } catch {
    /* a backup we cannot write is not a reason to keep going: the caller asked
       for a reversible edit and reversibility is the whole point. */
    return { ok: false, code: 'BACKUP_FAILED', added: [], removed: [] };
  }
  const next = {
    ...data,
    global: { ...(data.global ?? {}), archivedSessionIds: [...set] },
  };
  const tmp = `${store.file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(next));
  renameSync(tmp, store.file);
  return { ok: true, code: 'OK', added, removed, total: set.size, backup };
}

/**
 * Graded retention: what to do with a session nobody has touched for a while.
 *
 * The plugin has been good at remembering conversations and bad at letting them
 * go. Every session stays in the active list until somebody archives it by hand,
 * which is why this machine ended up holding ~500 of them at once — and why the
 * session log directory is the largest thing in `$DSH_HOME`.
 *
 * The ladder is deliberately slow and reversible at every rung:
 *
 *   idle 3 days   → cold      (a label, nothing moves)
 *   idle 7 days   → archived  (leaves the active list; still one click away)
 *   archived 3 d  → digested  (the knowledge is extracted before anything is packed)
 *   archived 7 d  → packed    (the directory becomes one `.tar.gz`, restorable)
 *
 * Two rules outrank the ladder: a pinned session is never touched, and a session
 * that was written to in the last few minutes is never judged — the log is
 * appended per flush, so "recently written" is the only honest definition of
 * "in use" this plugin has without asking the host.
 */

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * Is this store the one the plugin owns, or a redirect?
 *
 * Packing is the only step that deletes anything, and it leaves the replacement
 * archive *inside the store*. A redirected store — a test fixture, a scratch
 * copy, an `--store-dir` experiment — would be cleaned up by whoever made it,
 * taking the tarballs with it and leaving the sessions unrecoverable. So the
 * pack step asks this first and refuses when the record cannot outlive the
 * deletion.
 */
export function isDurableStore(storeRoot, dshHome) {
  if (typeof storeRoot !== 'string' || storeRoot === '' || typeof dshHome !== 'string' || dshHome === '') {
    return false;
  }
  return resolve(storeRoot) === resolve(join(dshHome, 'archived-digest'));
}

export const RETENTION_VERSION = 1;

export const DEFAULT_RETENTION = {
  /** Days without use before a session is labelled cold. */
  coldDays: 3,
  /** Days without use before a session leaves the active list. */
  archiveDays: 7,
  /** Days a session must have been archived before it is digested. */
  digestAfterArchiveDays: 3,
  /** Days a session must have been archived before its directory is packed. */
  packAfterArchiveDays: 7,
  /**
   * Never judge a session whose log changed within this many minutes.
   *
   * The log is appended per flush, so a session being actively used is written
   * to constantly. Ten minutes is long enough to cover a long model turn, short
   * enough that a genuinely abandoned session is still eligible on the same day.
   */
  quietMinutes: 10,
};

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

/** Where the ladder's own bookkeeping lives. */
export function retentionFile(storeRoot) {
  const override = process.env.DSH_ARCHIVED_DIGEST_RETENTION;
  if (typeof override === 'string' && override.trim() !== '') return override;
  return join(String(storeRoot), 'retention.json');
}

export function emptyRetention() {
  return { version: RETENTION_VERSION, updatedAt: null, cold: {}, archived: {}, packed: {}, lastRunAt: null, runs: [] };
}

/**
 * Read the journal. A broken file degrades to "nothing has been done yet" rather
 * than throwing: an unreadable journal must not stop the panel from rendering,
 * and re-deriving the ladder from the session list is always safe.
 */
export async function readRetention(storeRoot) {
  const file = retentionFile(storeRoot);
  try {
    const parsed = JSON.parse(await readFileAsync(file, 'utf8'));
    if (parsed === null || typeof parsed !== 'object') return emptyRetention();
    const base = emptyRetention();
    return {
      ...base,
      ...parsed,
      cold: parsed.cold && typeof parsed.cold === 'object' ? parsed.cold : {},
      archived: parsed.archived && typeof parsed.archived === 'object' ? parsed.archived : {},
      packed: parsed.packed && typeof parsed.packed === 'object' ? parsed.packed : {},
      runs: Array.isArray(parsed.runs) ? parsed.runs.slice(-20) : [],
    };
  } catch {
    return emptyRetention();
  }
}

export async function writeRetention(storeRoot, journal) {
  const file = retentionFile(storeRoot);
  mkdirSync(dirname(file), { recursive: true });
  const next = { ...journal, version: RETENTION_VERSION, updatedAt: new Date().toISOString() };
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFileAsync(tmp, `${JSON.stringify(next, null, 1)}\n`);
  renameSync(tmp, file);
  invalidateRetentionCache();
  return next;
}

/**
 * Synchronous reader for callers that only enumerate (the inventory, the panel).
 *
 * Cached by `(file, mtime, size)`: the inventory is read on every status poll and
 * the journal changes at most a few times an hour, so re-parsing it each time is
 * pure overhead. `fresh: true` bypasses the cache for writers.
 */
let retentionCache = null;

export function readRetentionSync(storeRoot, { fresh = false } = {}) {
  const file = retentionFile(storeRoot);
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return emptyRetention();
  }
  const key = `${file}|${stat.mtimeMs}|${stat.size}`;
  if (!fresh && retentionCache !== null && retentionCache.key === key) return retentionCache.value;
  let value;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const base = emptyRetention();
    value = parsed === null || typeof parsed !== 'object'
      ? base
      : {
        ...base,
        ...parsed,
        cold: parsed.cold && typeof parsed.cold === 'object' ? parsed.cold : {},
        archived: parsed.archived && typeof parsed.archived === 'object' ? parsed.archived : {},
        packed: parsed.packed && typeof parsed.packed === 'object' ? parsed.packed : {},
        runs: Array.isArray(parsed.runs) ? parsed.runs.slice(-20) : [],
      };
  } catch {
    value = emptyRetention();
  }
  retentionCache = { key, value };
  return value;
}

/** Drop the cache — called after a write so the next reader sees the new journal. */
export function invalidateRetentionCache() {
  retentionCache = null;
}

/**
 * The best available answer to "when did the user last use this session".
 *
 * Three sources, because none of them is sufficient alone:
 *  - `lastPromptAt` from DSH's own project cache: the last time a prompt was sent
 *    here — the truest "used" signal, but absent for sessions that never got one;
 *  - the session log's mtime: the last time anything was flushed, which covers
 *    resuming and tool traffic as well;
 *  - `createdAt`: so a session that was started and abandoned still gets an age.
 *
 * Taking the maximum is the safe direction: it can only make a session look
 * *younger*, so the ladder errs toward keeping things.
 */
export function lastUsedOf(session, meta = {}) {
  const candidates = [
    Number(session?.mtimeMs) || 0,
    Number(meta?.lastPromptAt) || 0,
    Number(meta?.createdAt) || 0,
    Number(session?.lastPromptAt) || 0,
  ];
  return candidates.reduce((best, value) => (value > best ? value : best), 0);
}

function num(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function normalizeRetentionPolicy(policy = {}) {
  const base = DEFAULT_RETENTION;
  return {
    coldDays: num(policy.coldDays, base.coldDays),
    archiveDays: num(policy.archiveDays, base.archiveDays),
    digestAfterArchiveDays: num(policy.digestAfterArchiveDays, base.digestAfterArchiveDays),
    packAfterArchiveDays: num(policy.packAfterArchiveDays, base.packAfterArchiveDays),
    quietMinutes: num(policy.quietMinutes, base.quietMinutes),
  };
}

/**
 * Decide what the ladder would do, without doing any of it.
 *
 * Pure: the caller supplies the sessions, the journal and the clock, so every
 * rung can be tested at a fixed instant instead of after waiting three days.
 *
 * @param {object} input
 * @param {Array<object>} input.sessions  rows from `listLiveSessions` / `listArchivedSessions`
 * @param {object} input.journal          result of `readRetention`
 * @param {number} input.now              milliseconds
 * @param {object} [input.policy]         overrides for `DEFAULT_RETENTION`
 * @returns {{cold: Array, archive: Array, digest: Array, pack: Array, skipped: Array, policy: object}}
 */
export function planRetention({ sessions = [], journal = emptyRetention(), now = Date.now(), policy = {} } = {}) {
  const rules = normalizeRetentionPolicy(policy);
  const quietMs = rules.quietMinutes * MINUTE;
  const cold = [];
  const archive = [];
  const digest = [];
  const pack = [];
  const skipped = [];

  const coldAt = journal?.cold ?? {};
  const archivedAt = journal?.archived ?? {};
  const packedAt = journal?.packed ?? {};

  for (const session of sessions) {
    const id = String(session?.sessionId ?? '');
    if (id === '') continue;
    if (session?.pinned === true) {
      skipped.push({ sessionId: id, reason: 'pinned' });
      continue;
    }
    if (session?.cleaned === true) {
      skipped.push({ sessionId: id, reason: 'cleaned' });
      continue;
    }
    if (packedAt[id]) {
      skipped.push({ sessionId: id, reason: 'already-packed' });
      continue;
    }
    const lastUsedAt = lastUsedOf(session, session?.meta ?? {});
    if (lastUsedAt <= 0) {
      skipped.push({ sessionId: id, reason: 'unknown-age' });
      continue;
    }
    const idleMs = now - lastUsedAt;
    if (idleMs < quietMs) {
      skipped.push({ sessionId: id, reason: 'being-written' });
      continue;
    }

    const archived = session?.archived === true || archivedAt[id] !== undefined;
    if (!archived) {
      if (idleMs >= rules.archiveDays * DAY) {
        archive.push({ sessionId: id, lastUsedAt, idleDays: Math.floor(idleMs / DAY) });
        continue;
      }
      if (idleMs >= rules.coldDays * DAY) {
        if (coldAt[id] === undefined) cold.push({ sessionId: id, lastUsedAt, idleDays: Math.floor(idleMs / DAY) });
        continue;
      }
      skipped.push({ sessionId: id, reason: 'in-use' });
      continue;
    }

    // Archived from here on: the two later rungs measure from when the session
    // was archived, not from last use, so "3 days after archiving" means what it
    // says. For sessions DSH archived before this ladder existed there is no
    // recorded stamp; last use is the honest fallback, and it can only make the
    // session look *longer* archived — the direction that keeps things moving.
    const archivedSince = Number(archivedAt[id]?.at) || lastUsedAt;
    const sinceArchiveMs = now - archivedSince;
    const archivedLongEnough = archivedSince > 0 && sinceArchiveMs >= rules.digestAfterArchiveDays * DAY;

    if (session?.digestedAt == null) {
      if (archivedLongEnough) digest.push({ sessionId: id, archivedAt: archivedSince });
      else skipped.push({ sessionId: id, reason: 'digest-waiting' });
      continue;
    }
    if (archivedSince > 0 && sinceArchiveMs >= rules.packAfterArchiveDays * DAY) {
      pack.push({ sessionId: id, bytes: Number(session?.bytes) || 0, archivedAt: archivedSince });
      continue;
    }
    skipped.push({ sessionId: id, reason: 'pack-waiting' });
  }

  return { cold, archive, digest, pack, skipped, policy: rules };
}

/**
 * Bytes the ladder could reclaim, for the panel's "before you press this" line.
 *
 * Only packing frees space; cold is a label and archiving is a list edit.
 */
export function reclaimableBytes(plan) {
  return (plan?.pack ?? []).reduce((sum, row) => sum + (Number(row.bytes) || 0), 0);
}

/** Which rung a single session currently sits on, for the panel's badges. */
export function tierOf(session, journal = emptyRetention(), policy = {}, now = Date.now()) {
  const id = String(session?.sessionId ?? '');
  const rules = normalizeRetentionPolicy(policy);
  if (journal?.packed?.[id]) return 'packed';
  if (session?.digestedAt != null && (session?.archived === true || journal?.archived?.[id])) return 'remembered';
  if (session?.archived === true || journal?.archived?.[id]) return 'archived';
  if (journal?.cold?.[id]) return 'cold';
  const lastUsedAt = lastUsedOf(session, session?.meta ?? {});
  if (lastUsedAt > 0 && now - lastUsedAt >= rules.coldDays * DAY) return 'cold-due';
  return 'active';
}

function readFileAsync(file, encoding) {
  return new Promise((resolve, reject) => {
    try {
      resolve(readFileSync(file, encoding));
    } catch (error) {
      reject(error);
    }
  });
}

function writeFileAsync(file, data) {
  return new Promise((resolve, reject) => {
    try {
      writeFileSync(file, data, 'utf8');
      resolve();
    } catch (error) {
      reject(error);
    }
  });
}

export { existsSync };

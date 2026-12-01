/**
 * Session-scoped automatic snapshots.
 *
 * Ported from `E:\GitAutoManager` (a Go daemon) with one deliberate change: the
 * unit is no longer "a project on a timer" but "a session and the directory it was
 * working in". Each conversation gets its own chain, so:
 *
 *   - a session that starts in a plain directory gets a repository (`git init`) and
 *     its first snapshot without the user doing anything;
 *   - a session resumed days later continues the same chain instead of starting a
 *     new history, because the chain is keyed by session id;
 *   - two sessions working in the same directory never fold into each other: the
 *     trailer names the session, and folding requires it to match.
 *
 * Everything here is policy, not process: the git adapter, the clock and the
 * message rewriter are parameters, so the whole tick runs against a temporary
 * repository with no model calls.
 */
import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * How often a busy session gets a snapshot.
 *
 * The curve is the daemon's: the interval sits near the maximum while the change
 * set is small, falls toward the minimum once it is large, and is squared so the
 * middle of the range is crossed late. 0.8 alpha means one big edit does not drag
 * the cadence to ten minutes on its own.
 */
export const DEFAULT_INTERVAL = { minMinutes: 10, maxMinutes: 60, emaAlpha: 0.8, littleLines: 50, busyLines: 300 };
/** When a new snapshot may be folded into the previous one instead. */
export const DEFAULT_SQUASH = {
  maxSquashCommits: 8,
  maxLineGrowth: 400,
  maxIdleBeforeSquashMinutes: 90,
  maxChainAgeMinutes: 720,
};
/** How long a file must sit still before its change counts as finished. */
export const DEFAULT_QUIET = { settleSeconds: 120, writeQuietSeconds: 90 };
/**
 * How long to stop trying after a specific kind of "not now".
 *
 * These are pauses, not locks: each one names a reason the panel can show, and
 * each one has a wake condition (see cooldownState) so a new edit is never held
 * behind a cooldown that was only ever about silence.
 */
export const DEFAULT_COOLDOWN = { writingMinutes: 2, compileMinutes: 15, unchangedMinutes: 10 };
/** The marker lives in the body, never in the subject. */
export const MARKER_KEY = 'autosave';
export const MESSAGE_MAX = 72;
export const AUTOCOMMIT_VERSION = 3;
/**
 * A snapshot larger than this is not a snapshot, it is an import.
 *
 * The first commit of a directory that was never versioned can be a whole Unity
 * project; 2,000 files or 200k changed lines means something is wrong (Library/,
 * node_modules/, a generated package) and the right move is to stop and let the
 * user look, not to commit it.
 */
export const MAX_SNAPSHOT_FILES = 2000;
export const MAX_SNAPSHOT_LINES = 200_000;

const SEP = /[\\/]+/;
const MINUTE = 60_000;

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * Minutes to wait, given the smoothed change size.
 *
 * `t = log(ema/lo)/log(hi/lo)` normalises the middle of the range, then `t²` keeps
 * the interval near the maximum through the first half and drops it quickly after
 * — the same shape the daemon used.
 */
export function nextIntervalMinutes(ema, interval = DEFAULT_INTERVAL) {
  const policy = { ...DEFAULT_INTERVAL, ...(interval ?? {}) };
  const lo = Number(policy.littleLines) || 0;
  const hi = Number(policy.busyLines) || 0;
  const minM = Number(policy.minMinutes) || 0;
  const maxM = Number(policy.maxMinutes) || 0;
  const value = Number(ema) || 0;
  if (value <= lo) return maxM;
  if (value >= hi) return minM;
  if (!(hi > lo)) return minM;
  const t = clamp01(Math.log(value / lo) / Math.log(hi / lo)) ** 2;
  return maxM * (minM / maxM) ** t;
}

/** Exponential average; the first sample is taken as-is so it is not diluted. */
export function updateEma(previous, sample, alpha = DEFAULT_INTERVAL.emaAlpha, primed = true) {
  const value = Number(previous) || 0;
  const next = Number(sample) || 0;
  const weight = clamp01(Number(alpha) || 0);
  if (!primed || value === 0) return next;
  return value * weight + next * (1 - weight);
}

/**
 * One session's snapshot target.
 *
 * `cwd` comes from the session's own metadata (`session_projcache.json` →
 * `identity.cwd`), never from a path slug or a guess: a session is snapshotted in
 * the directory it was actually working in, and one with no such directory is
 * skipped instead of written somewhere surprising.
 */
export function normalizeSession(input = {}) {
  const cwd = String(input.cwd ?? input.workspace ?? '').trim();
  const branches = Array.isArray(input.branchAllow)
    ? input.branchAllow.map((row) => String(row).trim()).filter(Boolean)
    : null;
  return {
    sessionId: String(input.sessionId ?? '').trim(),
    cwd,
    label: String(input.label ?? '').trim() || basename(cwd) || cwd,
    enabled: input.enabled !== false,
    autoInit: input.autoInit !== false,
    branchAllow: branches && branches.length > 0 ? branches : null,
    interval: { ...DEFAULT_INTERVAL, ...(input.interval ?? {}) },
    squash: { ...DEFAULT_SQUASH, ...(input.squash ?? {}) },
    quiet: { ...DEFAULT_QUIET, ...(input.quiet ?? {}) },
    cooldown: { ...DEFAULT_COOLDOWN, ...(input.cooldown ?? {}) },
  };
}

/** Whether a commit was written by us; the marker is in the body. */
export function isOurCommit(message) {
  const text = String(message ?? '');
  return /^autosave\s*:/m.test(text) || text.includes('[autosave]');
}

/**
 * Which session wrote a commit we made, when it says so.
 *
 * Older snapshots (from the project-based version) have no session; they answer
 * `''` and therefore never match, which is the safe direction — they are not
 * folded into a session's chain.
 */
export function sessionOf(message) {
  const match = /^autosave:.*?\bsession ([^\s·]+)/m.exec(String(message ?? ''));
  return match ? match[1].trim() : '';
}

/** ISO stamp for the trailer. The date belongs in the record, not the subject. */
export function formatTimestamp(now = Date.now()) {
  return new Date(now).toISOString();
}

/** Leading segments that describe the project, not the change. */
const ROOT_SEGMENTS = new Set(['assets', 'src', 'source', 'res', 'resources', 'packages', 'lib', 'app']);

/** Which part of the project a file belongs to. */
/**
 * The directory name DSH gives a workspace under `sessions/`.
 *
 * `C:\\Users\\TGL\\Desktop\\FKTool` becomes `--C-Users-TGL-Desktop-FKTool--`:
 * the colon disappears into the separator run and the whole thing is wrapped
 * in double dashes. Knowing the rule lets a session directory be matched to a
 * workspace path even when the session predates the metadata that records it.
 */
export function slugOf(dir) {
  const text = String(dir ?? '').trim();
  if (text === '') return '';
  return `--${text.replace(/[:\\/]+/g, '-').replace(/-+$/, '')}--`;
}

/**
 * Turn a session row plus its metadata into a project-wall card.
 *
 * The wall has to answer "which directories is this maintaining" even on an
 * evening when nothing changed, so a session qualifies as long as its metadata
 * names a working directory — freshness only decides whether the card reads
 * "active" or "last seen three days ago".
 */
export function projectCandidate(row, meta, { now = Date.now() } = {}) {
  const cwd = String(meta?.cwd ?? '').trim();
  if (cwd === '') return null;
  const lastUsed = Math.max(
    Number(row?.mtimeMs) || 0,
    Number(meta?.lastPromptAt) || 0,
    Number(meta?.createdAt) || 0,
  );
  return {
    sessionId: String(row?.sessionId ?? ''),
    cwd,
    label: String(meta?.title ?? '').trim() || basename(cwd) || cwd,
    lastUsed,
    active: false,
    seenAt: now,
  };
}

export function areaOf(path) {
  const parts = String(path ?? '').split(SEP).filter(Boolean);
  const kept = parts.length > 1 && ROOT_SEGMENTS.has(parts[0].toLowerCase()) ? parts.slice(1) : parts;
  if (kept.length === 0) return '根目录';
  if (kept.length === 1) return '根目录';
  return kept.slice(0, 2).join('/');
}

const TEST_PATH = /(^|\/)(tests?|spec|specs|__tests__)(\/|$)/i;
const TEST_FILE = /(\.test\.|\.spec\.|Tests?\.cs$)/i;
const BUILD_FILE = /(package\.json|tsconfig\.json|\.csproj$|\.sln$|Makefile$|CMakeLists\.txt$|\.gradle$|pubspec\.yaml$)/i;
const DOC_PATH = /(^|\/)(docs?|readme|changelog|license|notes)(\/|$)/i;
const DOC_FILE = /\.(md|mdx|txt|rst|adoc)$/i;
const ASSET_PATH = /(^|\/)(assets?|art|textures?|audio|sound|sprites?|prefabs?|scenes?)(\/|$)/i;
const CONFIG_PATH = /(^|\/)(\.github|config|configs|settings|ci)(\/|$)/i;

/** Coarse category of a path, most specific first. */
export function classify(path) {
  const value = String(path ?? '');
  if (TEST_PATH.test(value) || TEST_FILE.test(value)) return 'test';
  if (BUILD_FILE.test(value)) return 'build';
  if (DOC_PATH.test(value) || DOC_FILE.test(value)) return 'docs';
  if (ASSET_PATH.test(value)) return 'asset';
  if (CONFIG_PATH.test(value)) return 'config';
  if (/\.(js|mjs|cjs|ts|tsx|jsx|cs|gd|cpp|cc|h|hpp|py|rs|go|java|kt|sh|ps1|lua)$/i.test(value)) return 'code';
  return 'other';
}

/** The busiest areas of a change set, biggest first. */
export function topAreas(changes = {}, { limit = 3 } = {}) {
  const rows = new Map();
  for (const file of changes.files ?? []) {
    const area = areaOf(file.path);
    const row = rows.get(area) ?? { area, files: 0, inserted: 0, deleted: 0 };
    row.files += 1;
    row.inserted += Number(file.inserted) || 0;
    row.deleted += Number(file.deleted) || 0;
    rows.set(area, row);
  }
  return [...rows.values()]
    .sort((a, b) => (b.inserted + b.deleted) - (a.inserted + a.deleted) || b.files - a.files || a.area.localeCompare(b.area))
    .slice(0, Math.max(1, Number(limit) || 3));
}

/** Conventional prefix, from what kind of files changed. */
export function inferPrefix(changes = {}) {
  const files = (changes.files ?? []).map((file) => classify(file.path));
  if (files.length === 0) return 'chore';
  const every = (kind) => files.every((row) => row === kind);
  if (every('docs')) return 'docs';
  if (every('test')) return 'test';
  if (every('config') || every('build') || every('asset')) return 'chore';
  const untracked = Number(changes.untracked) || 0;
  const inserted = Number(changes.inserted) || 0;
  const deleted = Number(changes.deleted) || 0;
  if (untracked > 0 && untracked * 2 > (changes.files ?? []).length) return 'feat';
  if (inserted > 5 && deleted > 5) {
    const ratio = inserted / Math.max(1, deleted);
    if (ratio >= 0.6 && ratio <= 1.67) return 'refactor';
  }
  return 'chore';
}

export function signed(inserted, deleted) {
  return `+${Number(inserted) || 0}/−${Number(deleted) || 0}`;
}

function clip(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function basename(path) {
  return String(path ?? '').split(SEP).filter(Boolean).pop() ?? '';
}

/**
 * The message, written from the change set alone.
 *
 * The subject is about the change (`feat: 更新 Scripts、docs（+7/−1）`) because a
 * timestamp says when something happened, which is already in the record; the
 * trailer carries the machine-readable facts, including which session wrote it.
 */
export function draftMessage({ changes = {}, branch = '', now = Date.now(), sessionId = '', label = '' } = {}) {
  const files = changes.files ?? [];
  const areas = topAreas(changes, { limit: 3 });
  const everyArea = new Set(files.map((file) => areaOf(file.path)));
  const prefix = inferPrefix(changes);
  const stats = signed(changes.inserted, changes.deleted);
  let headline;
  if (files.length === 0) {
    headline = '记录工作区状态';
  } else if (files.length === 1) {
    headline = `更新 ${basename(files[0].path)}`;
  } else if (areas.length === 1) {
    headline = `更新 ${areas[0].area} 的 ${files.length} 个文件`;
  } else {
    const spread = everyArea.size > areas.length ? ` 等 ${everyArea.size} 处` : '';
    headline = `更新 ${areas.map((area) => area.area).join('、')}${spread}`;
  }
  const subject = clip(`${prefix}: ${headline}（${stats}）`, MESSAGE_MAX);

  const lines = [];
  for (const area of areas) {
    lines.push(`- ${area.area}: ${area.files} 个文件，${signed(area.inserted, area.deleted)}`);
  }
  const top = [...files]
    .sort((a, b) => (b.inserted + b.deleted) - (a.inserted + a.deleted) || a.path.localeCompare(b.path))
    .slice(0, 3);
  if (top.length > 0) {
    lines.push(`- 主要文件: ${top.map((file) => `\`${file.path}\` ${signed(file.inserted, file.deleted)}`).join('、')}`);
  }
  const scope = [
    branch ? `分支 ${branch}` : '',
    sessionId ? `会话 ${sessionId.replace(/^session-/, '').slice(0, 8)}` : '',
    label ? `项目 ${label}` : '',
    `变更 ${stats} 行`,
    `${files.length} 个文件`,
    changes.untracked > 0 ? `其中新增 ${changes.untracked}` : '',
    changes.binary > 0 ? `二进制 ${changes.binary}` : '',
  ].filter(Boolean).join(' · ');
  lines.push(scope);
  // The marker stays in the body. `session` is what makes the chain resumable.
  lines.push(`${MARKER_KEY}: dsh-archived-digest${sessionId ? ` · session ${sessionId}` : ''} · ${formatTimestamp(now)}`);
  return `${subject}\n\n${lines.join('\n')}\n`;
}

/**
 * Put a model's rewrite on top of the drafted message, or refuse it.
 *
 * A subject that starts with a date, is empty, or does not fit is exactly the
 * failure this feature exists to remove, so a bad rewrite falls back to the
 * drafted subject rather than being used. The body — stats and trailer — is never
 * taken from the model.
 */
export function composeMessage({ draft = '', refined = null } = {}) {
  const fallback = String(draft ?? '').trimEnd();
  const fallbackSubject = fallback.split('\n')[0] ?? '';
  const refused = (reason) => ({ message: `${fallback}\n`, subject: fallbackSubject, usedRefined: false, reason });
  if (!refined || typeof refined !== 'object') return refused('no-rewrite');
  const subject = String(refined.subject ?? '').replace(/\s+/g, ' ').trim();
  if (subject === '') return refused('empty-subject');
  if (/^\d{4}[-/年.]\d{1,2}/.test(subject)) return refused('dated-subject');
  if (subject.length > MESSAGE_MAX) return refused('subject-too-long');
  const bullets = (Array.isArray(refined.bullets) ? refined.bullets : [])
    .map((row) => String(row ?? '').replace(/\s+/g, ' ').trim())
    .filter((row) => row !== '')
    .slice(0, 4)
    .map((row) => (row.startsWith('- ') ? row : `- ${row}`));
  const trailing = fallback.split('\n').slice(-2).filter((row) => row !== '');
  const body = [...bullets, ...trailing].join('\n');
  return { message: `${subject}\n\n${body}\n`, subject, usedRefined: true, reason: 'rewritten' };
}

/**
 * Should this tick commit, wait, or not look again for an interval?
 *
 * The order of the checks is the safety property: a half-finished merge, an
 * unlisted branch, or a user with staged files all win over "it is due".
 */
/**
 * Is this session in a cooldown, and is the reason for it still true?
 *
 * Three conditions deserve a pause rather than a snapshot:
 *
 *   - the tree is still being written ("settling"): waking is decided by silence,
 *     not by the clock, so a build that keeps writing keeps waiting;
 *   - the build fails ("compile-failed"): waking is decided by the clock, because
 *     only the developer can fix it;
 *   - there is nothing to snapshot ("no-changes"): waking is decided by the tree
 *     changing again, so an idle session is not re-stat-ed every thirty seconds.
 *
 * A cooldown is a decision, not a lock: the tick records cooldownUntil, which lets
 * the panel say "cooling for twelve more minutes" instead of showing silence.
 */
export function cooldownState(
  state = {},
  { now = Date.now(), changes = {}, newestMtime = 0, quiet = DEFAULT_QUIET } = {},
) {
  const reason = String(state?.cooldownReason ?? '');
  const until = Number(state?.cooldownUntil) || 0;
  if (reason === '' || until === 0) return null;
  const files = Number(changes?.files?.length) || 0;
  const lines = Number(changes?.total) || 0;
  if (reason === 'no-changes') {
    if (files > 0 || lines > 0) return null;
    return now < until ? { reason, until, remainingMs: until - now } : null;
  }
  if (reason === 'settling') {
    const quietMs = Math.max(Number(quiet.settleSeconds) || 0, Number(quiet.writeQuietSeconds) || 0) * 1000;
    const newest = Number(newestMtime) || 0;
    if (quietMs <= 0 || newest <= 0 || now - newest >= quietMs) return null;
    const wakeAt = Math.max(until, now + quietMs);
    return { reason, until: wakeAt, remainingMs: wakeAt - now };
  }
  return now < until ? { reason, until, remainingMs: until - now } : null;
}

export function decideCommit({
  now = Date.now(),
  session = {},
  state = {},
  head = null,
  branch = '',
  operation = null,
  changes = {},
  staged = [],
  enabled = true,
} = {}) {
  const quiet = { ...DEFAULT_QUIET, ...(session.quiet ?? {}) };
  const intervalMinutes = nextIntervalMinutes(state.ema ?? 0, session.interval);
  const base = { commit: false, squash: false, intervalMinutes, dueAt: state.nextDueAt ?? 0, lines: 0 };
  if (String(session.cwd ?? '') === '') return { ...base, reason: 'unknown-workspace' };
  if (enabled !== true) return { ...base, reason: 'disabled' };
  if (operation) return { ...base, reason: `operation:${operation}` };
  const allowed = Array.isArray(session.branchAllow) ? session.branchAllow : null;
  if (allowed && allowed.length > 0 && !allowed.includes(branch)) return { ...base, reason: 'branch-not-allowed' };
  if (Array.isArray(staged) && staged.length > 0) return { ...base, reason: 'staged-by-user' };
  // "Not now" with a time attached. Checked after the safety gates — a merge in
  // progress outranks a snooze — and before the cooldowns, so one answer cannot
  // silently overwrite the other.
  const deferredUntil = Number(state.deferredUntil) || 0;
  if (deferredUntil > now) return { ...base, reason: 'deferred', deferredUntil };
  const cooling = cooldownState(state, { now, changes, newestMtime: changes.newestMtime, quiet });
  if (cooling) {
    return {
      ...base,
      reason: 'cooling',
      cooldownReason: cooling.reason,
      cooldownUntil: cooling.until,
      cooldownRemainingMs: cooling.remainingMs,
    };
  }
  const lines = Number(changes.total) || 0;
  const files = Number(changes.files?.length) || 0;
  if (lines === 0 && files === 0) return { ...base, reason: 'no-changes' };
  if (files > MAX_SNAPSHOT_FILES || lines > MAX_SNAPSHOT_LINES) return { ...base, reason: 'too-large' };
  const quietMs = Math.max(Number(quiet.settleSeconds) || 0, Number(quiet.writeQuietSeconds) || 0) * 1000;
  const newest = Number(changes.newestMtime) || 0;
  if (quietMs > 0 && newest > 0 && now - newest < quietMs) return { ...base, reason: 'settling' };
  const due = Number(state.nextDueAt) || 0;
  if (due === 0) {
    // A repository this feature just created has no history to protect, so the
    // first snapshot may be taken as soon as the tree settles. An existing
    // repository waits one interval first: otherwise the tool would label
    // whatever the user happened to leave uncommitted as its own snapshot.
    if (head === null) return { ...base, commit: true, reason: 'due', dueAt: now, lines };
    const scheduled = now + intervalMinutes * MINUTE;
    return { ...base, reason: 'scheduled', dueAt: scheduled, lines };
  }
  if (now < due) return { ...base, reason: 'waiting', dueAt: due };
  return { commit: true, squash: false, reason: 'due', dueAt: due, intervalMinutes, lines };
}

/**
 * May this snapshot be folded into the previous one?
 *
 * Folding is only allowed on this session's own chain: if the user committed in
 * between, or another session wrote the head, the new snapshot belongs on top of
 * that work rather than inside it.
 */
export function decideSquash({
  now = Date.now(),
  state = {},
  head = null,
  headMessage = '',
  lines = 0,
  squash = DEFAULT_SQUASH,
  sessionId = '',
} = {}) {
  const policy = { ...DEFAULT_SQUASH, ...(squash ?? {}) };
  if (!state.lastAutoSha) return { squash: false, reason: 'no-chain' };
  if (head !== state.lastAutoSha) return { squash: false, reason: 'user-commit-since' };
  if (!isOurCommit(headMessage)) return { squash: false, reason: 'not-our-commit' };
  if (sessionId !== '' && state.sessionId && state.sessionId !== sessionId) {
    return { squash: false, reason: 'other-session' };
  }
  const since = now - (Number(state.lastAutoAt) || 0);
  if (since > policy.maxChainAgeMinutes * MINUTE) return { squash: false, reason: 'chain-too-old' };
  if (since > policy.maxIdleBeforeSquashMinutes * MINUTE) return { squash: false, reason: 'idle-too-long' };
  if ((Number(state.chainCount) || 0) + 1 > policy.maxSquashCommits) return { squash: false, reason: 'chain-full' };
  if ((Number(state.chainLines) || 0) + (Number(lines) || 0) > policy.maxLineGrowth) {
    return { squash: false, reason: 'chain-too-large' };
  }
  return { squash: true, reason: 'fold-into-chain' };
}

/** Where the session chains and the history live. */
export function autocommitFile(storeRoot) {
  return process.env.DSH_ARCHIVED_DIGEST_AUTOCOMMIT || join(String(storeRoot ?? ''), 'autocommit.json');
}

/** Empty record, so a fresh install and a corrupt file behave the same. */
export function emptyAutocommit() {
  return { version: AUTOCOMMIT_VERSION, updatedAt: null, sessions: {}, history: [], legacyProjects: 0 };
}

/** Go durations (`1h30m0s`, `12h0m0s`, `90m`) as whole minutes. */
export function parseGoDurationMinutes(value, fallback = 0) {
  const text = String(value ?? '').trim();
  if (text === '') return fallback;
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(text);
  if (!match) return fallback;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);
  return Math.round(hours * 60 + minutes + seconds / 60);
}

/** Second-resolution Go durations (`2m0s`, `1m30s`) as whole seconds. */
export function parseGoDurationSeconds(value, fallback = 0) {
  const text = String(value ?? '').trim();
  if (text === '') return fallback;
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(text);
  if (!match) return fallback;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);
  return Math.round(hours * 3600 + minutes * 60 + seconds);
}

/** Newest first, capped — the record is a log, not an archive. */
export function appendHistory(history, entry, { max = 200 } = {}) {
  const rows = Array.isArray(history) ? history.slice() : [];
  rows.unshift(entry);
  return rows.length > max ? rows.slice(0, max) : rows;
}

/**
 * Read the record.
 *
 * A file written by the project-based version is not an error: its `projects`
 * list is counted and ignored (`legacyProjects`), because snapshots are now keyed
 * by session and there is no project to migrate a session id from.
 */
export async function readAutocommit(storeRoot) {
  const file = autocommitFile(storeRoot);
  let parsed = null;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyAutocommit();
  const sessions = {};
  for (const [id, row] of Object.entries(parsed.sessions ?? {})) {
    if (id !== '' && row && typeof row === 'object' && !Array.isArray(row)) sessions[id] = { ...row };
  }
  return {
    version: AUTOCOMMIT_VERSION,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    sessions,
    history: Array.isArray(parsed.history) ? parsed.history.slice(0, 200) : [],
    legacyProjects: Array.isArray(parsed.projects) ? parsed.projects.length : 0,
  };
}

/** Write the record atomically; a torn file would lose the chain bookkeeping. */
export async function writeAutocommit(storeRoot, data) {
  const file = autocommitFile(storeRoot);
  const tmp = `${file}.tmp-${process.pid}`;
  const payload = `${JSON.stringify({
    version: AUTOCOMMIT_VERSION,
    updatedAt: new Date().toISOString(),
    sessions: data?.sessions ?? {},
    history: (Array.isArray(data?.history) ? data.history : []).slice(0, 200),
  }, null, 2)}\n`;
  await writeFile(tmp, payload, 'utf8');
  await rename(tmp, file);
  return file;
}

/**
 * Fold a new snapshot into the previous one, keeping the old subjects.
 *
 * The chain is what makes a busy afternoon one readable commit instead of nine.
 * The history block is what makes that honest: the earlier subjects survive
 * underneath, so folding never erases what happened.
 */
export function mergeIntoChain(oldMessage, newMessage) {
  const oldLines = String(oldMessage ?? '').split('\n');
  const oldSubject = (oldLines[0] ?? '').trim() || '(no subject)';
  const prior = [];
  const start = oldLines.findIndex((line) => line.trim() === '合并历史:');
  if (start >= 0) {
    for (const line of oldLines.slice(start + 1)) {
      if (line.trim().startsWith('- ')) prior.push(line.trim());
    }
  }
  const header = String(newMessage ?? '').trimEnd();
  const rows = ['合并历史:', `- ${oldSubject}`, ...prior].slice(0, 9);
  return `${header}\n\n${rows.join('\n')}\n`;
}

/**
 * One pass over one session: measure, decide, maybe commit.
 *
 * Every side effect outside this function is a parameter, so the tick can be
 * exercised with a fake git adapter, a fixed clock and a fake rewrite hook. The
 * caller owns persistence: this returns the next record rather than writing it, so
 * a crash mid-tick cannot leave a half-updated chain.
 *
 * The return value always carries `next` — the record to persist — except when the
 * session cannot be judged at all (`no-session`, `unknown-workspace`), where it is
 * `null` because nothing was read and nothing should be written.
 */
export async function runAutocommitTick({
  data = emptyAutocommit(),
  session = {},
  git = null,
  now = Date.now(),
  dryRun = false,
  enabled = true,
  refine = null,
  compile = null,
} = {}) {
  const target = normalizeSession(session);
  const sessions = { ...(data.sessions ?? {}) };
  const summary = {
    sessionId: target.sessionId,
    cwd: target.cwd,
    label: target.label,
    action: 'skip',
    reason: '',
    branch: '',
    sha: '',
    subject: '',
    dueAt: 0,
    intervalMinutes: 0,
    rewritten: null,
    changes: null,
    dryRun: dryRun === true,
  };

  if (target.sessionId === '') return { ...summary, reason: 'no-session', next: null };
  if (target.cwd === '') return { ...summary, reason: 'unknown-workspace', next: null };
  if (git === null) return { ...summary, reason: 'no-git', next: null };

  const entry = { ...(sessions[target.sessionId] ?? {}) };
  const cooldown = { ...DEFAULT_COOLDOWN, ...(target.cooldown ?? {}) };
  entry.sessionId = target.sessionId;
  entry.repoRoot = target.cwd;
  const finish = (action, reason, extra = {}) => ({
    ...summary,
    action,
    reason,
    ...extra,
    next: { ...data, sessions: { ...sessions, [target.sessionId]: entry }, history: data.history ?? [] },
  });

  if (enabled !== true) return finish('skip', 'disabled');
  if (!(await git.isRepo())) return finish('skip', 'not-a-repo');

  const head = await git.head();
  const branch = (await git.branch()) ?? '';
  summary.branch = branch;
  // A null head is allowed: a freshly initialised repository has no commit yet, and
  // that first snapshot is the whole point of creating it.

  // A commit we did not make ends the chain: the next snapshot must sit on top of
  // it, and the cadence restarts from the user's commit rather than our own.
  if (entry.lastSeenSha && head !== entry.lastSeenSha && head !== entry.lastAutoSha) {
    entry.chainCount = 0;
    entry.chainLines = 0;
    entry.nextDueAt = 0;
    entry.suspended = false;
    entry.suspendReason = '';
  }
  entry.lastSeenSha = head;

  const operation = await git.operation();
  const staged = await git.stagedPaths();
  const changes = await git.changes();
  const newest = await git.newestMtime(changes.files ?? []);
  const measured = { ...changes, newestMtime: newest };
  summary.changes = { files: (changes.files ?? []).length, inserted: changes.inserted, deleted: changes.deleted };

  const lines = Number(changes.total) || 0;
  if (lines > 0) entry.ema = updateEma(entry.ema, lines, target.interval.emaAlpha, Number(entry.ema) > 0);

  const decision = decideCommit({
    now,
    session: target,
    state: entry,
    head,
    branch,
    operation,
    changes: measured,
    staged,
    enabled,
  });
  summary.intervalMinutes = decision.intervalMinutes;

  if (decision.reason === 'settling') {
    entry.suspended = true;
    entry.suspendReason = 'files are still being written';
    entry.nextDueAt = now + decision.intervalMinutes * MINUTE;
    entry.cooldownReason = 'settling';
    entry.cooldownUntil = now + cooldown.writingMinutes * MINUTE;
    return finish('suspended', 'settling', { dueAt: entry.nextDueAt, cooldownUntil: entry.cooldownUntil });
  }
  if (entry.suspended) {
    // The backlog waited; take today's size as the sample and commit next round.
    entry.suspended = false;
    entry.suspendReason = '';
    entry.nextDueAt = now;
    entry.cooldownReason = '';
    entry.cooldownUntil = 0;
    return finish('resumed', 'suspension-cleared', { dueAt: now });
  }
  if (decision.reason === 'deferred') {
    return finish('skip', 'deferred', { dueAt: entry.nextDueAt, deferredUntil: decision.deferredUntil });
  }
  if (decision.reason === 'cooling') {
    return finish('skip', 'cooling', {
      dueAt: entry.nextDueAt,
      cooldownReason: decision.cooldownReason,
      cooldownUntil: decision.cooldownUntil,
      cooldownRemainingMs: decision.cooldownRemainingMs,
    });
  }
  if (!decision.commit) {
    if (decision.reason === 'scheduled') entry.nextDueAt = decision.dueAt;
    if (decision.reason === 'waiting') entry.nextDueAt = decision.dueAt;
    if (decision.reason === 'no-changes') {
      entry.cooldownReason = 'no-changes';
      entry.cooldownUntil = now + cooldown.unchangedMinutes * MINUTE;
    }
    return finish(decision.reason === 'scheduled' ? 'scheduled' : 'skip', decision.reason, {
      dueAt: entry.nextDueAt,
      cooldownReason: entry.cooldownReason ?? '',
      cooldownUntil: entry.cooldownUntil ?? 0,
    });
  }

  // Due. A build that fails is not a reason to retry every half minute: it is a
  // reason to stop, record why, and look again once the developer has had time to
  // fix it. The command is supplied by the host, so this file stays pure policy.
  if (typeof compile === 'function') {
    const gate = await compile({ cwd: target.cwd, changes: measured }).catch((error) => ({
      ok: false,
      code: -1,
      output: String(error?.message ?? error),
    }));
    entry.lastCompile = { ok: gate.ok === true, at: now, code: Number(gate.code ?? 0), ms: Number(gate.ms ?? 0) };
    if (gate.ok !== true) {
      entry.suspended = false;
      entry.suspendReason = '';
      entry.cooldownReason = 'compile-failed';
      entry.cooldownUntil = now + cooldown.compileMinutes * MINUTE;
      return finish('skip', 'compile-failed', {
        cooldownUntil: entry.cooldownUntil,
        compile: { code: entry.lastCompile.code, output: String(gate.output ?? '').slice(-600) },
      });
    }
  }

  // Due. Fold into the previous snapshot when it is this session's own chain.
  const headMessage = await git.headMessage();
  const squash = decideSquash({
    now,
    state: entry,
    head,
    headMessage,
    lines,
    squash: target.squash,
    sessionId: target.sessionId,
  });

  const draft = draftMessage({ changes: measured, branch, now, sessionId: target.sessionId, label: target.label });
  let message = draft;
  let rewritten = null;
  if (typeof refine === 'function') {
    const refined = await refine({ draft, changes: measured, branch }).catch(() => null);
    const composed = composeMessage({ draft, refined });
    message = composed.message;
    rewritten = { used: composed.usedRefined, reason: composed.reason };
  }
  if (squash.squash) message = mergeIntoChain(headMessage, message);
  const subject = String(message).split('\n')[0].trim();
  const dueNext = now + decision.intervalMinutes * MINUTE;

  if (dryRun) {
    entry.nextDueAt = dueNext;
    return finish('dry-run', squash.squash ? 'fold-into-chain' : 'due', {
      subject,
      rewritten,
      dueAt: dueNext,
    });
  }

  await git.addAll();
  const sha = squash.squash ? await git.amend(message) : await git.commit(message);
  entry.lastAutoSha = sha;
  entry.lastSeenSha = sha;
  entry.lastAutoAt = now;
  entry.nextDueAt = dueNext;
  entry.lastMessage = subject;
  entry.lastReason = squash.squash ? 'fold-into-chain' : 'due';
  entry.sessionId = target.sessionId;
  entry.repoRoot = target.cwd;
  if (squash.squash) {
    entry.chainCount = (Number(entry.chainCount) || 0) + 1;
    entry.chainLines = (Number(entry.chainLines) || 0) + lines;
  } else {
    entry.chainCount = 1;
    entry.chainLines = lines;
  }
  // A finished period restarts the average, so the next interval measures the new
  // work instead of the work that was just committed.
  entry.ema = 0;
  entry.lastChanges = { files: (changes.files ?? []).length, inserted: changes.inserted, deleted: changes.deleted };
  entry.cooldownReason = '';
  entry.cooldownUntil = 0;
  // A snapshot answers the question the snooze was postponing.
  entry.deferredUntil = 0;

  const historyEntry = {
    sessionId: target.sessionId,
    cwd: target.cwd,
    label: target.label,
    at: now,
    sha,
    subject,
    branch,
    files: (changes.files ?? []).length,
    inserted: changes.inserted,
    deleted: changes.deleted,
    reason: entry.lastReason,
    rewritten,
  };
  const next = {
    ...data,
    sessions: { ...sessions, [target.sessionId]: entry },
    history: appendHistory(data.history, historyEntry),
  };
  return { ...summary, action: squash.squash ? 'squash' : 'commit', reason: entry.lastReason, sha, subject, rewritten, dueAt: dueNext, next };
}

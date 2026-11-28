/**
 * Automatic snapshots for local git repositories, and the message that goes on top.
 *
 * Ported from `E:\GitAutoManager` (a standalone Go daemon that committed every
 * 10–60 minutes with a timestamped subject). Two things changed in the move:
 *
 *  - the subject is written from the change, not from the clock. `2026-10-21
 *    21:30 [autosave]` said nothing about what happened; the timestamp now lives
 *    in a body trailer where it is metadata instead of the headline.
 *  - everything the daemon decided by reading filesystem and git state is a pure
 *    function here. The git reading is injected, so the policy can be tested
 *    against a fake adapter without spawning a process, and the same policy runs
 *    in the real tick.
 *
 * Timing model, kept from the original because it works: each snapshot measures
 * how many lines moved, keeps an exponential average of that number, and picks
 * the next interval from where the average sits between "little" and "busy". A
 * quiet repository is not re-examined every half minute; a busy one is.
 */

import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Interval policy defaults, straight from the daemon's config.json. */
export const DEFAULT_INTERVAL = {
  minMinutes: 10,
  maxMinutes: 60,
  emaAlpha: 0.8,
  littleLines: 50,
  busyLines: 300,
};

/** When a new snapshot may be folded into the previous one instead. */
export const DEFAULT_SQUASH = {
  maxSquashCommits: 8,
  maxLineGrowth: 400,
  maxIdleBeforeSquashMinutes: 90,
  maxChainAgeMinutes: 720,
};

/** How long the working tree must sit still before a snapshot is allowed. */
export const DEFAULT_QUIET = {
  settleSeconds: 120,
  writeQuietSeconds: 90,
};

/** Trailer key that marks a commit as ours. Body, never subject. */
export const MARKER_KEY = 'autosave';
/** Subjects longer than this get clipped; terminals and GitHub wrap at 72. */
export const MESSAGE_MAX = 72;

/** Clamp into [0, 1]. */
function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * Minutes to wait before the next look, given the current average of moved lines.
 *
 * Below `littleLines` the repository is quiet and the answer is the maximum; it
 * slides to the minimum as the average approaches `busyLines`. The curve is
 * squared so that most of the range sits near the maximum — a half-busy
 * repository should still be left alone.
 */
export function nextIntervalMinutes(ema, interval = DEFAULT_INTERVAL) {
  const { minMinutes, maxMinutes, littleLines, busyLines } = { ...DEFAULT_INTERVAL, ...interval };
  const lo = Math.max(1, Number(littleLines) || 1);
  const hi = Math.max(lo + 1, Number(busyLines) || lo + 1);
  const minM = Math.max(1, Number(minMinutes) || 1);
  const maxM = Math.max(minM, Number(maxMinutes) || minM);
  const sample = Number.isFinite(ema) ? ema : 0;
  if (sample <= lo) return maxM;
  if (sample >= hi) return minM;
  const t = clamp01(Math.log(sample / lo) / Math.log(hi / lo)) ** 2;
  return maxM * (minM / maxM) ** t;
}

/**
 * Fold one measurement into the average.
 *
 * The first sample is taken as-is: starting from zero would declare a busy
 * repository quiet for its first few snapshots and then lurch.
 */
export function updateEma(previous, sample, alpha = DEFAULT_INTERVAL.emaAlpha, primed = true) {
  const a = clamp01(Number(alpha));
  const value = Number.isFinite(sample) ? sample : 0;
  if (!primed || !Number.isFinite(previous) || previous === 0) return value;
  return previous * a + value * (1 - a);
}

/** Fill in a project entry, clamping whatever the panel or a migration handed us. */
export function normalizeProject(input = {}) {
  const root = String(input.repoRoot ?? input.root ?? '').trim();
  const branches = Array.isArray(input.branchAllow) ? input.branchAllow.map((row) => String(row).trim()).filter(Boolean) : [];
  return {
    repoRoot: root,
    name: String(input.name ?? '').trim() || root.split(/[\/]/).filter(Boolean).pop() || root,
    enabled: input.enabled !== false,
    branchAllow: branches.length > 0 ? branches : null,
    interval: { ...DEFAULT_INTERVAL, ...(input.interval ?? {}) },
    squash: { ...DEFAULT_SQUASH, ...(input.squash ?? {}) },
    quiet: { ...DEFAULT_QUIET, ...(input.quiet ?? {}) },
  };
}

/** Where the commit is by us or by the user. The marker lives in the body. */
export function isOurCommit(message) {
  const text = String(message ?? '');
  return /^autosave\s*:/m.test(text) || text.includes('[autosave]');
}

/** ISO stamp for the trailer. The date belongs in the record, not the subject. */
export function formatTimestamp(now = Date.now()) {
  return new Date(now).toISOString();
}

/** Leading path segments that describe the project, not the change. */
const ROOT_SEGMENTS = new Set(['assets', 'src', 'source', 'res', 'resources', 'packages', 'lib', 'app']);

/**
 * Which part of the project a file belongs to.
 *
 * The point is a subject a human can read: `Assets/Scripts/Enemy.cs` and
 * `Assets/Scripts/Ship.cs` are the same area, `Assets/Scenes/Main.unity` is not.
 */
export function areaOf(path) {
  const parts = String(path ?? '').split(/[\/]/).filter(Boolean);
  if (parts.length <= 1) return '根目录';
  const dirs = parts.slice(0, -1);
  while (dirs.length > 1 && ROOT_SEGMENTS.has(dirs[0].toLowerCase())) dirs.shift();
  return dirs.slice(0, 2).join('/');
}

const DOC_PATH = /\.(md|markdown|txt|rst|adoc)$/i;
const DOC_DIR = /(^|\/)(docs?|documentation)\//i;
const TEST_PATH = /(^|\/)(tests?|__tests__|spec|specs)\//i;
const TEST_FILE = /\.(test|spec)\.[a-z0-9]+$/i;
const CONFIG_PATH = /\.(json|jsonc|ya?ml|toml|ini|cfg|conf|xml|plist|env)$/i;
const BUILD_FILE = /(^|\/)(package\.json|pnpm-lock\.yaml|package-lock\.json|Cargo\.toml|go\.mod|go\.sum|Makefile|Directory\.Build\.props)$/i;
const ASSET_PATH = /\.(png|jpe?g|webp|gif|psd|tga|exr|glb|gltf|fbx|obj|blend|wav|mp3|ogg|m4a|ttf|otf|woff2?|unity|prefab|asset|mat|anim|controller|shadergraph)$/i;
const CODE_PATH = /\.(cs|js|mjs|cjs|ts|tsx|jsx|go|rs|py|lua|gd|java|kt|c|h|cc|cpp|hpp|shader|hlsl|glsl|wgsl|css|scss|html)$/i;

/** Coarse file class, used only to choose the subject prefix. */
export function classify(path) {
  const value = String(path ?? '');
  if (TEST_PATH.test(value) || TEST_FILE.test(value) || /Tests?\.cs$/i.test(value)) return 'test';
  if (BUILD_FILE.test(value)) return 'build';
  if (DOC_PATH.test(value) || DOC_DIR.test(value)) return 'docs';
  if (ASSET_PATH.test(value)) return 'asset';
  if (CONFIG_PATH.test(value)) return 'config';
  if (CODE_PATH.test(value)) return 'code';
  return 'other';
}

/**
 * The parts of the project that moved the most, by lines then by files.
 *
 * Three is the most a subject line can carry before it becomes a list. Ties are
 * broken by area name so the same tree always produces the same message.
 */
export function topAreas(changes = {}, { limit = 3 } = {}) {
  const buckets = new Map();
  for (const file of changes.files ?? []) {
    const area = areaOf(file.path);
    const row = buckets.get(area) ?? { area, files: 0, inserted: 0, deleted: 0 };
    row.files += 1;
    row.inserted += Number(file.inserted) || 0;
    row.deleted += Number(file.deleted) || 0;
    buckets.set(area, row);
  }
  return [...buckets.values()]
    .sort((a, b) => (b.inserted + b.deleted) - (a.inserted + a.deleted)
      || b.files - a.files
      || a.area.localeCompare(b.area))
    .slice(0, limit);
}

/** Conventional-commit prefix inferred from what kind of files changed. */
export function inferPrefix(changes = {}) {
  const files = changes.files ?? [];
  if (files.length === 0) return 'chore';
  const counts = { docs: 0, test: 0, config: 0, build: 0, asset: 0, code: 0, other: 0 };
  let added = 0;
  for (const file of files) {
    counts[classify(file.path)] += 1;
    if (file.untracked) added += 1;
  }
  if (counts.docs === files.length) return 'docs';
  if (counts.test === files.length) return 'test';
  if (counts.config + counts.build === files.length) return 'chore';
  if (counts.asset === files.length) return 'chore';
  if (counts.code > 0) {
    if (added * 2 > counts.code) return 'feat';
    const inserted = Number(changes.inserted) || 0;
    const deleted = Number(changes.deleted) || 0;
    if (inserted > 5 && deleted > 5 && inserted / deleted >= 0.6 && inserted / deleted <= 1.67) return 'refactor';
    return 'chore';
  }
  return 'chore';
}

/** `+12/−3`, using a minus sign a human reads as a minus sign. */
export function signed(inserted, deleted) {
  return `+${Number(inserted) || 0}/−${Number(deleted) || 0}`;
}

/** Clip to a budget, marking the cut so a clipped line does not read as complete. */
function clip(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** Last path segment; `a/b/c.cs` → `c.cs`. */
function basename(path) {
  return String(path ?? '').split(/[\/]/).filter(Boolean).pop() ?? '';
}

/**
 * The message, written from the change itself.
 *
 * This is the part that replaces `2026-10-21 21:30 [autosave]`: the subject says
 * what moved and where, the bullets say how much, and the clock is a trailer. It
 * is deliberately mechanical — an optional model pass can rewrite it, and the
 * rule is that the model may only improve a subject that already exists.
 */
export function draftMessage({ changes = {}, branch = '', now = Date.now(), projectName = '' } = {}) {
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
    projectName ? `项目 ${projectName}` : '',
    `变更 ${stats} 行`,
    `${files.length} 个文件`,
    changes.untracked > 0 ? `其中新增 ${changes.untracked}` : '',
    changes.binary > 0 ? `二进制 ${changes.binary}` : '',
  ].filter(Boolean).join(' · ');
  lines.push(scope);
  lines.push(`${MARKER_KEY}: dsh-archived-digest · ${formatTimestamp(now)}`);
  return `${subject}\n\n${lines.join('\n')}\n`;
}

/**
 * Put a model's rewrite on top of the drafted message, or refuse it.
 *
 * The refusal cases are the whole point: a subject that starts with a date, is
 * empty, or does not fit is exactly the failure this change set out to remove, so
 * a bad rewrite falls back to the drafted subject instead of being used.
 */
export function composeMessage({ draft = '', refined = null } = {}) {
  const fallback = String(draft ?? '').trimEnd();
  const fallbackSubject = fallback.split('\n')[0] ?? '';
  if (!refined || typeof refined !== 'object') {
    return { message: `${fallback}\n`, subject: fallbackSubject, usedRefined: false, reason: 'no-rewrite' };
  }
  const subject = String(refined.subject ?? '').replace(/\s+/g, ' ').trim();
  if (subject === '') return { message: `${fallback}\n`, subject: fallbackSubject, usedRefined: false, reason: 'empty-subject' };
  if (/^\d{4}[-/年.]\d{1,2}/.test(subject)) {
    return { message: `${fallback}\n`, subject: fallbackSubject, usedRefined: false, reason: 'dated-subject' };
  }
  if (subject.length > MESSAGE_MAX) {
    return { message: `${fallback}\n`, subject: fallbackSubject, usedRefined: false, reason: 'subject-too-long' };
  }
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
export function decideCommit({
  now = Date.now(),
  project = {},
  state = {},
  head = null,
  branch = '',
  operation = null,
  changes = {},
  staged = [],
  enabled = true,
} = {}) {
  const quiet = { ...DEFAULT_QUIET, ...(project.quiet ?? {}) };
  const intervalMinutes = nextIntervalMinutes(state.ema ?? 0, project.interval);
  const dueBase = { commit: false, squash: false, intervalMinutes, dueAt: state.nextDueAt ?? 0 };
  if (enabled !== true) return { ...dueBase, reason: 'disabled' };
  if (head === null) return { ...dueBase, reason: 'unborn-branch' };
  if (operation) return { ...dueBase, reason: `operation:${operation}` };
  const allowed = Array.isArray(project.branchAllow) ? project.branchAllow : null;
  if (allowed && allowed.length > 0 && !allowed.includes(branch)) return { ...dueBase, reason: 'branch-not-allowed' };
  if (Array.isArray(staged) && staged.length > 0) return { ...dueBase, reason: 'staged-by-user' };
  const lines = Number(changes.total) || 0;
  if (lines === 0 && (Number(changes.files?.length) || 0) === 0) return { ...dueBase, reason: 'no-changes' };
  const quietMs = Math.max(Number(quiet.settleSeconds) || 0, Number(quiet.writeQuietSeconds) || 0) * 1000;
  const newest = Number(changes.newestMtime) || 0;
  if (quietMs > 0 && newest > 0 && now - newest < quietMs) return { ...dueBase, reason: 'settling' };
  const due = Number(state.nextDueAt) || 0;
  if (due === 0) {
    const scheduled = now + intervalMinutes * 60_000;
    return { ...dueBase, reason: 'scheduled', dueAt: scheduled, intervalMinutes };
  }
  if (now < due) return { ...dueBase, reason: 'waiting', dueAt: due };
  return { commit: true, squash: false, reason: 'due', dueAt: due, intervalMinutes, lines };
}

/**
 * May this snapshot be folded into the previous one?
 *
 * Folding is only allowed on our own chain: if the user committed in between, the
 * new snapshot belongs on top of their work, never inside it.
 */
export function decideSquash({
  now = Date.now(),
  state = {},
  head = null,
  headMessage = '',
  lines = 0,
  squash = DEFAULT_SQUASH,
} = {}) {
  const policy = { ...DEFAULT_SQUASH, ...(squash ?? {}) };
  if (!state.lastAutoSha) return { squash: false, reason: 'no-chain' };
  if (head !== state.lastAutoSha) return { squash: false, reason: 'user-commit-since' };
  if (!isOurCommit(headMessage)) return { squash: false, reason: 'not-our-commit' };
  const since = now - (Number(state.lastAutoAt) || 0);
  if (since > policy.maxChainAgeMinutes * 60_000) return { squash: false, reason: 'chain-too-old' };
  if (since > policy.maxIdleBeforeSquashMinutes * 60_000) return { squash: false, reason: 'idle-too-long' };
  if ((Number(state.chainCount) || 0) + 1 > policy.maxSquashCommits) return { squash: false, reason: 'chain-full' };
  if ((Number(state.chainLines) || 0) + (Number(lines) || 0) > policy.maxLineGrowth) {
    return { squash: false, reason: 'chain-too-large' };
  }
  return { squash: true, reason: 'fold-into-chain' };
}

/** Shape of the persisted file; bumped when the record stops being compatible. */
export const AUTOCOMMIT_VERSION = 2;
/** Where the projects, per-repository state and history live. */
export function autocommitFile(storeRoot) {
  return process.env.DSH_ARCHIVED_DIGEST_AUTOCOMMIT || join(String(storeRoot ?? ''), 'autocommit.json');
}
/** Empty record, so a fresh install and a corrupt file behave the same. */
export function emptyAutocommit() {
  return { version: AUTOCOMMIT_VERSION, projects: [], state: {}, history: [], migratedFrom: null };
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
/**
 * Turn a GitAutoManager `config.json` into project entries.
 *
 * The field names are the daemon's (`settleGrace`, `writeQuietPeriod`, Go
 * duration strings), so the conversion happens once here instead of leaking into
 * the tick. `compileGate` is dropped: this plugin cannot compile a Unity project,
 * and pretending to would silently turn the gate into "always allow".
 */
export function migrateProjects(config) {
  const rows = Array.isArray(config?.projects) ? config.projects : [];
  const projects = [];
  for (const row of rows) {
    const squash = row?.squash ?? {};
    projects.push(normalizeProject({
      repoRoot: row?.repoRoot ?? row?.path,
      name: row?.name,
      enabled: row?.enabled !== false,
      branchAllow: row?.branchAllow,
      interval: row?.interval,
      squash: {
        maxSquashCommits: squash.maxSquashCommits,
        maxLineGrowth: squash.maxLineGrowth,
        maxIdleBeforeSquashMinutes: parseGoDurationMinutes(squash.maxIdleBeforeSquash, DEFAULT_SQUASH.maxIdleBeforeSquashMinutes),
        maxChainAgeMinutes: parseGoDurationMinutes(squash.maxChainAge, DEFAULT_SQUASH.maxChainAgeMinutes),
      },
      quiet: {
        settleSeconds: parseGoDurationSeconds(row?.settleGrace, DEFAULT_QUIET.settleSeconds),
        writeQuietSeconds: parseGoDurationSeconds(row?.writeQuietPeriod, DEFAULT_QUIET.writeQuietSeconds),
      },
    }));
  }
  return projects.filter((project) => project.repoRoot !== '');
}
/** Newest first, capped — the record is a log, not an archive. */
export function appendHistory(history, entry, { max = 200 } = {}) {
  const rows = Array.isArray(history) ? history.slice() : [];
  rows.unshift(entry);
  return rows.length > max ? rows.slice(0, max) : rows;
}

/** Where the daemon this feature replaces kept its project list. */
const GIT_AUTOMANAGER_CONFIG = process.env.DSH_ARCHIVED_DIGEST_GIT_CONFIG
  || 'E:\\GitAutoManager\\config.json';

/**
 * Read the record, or adopt the daemon's project list on the very first run.
 *
 * Migration happens once, on read, and only when there is no record yet: the
 * point is to spare the user from re-typing two repository paths, not to keep
 * syncing with a config file that may be edited afterwards.
 */
export async function readAutocommit(storeRoot) {
  const file = autocommitFile(storeRoot);
  let parsed = null;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    parsed = null;
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return {
      version: AUTOCOMMIT_VERSION,
      projects: (Array.isArray(parsed.projects) ? parsed.projects : [])
        .map((row) => normalizeProject(row))
        .filter((project) => project.repoRoot !== ''),
      state: parsed.state && typeof parsed.state === 'object' && !Array.isArray(parsed.state) ? parsed.state : {},
      history: Array.isArray(parsed.history) ? parsed.history.slice(0, 200) : [],
      migratedFrom: typeof parsed.migratedFrom === 'string' ? parsed.migratedFrom : null,
    };
  }
  const adopted = await adoptDaemonConfig();
  return adopted ?? emptyAutocommit();
}

/** The daemon's projects, or null when there is nothing to adopt. */
async function adoptDaemonConfig() {
  try {
    const raw = JSON.parse(await readFile(GIT_AUTOMANAGER_CONFIG, 'utf8'));
    const projects = migrateProjects(raw);
    if (projects.length === 0) return null;
    return { ...emptyAutocommit(), projects, migratedFrom: GIT_AUTOMANAGER_CONFIG };
  } catch {
    return null;
  }
}

/** Write the record atomically; a torn file would lose the chain bookkeeping. */
export async function writeAutocommit(storeRoot, data) {
  const file = autocommitFile(storeRoot);
  const tmp = `${file}.tmp-${process.pid}`;
  const payload = `${JSON.stringify({
    version: AUTOCOMMIT_VERSION,
    projects: Array.isArray(data?.projects) ? data.projects : [],
    state: data?.state ?? {},
    history: (Array.isArray(data?.history) ? data.history : []).slice(0, 200),
    migratedFrom: data?.migratedFrom ?? null,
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
 * One pass over one repository: measure, decide, maybe commit.
 *
 * Every side effect outside this function is a parameter, so the whole tick can
 * be exercised with a fake git adapter, a fixed clock and a fake rewrite hook.
 * The caller owns persistence: this returns the next state and history entry
 * rather than writing them, so a crash mid-tick cannot leave a half-updated chain.
 */
export async function runAutocommitTick({
  data = emptyAutocommit(),
  project = {},
  git = null,
  now = Date.now(),
  dryRun = false,
  enabled = false,
  messageLlm = false,
  refine = null,
} = {}) {
  if (!git) throw new Error('runAutocommitTick needs a git adapter');
  const entry = normalizeProject(project);
  const state = { ...(data.state?.[entry.repoRoot] ?? {}) };
  const skipped = (reason, extra = {}) => ({
    action: 'skip',
    reason,
    ...extra,
    state: { ...state, ...(extra.statePatch ?? {}), lastReason: reason },
    historyEntry: null,
  });

  if (!(await git.isRepo())) return skipped('not-a-repo');
  const head = await git.head();
  const branch = await git.branch();
  const operation = await git.operation();
  const raw = await git.changes();
  const newestMtime = await git.newestMtime(raw.files);
  const changes = { ...raw, newestMtime };
  const staged = await git.stagedPaths();
  const decision = decideCommit({ now, project: entry, state, head, branch, operation, changes, staged, enabled });

  if (!decision.commit) {
    const patch = { lastSeenSha: head };
    if (decision.reason === 'scheduled') patch.nextDueAt = decision.dueAt;
    if (decision.reason === 'no-changes' && Number(state.chainCount) > 0) patch.chainLines = state.chainLines;
    return skipped(decision.reason, {
      statePatch: patch,
      branch,
      head,
      changes,
      intervalMinutes: decision.intervalMinutes,
      dueAt: decision.dueAt,
    });
  }

  const headMessage = await git.headMessage();
  const squashDecision = decideSquash({
    now,
    state,
    head,
    headMessage,
    lines: changes.total,
    squash: entry.squash,
  });
  const draft = draftMessage({ changes, branch, now, projectName: entry.name });
  let refined = null;
  let rewriteNote = messageLlm ? 'none' : 'off';
  if (messageLlm && typeof refine === 'function') {
    try {
      const summary = await git.diffSummary({ hunkLimit: 60 });
      refined = await refine({ draft, changes, summary, branch });
      rewriteNote = refined ? 'refined' : 'none';
    } catch (error) {
      rewriteNote = `failed:${String(error?.message ?? error).slice(0, 80)}`;
    }
  }
  const composed = composeMessage({ draft, refined });
  const ema = updateEma(state.ema, changes.total, entry.interval?.emaAlpha, Number(state.ema) > 0);
  const intervalMinutes = nextIntervalMinutes(ema, entry.interval);
  const nextDueAt = Math.max(now, (Number(state.lastAutoAt) || now) + intervalMinutes * 60_000);
  const result = {
    action: 'skip',
    reason: squashDecision.reason,
    subject: composed.subject,
    message: composed.message,
    branch,
    head,
    changes,
    intervalMinutes,
    dueAt: nextDueAt,
    rewritten: rewriteNote,
    historyEntry: null,
    state,
  };
  if (dryRun) {
    return {
      ...result,
      action: 'dry-run',
      state: { ...state, lastSeenSha: head, lastReason: 'dry-run', ema, nextDueAt },
    };
  }

  let sha;
  let action;
  let message = composed.message;
  if (squashDecision.squash) {
    // Stage first: an amend without staged changes would rewrite the message and
    // leave the very change it describes in the working tree.
    await git.addAll();
    message = mergeIntoChain(headMessage, composed.message);
    sha = await git.amend(message);
    action = 'squash';
  } else {
    await git.addAll();
    sha = await git.commit(message);
    action = 'commit';
  }
  const chainCount = squashDecision.squash ? (Number(state.chainCount) || 0) + 1 : 1;
  const chainLines = squashDecision.squash ? (Number(state.chainLines) || 0) + changes.total : changes.total;
  const nextState = {
    lastSeenSha: sha,
    lastAutoSha: sha,
    lastAutoAt: now,
    nextDueAt,
    ema,
    chainCount,
    chainLines,
    lastMessage: composed.subject,
    lastReason: action,
  };
  return {
    ...result,
    action,
    sha,
    message,
    state: nextState,
    historyEntry: {
      repoRoot: entry.repoRoot,
      name: entry.name,
      at: now,
      sha,
      subject: composed.subject,
      files: changes.files?.length ?? 0,
      inserted: changes.inserted ?? 0,
      deleted: changes.deleted ?? 0,
      reason: action,
      llm: rewriteNote,
    },
  };
}

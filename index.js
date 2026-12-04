/**
 * dsh-archived-digest — Host half.
 *
 * Archived sessions are, on this machine, 77 conversations and 411 MB of logs
 * that nobody will read again. This plugin turns each one into a short memory
 * plus (optionally) a reusable skill, stores them in one managed place, and can
 * then reclaim the log bytes.
 *
 * Three roots of the design:
 *
 *  - **Nothing is deleted before its memory is on disk.** `digester.js` enforces
 *    the order; this file only exposes it.
 *  - **Automation is opt-in and can be switched off.** With `autoEnabled: false`
 *    there is no timer, no background work, and the plugin is purely manual.
 *  - **The panel is the control surface.** Every action is one HTTP route that
 *    wraps one function, and the same functions back the agent tools, so the UI
 *    and the model cannot drift.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import {
  paths,
  ensureStore,
  readMemoryIndex,
  readSkillIndex,
  storeStats,
  removeMemory,
  removeSkill,
  unmirrorSkill,
  remirrorSkill,
  purgeTrash,
  resolveDshHome,
} from './lib/memory-store.js';
import { readUsage, recordLoad, decideMirrorQuota } from './lib/skill-usage.js';
import { applyCuration, planCuration, CURATION_MERGE_THRESHOLD } from './lib/skill-curate.js';
import { listArchivedSessions, listLiveSessions, totalLogBytes, findSessionDir, sessionDirectories, sessionUsageMeta, rewriteArchivedIds } from './lib/inventory.js';
import {
  DEFAULT_RETENTION,
  emptyRetention,
  planRetention,
  reclaimableBytes,
  readRetention,
  writeRetention,
  tierOf,
  isDurableStore,
} from './lib/retention.js';
import { packDir, unpackFile, packFileFor, countEntries } from './lib/session-pack.js';
import { readState, writeState, pushRun } from './lib/state.js';
import {
  digestOne,
  digestLiveIncremental,
  cleanupSession,
  needsDigest,
  runBatch,
  readSessionSource,
  resolveLlm,
} from './lib/digester.js';
import { readCursors, getCursor, cursorStats, cursorLabel } from './lib/live-cursor.js';
import { selfCheck, catalogCost, findRedundantSkills } from './lib/selfcheck.js';
import { routeCandidates, modelCatalog, completeWithFallback, parseJsonReply } from './lib/llm.js';
import { sharedRouteHealth } from './lib/route-health.js';
import { DEFAULT_COOLDOWN, DEFAULT_INTERVAL, projectCandidate, readAutocommit, writeAutocommit, runAutocommitTick } from './lib/autocommit.js';
import { createGit } from './lib/git.js';
import {
  readFacts,
  writeFacts,
  searchFacts,
  renderFacts,
  factStats,
  applyWrite,
  forgetFact,
  strengthOf,
  tokensOf,
  coverage,
  FACT_KINDS,
  MIN_RELEVANCE,
} from './lib/facts.js';
import { relevanceOf, AUTHORITY_WEIGHT } from './lib/relevance.js';
import { queryUnits, corpusStats, scoreAgainst } from './lib/retrieval.js';
import { ensureIndex, indexStatus } from './lib/search-index.js';
import {
  buildTopics,
  findTopics,
  ingestDigestFacts,
  pruneTopics,
} from './lib/consolidate.js';
import { readContentIndex, readArchivedTranscript, contentStats, archiveTranscript } from './lib/content-archive.js';
import { extractFullSource } from './lib/session-log.js';
import { factAuthority, authorityRank } from './lib/authority.js';
import {
  readRules,
  writeRules,
  createRule,
  approveRule,
  withdrawRule,
  resolveConflict,
  listConflicts,
  activeRules,
} from './lib/rules-store.js';
import { compileRulesContext } from './lib/rules.js';
import { RECALL_KIND, RECALL_PLUGIN, promptTextOf, shouldRecall, composeRecallBlock, buildRecallMessage } from './lib/auto-recall.js';
import { readStanding, STANDING_HEADER, STANDING_REANCHOR_HEADER } from './lib/standing.js';

export const inject = ['webServer', 'tools'];

const NS = 'dsh-archived-digest';

/**
 * Automatic passes.
 *
 * These used to be settings, but nothing in the panel could change them, so in
 * practice they were constants with extra steps. Keeping them here makes the
 * schedule readable in one place instead of spread across a JSON file.
 */
const COMPACT_INTERVAL_MINUTES = 720;
const INCREMENTAL_MIN_EVENTS = 40;

/**
 * Character budget for the deep-tier fallback sweep.
 *
 * Only spent when the shallow tiers returned nothing at all, so a normal query
 * never pays it. The real store holds 15 archives totalling 2.0M characters
 * (largest single archive 1.5M), so this covers the whole set today while still
 * bounding the worst case once the store grows.
 */
const DEEP_SCAN_CHAR_BUDGET = 4_000_000;

/**
 * How much raw transcript the recall block may carry, in total.
 *
 * The excerpt tier is the last one and the most expensive to read: it is
 * conversation, not conclusions. It used to be capped per entry (600 chars)
 * while a session can yield several windows, so one query injected 4.4 KB of
 * old transcript behind semantic tiers that had returned nothing. A shared
 * budget ends that: the first window gets the room, the rest are counted out.
 */
/**
 * Rank session memories for a query.
 *
 * The memory tier and the panel's list share one scorer so they cannot disagree
 * about "this answer is about your question". Rarity weighting (lib/retrieval)
 * replaced the coverage floor here too: a sentence used to match nothing while a
 * four-character keyword matched everything, and both looked like policy.
 * @param {Array<{title?: string, summary?: string, tags?: string[], digestedAt?: string}>} entries
 * @param {string} query
 */
function rankMemories(entries, query) {
  const haystacks = entries.map((entry) => `${entry.title ?? ''} ${entry.summary ?? ''} ${(entry.tags ?? []).join(' ')}`);
  const units = queryUnits(query);
  const stats = corpusStats(haystacks);
  return entries
    .map((entry, i) => ({ entry, ...scoreAgainst(units, stats, haystacks[i]) }))
    .filter((row) => row.passes)
    .sort((a, b) => (b.score !== a.score
      ? b.score - a.score
      : String(b.entry.digestedAt ?? '').localeCompare(String(a.entry.digestedAt ?? ''))));
}

const EXCERPT_BLOCK_BUDGET = 600;

/**
 * Render the excerpt section under one shared character budget.
 * @param {Array<{sessionId: string, title?: string|null, text?: string}>} excerpts
 * @param {(value: unknown, max: number) => string} clipBlock
 */
function renderExcerpts(excerpts, clipBlock) {
  const lines = [];
  let used = 0;
  for (const entry of excerpts) {
    if (used >= EXCERPT_BLOCK_BUDGET) break;
    const head = `- **${entry.title ?? entry.sessionId}** (${entry.sessionId}):\n\n`;
    const room = EXCERPT_BLOCK_BUDGET - used - head.length;
    if (room < 120) break;
    const text = clipBlock(entry.text, Math.min(600, room));
    const line = `${head}${text}`;
    lines.push(line);
    used += line.length;
  }
  if (lines.length < excerpts.length) {
    lines.push(`- …${excerpts.length - lines.length} more excerpts not shown (ask for one session)`);
  }
  return lines.join('\n\n');
}
/**
 * A build command is a shell line the user wrote, so it runs through a shell with
 * a timeout and a bounded buffer: a hung or chatty build must not wedge the timer.
 */
const execAsync = promisify(exec);
const ROUTE_BASE = '/api/dsh-archived-digest';
/**
 * Build stamp for the running instance. Exposed in /status so a stale host — one
 * still executing a pre-edit copy of this file — is visible from the panel
 * instead of looking like a logic bug. Bump on every behavioural change.
 */
// Bumped whenever the plugin's own behaviour changes. The panel shows it, and
// scripts/reload.sh asserts it, so "the fix did not help" can never secretly mean
// "the host is still executing the previous module graph".
const BUILD = 'facts-index-14';
/** Mutating requests must carry this header (client marker, CSRF fence). */
const CLIENT_MARKER_HEADER = 'x-dsh-archived-digest';
const MAX_BODY_BYTES = 1 << 20;

/** Runtime settings, persisted in the store so the panel can edit them. */
const DEFAULT_SETTINGS = {
  /**
   * Master switch for the background pass.
   *
   * On by default: a memory plugin that forgets everything you talk about until
   * someone presses a button is not a memory. The pass is bounded on both sides —
   * `autoMaxPerRun` sessions per interval, and only sessions that need it — so
   * leaving it on costs a predictable trickle of model calls rather than a burst.
   */
  autoEnabled: true,
  /** Minutes between automatic passes. */
  autoIntervalMinutes: 30,
  /** Max sessions digested per automatic pass (cost control). */
  autoMaxPerRun: 3,
  /** Retry sessions that previously failed with a non-permanent error. */
  autoRetryFailed: true,
  /** What to do with a session's log after a successful digest. */
  cleanupMode: 'off', // off | logs | dir | trash
  /** Only clean sessions older than N days (avoids touching recent ones). */
  cleanupMinAgeDays: 7,
  /** Write skills as well as memories. */
  extractSkills: true,
  /** Fold each digest's facts into the fact ledger (merged, not appended). */
  extractFacts: true,
  /** Re-cluster topics automatically after a digest batch. */
  autoConsolidate: true,
  /**
   * Also digest *live* (not-yet-archived) sessions, so the conversation you just
   * had reaches memory.
   *
   * On, because the freshly finished conversation is the one a user expects to be
   * remembered. It stays bounded by `liveMaxPerRun` and by the settle window, so a
   * backlog of 400 old live sessions is drained a few at a time instead of in one
   * expensive sweep.
   */
  captureLiveSessions: true,
  /** How many settled live sessions an automatic pass may digest. */
  liveMaxPerRun: 2,
  /** A live log must be quiet this long before it counts as finished. */
  liveSettleSeconds: 90,
  /**
   * The retention ladder. On by default: the complaint it answers is not
   * "archive things I forgot" but "the active list grows until the sidebar
   * is unusable", and that only gets fixed if nobody has to remember to fix it.
   *
   * Every rung is reversible: cold is a label, archiving is one entry in DSH's
   * own archived list, digesting writes the memory first, and packing keeps the
   * conversation in a `.tar.gz` that `restore` unpacks back in place.
   */
  retentionEnabled: true,
  /** Days without use before a session is labelled cold. */
  retentionColdDays: DEFAULT_RETENTION.coldDays,
  /** Days without use before a session leaves the active list. */
  retentionArchiveDays: DEFAULT_RETENTION.archiveDays,
  /** Days a session must have been archived before it is digested. */
  retentionDigestDays: DEFAULT_RETENTION.digestAfterArchiveDays,
  /** Days a session must have been archived before its directory is packed. */
  retentionPackDays: DEFAULT_RETENTION.packAfterArchiveDays,
  /** Never judge a session whose log changed this recently. */
  retentionQuietMinutes: DEFAULT_RETENTION.quietMinutes,
  /**
   * Minutes between automatic ladder passes.
   *
   * Six hours sounded gentle, but the first real plan found 473 sessions to
   * archive and one pass moves 40 — that is three days of the sidebar staying
   * unusable, which is the exact complaint this feature answers. Two hours with
   * the same 40-per-pass ceiling converges in about a day and still never moves
   * more than 40 sessions at once.
   */
  retentionIntervalMinutes: 120,
  /** Most sessions archived by one pass (the first pass finds hundreds). */
  retentionMaxPerRun: 40,
  /**
   * Fold near-duplicate skills automatically.
   *
   * On by default because the alternative is a catalog that only grows: measured on
   * a real store, 149 skills at ~3,600 tokens *per turn*, 146 of them from a single
   * session each. Merging is also safe to leave unattended — a removed skill is
   * archived to `skill-trash/`, never deleted, so the catalog shrinks while the
   * lesson stays recoverable.
   */
  selfCheckMergeSkills: true,
  /**
   * Retire skills whose only subject is the delegation protocol itself.
   *
   * Measured on this machine: 25 of 514 skills retold one incident — "delegated to
   * review, the mnemon tools were not bound, so I reported skipped instead of faking
   * a write" — most with near-identical descriptions. They are the one family that
   * is repetition rather than knowledge. Skills that were ever loaded are never
   * retired, and everything removed is archived to `skill-trash/`.
   */
  retireDelegationMeta: true,
  /** Let a self-check purge quarantined trash directories. */
  selfCheckPurgeTrash: false,
  /**
   * Push relevant memory into every turn instead of waiting to be asked.
   *
   * On because the pull model measurably did not work: over 524 sessions the
   * tool was called 34 times, 19 of them by my own probes, and the real work
   * used it once. A memory nobody queries is a write-only log.
   */
  autoRecall: true,
  /** Prompts shorter than this carry no topic worth searching for. */
  autoRecallMinChars: 6,
  /** Hard character budget for the injected block, header and footer included. */
  autoRecallMaxChars: 1400,
  /** Rows per tier for the automatic lookup. Deliberately smaller than the tool. */
  autoRecallTopics: 3,
  autoRecallFacts: 6,
  autoRecallMemories: 3,
  /**
   * Re-state the session's standing constraints on every turn.
   *
   * The auto-recall block only fires when a topical tier matches, which is right
   * for answers and wrong for rules: "继续" matches nothing, and that is exactly
   * the turn where a constraint set 40 turns ago has to survive. Measured on a
   * public design thread: adherence 75% -> 15-28% after compaction, 42-50% with
   * verbatim re-injection.
   */
  standingInject: true,
  standingMaxChars: 700,
  /**
   * Keep the *visible* catalogue small, whatever the store holds.
   *
   * Only the mirror under `$DSH_HOME/skills` is billed every turn, and on this
   * machine 527 skills were mirrored while 480 had never been loaded once:
   * 53,778 characters ≈ 24,445 tokens per turn, 92.8% of it for lessons nobody
   * opened. Withdrawing an unused mirror costs nothing — the skill stays in the
   * store, stays searchable, and can be put back.
   */
  mirrorQuota: true,
  /** Upper bound on how many skills stay visible at once. */
  mirrorMaxVisible: 120,
  /** Anything produced inside this window stays regardless of load count. */
  mirrorRecentDays: 30,
  /** Transcript chars sent to the model. */
  maxSourceChars: 14000,
  /** Output ceiling per digest. */
  maxTokens: 2400,
  /** Explicit route; empty = auto-pick among registered providers. */
  provider: '',
  model: '',
  /**
   * Snapshot the directory each session is working in.
   *
   * Off by default, because this writes commits into the user's own repositories:
   * discovering that behaviour after the fact is not a switch, it is a surprise.
   * Once on, the unit is the session — a conversation gets a repository in the
   * directory it is working in, and the same conversation continues the same chain
   * when it is resumed days later.
   */
  autocommitEnabled: false,
  /** Report what would be committed without touching the repository. */
  autocommitDryRun: false,
  /** Let the distiller's model rewrite the subject line (the body is never rewritten). */
  autocommitMessageLlm: true,
  /** How often the snapshot pass looks at active sessions. */
  autocommitTickSeconds: 30,
  /**
   * Create a repository when a session works in a plain directory.
   *
   * Scoped to the session's own `cwd` from `session_projcache.json`, never to
   * "whatever is under the panel's projects": initialising a random directory
   * because it happened to be open is not a recoverable mistake.
   */
  autocommitAutoInit: true,
  /**
   * A session still counts as active this long after its last prompt.
   *
   * Only active sessions are looked at, because checking `git status` in 411
   * repositories every thirty seconds is the opposite of cheap — and a session that
   * has not spoken for three hours has nothing new to snapshot.
   */
  autocommitActiveMinutes: 180,
  /** How many sessions one pass may touch (a busy afternoon can have several). */
  autocommitMaxSessions: 6,
  /**
   * The cadence the panel owns.
   *
   * Measured lines decide where in [min, max] the next snapshot sits; the numbers
   * being settings means the panel and the policy can never disagree.
   */
  autocommitMinMinutes: 10,
  autocommitMaxMinutes: 60,
  /** How long each kind of "not now" holds a session. */
  autocommitWritingMinutes: 2,
  autocommitCompileMinutes: 15,
  autocommitUnchangedMinutes: 10,
  /** How long the notice's "later" button defers a session. */
  autocommitSnoozeMinutes: 30,
  /** Tell the user when a snapshot lands, instead of leaving it to be discovered. */
  autocommitNotify: true,
    // The build gate is off by default: running a compiler is a side effect on
    // the user's machine, and the right command differs per project. Turning it on
    // without a command does nothing, which is the safe reading of "enabled".
    autocommitCompileEnabled: false,
    autocommitCompileCommand: '',
    autocommitCompileTimeoutSeconds: 180,
};

function settingsFile(storeRoot) {
  return path.join(paths(storeRoot).root, 'settings.json');
}

async function readSettings(storeRoot) {
  try {
    const raw = await fs.readFile(settingsFile(storeRoot), 'utf8');
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_SETTINGS, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** True when the user (or a previous run) has already persisted settings. */
async function settingsExist(storeRoot) {
  try {
    await fs.access(settingsFile(storeRoot));
    return true;
  } catch {
    return false;
  }
}

async function writeSettings(storeRoot, patch) {
  const current = await readSettings(storeRoot);
  const next = { ...current };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (!(key in DEFAULT_SETTINGS)) continue;
    const expected = typeof DEFAULT_SETTINGS[key];
    if (typeof value !== expected) continue;
    next[key] = value;
  }
  // Guard the ranges the scheduler divides by.
  next.autoIntervalMinutes = Math.min(1440, Math.max(5, Number(next.autoIntervalMinutes) || 30));
  next.autoMaxPerRun = Math.min(20, Math.max(1, Number(next.autoMaxPerRun) || 3));
  next.cleanupMinAgeDays = Math.min(3650, Math.max(0, Number(next.cleanupMinAgeDays) || 0));
  next.maxSourceChars = Math.min(120000, Math.max(2000, Number(next.maxSourceChars) || 14000));
  next.maxTokens = Math.min(16000, Math.max(400, Number(next.maxTokens) || 2400));
  await ensureStore(storeRoot);
  const file = settingsFile(storeRoot);
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);
  return next;
}

// ── run coordination ────────────────────────────────────────────────────────

/** One in-memory run record; the panel polls `/run` while a batch is going. */
function createRunRegistry() {
  /** @type {{ id: number, kind: string, total: number, done: number, current: string|null, phase: string, startedAt: number, finishedAt: number|null, error: string|null, results: object[], abort: AbortController|null }} */
  let current = null;
  let seq = 0;
  return {
    start(kind, total) {
      seq += 1;
      current = {
        id: seq,
        kind,
        total,
        done: 0,
        current: null,
        phase: 'running',
        startedAt: Date.now(),
        finishedAt: null,
        error: null,
        results: [],
        abort: new AbortController(),
      };
      return current;
    },
    get() {
      if (current === null) return null;
      const { abort, ...rest } = current;
      return { ...rest, aborted: abort.signal.aborted };
    },
    signal() {
      return current?.abort.signal ?? null;
    },
    progress(payload) {
      if (current === null) return;
      current.phase = payload.phase === 'start' ? 'running' : current.phase;
      current.done = payload.phase === 'start' ? payload.index : payload.index + 1;
      current.current = payload.sessionId;
      if (payload.phase === 'done' && payload.outcome) {
        current.results.push({
          sessionId: payload.sessionId,
          ok: payload.outcome.ok === true,
          code: payload.outcome.code ?? 'OK',
          title: payload.outcome.title ?? null,
          message: payload.outcome.ok ? null : String(payload.outcome.message ?? '').slice(0, 300),
          freed: payload.outcome.cleanup?.ok ? payload.outcome.cleanup.freed : 0,
        });
      }
    },
    finish(error) {
      if (current === null) return;
      current.phase = error ? 'failed' : 'finished';
      current.error = error ?? null;
      current.finishedAt = Date.now();
      current.current = null;
    },
    stop() {
      current?.abort.abort();
      return current !== null;
    },
    busy() {
      return current !== null && current.phase === 'running';
    },
  };
}

// ── operational functions (shared by HTTP and tools) ────────────────────────

function buildOps(ctx, storeRootRef) {
  /**
   * Extract the windows of `text` that contain query tokens.
   *
   * Used to drill from a coarse memory hit into the original transcript without
   * shipping the whole archived conversation back to the model. Intervals around
   * hits are merged so overlapping matches become one readable excerpt.
   */
  function matchWindows(text, needles, { window = 260, max = 4 } = {}) {
    if (!text || needles.size === 0) return [];
    const lower = text.toLowerCase();
    const intervals = [];
    for (const needle of needles) {
      const token = String(needle).toLowerCase();
      if (token.length < 1) continue;
      let from = 0;
      let seen = 0;
      while (seen < 20) {
        const at = lower.indexOf(token, from);
        if (at < 0) break;
        intervals.push([Math.max(0, at - Math.floor(window / 2)), Math.min(text.length, at + Math.ceil(window / 2))]);
        from = at + token.length;
        seen += 1;
      }
    }
    if (intervals.length === 0) return [];
    intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged = [];
    for (const [start, end] of intervals) {
      const last = merged[merged.length - 1];
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    return merged.slice(0, max).map(([start, end]) => ({ text: text.slice(start, end).trim() }));
  }

  const runs = createRunRegistry();
  const storeRoot = () => storeRootRef.value;

  async function snapshot({ detail = false } = {}) {
    const root = storeRoot();
    const settings = await readSettings(root);
    const state = await readState(root);
    const memoryIndex = await readMemoryIndex(root);
    const skillIndex = await readSkillIndex(root);
    const stats = await storeStats(root, { detail });
    const inventory = listArchivedSessions({
      digested: Object.fromEntries(Object.entries(state.digested).map(([id, entry]) => [id, entry])),
      cleaned: state.cleaned,
      storeRoot: root,
    });
    const pending = needsDigest(inventory.sessions, state, {
      retryFailed: settings.autoRetryFailed,
      maxAttempts: 3,
    });
    const all = totalLogBytes();
    let memory = { facts: null, topics: 0 };
    try {
      const ledger = await readFacts(root);
      memory = {
        facts: factStats(ledger),
        topics: ledger.topics.length,
      };
    } catch {
      /* a broken ledger must not blank the whole overview */
    }
    let llmReady = false;
    let llmNote = null;
    try {
      const llm = await resolveLlm(ctx);
      if (llm === null) llmNote = 'llm service unavailable';
      else {
        const routes = await routeCandidates(llm, { ctx, provider: settings.provider, model: settings.model, limit: 1 });
        llmReady = routes.length > 0;
        if (!llmReady) llmNote = 'no usable provider/model';
      }
    } catch (error) {
      llmNote = String(error?.message ?? error);
    }
    let cursors = null;
    try {
      cursors = cursorStats(await readCursors(root));
    } catch {
      /* a missing cursor file just means nothing has been captured incrementally */
    }
    const failureRows = Object.entries(state.failed)
      .map(([sessionId, entry]) => ({ sessionId, ...entry }))
      .sort((a, b) => String(b.at).localeCompare(String(a.at)));
    // A status call is a question about the store, not an export of it. The compact
    // shape answers "is anything failing, and why" without shipping 215 attempt
    // logs; `detail: true` still returns everything for a debugging session.
    const failureSummary = (() => {
      const byCode = {};
      for (const row of failureRows) {
        const code = String(row.code ?? 'UNKNOWN');
        byCode[code] = (byCode[code] ?? 0) + 1;
      }
      return {
        total: failureRows.length,
        byCode,
        recent: failureRows.slice(0, 5).map((row) => ({
          sessionId: row.sessionId,
          code: row.code,
          at: row.at,
          message: String(row.message ?? '').slice(0, 160),
        })),
      };
    })();
    return {
      ok: true,
      build: BUILD,
      settings,
      llm: { ready: llmReady, note: llmNote, health: sharedRouteHealth.snapshot() },
      store: { ...stats, root, factsIndex: indexStatus() },
      memory,
      live: cursors,
      counts: {
        archived: inventory.archivedCount,
        missing: inventory.missing,
        present: inventory.sessions.filter((s) => s.present).length,
        digested: inventory.sessions.filter((s) => s.digestedAt).length,
        cleaned: Object.keys(state.cleaned).length,
        pending: pending.length,
        failed: Object.keys(state.failed).length,
        memories: Object.keys(memoryIndex.entries).length,
        skills: Object.keys(skillIndex.entries).length,
        facts: memory.facts?.live ?? 0,
        topics: memory.topics ?? 0,
        liveCaptured: cursors?.sessions ?? 0,
        liveSegments: cursors?.segments ?? 0,
      },
      bytes: {
        archivedLogs: inventory.totalBytes,
        allLogs: all.bytes,
        allSessions: all.sessions,
        workspaces: all.workspaces,
        freed: Number(state.totals.freedBytes ?? 0),
        store: stats.memoryBytes + stats.skillBytes,
      },
      run: runs.get(),
      runs: detail === true ? state.runs : state.runs.slice(0, 5),
      failures: detail === true ? { total: failureRows.length, rows: failureRows.slice(0, 40) } : failureSummary,
    };
  }

  async function sessions() {
    const root = storeRoot();
    const state = await readState(root);
    const settings = await readSettings(root);
    const inventory = listArchivedSessions({ digested: state.digested, cleaned: state.cleaned, storeRoot: root });
    const live = listLiveSessions({ digested: state.digested });
    const settleMs = Math.max(10_000, Number(settings.liveSettleSeconds) * 1000);
    const livePending = needsDigest(live.sessions, state, {
      retryFailed: settings.autoRetryFailed,
      live: true,
      settleMs,
    });
    const decorate = (session) => ({
      ...session,
      failed: state.failed[session.sessionId] ?? null,
      // The panel needs to know why a row is not actionable.
      blocked: session.digestedAt ? 'digested' : (session.pinned ? 'pinned' : (session.present ? null : 'missing')),
    });
    return {
      ok: true,
      sessions: inventory.sessions.map(decorate),
      // Live sessions are a separate list so the archived view keeps its shape.
      live: live.sessions.map(decorate),
      liveReady: livePending.map((session) => session.sessionId),
      counts: {
        archived: inventory.archivedCount,
        pending: needsDigest(inventory.sessions, state, { retryFailed: settings.autoRetryFailed }).length,
        live: live.liveCount,
        livePending: livePending.length,
        liveBytes: live.totalBytes,
      },
    };
  }

  /**
   * List per-session memories. With a query this is a token-overlap search over
   * title + summary + tags (ranked by hit ratio, then recency), not a raw
   * substring scan, so a query for a concept still finds the memory that
   * describes it in different words.
   */
  async function memories(query) {
    const root = storeRoot();
    const index = await readMemoryIndex(root);
    const contentIndex = await readContentIndex(root);
    const all = Object.values(index.entries ?? {});
    const q = String(query ?? '').trim();
    let list = all;
    if (q !== '') {
      // Same scorer and the same gate as the recall memory tier: rarity-weighted
      // units, not a share of the query's bigrams. The old rule returned nothing
      // for a question and everything for a keyword.
      const scored = rankMemories(all, q);
      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return String(b.entry.digestedAt ?? '').localeCompare(String(a.entry.digestedAt ?? ''));
      });
      list = scored.map((row) => row.entry);
    }
    const out = list.slice(0, 50).map((entry) => ({
      ...entry,
      archived: Boolean(contentIndex.entries?.[entry.sessionId]),
    }));
    // Recency is the ordering for *browsing*. When the caller searched, `list`
    // already arrives in relevance order and re-sorting it by date throws that
    // away — measured on the live store, `门禁脚本` has three memories at 1.00
    // and the panel showed a 0.67 one first, with the best match landing
    // fourth. The floor fix alone looked correct because the tiers agreed on
    // *which* rows to keep, while the order underneath was still wrong.
    if (q === '') out.sort((a, b) => String(b.digestedAt ?? '').localeCompare(String(a.digestedAt ?? '')));
    return { ok: true, memories: out, total: Object.keys(index.entries ?? {}).length, matched: q === '' ? null : out.length };
  }

  async function memory(sessionId) {
    const root = await ensureStore(storeRoot());
    const index = await readMemoryIndex(root.root);
    const entry = index.entries[sessionId];
    if (!entry) return { ok: false, code: 'NOT_FOUND', message: 'no memory for that session' };
    try {
      const text = await fs.readFile(path.join(root.root, entry.file), 'utf8');
      return { ok: true, entry, text };
    } catch (error) {
      return { ok: false, code: 'READ_FAILED', message: String(error?.message ?? error) };
    }
  }

  async function skills() {
    const root = storeRoot();
    const index = await readSkillIndex(root);
    const usage = await readUsage(root);
    const list = Object.values(index.entries)
      .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
      .map((entry) => ({
        ...entry,
        loads: Number(usage[entry.slug]?.loads) || 0,
        lastLoadedAt: usage[entry.slug]?.lastLoadedAt ?? null,
        visible: Boolean(entry.mirror),
      }));
    return { ok: true, skills: list, total: list.length, visible: list.filter((entry) => entry.visible).length };
  }

  /**
   * Withdraw or restore catalogue mirrors.
   *
   * `apply: false` is the default because this is the one operation that changes
   * what the agent can see without writing anything new — the panel and the
   * scheduler call it explicitly.
   */
  async function mirrorQuota({ apply = false, max, recentDays, restore = [] } = {}) {
    const root = await ensureStore(storeRoot());
    const settings = await readSettings(root.root);
    const index = await readSkillIndex(root.root);
    const usage = await readUsage(root.root);
    const decision = decideMirrorQuota({
      entries: index.entries,
      usage,
      max: Number(max) > 0 ? Number(max) : Number(settings.mirrorMaxVisible),
      recentDays: Number.isFinite(Number(recentDays)) ? Number(recentDays) : Number(settings.mirrorRecentDays),
      now: Date.now(),
    });
    const restored = [];
    for (const slug of restore.map(String)) {
      const result = await remirrorSkill(root.root, slug);
      restored.push({ slug, ok: result.ok, error: result.error ?? null });
    }
    const changed = [];
    if (apply) {
      for (const slug of decision.unmirror) {
        const result = await unmirrorSkill(root.root, slug);
        if (result.removed) changed.push(slug);
      }
    }
    return {
      ok: true,
      applied: apply === true,
      mirrored: decision.mirrored,
      wouldWithdraw: decision.unmirror.length,
      withdrawn: changed.length,
      withdrawnSlugs: apply ? changed : decision.unmirror.slice(0, 50),
      kept: decision.keep.length,
      max: decision.max,
      recentDays: decision.recentDays,
      restored,
    };
  }

  async function skill(slug) {
    const root = await ensureStore(storeRoot());
    const index = await readSkillIndex(root.root);
    const entry = index.entries[slug];
    if (!entry) return { ok: false, code: 'NOT_FOUND', message: 'no such skill' };
    try {
      const text = await fs.readFile(path.join(root.root, entry.file), 'utf8');
      return { ok: true, entry, text };
    } catch (error) {
      return { ok: false, code: 'READ_FAILED', message: String(error?.message ?? error) };
    }
  }

  /** Run a digest batch. Returns as soon as the batch is registered. */
  async function digest({ sessionIds, limit, force, live }) {
    if (runs.busy()) return { ok: false, code: 'BUSY', message: 'a digest run is already in progress' };
    const root = storeRoot();
    const settings = await readSettings(root);
    const state = await readState(root);
    const inventory = listArchivedSessions({ digested: state.digested, cleaned: state.cleaned, storeRoot: root });
    const liveInventory = listLiveSessions({ digested: state.digested });
    const settleMs = Math.max(10_000, Number(settings.liveSettleSeconds) * 1000);

    // Explicit ids may name either scope — a caller passing an id it read from
    // the live list must not get "unknown session" back.
    const known = new Map([
      ...inventory.sessions.map((session) => [session.sessionId, session]),
      ...liveInventory.sessions.map((session) => [session.sessionId, session]),
    ]);
    let targets;
    if (Array.isArray(sessionIds) && sessionIds.length > 0) {
      targets = sessionIds
        .map((id) => known.get(String(id)))
        .filter((session) => session !== undefined)
        // A live session is never "cleaned", so this filter is archived-only in
        // practice; it stays here because `force` must still mean what it says.
        .filter((session) => force || !session.cleanedAt);
    } else if (live === true || (live === undefined && settings.captureLiveSessions === true)) {
      targets = needsDigest(liveInventory.sessions, state, {
        retryFailed: settings.autoRetryFailed,
        live: true,
        settleMs,
      });
      const liveCap = Math.min(20, Math.max(1, Number(settings.liveMaxPerRun) || 2));
      targets = targets.slice(0, Number(limit) > 0 ? Number(limit) : liveCap);
    } else {
      targets = needsDigest(inventory.sessions, state, { retryFailed: settings.autoRetryFailed });
    }
    const cap = Math.min(50, Math.max(1, Number(limit) > 0 ? Number(limit) : (targets.length || 1)));
    targets = targets.slice(0, cap);
    if (targets.length === 0) {
      return { ok: true, started: false, message: 'nothing to digest', count: 0 };
    }

    const ids = targets.map((session) => session.sessionId);
    runs.start('digest', ids.length);
    // Fire and forget: the panel polls `/run` for progress.
    void (async () => {
      try {
        const results = await runBatch({
          ctx,
          sessionIds: ids,
          storeRoot: root,
          route: { provider: settings.provider || undefined, model: settings.model || undefined },
          options: {
            extractSkills: settings.extractSkills,
            maxSourceChars: settings.maxSourceChars,
            maxTokens: settings.maxTokens,
            cleanupMode: 'off', // cleanup happens in the separate, age-gated pass
          },
          signal: runs.signal(),
          onProgress: (payload) => runs.progress(payload),
        });
        const failed = results.filter((result) => !result.ok);
        // Facts land in the ledger for every successful digest. This is the
        // step that turns 77 independent summaries into one queryable memory.
        if (settings.extractFacts) {
          for (const result of results) {
            if (!result.ok || !result.digest) continue;
            try {
              await ingestDigestFacts(root, result.digest, result.sessionId);
            } catch (error) {
              console.warn(`[${NS}] fact ingest failed for ${result.sessionId}:`, error);
            }
          }
        }
        let consolidated = null;
        if (settings.autoConsolidate) {
          try {
            consolidated = await consolidate();
          } catch (error) {
            console.warn(`[${NS}] consolidation failed:`, error);
          }
        }
        const finalState = await readState(root);
        pushRun(finalState, {
          kind: 'digest',
          code: failed.length === 0 ? 'OK' : 'PARTIAL',
          count: results.length,
          failed: failed.length,
          topics: consolidated?.topics ?? null,
        });
        await writeState(root, finalState);
        runs.finish(failed.length > 0 && results.length === failed.length ? 'all sessions failed' : null);
      } catch (error) {
        runs.finish(String(error?.message ?? error));
      }
    })();

    return { ok: true, started: true, count: ids.length, sessionIds: ids };
  }

  // ── memory layer: facts, topics, retrieval, export ──────────────────────

  /**
   * Rebuild topics from the fact ledger.
   *
   * Idempotent by construction: topics are a pure function of the facts, so
   * running this repeatedly rewrites rather than accumulates. Pruning runs first
   * so a topic whose facts were all superseded does not linger as an empty shell.
   */
  /**
   * Resolve a fact's subject from the memory written for the session it came from.
   *
   * Facts carry no subject of their own when they were ingested before subjects
   * existed, and subject is what lets facts from *different* sessions group at
   * all: two sessions about the same Unity bug share almost no characters
   * ("碰撞体穿透" vs "ShipHullCollision 扫掠"), so similarity alone leaves nearly
   * every fact in its own topic.
   */
  async function memorySubjectOf(root) {
    const index = await readMemoryIndex(root);
    return (fact) => {
      const sources = Array.isArray(fact?.sources) && fact.sources.length > 0
        ? fact.sources
        : (fact?.source ? [fact.source] : []);
      for (const id of sources) {
        const entry = index.entries[id];
        if (entry?.title) return entry.title;
      }
      return '';
    };
  }

  async function consolidate() {
    const root = storeRoot();
    // Mutates the ledger before writing it back: bypass the shared cache.
    const ledger = await readFacts(root, { fresh: true });
    const subjectOf = await memorySubjectOf(root);
    // Backfill subjects onto facts written before this existed, and persist them,
    // so the ledger stops fragmenting instead of needing a re-digest.
    for (const fact of ledger.facts) {
      if (fact.topic || fact.validUntil) continue;
      const derived = subjectOf(fact);
      if (derived) fact.topic = String(derived).slice(0, 80);
    }
    pruneTopics(ledger);
    const topics = buildTopics(ledger, { subjectOf });
    ledger.topics = topics;
    await writeFacts(root, ledger);
    const state = await readState(root);
    pushRun(state, { kind: 'consolidate', code: 'OK', topics: topics.length });
    await writeState(root, state);
    // `export` used to be reported here. The backend-export layer is gone
    // (nothing ever reached a mounted memory plugin), so the key and the
    // reference that fed it went with it — but this one line was missed and
    // threw a ReferenceError into every consolidation pass.
    return {
      ok: true,
      topics: topics.length,
      facts: factStats(ledger),
    };
  }

  /**
   * Multi-tier recall, coarse → fine:
   *
   * 1. **Topics** — the clustered, high-signal layer; cheap to scan and gives the
   *    context around a query.
   * 2. **Facts** — merged, de-duplicated statements.
   * 3. **Session memories** — per-session digests, so a query about one specific
   *    conversation is found even when no single fact mentions it.
   * 4. **Archived transcripts** — the deep layer. Only sessions that matched
   *    above are opened, and only the windows around the query terms come back,
   *    so the full text is reachable without scanning every archive.
   */
  async function recall(query, options = {}) {
    const root = storeRoot();
    const ledger = await readFacts(root);
    // Persisted document frequencies (`lib/search-index.js`): the first query
    // after every digest write used to re-tokenize all 6,962 facts (~118 ms).
    // `null` means the index was unusable, and `searchFacts` falls back to the
    // in-memory corpus on its own.
    const factsIndex = await ensureIndex(root, ledger);
    const q = String(query ?? '').trim();
    const topics = findTopics(ledger, q, { limit: options.topicLimit ?? 5 });
    // Facts are ranked with the authority chain ahead of relevance: a
    // user-confirmed statement must not lose its slot to a model guess that
    // happens to share more words with the query.
    const facts = searchFacts(ledger, q, {
      limit: options.factLimit ?? 20,
      kind: options.kind ?? null,
      authorityWeight: AUTHORITY_WEIGHT,
      index: factsIndex,
    });

    const memoryIndex = await readMemoryIndex(root);
    const contentIndex = await readContentIndex(root);
    const rulesStore = await readRules(root);
    const rulesCtx = activeRules(rulesStore);
    const needles = q === '' ? new Set() : tokensOf(q);

    const memories = [];
    if (q === '') {
      memories.push(...Object.values(memoryIndex.entries ?? {}).slice(-5));
    } else {
      // Same metric the fact layer uses, and for the same reason. The old score
      // was hits / tokens, a Jaccard ratio with no absolute floor: a single hit
      // inside an 8-token memory scored 0.125 while three hits inside a
      // 230-token memory scored 0.013, so the *shortest* memory always won and
      // every query returned five rows whether or not any of them were about
      // the question. Measured on the real store, 技能合并 matched 8 memories
      // at ratios of 0.009 and below — no floor could separate those.
      const scored = rankMemories(Object.values(memoryIndex.entries ?? {}), q);
      memories.push(...scored.slice(0, options.memoryLimit ?? 5).map((row) => row.entry));
    }

    const excerpts = [];
    let deepScan = false;
    // How much of the query a transcript actually contains. The sweep is a
    // fallback, so it must hold the same bar as the shallow tiers: "any token
    // appears" is not a match — a nonsense query still shares one bigram with
    // an unrelated transcript ("量子引力波" vs a window containing "引力"), and
    // reporting that as a deep hit is worse than reporting nothing.
    const shareFound = (text) => {
      if (needles.size === 0) return 0;
      // Needles are lower-cased by tokensOf, so the haystack must be too —
      // otherwise an identifier like `WW.defineConfig` matches nothing and the
      // sweep reports "not in the archives" for text that is right there.
      const lower = String(text).toLowerCase();
      let seen = 0;
      for (const needle of needles) if (lower.includes(needle)) seen += 1;
      return seen / needles.size;
    };
    const excerptsFrom = async (ids) => {
      const found = [];
      for (const sessionId of ids) {
        try {
          const archived = await readArchivedTranscript(root, sessionId);
          if (!archived.ok) continue;
          for (const window of matchWindows(archived.transcript, needles, { window: 260, max: 4 })) {
            found.push({ sessionId, title: archived.title ?? null, ...window });
          }
        } catch {
          /* a bad archive must not fail the whole recall */
        }
      }
      return found;
    };
    const candidateIds = [...new Set([
      ...memories.map((entry) => entry.sessionId),
      ...facts.map((entry) => entry.fact?.source)
        .filter((source) => typeof source === 'string' && source.startsWith('session:'))
        .map((source) => source.slice('session:'.length)),
    ])].filter((id) => contentIndex.entries?.[id]);
    const limit = options.excerptLimit ?? 3;
    excerpts.push(...await excerptsFrom(candidateIds.slice(0, limit)));

    // The deep tier used to be reachable only through a session the shallow
    // tiers already named, which made "the full text is reachable" a
    // half-truth: a term that appears *only* inside an archived transcript — a
    // quoted line, a code fragment — belongs to no fact and no summary, so
    // nothing above ever pointed at its session and the text was unsearchable.
    // So when the named candidates produced no window at all, sweep the
    // archives under a character budget — and say in the reply that the answer
    // came from the sweep, because that hit is weaker evidence than a fact or a
    // summary that matched on its own.
    // Sweep only when nothing above matched at all. Gating on "no excerpt" is
    // too eager: most facts name a session that was never archived, so the
    // window list is empty even though the fact layer answered the question —
    // and every such query paid for a 2M-character scan while `deepScan`
    // stopped meaning "this answer came from the raw text".
    if (options.deepSweep !== false && facts.length === 0 && memories.length === 0 && excerpts.length === 0 && needles.size > 0 && Object.keys(contentIndex.entries ?? {}).length > 0) {
      let budget = DEEP_SCAN_CHAR_BUDGET;
      const swept = [];
      for (const [sessionId, entry] of Object.entries(contentIndex.entries)) {
        if (swept.length >= limit || budget <= 0) break;
        const size = Number(entry.chars) || 0;
        if (size > budget) continue;
        budget -= size;
        // The catch covers the read only. It used to wrap the scoring too, and
        // that swallowed a real bug for weeks: the threshold below referenced an
        // identifier index.js never imported, so every archive threw and was
        // discarded as "not a match" while the sweep silently did nothing. An
        // unreadable archive is an expected condition; a broken comparison is
        // not, and it must be allowed to fail loudly.
        let archived;
        try {
          archived = await readArchivedTranscript(root, sessionId);
        } catch {
          continue;
        }
        // Only a transcript that actually contains the query earns a slot:
        // otherwise the first three archives in the index consume the limit
        // and the sweep can miss the one that matters.
        if (!archived.ok) continue;
        if (shareFound(archived.transcript) < MIN_RELEVANCE) continue;
        swept.push(sessionId);
      }
      deepScan = swept.length > 0;
      excerpts.push(...await excerptsFrom(swept));
    }

    // The injected block is paid for on every turn, so its unit is the line, not
    // the document. Two measurements forced this shape: every block used to carry
    // an empty rules heading (recall() returns a rules section even when no rule
    // exists, so "block is non-empty" was never evidence that a rule was present),
    // and one session summary is 600-900 characters: two of them ate the whole
    // 1,400-character budget while saying one thing each.
    const clipLine = (value, max) => {
      const text = String(value ?? '').replace(/\s+/g, ' ').trim();
      return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
    };
    const clipBlock = (value, max) => {
      const text = String(value ?? '').trim();
      return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
    };
    // Hard constraints (must / must_not) are carried ahead of prose; if the hard
    // block alone blows the budget, say so instead of dropping a constraint.
    // A heading with no bullet under it is not a constraint, it is noise.
    const rulesSection = rulesCtx.ok
      ? (String(rulesCtx.text ?? '').split('\n').some((line) => line.trim().startsWith('- ')) ? rulesCtx.text : '')
      : `## 规则约束\n（硬约束超出预算，未注入：${rulesCtx.error}）`;
    const block = [
      topics.length > 0
        ? `## Topics\n${topics.map((topic) => `- **${topic.label}**: ${clipLine(topic.body, 240)}`).join('\n')}`
        : '',
      facts.length > 0 ? renderFacts(facts, { heading: 'Facts' }) : '',
      rulesSection,
      memories.length > 0
        ? `## Session memories\n${memories.map((entry) => `- **${entry.title ?? entry.sessionId}** (${entry.sessionId}): ${clipLine(entry.summary, 220)}`).join('\n')}`
        : '',
      excerpts.length > 0
        ? `## Original transcript excerpts\n${renderExcerpts(excerpts, clipBlock)}`
        : '',
    ].filter(Boolean).join('\n\n');

    return {
      ok: true,
      query: q,
      topics,
      facts: facts.map((entry) => ({
        ...entry.fact,
        relevance: Number(entry.relevance.toFixed(3)),
        strength: Number(entry.strength.toFixed(3)),
        score: Number(entry.score.toFixed(3)),
      })),
      memories: memories.map((entry) => ({
        sessionId: entry.sessionId,
        title: entry.title,
        summary: entry.summary,
        tags: entry.tags ?? [],
        digestedAt: entry.digestedAt,
        archived: Boolean(contentIndex.entries?.[entry.sessionId]),
      })),
      excerpts,
      // True when no session was named by the shallow tiers, so the archives
      // had to be swept to reach the original text. The reply says so, because
      // a deep hit is weaker evidence than a fact or summary that matched on its
      // own, and because the sweep costs a bounded read of every archive.
      deepScan,
      block,
      rules: {
        active: rulesStore.rules.filter((rule) => rule.status === 'active').length,
        candidate: rulesStore.rules.filter((rule) => rule.status === 'candidate').length,
        disabled: rulesStore.rules.filter((rule) => rule.status === 'disabled').length,
        conflicts: rulesCtx.conflicts ?? [],
        adjudications: rulesCtx.adjudications ?? [],
        injected: rulesCtx.ok,
      },
      stats: {
        ...factStats(ledger),
        memories: Object.keys(memoryIndex.entries ?? {}).length,
        archived: Object.keys(contentIndex.entries ?? {}).length,
      },
    };
  }

  /** Add one fact by hand (agent or panel), through the same merge pipeline. */
  async function remember(payload) {
    const root = storeRoot();
    const ledger = await readFacts(root, { fresh: true });
    const before = ledger.facts.filter((fact) => !fact.validUntil).length;
    const items = Array.isArray(payload?.facts) ? payload.facts : [payload];
    const applied = [];
    for (const item of items) {
      const result = applyWrite(ledger, {
        text: item?.text,
        kind: FACT_KINDS.includes(item?.kind) ? item.kind : 'fact',
        topic: typeof item?.topic === 'string' ? item.topic : null,
        tags: Array.isArray(item?.tags) ? item.tags : [],
        source: typeof item?.source === 'string' && item.source !== '' ? item.source : 'manual',
        authority: typeof item?.authority === 'string' ? item.authority : undefined,
        confirmation: typeof item?.confirmation === 'string' ? item.confirmation : undefined,
      });
      applied.push({ op: result.op, id: result.fact?.id ?? null, text: result.fact?.text ?? '' });
    }
    const topics = buildTopics(ledger, { subjectOf: await memorySubjectOf(root) });
    ledger.topics = topics;
    await writeFacts(root, ledger);
    return {
      ok: true,
      applied,
      counts: applied.reduce((acc, entry) => {
        acc[entry.op] = (acc[entry.op] ?? 0) + 1;
        return acc;
      }, {}),
      liveBefore: before,
      liveAfter: ledger.facts.filter((fact) => !fact.validUntil).length,
      stats: factStats(ledger),
    };
  }

  /**
   * Rule center operations.
   *
   * Exposes the migrated governance layer: a rule's condition is a restricted
   * JSON tree (validated against an ontology path whitelist, so no `eval` and no
   * SQL), important rules need confirmation under `semi`, and a conflict is
   * resolved by *recording* an adjudication that filters the context — never by
   * deleting a rule.
   */
  async function rules(payload = {}) {
    const root = storeRoot();
    const action = typeof payload?.action === 'string' ? payload.action : 'list';
    const store = await readRules(root);
    const reviewMode = payload?.reviewMode ?? 'semi';

    /**
     * The rule's own text and the operation name are both called "action", so the
     * incoming payload has to be normalised before it reaches the engine —
     * otherwise every rule is stored with the literal text "add". Several spellings
     * are accepted because the HTTP body, the agent tool and a hand-written curl
     * call do not agree on one.
     */
    const rulePayload = {
      ...payload,
      action: String(
        payload?.actionText ?? payload?.action_text ?? payload?.ruleAction ?? payload?.text ?? payload?.rule ?? '',
      ).trim(),
    };

    switch (action) {
      case 'list':
        return { ok: true, action, rules: store.rules, conflicts: listConflicts(store), adjudications: store.adjudications };

      case 'add': {
        const created = createRule(store, rulePayload, { reviewMode });
        if (!created.ok) return { ok: false, action, errors: created.errors };
        // createRule allocates the id and validates, but does not append: the
        // caller owns the ledger. Forgetting this pushed writes an empty array and
        // every later approve/withdraw reports rule_not_found.
        store.rules.push(created.rule);
        await writeRules(root, store);
        return { ok: true, action, rule: created.rule, conflicts: listConflicts(store) };
      }

      case 'approve': {
        const result = approveRule(store, payload?.id, { now: payload?.now });
        if (!result.ok) return { ok: false, action, error: result.error };
        await writeRules(root, store);
        return { ok: true, action, rule: result.rule };
      }

      case 'withdraw': {
        const result = withdrawRule(store, payload?.id, { now: payload?.now });
        if (!result.ok) return { ok: false, action, error: result.error };
        await writeRules(root, store);
        return { ok: true, action, rule: result.rule };
      }

      case 'conflicts':
        return { ok: true, action, conflicts: listConflicts(store) };

      case 'resolve': {
        const result = resolveConflict(store, payload?.key, payload?.resolution, { now: payload?.now, actor: payload?.actor });
        if (!result.ok) return { ok: false, action, error: result.error };
        await writeRules(root, store);
        return { ok: true, action, record: result.record, kept: result.kept, excluded: result.excluded };
      }

      case 'context': {
        const maxChars = Number(payload?.maxChars) > 0 ? Number(payload.maxChars) : 20000;
        const compiled = compileRulesContext(store.rules, {
          maxChars,
          adjudications: Object.fromEntries((store.adjudications ?? []).map((entry) => [entry.key, entry.resolution])),
        });
        return { ok: compiled.ok, action, ...compiled };
      }

      default:
        return { ok: false, action, error: `unknown_rules_action: ${action}` };
    }
  }

  /**
   * Self-cleanup + compaction of the memory store.
   *
   * Runs without an LLM call: it re-clusters facts and topics, retires stale open
   * items, optionally folds duplicate skills and reclaims trash, and recomputes
   * the content-archive index. It never deletes content that is still
   * referenced — superseded facts are only forgotten past `retentionDays`.
   */
  async function compact({ mergeSkills = false, purgeTrash: purgeToo = false, pruneStale = true, retentionDays = 0, curate = false, retireDelegationMeta = null } = {}) {
    const root = storeRoot();
    let before = await memoryHealth();
    const beforeContent = await contentStats(root);
    let ledger = await readFacts(root, { fresh: true });

    // 1. Re-cluster and merge.
    const subjectOf = await memorySubjectOf(root);
    pruneTopics(ledger);
    ledger.topics = buildTopics(ledger, { subjectOf });

    // 1b. Curate the catalogue before folding: retire what is only about the
    //     delegation protocol itself, then let the merge pass work on what is left.
    //     Retirement is gated on evidence of use — a skill anybody loaded is kept no
    //     matter what it is about — and everything removed is archived to
    //     `skill-trash/`, so this is a shelf change, not a deletion.
    let curated = null;
    if (curate) {
      try {
        const settingsForCuration = await readSettings(root);
        const skillIndex = await readSkillIndex(root);
        const usage = await readUsage(root);
        const outcome = await applyCuration(root, skillIndex, usage, {
          retireDelegationMeta: retireDelegationMeta ?? settingsForCuration.retireDelegationMeta !== false,
          mergeThreshold: CURATION_MERGE_THRESHOLD,
          apply: true,
        });
        curated = {
          retired: outcome.retired.length,
          retiredSlugs: outcome.retired.slice(0, 40),
          merged: outcome.merged.length,
        };
        // The merge above rewrote the index; the fold pass below re-reads it.
        if (outcome.retired.length > 0 || outcome.merged.length > 0) mergeSkills = mergeSkills || true;
      } catch (error) {
        console.warn(`[${NS}] catalogue curation failed:`, error);
      }
    }

    // 2. Fact merge / stale prune / skill fold through the self-check pipeline.
    //    The report is kept so the caller can say what was folded; the health
    //    snapshot is re-read afterwards because the skill count may have changed.
    let selfCheckReport = null;
    if (pruneStale || mergeSkills || purgeToo) {
      selfCheckReport = await selfCheckNow({ apply: true, mergeSkillDuplicates: mergeSkills, purgeTrash: purgeToo, pruneStale });
    }

    // selfCheckNow wrote the ledger; reload before the retention filter so the
    // rows it merged or re-clustered are not dropped from the stale copy.
    ledger = await readFacts(root);

    // 3. Optionally drop invalidated facts past the retention window.
    let retired = 0;
    const floor = retentionDays > 0 ? Date.now() - retentionDays * 86400000 : 0;
    if (floor > 0) {
      const beforeCount = ledger.facts.length;
      ledger.facts = ledger.facts.filter((fact) => !fact.validUntil || Number(fact.validUntil) > floor);
      retired = beforeCount - ledger.facts.length;
      pruneTopics(ledger);
      ledger.topics = buildTopics(ledger, { subjectOf });
    }
    await writeFacts(root, ledger);

    // 4. Keep the *visible* catalogue inside its budget. This never touches the
    //    store: a withdrawn skill stays on disk, stays searchable, and can be put
    //    back. It just stops paying the per-turn token tax — measured at 24,445
    //    tokens per turn for 527 mirrors, 92.8% of which had never been opened.
    let quota = null;
    const settings = await readSettings(root);
    if (settings.mirrorQuota === true) {
      const decision = await mirrorQuota({ apply: true });
      quota = { mirrored: decision.mirrored, kept: decision.kept, withdrawn: decision.withdrawn, max: decision.max };
    }

    const state = await readState(root);
    pushRun(state, { kind: 'compact', code: 'OK', retiredFacts: retired, topics: ledger.topics.length });
    await writeState(root, state);

    const after = await memoryHealth();
    const afterContent = await contentStats(root);
    return {
      ok: true,
      // `skills` travels with the before/after pair because merging the catalogue
      // is the one tidy-up step the panel has to be able to show the cost of: a
      // merged skill is gone from every future turn's prompt.
      before: { facts: before.facts, memories: before.memories, skills: before.skills },
      after: { facts: after.facts, memories: after.memories, skills: after.skills },
      retiredFacts: retired,
      // Skill folding is reported separately: it is the step whose whole purpose is
      // to make the catalog smaller, and a silent shrink is indistinguishable from
      // a bug that ate a skill. Each entry names the archived copy.
      skills: {
        folded: (selfCheckReport?.skills?.merges ?? []).filter((merge) => merge.action === 'merged'),
        redundantReported: selfCheckReport?.skills?.redundantCount ?? 0,
        catalog: selfCheckReport?.skills?.catalog ?? null,
      },
      content: { before: beforeContent.bytes, after: afterContent.bytes, sessions: afterContent.sessions },
      quota,
      curated,
    };
  }

  /** Read back archived full transcripts — the deep layer of long-term memory. */
  async function content({ sessionIds, query, full = false, limit = 4 } = {}) {
    const root = storeRoot();
    const index = await readContentIndex(root);
    const all = Object.keys(index.entries ?? {});
    let ids = Array.isArray(sessionIds) && sessionIds.length > 0
      ? sessionIds.map(String).filter((id) => index.entries?.[id])
      : all;
    let needles = new Set();
    if (query) {
      needles = tokensOf(String(query));
      // Title first (cheap); only if nothing matches do we scan recent archives.
      const byTitle = ids.filter((id) => [...tokensOf(String(index.entries[id].title ?? ''))]
        .some((token) => needles.has(token)));
      ids = byTitle.length > 0 ? byTitle : ids.slice(-10);
    }
    const results = [];
    for (const id of ids.slice(0, limit)) {
      const archived = await readArchivedTranscript(root, id);
      if (!archived.ok) continue;
      if (full === true) {
        results.push({ sessionId: id, title: archived.title, chars: archived.transcript.length, transcript: archived.transcript });
      } else {
        results.push({
          sessionId: id,
          title: archived.title,
          chars: archived.transcript.length,
          excerpts: matchWindows(archived.transcript, needles, { window: 400, max: 4 }),
        });
      }
    }
    return { ok: true, total: all.length, results };
  }




  /**
   * The retention ladder, one pass at a time.
   *
   * Cold is a label on a session still in the list; archiving edits DSH's own
   * archived id list (with a backup); digesting runs the normal digester, so the
   * memory is on disk before anything is moved; packing is the only rung that
   * frees disk and it refuses to run on a session that was never digested.
   *
   * Order matters and is enforced here rather than by the caller: digest before
   * pack. A packed session that never reached memory would be a conversation we
   * stopped being able to remember *and* stopped being able to read.
   */
  async function retention({ apply = false, max = null } = {}) {
    const root = storeRoot();
    const settings = await readSettings(root);
    const state = await readState(root);
    const journal = await readRetention(root);
    const meta = sessionUsageMeta();
    const archivedInventory = listArchivedSessions({ digested: state.digested, cleaned: state.cleaned, storeRoot: root, meta, journal });
    const liveInventory = listLiveSessions({ digested: state.digested, meta });
    const rows = [
      ...liveInventory.sessions.map((session) => ({ ...session, archived: false })),
      ...archivedInventory.sessions.map((session) => ({ ...session, archived: true })),
    ];
    const policy = {
      coldDays: settings.retentionColdDays,
      archiveDays: settings.retentionArchiveDays,
      digestAfterArchiveDays: settings.retentionDigestDays,
      packAfterArchiveDays: settings.retentionPackDays,
      quietMinutes: settings.retentionQuietMinutes,
    };
    const plan = planRetention({ sessions: rows, journal, now: Date.now(), policy });
    const budget = Math.max(1, Math.min(500, Number(max) > 0 ? Number(max) : Number(settings.retentionMaxPerRun) || 40));
    const summary = {
      ok: true,
      enabled: settings.retentionEnabled === true,
      applied: apply === true,
      policy: plan.policy,
      counts: {
        scheduled: rows.length,
        cold: plan.cold.length,
        archive: plan.archive.length,
        digest: plan.digest.length,
        pack: plan.pack.length,
        skipped: plan.skipped.length,
      },
      reclaimableBytes: reclaimableBytes(plan),
      skippedByReason: {},
      results: { cold: 0, archive: null, digest: null, pack: [], restored: [] },
    };
    for (const row of plan.skipped) summary.skippedByReason[row.reason] = (summary.skippedByReason[row.reason] ?? 0) + 1;
    if (apply !== true) {
      summary.preview = {
        archive: plan.archive.slice(0, 20).map((row) => ({ sessionId: row.sessionId, idleDays: row.idleDays })),
        pack: plan.pack.slice(0, 10).map((row) => ({ sessionId: row.sessionId, bytes: row.bytes })),
      };
      return summary;
    }
    const now = new Date();
    const next = { ...journal, cold: { ...journal.cold }, archived: { ...journal.archived }, packed: { ...journal.packed } };

    for (const row of plan.cold) next.cold[row.sessionId] = { at: now.toISOString() };
    summary.results.cold = plan.cold.length;

    const toArchive = plan.archive.slice(0, budget);
    if (toArchive.length > 0 && settings.retentionEnabled === true) {
      const outcome = rewriteArchivedIds({ add: toArchive.map((row) => row.sessionId), now });
      summary.results.archive = outcome;
      if (outcome.ok === true) {
        for (const id of outcome.added) next.archived[id] = { at: now.toISOString(), by: 'retention' };
      }
    } else if (toArchive.length > 0) {
      summary.results.archive = { ok: true, code: 'DISABLED', added: [], removed: [] };
    }

    const toDigest = plan.digest.slice(0, Math.min(budget, 8));
    if (toDigest.length > 0 && settings.retentionEnabled === true) {
      try {
        const outcome = await digest({ sessionIds: toDigest.map((row) => row.sessionId), limit: toDigest.length });
        summary.results.digest = { ok: outcome?.ok === true, started: outcome?.started !== false, count: outcome?.count ?? 0, code: outcome?.code ?? null };
      } catch (error) {
        summary.results.digest = { ok: false, error: String(error?.message ?? error) };
      }
    }

    let freedBytes = 0;
    let packedBytes = 0;
    /**
     * Packing deletes the source directory, so the archive has to outlive the
     * record. A redirected store — a test fixture, a scratch copy — is removed
     * by whoever made it, taking the tarball with it and leaving the sessions
     * gone with no file to restore from. Refuse there; the cold, archive and
     * digest steps never delete anything, so they still run.
     */
    const durableStore = isDurableStore(root, resolveDshHome());
    for (const row of plan.pack.slice(0, Math.min(budget, 20))) {
      const entry = rows.find((item) => item.sessionId === row.sessionId);
      if (!entry || typeof entry.dir !== 'string' || entry.digestedAt == null) {
        summary.results.pack.push({ sessionId: row.sessionId, ok: false, code: 'NOT_READY' });
        continue;
      }
      if (!durableStore) {
        summary.results.pack.push({ sessionId: row.sessionId, ok: false, code: 'STORE_NOT_DURABLE' });
        continue;
      }
      try {
        const archiveFile = packFileFor(root, row.sessionId);
        const packed = packDir({ dir: entry.dir, prefix: row.sessionId, outFile: archiveFile });
        const verified = packed.bytes > 0 ? countEntries(archiveFile) : -1;
        if (packed.entries <= 0 || verified !== packed.entries) {
          summary.results.pack.push({ sessionId: row.sessionId, ok: false, code: 'ARCHIVE_UNVERIFIED', entries: packed.entries, verified });
          continue;
        }
        next.packed[row.sessionId] = {
          at: now.toISOString(),
          file: archiveFile,
          dir: entry.dir,
          bytes: packed.bytes,
          sourceBytes: packed.sourceBytes,
          entries: packed.entries,
        };
        // Record before deleting: a crash in between costs a duplicate archive
        // (harmless), never a deleted session with nothing pointing at it.
        await writeRetention(root, next);
        await fs.rm(entry.dir, { recursive: true, force: true });
        freedBytes += packed.sourceBytes;
        packedBytes += packed.bytes;
        summary.results.pack.push({ sessionId: row.sessionId, ok: true, bytes: packed.bytes, sourceBytes: packed.sourceBytes, entries: packed.entries });
      } catch (error) {
        summary.results.pack.push({ sessionId: row.sessionId, ok: false, code: 'PACK_FAILED', error: String(error?.message ?? error) });
      }
    }
    /**
     * Report the *net* number, not the impressive one.
     *
     * `freedBytes` is what the directory occupied, but the archive that replaced
     * it stays on disk — and a session log is already zstd-compressed, so the
     * tarball is barely smaller (measured: 1,332,882 → 1,295,071 bytes, 2.8%).
     * Quoting only `freedBytes` would read as "we got 1.3 MB back" when the real
     * gain is 38 KB plus one less session in the working set.
     */
    summary.freedBytes = freedBytes;
    summary.packedBytes = packedBytes;
    summary.netFreedBytes = freedBytes - packedBytes;
    next.lastRunAt = now.toISOString();
    next.runs = [
      ...(journal.runs ?? []),
      {
        at: now.toISOString(),
        cold: plan.cold.length,
        archived: summary.results.archive?.added?.length ?? 0,
        digested: summary.results.digest?.count ?? 0,
        packed: summary.results.pack.filter((row) => row.ok === true).length,
        freedBytes,
        packedBytes,
        netFreedBytes: freedBytes - packedBytes,
      },
    ].slice(-20);
    await writeRetention(root, next);
    return summary;
  }

  /** Put a packed session back where it was, so DSH can open it again. */
  async function restorePacked({ sessionIds = [] } = {}) {
    const root = storeRoot();
    const journal = await readRetention(root);
    const next = { ...journal, packed: { ...journal.packed } };
    const results = [];
    for (const id of sessionIds.map(String)) {
      const record = next.packed[id];
      if (!record) {
        results.push({ sessionId: id, ok: false, code: 'NO_RECORD' });
        continue;
      }
      const target = record.dir || findSessionDir(id)?.dir || null;
      if (typeof target !== 'string' || target === '') {
        results.push({ sessionId: id, ok: false, code: 'NO_TARGET' });
        continue;
      }
      const existing = await fs.stat(target).then(() => true).catch(() => false);
      if (existing) {
        results.push({ sessionId: id, ok: false, code: 'TARGET_EXISTS' });
        continue;
      }
      const out = unpackFile({ file: record.file, targetDir: target });
      if (out.ok !== true) {
        results.push({ sessionId: id, ok: false, code: out.code ?? 'UNPACK_FAILED' });
        continue;
      }
      delete next.packed[id];
      results.push({ sessionId: id, ok: true, entries: out.entries, bytes: out.bytes });
    }
    await writeRetention(root, next);
    return { ok: true, restored: results.filter((row) => row.ok === true).length, results };
  }

  /** Archive the full transcripts of sessions not opened for `days`. */
  async function archiveIdle({ days = 30, limit = 20 } = {}) {
    const root = storeRoot();
    const dayCount = Math.max(1, Math.round(Number(days) || 30));
    const state = await readState(root);
    const inventory = listArchivedSessions({ digested: state.digested, cleaned: state.cleaned, storeRoot: root });
    const cutoff = Date.now() - dayCount * 86400000;
    const index = await readContentIndex(root);
    const candidates = inventory.sessions
      .filter((session) => session.present && Number(session.mtimeMs) > 0 && Number(session.mtimeMs) <= cutoff)
      .sort((a, b) => Number(a.mtimeMs) - Number(b.mtimeMs));
    const results = [];
    let archived = 0;
    for (const session of candidates.slice(0, Math.max(1, Math.round(Number(limit) || 20)))) {
      if (index.entries?.[session.sessionId]) {
        results.push({ sessionId: session.sessionId, ok: true, code: 'ALREADY_ARCHIVED' });
        continue;
      }
      const read = readSessionSource(session.dir);
      if (!read.ok) {
        results.push({ sessionId: session.sessionId, ok: false, code: read.code ?? 'READ_FAILED' });
        continue;
      }
      const full = extractFullSource(read.eventList, {});
      const out = await archiveTranscript(root, {
        sessionId: session.sessionId,
        extracted: full,
        workspace: session.workspaceSlug,
        cwd: full.cwd,
        createdAt: full.startedAt,
        title: full.title,
        live: false,
      });
      if (out.ok === true) archived += 1;
      results.push({ sessionId: session.sessionId, ok: out.ok === true, code: out.ok ? 'OK' : (out.code ?? 'ARCHIVE_FAILED') });
    }
    const next = await readState(root);
    pushRun(next, { kind: 'archive-idle', code: 'OK', days: dayCount, archived });
    await writeState(root, next);
    return { ok: true, days: dayCount, candidates: candidates.length, archived, results };
  }

  /** Archive the full transcripts of specific sessions. */
  async function archiveSessions({ sessionIds = [] } = {}) {
    const root = storeRoot();
    const index = await readContentIndex(root);
    const results = [];
    let archived = 0;
    for (const id of sessionIds.map(String)) {
      if (index.entries?.[id]) {
        results.push({ sessionId: id, ok: true, code: 'ALREADY_ARCHIVED' });
        continue;
      }
      const located = findSessionDir(id);
      if (!located) {
        results.push({ sessionId: id, ok: false, code: 'MISSING_DIR' });
        continue;
      }
      const read = readSessionSource(located.dir);
      if (!read.ok) {
        results.push({ sessionId: id, ok: false, code: read.code ?? 'READ_FAILED' });
        continue;
      }
      const full = extractFullSource(read.eventList, {});
      const out = await archiveTranscript(root, {
        sessionId: id,
        extracted: full,
        workspace: located.workspaceSlug,
        cwd: full.cwd,
        createdAt: full.startedAt,
        title: full.title,
        live: false,
      });
      if (out.ok === true) archived += 1;
      results.push({ sessionId: id, ok: out.ok === true, code: out.ok ? 'OK' : (out.code ?? 'ARCHIVE_FAILED') });
    }
    const next = await readState(root);
    pushRun(next, { kind: 'archive', code: 'OK', archived });
    await writeState(root, next);
    return { ok: true, archived, results };
  }

  /** List every live fact (panel browsing), grouped by topic. */
  async function listFacts() {
    const root = storeRoot();
    const ledger = await readFacts(root);
    const live = ledger.facts
      .filter((fact) => !fact.validUntil)
      .map((fact) => ({ ...fact, strength: Number(strengthOf(fact).toFixed(3)) }))
      .sort((a, b) => b.strength - a.strength);
    return {
      ok: true,
      facts: live,
      invalidated: ledger.facts.filter((fact) => fact.validUntil).map((fact) => ({
        id: fact.id,
        text: fact.text,
        kind: fact.kind,
        validUntil: fact.validUntil,
        supersededBy: fact.supersededBy ?? null,
      })),
      topics: ledger.topics,
      stats: factStats(ledger),
    };
  }

  async function forgetFactById({ id, text: needle }) {
    const root = storeRoot();
    const ledger = await readFacts(root, { fresh: true });
    const result = forgetFact(ledger, { id, text: needle });
    const topicsNext = buildTopics(ledger, { subjectOf: await memorySubjectOf(root) });
    ledger.topics = topicsNext;
    await writeFacts(root, ledger);
    return { ok: true, ...result, topics: topicsNext.length, stats: factStats(ledger) };
  }

  /**
   * Page of live facts for the panel.
   *
   * The full export is 3.5 MB / 6,100 facts on this machine and was fetched,
   * parsed and rendered as one unit, which is what froze the panel: the whole
   * payload had to arrive before the first row could, and the main thread then
   * spent the next seconds building 6,100 nodes. A page lets the panel paint the
   * strongest facts immediately and pull the rest on demand. The unpaged shape
   * is unchanged for callers that ask for it (the agent tool does).
   * @param {{offset?: number, limit?: number}} page
   */
  async function listFactsPage({ offset = 0, limit = 200 } = {}) {
    const root = storeRoot();
    const ledger = await readFacts(root);
    const live = ledger.facts
      .filter((fact) => !fact.validUntil)
      .map((fact) => ({ ...fact, strength: Number(strengthOf(fact).toFixed(3)) }))
      .sort((a, b) => b.strength - a.strength);
    const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 200));
    const start = Math.min(Math.max(0, Number(offset) || 0), live.length);
    const end = Math.min(live.length, start + safeLimit);
    return {
      ok: true,
      page: true,
      facts: live.slice(start, end),
      offset: start,
      limit: safeLimit,
      total: live.length,
      nextOffset: end < live.length ? end : null,
      // Superseded rows are only needed when the user opens that fold; sending
      // them with every page would double the payload for a hidden list.
      ...start === 0 ? {
        invalidated: ledger.facts.filter((fact) => fact.validUntil).map((fact) => ({
          id: fact.id,
          text: fact.text,
          kind: fact.kind,
          validUntil: fact.validUntil,
          supersededBy: fact.supersededBy ?? null,
        })),
        stats: factStats(ledger),
      } : {},
    };
  }

  async function topics() {
    const root = storeRoot();
    const ledger = await readFacts(root);
    return { ok: true, topics: ledger.topics, stats: factStats(ledger) };
  }

  /**
   * Topics without their bodies.
   *
   * 354 topics carry ~823 KB of markdown bodies; the panel only renders one
   * body per card and the user reads a handful, so the list ships labels and
   * counts (57 KB) and the body arrives when a card is opened. Same reason as
   * {@link listFactsPage}: nothing waits for text it will not display.
   */
  async function topicsLight() {
    const root = storeRoot();
    const ledger = await readFacts(root);
    return {
      ok: true,
      light: true,
      topics: ledger.topics.map((topic) => ({
        id: topic.id,
        label: topic.label,
        strength: topic.strength,
        kinds: topic.kinds ?? [],
        sources: topic.sources ?? [],
        factCount: Array.isArray(topic.factIds) ? topic.factIds.length : 0,
        createdAt: topic.createdAt ?? null,
        updatedAt: topic.updatedAt ?? null,
      })),
      stats: factStats(ledger),
    };
  }

  /** One topic body, for the card the user actually opened. */
  async function topicBody({ id = '' } = {}) {
    const root = storeRoot();
    const ledger = await readFacts(root);
    const topic = ledger.topics.find((row) => String(row.id) === String(id));
    if (!topic) return { ok: false, code: 'NOT_FOUND', message: 'no topic with that id' };
    return {
      ok: true,
      topic: {
        id: topic.id,
        label: topic.label,
        body: topic.body ?? '',
        factCount: Array.isArray(topic.factIds) ? topic.factIds.length : 0,
      },
    };
  }

  /**
   * Reclaim log bytes.
   *
   * `onlyDigested` defaults to true and is enforced here, not in the panel: a
   * cleanup call that would destroy a conversation with no stored memory is
   * exactly the mistake this plugin exists to avoid.
   */
  async function cleanup({ sessionIds, allDigested, onlyDigested = true, mode, minAgeDays }) {
    if (runs.busy()) return { ok: false, code: 'BUSY', message: 'a digest run is in progress' };
    const root = storeRoot();
    const settings = await readSettings(root);
    const state = await readState(root);
    const inventory = listArchivedSessions({ digested: state.digested, cleaned: state.cleaned, storeRoot: root });
    const effectiveMode = typeof mode === 'string' && ['logs', 'dir', 'trash'].includes(mode) ? mode : (settings.cleanupMode === 'off' ? 'logs' : settings.cleanupMode);
    const ageDays = Number.isFinite(Number(minAgeDays)) ? Number(minAgeDays) : settings.cleanupMinAgeDays;
    const ageFloor = ageDays > 0 ? Date.now() - ageDays * 86400000 : 0;

    let targets;
    if (Array.isArray(sessionIds) && sessionIds.length > 0) {
      const known = new Map(inventory.sessions.map((session) => [session.sessionId, session]));
      targets = sessionIds.map((id) => known.get(String(id))).filter(Boolean);
    } else if (allDigested === true) {
      targets = inventory.sessions.filter((session) => state.digested[session.sessionId] && !state.cleaned[session.sessionId]);
    } else {
      targets = [];
    }
    targets = targets.filter((session) => session.present && !session.pinned);
    // Age gate: never reclaim a log that was written moments ago — the user may
    // still be inside that conversation. Freshness is measured from the log's
    // own mtime, NOT from the digest time: an old session digested one minute
    // ago is still an old session.
    if (ageFloor > 0) {
      targets = targets.filter((session) => {
        const mtime = Number(session.mtimeMs) || 0;
        return mtime > 0 && mtime <= ageFloor;
      });
    }
    if (onlyDigested) targets = targets.filter((session) => state.digested[session.sessionId]);

    if (targets.length === 0) return { ok: true, cleaned: 0, freed: 0, message: 'nothing to clean' };

    const results = [];
    let freed = 0;
    for (const session of targets) {
      const outcome = await cleanupSession({
        storeRoot: root,
        sessionId: session.sessionId,
        sessionDir: session.dir,
        mode: effectiveMode,
        force: !onlyDigested,
      });
      if (outcome.ok) freed += outcome.freed;
      results.push({ sessionId: session.sessionId, ok: outcome.ok === true, code: outcome.code ?? 'OK', freed: outcome.freed ?? 0 });
    }
    const next = await readState(root);
    pushRun(next, { kind: 'cleanup', code: 'OK', count: results.length, freedBytes: freed, mode: effectiveMode });
    await writeState(root, next);
    return { ok: true, cleaned: results.filter((r) => r.ok).length, freed, mode: effectiveMode, results };
  }

  async function updateSettings(patch) {
    const next = await writeSettings(storeRoot(), patch);
    return { ok: true, settings: next };
  }

  async function forget({ sessionId, slug, purgeTrashToo }) {
    const root = storeRoot();
    const out = {};
    if (typeof sessionId === 'string' && sessionId !== '') out.memory = await removeMemory(root, sessionId);
    if (typeof slug === 'string' && slug !== '') out.skill = await removeSkill(root, slug);
    if (purgeTrashToo === true) out.trash = await purgeTrash(root);
    return { ok: true, ...out };
  }

  /**
   * Digest the *new* part of sessions that are still running.
   *
   * Read-only by construction (see `lib/live-cursor.js`): the session log is never
   * opened for writing, and the "already digested" watermark lives in our own
   * store. A session is only picked up once it has accumulated enough new events,
   * and each pass advances its cursor, so nothing is sent to the model twice.
   */
  async function digestIncremental({ sessionIds, limit } = {}) {
    if (runs.busy()) return { ok: false, code: 'BUSY', message: 'a digest run is already in progress' };
    const root = storeRoot();
    const settings = await readSettings(root);
    const state = await readState(root);
    const cursors = await readCursors(root);
    const liveInventory = listLiveSessions({ digested: state.digested });

    // Every running session with room for another pass; the cursor is what makes
    // "room" precise rather than a guess.
    const candidates = [];
    for (const session of liveInventory.sessions) {
      if (session.pinned || session.cleanedAt || !session.present || session.bytes === 0) continue;
      const cursor = getCursor(cursors, session.sessionId);
      if (cursor.lastSeq > 0 && session.bytes <= cursor.bytesAtDigest) continue;
      candidates.push({ session, cursor });
    }

    const explicit = Array.isArray(sessionIds) && sessionIds.length > 0
      ? new Set(sessionIds.map(String))
      : null;
    // The threshold is a constant now: the setting that used to hold it had no
    // control in the panel, so it only ever read 40.
    const minEvents = INCREMENTAL_MIN_EVENTS;
    const chosen = [];
    for (const entry of candidates) {
      if (explicit !== null && !explicit.has(entry.session.sessionId)) continue;
      const freshBytes = Math.max(0, entry.session.bytes - (entry.cursor.bytesAtDigest || 0));
      // A first pass over a long-running session has no cursor at all; anything
      // else must clear the threshold so a two-line reply is not a model call.
      const needed = entry.cursor.lastSeq === 0 ? 1 : minEvents;
      if (freshBytes <= 0 && entry.cursor.lastSeq !== 0) continue;
      chosen.push({ ...entry, freshBytes, needed });
    }
    chosen.sort((a, b) => b.freshBytes - a.freshBytes);

    const cap = Math.min(20, Math.max(1, Number(limit) > 0 ? Number(limit) : (Number(settings.liveMaxPerRun) || 2)));
    const targets = chosen.slice(0, cap);
    if (targets.length === 0) {
      return { ok: true, started: false, message: '没有可增量提炼的进行中会话', count: 0 };
    }

    const ids = targets.map((entry) => entry.session.sessionId);
    runs.start('live-digest', ids.length);
    void (async () => {
      try {
        const results = [];
        for (let i = 0; i < ids.length; i += 1) {
          if (runs.signal()?.aborted) break;
          const entry = targets[i];
          runs.progress({ phase: 'start', index: i, total: ids.length, sessionId: entry.session.sessionId });
          let outcome;
          try {
            outcome = await digestLiveIncremental({
              ctx,
              sessionId: entry.session.sessionId,
              sessionDir: entry.session.dir,
              storeRoot: root,
              route: { provider: settings.provider || undefined, model: settings.model || undefined },
              options: {
                extractSkills: settings.extractSkills,
                maxSourceChars: settings.maxSourceChars,
                maxTokens: settings.maxTokens,
              },
              signal: runs.signal(),
            });
          } catch (error) {
            outcome = { ok: false, code: 'INTERNAL', message: String(error?.message ?? error) };
          }
          results.push({ sessionId: entry.session.sessionId, ...outcome });
          runs.progress({ phase: 'done', index: i, total: ids.length, sessionId: entry.session.sessionId, outcome });
        }
        const failed = results.filter((result) => !result.ok);
        if (settings.extractFacts) {
          for (const result of results) {
            if (!result.ok || !result.digest) continue;
            try {
              await ingestDigestFacts(root, result.digest, result.sessionId);
            } catch (error) {
              console.warn(`[${NS}] incremental fact ingest failed for ${result.sessionId}:`, error);
            }
          }
        }
        if (settings.autoConsolidate) {
          try { await consolidate(); } catch (error) { console.warn(`[${NS}] consolidation failed:`, error); }
        }
        const finalState = await readState(root);
        pushRun(finalState, {
          kind: 'live-digest',
          code: failed.length === 0 ? 'OK' : 'PARTIAL',
          count: results.length,
          failed: failed.length,
        });
        await writeState(root, finalState);
        runs.finish(failed.length > 0 && results.length === failed.length ? 'all live sessions failed' : null);
      } catch (error) {
        runs.finish(String(error?.message ?? error));
      }
    })();

    return { ok: true, started: true, count: ids.length, sessionIds: ids };
  }

  /** Progress of every live session: what is already in memory, and what is not. */
  async function liveCursors() {
    const root = storeRoot();
    const cursors = await readCursors(root);
    const state = await readState(root);
    const inventory = listLiveSessions({ digested: state.digested });
    const sessions = inventory.sessions.map((session) => {
      const cursor = getCursor(cursors, session.sessionId);
      const pending = Math.max(0, session.bytes - (cursor.bytesAtDigest || 0));
      return {
        sessionId: session.sessionId,
        workspaceSlug: session.workspaceSlug,
        bytes: session.bytes,
        mtimeMs: session.mtimeMs,
        pinned: session.pinned,
        title: session.digestTitle ?? null,
        digestedAt: cursor.digestedAt,
        lastSeq: cursor.lastSeq,
        segments: Number(cursor.segmentCount) || cursor.segments.length,
        totalTurns: cursor.totalTurns,
        label: cursorLabel({ ...cursor, segmentCount: Number(cursor.segmentCount) || cursor.segments.length }),
        pendingBytes: pending,
        // "Up to date" is measured against the log, not a timer: bytes unchanged
        // since the last digest means there is nothing new to take.
        upToDate: cursor.lastSeq > 0 && session.bytes <= cursor.bytesAtDigest,
      };
    });
    sessions.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
    return {
      ok: true,
      sessions: sessions.slice(0, 200),
      total: sessions.length,
      capturing: sessions.filter((session) => session.digestedAt).length,
      pending: sessions.filter((session) => !session.upToDate && session.bytes > 0).length,
      stats: cursorStats(cursors),
      bytes: inventory.totalBytes,
      settings: {
        incrementalCapture: true,
      },
    };
  }

  /** Run the self-check: report always, repair only when asked. */
  async function selfCheckNow({ apply, mergeSkillDuplicates, purgeTrash: purgeToo, mergeFacts: doFacts, pruneStale } = {}) {
    const root = storeRoot();
    const settings = await readSettings(root);
    const result = await selfCheck(root, {
      apply: apply === true,
      mergeFacts: doFacts !== false,
      pruneStale: pruneStale !== false,
      mergeSkillDuplicates: mergeSkillDuplicates ?? settings.selfCheckMergeSkills === true,
      purgeTrash: purgeToo ?? settings.selfCheckPurgeTrash === true,
    });
    if (apply === true) {
      const state = await readState(root);
      pushRun(state, {
        kind: 'self-check',
        code: 'OK',
        factsRetired: result.facts.retiredDuplicates,
        stalePruned: result.facts.stalePruned,
        skillsMerged: (result.skills.merges ?? []).filter((merge) => merge.action === 'merged').length,
      });
      await writeState(root, state);
    }
    return result;
  }

  /** Read-only diagnosis of accumulated memory (no writes at all). */
  async function memoryHealth() {
    const root = storeRoot();
    const ledger = await readFacts(root);
    const skillIndex = await readSkillIndex(root);
    const memoryIndex = await readMemoryIndex(root);
    const cursors = await readCursors(root);
    const live = ledger.facts.filter((fact) => !fact.validUntil);
    return {
      ok: true,
      facts: {
        live: live.length,
        invalidated: ledger.facts.length - live.length,
        topics: (ledger.topics ?? []).length,
        byKind: live.reduce((acc, fact) => { acc[fact.kind] = (acc[fact.kind] ?? 0) + 1; return acc; }, {}),
      },
      skills: {
        ...catalogCost(skillIndex),
        redundant: findRedundantSkills(skillIndex).length,
      },
      memories: Object.keys(memoryIndex.entries ?? {}).length,
      content: await contentStats(root),
      live: cursorStats(cursors),
    };
  }

  /**
   * Rename one live session through the host's own title service.
   *
   * The title is a projection folded from `session/title` events, so writing the
   * cache file directly would be overwritten on the next fold. The supported path
   * is `ctx.sessionTitle.rename(session, title)`, which appends a `session/title`
   * event with `source.kind: 'user'` — that also pins the title, so automatic
   * generation stops overwriting it later.
   */
  async function renameSession({ sessionId, title } = {}) {
    const id = typeof sessionId === 'string' ? sessionId.trim() : '';
    const next = typeof title === 'string' ? title.trim() : '';
    if (id === '') return { ok: false, code: 'error.input.sessionId', message: 'rename needs a sessionId' };
    if (next === '') return { ok: false, code: 'error.input.title', message: 'rename needs a non-empty title' };
    const service = typeof ctx.get === 'function' ? ctx.get('sessionTitle') : null;
    if (!service || typeof service.rename !== 'function') {
      return { ok: false, code: 'NO_SERVICE', message: 'the sessionTitle service is not available in this composition' };
    }
    const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : null;
    const session = sessions && typeof sessions.get === 'function' ? sessions.get(id) : null;
    if (!session) {
      return { ok: false, code: 'NOT_LIVE', message: `session ${id} is not live, so its title cannot be renamed` };
    }
    try {
      const snapshot = service.rename(session, next);
      return { ok: true, sessionId: id, title: snapshot?.title ?? next, source: snapshot?.source?.kind ?? 'user' };
    } catch (error) {
      return { ok: false, code: 'RENAME_FAILED', message: String(error?.message ?? error) };
    }
  }

  /**
   * Files that would be committed by accident in this kind of directory.
   *
   * A first snapshot of a Unity project without an ignore file is a multi-gigabyte
   * commit of `Library/`; the ignore list is written by the same pass that creates
   * the repository, and only when the directory has no `.gitignore` yet.
   */
  const IGNORE_LISTS = [
    {
      marker: (names) => names.has('Assets') && names.has('ProjectSettings'),
      lines: ['/[Ll]ibrary/', '/[Tt]emp/', '/[Oo]bj/', '/[Bb]uild/', '/[Bb]uilds/', '/[Ll]ogs/', '/User[Ss]ettings/', '*.csproj', '*.sln', '*.user'],
    },
    {
      marker: (names) => names.has('project.godot'),
      lines: ['.godot/', '/build/', '*.import'],
    },
    {
      marker: (names) => names.has('package.json'),
      lines: ['node_modules/', 'dist/', '.env', '*.log'],
    },
  ];

  async function writeIgnoreIfMissing(cwd) {
    const file = path.join(cwd, '.gitignore');
    if (await fs.stat(file).then(() => true).catch(() => false)) return { written: false };
    let names = new Set();
    try {
      names = new Set(await fs.readdir(cwd));
    } catch {
      // unreadable directory: fall through to the generic list
    }
    const match = IGNORE_LISTS.find((row) => row.marker(names));
    const lines = match ? match.lines : ['*.log', '.DS_Store', 'Thumbs.db'];
    await fs.writeFile(file, `${lines.join('\n')}\n`, 'utf8');
    return { written: true, lines };
  }

  /**
   * The sessions worth looking at this pass.
   *
   * "Active" is the newest of three clocks, for the same reason the retention ladder
   * uses four: opening a session without typing leaves its log untouched, so the
   * mtime alone would call a session idle while it is on screen.
   */
  function activeSnapshots({ settings, state, meta, now = Date.now() }) {
    const rows = listLiveSessions({ ...state, meta }).sessions;
    const activeMs = Math.max(5, Number(settings.autocommitActiveMinutes) || 180) * 60_000;
    const out = [];
    for (const row of rows) {
      const info = meta[row.sessionId] ?? null;
      const cwd = String(info?.cwd ?? '');
      if (cwd === '') continue;
      const lastUsed = Math.max(
        Number(row.mtimeMs) || 0,
        Number(info?.lastPromptAt) || 0,
        Number(info?.createdAt) || 0,
      );
      if (now - lastUsed > activeMs) continue;
      out.push({
        sessionId: row.sessionId,
        cwd,
        label: String(info?.title ?? '') || path.basename(cwd) || cwd,
        lastUsed,
      });
    }
    out.sort((a, b) => b.lastUsed - a.lastUsed);
    return out;
  }

  /**
   * Rewrite the subject with the distiller's own model.
   *
   * Deliberately the same route list the distiller uses: the user asked for one
   * model choice, and a second picker would make "which model wrote this" two
   * different answers. Any failure returns null and the drafted subject stands.
   */
  async function refineSnapshotMessage({ draft, changes, branch }) {
    const settings = await readSettings(storeRoot());
    const llm = await resolveLlm(ctx);
    if (llm === null) return null;
    const routes = await routeCandidates(llm, {
      ctx,
      provider: settings.provider,
      model: settings.model,
      limit: 3,
    });
    if (routes.length === 0) return null;
    const system = [
      'You name one commit for a workspace snapshot taken from a coding session.',
      'Reply with JSON: {"subject": string, "bullets": string[]}.',
      'The subject must be one line, at most 72 characters, and say what changed.',
      'Never start the subject with a date or a time: the time is already recorded',
      'elsewhere. Prefer the language of the change descriptions below.',
      'Bullets: at most 3, each a short fact about the change. No praise, no plans.',
    ].join(' ');
    const stat = (changes.files ?? [])
      .slice(0, 80)
      .map((file) => `${file.path} +${file.inserted}/-${file.deleted}`)
      .join('\n');
    const user = [
      `Branch: ${branch || '(none)'}`,
      `Changed: +${changes.inserted}/-${changes.deleted} in ${(changes.files ?? []).length} files`,
      '',
      'Draft message (already correct; improve only the subject if you can):',
      draft.trimEnd(),
      '',
      'Files:',
      stat,
    ].join('\n');
    try {
      const result = await completeWithFallback(llm, routes, {
        system,
        user,
        maxTokens: 400,
        purpose: 'autocommit-message',
      });
      if (!result || result.ok !== true) return null;
      const parsed = parseJsonReply(result.text);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  /** The snapshot record, with each chain joined to the session it belongs to. */
  async function autocommitStatus() {
    const root = storeRoot();
    const settings = await readSettings(root);
    const state = await readState(root);
    const meta = sessionUsageMeta();
    // `session_projcache.json` is a cache the host rewrites on its own schedule,
    // and on this machine it had gone two months stale — which left the wall empty
    // even though the sessions were right there. The workspace tables name both the
    // path and the sessions that lived in it, so they get the final word.
    for (const [sessionId, hit] of sessionDirectories(meta).bySession) {
      const prior = meta[sessionId] ?? { createdAt: 0, lastPromptAt: 0, title: null, cwd: '' };
      meta[sessionId] = { ...prior, cwd: prior.cwd || hit.cwd, title: prior.title ?? hit.title };
    }
    const data = await readAutocommit(root);
    const now = Date.now();
    const active = activeSnapshots({ settings, state, meta, now });
    const activeIds = new Set(active.map((row) => row.sessionId));
    const rows = [];
    for (const [sessionId, entry] of Object.entries(data.sessions ?? {})) {
      const info = meta[sessionId] ?? null;
      const repoRoot = String(entry.repoRoot ?? info?.cwd ?? '');
      // Flat rows on purpose: the panel shows these directly, and a nested
      // `entry` shape made it read `undefined` for the path and the last reason
      // while the fixture in clienttest had the flat fields. A fixture that is
      // nicer than the API is a test of the fixture.
      rows.push({
        sessionId,
        cwd: repoRoot,
        repoRoot,
        label: String(info?.title ?? '') || path.basename(repoRoot) || sessionId,
        active: activeIds.has(sessionId),
        chainCount: Number(entry.chainCount) || 0,
        lastAutoAt: Number(entry.lastAutoAt) || 0,
        lastReason: String(entry.lastReason ?? ''),
        lastMessage: String(entry.lastMessage ?? ''),
        suspended: entry.suspended === true,
        cooldownReason: String(entry.cooldownReason ?? ''),
        cooldownUntil: Number(entry.cooldownUntil) || 0,
        cooldownRemainingMs: Math.max(0, (Number(entry.cooldownUntil) || 0) - now),
        deferredUntil: Number(entry.deferredUntil) || 0,
        deferredRemainingMs: Math.max(0, (Number(entry.deferredUntil) || 0) - now),
        lastCompile: entry.lastCompile ?? null,
      });
    }
    rows.sort((a, b) => b.lastAutoAt - a.lastAutoAt);
    /**
     * Every session this feature would touch, snapshotted or not.
     *
     * The journal only knows sessions that already produced a commit, so a fresh
     * store listed nothing at all — and "I cannot tell which projects this is
     * maintaining" is exactly that bug. Discovery fills the gap with the same
     * candidate list the tick uses, so the panel and the scheduler agree on what
     * is in scope.
     */
    const known = new Map(rows.map((row) => [row.sessionId, row]));
    const wall = [...rows];
    const blank = (candidate, isActive) => ({
      sessionId: candidate.sessionId,
      cwd: candidate.cwd,
      repoRoot: candidate.cwd,
      label: candidate.label,
      active: isActive,
      lastUsed: Number(candidate.lastUsed) || 0,
      chainCount: 0,
      lastAutoAt: 0,
      lastReason: '',
      lastMessage: '',
      suspended: false,
      cooldownReason: '',
      cooldownUntil: 0,
      cooldownRemainingMs: 0,
      deferredUntil: 0,
      deferredRemainingMs: 0,
      lastCompile: null,
    });
    for (const candidate of active) {
      if (known.has(candidate.sessionId)) continue;
      wall.push(blank(candidate, true));
    }
    /**
     * Quiet hours still need an answer.
     *
     * "Active" means "would be snapshotted this tick", and on an evening with no
     * recent work that is nobody — which made the wall look like the feature was
     * off. The sessions that carry a working directory are the projects this is
     * in charge of, whether or not anything changed tonight, so they are listed
     * too, marked inactive and capped so the panel stays readable.
     */
    const seenRoots = new Set(wall.map((row) => row.repoRoot));
    let stale = 0;
    for (const row of listLiveSessions({ ...state, meta }).sessions) {
      if (stale >= 40) break;
      if (known.has(row.sessionId)) continue;
      if (wall.some((entry) => entry.sessionId === row.sessionId)) continue;
      const info = meta[row.sessionId] ?? null;
      const candidate = projectCandidate(row, info, { now });
      if (candidate === null) continue;
      wall.push(blank(candidate, false));
      seenRoots.add(candidate.cwd);
      stale += 1;
    }
    const groups = new Map();
    for (const row of wall) {
      const key = row.repoRoot || row.sessionId;
      const group = groups.get(key) ?? {
        repoRoot: row.repoRoot,
        label: path.basename(row.repoRoot) || row.label,
        sessions: [],
        chainCount: 0,
        lastAutoAt: 0,
        lastMessage: '',
        lastReason: '',
        activeCount: 0,
        deferredCount: 0,
        coolingCount: 0,
      };
      group.sessions.push({
        sessionId: row.sessionId,
        label: row.label,
        active: row.active === true,
        lastUsed: Number(row.lastUsed) || 0,
        chainCount: row.chainCount,
        lastAutoAt: row.lastAutoAt,
        lastReason: row.lastReason,
        deferredRemainingMs: row.deferredRemainingMs,
        cooldownReason: row.cooldownReason,
        cooldownRemainingMs: row.cooldownRemainingMs,
      });
      group.chainCount += row.chainCount;
      if (row.active === true) group.activeCount += 1;
      if (Number(row.deferredRemainingMs) > 0) group.deferredCount += 1;
      if (Number(row.cooldownRemainingMs) > 0) group.coolingCount += 1;
      if (row.lastAutoAt > group.lastAutoAt) {
        group.lastAutoAt = row.lastAutoAt;
        group.lastMessage = row.lastMessage;
        group.lastReason = row.lastReason;
      }
      groups.set(key, group);
    }
    const projects = [...groups.values()].sort((a, b) => b.lastAutoAt - a.lastAutoAt
      || String(a.label).localeCompare(String(b.label)));
    return {
      ok: true,
      enabled: settings.autocommitEnabled === true,
      dryRun: settings.autocommitDryRun === true,
      messageLlm: settings.autocommitMessageLlm === true,
      autoInit: settings.autocommitAutoInit === true,
      activeMinutes: settings.autocommitActiveMinutes,
      maxSessions: settings.autocommitMaxSessions,
      tickSeconds: settings.autocommitTickSeconds,
      compileEnabled: settings.autocommitCompileEnabled === true,
      compileCommand: String(settings.autocommitCompileCommand ?? ''),
      compileTimeoutSeconds: Number(settings.autocommitCompileTimeoutSeconds) || 180,
      minMinutes: Number(settings.autocommitMinMinutes) || 10,
      maxMinutes: Number(settings.autocommitMaxMinutes) || 60,
      writingMinutes: Number(settings.autocommitWritingMinutes) || 2,
      compileMinutes: Number(settings.autocommitCompileMinutes) || 15,
      unchangedMinutes: Number(settings.autocommitUnchangedMinutes) || 10,
      snoozeMinutes: Number(settings.autocommitSnoozeMinutes) || 30,
      notify: settings.autocommitNotify !== false,
      activeCount: active.length,
      tracked: wall.length,
      projects: projects.slice(0, 40),
      legacyProjects: data.legacyProjects ?? 0,
      sessions: wall.slice(0, 40),
      pending: active.slice(0, 20),
      history: (data.history ?? []).slice(0, 20),
    };
  }

  /**
   * One snapshot pass over the active sessions (or just one, when named).
   *
   * `force` bypasses the interval — the "snapshot now" button — but never the
   * safety gates: a merge in progress, staged files, or a dirty set larger than a
   * snapshot still stops it.
   */
  /**
   * The build gate, when the user asked for one.
   *
   * A failing build is the strongest signal that a snapshot would capture a
   * broken tree, so the gate runs before the commit and turns a failure into a
   * cooldown rather than a skip: the next tick must not try again immediately.
   */
  /** One number from settings, held inside a range the policy can live with. */
  function clampMinutes(value, low, high, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.max(low, Math.min(high, Math.round(number)));
  }

  /**
   * Push one session's next snapshot back without touching its chain.
   *
   * The notice's "later" button: the snapshot is not wrong, it is in the way.
   * Recorded in the journal so the decision survives a restart; cleared by the
   * next snapshot.
   */
  async function autocommitSnooze({ session = '', minutes = 0 } = {}) {
    const root = storeRoot();
    const id = String(session ?? '');
    if (id === '') return { ok: false, code: 'error.input.session', message: 'session is required' };
    const settings = await readSettings(root);
    const data = await readAutocommit(root);
    const entry = data.sessions?.[id];
    if (!entry) return { ok: false, code: 'error.input.unknown', message: `no snapshot record for ${id}` };
    const span = clampMinutes(minutes || settings.autocommitSnoozeMinutes, 1, 1440, 30);
    const now = Date.now();
    const next = {
      ...data,
      sessions: { ...data.sessions, [id]: { ...entry, deferredUntil: now + span * 60_000, deferredAt: now, deferredMinutes: span } },
    };
    await writeAutocommit(root, next);
    return { ok: true, sessionId: id, minutes: span, deferredUntil: next.sessions[id].deferredUntil };
  }

  function autocommitCompileGate(settings) {
    const command = String(settings.autocommitCompileCommand ?? '').trim();
    if (settings.autocommitCompileEnabled !== true || command === '') return null;
    const timeout = Math.max(10, Math.min(1800, Number(settings.autocommitCompileTimeoutSeconds) || 180)) * 1000;
    return async ({ cwd }) => {
      const started = Date.now();
      try {
        const result = await execAsync(command, { cwd, timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
        return { ok: true, code: 0, output: String(result.stdout ?? '').slice(-600), ms: Date.now() - started };
      } catch (error) {
        const output = String(error?.stdout ?? '') + String(error?.stderr ?? '') + String(error?.message ?? '');
        return { ok: false, code: Number(error?.code) || 1, output: output.slice(-600), ms: Date.now() - started };
      }
    };
  }

  async function autocommitTick({ session = '', dryRun = null, force = false } = {}) {
    const root = storeRoot();
    const settings = await readSettings(root);
    const state = await readState(root);
    const meta = sessionUsageMeta();
    const data = await readAutocommit(root);
    const now = Date.now();
    const active = autocommitEnabledCandidates({ session, settings, state, meta, now });
    const cap = Math.max(1, Math.min(20, Number(settings.autocommitMaxSessions) || 6));
    let next = { ...data };
    const results = [];
    const apply = dryRun === true ? true : settings.autocommitDryRun !== true;
    // A rehearsal must not compile either: the gate is only useful for the pass
    // that could actually commit.
    const compileGate = apply ? autocommitCompileGate(settings) : null;
    // The panel's numbers, not this file's defaults: the cadence and the cooldowns
    // are settings, so what the panel shows is what the policy uses.
    const interval = { ...DEFAULT_INTERVAL, minMinutes: clampMinutes(settings.autocommitMinMinutes, 1, 240, DEFAULT_INTERVAL.minMinutes), maxMinutes: clampMinutes(settings.autocommitMaxMinutes, 1, 1440, DEFAULT_INTERVAL.maxMinutes) };
    if (interval.maxMinutes < interval.minMinutes) interval.maxMinutes = interval.minMinutes;
    const cooldown = {
      writingMinutes: clampMinutes(settings.autocommitWritingMinutes, 0, 120, DEFAULT_COOLDOWN.writingMinutes),
      compileMinutes: clampMinutes(settings.autocommitCompileMinutes, 0, 720, DEFAULT_COOLDOWN.compileMinutes),
      unchangedMinutes: clampMinutes(settings.autocommitUnchangedMinutes, 0, 720, DEFAULT_COOLDOWN.unchangedMinutes),
    };

    for (const candidate of active.slice(0, session === '' ? cap : 1)) {
      const target = { ...candidate, interval, cooldown };
      const git = createGit(candidate.cwd);
      if (!(await git.isRepo())) {
        if (settings.autocommitAutoInit !== true) {
          results.push({ ...candidate, action: 'skip', reason: 'not-a-repo' });
          continue;
        }
        // Creating a repository is a side effect on the user's filesystem, so it
        // needs both switches: the feature on, and this pass actually applying.
        // A rehearsal reports what it would do and touches nothing.
        if (!apply) {
          results.push({ ...candidate, action: 'skip', reason: 'would-init' });
          continue;
        }
        if (settings.autocommitEnabled !== true) {
          results.push({ ...candidate, action: 'skip', reason: 'disabled' });
          continue;
        }
        try {
          const made = await git.init();
          const ignore = await writeIgnoreIfMissing(candidate.cwd);
          results.push({
            ...candidate,
            action: 'init',
            reason: 'created',
            branch: made.branch,
            sha: '',
            subject: '',
            ignore: ignore.written ? 'written' : 'kept',
          });
        } catch (error) {
          results.push({ ...candidate, action: 'error', reason: stringifyError(error) });
        }
        continue;
      }
      try {
        if (force) {
          const entry = { ...(next.sessions[candidate.sessionId] ?? {}) };
          // 1 means "due a very long time ago": the interval check passes without
          // pretending the chain is fresh.
          entry.nextDueAt = 1;
          next = { ...next, sessions: { ...next.sessions, [candidate.sessionId]: entry } };
        }
        const outcome = await runAutocommitTick({
          data: next,
          session: target,
          git,
          now,
          dryRun: !apply,
          enabled: settings.autocommitEnabled === true,
          refine: settings.autocommitMessageLlm === true ? refineSnapshotMessage : null,
          compile: compileGate,
        });
        if (outcome.next) next = outcome.next;
        results.push({
          sessionId: candidate.sessionId,
          cwd: candidate.cwd,
          label: candidate.label,
          action: outcome.action,
          reason: outcome.reason,
          branch: outcome.branch,
          sha: outcome.sha,
          subject: outcome.subject,
          rewritten: outcome.rewritten,
          dueAt: outcome.dueAt,
          changes: outcome.changes,
          cooldownReason: outcome.cooldownReason ?? '',
          cooldownUntil: outcome.cooldownUntil ?? 0,
          compile: outcome.compile ?? null,
        });
      } catch (error) {
        results.push({ ...candidate, action: 'error', reason: stringifyError(error) });
      }
    }

    const applied = apply && results.some((row) => row.action === 'commit' || row.action === 'squash' || row.action === 'init');
    if (applied) await writeAutocommit(root, next);
    return {
      ok: true,
      applied,
      dryRun: !apply,
      enabled: settings.autocommitEnabled === true,
      results,
      history: (next.history ?? []).slice(0, 5),
    };
  }

  /** Candidates for one pass: the named session, or every active one. */
  function autocommitEnabledCandidates({ session, settings, state, meta, now }) {
    if (session !== '') {
      const info = meta[session] ?? null;
      const cwd = String(info?.cwd ?? '');
      return [{
        sessionId: session,
        cwd,
        label: String(info?.title ?? '') || path.basename(cwd) || cwd,
        lastUsed: Number(info?.lastPromptAt) || 0,
      }];
    }
    return activeSnapshots({ settings, state, meta, now });
  }

  /**
   * The catalogue the chat composer lists, plus what this plugin has pinned.
   *
   * Read on demand rather than cached: a provider can be added, signed in or
   * rate-limited between two panel loads, and a stale list would offer a model
   * that no longer routes.
   */
  async function modelOptions() {
    const llm = await resolveLlm(ctx);
    const catalog = await modelCatalog(ctx, llm);
    const current = await readSettings(storeRoot());
    return { ...catalog, selection: { provider: current.provider ?? '', model: current.model ?? '' } };
  }

  return {
    runs, snapshot, sessions, memories, memory, skills, skill, mirrorQuota, digest, cleanup, updateSettings, forget,
    // the chat composer's own model catalogue (Settings picker + route order)
    modelOptions,
    // memory layer
    recall, remember, listFacts, listFactsPage, topics, topicsLight, topicBody, forgetFactById,
    // governance layer: rules / conflicts / adjudication
    rules,
    compact, content,
    // overview 3D view + one-click tidy / archive
    archiveIdle, archiveSessions, retention, restorePacked,
    // per-session git snapshots (off unless enabled)
    autocommitStatus, autocommitTick, autocommitSnooze,
    // incremental live capture + self-clean
    digestIncremental, liveCursors, selfCheckNow,
    // host services
    renameSession,
  };
}

// ── HTTP surface ────────────────────────────────────────────────────────────

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('body too large');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') return {};
  return JSON.parse(text);
}

function sendJson(res, code, payload) {
  if (!res || res.writableEnded || res.destroyed) return;
  try {
    const body = JSON.stringify(payload);
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  } catch {
    /* client gone */
  }
}

function isLoopbackAuthority(host) {
  if (typeof host !== 'string' || host === '') return false;
  let parsed;
  try {
    parsed = new URL(`http://${host}`);
  } catch {
    return false;
  }
  const name = parsed.hostname;
  if (name === 'localhost' || name === '[::1]' || name === '::1') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name);
}

/** Reject cross-site callers: Host must be loopback, Origin must match it. */
function checkOrigin(req) {
  const host = req.headers.host;
  if (!isLoopbackAuthority(host)) return { code: 'error.proto.forbiddenHost', error: 'forbidden host' };
  if (req.headers['sec-fetch-site'] === 'cross-site') return { code: 'error.proto.forbiddenHost', error: 'forbidden host' };
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin !== '') {
    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch {
      return { code: 'error.proto.forbiddenHost', error: 'forbidden host' };
    }
    if (originHost !== host) return { code: 'error.proto.forbiddenHost', error: 'forbidden host' };
  }
  return null;
}

function routeHandler(ops) {
  return async (req, res) => {
    const denied = checkOrigin(req);
    if (denied) {
      sendJson(res, 403, { ok: false, ...denied });
      return;
    }
    let pathname = '/';
    let search = '';
    let wantDetail = false;
    // Paging/light parameters for the panel's progressive load. Absent means
    // "the old full payload", so every existing caller keeps its shape.
    let limitParam = null;
    let offsetParam = 0;
    let lightMode = false;
    let rowId = '';
    try {
      const url = new URL(req.url, 'http://localhost');
      pathname = url.pathname.replace(/\/+$/, '') || '/';
      search = url.searchParams.get('q') ?? url.searchParams.get('sessionId') ?? url.searchParams.get('name') ?? '';
      wantDetail = url.searchParams.get('detail') === '1';
      limitParam = url.searchParams.get('limit');
      offsetParam = Number(url.searchParams.get('offset') ?? 0) || 0;
      lightMode = url.searchParams.get('light') === '1';
      rowId = url.searchParams.get('id') ?? '';
      if (pathname.startsWith(ROUTE_BASE)) pathname = pathname.slice(ROUTE_BASE.length) || '/';
    } catch {
      sendJson(res, 400, { ok: false, code: 'error.proto.url', error: 'bad url' });
      return;
    }

    const isMutation = req.method !== 'GET' && req.method !== 'HEAD';
    if (isMutation && req.headers[CLIENT_MARKER_HEADER] !== '1') {
      sendJson(res, 403, { ok: false, code: 'error.proto.forbidden', error: 'forbidden mutation request' });
      return;
    }

    let body = {};
    if (isMutation) {
      try {
        body = await readJsonBody(req);
      } catch (error) {
        sendJson(res, 400, { ok: false, code: 'error.input.body', error: String(error?.message ?? error) });
        return;
      }
    }

    try {
      switch (pathname) {
        case '/status':
          // Compact by default: the store has grown past the point where a full
          // export fits comfortably in one tool result.
          sendJson(res, 200, await ops.snapshot({ detail: wantDetail }));
          return;
        case '/sessions':
          sendJson(res, 200, await ops.sessions());
          return;
        case '/memories':
          sendJson(res, 200, await ops.memories(search));
          return;
        case '/memory':
          sendJson(res, 200, await ops.memory(search));
          return;
        case '/skills':
          sendJson(res, 200, await ops.skills());
          return;
        case '/skill':
          sendJson(res, 200, await ops.skill(search));
          return;
        // Dry run by default: the button that shows what would be withdrawn is the
        // same handler as the one that does it, so the panel can never show a
        // number it did not get from the same code path that would act on it.
        case '/skills/quota':
          // Preview unless the caller says otherwise: `apply` has to be asked for
          // explicitly, so a panel bug that drops it cannot shrink the catalogue.
          sendJson(res, 200, await ops.mirrorQuota({ ...(body ?? {}), apply: (body ?? {}).apply === true }));
          return;
        case '/run':
          sendJson(res, 200, { ok: true, run: ops.runs.get() });
          return;
        case '/models': {
          // The same catalogue the chat composer lists: the panel offers no
          // second opinion about which models exist.
          sendJson(res, 200, { ok: true, ...(await ops.modelOptions()) });
          return;
        }
        case '/settings':
          sendJson(res, 200, await ops.updateSettings(body ?? {}));
          return;
        case '/digest':
          sendJson(res, 200, await ops.digest(body ?? {}));
          return;
        case '/cleanup':
          sendJson(res, 200, await ops.cleanup(body ?? {}));
          return;
        case '/forget':
          sendJson(res, 200, await ops.forget(body ?? {}));
          return;
        case '/run/stop':
          sendJson(res, 200, { ok: true, stopped: ops.runs.stop() });
          return;
        // ── memory layer ──
        case '/topics':
          // `light=1` drops the markdown bodies; the panel opens one on demand.
          sendJson(res, 200, lightMode ? await ops.topicsLight() : await ops.topics());
          return;
        case '/topic':
          sendJson(res, 200, await ops.topicBody({ id: rowId || search }));
          return;
        case '/facts':
          // A limit turns this into a page; omitting it keeps the full export.
          sendJson(res, 200, limitParam === null
            ? await ops.listFacts()
            : await ops.listFactsPage({ offset: offsetParam, limit: Number(limitParam) }));
          return;
        case '/recall':
          sendJson(res, 200, await ops.recall(search));
          return;
        case '/remember':
          sendJson(res, 200, await ops.remember(body ?? {}));
          return;
        case '/rules':
          sendJson(res, 200, await ops.rules({ ...(body ?? {}), ...(search.action ? { action: search.action } : {}) }));
          return;
        case '/fact/forget':
          sendJson(res, 200, await ops.forgetFactById(body ?? {}));
          return;
        // ── incremental live capture + self-check ──
        case '/live':
          sendJson(res, 200, await ops.liveCursors());
          return;
        case '/live/digest':
          sendJson(res, 200, await ops.digestIncremental(body ?? {}));
          return;
        case '/compact':
          sendJson(res, 200, await ops.compact(body ?? {}));
          return;
        case '/content':
          sendJson(res, 200, await ops.content(body ?? {}));
          return;
        case '/organize':
          // Merging duplicate skills is the riskiest step and cannot be undone from
          // the panel, so it stays opt-in: only an explicit `true` enables it. A bare
          // POST to this route therefore tidies without rewriting the skill catalogue.
          sendJson(res, 200, await ops.compact({
            mergeSkills: body?.mergeSkills === true,
            curate: body?.curate === true,
            purgeTrash: body?.purgeTrash === true,
            pruneStale: true,
            retentionDays: Number(body?.retentionDays) > 0 ? Number(body.retentionDays) : 0,
          }));
          return;
        case '/archive/idle':
          sendJson(res, 200, await ops.archiveIdle(body ?? {}));
          return;
        case '/archive':
          sendJson(res, 200, await ops.archiveSessions(body ?? {}));
          return;
        case '/retention':
          // One route, three verbs' worth of work, chosen by the body: restore
          // names sessions to unpack, otherwise this is a ladder pass that only
          // moves anything when the caller says apply.
          if (Array.isArray(body?.restore) && body.restore.length > 0) {
            sendJson(res, 200, await ops.restorePacked({ sessionIds: body.restore }));
            return;
          }
          sendJson(res, 200, await ops.retention({ apply: body?.apply === true, max: body?.max }));
          return;
        case '/autocommit':
          // GET is the report (chains, active sessions, history). POST is a pass:
          // `action: 'tick'` looks, `action: 'commit'` bypasses the interval.
          if (req.method === 'GET' || req.method === 'HEAD') {
            sendJson(res, 200, await ops.autocommitStatus());
            return;
          }
          if (body?.action === 'save') {
            sendJson(res, 200, await ops.updateSettings({
              autocommitEnabled: body?.enabled,
              autocommitDryRun: body?.dryRun,
              autocommitMessageLlm: body?.messageLlm,
              autocommitAutoInit: body?.autoInit,
              autocommitTickSeconds: body?.tickSeconds,
            }));
            return;
          }
          if (body?.action === 'snooze') {
            sendJson(res, 200, await ops.autocommitSnooze({
              session: typeof body?.session === 'string' ? body.session : '',
              minutes: body?.minutes,
            }));
            return;
          }
          if (body?.action === 'tick' || body?.action === 'commit' || body?.action === undefined) {
            sendJson(res, 200, await ops.autocommitTick({
              session: typeof body?.session === 'string' ? body.session : '',
              dryRun: body?.dryRun === true ? true : null,
              force: body?.action === 'commit' || body?.force === true,
            }));
            return;
          }
          sendJson(res, 400, { ok: false, code: 'error.input.action', error: `unknown action: ${body?.action}` });
          return;
        case '/rename':
          sendJson(res, 200, await ops.renameSession(body ?? {}));
          return;
        default:
          sendJson(res, 404, { ok: false, code: 'error.proto.notFound', error: `unknown route: ${pathname}` });
      }
    } catch (error) {
      sendJson(res, 500, { ok: false, code: 'error.internal', error: String(error?.message ?? error) });
    }
  };
}

// ── agent tools ─────────────────────────────────────────────────────────────

// DSH invokes `output.render(args, value)`: the tool RESULT is the second parameter.
// Declaring `textRender(value)` here silently binds the arguments object instead and
// echoes the call parameters back to the model (the 2026-11-15 self-check bug).
function textRender(_args, value) {
  if (value && value.ok === false) {
    return [{ type: 'text', text: `工作记忆失败${typeof value.code === 'string' ? ` (${value.code})` : ''}: ${value.error ?? value.message ?? '未知错误'}` }];
  }
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

function registerTools(ctx, ops) {
  // Reading got its own tool on 2026-11-27. It is the common case and the one the
  // model never reached for: 34 calls out of 74,779, and 19 of those were my own
  // probes. The cause was this tool's description — "use when the user asks about
  // history" told the model to wait for an explicit question, and a 19-value action
  // enum buried the one action that mattered. A small read-only tool with nothing
  // to configure is what an agent will actually call mid-task.
  ctx.effect(() => ctx.tools.register({
    name: 'memory_recall',
    description: 'Search this machine\'s long-term working memory, grown from past DSH conversations on this machine. Four tiers, coarse→fine: topics (consolidated themes), facts (decisions, preferences, pitfalls, procedures), memories (per-session digests), and original transcript windows. Call it unprompted whenever a task touches earlier work here — a design decision, why something was chosen, a bug fixed before, a user preference — and before telling the user you have no record of something. mode:"transcript" reads one archived session back.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for, in the language of the question. Ordinary keywords work; exact ids, file names and error strings work better.' },
        limit: { type: 'number', description: 'Max facts to return (default 20; transcript mode: max sessions, default 2).' },
        kind: { type: 'string', enum: ['decision', 'fact', 'preference', 'pitfall', 'procedure', 'open'], description: 'Only return facts of this kind.' },
        deep: { type: 'boolean', description: 'Also scan original transcripts when the consolidated tiers find nothing. Default true — pass false to keep the call fast.' },
        mode: { type: 'string', enum: ['search', 'transcript'], description: 'search (default) = four-tier lookup; transcript = read archived sessions back in full.' },
        sessionId: { type: 'string', description: 'transcript mode: which archived session to read. Omit to let the query choose.' },
        full: { type: 'boolean', description: 'transcript mode: return the whole transcript instead of the matching windows. Default false — a full session can be a megabyte.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: textRender },
    async execute(args) {
      const query = String(args?.query ?? '').trim();
      // An empty query is not "everything": it would return whatever happens to be
      // first, which reads like an answer. Refuse it instead.
      if (query === '') {
        return { ok: false, code: 'error.input.query', message: 'query is required' };
      }
      if (args?.mode === 'transcript') {
        return ops.content({
          sessionIds: typeof args?.sessionId === 'string' && args.sessionId.trim() !== '' ? [args.sessionId.trim()] : undefined,
          query,
          full: args?.full === true,
          limit: Number(args?.limit) > 0 ? Number(args.limit) : 2,
        });
      }
      return ops.recall(query, {
        kind: typeof args?.kind === 'string' ? args.kind : undefined,
        factLimit: Number(args?.limit) > 0 ? Number(args.limit) : undefined,
        deepSweep: args?.deep !== false,
      });
    },
  }), `${NS}: memory_recall tool`);

  ctx.effect(() => ctx.tools.register({
    name: 'working_memory',
    description: 'Manage this machine\'s long-term working memory: the store grown by distilling past DSH conversations. status = overview + settings; sessions = archived list; digest = distil sessions into memories plus reusable skills and keep their full transcripts; memories/skills/topics/facts = read the store; remember = add a fact through the merge pipeline; compact = one-click tidy (re-cluster topics, merge duplicates, retire stale facts); cleanup = reclaim log disk space (refused unless the full transcript is archived); rules = the rule centre; archive-idle/archive = keep full transcripts of chosen sessions; retention = the graded ladder (cold 3d / archive 7d / digest 3d after archiving / pack 7d after archiving) that turns a huge active list into a small one, and unpacks sessions named in sessionIds; autocommit = report (or with apply, take) a git snapshot of the directory each active session is working in — one chain per session, off unless enabled; live/live-digest = incremental capture of running sessions. Reading memory is memory_recall\'s job — this tool writes and maintains it.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'sessions', 'digest', 'cleanup', 'memories', 'skills', 'topics', 'facts', 'remember', 'rules', 'compact', 'organize', 'archive-idle', 'archive', 'retention', 'autocommit', 'live', 'live-digest'],
          description: 'status = overview + settings; sessions = archived list; digest = distill sessions into memories and archive their full transcripts; cleanup = reclaim log bytes (refused unless the full transcript is archived); memories/skills = read the store. Memory layer (coarse→fine): topics/facts = consolidated memory; remember = add one fact through the merge pipeline; compact = one-click tidy (re-cluster topics, merge duplicates, retire stale facts); archive-idle = archive full transcripts of sessions not opened for N days; archive = archive specific sessions. Incremental: live = progress of running sessions (read-only cursors); live-digest = digest only the events a running session accumulated since its last pass. Governance: rules = the rule centre (list/add/approve/withdraw/conflicts/resolve/context), where a `rule` object carries the detail. Searching the store is memory_recall, not this.',
        },
        sessionIds: { type: 'array', items: { type: 'string' }, description: 'Target session ids. Omit for digest=next-pending and cleanup=digested-only. live-digest: which running sessions to take.' },
        limit: { type: 'number', description: 'Max sessions to process in this call (digest, live-digest).' },
        mode: { type: 'string', enum: ['logs', 'dir', 'trash'], description: 'cleanup mode: logs deletes .zstd payloads only; dir removes the session directory; trash moves it to the store\'s trash.' },
        force: { type: 'boolean', description: 'digest: include already-cleaned sessions. cleanup: allow cleaning sessions with no stored memory (destructive).' },
        detail: { type: 'boolean', description: 'status: also return every digested session id and the full failure rows with attempt logs. Default false — the compact answer is counts plus failures grouped by code, which is what "is anything wrong" needs.' },
        apply: { type: 'boolean', description: 'selfcheck/retention/autocommit: actually do it. Default false reports the plan (selfcheck), the ladder (retention) or the snapshot pass (autocommit) without touching anything.' },
        mergeSkills: { type: 'boolean', description: 'compact/organize: fold near-duplicate skills together. On by default in the background pass; pass false to leave the catalogue alone.' },
        curate: { type: 'boolean', description: 'compact: retire skills that only describe the delegation protocol itself, then fold near-duplicates. Skills that were ever loaded are never retired; removals are archived to skill-trash/.' },
        purgeTrash: { type: 'boolean', description: 'selfcheck: also delete everything in the store\'s trash directory.' },
        query: { type: 'string', description: 'memories: optional filter over the memory list.' },
        text: { type: 'string', description: 'remember: the fact text. Passed through the same merge pipeline as digested facts, so a restatement updates the existing fact instead of duplicating it.' },
        kind: { type: 'string', enum: ['decision', 'fact', 'preference', 'pitfall', 'procedure', 'open'], description: 'remember: fact kind (decides decay and ranking).' },
        authority: { type: 'string', description: 'remember: override the authority grade (current_instruction/task_constraint/project_rule/domain_rule/personal_preference/model_suggestion/imported_unconfirmed).' },
        confirmation: { type: 'string', description: 'remember: confirmation state (stated/suggested/ambiguous).' },
        topic: { type: 'string', description: 'remember: optional topic label to file the fact under.' },
        facts: { type: 'array', items: { type: 'object' }, description: 'remember: batch form, each {text, kind?, topic?}.' },
        rule: {
          type: 'object',
          description: 'rules: the payload. { action: list|add|approve|withdraw|conflicts|resolve|context, text?, type?, strength?, scope?, reason?, condition?, id?, key?, resolution?, maxChars? }. text is the rule body (not the operation); condition is a restricted tree over ontology fields, e.g. {op:"eq",path:"kind",value:"decision"}. resolution is prefer_a|prefer_b|keep_both|disable_both. Adjudicating never deletes a rule.',
        },
        session: { type: 'string', description: 'autocommit: one session to snapshot, by id. Omit to look at every session active in the last few hours.' },
        days: { type: 'number', description: 'archive-idle: archive sessions not opened for this many days (default 30).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: textRender },
    async execute(args) {
      switch (args?.action) {
        case 'status':
          return ops.snapshot({ detail: args?.detail === true });
        case 'sessions':
          return ops.sessions();
        case 'digest':
          return ops.digest({ sessionIds: args?.sessionIds, limit: args?.limit, force: args?.force === true });
        case 'cleanup':
          return ops.cleanup({
            sessionIds: args?.sessionIds,
            allDigested: !Array.isArray(args?.sessionIds) || args.sessionIds.length === 0,
            onlyDigested: args?.force !== true,
            mode: args?.mode,
          });
        case 'memories':
          return ops.memories(String(args?.query ?? ''));
        case 'skills':
          return ops.skills();
        // ── memory layer ──
        case 'remember':
          return ops.remember({
            text: args?.text,
            kind: args?.kind,
            topic: args?.topic,
            facts: Array.isArray(args?.facts) ? args.facts : undefined,
          });
        case 'rules':
          return ops.rules({
            action: args?.rule?.action ?? 'list',
            id: args?.rule?.id,
            key: args?.rule?.key,
            resolution: args?.rule?.resolution,
            type: args?.rule?.type,
            strength: args?.rule?.strength,
            action_text: args?.rule?.text,
            scope: args?.rule?.scope,
            reason: args?.rule?.reason,
            condition: args?.rule?.condition,
            maxChars: args?.rule?.maxChars,
          });
        case 'topics':
          return ops.topics();
        case 'facts':
          return ops.listFacts();
        // ── incremental live capture + self-check ──
        case 'live':
          return ops.liveCursors();
        case 'live-digest':
          return ops.digestIncremental({ sessionIds: args?.sessionIds, limit: args?.limit });
        case 'compact':
          return ops.compact({
            mergeSkills: args?.mergeSkills === true,
            curate: args?.curate === true,
            purgeTrash: args?.purgeTrash === true,

            retentionDays: Number(args?.retentionDays) > 0 ? Number(args.retentionDays) : 0,
          });
        case 'organize':
          return ops.compact({
            // Skill merging stays opt-in here too, so an agent call cannot rewrite the
            // skill catalogue by accident.
            mergeSkills: args?.mergeSkills === true,
            curate: args?.curate === true,
            purgeTrash: args?.purgeTrash === true,
            retentionDays: Number(args?.retentionDays) > 0 ? Number(args.retentionDays) : 0,
          });
        case 'archive-idle':
          return ops.archiveIdle({
            days: Number(args?.days) > 0 ? Number(args.days) : 30,
            limit: Number(args?.limit) > 0 ? Number(args.limit) : 20,
          });
        case 'archive':
          return ops.archiveSessions({ sessionIds: Array.isArray(args?.sessionIds) ? args.sessionIds : [] });
        case 'retention':
          if (Array.isArray(args?.sessionIds) && args.sessionIds.length > 0) {
            return ops.restorePacked({ sessionIds: args.sessionIds });
          }
          return ops.retention({ apply: args?.apply === true, max: Number(args?.limit) > 0 ? Number(args.limit) : null });
        case 'autocommit':
          if (args?.apply !== true) return ops.autocommitStatus();
          return ops.autocommitTick({
            session: typeof args?.session === 'string' ? args.session : '',
            force: true,
          });
        default:
          return { ok: false, code: 'error.input.action', message: `unknown action: ${args?.action}` };
      }
    },
  }), `${NS}: working_memory tool`);
}

/** A queue this long is not leftovers; it is work the interval cannot clear. */
export const DRAIN_MIN_BACKLOG = 24;

/**
 * How many sessions one automatic pass may take, and whether the next pass may
 * start immediately.
 *
 * The interval exists so a background job does not run constantly. It stops
 * making sense when the queue is long: measured on this machine, 175 live
 * sessions at 2 per pass, one pass per 30 minutes is 44 hours of catch-up for
 * work that is already overdue. So a long queue both widens the batch and drops
 * the wait, and a short queue behaves exactly as before.
 *
 * Pure on purpose: the scheduler owns the timer, this owns the policy, and the
 * policy is what gets tested.
 */
export function planSchedule({
  pending = 0,
  livePending = 0,
  autoMaxPerRun = 3,
  liveMaxPerRun = 2,
  drainMinBacklog = DRAIN_MIN_BACKLOG,
} = {}) {
  const backlog = pending + livePending;
  const drain = backlog >= drainMinBacklog;
  const archive = pending >= drainMinBacklog ? Math.max(autoMaxPerRun, 8) : autoMaxPerRun;
  const live = livePending >= drainMinBacklog ? Math.max(liveMaxPerRun, 8) : liveMaxPerRun;
  const remaining = Math.max(0, backlog - archive - live);
  return { backlog, drain, archive, live, again: remaining >= drainMinBacklog };
}

// ── background scheduler ────────────────────────────────────────────────────

/**
 * The automatic pass.
 *
 * Re-read on every tick rather than captured once, so flipping the switch in the
 * panel takes effect without restarting the plugin. When `autoEnabled` is false
 * the timer still exists but does nothing — cheaper than tearing down and
 * recreating the interval, and it keeps the setting toggle instant.
 */
function startScheduler(ctx, ops, storeRootRef) {
  let ticking = false;
  let lastRunAt = 0;
  let lastCompactAt = 0;

  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      const settings = await readSettings(storeRootRef.value);
      if (!settings.autoEnabled) return;
      if (ops.runs.busy()) return;

      // The interval is a setting, so it is compared here rather than baked into
      // setInterval: changing it must not require re-creating the timer.
      const every = Math.max(5, Number(settings.autoIntervalMinutes) || 30) * 60000;

      const root = storeRootRef.value;
      const state = await readState(root);
      const inventory = listArchivedSessions({ digested: state.digested, cleaned: state.cleaned, storeRoot: root });
      const pending = needsDigest(inventory.sessions, state, {
        retryFailed: settings.autoRetryFailed,
        maxAttempts: 3,
      });

      // Live (not-yet-archived) sessions are a separate, separately-capped pass:
      // they are the conversation the user just had, and they must not let a
      // 426-session backlog crowd out the archived work.
      const settleMs = Math.max(10_000, Number(settings.liveSettleSeconds) * 1000);
      const livePending = settings.captureLiveSessions
        ? needsDigest(listLiveSessions({ digested: state.digested }).sessions, state, {
            retryFailed: settings.autoRetryFailed,
            maxAttempts: 3,
            live: true,
            settleMs,
          })
        : [];

      if (pending.length === 0 && livePending.length === 0) return;

      // The interval gate sits after the backlog count, not before it: whether it
      // is worth waiting is a property of the queue, not of the clock.
      const backlogPlan = planSchedule({
        pending: pending.length,
        livePending: livePending.length,
        autoMaxPerRun: settings.autoMaxPerRun,
        liveMaxPerRun: Number(settings.liveMaxPerRun) || 2,
      });
      if (!backlogPlan.drain && lastRunAt !== 0 && Date.now() - lastRunAt < every) return;
      lastRunAt = Date.now();

      // A backlog larger than a few sessions is the normal state after a night of
      // transport failures, and it is exactly when the small per-run cap stops
      // being a safety valve and becomes the reason the archive never catches up.
      // Measured on this machine: 491 sessions, 185 of them waiting, 3 per 30
      // minutes = 31 hours of nothing but catch-up.
      const plan = backlogPlan;
      const cap = plan.archive;
      const batch = pending.slice(0, cap);
      const liveBatch = livePending.slice(0, Math.max(1, plan.live));
      const all = [...batch, ...liveBatch].map((session) => session.sessionId);
      await ops.digest({ sessionIds: all, live: true });
      // Wait for the digest to settle before touching logs: cleanup must never
      // race ahead of the memory write.
      for (let i = 0; i < 600 && ops.runs.busy(); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }

      // Still long? Do not sit out the interval: the next tick starts the next
      // batch, so a backlog drains at batch speed instead of interval speed.
      if (backlogPlan.again) lastRunAt = 0;

      // Self-cleanup: merge/re-cluster facts and topics, retire stale rows, fold
      // duplicate skills and reclaim trash. LLM-free, so it rides the same long
      // timer as the digest pass without spending tokens.
      //
      // Skill merging is part of this pass rather than a separate switch, because a
      // catalog that only ever grows is a tax paid on every turn: measured at 149
      // skills ≈ 3,600 tokens per turn on this machine, with 146 of them distilled
      // from a single session each. Removed skills are archived to `skill-trash/`,
      // so an unattended merge is recoverable.
      const compactEvery = COMPACT_INTERVAL_MINUTES * 60000;
      if (compactEvery > 0 && (lastCompactAt === 0 || Date.now() - lastCompactAt >= compactEvery)) {
        lastCompactAt = Date.now();
        try {
          const merged = await ops.compact({
            pruneStale: true,
            mergeSkills: settings.selfCheckMergeSkills !== false,
            curate: settings.retireDelegationMeta !== false,
          });
          const folded = (merged?.skills?.merges ?? []).filter((merge) => merge.action === 'merged').length;
          if (folded > 0) console.log(`[${NS}] folded ${folded} duplicate skill(s)`);
        } catch (error) {
          console.warn(`[${NS}] compaction failed:`, error);
        }
      }
      if (settings.cleanupMode !== 'off') {
        // Cleanup reads the archived inventory, so a live session can never be
        // deleted here even though it was just digested.
        const after = await readState(root);
        const fresh = listArchivedSessions({ digested: after.digested, cleaned: after.cleaned, storeRoot: root });
        const ageFloor = settings.cleanupMinAgeDays > 0 ? Date.now() - settings.cleanupMinAgeDays * 86400000 : 0;
        const cleanable = fresh.sessions.filter((session) => {
          if (!session.present || session.pinned || session.cleanedAt) return false;
          if (!after.digested[session.sessionId]) return false;
          if (ageFloor > 0 && (session.mtimeMs || 0) > ageFloor) return false;
          return true;
        });
        if (cleanable.length > 0) {
          await ops.cleanup({
            sessionIds: cleanable.map((session) => session.sessionId),
            onlyDigested: true,
            mode: settings.cleanupMode,
          });
        }
      }
    } catch (error) {
      console.warn(`[${NS}] automatic pass failed:`, error);
    } finally {
      ticking = false;
    }
  };

  // One fixed 60s heartbeat: cheap (a settings read) and immune to the interval
  // setting changing underneath it.
  const timer = setInterval(() => { void tick(); }, 60000);
  // A first pass shortly after activation, once the composition has settled.
  const first = setTimeout(() => { void tick(); }, 20000);

  ctx.effect(() => () => {
    clearInterval(timer);
    clearTimeout(first);
  }, `${NS}: auto scheduler`);
}


/**
 * The retention ladder's clock.
 *
 * Separate from the digest scheduler on purpose: digesting is bounded by model
 * calls and wants a short interval, while the ladder is bounded by wall-clock
 * days and only edits lists and files. One shared timer would let a busy digest
 * queue delay the archive pass — the pass whose entire job is to make the queue
 * smaller.
 */
/**
 * The snapshot pass, on its own timer.
 *
 * Separate from the digest scheduler for the same reason the ladder is: the digest
 * queue is paced by model budget and can be busy for an hour, while this pass only
 * reads status and occasionally writes a commit. Sharing one timer would let a busy
 * digester delay the snapshots that make a crash cheap.
 *
 * The settings are re-read on every tick, so turning the switch off stops the
 * commits without waiting for a restart.
 */
function startAutocommit(ctx, ops, storeRootRef) {
  ctx.effect(() => {
    let cancelled = false;
    let handle = null;
    const boot = async () => {
      const settings = await readSettings(storeRootRef.value);
      if (cancelled) return;
      const seconds = Math.max(10, Number(settings.autocommitTickSeconds) || 30);
      handle = setInterval(() => {
        (async () => {
          try {
            const current = await readSettings(storeRootRef.value);
            if (current.autocommitEnabled !== true) return;
            await ops.autocommitTick({});
          } catch (error) {
            console.warn(`[${NS}] autocommit tick failed:`, error);
          }
        })().catch(() => {});
      }, seconds * 1000);
    };
    boot().catch(() => {});
    return () => {
      cancelled = true;
      if (handle !== null) clearInterval(handle);
    };
  }, `${NS}: autocommit timer`);
}

function startRetention(ctx, ops, storeRootRef) {
  ctx.effect(() => {
    let cancelled = false;
    let handle = null;
    let first = null;
    const pass = async () => {
      try {
        const settings = await readSettings(storeRootRef.value);
        if (cancelled || settings.retentionEnabled !== true) return;
        const outcome = await ops.retention({ apply: true });
        if (outcome?.ok !== true) console.warn('[' + NS + '] retention pass returned', outcome?.code ?? outcome);
      } catch (error) {
        console.warn('[' + NS + '] retention pass failed:', error);
      }
    };
    readSettings(storeRootRef.value).then((settings) => {
      if (cancelled) return;
      const minutes = Math.max(5, Number(settings.retentionIntervalMinutes) || 360);
      handle = setInterval(() => { void pass(); }, minutes * 60000);
      // A first pass shortly after activation: a machine that has been running
      // the old code for months should not wait six hours to shrink its list.
      // The handle is kept: a timer that outlives the plugin would still move
      // sessions after unload, and in a test it holds the process open for the
      // full 45 seconds (measured — it was the only reason the suite took 45s).
      first = setTimeout(() => { void pass(); }, 45000);
    }).catch(() => {});
    return () => {
      cancelled = true;
      if (handle) clearInterval(handle);
      if (first) clearTimeout(first);
    };
  }, NS + ': retention timer');
}

// ── plugin entry ────────────────────────────────────────────────────────────

// ── turn hooks ───────────────────────────────────────────────────────────────

/**
 * The guidance paragraph put into the system prompt.
 *
 * The memory is now pushed automatically, so this section's job is narrow: say
 * that the block comes from history rather than this conversation, and name the
 * two tools so the model knows where to go when the block is not enough. It is
 * deliberately short — it is paid for on every turn of every session.
 */
const MEMORY_SECTION = [
  '## 工作记忆（archived-digest）',
  '本机接入了一套长期工作记忆。每轮开始时，插件会用当前提问检索历史会话并把相关结论以「工作记忆自动召回」为标题注入到对话末尾。',
  '- 那段内容是**历史记录**，不是本轮对话，也不是当前代码的事实。与现场冲突时以现场为准。',
  '- 召回只覆盖历史会话的结论；需要原文片段、更多条数、跨会话细节 → `memory_recall`。',
  '- 需要写入记忆、整理/压缩记忆库、查看技能库、规则中心或三维视图 → `working_memory`。',
  '- 值得长期记住的结论（取舍理由、踩过的坑、用户偏好）应当写入记忆，而不是留在上下文里等它被压缩掉。',
].join('\n');

/**
 * Cache for the host's `createUserMessage`.
 *
 * `@deepseek-ai/dsh-llm` is a peer dependency: it resolves inside the profile,
 * where the plugin is installed, but not inside a bare checkout. A static import
 * would therefore break `scripts/hosttest.mjs`, and a failing dynamic import on
 * every turn would be worse than the plain-object fallback. Resolve once, then
 * keep whichever answer we got.
 */
let userMessageFactory;
async function loadUserMessageFactory() {
  if (userMessageFactory !== undefined) return userMessageFactory;
  try {
    const mod = await import('@deepseek-ai/dsh-llm');
    userMessageFactory = typeof mod?.createUserMessage === 'function' ? mod.createUserMessage : null;
  } catch {
    userMessageFactory = null;
  }
  return userMessageFactory;
}

/**
 * Register the push side of the memory.
 *
 * Two hooks, both of which had to be measured before they were written:
 *
 *  - `agent/pre-step` is where a turn's message list can still be extended.
 *    Injecting on *every* step would pay for a lookup once per tool call and
 *    would stack several recall blocks into one turn, so this fires on step 1
 *    only. Appending (rather than prepending) keeps the block next to the
 *    prompt, which is where the model actually reads.
 *  - `systemPrompt.section` is the plugin-level way to add a paragraph; the
 *    `system-prompt/assemble` waterfall would mean re-implementing section
 *    ordering for one paragraph.
 *
 * Every failure path returns `decision` untouched: a memory plugin that can
 * break a turn is worse than one that stays quiet.
 */
/** The one place that decides what a session is called. */
function sessionKeyOf(session) {
  return String(session?.header?.id ?? session?.id ?? '');
}

function sessionIdOf(payload) {
  return sessionKeyOf(payload?.agent?.session) || String(payload?.sessionId ?? '');
}

function registerHooks(ctx, ops, storeRootRef) {
  /**
   * Sessions whose transcript was just compacted.
   *
   * Compaction is the moment the constraints are most likely to have fallen out
   * of the window, and the moment a summary has replaced the words that stated
   * them. The next turn therefore gets the constraints back *verbatim*, not as a
   * second-hand summary. The map is time-boxed: a session that dies mid-turn
   * must not leave a flag that fires days later.
   */
  const reanchor = new Map();
  const REANCHOR_TTL_MS = 10 * 60 * 1000;
  ctx.on('session/event', (session, event) => {
    try {
      if (String(event?.type ?? '') !== 'compaction/end') return;
      const id = sessionKeyOf(session);
      if (id === '') return;
      reanchor.set(id, Date.now());
    } catch {
      /* a listener that throws would abort the compaction itself */
    }
  });

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    // Anything that is not an "enter" decision is somebody else's turn to make —
    // a halted turn must stay halted.
    if (!decision || decision.kind !== 'enter') return decision;
    if (payload?.signal?.aborted) return decision;
    if (Number.isFinite(payload?.step) && payload.step !== 1) return decision;
    try {
      const settings = await readSettings(storeRootRef.value);

      // The standing block is not a search result: it goes in even when the
      // prompt is two characters long, because "继续" is exactly the turn where
      // a constraint has to still be there.
      const standing = settings.standingInject === false
        ? { text: '' }
        : await readStanding(storeRootRef.value, { maxChars: settings.standingMaxChars });

      const sessionId = sessionIdOf(payload);
      let reanchoring = false;
      if (sessionId !== '' && reanchor.has(sessionId)) {
        const at = reanchor.get(sessionId);
        reanchor.delete(sessionId);
        reanchoring = Date.now() - at <= REANCHOR_TTL_MS;
      }

      const prompt = promptTextOf(decision.messages);
      const wantsRecall = settings.autoRecall === true
        && shouldRecall(prompt, { minChars: settings.autoRecallMinChars });
      const found = wantsRecall
        ? await ops.recall(prompt, {
          topicLimit: settings.autoRecallTopics,
          factLimit: settings.autoRecallFacts,
          memoryLimit: settings.autoRecallMemories,
          // Excerpts are the expensive tier and the one most likely to be wrong
          // out of context; the tool is one call away when a window is needed.
          excerptLimit: 0,
          // The deep sweep reads every archive. Fine for an explicit query, never
          // for one that fired by itself on every turn.
          deepSweep: false,
        })
        : null;
      // Only a topical hit is worth the recall block. It used to carry an empty
      // rules heading even when nothing matched, so "non-empty string" was never
      // evidence of an answer.
      const topical = (found?.topics?.length ?? 0) + (found?.facts?.length ?? 0)
        + (found?.memories?.length ?? 0) + (found?.excerpts?.length ?? 0);

      const parts = [];
      if (typeof standing?.text === 'string' && standing.text !== '') {
        parts.push(reanchoring
          ? standing.text.replace(STANDING_HEADER, STANDING_REANCHOR_HEADER)
          : standing.text);
      }
      if (topical > 0) {
        const block = composeRecallBlock(found?.block ?? '', {
          maxChars: settings.autoRecallMaxChars,
          // The standing block above already lists the rules, in the shorter
          // form. A second copy here costs budget and reads as a different set.
          dropRules: parts.length > 0,
        });
        if (block !== '') parts.push(block);
      }
      if (parts.length === 0) return decision;
      const message = buildRecallMessage(parts.join('\n\n'), { createUserMessage: await loadUserMessageFactory() });
      return { kind: 'enter', messages: [...decision.messages, message] };
    } catch {
      return decision;
    }
  }, { prepend: true });

  ctx.inject(['systemPrompt'], (prompted) => {
    // `ctx.inject` re-runs whenever the service appears, and a host that never
    // provides one must not take the whole plugin down with it.
    const prompt = prompted.get('systemPrompt');
    if (!prompt || typeof prompt.section !== 'function') return;
    prompt.section({
      name: 'dsh-archived-digest:memory',
      order: 150,
      text: () => MEMORY_SECTION,
    });
  });

  /**
   * Count how often each distilled skill is actually loaded.
   *
   * The catalogue is billed every turn, so the only honest way to decide what
   * belongs in it is evidence of use. Measured before this existed (2026-11-27):
   * 527 skills visible, 480 of them never opened — no way to tell which was which
   * without this counter.
   *
   * Failures are swallowed on purpose: a bookkeeping write must never break the
   * skill the user actually asked for.
   */
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    const decision = await next();
    try {
      const toolName = String(exec?.name ?? exec?.tool ?? '');
      // The host may qualify a tool name with its plugin namespace; only the leaf
      // identifies the action. Matching the raw name would silently stop counting
      // the day the qualification changes.
      const leaf = toolName.includes(':') ? toolName.slice(toolName.lastIndexOf(':') + 1) : toolName;
      if (leaf !== 'skill' && leaf !== 'skills') return decision;
      const args = exec?.arguments ?? exec?.args ?? {};
      const slug = String(args?.name ?? args?.skill ?? args?.slug ?? '').trim();
      if (slug === '') return decision;
      const root = await ensureStore(storeRootRef.value);
      const index = await readSkillIndex(root.root);
      // Only our own skills: another plugin's catalog entries are not ours to count.
      if (!index.entries?.[slug]) return decision;
      await recordLoad(root.root, slug);
    } catch {
      /* counting is best-effort */
    }
    return decision;
  });
}


export function apply(ctx, config) {
  const storeRootRef = { value: '', settings: null };

  ctx.effect(() => {
    const root = (config && typeof config.storeDir === 'string' && config.storeDir.trim() !== '')
      ? config.storeDir
      : paths('').root;
    storeRootRef.value = root;
    return () => {};
  }, `${NS}: store root`);

  // Resolve synchronously for the common path so the first tick sees a root.
  storeRootRef.value = (config && typeof config.storeDir === 'string' && config.storeDir.trim() !== '')
    ? config.storeDir
    : paths('').root;

  const ops = buildOps(ctx, storeRootRef);

  // Bootstrap persisted settings from the composition once, so `cordis.patch.yml`
  // can preconfigure the plugin without the user opening the panel. Anything the
  // panel already saved wins — re-seeding would silently undo user choices.
  if (config && typeof config === 'object') {
    const seed = {};
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (key in config && typeof config[key] === typeof DEFAULT_SETTINGS[key]) seed[key] = config[key];
    }
    if (Object.keys(seed).length > 0) {
      ensureStore(storeRootRef.value)
        .then(() => settingsExist(storeRootRef.value))
        .then((exists) => (exists ? null : writeSettings(storeRootRef.value, seed)))
        .catch(() => {});
    }
  }

  registerTools(ctx, ops);
  registerHooks(ctx, ops, storeRootRef);
  startScheduler(ctx, ops, storeRootRef);
  startRetention(ctx, ops, storeRootRef);
  startAutocommit(ctx, ops, storeRootRef);

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_BASE,
    handler: routeHandler(ops),
  }), `${NS}: http surface`);
}

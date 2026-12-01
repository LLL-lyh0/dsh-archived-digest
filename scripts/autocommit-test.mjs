/**
 * Session-scoped snapshots: policy, message, journal, and a real repository.
 *
 * The real-repository section is the one that matters. Every policy decision above
 * it is a pure function, and a pure function that agrees with itself proves nothing
 * about `git commit --amend` — the earlier version of this feature passed its unit
 * tests while leaving the described change in the working tree, because "amend"
 * alone only rewrites the message.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGit, runGit } from '../lib/git.js';
import { sessionDirectories } from '../lib/inventory.js';
import {
  DEFAULT_COOLDOWN,
  DEFAULT_SQUASH,
  MAX_SNAPSHOT_FILES,
  appendHistory,
  cooldownState,
  composeMessage,
  decideCommit,
  decideSquash,
  draftMessage,
  emptyAutocommit,
  formatTimestamp,
  isOurCommit,
  mergeIntoChain,
  nextIntervalMinutes,
  projectCandidate,
  slugOf,
  readAutocommit,
  runAutocommitTick,
  sessionOf,
  updateEma,
  writeAutocommit,
} from '../lib/autocommit.js';

delete process.env.DSH_ARCHIVED_DIGEST_AUTOCOMMIT;

const results = [];
async function check(name, body, detail = '') {
  try {
    const extra = await body();
    results.push({ ok: true, name, detail: typeof extra === 'string' ? extra : detail });
  } catch (error) {
    results.push({ ok: false, name, detail: `${error?.message ?? error}${detail ? ` — ${detail}` : ''}` });
  }
}

const MINUTE = 60_000;
const SESSION = 'session-4f28e944-e024-46f5-9395-5a2abd5fa13c';
const OTHER = 'session-df5f88b1-2195-403d-80dd-36a10e5abc35';

function changes({ files = 2, inserted = 40, deleted = 6, untracked = 1, newest = Date.now() } = {}) {
  return {
    files: Array.from({ length: files }, (_, index) => ({
      path: `Assets/Scripts/File${index}.cs`,
      inserted: Math.round(inserted / files),
      deleted: Math.round(deleted / files),
      untracked: index < untracked,
    })),
    inserted,
    deleted,
    total: inserted + deleted,
    untracked,
    binary: 0,
    newestMtime: newest,
  };
}

// ── the cadence ─────────────────────────────────────────────────────────────

await check('a quiet workspace waits the full interval', () => {
  assert.equal(nextIntervalMinutes(0), 60);
});
await check('a busy workspace comes back sooner', () => {
  assert.equal(nextIntervalMinutes(300), 10);
});
await check('the curve falls without jumping back up', () => {
  const points = [0, 50, 120, 220, 300, 500].map((ema) => nextIntervalMinutes(ema));
  for (let i = 1; i < points.length; i += 1) assert.ok(points[i] <= points[i - 1] + 1e-9, points.join(','));
  assert.equal(points[0], 60);
  assert.equal(points[points.length - 1], 10);
});
await check('the first sample is taken as it is', () => {
  assert.equal(updateEma(0, 80, 0.8, false), 80);
  assert.equal(updateEma(80, 0, 0.8, true), 64);
});

// ── the message ─────────────────────────────────────────────────────────────

const draft = draftMessage({
  changes: changes(),
  branch: 'main',
  now: Date.parse('2026-06-01T12:00:00Z'),
  sessionId: SESSION,
  label: 'First',
});
await check('the subject describes the change, not the time', () => {
  const subject = draft.split('\n')[0];
  assert.ok(!/^\d{4}/.test(subject), subject);
  assert.ok(/^[a-z]+: /.test(subject), subject);
  assert.ok(subject.includes('（+'), subject);
  assert.ok(subject.length <= 72, subject);
});
await check('the trailer names the session that wrote it', () => {
  assert.ok(draft.includes(`autosave: dsh-archived-digest · session ${SESSION}`), draft);
  assert.ok(draft.includes('2026-06-01T12:00:00.000Z'), draft);
});
await check('the stats line names the branch, the session and the project', () => {
  const stats = draft.split('\n').find((line) => line.startsWith('分支 ')) ?? '';
  assert.ok(stats.includes('分支 main'), stats);
  assert.ok(stats.includes('会话 4f28e944'), stats);
  assert.ok(stats.includes('项目 First'), stats);
});
await check('a dated rewrite is refused', () => {
  const out = composeMessage({ draft, refined: { subject: '2026-06-01 21:30 [autosave]' } });
  assert.equal(out.usedRefined, false);
  assert.equal(out.reason, 'dated-subject');
  assert.equal(out.subject, draft.split('\n')[0]);
});
await check('an empty rewrite is refused', () => {
  assert.equal(composeMessage({ draft, refined: { subject: '   ' } }).reason, 'empty-subject');
});
await check('an over-long rewrite is refused', () => {
  assert.equal(composeMessage({ draft, refined: { subject: 'x'.repeat(90) } }).reason, 'subject-too-long');
});
await check('a good rewrite replaces the subject but keeps the record', () => {
  const out = composeMessage({ draft, refined: { subject: 'feat: 快照脚本外移', bullets: ['脚本搬到 lib/', '入口保持薄'] } });
  assert.equal(out.usedRefined, true);
  assert.equal(out.message.split('\n')[0], 'feat: 快照脚本外移');
  assert.ok(out.message.includes(`session ${SESSION}`), out.message);
  assert.ok(out.message.includes('分支 main'), out.message);
  assert.ok(!out.message.includes('2026-06-01 21:30'), 'the date must not come back');
});
await check('the session is readable back out of a commit', () => {
  assert.equal(sessionOf(draft), SESSION);
  assert.equal(sessionOf('chore: 用户自己的提交'), '');
  assert.equal(isOurCommit(draft), true);
  assert.equal(isOurCommit('chore: 用户自己的提交'), false);
});
await check('folding keeps the earlier subject underneath', () => {
  const folded = mergeIntoChain(draft, draftMessage({ changes: changes(), branch: 'main', sessionId: SESSION, label: 'First' }));
  assert.ok(folded.includes('合并历史:'), folded);
  const rows = folded.split('合并历史:')[1].split('\n').filter((line) => line.startsWith('- '));
  assert.ok(rows.length >= 1, folded);
});

// ── when to commit ──────────────────────────────────────────────────────────

const session = { cwd: '/tmp/project', branchAllow: null, quiet: { settleSeconds: 120, writeQuietSeconds: 90 } };
await check('a session with no directory is not touched', () => {
  assert.equal(decideCommit({ session: { cwd: '' }, changes: changes() }).reason, 'unknown-workspace');
});
await check('the switch wins over everything', () => {
  assert.equal(decideCommit({ session, changes: changes(), enabled: false }).reason, 'disabled');
});
await check('a repository with no commit and nothing to add waits', () => {
  assert.equal(decideCommit({ session, head: null, changes: changes({ files: 0, inserted: 0, deleted: 0 }) }).reason, 'no-changes');
});
await check('a repository with no commit still takes the first snapshot', () => {
  const now = Date.now();
  const decision = decideCommit({ session, head: null, changes: changes({ newest: now - 10 * MINUTE }), now, state: { ema: 0 } });
  assert.equal(decision.commit, true, JSON.stringify(decision));
});
await check('a merge in progress stops the pass', () => {
  assert.equal(decideCommit({ session, head: 'abc', operation: 'merge', changes: changes() }).reason, 'operation:merge');
});
await check('a branch outside the list is left alone', () => {
  const row = decideCommit({ session: { ...session, branchAllow: ['main'] }, head: 'abc', branch: 'feature', changes: changes() });
  assert.equal(row.reason, 'branch-not-allowed');
});
await check('files the user staged are theirs', () => {
  assert.equal(decideCommit({ session, head: 'abc', changes: changes(), staged: ['a.js'] }).reason, 'staged-by-user');
});
await check('a postponed session is left alone until the moment passes', () => {
  const future = Date.now() + 30 * 60_000;
  // deferredUntil lives in the journal entry (state), not in the session policy.
  const out = decideCommit({ session, state: { deferredUntil: future }, head: 'abc', changes: changes() });
  assert.equal(out.reason, 'deferred');
  assert.equal(out.deferredUntil, future);
});
await check('once the postponement expires the ladder resumes', () => {
  const now = Date.now();
  const past = now - 60_000;
  const out = decideCommit({
    session,
    state: { deferredUntil: past, nextDueAt: 1, ema: 0 },
    head: 'abc',
    changes: changes({ newest: now - 10 * MINUTE }),
    now,
  });
  assert.equal(out.commit, true);
  assert.equal(out.reason, 'due');
});
await check('an empty workspace has nothing to commit', () => {
  assert.equal(decideCommit({ session, head: 'abc', changes: changes({ files: 0, inserted: 0, deleted: 0 }) }).reason, 'no-changes');
});
await check('a change set too large for a snapshot is refused', () => {
  const row = decideCommit({ session, head: 'abc', changes: changes({ files: MAX_SNAPSHOT_FILES + 1 }) });
  assert.equal(row.reason, 'too-large');
});
await check('a file written seconds ago postpones the pass', () => {
  const now = Date.now();
  const row = decideCommit({ session, head: 'abc', changes: changes({ newest: now - 5000 }), now, state: { nextDueAt: now } });
  assert.equal(row.reason, 'settling');
});
await check('the first due time is one interval away', () => {
  const now = Date.now();
  const row = decideCommit({ session, head: 'abc', changes: changes({ newest: now - 10 * MINUTE }), now, state: { ema: 300 } });
  assert.equal(row.reason, 'scheduled');
  assert.equal(row.dueAt, now + 10 * MINUTE);
});
await check('before the due time it waits', () => {
  const now = Date.now();
  const row = decideCommit({ session, head: 'abc', changes: changes({ newest: now - 10 * MINUTE }), now, state: { nextDueAt: now + MINUTE } });
  assert.equal(row.reason, 'waiting');
});
await check('at the due time it commits', () => {
  const now = Date.now();
  const row = decideCommit({ session, head: 'abc', changes: changes({ newest: now - 10 * MINUTE }), now, state: { nextDueAt: now - 1 } });
  assert.equal(row.commit, true);
});

// ── folding vs. a new commit ────────────────────────────────────────────────

const chain = { lastAutoSha: 'abc', lastAutoAt: Date.now() - 10 * MINUTE, sessionId: SESSION, chainCount: 2, chainLines: 40 };
await check('no previous snapshot means no fold', () => {
  assert.equal(decideSquash({ state: {}, head: 'abc', headMessage: draft }).reason, 'no-chain');
});
await check('a commit we did not make ends the chain', () => {
  assert.equal(decideSquash({ state: chain, head: 'def', headMessage: draft }).reason, 'user-commit-since');
});
await check('a foreign message is never folded into', () => {
  assert.equal(decideSquash({ state: chain, head: 'abc', headMessage: 'feat: 用户提交' }).reason, 'not-our-commit');
});
await check('another session never folds into this chain', () => {
  const state = { ...chain, sessionId: OTHER };
  assert.equal(decideSquash({ state, head: 'abc', headMessage: draft, sessionId: SESSION }).reason, 'other-session');
});
await check('an old chain starts a new commit', () => {
  const state = { ...chain, lastAutoAt: Date.now() - (DEFAULT_SQUASH.maxChainAgeMinutes + 1) * MINUTE };
  assert.equal(decideSquash({ state, head: 'abc', headMessage: draft, sessionId: SESSION }).reason, 'chain-too-old');
});
await check('an idle gap starts a new work segment', () => {
  const state = { ...chain, lastAutoAt: Date.now() - (DEFAULT_SQUASH.maxIdleBeforeSquashMinutes + 1) * MINUTE };
  assert.equal(decideSquash({ state, head: 'abc', headMessage: draft, sessionId: SESSION }).reason, 'idle-too-long');
});
await check('a full chain starts a new commit', () => {
  const state = { ...chain, chainCount: DEFAULT_SQUASH.maxSquashCommits };
  assert.equal(decideSquash({ state, head: 'abc', headMessage: draft, sessionId: SESSION }).reason, 'chain-full');
});
await check('a chain that is already large starts a new commit', () => {
  const state = { ...chain, chainLines: DEFAULT_SQUASH.maxLineGrowth };
  assert.equal(decideSquash({ state, head: 'abc', headMessage: draft, lines: 10, sessionId: SESSION }).reason, 'chain-too-large');
});
await check('a snapshot on our own fresh chain folds', () => {
  assert.equal(decideSquash({ state: chain, head: 'abc', headMessage: draft, lines: 10, sessionId: SESSION }).reason, 'fold-into-chain');
});

// ── the record ──────────────────────────────────────────────────────────────

const store = await mkdtemp(join(tmpdir(), 'acstore-'));
await check('the record round-trips', async () => {
  const data = emptyAutocommit();
  data.sessions[SESSION] = { sessionId: SESSION, repoRoot: '/tmp/project', chainCount: 2, lastAutoSha: 'abc' };
  data.history = appendHistory([], { sessionId: SESSION, subject: 'feat: x', at: 1 });
  await writeAutocommit(store, data);
  const back = await readAutocommit(store);
  assert.equal(back.sessions[SESSION].chainCount, 2);
  assert.equal(back.history.length, 1);
});
await check('a project-based record is counted and ignored', async () => {
  await writeFile(join(store, 'autocommit.json'), JSON.stringify({ version: 2, projects: [{ repoRoot: 'E:/x' }, { repoRoot: 'E:/y' }], state: {}, history: [] }));
  const back = await readAutocommit(store);
  assert.equal(back.legacyProjects, 2);
  assert.equal(Object.keys(back.sessions).length, 0);
});
await check('a corrupt record is empty, not fatal', async () => {
  await writeFile(join(store, 'autocommit.json'), '{oops');
  const back = await readAutocommit(store);
  assert.equal(Object.keys(back.sessions).length, 0);
});

await check('a workspace path has exactly one slug', () => {
  assert.strictEqual(slugOf('C:\\Users\\TGL\\Desktop\\FKTool'), '--C-Users-TGL-Desktop-FKTool--');
  assert.strictEqual(slugOf('D:\\DeepSeekHarness'), '--D-DeepSeekHarness--');
  assert.strictEqual(slugOf('E:/UnityHub/First/'), '--E-UnityHub-First--');
  assert.strictEqual(slugOf(''), '');
});

await check('a stale cache is not the only source of directories', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ac-dsh-'));
  await mkdir(join(home, 'storages'), { recursive: true });
  await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
    tables: { workspaces: { w1: { path: 'E:\\UnityHub\\First', title: 'First', sessionIds: ['session-a', 'session-b'] } } },
  }), 'utf8');
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const seen = sessionDirectories({});
    assert.strictEqual(seen.bySession.get('session-a')?.cwd, 'E:\\UnityHub\\First');
    assert.strictEqual(seen.bySession.get('session-b')?.title, 'First');
    assert.strictEqual(seen.bySlug.get('--E-UnityHub-First--')?.cwd, 'E:\\UnityHub\\First');
    assert.strictEqual(seen.bySession.size, 2);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

// ── the project wall ────────────────────────────────────────────────────────

await check('a session with no directory is not a project', () => {
  assert.strictEqual(projectCandidate({ sessionId: 'session-a', mtimeMs: 5 }, null), null);
  assert.strictEqual(projectCandidate({ sessionId: 'session-a' }, { cwd: '   ' }), null);
});

await check('a session that names a directory becomes a card', () => {
  const card = projectCandidate(
    { sessionId: 'session-a', mtimeMs: 5 },
    { cwd: 'E:\\UnityHub\\First', title: 'First', lastPromptAt: 9, createdAt: 3 },
    { now: 100 },
  );
  assert.strictEqual(card.cwd, 'E:\\UnityHub\\First');
  assert.strictEqual(card.label, 'First');
  assert.strictEqual(card.lastUsed, 9);
  assert.strictEqual(card.active, false);
});

await check('an untitled session is labelled by its directory name', () => {
  const card = projectCandidate(
    { sessionId: 'session-b' },
    { cwd: 'E:\\Godot\\Project\\ModularWarShip3D', title: '   ' },
  );
  assert.strictEqual(card.label, 'ModularWarShip3D');
});

await check('the newest of the three clocks is the one that counts', () => {
  const created = projectCandidate({ sessionId: 's', mtimeMs: 1 }, { cwd: 'D:\\a', createdAt: 7, lastPromptAt: 2 });
  const prompted = projectCandidate({ sessionId: 's', mtimeMs: 40 }, { cwd: 'D:\\a', createdAt: 7, lastPromptAt: 41 });
  assert.strictEqual(created.lastUsed, 7);
  assert.strictEqual(prompted.lastUsed, 41);
});

// ── a real repository ───────────────────────────────────────────────────────

const repoDir = await mkdtemp(join(tmpdir(), 'acrepo-'));
const repo = createGit(repoDir);
await repo.init();
await runGit(repoDir, ['config', 'user.email', 'test@example.com']);
await runGit(repoDir, ['config', 'user.name', 'Test']);
const clock = Date.now() + 10 * MINUTE;
/** What the plugin would have written to disk after the previous tick. */
let journal = null;

/**
 * Make the next pass due.
 *
 * The cadence itself is covered by `decideCommit` above; here the point is what
 * happens once a pass is allowed to run, so the schedule is taken out of the way.
 */
function prime(sessionId = SESSION) {
  if (journal === null) journal = emptyAutocommit();
  journal.sessions[sessionId] = { ...(journal.sessions[sessionId] ?? { sessionId }), sessionId, nextDueAt: 1 };
}

async function snapshot(overrides = {}) {
  prime();
  const outcome = await runAutocommitTick({
    data: journal,
    session: { sessionId: SESSION, cwd: repoDir, label: 'Probe' },
    git: repo,
    now: clock,
    enabled: true,
    ...overrides,
  });
  if (outcome.next) journal = outcome.next;
  return outcome;
}

await check('an empty repository has nothing to snapshot', async () => {
  const out = await snapshot();
  assert.equal(out.action, 'skip');
  assert.equal(out.reason, 'no-changes');
});

await writeFile(join(repoDir, 'a.js'), 'let a = 1\nlet b = 2\n');
await check('the first snapshot creates the first commit', async () => {
  const out = await snapshot();
  assert.equal(out.action, 'commit', JSON.stringify(out));
  assert.equal(out.next.sessions[SESSION].chainCount, 1);
  const message = await repo.headMessage();
  assert.ok(message.includes(`session ${SESSION}`), message);
  assert.ok(!/^\d{4}/.test(message.split('\n')[0]), message);
});

await writeFile(join(repoDir, 'b.js'), 'let c = 3\n');
await check('a second snapshot folds into the first', async () => {
  const out = await snapshot({ now: clock + 61 * MINUTE });
  assert.equal(out.action, 'squash', JSON.stringify(out));
  assert.equal(out.next.sessions[SESSION].chainCount, 2);
  const message = await repo.headMessage();
  assert.ok(message.includes('合并历史:'), message);
  const status = (await runGit(repoDir, ['status', '--porcelain'])).trim();
  assert.equal(status, '', 'a fold must not leave the described change behind');
  const names = (await runGit(repoDir, ['ls-tree', '--name-only', 'HEAD'])).trim().split('\n');
  assert.ok(names.includes('b.js'), names.join(','));
});

await check('a dry run writes nothing', async () => {
  await writeFile(join(repoDir, 'c.js'), 'let d = 4\n');
  const before = await repo.head();
  const out = await snapshot({ now: clock + 122 * MINUTE, dryRun: true });
  assert.equal(out.action, 'dry-run', JSON.stringify(out));
  assert.equal(await repo.head(), before);
});

await check('a user commit ends the chain and pushes the next snapshot out', async () => {
  await runGit(repoDir, ['add', '-A']);
  await runGit(repoDir, ['commit', '-m', 'feat: 用户自己提交']);
  await writeFile(join(repoDir, 'd.js'), 'let e = 5\n');
  // A commit we did not make is a boundary: the schedule restarts one interval
  // from now rather than snapping on top of whatever the user just finished.
  const paused = await snapshot();
  assert.equal(paused.reason, 'scheduled', JSON.stringify(paused));
  assert.equal(paused.next.sessions[SESSION].chainCount, 0);
  const out = await snapshot();
  assert.equal(out.action, 'commit', JSON.stringify(out));
  assert.equal(out.next.sessions[SESSION].chainCount, 1);
  const message = await repo.headMessage();
  assert.ok(!message.includes('合并历史:'), message);
  assert.ok(message.includes(`session ${SESSION}`), message);
});

await check('another session snapshots its own chain, never mine', async () => {
  await writeFile(join(repoDir, 'e.js'), 'let f = 6\n');
  const first = await snapshot();
  assert.ok(first.action === 'commit' || first.action === 'squash', JSON.stringify(first));
  await writeFile(join(repoDir, 'f.js'), 'let g = 7\n');
  const shared = first.next ?? journal;
  shared.sessions[OTHER] = { sessionId: OTHER, nextDueAt: 1 };
  const second = await runAutocommitTick({
    data: shared,
    session: { sessionId: OTHER, cwd: repoDir },
    git: repo,
    now: clock + 320 * MINUTE,
  });
  assert.equal(second.action, 'commit', JSON.stringify(second));
  assert.ok(!second.subject.includes('合并历史'), second.subject);
  const message = await repo.headMessage();
  assert.ok(message.includes(`session ${OTHER}`), message);
});

await check('a session with no directory is not written anywhere', async () => {
  const out = await runAutocommitTick({ session: { sessionId: SESSION, cwd: '' }, git: repo, now: clock });
  assert.equal(out.reason, 'unknown-workspace');
  assert.equal(out.next, null);
});

await check('a settling file postpones, and the next pass resumes without committing', async () => {
  await writeFile(join(repoDir, 'g.js'), 'let h = 8\n');
  const now = Date.now();
  const first = await runAutocommitTick({ session: { sessionId: SESSION, cwd: repoDir }, git: repo, now });
  assert.equal(first.reason, 'settling', JSON.stringify(first));
  assert.equal(first.next.sessions[SESSION].suspended, true);
  const head = await repo.head();
  const second = await runAutocommitTick({
    data: first.next,
    session: { sessionId: SESSION, cwd: repoDir },
    git: repo,
    now: now + 5 * MINUTE,
  });
  assert.equal(second.action, 'resumed', JSON.stringify(second));
  assert.equal(await repo.head(), head, 'the resume pass must not commit');
});

await check('nothing to snapshot is a cooldown, not a retry loop', async () => {
  // Park whatever the earlier cases left behind, so this case starts from a tree
  // with nothing in it — which is the condition being tested.
  await runGit(repoDir, ['add', '-A']);
  await runGit(repoDir, ['commit', '-m', 'chore: settle the tree']);
  journal = emptyAutocommit();
  const out = await snapshot();
  assert.equal(out.reason, 'no-changes', JSON.stringify(out));
  const entry = out.next.sessions[SESSION];
  assert.equal(entry.cooldownReason, 'no-changes');
  assert.ok(entry.cooldownUntil > clock, 'the cooldown must be in the future');
  const second = await runAutocommitTick({
    data: out.next,
    session: { sessionId: SESSION, cwd: repoDir },
    git: repo,
    now: clock + MINUTE,
  });
  assert.equal(second.reason, 'cooling', JSON.stringify(second));
  return second.cooldownReason;
});

await check('a new edit wakes a no-change cooldown at once', () => {
  const state = { cooldownReason: 'no-changes', cooldownUntil: clock + 10 * MINUTE };
  assert.ok(cooldownState(state, { now: clock, changes: {} }), 'idle must keep cooling');
  assert.equal(cooldownState(state, { now: clock, changes: { files: [{ path: 'a.js' }], total: 2 } }), null);
});

await check('a tree that is still being written cools until it goes quiet', () => {
  const state = { cooldownReason: 'settling', cooldownUntil: clock + 2 * MINUTE };
  const noisy = cooldownState(state, { now: clock, changes: {}, newestMtime: clock - 10_000 });
  assert.ok(noisy, 'ten seconds of quiet is not quiet');
  const calm = cooldownState(state, { now: clock, changes: {}, newestMtime: clock - 5 * MINUTE });
  assert.equal(calm, null);
});

await check('a failed build parks the session instead of snapshotting it', async () => {
  await writeFile(join(repoDir, 'broken.js'), 'let oops = ;' + String.fromCharCode(10));
  const before = await repo.head();
  const out = await snapshot({ compile: async () => ({ ok: false, code: 2, output: 'error CS1002: ; expected' }) });
  assert.equal(out.action, 'skip', JSON.stringify(out));
  assert.equal(out.reason, 'compile-failed');
  assert.equal(await repo.head(), before, 'a broken tree must not be committed');
  const entry = out.next.sessions[SESSION];
  assert.equal(entry.cooldownReason, 'compile-failed');
  assert.ok(entry.cooldownUntil > clock);
  assert.equal(entry.lastCompile.ok, false);
  assert.ok(String(out.compile?.output ?? '').includes('CS1002'));
  return entry.cooldownUntil - clock + 'ms';
});

await check('a build that passes lets the snapshot through', async () => {
  // The previous case parked the session on purpose; this one is about the gate.
  journal.sessions[SESSION].cooldownUntil = 0;
  journal.sessions[SESSION].cooldownReason = '';
  const out = await snapshot({ compile: async () => ({ ok: true, code: 0, ms: 5 }) });
  assert.equal(out.action, 'commit', JSON.stringify(out));
  assert.ok(out.subject.length > 0);
  assert.equal(out.next.sessions[SESSION].cooldownReason, '');
  assert.equal(out.next.sessions[SESSION].cooldownUntil, 0);
});

// ── summary ─────────────────────────────────────────────────────────────────

const failed = results.filter((row) => !row.ok);
for (const row of results) {
  if (row.ok) console.log(` ok  ${row.name}${row.detail ? ` — ${row.detail}` : ''}`);
  else console.log(` FAIL ${row.name} — ${row.detail}`);
}
if (failed.length > 0) {
  console.log(`\n${failed.length} of ${results.length} checks FAILED:`);
  for (const row of failed) console.log(`  - ${row.name}`);
  process.exitCode = 1;
} else {
  console.log(`\nall ${results.length} checks passed`);
}

await rm(repoDir, { recursive: true, force: true }).catch(() => {});
await rm(store, { recursive: true, force: true }).catch(() => {});

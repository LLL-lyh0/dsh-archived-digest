/**
 * Gates for the automatic git snapshots.
 *
 * Two halves. The first exercises the policy as functions: which tick commits,
 * which waits, which squashes, and what the message says. The second runs it
 * against a real `git init` in a temporary directory, because a policy that is
 * right in a fake and wrong against git is not right.
 *
 * Nothing here touches the real store: the record path and the daemon config are
 * redirected into a temporary directory before the modules are imported.
 */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, utimes, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const root = join(here, '..');
const load = (rel) => import(pathToFileURL(join(root, rel)).href);

const sandbox = await mkdtemp(join(tmpdir(), 'ad-auto-'));
process.env.DSH_ARCHIVED_DIGEST_AUTOCOMMIT = join(sandbox, 'autocommit.json');
process.env.DSH_ARCHIVED_DIGEST_SKILLS = join(sandbox, 'skills');
const daemonConfig = join(sandbox, 'daemon.json');
await writeFile(daemonConfig, JSON.stringify({
  projects: [
    {
      repoRoot: join(sandbox, 'repo-a'),
      name: 'RepoA',
      enabled: true,
      branchAllow: ['main'],
      settleGrace: '3m0s',
      writeQuietPeriod: '2m0s',
      squash: { maxIdleBeforeSquash: '2h15m0s', maxChainAge: '18h0m0s', maxSquashCommits: 8 },
    },
    { repoRoot: join(sandbox, 'repo-b'), name: 'RepoB', enabled: false },
  ],
}), 'utf8');
process.env.DSH_ARCHIVED_DIGEST_GIT_CONFIG = daemonConfig;

const policy = await load('lib/autocommit.js');
const { createGit, runGit } = await load('lib/git.js');

const results = [];
let failed = 0;
function check(name, body, detail = '') {
  const at = results.length + 1;
  const extra = detail ? ` — ${detail}` : '';
  try {
    const ok = body();
    if (ok === false) throw new Error('returned false');
    results.push({ name, ok: true });
    console.log(`  ok   ${at}. ${name}${extra}`);
  } catch (error) {
    failed += 1;
    results.push({ name, ok: false, error: String(error?.message ?? error) });
    console.log(` FAIL ${at}. ${name}${extra}`);
    console.log(`        ${String(error?.message ?? error).split(String.fromCharCode(10))[0]}`);
  }
}

console.log(String.fromCharCode(10) + 'policy');

check('a quiet repository waits for the maximum interval',
  () => policy.nextIntervalMinutes(0) === 60 && policy.nextIntervalMinutes(49) === 60,
  `0 lines -> ${policy.nextIntervalMinutes(0)}m`);

check('a busy repository is looked at far more often',
  () => policy.nextIntervalMinutes(300) === 10
    && policy.nextIntervalMinutes(120) < policy.nextIntervalMinutes(60)
    && policy.nextIntervalMinutes(60) <= policy.nextIntervalMinutes(20),
  `20->${policy.nextIntervalMinutes(20).toFixed(1)}m 60->${policy.nextIntervalMinutes(60).toFixed(1)}m 120->${policy.nextIntervalMinutes(120).toFixed(1)}m 300->${policy.nextIntervalMinutes(300)}m`);

check('the first measurement is taken as it is',
  () => policy.updateEma(0, 40) === 40 && policy.updateEma(40, 80, 0.8) === 48,
  `40 then 80 -> ${policy.updateEma(40, 80, 0.8)}`);

const base = {
  now: 1_000_000_000,
  project: policy.normalizeProject({ repoRoot: 'C:/r', name: 'r' }),
  state: { nextDueAt: 1_000_000_000 },
  head: 'abc1234',
  branch: 'main',
  operation: null,
  changes: { files: [{ path: 'Assets/Scripts/Ship.cs', inserted: 4, deleted: 1 }], inserted: 4, deleted: 1, total: 5, newestMtime: 0 },
  staged: [],
  enabled: true,
};

check('a merge in progress pauses the snapshot',
  () => policy.decideCommit({ ...base, operation: 'merge' }).reason === 'operation:merge',
  policy.decideCommit({ ...base, operation: 'merge' }).reason);

check('a branch outside the allow list pauses the snapshot',
  () => policy.decideCommit({ ...base, project: { ...base.project, branchAllow: ['release'] } }).reason === 'branch-not-allowed');

check('a user with staged files is not raced',
  () => policy.decideCommit({ ...base, staged: ['Assets/Scenes/Main.unity'] }).reason === 'staged-by-user');

check('a freshly written file is left alone until it settles',
  () => policy.decideCommit({ ...base, changes: { ...base.changes, newestMtime: base.now - 30_000 } }).reason === 'settling',
  policy.decideCommit({ ...base, changes: { ...base.changes, newestMtime: base.now - 30_000 } }).reason);

check('the first look only schedules the next one',
  () => {
    const decision = policy.decideCommit({ ...base, state: {} });
    return decision.commit === false
      && decision.reason === 'scheduled'
      && Math.round((decision.dueAt - base.now) / 60_000) === 60;
  },
  `due in ${Math.round((policy.decideCommit({ ...base, state: {} }).dueAt - base.now) / 60_000)}m`);

check('a due repository commits',
  () => policy.decideCommit({ ...base, state: { nextDueAt: base.now - 1 } }).commit === true);

check('a disabled switch never commits',
  () => policy.decideCommit({ ...base, state: { nextDueAt: 0 }, enabled: false }).reason === 'disabled');

check('an untouched repository has nothing to commit',
  () => policy.decideCommit({ ...base, changes: { files: [], inserted: 0, deleted: 0, total: 0, newestMtime: 0 } }).reason === 'no-changes');

console.log(String.fromCharCode(10) + 'message');

const sampleChanges = {
  files: [
    { path: 'Assets/Scripts/Ship.cs', inserted: 12, deleted: 3, untracked: false, binary: false },
    { path: 'Assets/Scripts/Enemy.cs', inserted: 40, deleted: 0, untracked: true, binary: false },
    { path: 'Assets/Scenes/Arena.unity', inserted: 2, deleted: 2, untracked: false, binary: false },
    { path: 'docs/notes.md', inserted: 5, deleted: 0, untracked: false, binary: false },
  ],
  inserted: 59,
  deleted: 5,
  total: 64,
  untracked: 1,
  binary: 0,
};
const draft = policy.draftMessage({ changes: sampleChanges, branch: 'main', now: Date.UTC(2026, 10, 28, 12, 0, 0), projectName: 'First' });

check('the subject is written from the change, not from the clock',
  () => {
    const subject = draft.split(String.fromCharCode(10))[0];
    return !/^\d{4}[-/年]/.test(subject)
      && !subject.includes('[autosave]')
      && /^(docs|test|chore|feat|refactor): /.test(subject)
      && subject.includes('Scripts');
  },
  draft.split(String.fromCharCode(10))[0]);

check('the timestamp is a trailer, not the headline',
  () => {
    const lines = draft.trimEnd().split(String.fromCharCode(10));
    return lines[lines.length - 1].startsWith('autosave: dsh-archived-digest · 2026-11-28T12:00:00.000Z');
  },
  draft.trimEnd().split(String.fromCharCode(10)).pop());

check('the message names the areas and the largest files',
  () => draft.includes('- Scripts: 2 个文件，+52/−3') && draft.includes('`Assets/Scripts/Enemy.cs` +40/−0'),
  draft.split(String.fromCharCode(10)).slice(2, 5).join(' | '));

check('a dated rewrite is refused and the draft survives',
  () => {
    const out = policy.composeMessage({ draft, refined: { subject: '2026-11-28 21:30 自动保存', bullets: ['x'] } });
    return out.usedRefined === false && out.reason === 'dated-subject' && out.subject === draft.split(String.fromCharCode(10))[0];
  });

check('a rewrite that fits replaces the subject and keeps the trailer',
  () => {
    const out = policy.composeMessage({ draft, refined: { subject: '修复：舰船移动时穿透护盾', bullets: ['把移动放到帧首', '- 护盾判定改用 sweep'] } });
    const lines = out.message.trimEnd().split(String.fromCharCode(10));
    return out.usedRefined === true
      && lines[0] === '修复：舰船移动时穿透护盾'
      && lines.filter((line) => line.startsWith('- ')).length === 2
      && lines[lines.length - 1].startsWith('autosave: dsh-archived-digest ·');
  });

check('an empty rewrite is refused',
  () => policy.composeMessage({ draft, refined: { subject: '   ' } }).reason === 'empty-subject');

console.log(String.fromCharCode(10) + 'chain');

const chainState = { lastAutoSha: 'aaa1111', lastAutoAt: 1_000_000_000, chainCount: 2, chainLines: 100 };

check('a chain only folds into itself',
  () => policy.decideSquash({ now: 1_000_000_000, state: chainState, head: 'bbb2222', headMessage: 'autosave: x', lines: 10 }).squash === false
    && policy.decideSquash({ now: 1_000_000_000, state: chainState, head: 'aaa1111', headMessage: 'autosave: x', lines: 10 }).squash === true);

check('a commit that is not ours is never folded into',
  () => policy.decideSquash({ now: 1_000_000_000, state: chainState, head: 'aaa1111', headMessage: '修复：用户自己的提交', lines: 10 }).reason === 'not-our-commit');

check('a chain that has grown too large starts over',
  () => policy.decideSquash({ now: 1_000_000_000, state: { ...chainState, chainLines: 395 }, head: 'aaa1111', headMessage: 'autosave: x', lines: 10 }).reason === 'chain-too-large');

check('an idle chain starts over',
  () => policy.decideSquash({ now: 1_000_000_000 + 120 * 60_000, state: chainState, head: 'aaa1111', headMessage: 'autosave: x', lines: 10 }).reason === 'idle-too-long');

check('folding keeps the earlier subjects',
  () => {
    const merged = policy.mergeIntoChain('chore: 更新 Scripts（+8/−2）' + String.fromCharCode(10) + String.fromCharCode(10) + 'autosave: x', 'feat: 更新 Enemy（+3/−0）' + String.fromCharCode(10) + String.fromCharCode(10) + 'autosave: y');
    return merged.includes('feat: 更新 Enemy（+3/−0）')
      && merged.includes('合并历史:')
      && merged.includes('- chore: 更新 Scripts（+8/−2）')
      && merged.indexOf('feat: 更新 Enemy') < merged.indexOf('合并历史:');
  });

console.log(String.fromCharCode(10) + 'a real repository');

const BREAK = String.fromCharCode(10);
const repo = join(sandbox, 'repo');
await mkdir(join(repo, 'Assets', 'Scripts'), { recursive: true });
await mkdir(join(repo, 'docs'), { recursive: true });
await writeFile(join(repo, 'Assets/Scripts/Ship.cs'), 'class Ship {}' + BREAK);
await runGit(repo, ['init', '-q']);
await runGit(repo, ['config', 'user.email', 'gate@example.com']);
await runGit(repo, ['config', 'user.name', 'gate']);
await runGit(repo, ['add', '-A']);
await runGit(repo, ['commit', '-q', '-m', 'chore: seed']);
const git = createGit(repo);
const project = policy.normalizeProject({ repoRoot: repo, name: 'repo' });
const T0 = Date.now();
const stale = new Date(T0 - 10 * 60_000);
const count = async () => (await runGit(repo, ['rev-list', '--count', 'HEAD'])).trim();
const dirty = async (contents) => {
  for (const [rel, text] of Object.entries(contents)) {
    await writeFile(join(repo, rel), text);
    await utimes(join(repo, rel), stale, stale);
  }
};

await dirty({
  'Assets/Scripts/Ship.cs': 'class Ship {' + BREAK + '  void Move() {}' + BREAK + '}' + BREAK,
  'Assets/Scripts/Enemy.cs': 'class Enemy {}' + BREAK,
  'docs/notes.md': '# notes' + BREAK,
});

let record = policy.emptyAutocommit();
const first = await policy.runAutocommitTick({ data: record, project, git, now: T0, enabled: true });
record = { ...record, state: { ...record.state, [project.repoRoot]: first.state } };
check('the first look at a real repository only schedules',
  () => first.action === 'skip' && first.reason === 'scheduled',
  first.reason);

const dryRun = await policy.runAutocommitTick({ data: record, project, git, now: T0 + 61 * 60_000, enabled: true, dryRun: true });
const countAfterDry = await count();
check('a dry run writes nothing to the repository',
  () => dryRun.action === 'dry-run' && countAfterDry === '1',
  `${dryRun.action}, ${countAfterDry} commit(s)`);

const second = await policy.runAutocommitTick({ data: record, project, git, now: T0 + 61 * 60_000, enabled: true });
record = { ...record, state: { ...record.state, [project.repoRoot]: second.state } };
const subjectOne = (await runGit(repo, ['log', '-1', '--format=%s'])).trim();
check('a due repository gets a message a human can read',
  () => second.action === 'commit'
    && /^(docs|test|chore|feat|refactor): /.test(subjectOne)
    && !/^\d{4}[-/年]/.test(subjectOne)
    && subjectOne.includes('Scripts'),
  subjectOne);

const statusAfter = (await runGit(repo, ['status', '--porcelain'])).trim();
const filesAfter = await runGit(repo, ['show', '--name-only', '--format=', 'HEAD']);
check('the snapshot carries the change, not just the message',
  () => statusAfter === '' && filesAfter.includes('Assets/Scripts/Enemy.cs'),
  statusAfter === '' ? 'clean tree' : statusAfter);

await dirty({ 'Assets/Scripts/Enemy.cs': 'class Enemy {' + BREAK + '  int hp;' + BREAK + '}' + BREAK });
const third = await policy.runAutocommitTick({ data: record, project, git, now: T0 + 61 * 60_000 + 62 * 60_000, enabled: true });
record = { ...record, state: { ...record.state, [project.repoRoot]: third.state } };
const squashed = (await runGit(repo, ['log', '-1', '--format=%B'])).trim();
const countAfterSquash = await count();
const statusAfterSquash = (await runGit(repo, ['status', '--porcelain'])).trim();
const squashedFiles = await runGit(repo, ['show', '--name-only', '--format=', 'HEAD']);
check('a second snapshot folds into the first instead of piling up',
  () => third.action === 'squash'
    && countAfterSquash === '2'
    && statusAfterSquash === ''
    && squashedFiles.includes('Assets/Scripts/Enemy.cs'),
  `${third.action}, ${countAfterSquash} commit(s), tree ${statusAfterSquash === '' ? 'clean' : statusAfterSquash}`);

check('folding keeps the earlier subject underneath',
  () => squashed.includes('合并历史:') && squashed.includes(subjectOne));

await writeFile(join(repo, 'Assets/Scripts/User.cs'), 'class UserEdit {}');
await utimes(join(repo, 'Assets/Scripts/User.cs'), stale, stale);
await runGit(repo, ['add', '-A']);
await runGit(repo, ['commit', '-q', '-m', '修复：用户自己的提交']);
await writeFile(join(repo, 'README.md'), 'readme' + BREAK);
await utimes(join(repo, 'README.md'), stale, stale);
const fourth = await policy.runAutocommitTick({ data: record, project, git, now: T0 + 61 * 60_000 + 62 * 60_000 + 61 * 60_000, enabled: true });
const afterUser = (await runGit(repo, ['log', '-1', '--format=%B'])).trim();
const countAfterUser = await count();
check('a user commit ends the chain instead of being rewritten',
  () => fourth.action === 'commit'
    && fourth.state.chainCount === 1
    && !afterUser.includes('合并历史')
    && afterUser.startsWith('docs:')
    && countAfterUser === '4',
  `${afterUser.split(BREAK)[0]} (${countAfterUser} commits)`);

console.log(BREAK + 'the record');

const recordPath = process.env.DSH_ARCHIVED_DIGEST_AUTOCOMMIT;
await policy.writeAutocommit(sandbox, { ...record, projects: [project] });
const reloaded = await policy.readAutocommit(sandbox);
check('the record survives a reload',
  () => reloaded.projects.length === 1
    && reloaded.projects[0].repoRoot === project.repoRoot
    && reloaded.state[project.repoRoot]?.lastAutoSha === record.state[project.repoRoot].lastAutoSha,
  `${reloaded.projects.length} project(s)`);

const { rm } = await import('node:fs/promises');
await rm(recordPath, { force: true });
const adopted = await policy.readAutocommit(sandbox);
const adoptedFirst = adopted.projects[0] ?? {};
check('the daemon config is adopted once, with its durations converted',
  () => adopted.migratedFrom === daemonConfig
    && adopted.projects.length === 2
    && (adoptedFirst.branchAllow ?? []).join(',') === 'main'
    && adoptedFirst.squash?.maxIdleBeforeSquashMinutes === 135
    && adoptedFirst.squash?.maxChainAgeMinutes === 1080
    && adoptedFirst.quiet?.settleSeconds === 180
    && adoptedFirst.quiet?.writeQuietSeconds === 120
    && adopted.projects[1]?.enabled === false,
  adopted.projects.map((row) => `${row.name}:${row.enabled}`).join(','));

const failedRows = results.filter((row) => !row.ok);
if (failedRows.length === 0) {
  console.log(BREAK + `all ${results.length} checks passed`);
} else {
  console.log(BREAK + `${failedRows.length} of ${results.length} checks FAILED:`);
  for (const row of failedRows) console.log(`  - ${row.name}: ${row.error}`);
  process.exitCode = 1;
}

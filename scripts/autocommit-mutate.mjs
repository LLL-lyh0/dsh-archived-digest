/**
 * Reverse verification for the session snapshot feature.
 *
 * Each entry breaks one promise and names the check that must notice. A mutation
 * that leaves the suite green is worse than no test at all: it certifies code
 * that does not do what the name says.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const defaultTarget = join(root, 'lib', 'autocommit.js');

const MUTATIONS = [
  {
    name: 'another session may fold into my chain',
    expect: 'another session never folds into this chain',
    from: "  if (sessionId !== '' && state.sessionId && state.sessionId !== sessionId) {",
    to: '  if (false) {',
  },
  {
    name: 'the trailer forgets which session wrote it',
    expect: 'the trailer names the session that wrote it',
    from: "  lines.push(`${MARKER_KEY}: dsh-archived-digest${sessionId ? ` · session ${sessionId}` : ''} · ${formatTimestamp(now)}`);",
    to: '  lines.push(`${MARKER_KEY}: dsh-archived-digest`);',
  },
  {
    name: 'a dated subject is accepted again',
    expect: 'a dated rewrite is refused',
    from: "  if (/^\\d{4}[-/年.]\\d{1,2}/.test(subject)) return refused('dated-subject');",
    to: "  if (false) return refused('dated-subject');",
  },
  {
    name: 'a fold rewrites the message but leaves the change behind',
    expect: 'a second snapshot folds into the first',
    from: '  await git.addAll();',
    to: '  void 0;',
  },
  {
    name: 'a file written a minute ago is snapped anyway',
    expect: 'a file written seconds ago postpones the pass',
    from: "  if (quietMs > 0 && newest > 0 && now - newest < quietMs) return { ...base, reason: 'settling' };",
    to: "  if (false) return { ...base, reason: 'settling' };",
  },
  {
    name: 'a repository with no commit waits forever',
    expect: 'a repository with no commit still takes the first snapshot',
    from: "    if (head === null) return { ...base, commit: true, reason: 'due', dueAt: now, lines };",
    to: "    if (false) return { ...base, commit: true, reason: 'due', dueAt: now, lines };",
  },
  {
    name: 'a user commit does not end the chain',
    expect: 'a user commit ends the chain and pushes the next snapshot out',
    from: '  if (entry.lastSeenSha && head !== entry.lastSeenSha && head !== entry.lastAutoSha) {',
    to: '  if (false) {',
  },
  {
    name: 'folding drops the earlier subject',
    expect: 'folding keeps the earlier subject underneath',
    from: "  const rows = ['合并历史:', `- ${oldSubject}`, ...prior].slice(0, 9);",
    to: "  const rows = ['合并历史:'];",
  },
  {
    name: 'a rehearsal commits anyway',
    expect: 'a dry run writes nothing',
    from: '  if (dryRun) {',
    to: '  if (false) {',
  },
  {
    name: 'files the user staged are taken',
    expect: 'files the user staged are theirs',
    from: "  if (Array.isArray(staged) && staged.length > 0) return { ...base, reason: 'staged-by-user' };",
    to: "  if (false) return { ...base, reason: 'staged-by-user' };",
  },
  {
    name: 'a cooldown never holds anything',
    expect: 'nothing to snapshot is a cooldown, not a retry loop',
    from: "  if (reason === '' || until === 0) return null;",
    to: '  if (true) return null;',
  },
  {
    name: 'a new edit stays behind an old no-change cooldown',
    expect: 'a new edit wakes a no-change cooldown at once',
    from: '    if (files > 0 || lines > 0) return null;',
    to: '    if (false) return null;',
  },
  {
    name: 'a quiet tree keeps cooling forever',
    expect: 'a tree that is still being written cools until it goes quiet',
    from: '    if (quietMs <= 0 || newest <= 0 || now - newest >= quietMs) return null;',
    to: '    if (false) return null;',
  },
  {
    name: 'a failing build is snapshotted anyway',
    expect: 'a failed build parks the session instead of snapshotting it',
    from: '    if (gate.ok !== true) {',
    to: '    if (false) {',
  },
  {
    name: 'the newest clock is ignored when deciding age',
    expect: 'the first due time is one interval away',
    from: '  const due = Number(state.nextDueAt) || 0;',
    to: '  const due = 1;',
  },
  {
    name: 'a session with no directory still becomes a card',
    expect: 'a session with no directory is not a project',
    from: "  if (cwd === '') return null;",
    to: '  if (false) return null;',
  },
  {
    name: 'an untitled session keeps the blank title',
    expect: 'an untitled session is labelled by its directory name',
    from: "    label: String(meta?.title ?? '').trim() || basename(cwd) || cwd,",
    to: "    label: String(meta?.title ?? ''),",
  },
  {
    name: 'the age of a card is taken from one clock only',
    expect: 'the newest of the three clocks is the one that counts',
    from: '  const lastUsed = Math.max('
      + String.fromCharCode(10) + '    Number(row?.mtimeMs) || 0,'
      + String.fromCharCode(10) + '    Number(meta?.lastPromptAt) || 0,'
      + String.fromCharCode(10) + '    Number(meta?.createdAt) || 0,'
      + String.fromCharCode(10) + '  );',
    to: '  const lastUsed = Number(meta?.createdAt) || 0;',
  },
  {
    name: 'a trailing separator leaves a doubled dash',
    expect: 'a workspace path has exactly one slug',
    from: ".replace(/-+$/, '')}--`;",
    to: '}--`;',
  },
  {
    name: 'the workspace tables are ignored',
    expect: 'a stale cache is not the only source of directories',
    file: 'lib/inventory.js',
    from: '  for (const row of Object.values(tables)) {',
    to: '  for (const row of []) {',
  },
];

const originals = new Map();
function originalOf(mutation) {
  const file = mutation.file ? join(root, mutation.file) : defaultTarget;
  if (!originals.has(file)) originals.set(file, readFileSync(file, 'utf8'));
  return { file, text: originals.get(file) };
}
const backup = `${defaultTarget}.bak-mutate`;
writeFileSync(backup, readFileSync(defaultTarget, 'utf8'), 'utf8');

function runSuite() {
  try {
    return execFileSync('node', [join(root, 'scripts', 'autocommit-test.mjs')], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    return `${error?.stdout ?? ''}${error?.stderr ?? ''}`;
  }
}

function summaryOf(output) {
  const at = output.indexOf('checks FAILED:');
  return at === -1 ? '' : output.slice(at);
}

let missed = 0;
for (const mutation of MUTATIONS) {
  const { file, text } = originalOf(mutation);
  const hits = text.split(mutation.from).length - 1;
  if (hits !== 1) {
    console.log(` MISS ${mutation.name} — anchor matched ${hits} times`);
    missed += 1;
    continue;
  }
  writeFileSync(file, text.split(mutation.from).join(mutation.to), 'utf8');
  let output = '';
  try {
    output = runSuite();
  } finally {
    writeFileSync(file, text, 'utf8');
  }
  const summary = summaryOf(output);
  if (summary.includes(mutation.expect)) {
    console.log(` RED  ${mutation.name} → ${mutation.expect}`);
  } else {
    console.log(` MISS ${mutation.name} — expected "${mutation.expect}" to fail`);
    missed += 1;
  }
}

if (existsSync(backup)) rmSync(backup, { force: true });
if (missed > 0) {
  console.log(`\n${missed} of ${MUTATIONS.length} mutations did not turn their check red`);
  process.exitCode = 1;
} else {
  console.log(`\nevery mutation turned its check red (${MUTATIONS.length})`);
}

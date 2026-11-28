import { readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const here = process.cwd();
const target = join(here, 'lib', 'autocommit.js');
const original = readFileSync(target, 'utf8');
const backup = target + '.bak';

/**
 * Each mutation is a claim about why one check exists. If removing the guard
 * still passes the suite, the check was decoration.
 */
const MUTATIONS = [
  {
    name: 'the subject goes back to being a timestamp',
    from: 'const subject = clip(`${prefix}: ${headline}（${stats}）`, MESSAGE_MAX);',
    to: 'const subject = clip(`2026-11-28 21:30 ${headline}`, MESSAGE_MAX);',
    expect: 'the subject is written from the change, not from the clock',
  },
  {
    name: 'the trailer is dropped',
    from: 'lines.push(`${MARKER_KEY}: dsh-archived-digest · ${formatTimestamp(now)}`);',
    to: "lines.push('');",
    expect: 'the timestamp is a trailer, not the headline',
  },
  {
    name: 'the message stops naming the files',
    from: '  if (top.length > 0) {',
    to: '  if (false) {',
    expect: 'the message names the areas and the largest files',
  },
  {
    name: 'a dated rewrite is allowed through',
    from: '.test(subject)) {',
    to: '.test(subject) && false) {',
    expect: 'a dated rewrite is refused and the draft survives',
  },
  {
    name: 'a chain folds commits that are not its own',
    from: "  if (head !== state.lastAutoSha) return { squash: false, reason: 'user-commit-since' };",
    to: '  if (false) return { squash: false, reason: \'user-commit-since\' };',
    expect: 'a chain only folds into itself',
  },
  {
    name: 'a foreign commit is rewritten',
    from: "  if (!isOurCommit(headMessage)) return { squash: false, reason: 'not-our-commit' };",
    to: '  if (false) return { squash: false, reason: \'not-our-commit\' };',
    expect: 'a commit that is not ours is never folded into',
  },
  {
    name: 'an idle chain keeps folding',
    from: "  if (since > policy.maxIdleBeforeSquashMinutes * 60_000) return { squash: false, reason: 'idle-too-long' };",
    to: '  if (false) return { squash: false, reason: \'idle-too-long\' };',
    expect: 'an idle chain starts over',
  },
  {
    name: 'a fold rewrites the message but leaves the change behind',
    from: '    await git.addAll();\n    message = mergeIntoChain(headMessage, composed.message);',
    to: '    message = mergeIntoChain(headMessage, composed.message);',
    expect: 'a second snapshot folds into the first instead of piling up',
  },
  {
    name: 'a rehearsal commits anyway',
    from: '  if (dryRun) {',
    to: '  if (false) {',
    expect: 'a dry run writes nothing to the repository',
  },
  {
    name: 'go durations are read as zero',
    from: '  return Math.round(hours * 60 + minutes + seconds / 60);',
    to: '  return fallback;',
    expect: 'the daemon config is adopted once, with its durations converted',
  },
];

let failures = 0;
try {
  for (const mutation of MUTATIONS) {
    const hits = original.split(mutation.from).length - 1;
    if (hits !== 1) {
      console.log(`MISS ${mutation.name} — anchor matched ${hits} times`);
      failures += 1;
      continue;
    }
    writeFileSync(backup, original);
    writeFileSync(target, original.replace(mutation.from, mutation.to));
    let output = '';
    try {
      output = execFileSync(process.execPath, ['scripts/autocommit-test.mjs'], { cwd: here, encoding: 'utf8' });
    } catch (error) {
      output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
    }
    writeFileSync(target, original);
    const at = output.indexOf('checks FAILED:');
    const summary = at >= 0 ? output.slice(at) : '';
    if (summary.includes(mutation.expect)) {
      console.log(`RED  ${mutation.name} → ${mutation.expect}`);
    } else {
      console.log(`GREEN ${mutation.name} — ${mutation.expect} did not notice`);
      failures += 1;
    }
  }
} finally {
  writeFileSync(target, original);
  if (existsSync(backup)) rmSync(backup, { force: true });
}
if (failures > 0) {
  console.log(`\n${failures} mutation(s) did not bite`);
  process.exitCode = 1;
} else {
  console.log('\nevery mutation turned its check red');
}

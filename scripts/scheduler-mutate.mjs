// Reverse verification for the drain policy in index.js: each mutation must turn
// exactly one named check red in scripts/hosttest.mjs.
//
// Background: 175 live sessions were queued at 2 per pass, one pass per 30
// minutes — 44 hours of catch-up for work that was already overdue. The policy
// now widens the batch and drops the wait while a backlog exists, and these
// mutations prove the checks notice when it stops doing either.
import { readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const here = 'D:/DeepSeekHarness/dsh-archived-digest';
const target = join(here, 'index.js');
const original = readFileSync(target, 'utf8');

const cases = [
  {
    name: 'a long queue never widens the batch',
    from: '  const drain = backlog >= drainMinBacklog;',
    to: '  const drain = false;',
    expect: 'a long queue widens the batch and keeps pulling',
  },
  {
    name: 'the batch is capped at the configured size',
    from: '  const archive = pending >= drainMinBacklog ? Math.max(autoMaxPerRun, 8) : autoMaxPerRun;',
    to: '  const archive = autoMaxPerRun;',
    expect: 'a long queue widens the batch and keeps pulling',
  },
  {
    name: 'live sessions stay at the configured size',
    from: '  const live = livePending >= drainMinBacklog ? Math.max(liveMaxPerRun, 8) : liveMaxPerRun;',
    to: '  const live = liveMaxPerRun;',
    expect: 'a long queue widens the batch and keeps pulling',
  },
  {
    name: 'a batch never asks for the next one',
    from: '  return { backlog, drain, archive, live, again: remaining >= drainMinBacklog };',
    to: '  return { backlog, drain, archive, live, again: false };',
    expect: 'a long queue widens the batch and keeps pulling',
  },
  {
    name: 'the drain threshold is off by a session',
    from: '  const drain = backlog >= drainMinBacklog;',
    to: '  const drain = backlog > drainMinBacklog;',
    expect: 'the drain threshold is the one the constant promises',
  },
  {
    name: 'the configured batch is shrunk to drain faster',
    from: '  const archive = pending >= drainMinBacklog ? Math.max(autoMaxPerRun, 8) : autoMaxPerRun;',
    to: '  const archive = pending >= drainMinBacklog ? Math.max(autoMaxPerRun, 8) : 1;',
    expect: 'a short queue keeps the configured batch',
  },
  {
    name: 'the interval gate ignores the backlog',
    from: '      if (!backlogPlan.drain && lastRunAt !== 0 && Date.now() - lastRunAt < every) return;',
    to: '      if (lastRunAt !== 0 && Date.now() - lastRunAt < every) return;',
    expect: 'the wait is skipped while there is a backlog',
  },
  {
    name: 'a drained batch still waits for the next interval',
    from: '      if (backlogPlan.again) lastRunAt = 0;',
    to: '      if (false) lastRunAt = 0;',
    expect: 'a finished batch that still has work re-arms the timer immediately',
  },
];

let missed = 0;
for (const item of cases) {
  const count = original.split(item.from).length - 1;
  if (count !== 1) {
    console.log(`MISS ${item.name} — anchor matched ${count} times`);
    missed += 1;
    continue;
  }
  copyFileSync(target, `${target}.bak`);
  writeFileSync(target, original.replace(item.from, item.to), 'utf8');
  let output = '';
  try {
    output = execFileSync('node', [join(here, 'scripts', 'hosttest.mjs')], { encoding: 'utf8' });
  } catch (error) {
    output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
  } finally {
    copyFileSync(`${target}.bak`, target);
    rmSync(`${target}.bak`, { force: true });
  }
  const red = output.replace(/\s+/g, ' ').includes(`FAIL ${item.expect}`);
  console.log(`${red ? 'RED ' : 'MISS'} ${item.name} — expected ${item.expect}`);
  if (!red) missed += 1;
}

console.log(missed === 0 ? 'every mutation turned its check red' : `${missed} mutation(s) did not bite`);
process.exitCode = missed === 0 ? 0 : 1;

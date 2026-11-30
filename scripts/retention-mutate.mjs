/**
 * Reverse-verify the retention ladder: each mutation must turn exactly one
 * named check red.
 *
 * A green suite proves the tests ran, not that they would notice a change. These
 * mutations are the changes somebody would plausibly make later — dropping the
 * pinned guard, treating "archived" as "forgettable", packing before digesting.
 */

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const TARGETS = {
  retention: 'lib/retention.js',
  inventory: 'lib/inventory.js',
  pack: 'lib/session-pack.js',
};

const cases = [
  {
    file: 'retention',
    name: 'an idle session is archived no matter how recently it was used',
    from: 'if (idleMs >= rules.archiveDays * DAY) {',
    to: 'if (false) {',
    expect: 'eight idle days leave the active list',
  },
  {
    file: 'retention',
    name: 'pinned sessions are judged like any other',
    from: 'if (session?.pinned === true) {',
    to: 'if (false) {',
    expect: 'a pinned session is never touched',
  },
  {
    file: 'retention',
    name: 'a session written a minute ago is packed away',
    from: 'if (idleMs < quietMs) {',
    to: 'if (false) {',
    expect: 'a session written seconds ago is not judged',
  },
  {
    file: 'retention',
    name: 'the oldest clock wins instead of the newest',
    from: '(value > best ? value : best)',
    to: '(value < best ? value : best)',
    expect: 'the newest of the three clocks wins',
  },
  {
    file: 'retention',
    name: 'archiving and digesting happen at the same instant',
    from: 'const archivedLongEnough = archivedSince > 0 && sinceArchiveMs >= rules.digestAfterArchiveDays * DAY;',
    to: 'const archivedLongEnough = archivedSince > 0;',
    expect: 'an archived session waits its three days before digesting',
  },
  {
    file: 'retention',
    name: 'memory is skipped and the session is packed anyway',
    from: 'if (session?.digestedAt == null) {',
    to: 'if (false) {',
    expect: 'an archived session becomes memory after three days',
  },
  {
    file: 'retention',
    name: 'a digested session is packed immediately',
    from: 'if (archivedSince > 0 && sinceArchiveMs >= rules.packAfterArchiveDays * DAY) {',
    to: 'if (archivedSince > 0) {',
    expect: 'a digested session packed too early waits',
  },
  {
    file: 'retention',
    name: 'an already packed session walks the ladder again',
    from: 'if (packedAt[id]) {',
    to: 'if (false) {',
    expect: 'a packed session is off the ladder',
  },
  {
    file: 'pack',
    name: 'entries are trusted instead of being checked for traversal',
    from: 'return parts.every((part) => part !== \'\' && part !== \'.\' && part !== \'..\');',
    to: 'return true;',
    expect: 'an archive with an escaping entry is not written at all',
  },
  {
    file: 'inventory',
    name: 'the archived list is rewritten without a backup',
    from: 'writeFileSync(backup, JSON.stringify(data));',
    to: 'void 0;',
    expect: 'archiving adds nothing twice and keeps the backup',
  },
  {
    file: 'inventory',
    name: 'restoring keeps the id in the archived list',
    from: 'if (set.delete(id)) removed.push(id);',
    to: 'void 0;',
    expect: 'restoring removes an id and says so',
  },
  {
    file: 'retention',
    name: 'a redirected store may pack anyway',
    from: "return resolve(storeRoot) === resolve(join(dshHome, 'archived-digest'));",
    to: 'return true;',
    expect: 'a redirected store is not allowed to pack',
  },
  {
    file: 'retention',
    name: 'the plugin cannot pack in its own store either',
    from: "return resolve(storeRoot) === resolve(join(dshHome, 'archived-digest'));",
    to: 'return false;',
    expect: "the plugin's own store is allowed to pack",
  },
];

function runSuite() {
  try {
    return execFileSync('node', ['scripts/retention-test.mjs'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    return `${error.stdout ?? ''}${error.stderr ?? ''}`;
  }
}

function failureSection(output) {
  const at = output.indexOf('checks FAILED:');
  return at === -1 ? '' : output.slice(at);
}

let red = 0;
const misses = [];
for (const item of cases) {
  const file = TARGETS[item.file];
  const original = fs.readFileSync(file, 'utf8');
  const hits = original.split(item.from).length - 1;
  if (hits !== 1) {
    misses.push(`${item.name}: anchor matched ${hits} times`);
    console.log(` MISS  ${item.name} — anchor matched ${hits} times`);
    continue;
  }
  fs.writeFileSync(`${file}.bak`, original);
  try {
    fs.writeFileSync(file, original.replace(item.from, item.to));
    const output = runSuite();
    const section = failureSection(output);
    if (section.includes(item.expect)) {
      red += 1;
      console.log(`  red  ${item.name} → ${item.expect}`);
    } else {
      misses.push(`${item.name}: ${item.expect} stayed green`);
      console.log(` MISS  ${item.name} — ${item.expect} stayed green`);
    }
  } finally {
    fs.writeFileSync(file, original);
    fs.rmSync(`${file}.bak`, { force: true });
  }
}

if (misses.length > 0) {
  console.log(`\n${misses.length} of ${cases.length} mutations did not bite:`);
  for (const miss of misses) console.log(`  - ${miss}`);
  process.exitCode = 1;
} else {
  console.log(`\nevery mutation turned its check red (${red})`);
}

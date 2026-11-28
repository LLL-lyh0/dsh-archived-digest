/**
 * Reverse-verify `scripts/curatetest.mjs`.
 *
 * Every entry breaks one rule the curation pass relies on and names the check that
 * has to notice. A mutation that leaves the suite green means the check is decoration.
 *
 * Anchors are counted before they are replaced: a string that appears twice gets
 * rewritten in one place only, which turns the mutation into a no-op and reports a
 * false MISS.
 */
import { readFileSync, writeFileSync, copyFileSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const here = 'D:/DeepSeekHarness/dsh-archived-digest';
const curate = join(here, 'lib', 'skill-curate.js');
const selfcheck = join(here, 'lib', 'selfcheck.js');

const cases = [
  {
    name: 'evidence of use stops protecting a skill',
    file: curate,
    from: '  if (Number(loads) > 0) return false;',
    to: '  if (false) return false;',
    expect: 'the same retelling is kept once somebody loaded it',
  },
  {
    name: 'the description is matched too',
    file: curate,
    from: "const textOf = (entry) => `${entry.slug ?? entry.name ?? ''} ${entry.title ?? ''}`;",
    to: "const textOf = (entry) => `${entry.slug ?? entry.name ?? ''} ${entry.title ?? ''} ${entry.description ?? ''}`;",
    expect: 'a DSH plugin-engineering skill is never retired, loaded or not',
  },
  {
    name: 'retirement is reported without a reason',
    file: curate,
    from: "        retire.push({ slug: entry.slug, reason: 'delegation-meta' });",
    to: '        retire.push({ slug: entry.slug });',
    expect: 'retirement is reported with a reason',
  },
  {
    name: 'the survivor is the wordiest skill again',
    file: curate,
    from: '      const d = total.get(b) - total.get(a);',
    to: '      const d = 0;',
    expect: 'the survivor is the topical centre, not the longest skill',
  },
  {
    name: 'shared vocabulary merges on wording alone',
    file: curate,
    from: '      if (coverage < PROCEDURE_FLOOR && score < STRONG_SCORE) continue;',
    to: '      if (false) continue;',
    expect: 'shared vocabulary without shared steps is not merged',
  },
  {
    name: 'the procedure floor drifts above what the matcher reaches',
    file: curate,
    from: 'export const PROCEDURE_FLOOR = 0.35;',
    to: 'export const PROCEDURE_FLOOR = 0.82;',
    expect: 'the floors are calibrated below what the matcher can actually reach',
  },
  {
    name: 'a doomed skill is still clustered',
    file: curate,
    from: "    entries: Object.fromEntries(Object.entries(skillIndex?.entries ?? {}).filter(([slug]) => !retired.has(slug))),",
    to: '    entries: Object.fromEntries(Object.entries(skillIndex?.entries ?? {})),',
    expect: 'retirement happens before the fold, so a doomed skill is not the keeper',
  },
  {
    name: 'applying deletes instead of archiving',
    file: curate,
    from: '    const result = await removeSkill(storeRoot, row.slug);',
    to: '    const result = await removeSkill(storeRoot, row.slug, { purge: true });',
    expect: 'applying archives the retired skill instead of deleting it',
  },
  {
    name: 'the fold keeps the name and drops the lesson',
    file: selfcheck,
    from: "      pitfalls: [...(keepEntry.pitfalls ?? []), ...dropEntries.flatMap((entry) => entry.pitfalls ?? [])],",
    to: '      pitfalls: [...(keepEntry.pitfalls ?? [])],',
    expect: 'the fold carries the merged lesson, not just the name',
  },
  {
    name: 'a delegation retelling is published anyway',
    file: curate,
    from: '  return !DELEGATION_META.test(name);',
    to: '  return true;',
    expect: 'a delegation retelling is not published at all',
  },
  {
    name: 'the publish filter reads the title and over-reaches',
    file: curate,
    from: "  const name = String(skill?.name ?? skill?.slug ?? '')",
    to: "  const name = String(skill?.name ?? '') + String(skill?.title ?? '')",
    expect: 'a real engineering lesson is published even when it mentions the bridge',
  },
];

const untouched = new Map();
const originals = new Map();
for (const file of new Set(cases.map((item) => item.file))) {
  originals.set(file, readFileSync(file, 'utf8'));
}

let failures = 0;
for (const item of cases) {
  const original = originals.get(item.file);
  const count = original.split(item.from).length - 1;
  if (count !== 1) {
    console.log(`MISS ${item.name} — anchor matched ${count} times`);
    failures += 1;
    continue;
  }
  const backup = `${item.file}.bak`;
  if (!untouched.has(item.file)) untouched.set(item.file, true);
  copyFileSync(item.file, backup);
  writeFileSync(item.file, original.replace(item.from, item.to), 'utf8');
  let output = '';
  try {
    output = execFileSync('node', [join(here, 'scripts', 'curatetest.mjs')], { encoding: 'utf8' });
  } catch (error) {
    output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
  } finally {
    copyFileSync(backup, item.file);
    rmSync(backup, { force: true });
  }
  const red = output.includes(`FAIL ${item.expect}`);
  console.log(`${red ? 'RED ' : 'MISS'} ${item.name} — expected ${item.expect}`);
  if (!red) failures += 1;
}

for (const file of originals.keys()) {
  if (existsSync(`${file}.bak`)) rmSync(`${file}.bak`, { force: true });
}

process.exitCode = failures === 0 ? 0 : 1;
console.log(failures === 0 ? 'every mutation turned its check red' : `${failures} mutation(s) did not bite`);

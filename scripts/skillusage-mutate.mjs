/**
 * Mutation check for the catalogue-quota assertions.
 *
 * Two of these are the reason the suite exists. `the marker guard is dropped` turns
 * a withdrawal into a deletion of somebody else's skill, and `the store copy is
 * deleted with the mirror` loses the lesson while leaving the agent with nothing.
 * Both are silent — no error, just a directory that is gone.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

const mutations = [
  {
    file: 'lib/skill-usage.js',
    name: 'load evidence is ignored',
    pairs: [['const wanted = rows.filter((row) => row.pinned || row.loads > 0 || row.fresh);',
      'const wanted = rows.filter((row) => row.pinned || row.fresh);']],
    expect: 'a skill loaded once is kept no matter how old it is',
  },
  {
    file: 'lib/skill-usage.js',
    name: 'the grace window is ignored',
    pairs: [['const wanted = rows.filter((row) => row.pinned || row.loads > 0 || row.fresh);',
      'const wanted = rows.filter((row) => row.pinned || row.loads > 0);']],
    expect: 'a skill inside the short grace window is kept with zero loads',
  },
  {
    file: 'lib/skill-usage.js',
    name: 'the old 30-day freshness exemption is back',
    pairs: [['  const graceMs = Math.max(0, graceDays) * 24 * 60 * 60 * 1000;',
      '  const graceMs = 30 * 24 * 60 * 60 * 1000;']],
    expect: 'past the grace window, only load evidence keeps a skill visible',
  },
  {
    file: 'lib/skill-usage.js',
    name: 'entries this plugin did not publish are trimmed too',
    pairs: [['    if (!entry.mirror) continue;\n', '']],
    expect: 'a skill outside the mirror is never withdrawn',
  },
  {
    file: 'lib/skill-usage.js',
    name: 'the cap ranks by name instead of by evidence of use',
    pairs: [['  wanted.sort((a, b) => {\n    if (b.loads !== a.loads) return b.loads - a.loads;\n    if (b.loadedAt !== a.loadedAt) return b.loadedAt - a.loadedAt;\n    if (b.created !== a.created) return b.created - a.created;\n    return a.slug.localeCompare(b.slug);\n  });',
      '  wanted.sort((a, b) => a.slug.localeCompare(b.slug));']],
    expect: 'the cap keeps the most loaded, not the first alphabetically',
  },
  {
    file: 'lib/skill-usage.js',
    name: 'a pin no longer protects its row',
    pairs: [['  const keep = keepWithin(wanted, max);', '  const keep = wanted.slice(0, Math.max(0, max));']],
    expect: 'a pinned skill survives even past the cap',
  },
  {
    file: 'lib/skill-usage.js',
    name: 'the first load stamp is overwritten on every load',
    pairs: [['      firstLoadedAt: existing.firstLoadedAt ?? stamp,', '      firstLoadedAt: stamp,']],
    expect: 'a load is counted and the first-load stamp is preserved',
  },
  {
    file: 'lib/skill-usage.js',
    name: 'an empty name is counted',
    pairs: [["  if (key === '') return null;\n", '']],
    expect: 'an empty name is not counted',
  },
  {
    file: 'lib/memory-store.js',
    name: 'the marker guard is dropped',
    // The guard text appears twice (write path and withdraw path), so the anchor
    // has to include the refusal that only the withdraw path returns — otherwise
    // the replace hits the write path and the mutation silently does nothing.
    pairs: [["    if (existing !== null && !existing.includes(MIRROR_MARKER)) {\n      return { ok: false, slug, error: 'MIRROR_OCCUPIED' };",
      "    if (false) {\n      return { ok: false, slug, error: 'MIRROR_OCCUPIED' };"]],
    expect: 'withdrawing refuses a hand-written skill',
  },
  {
    file: 'lib/memory-store.js',
    name: 'the store copy is deleted along with the mirror',
    pairs: [['    await fs.rm(target, { recursive: true, force: true });\n    if (entry) {',
      '    await fs.rm(target, { recursive: true, force: true });\n    await fs.rm(path.join(p.skills, slug), { recursive: true, force: true });\n    if (entry) {']],
    expect: 'withdrawing removes the mirror but keeps the store copy',
  },
  {
    file: 'lib/memory-store.js',
    name: 'withdrawing claims to have removed something every time',
    pairs: [['      return { ok: true, slug, removed: false, error: null };',
      '      return { ok: true, slug, removed: true, error: null };']],
    expect: 'withdrawing is idempotent',
  },
  {
    file: 'lib/memory-store.js',
    name: 'the restored file loses its marker',
    pairs: [['  const mirror = await mirrorSkill(slug, entry);',
      "  const mirror = await mirrorSkill(slug, entry);\n  if (mirror.path) await fs.writeFile(mirror.path, '---\\nname: x\\n---\\nbody\\n');"]],
    expect: 'a withdrawn skill can be put back',
  },
];

let missed = 0;
for (const mutation of mutations) {
  const original = await readFile(mutation.file, 'utf8');
  let mutated = original;
  let applied = true;
  for (const [from, to] of mutation.pairs) {
    if (!mutated.includes(from)) {
      applied = false;
      break;
    }
    mutated = mutated.replace(from, to);
  }
  if (!applied) {
    missed += 1;
    console.log(`SKIP  ${mutation.name} — anchor not found`);
    continue;
  }
  await writeFile(mutation.file, mutated);
  let output = '';
  try {
    output = execFileSync('node', ['scripts/skillusage.mjs'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    output = String(error.stdout ?? '') + String(error.stderr ?? '');
  } finally {
    await writeFile(mutation.file, original);
  }
  const red = output.includes(`FAIL ${mutation.expect}`);
  if (!red) missed += 1;
  console.log(`${red ? 'RED  ' : 'MISS '} ${mutation.name} -> "${mutation.expect}"`);
}

console.log(missed === 0 ? '\nevery mutation turned its check red' : `\n${missed} mutation(s) did not bite`);
process.exitCode = missed === 0 ? 0 : 1;

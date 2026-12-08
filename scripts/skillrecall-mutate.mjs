/**
 * Mutation check for the skill-recall assertions.
 *
 * Every failure mode here is silent: a ranker that stops honouring the floor, a
 * merge that lets the store overwrite the registry, or a gate that stops firing
 * simply injects more text on every turn, and no log says so. Each assertion
 * therefore has to be shown to be able to fail.
 *
 * Byte-level backup with try/finally; never `git checkout`.
 *
 * Usage: node scripts/skillrecall-mutate.mjs
 */
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const TARGET = 'lib/skill-recall.js';

const mutations = [
  {
    name: 'the floor stops filtering',
    pairs: [['    if (!(score >= floor)) continue;', '    if (false) continue;']],
    expect: 'the floor is applied, not merely used for sorting',
  },
  {
    name: 'the cap stops applying',
    pairs: [['  return rows.slice(0, Math.max(0, max));', '  return rows;']],
    expect: 'the cap is respected',
  },
  {
    name: 'the length gate accepts everything',
    pairs: [['  return String(query ?? \'\').trim().length >= minChars;', '  return true;']],
    expect: 'a two-character prompt is not a topic',
  },
  {
    name: 'the length gate rejects everything',
    pairs: [['  return String(query ?? \'\').trim().length >= minChars;', '  return false;']],
    expect: 'a query at the floor length is accepted',
  },
  {
    name: 'filler is no longer stripped',
    pairs: [['  for (const word of FILLER_BY_LENGTH) out = out.split(word).join(\' \');', '']],
    expect: 'spoken filler is removed from the scoring key',
  },
  {
    name: 'an all-filler query strips to empty',
    pairs: [['  return out === \'\' ? String(query ?? \'\').trim() : out;', '  return out;']],
    expect: 'a query that is nothing but filler falls back to the original',
  },
  {
    name: 'the store wins a name the registry also has',
    pairs: [['    if (name === \'\' || byName.has(name)) continue;', '    if (name === \'\') continue;']],
    expect: 'a name in both keeps the registry copy',
  },
  {
    name: 'store-only rows are marked as registry',
    pairs: [["      source: 'store',", "      source: 'registry',"]],
    expect: 'store-only entries are marked as store so the caller knows where to load them',
  },
  {
    name: 'ties sort by nothing',
    pairs: [['  rows.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));', '  rows.sort((a, b) => b.score - a.score);']],
    expect: 'ranking is deterministic for equal scores',
  },
  {
    name: 'a candidate with no text is still scored',
    pairs: [['    if (text.trim() === \'\') continue;', '']],
    expect: 'a candidate with no description is skipped',
  },
  {
    name: 'the rendered line hides which source it came from',
    pairs: [["    const where = row.source === 'store' ? ' (库内存档)' : '';", "    const where = '';"]],
    expect: 'store-only rows are labelled in the rendered line',
  },
  {
    name: 'descriptions are never clipped',
    pairs: [['    const clipped = description.length > descriptionChars', '    const clipped = false']],
    expect: 'a long description is clipped',
  },
  {
    name: 'the ranker goes back to the bigram metric',
    pairs: [['    const score = skillScore(needle, text);', '    const score = relevanceOf(needle, text);']],
    expect: 'an unspaced Chinese request is scored on characters, not bigrams',
  },
];

const original = await readFile(path.join(root, TARGET));
const originalText = original.toString('utf8');

let missed = 0;
let anchorMissing = 0;
for (const mutation of mutations) {
  let mutated = originalText;
  let applied = true;
  for (const [from, to] of mutation.pairs) {
    if (!mutated.includes(from)) { applied = false; break; }
    mutated = mutated.replace(from, to);
  }
  if (!applied) {
    anchorMissing += 1;
    console.log(`ANCHOR ${mutation.name} — anchor not found`);
    continue;
  }
  await writeFile(path.join(root, TARGET), mutated);
  let output = '';
  try {
    output = execFileSync('node', ['scripts/skillrecall.mjs'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    output = String(error.stdout ?? '') + String(error.stderr ?? '');
  } finally {
    await writeFile(path.join(root, TARGET), original);
  }
  const red = output.includes(`FAIL ${mutation.expect}`) || /SyntaxError/.test(output);
  if (!red) missed += 1;
  console.log(`${red ? 'RED  ' : 'MISS '} ${mutation.name} -> "${mutation.expect}"`);
}

const after = await readFile(path.join(root, TARGET));
const restored = Buffer.compare(original, after) === 0;
console.log(`\nrestored_byte_identical=${restored}`);
if (!restored) process.exitCode = 2;
else if (missed === 0 && anchorMissing === 0) console.log('every mutation turned its check red');
else console.log(`${missed} mutation(s) did not bite, ${anchorMissing} anchor(s) missing`);
if (missed > 0 || anchorMissing > 0) process.exitCode = 1;

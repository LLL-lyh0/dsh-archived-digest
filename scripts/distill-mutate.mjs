/**
 * Mutation check for the catalogue-context assertions.
 *
 * The one that matters most is `block after transcript`: putting the hint after the
 * transcript is a no-op once the transcript is truncated, and a test that only
 * checks "the header exists somewhere" would not notice.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

const header = "    parts.push('', 'Skills already in the catalogue (nearest matches first; reuse a name verbatim if it is the same lesson):', ...source.existingSkills);\n";

const mutations = [
  {
    name: 'the catalogue block is dropped',
    pairs: [[header, '']],
    expect: 'the prompt carries the catalogue block',
  },
  {
    name: 'the block is moved after the transcript',
    pairs: [
      [header, ''],
      ["  parts.push(clip(body, maxChars));\n  return parts.join('\\n');",
        "  parts.push(clip(body, maxChars));\n  if (Array.isArray(source.existingSkills) && source.existingSkills.length > 0) parts.push('Skills already in the catalogue:', ...source.existingSkills);\n  return parts.join('\\n');"],
    ],
    expect: 'the catalogue survives transcript truncation',
  },
  {
    name: 'every skill is offered regardless of overlap',
    pairs: [['    if (score > 0) scored.push({ slug, description, score });', '    scored.push({ slug, description, score });']],
    expect: 'an unrelated skill is not offered',
  },
  {
    name: 'the ranking is not applied',
    pairs: [['  scored.sort((a, b) => b.score - a.score);\n', '']],
    expect: 'the nearest existing skill is offered to the distiller',
  },
  {
    name: 'the entry cap is ignored',
    pairs: [['  for (const item of scored.slice(0, max)) {', '  for (const item of scored) {']],
    expect: 'the offer respects the entry cap',
  },
  {
    name: 'the character budget is ignored',
    pairs: [["    if (used + line.length + 1 > maxChars) break;\n", '']],
    expect: 'the offer respects the character budget',
  },
  {
    name: 'the reuse rule is dropped from the system prompt',
    pairs: [['- If a lesson below is already in the catalogue, reuse that exact "name" instead of\n  coining a near-synonym.', '']],
    expect: 'the rules tell the model to reuse an existing name',
  },
];

let missed = 0;
for (const mutation of mutations) {
  const original = await readFile('lib/distill.js', 'utf8');
  let mutated = original;
  let applied = true;
  for (const [from, to] of mutation.pairs) {
    if (!mutated.includes(from)) { applied = false; break; }
    mutated = mutated.replace(from, to);
  }
  if (!applied) {
    missed += 1;
    console.log(`SKIP  ${mutation.name} — anchor not found`);
    continue;
  }
  await writeFile('lib/distill.js', mutated);
  let output = '';
  try {
    output = execFileSync('node', ['scripts/distilltest.mjs'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    output = String(error.stdout ?? '') + String(error.stderr ?? '');
  } finally {
    await writeFile('lib/distill.js', original);
  }
  const red = output.includes(`FAIL ${mutation.expect}`);
  if (!red) missed += 1;
  console.log(`${red ? 'RED  ' : 'MISS '} ${mutation.name} -> "${mutation.expect}"`);
}

console.log(missed === 0 ? '\nevery mutation turned its check red' : `\n${missed} mutation(s) did not bite`);
process.exitCode = missed === 0 ? 0 : 1;

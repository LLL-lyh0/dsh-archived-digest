/**
 * Mutation check for the skill-catalog suppression assertions.
 *
 * A suppression that quietly stops suppressing costs 16,001 characters per turn
 * and is invisible in every log, so each assertion below has to be shown to be
 * able to fail. Byte-level backup with try/finally, never `git checkout`.
 *
 * Usage: node scripts/catalog-suppress-mutate.mjs
 */
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');

const mutations = [
  {
    file: 'index.js',
    name: 'the option defaults to off',
    pairs: [["  return settings?.suppressSkillCatalog !== false;", "  return settings?.suppressSkillCatalog === true;"]],
    expect: 'a missing key suppresses, so older settings files inherit the default',
  },
  {
    file: 'index.js',
    name: 'an explicit false no longer opts out',
    pairs: [["  return settings?.suppressSkillCatalog !== false;", '  return true;']],
    expect: 'an explicit false opts out of suppression',
  },
  {
    file: 'index.js',
    name: 'the filter stops matching the catalog kind',
    pairs: [["  return messages.filter((message) => message?.source?.kind !== 'skill-catalog');", '  return messages;']],
    expect: 'the catalog message is the only thing removed',
  },
  {
    file: 'index.js',
    name: 'the filter removes everything but the catalog',
    pairs: [["  return messages.filter((message) => message?.source?.kind !== 'skill-catalog');", "  return messages.filter((message) => message?.source?.kind === 'skill-catalog');"]],
    expect: 'removing catalogs never empties a turn that still has a user message',
  },
  {
    file: 'index.js',
    name: 'the filter reorders what it keeps',
    pairs: [["  return messages.filter((message) => message?.source?.kind !== 'skill-catalog');", "  return messages.filter((message) => message?.source?.kind !== 'skill-catalog').reverse();"]],
    expect: 'removing the catalog preserves message order',
  },
  {
    file: 'index.js',
    name: 'the array guard is dropped',
    pairs: [["  if (!Array.isArray(messages)) return messages;", '']],
    expect: 'a non-array is passed through instead of throwing',
  },
];

const original = await readFile(path.join(root, 'index.js'));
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
  await writeFile(path.join(root, 'index.js'), mutated);
  let output = '';
  try {
    output = execFileSync('node', ['scripts/catalog-suppress.mjs'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    output = String(error.stdout ?? '') + String(error.stderr ?? '');
  } finally {
    await writeFile(path.join(root, 'index.js'), original);
  }
  const red = /FAIL /.test(output) || /checks FAILED/.test(output) || /SyntaxError/.test(output);
  if (!red) missed += 1;
  console.log(`${red ? 'RED  ' : 'MISS '} ${mutation.name} -> "${mutation.expect}"`);
}

// Restoring must be byte-exact, or the mutation run itself corrupts the plugin.
const after = await readFile(path.join(root, 'index.js'));
const restored = Buffer.compare(original, after) === 0;
console.log(`\nrestored_byte_identical=${restored}`);
if (!restored) process.exitCode = 2;
else if (missed === 0 && anchorMissing === 0) console.log('every mutation turned its check red');
else console.log(`${missed} mutation(s) did not bite, ${anchorMissing} anchor(s) missing`);
if (missed > 0 || anchorMissing > 0) process.exitCode = 1;

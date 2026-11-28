// Reverse verification for the per-turn budget fixes: each mutation must turn one
// named check red in scripts/tiers-test.mjs or scripts/memorytest.mjs.
//
// Background: the recall block is injected on every turn. It used to carry an
// empty rules heading even when nothing matched, and one session summary is
// 600-900 characters -- two of them ate the whole 1,400-character budget. The
// ledger behind it (3.4 MB, 4,000+ facts) was re-parsed on every turn.
import { readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const here = 'D:/DeepSeekHarness/dsh-archived-digest';
const files = {
  index: join(here, 'index.js'),
  facts: join(here, 'lib', 'facts.js'),
};
const original = {
  index: readFileSync(files.index, 'utf8'),
  facts: readFileSync(files.facts, 'utf8'),
};

const cases = [
  {
    file: 'index',
    name: 'the empty rules heading comes back',
    from: '      rulesSection,',
    to: "      rulesCtx.ok ? rulesCtx.text : '',",
    script: 'tiers-test.mjs',
    expect: 'an empty rule set adds no heading to the block',
  },
  {
    file: 'index',
    name: 'a long summary is injected whole',
    from: '${clipLine(entry.summary, 220)}',
    to: '${entry.summary}',
    script: 'tiers-test.mjs',
    expect: 'a long session summary is clipped in the block',
  },
  {
    file: 'facts',
    name: 'every read re-parses the ledger',
    from: '        return ledgerCache.ledger;',
    to: '        return { ...ledgerCache.ledger };',
    script: 'memorytest.mjs',
    expect: 'an unchanged ledger is served from the cache',
  },
  {
    file: 'facts',
    name: 'the cache outlives its writer',
    from: '  ledgerCache = null;\n  return next;',
    to: '  return next;',
    script: 'memorytest.mjs',
    expect: 'the write path drops the cache explicitly',
  },
  {
    file: 'facts',
    name: 'a fresh read still consults the cache',
    from: '  if (!fresh) {\n    try {\n      const stat = await fs.stat(file);',
    to: '  if (true) {\n    try {\n      const stat = await fs.stat(file);',
    script: 'memorytest.mjs',
    expect: 'a mutating caller can ask for a private copy',
  },
];

let missed = 0;
for (const item of cases) {
  const path = files[item.file];
  const text = original[item.file];
  const count = text.split(item.from).length - 1;
  if (count !== 1) {
    console.log(`MISS ${item.name} — anchor matched ${count} times`);
    missed += 1;
    continue;
  }
  copyFileSync(path, `${path}.bak`);
  writeFileSync(path, text.replace(item.from, item.to), 'utf8');
  let output = '';
  try {
    output = execFileSync('node', [join(here, 'scripts', item.script)], { encoding: 'utf8' });
  } catch (error) {
    output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
  } finally {
    copyFileSync(`${path}.bak`, path);
    rmSync(`${path}.bak`, { force: true });
  }
  const red = output.replace(/\s+/g, ' ').includes(`FAIL ${item.expect}`);
  console.log(`${red ? 'RED ' : 'MISS'} ${item.name} — expected ${item.expect}`);
  if (!red) missed += 1;
}

console.log(missed === 0 ? 'every mutation turned its check red' : `${missed} mutation(s) did not bite`);
process.exitCode = missed === 0 ? 0 : 1;

import { readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const here = 'D:/DeepSeekHarness/dsh-archived-digest';
const target = join(here, 'index.js');
const original = readFileSync(target, 'utf8');

const cases = [
  {
    name: 'a qualified tool name stops counting',
    from: "      const leaf = toolName.includes(':') ? toolName.slice(toolName.lastIndexOf(':') + 1) : toolName;\n      if (leaf !== 'skill' && leaf !== 'skills') return decision;",
    to: "      const leaf = toolName.includes(':') ? toolName.slice(toolName.lastIndexOf(':') + 1) : toolName;\n      if (toolName !== 'skill') return decision;",
    expect: 'a qualified skill load still counts',
  },
  {
    name: 'the panel reads usage from a path that does not exist',
    from: '    const index = await readSkillIndex(root);\n    const usage = await readUsage(root);\n    const list = Object.values(index.entries)',
    to: '    const index = await readSkillIndex(root);\n    const usage = await readUsage(root.root);\n    const list = Object.values(index.entries)',
    expect: '/skills shows how often a skill was loaded',
  },
];

let failures = 0;
for (const item of cases) {
  const count = original.split(item.from).length - 1;
  if (count !== 1) {
    console.log(`MISS ${item.name} — anchor matched ${count} times`);
    failures += 1;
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
  }
  const red = output.includes(`FAIL  ${item.expect}`);
  console.log(`${red ? 'RED ' : 'MISS'} ${item.name} — expected ${item.expect}`);
  if (!red) failures += 1;
}

copyFileSync(`${target}.bak`, target);
rmSync(`${target}.bak`, { force: true });
process.exitCode = failures === 0 ? 0 : 1;
console.log(failures === 0 ? 'every mutation turned its check red' : `${failures} mutation(s) did not bite`);

/**
 * How much of what recall returns belongs to the current workspace?
 *
 * The user's complaint (m15284) is that recalled memory is "correct but
 * useless" — statements from other projects injected into this one. This
 * measures exactly that: for real prompts from this session, list every
 * returned row with its workspace, and count the ones that are off-project.
 */
import { readFacts } from '../lib/facts.js';
import { readMemoryIndex } from '../lib/memory-store.js';
import { readFileSync } from 'node:fs';
import { relevanceOf, coverage, similarity } from '../lib/relevance.js';
import { shouldRecall } from '../lib/auto-recall.js';

const storeRoot = 'C:/Users/TGL/.dsh/archived-digest';
const currentWorkspace = 'DeepSeekHarness';

const prompts = [
  '工作记忆的记忆召回功能有严重bug，在我使用的会话中，我查看其召唤记忆。得出结论：其召唤的记忆属于正确的废话，与本会话正在进行的东西基本无关。',
  '复查',
  '继续',
  '工作记忆的记忆召回功能有严重bug',
];

let settings;
try { settings = { ...JSON.parse(readFileSync(`${storeRoot}/settings.json`, 'utf8')) }; } catch { settings = {}; }
settings.autoRecall ??= false; settings.autoRecallMinChars ??= 6; settings.autoRecallTopics ??= 3; settings.autoRecallFacts ??= 4; settings.autoRecallMemories ??= 3; settings.autoRecallMaxChars ??= 1400;
const ledger = await readFacts(storeRoot);
const memories = await readMemoryIndex(storeRoot).catch(() => ({ entries: {} }));
const memRows = Object.values(memories.entries ?? {});

console.log('settings: autoRecall =', settings.autoRecall, '| minChars =', settings.autoRecallMinChars,
  '| topics =', settings.autoRecallTopics, '| facts =', settings.autoRecallFacts, '| memories =', settings.autoRecallMemories,
  '| maxChars =', settings.autoRecallMaxChars);
console.log(`ledger: ${ledger.facts.length} facts (${ledger.facts.filter((f) => !f.validUntil).length} live), ${ledger.topics?.length ?? 0} topics, memories ${memRows.length}`);

const workspaceOf = (row) => String(row?.workspace ?? row?.cwd ?? row?.provenance?.workspace ?? '');

for (const prompt of prompts) {
  console.log(`\n=== ${prompt.slice(0, 34)}… (${prompt.length} chars) ===`);
  console.log('shouldRecall:', shouldRecall(prompt, { minChars: settings.autoRecallMinChars }));

  const live = ledger.facts.filter((f) => !f.validUntil);
  const scored = live.map((f) => ({ f, r: relevanceOf(prompt, f.text) }))
    .filter((row) => row.r >= 0.5)
    .sort((a, b) => b.r - a.r);
  console.log(`facts over floor 0.5: ${scored.length}`);
  const offProject = scored.filter((row) => {
    const ws = workspaceOf(row.f);
    return ws !== '' && !ws.includes(currentWorkspace);
  });
  console.log(`  of which off-project: ${offProject.length}`);
  for (const row of scored.slice(0, 6)) {
    console.log(`  r=${row.r.toFixed(3)} cov=${coverage(prompt, row.f.text).toFixed(3)} sim=${similarity(prompt, row.f.text).toFixed(3)} ws=${workspaceOf(row.f) || '(none)'} | ${String(row.f.text).slice(0, 40)}`);
  }

  const topicsHit = (ledger.topics ?? []).map((t) => ({ t, r: relevanceOf(prompt, t.body ?? '') }))
    .filter((row) => row.r >= 0.5).sort((a, b) => b.r - a.r);
  console.log(`topics over floor 0.5: ${topicsHit.length}`, topicsHit.slice(0, 4).map((row) => `${row.r.toFixed(2)}:${String(row.t.label).slice(0, 18)}`).join(' | '));

  const memHit = memRows.map((m) => ({ m, r: relevanceOf(prompt, `${m.title ?? ''} ${m.summary ?? ''} ${(m.tags ?? []).join(' ')}`) }))
    .filter((row) => row.r >= 0.5).sort((a, b) => b.r - a.r);
  const memOff = memHit.filter((row) => {
    const ws = workspaceOf(row.m);
    return ws !== '' && !ws.includes(currentWorkspace);
  });
  console.log(`memories over floor 0.5: ${memHit.length} (off-project: ${memOff.length})`,
    memHit.slice(0, 4).map((row) => `${row.r.toFixed(2)}:${String(row.m.title).slice(0, 16)}[${workspaceOf(row.m).split(/[\\/]/).pop()}]`).join(' | '));
}
process.exit(0);

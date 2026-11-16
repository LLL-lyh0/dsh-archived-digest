#!/usr/bin/env node
/**
 * Re-measure the one relevance floor against the live store.
 *
 * The floor in `lib/relevance.js` is only defensible because it was measured:
 * real queries should score 1.00 against rows actually about them, and queries
 * about nothing should fall well below the floor. Run this after touching any
 * scorer, and copy the printed band into the docblock if it moved.
 *
 *   node scripts/relevancecalibrate.mjs [storeRoot]
 */

import { readFacts, searchFacts } from '../lib/facts.js';
import { readMemoryIndex } from '../lib/memory-store.js';
import { relevanceOf, coverage, MIN_RELEVANCE } from '../lib/relevance.js';
import { findTopics } from '../lib/consolidate.js';

const root = process.argv[2] ?? process.env.DSH_ARCHIVED_DIGEST_ROOT ?? 'C:/Users/TGL/.dsh/archived-digest';

// Half real topics, half deliberate nonsense: the floor has to sit between them.
const REAL = ['zstd 帧', '交接文档', '碰撞几何', '门禁脚本', '沙箱权限', '技能合并', '预览', 'unity 网格'];
const NONSENSE = ['紫菜蛋花汤', '量子引力波', '烘焙面包温度', '北极熊迁徙路线'];

const ledger = await readFacts(root);
const index = await readMemoryIndex(root);
const memories = Object.values(index.entries ?? {});
const hay = (entry) => `${entry.title ?? ''} ${entry.summary ?? ''} ${(entry.tags ?? []).join(' ')}`;

function band(label, rows) {
  const top = rows.map((row) => row.top).sort((a, b) => b - a);
  const atFloor = rows.reduce((sum, row) => sum + row.passes, 0);
  console.log(`\n${label}  (floor ${MIN_RELEVANCE})`);
  for (const row of rows) {
    console.log(`  ${row.q.padEnd(10)} top=${row.top.toFixed(3)} passes=${String(row.passes).padStart(3)}`);
  }
  if (top.length > 0) console.log(`  band: min ${top[top.length - 1].toFixed(3)} / max ${top[0].toFixed(3)}, rows passing in total ${atFloor}`);
}

band('facts', [...REAL, ...NONSENSE].map((q) => {
  const hits = searchFacts(ledger, q, { limit: 500 });
  return { q, top: hits[0]?.relevance ?? 0, passes: hits.length };
}));

band('memories', [...REAL, ...NONSENSE].map((q) => {
  const scores = memories.map((entry) => relevanceOf(q, hay(entry)));
  return { q, top: scores.sort((a, b) => b - a)[0] ?? 0, passes: scores.filter((s) => s >= MIN_RELEVANCE).length };
}));

// `findTopics` returns topic rows without their score, so score them the same
// way the lookup does — otherwise every "top" reads 0.000 and the band is a lie.
const topicScore = (q, topic) => Math.max(
  coverage(q, topic.label ?? ''),
  coverage(q, `${topic.label ?? ''} ${topic.body ?? ''}`) * 0.85,
);
band('topics', [...REAL, ...NONSENSE].map((q) => {
  const scores = (ledger.topics ?? []).map((topic) => topicScore(q, topic));
  return { q, top: scores.sort((a, b) => b - a)[0] ?? 0, passes: findTopics(ledger, q, { limit: 500 }).length };
}));

// The comparison that justified merging the two memory floors: a looser floor
// must not be doing work the shared floor cannot do.
const looser = 0.35;
console.log(`\nmemory tier at the old ${looser} floor vs the shared ${MIN_RELEVANCE}:`);
let differs = 0;
for (const q of [...REAL, ...NONSENSE]) {
  const at035 = memories.filter((entry) => coverage(q, hay(entry)) >= looser).length;
  const at050 = memories.filter((entry) => relevanceOf(q, hay(entry)) >= MIN_RELEVANCE).length;
  if (at035 !== at050) {
    differs += 1;
    console.log(`  DIFFERS ${q}: ${at035} vs ${at050}`);
  }
}
console.log(differs === 0
  ? '  identical — the looser floor was not doing work, so one floor is enough'
  : `  ${differs} queries differ — the floors are NOT interchangeable; revisit the merge`);
process.exit(0);

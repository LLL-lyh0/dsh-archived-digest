/**
 * Search-index tests: the persisted document frequencies behind fact retrieval.
 *
 * Four properties, each pinned because breaking it is silent:
 *  1. The index prices rarity **exactly** like `corpusStats` does. A ranking that
 *     changes when the index appears is worse than no index at all.
 *  2. A stale index is never used: any of `seq` / `size` / `mtimeMs` moving means
 *     rebuild (a copied file keeps its mtime; a restore resets `seq`).
 *  3. A corrupt index is not fatal — it is rebuilt, and the query still answers.
 *  4. It is actually faster: first query after a rewrite, and the hot path.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const load = (rel) => import(pathToFileURL(path.join(here, '..', rel)).href);

const facts = await load('lib/facts.js');
const retrieval = await load('lib/retrieval.js');
const searchIndex = await load('lib/search-index.js');

const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true });
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (error) {
    results.push({ name, ok: false, error: String(error?.message ?? error) });
    console.log(`  FAIL ${name} — ${error?.message ?? error}`);
  }
}

// Scratch DSH_HOME so nothing touches the real store.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-index-'));
process.env.DSH_HOME = sandbox;
process.env.DSH_ARCHIVED_DIGEST_SKILLS = path.join(sandbox, 'skills');
const storeRoot = path.join(sandbox, 'store');
const NOW = Date.now();

// ── a ledger big enough for the timing to mean something ────────────────────
// 6,000 facts: the live store is 6,962, and the whole point is the cost of
// tokenizing that many. Deterministic PRNG so a failure is reproducible.
let seed = 42;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const pick = (list) => list[Math.floor(rnd() * list.length)];

const words = [
  '记忆', '插件', '检索', '压缩', '日志', '面板', '规则', '技能', '事实', '主题',
  '会话', '索引', '缓存', '校验', '排序', '阈值', '权重', '字段', '路径', '预算',
  'zstd', 'frame', 'magic', 'Unity', 'Collider', 'BDShipManager', '门禁', '脚本',
  'token', 'prompt', 'render', 'hook', 'digest', 'standalone', 'Sparkle',
];

const N = 6000;
const ledger = { version: 1, updatedAt: null, seq: 7, facts: [], topics: [] };
for (let i = 0; i < N; i += 1) {
  const text = `${pick(words)}${pick(words)}${pick(words)}：在 ${pick(words)}${pick(words)} 里用 ${pick(words)}，标识 ${pick(words)}-${i}`;
  ledger.facts.push({
    id: `f${i}`,
    kind: 'fact',
    text,
    createdAt: new Date(NOW - i * 60_000).toISOString(),
    validUntil: null,
  });
}
await facts.writeFacts(storeRoot, ledger);
const loaded = await facts.readFacts(storeRoot, { fresh: true });
const factsPath = path.join(storeRoot, 'facts.json');
const stat = fs.statSync(factsPath);

// ── 1. the index prices rarity exactly like corpusStats ─────────────────────
await check('the index agrees with the in-memory corpus, unit for unit', () => {
  const stamp = searchIndex.stampOf(stat, loaded.seq);
  const built = searchIndex.buildIndex(loaded, stamp);
  const texts = loaded.facts.map((fact) => String(fact.text ?? ''));
  const expected = retrieval.corpusStats(texts);
  assert.strictEqual(
    Object.keys(built.df).length,
    expected.df.size,
    `unit count ${Object.keys(built.df).length} !== ${expected.df.size}`,
  );
  for (const [key, count] of expected.df) {
    assert.strictEqual(built.df[key], count, `df[${key}] ${built.df[key]} !== ${count}`);
  }
  // And the reverse: the idf rebuilt from it must match the cached statistics.
  const publicIndex = { n: built.n, df: built.df };
  const viaIndex = retrieval.statsFromIndex(publicIndex);
  for (const [key, idf] of expected.idf) {
    assert.ok(Math.abs(viaIndex.idf.get(key) - idf) < 1e-12, `idf[${key}] drifted`);
  }
  return `${expected.df.size} units, n=${built.n}`;
});

// ── 2. a stale index is never used ──────────────────────────────────────────
await check('any change of seq / size / mtime invalidates the index', async () => {
  const stamp = searchIndex.stampOf(stat, loaded.seq);
  await searchIndex.saveIndex(storeRoot, searchIndex.buildIndex(loaded, stamp));
  assert.ok(await searchIndex.loadIndex(storeRoot, stamp), 'the fresh index was not loaded');
  const stale = [
    { ...stamp, seq: stamp.seq + 1 },
    { ...stamp, size: stamp.size + 1 },
    { ...stamp, mtimeMs: stamp.mtimeMs + 1 },
  ];
  for (const bad of stale) {
    assert.strictEqual(await searchIndex.loadIndex(storeRoot, bad), null, `accepted ${JSON.stringify(bad)}`);
  }
  return 'seq, size, mtime all rejected';
});

// ── 3. a corrupt index is rebuilt, not fatal ────────────────────────────────
await check('a half-written index is rebuilt on the next query', async () => {
  const target = searchIndex.indexPath(storeRoot);
  fs.writeFileSync(target, '{"version":1,"df":{"c:功', 'utf8');
  const stamp = searchIndex.stampOf(stat, loaded.seq);
  assert.strictEqual(await searchIndex.loadIndex(storeRoot, stamp), null, 'a truncated file was accepted');
  searchIndex.resetIndexCache();
  const rebuilt = await searchIndex.ensureIndex(storeRoot, loaded);
  assert.ok(rebuilt && rebuilt.n === loaded.facts.length, 'ensureIndex did not rebuild');
  const onDisk = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.strictEqual(onDisk.n, loaded.facts.length, 'the rewritten file is not parseable');
  const hits = facts.searchFacts(loaded, '记忆插件', { limit: 5, index: rebuilt, now: NOW });
  assert.ok(Array.isArray(hits), 'search after a rebuild did not answer');
  return `${rebuilt.n} facts, file restored`;
});

// ── 4. the index cannot change an answer ────────────────────────────────────
await check('the indexed path returns the same facts in the same order', async () => {
  searchIndex.resetIndexCache();
  const index = await searchIndex.ensureIndex(storeRoot, loaded);
  assert.ok(index, 'no index to compare with');
  const queries = [
    '记忆插件检索', '压缩功能失效了，帮我检查一下', 'zstd frame magic', '门禁脚本',
    'Unity Collider 穿透', '索引缓存校验', '紫菜蛋花汤的做法', 'token prompt 预算',
    '规则阈值权重', '面板 render hook', 'BDShipManager', '不存在的量子引力波',
  ];
  for (const q of queries) {
    const plain = facts.searchFacts(loaded, q, { limit: 20, now: NOW });
    const indexed = facts.searchFacts(loaded, q, { limit: 20, now: NOW, index });
    assert.deepStrictEqual(
      indexed.map((row) => row.fact.id),
      plain.map((row) => row.fact.id),
      `order changed for "${q}"`,
    );
  }
  return `${queries.length} queries identical`;
});

// ── 5. it is actually faster ────────────────────────────────────────────────
await check('the first query after a rewrite is under the budget', async () => {
  fs.rmSync(searchIndex.indexPath(storeRoot), { force: true });
  searchIndex.resetIndexCache();
  const coldStart = performance.now();
  const built = await searchIndex.ensureIndex(storeRoot, loaded);
  const buildMs = performance.now() - coldStart;
  assert.ok(built, 'the index was not built');
  // A second process would find the file: that is the case the index exists for.
  searchIndex.resetIndexCache();
  const warmStart = performance.now();
  const loadedIndex = await searchIndex.ensureIndex(storeRoot, loaded);
  const firstRow = facts.searchFacts(loaded, '记忆插件检索', { limit: 8, index: loadedIndex, now: NOW });
  const firstMs = performance.now() - warmStart;
  assert.ok(firstMs < 40, `first query took ${firstMs.toFixed(1)} ms (budget 40)`);
  return `build ${buildMs.toFixed(1)} ms, first query ${firstMs.toFixed(1)} ms, ${firstRow.length} rows`;
});

await check('repeated queries stay under 20 ms', async () => {
  const index = await searchIndex.ensureIndex(storeRoot, loaded);
  const queries = ['记忆插件检索', '压缩功能失效了', '门禁脚本', 'Unity Collider', '索引缓存校验'];
  const times = [];
  for (let i = 0; i < 25; i += 1) {
    const q = queries[i % queries.length];
    const start = performance.now();
    facts.searchFacts(loaded, q, { limit: 20, index, now: NOW });
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))];
  const worst = times[times.length - 1];
  assert.ok(p95 < 20, `p95 ${p95.toFixed(1)} ms`);
  return `p95 ${p95.toFixed(2)} ms, worst ${worst.toFixed(2)} ms`;
});

// ── report ──────────────────────────────────────────────────────────────────
const failed = results.filter((row) => !row.ok);
console.log('');
if (failed.length === 0) {
  console.log(`all ${results.length} checks passed`);
  fs.rmSync(sandbox, { recursive: true, force: true });
} else {
  console.log(`${failed.length} of ${results.length} checks FAILED:`);
  for (const row of failed) console.log(`  - ${row.name} — ${row.error}`);
  process.exitCode = 1;
}

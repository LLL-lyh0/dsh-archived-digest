/**
 * Memory-layer tests: facts, merging, decay, topics, retrieval, export.
 *
 * The three properties that make this layer worth having, each pinned here:
 *  1. A restatement **updates** the fact instead of duplicating it (mem0's
 *     ADD/UPDATE/DELETE, https://github.com/mem0ai/mem0).
 *  2. A superseded fact keeps `validUntil` instead of vanishing, so history stays
 *     answerable (Zep's temporal edges, https://arxiv.org/abs/2501.13956).
 *  3. Consolidation is idempotent: topics are a pure function of the facts, so
 *     running it twice must not create a second copy of anything.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const load = (rel) => import(pathToFileURL(path.join(here, '..', rel)).href);

const facts = await load('lib/facts.js');
const consolidate = await load('lib/consolidate.js');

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
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-memory-'));
process.env.DSH_HOME = sandbox;
process.env.DSH_ARCHIVED_DIGEST_SKILLS = path.join(sandbox, 'skills');
const storeRoot = path.join(sandbox, 'store');

// ── similarity calibration ──────────────────────────────────────────────────
await check('restatements score above the merge threshold', () => {
  const pairs = [
    ['多帧 zstd 日志要先按 magic 切帧再解压', '多帧 zstd 日志需要按 magic bytes 切帧'],
    ['面板语言按 documentElement.lang 现读', '面板语言应该读 documentElement.lang 而不是缓存'],
    ['the panel reads html lang at call time', 'panel should read html lang on each use'],
  ];
  let worst = 1;
  for (const [a, b] of pairs) {
    const score = facts.similarity(a, b);
    worst = Math.min(worst, score);
    assert.ok(score >= facts.MERGE_THRESHOLD, `"${a.slice(0, 20)}" vs "${b.slice(0, 20)}" scored ${score.toFixed(3)} < ${facts.MERGE_THRESHOLD}`);
  }
  return `worst restatement ${worst.toFixed(3)} ≥ ${facts.MERGE_THRESHOLD}`;
});

await check('unrelated statements score below the merge threshold', () => {
  const pairs = [
    ['多帧 zstd 日志要先按 magic 切帧', '面板语言要现读不能缓存'],
    ['the panel reads html lang at call time', 'skills must be mirrored to DSH_HOME'],
    ['StarGateModuleId is 420', 'the build range check uses live ship position'],
  ];
  let worst = 0;
  for (const [a, b] of pairs) {
    const score = facts.similarity(a, b);
    worst = Math.max(worst, score);
    assert.ok(score < facts.MERGE_THRESHOLD, `"${a.slice(0, 20)}" vs "${b.slice(0, 20)}" scored ${score.toFixed(3)}`);
  }
  return `worst unrelated ${worst.toFixed(3)} < ${facts.MERGE_THRESHOLD}`;
});

// ── the write pipeline ──────────────────────────────────────────────────────
await check('ADD / UPDATE / NOOP are chosen correctly', () => {
  const ledger = { version: 1, seq: 0, facts: [], topics: [] };
  const ops = [];
  ops.push(facts.applyWrite(ledger, { kind: 'fact', text: '多帧 zstd 日志要先按 magic 切帧再解压', source: 'a' }).op);
  // A restatement with more detail must UPDATE, not append.
  ops.push(facts.applyWrite(ledger, { kind: 'fact', text: '多帧 zstd 日志需要按 magic bytes 切帧', source: 'b' }).op);
  // The exact same sentence again must NOOP and refresh.
  ops.push(facts.applyWrite(ledger, { kind: 'fact', text: '多帧 zstd 日志需要按 magic bytes 切帧', source: 'c' }).op);
  // A different subject must ADD.
  ops.push(facts.applyWrite(ledger, { kind: 'decision', text: '面板语言按 documentElement.lang 现读', source: 'd' }).op);
  assert.deepStrictEqual(ops, ['ADD', 'UPDATE', 'NOOP', 'ADD'], `got ${ops.join(',')}`);
  assert.strictEqual(ledger.facts.filter((f) => !f.validUntil).length, 2, 'expected two live facts');
  return ops.join(' → ');
});

await check('a superseded fact keeps validUntil instead of vanishing', () => {
  const ledger = { version: 1, seq: 0, facts: [], topics: [] };
  facts.applyWrite(ledger, { kind: 'fact', text: '配置要写到 state.json 而不是 settings.json', source: 'a' });
  facts.applyWrite(ledger, { kind: 'fact', text: '配置应该写进 state.json，settings.json 不放配置', source: 'b' });
  assert.strictEqual(ledger.facts.length, 2, 'the old row must survive as history');
  const [old, next] = ledger.facts;
  assert.ok(old.validUntil, 'old fact must carry validUntil');
  assert.strictEqual(old.supersededBy, next.id, 'old fact must point at its replacement');
  assert.strictEqual(old.text, '配置要写到 state.json 而不是 settings.json', 'old wording must be preserved verbatim');
  return `old.validUntil=${String(old.validUntil).slice(0, 10)}, supersededBy=${old.supersededBy}`;
});

await check('corroboration keeps a fact warm and counts its sources', () => {
  const ledger = { version: 1, seq: 0, facts: [], topics: [] };
  facts.applyWrite(ledger, { kind: 'fact', text: '技能要镜像到 DSH_HOME/skills 才对 agent 可见', source: 'a' });
  facts.applyWrite(ledger, { kind: 'fact', text: '技能要镜像到 DSH_HOME/skills 才对 agent 可见', source: 'b' });
  const fact = ledger.facts[0];
  assert.deepStrictEqual(fact.sources.sort(), ['a', 'b'], `sources=${JSON.stringify(fact.sources)}`);
  assert.ok(fact.hits >= 2, `hits=${fact.hits}`);
  return `sources=${fact.sources.length}, hits=${fact.hits}`;
});

await check('decay ranks an old open issue below a fresh one', () => {
  const day = 86400000;
  const now = Date.UTC(2026, 9, 26);
  const old = { kind: 'open', createdAt: new Date(now - 200 * day).toISOString(), lastSeenAt: new Date(now - 200 * day).toISOString(), sources: ['a'], hits: 1 };
  const fresh = { kind: 'open', createdAt: new Date(now - day).toISOString(), lastSeenAt: new Date(now - day).toISOString(), sources: ['a'], hits: 1 };
  const oldScore = facts.strengthOf(old, now);
  const freshScore = facts.strengthOf(fresh, now);
  assert.ok(freshScore > oldScore + 0.3, `fresh=${freshScore.toFixed(3)} old=${oldScore.toFixed(3)}`);
  return `fresh=${freshScore.toFixed(3)} vs 200d-old=${oldScore.toFixed(3)}`;
});

await check('a preference outlives an open issue of the same age', () => {
  const day = 86400000;
  const now = Date.UTC(2026, 9, 26);
  const at = new Date(now - 90 * day).toISOString();
  const base = { createdAt: at, lastSeenAt: at, sources: ['a'], hits: 1 };
  const pref = facts.strengthOf({ ...base, kind: 'preference' }, now);
  const open = facts.strengthOf({ ...base, kind: 'open' }, now);
  assert.ok(pref > open, `preference=${pref.toFixed(3)} open=${open.toFixed(3)}`);
  return `preference=${pref.toFixed(3)} > open=${open.toFixed(3)}`;
});

await check('invalidated facts score zero and drop out of search', () => {
  const ledger = { version: 1, seq: 0, facts: [], topics: [] };
  facts.applyWrite(ledger, { kind: 'fact', text: '旧结论：日志只有一帧', source: 'a' });
  facts.applyWrite(ledger, { kind: 'fact', text: '新结论：日志有多帧，要逐帧解压', source: 'b' });
  const hits = facts.searchFacts(ledger, '日志', {});
  assert.ok(hits.every((entry) => !entry.fact.validUntil), 'an invalidated fact surfaced in search');
  const all = facts.searchFacts(ledger, '日志', { includeInvalid: true });
  assert.ok(all.some((entry) => entry.fact.validUntil), 'includeInvalid must still see history');
  return `${hits.length} live / ${all.length} with history`;
});

// ── queries are matched on what they ask, not on shared characters ──────────
await check('a short query still finds a long fact about it', () => {
  const ledger = { version: 1, seq: 0, facts: [], topics: [] };
  facts.applyWrite(ledger, {
    kind: 'fact',
    text: '会话日志为拼接的多个 zstd frame，一次性解压只能得到第一帧，需要按帧流式解压并保留尾帧',
    source: 'a',
  });
  // Two characters against a fifty-character fact. Under symmetric Dice this
  // caps out around 2*2/(2+30) and can never clear a sane floor; a query that is
  // genuinely present has to be findable.
  const hits = facts.searchFacts(ledger, '日志', {});
  assert.strictEqual(hits.length, 1, `expected the fact to be found, got ${hits.length}`);
  return `${hits[0].relevance.toFixed(2)} relevance`;
});

await check('sharing one common phrase is not a match', () => {
  const ledger = { version: 1, seq: 0, facts: [], topics: [] };
  // The real regression: 「技能合并」 used to surface this C# listener because
  // both contain 合并 and single-character overlap inflated the score.
  facts.applyWrite(ledger, {
    kind: 'fact',
    text: 'BDShipManager.cs:322 removeFromFolder?.onClick.AddListener(...) + ?.gameObject 合并',
    source: 'a',
  });
  const hits = facts.searchFacts(ledger, '技能合并', {});
  assert.strictEqual(hits.length, 0, `an unrelated fact was returned: ${hits.map((h) => h.fact.text).join(' | ')}`);
  return 'no hits';
});

await check('a single character query still finds text that contains it', async () => {
  // `coverage` builds 2-grams from the query. A one-character query yields a
  // one-character unit while the body only ever emits 2-grams, so the two sets
  // never intersect: `coverage('禁', '门禁脚本')` was 0.000 even though 禁 is
  // right there. On the live ledger 禁 appears in 44 live facts and the search
  // returned none of them; 门 and 键 behaved the same way.
  assert.strictEqual(facts.coverage('禁', '先跑门禁脚本再提交'), 1, 'a single character in the text must be found');
  assert.strictEqual(facts.coverage('鱻', '先跑门禁脚本再提交'), 0, 'a character that is not there must not match');

  const ledger = { version: 1, seq: 0, facts: [], topics: [] };
  facts.applyWrite(ledger, { kind: 'fact', text: '门禁脚本必须在提交前跑完，失败就不要推送', source: 'a' });
  facts.applyWrite(ledger, { kind: 'fact', text: '归档目录里保留了原始会话日志的完整帧序列', source: 'b' });
  const hits = facts.searchFacts(ledger, '禁', {});
  assert.strictEqual(hits.length, 1, `expected 1 hit for 禁, got ${hits.length}`);
  assert.ok(hits[0].fact.text.includes('门禁'), 'the hit must be the fact that contains it');
  return '1 character in, 1 fact out';
});

await check('a query about nothing in the store returns nothing', () => {
  const ledger = { version: 1, seq: 0, facts: [], topics: [] };
  facts.applyWrite(ledger, { kind: 'fact', text: '会话日志为拼接的多个 zstd frame，需要按帧流式解压', source: 'a' });
  facts.applyWrite(ledger, { kind: 'fact', text: '交接文档的引用点需要同步更新', source: 'b' });
  for (const query of ['紫菜蛋花汤', '量子引力波', '烘焙面包温度']) {
    const hits = facts.searchFacts(ledger, query, {});
    assert.strictEqual(hits.length, 0, `"${query}" returned ${hits.length} fact(s)`);
  }
  return '3 unrelated queries, 0 hits';
});

// ── forgetting is explicit only ─────────────────────────────────────────────
await check('forget removes by id, and nothing else deletes rows', () => {
  const ledger = { version: 1, seq: 0, facts: [], topics: [] };
  facts.applyWrite(ledger, { kind: 'fact', text: '这条要被删掉', source: 'a' });
  facts.applyWrite(ledger, { kind: 'fact', text: '这条要保留下来', source: 'b' });
  const target = ledger.facts[0];
  const removed = facts.forgetFact(ledger, { id: target.id });
  assert.strictEqual(removed.removed, 1, `removed=${removed.removed}`);
  assert.strictEqual(ledger.facts.length, 1, 'wrong survivor count');
  assert.ok(ledger.facts[0].text.includes('保留'), 'the wrong fact was removed');
  return `removed ${target.id}`;
});

// ── retrieval relevance gate ───────────────────────────────────────────────
await check('an unrelated query returns nothing, not everything', () => {
  const ledger = { version: 1, seq: 0, facts: [], topics: [] };
  facts.applyWrite(ledger, { kind: 'fact', text: 'StarGateModuleId: 420 (SVManager.cs:1463)', source: 'a' });
  facts.applyWrite(ledger, { kind: 'fact', text: 'log format: multi-frame zstd, split on 28 b5 2f fd', source: 'b' });
  facts.applyWrite(ledger, { kind: 'open', text: 'Build-range fix still needs a manual Unity editor pass', source: 'c' });
  // Strength alone lifted unrelated facts over the score floor, so a query with
  // zero real hits used to return the entire ledger ordered by freshness.
  const unrelated = facts.searchFacts(ledger, '完全不相干的话题', {});
  assert.strictEqual(unrelated.length, 0, `unrelated query returned ${unrelated.length} facts`);
  const matched = facts.searchFacts(ledger, 'zstd log format', {});
  assert.strictEqual(matched.length, 1, `expected exactly the zstd fact, got ${matched.length}`);
  assert.ok(matched[0].fact.text.includes('zstd'), 'wrong fact matched');
  return '0 for unrelated, 1 for the real hit';
});

await check('a Chinese query matches a Chinese fact', () => {  const ledger = { version: 1, seq: 0, facts: [], topics: [] };
  facts.applyWrite(ledger, { kind: 'pitfall', text: '清理前 state 没写盘会被 NOT_DIGESTED 拒', source: 'a' });
  facts.applyWrite(ledger, { kind: 'fact', text: '技能要镜像到 DSH_HOME/skills 才对 agent 可见', source: 'b' });
  const hits = facts.searchFacts(ledger, '清理 state 落盘', {});
  assert.ok(hits.length >= 1, 'Chinese query matched nothing');
  assert.ok(hits[0].fact.text.includes('state'), `wrong top hit: ${hits[0].fact.text}`);
  return `${hits.length} hit(s), top = ${hits[0].fact.text.slice(0, 24)}`;
});

await check('authority outranks relevance when the weight is on', () => {
  const ledger = { version: 1, seq: 0, facts: [], topics: [] };
  // The suggestion matches the query more closely than the confirmed statement
  // does, so plain relevance alone puts it first — that is the case authority
  // has to be able to overturn.
  facts.applyWrite(ledger, {
    kind: 'fact',
    text: 'zstd log format uses 28 b5 2f fd frames',
    source: 'a',
  });
  facts.applyWrite(ledger, {
    kind: 'preference',
    text: 'prefer to keep zstd log frames short',
    source: 'b',
    confirmation: 'stated',
  });
  assert.strictEqual(ledger.facts.filter((row) => row.validUntil == null).length, 2, 'the two facts collapsed');
  const plain = facts.searchFacts(ledger, 'zstd log format', {});
  assert.strictEqual(plain.length, 2, `expected both facts, got ${plain.length}`);
  assert.ok(
    plain[0].fact.kind === 'fact',
    `the closer match should lead before weighting, got: ${plain[0].fact.kind}`,
  );
  const weighted = facts.searchFacts(ledger, 'zstd log format', { authorityWeight: 2 });
  assert.strictEqual(weighted.length, 2, 'weighting must not drop a fact');
  assert.ok(
    weighted[0].fact.kind === 'preference',
    `the user-stated fact should lead once authority is weighted, got: ${weighted[0].fact.text}`,
  );
  // Weight 0 has to stay byte-for-byte the old behaviour.
  assert.deepStrictEqual(
    plain.map((row) => row.fact.text),
    facts.searchFacts(ledger, 'zstd log format', { authorityWeight: 0 }).map((row) => row.fact.text),
    'a zero weight must not reorder anything',
  );
  return `default top = ${plain[0].fact.text.slice(0, 4)}…, weighted top = preference`;
});

// ── topic consolidation ────────────────────────────────────────────────────
function seedLedger() {
  const ledger = { version: 1, seq: 0, facts: [], topics: [] };
  const seed = [
    // Same subject, DIFFERENT facts. Measured similarity sits in the
    // cluster-but-don't-merge band (0.3–0.5): they must group into one topic
    // while staying two separate facts.
    { kind: 'pitfall', text: 'cleanup 前必须先把 state 落盘', source: 's1' },
    { kind: 'pitfall', text: '清理前 state 没写盘会被 NOT_DIGESTED 拒', source: 's2' },
    // Unrelated subjects.
    { kind: 'decision', text: '面板语言按 documentElement.lang 现读，不用缓存', source: 's3' },
    { kind: 'fact', text: '技能要镜像到 DSH_HOME/skills 才对 agent 可见', source: 's4' },
  ];
  for (const item of seed) facts.applyWrite(ledger, item);
  return ledger;
}

await check('facts sharing a subject cluster into one topic', () => {
  const ledger = seedLedger();
  // Precondition: the pair must NOT have merged, or there is nothing to cluster.
  assert.strictEqual(ledger.facts.filter((f) => !f.validUntil).length, 4, 'fixture facts merged unexpectedly; the cluster pair must stay distinct');
  const topics = consolidate.buildTopics(ledger);
  const grouped = topics.find((topic) => topic.factIds.length >= 2);
  assert.ok(grouped, `no multi-fact topic; sizes=${topics.map((t) => t.factIds.length).join(',')}`);
  assert.ok(grouped.body.includes('state'), 'topic body lost the shared subject');
  return `${topics.length} topics, largest has ${grouped.factIds.length} facts`;
});

await check('facts with the same subject group even with no shared wording', () => {
  // The cross-session case that pure similarity cannot solve: one session calls it
  // 「碰撞体穿透」, another 「ShipHullCollision 扫掠」. Measured character overlap
  // between these two is far below any threshold, yet they are one subject.
  const ledger = { version: 1, seq: 0, facts: [], topics: [] };
  const subject = '定位并修复飞船相撞穿透';
  facts.applyWrite(ledger, { kind: 'pitfall', text: '高速穿透要在船体外壳做 sweep test 兜底', source: 's1', topic: subject });
  facts.applyWrite(ledger, { kind: 'decision', text: '碰撞检测改用逐帧位移预测而不是离散点测', source: 's2', topic: subject });
  const a = ledger.facts[0].text;
  const b = ledger.facts[1].text;
  const overlap = facts.similarity(a, b);
  assert.ok(overlap < facts.MERGE_THRESHOLD, `fixture facts are too similar (${overlap.toFixed(3)}); they must stay distinct`);
  const topics = consolidate.buildTopics(ledger);
  assert.strictEqual(topics.length, 1, `expected one topic, got ${topics.length}`);
  assert.strictEqual(topics[0].factIds.length, 2);
  assert.strictEqual(topics[0].label, subject);
  return `overlap ${overlap.toFixed(3)} but grouped as "${topics[0].label}"`;
});

await check('an explicit subject never joins a cluster with a different label', () => {
  // Real defect, measured on the live ledger: 27 clusters had swallowed 2-6
  // distinct explicit labels, leaving 515 facts pointing at a `topic` label
  // that existed nowhere. The cause was a fall-through — a labelled fact that
  // found no cluster of its own label went on to the similarity test and joined
  // whatever it resembled. Two unrelated sessions about the same framework share
  // plenty of wording, so this happens constantly, and every consumer of
  // fact.topic (graph edges, topic lookups) then matched nothing at all.
  const ledger = { version: 1, seq: 0, facts: [], topics: [] };
  facts.applyWrite(ledger, {
    kind: 'decision', source: 's1', topic: '修复渲染管线崩溃',
    text: '把渲染管线里的 shader variant 编译失败改成 warn 而不是 crash',
  });
  facts.applyWrite(ledger, {
    kind: 'decision', source: 's2', topic: '整理模块导入流程',
    text: 'render pipeline shader variant 编译耗时统计到性能面板',
  });
  // Precondition: these two must be similar enough for the fall-through to fire
  // (>= the topic threshold of 0.3) but different enough for applyWrite to keep
  // both rows (< the merge threshold of 0.5). Otherwise the fixture either
  // proves nothing or collapses to a single fact before clustering runs.
  const overlap = facts.similarity(ledger.facts[0].text, ledger.facts[1].text);
  assert.ok(overlap >= 0.3 && overlap < 0.5,
    `fixture overlap ${overlap.toFixed(3)} must sit in [0.3, 0.5) to exercise the fall-through without merging`);
  assert.strictEqual(ledger.facts.length, 2, 'applyWrite merged the fixture pair; the test needs two live rows');
  const topics = consolidate.buildTopics(ledger);
  assert.strictEqual(topics.length, 2, `two explicit subjects must stay two topics, got ${topics.length}: ${topics.map((t) => t.label).join(' | ')}`);
  const labels = new Set(topics.map((t) => t.label));
  for (const fact of ledger.facts) {
    assert.ok(labels.has(fact.topic), `fact.topic "${fact.topic}" names no topic after consolidation`);
  }
  return `overlap ${overlap.toFixed(3)} but kept ${topics.length} labelled topics`;
});

await check('a subject resolver groups facts written before subjects existed', () => {
  // Older ledgers have facts with no `topic`. `subjectOf` is what lets them
  // aggregate instead of staying 127-singleton fragmented forever.
  const ledger = { version: 1, seq: 0, facts: [], topics: [] };
  facts.applyWrite(ledger, { kind: 'fact', text: 'alpha one', source: 's1' });
  facts.applyWrite(ledger, { kind: 'fact', text: 'bravo two', source: 's2' });
  facts.applyWrite(ledger, { kind: 'fact', text: 'charlie three', source: 's3' });
  assert.strictEqual(facts.similarity('alpha one', 'bravo two') < facts.MERGE_THRESHOLD, true);
  const subjectOf = (fact) => (fact.sources?.includes('s1') || fact.sources?.includes('s2') ? 'shared subject' : '');
  const topics = consolidate.buildTopics(ledger, { subjectOf });
  const grouped = topics.find((topic) => topic.factIds.length === 2);
  assert.ok(grouped, `no grouped topic; sizes=${topics.map((t) => t.factIds.length).join(',')}`);
  assert.strictEqual(grouped.label, 'shared subject');
  return `${topics.length} topics, one holds ${grouped.factIds.length} facts by resolved subject`;
});

await check('factsFromDigest stamps the digest title as the subject', () => {
  const rows = consolidate.factsFromDigest({ title: '分析 Watt/302', decisions: ['用 hosts 劫持'], facts: [{ label: '签名', value: '自签根证书' }] }, 's9');
  assert.ok(rows.length >= 2, 'fixture produced too few facts');
  for (const row of rows) {
    assert.strictEqual(row.topic, '分析 Watt/302', `fact lost its subject: ${JSON.stringify(row.topic)}`);
    assert.strictEqual(row.source, 's9');
  }
  const untitled = consolidate.factsFromDigest({ decisions: ['no title here'] }, 's10');
  assert.strictEqual(untitled[0].topic, undefined, 'an untitled digest must not invent a subject');
  return `${rows.length} facts carry the digest title as subject`;
});

await check('every topic bullet cites the fact id it came from', () => {
  const ledger = seedLedger();
  const topics = consolidate.buildTopics(ledger);
  let bullets = 0;
  for (const topic of topics) {
    for (const line of topic.body.split('\n')) {
      if (!line.startsWith('- [') || line.includes('…')) continue;
      const match = /\^f\d{5}/.exec(line);
      assert.ok(match, `bullet without a fact id: ${line.slice(0, 60)}`);
      const id = match[0].slice(1);
      assert.ok(ledger.facts.some((fact) => fact.id === id), `cited id ${id} does not exist`);
      bullets += 1;
    }
  }
  assert.ok(bullets >= 4, `only ${bullets} bullets`);
  return `${bullets} traceable bullets`;
});

await check('consolidation is idempotent and keeps topic ids stable', () => {
  const ledger = seedLedger();
  const first = consolidate.buildTopics(ledger);
  ledger.topics = first;
  const second = consolidate.buildTopics(ledger);
  assert.strictEqual(second.length, first.length, `topic count drifted ${first.length} → ${second.length}`);
  assert.deepStrictEqual(second.map((t) => t.id), first.map((t) => t.id), 'topic ids changed between runs');
  for (let i = 0; i < first.length; i += 1) {
    assert.strictEqual(second[i].body, first[i].body, `topic ${first[i].id} body changed between identical runs`);
    assert.strictEqual(second[i].createdAt, first[i].createdAt, `topic ${first[i].id} createdAt changed`);
  }
  return `${first.length} topics, ids and bodies stable`;
});

await check('pruneTopics drops a topic whose facts were all superseded', () => {
  const ledger = seedLedger();
  ledger.topics = consolidate.buildTopics(ledger);
  const before = ledger.topics.length;
  for (const fact of ledger.facts) fact.validUntil = new Date().toISOString();
  const pruned = consolidate.pruneTopics(ledger);
  assert.strictEqual(ledger.topics.length, 0, 'empty topics survived pruning');
  return `${before} → 0 topics, removed ${pruned.removed}`;
});

await check('digest arrays become fact rows without a second model call', () => {
  const rows = consolidate.factsFromDigest({
    decisions: ['chose the multi-frame decoder'],
    facts: [{ label: 'StarGateModuleId', value: '420 (SVManager.cs:1463)' }, 'plain string fact'],
    openIssues: ['build-range fix needs a manual pass'],
    tags: ['unity'],
  }, 'session-x');
  const kinds = rows.map((row) => row.kind);
  assert.deepStrictEqual(kinds.sort(), ['decision', 'fact', 'fact', 'open'], `kinds=${kinds.join(',')}`);
  const labelled = rows.find((row) => row.text.includes('StarGateModuleId'));
  assert.ok(labelled.text.includes('420'), 'label/value pair lost its value');
  assert.ok(rows.every((row) => row.source === 'session-x'), 'source not propagated');
  return `${rows.length} facts`;
});

await check('a digest round-trips into the ledger (end to end)', async () => {
  const fresh = fs.mkdtempSync(path.join(sandbox, 'e2e-'));
  const digest = {
    decisions: ['Use the multi-frame decoder'],
    facts: [{ label: 'frame magic', value: '28 b5 2f fd' }],
    openIssues: ['verify against a 63 MB session'],
    tags: ['zstd'],
  };
  const first = await consolidate.ingestDigestFacts(fresh, digest, 'session-one');
  // Same knowledge, second session: must merge, not duplicate.
  const second = await consolidate.ingestDigestFacts(fresh, digest, 'session-two');
  assert.strictEqual(first.counts.ADD, 3, `first ingest ADD=${first.counts.ADD}`);
  assert.ok((second.counts.NOOP ?? 0) + (second.counts.UPDATE ?? 0) === 3, `second ingest counts=${JSON.stringify(second.counts)}`);
  const ledger = await facts.readFacts(fresh);
  assert.strictEqual(ledger.facts.length, 3, `duplicated facts: ${ledger.facts.length}`);
  assert.ok(ledger.facts.every((fact) => fact.sources.length === 2), 'sources did not accumulate');
  return `3 facts, each from 2 sessions`;
});

await check('recall finds a topic and its facts by free text', async () => {
  const fresh = fs.mkdtempSync(path.join(sandbox, 'recall-'));
  const digest = {
    decisions: ['面板语言按 documentElement.lang 现读，不用缓存'],
    facts: ['zstd 日志是多帧，要按 magic 切帧'],
    openIssues: [],
  };
  await consolidate.ingestDigestFacts(fresh, digest, 'session-a');
  const ledger = await facts.readFacts(fresh);
  ledger.topics = consolidate.buildTopics(ledger);
  await facts.writeFacts(fresh, ledger);

  const zh = consolidate.findTopics(ledger, '面板语言', {});
  assert.ok(zh.length >= 1, 'Chinese query matched no topic');
  const search = facts.searchFacts(ledger, 'zstd magic', {});
  assert.ok(search.length >= 1, 'latin query matched no fact');
  return `${zh.length} topic / ${search.length} fact hits`;
});

// ── topic tier gate ────────────────────────────────────────────────────────
await check('a topic is found by its own label, however long its body', async () => {
  // The tier used symmetric `similarity` over `label + body` with a 0.03 floor.
  // Dice divides by both lengths, so a two-character query is capped near
  // 2*2/(2 + body tokens) — and real topic bodies are long (p50 = 2401 chars).
  // Replaying the 67 live topics with a CJK label, one probe each (the first
  // two characters of the label's first CJK run — `slice(0,2)` would turn
  // "Unity …" into "Un", which is not a bigram, and every such probe fails for
  // a reason that has nothing to do with this scorer), **only 1 found itself**,
  // at 0.5 hits per query: the label was drowned by its own body. `coverage`
  // asks the other question ("how much of the query is here") and the same
  // replay finds 60 of 67.
  //
  // The body here is 400 distinct characters the query does not share, so the
  // old metric really does fall below its floor; a short or repetitive body
  // would let both metrics pass and the test would prove nothing.
  const alphabet = Array.from({ length: 400 }, (_, i) => String.fromCharCode(0x4e00 + i)).join('');
  const ledger = {
    facts: [],
    topics: [
      { id: 't1', label: '门禁与提交核查', body: alphabet },
      { id: 't2', label: '压电陶瓷实验数据整理', body: alphabet },
      { id: 't3', label: '字体商用授权核查', body: alphabet },
    ],
  };
  for (const topic of ledger.topics) {
    const query = topic.label.slice(0, 2);
    const hit = consolidate.findTopics(ledger, query, {});
    assert.ok(
      hit.some((row) => row.id === topic.id),
      `\"${query}\" did not find its own topic (${hit.length} hit(s))`
    );
  }
  // The floor must still reject a query about nothing — `coverage` alone would
  // let a single shared character through.
  const miss = consolidate.findTopics(ledger, '紫菜蛋花汤', {});
  assert.strictEqual(miss.length, 0, `a query about nothing matched ${miss.length} topic(s)`);
  return '3/3 labels find themselves, nonsense matches none';
});

// ── summary ────────────────────────────────────────────────────────────────
await check('every retrieval layer reads its floor from one place', async () => {
  // Three files used to each declare their own relevance floor: 0.5 for facts,
  // 0.35 for memories, 0.5 for topics. The loosest one silently became the real
  // policy, and adding a fourth layer meant inventing a fourth number. The
  // invariant is now structural — the constant is declared exactly once.
  const source = fs.readFileSync(path.join(here, '..', 'lib', 'relevance.js'), 'utf8');
  assert.ok(source.includes('export const MIN_RELEVANCE'), 'relevance.js must declare the floor');
  const others = ['lib/facts.js', 'lib/consolidate.js', 'index.js'];
  for (const file of others) {
    const text = fs.readFileSync(path.join(here, '..', file), 'utf8');
    assert.ok(!/^\s*(export )?const (MIN_RELEVANCE|MIN_MEMORY_RELEVANCE|TOPIC_MIN_RELEVANCE)\s*=/m.test(text),
      `${file} must not declare its own relevance floor`);
    assert.ok(text.includes('MIN_RELEVANCE'), `${file} must consume the shared floor`);
  }
  const all = others.map((file) => fs.readFileSync(path.join(here, '..', file), 'utf8')).join('\n');
  assert.ok(!all.includes('MIN_MEMORY_RELEVANCE'), 'the memory-only floor must be gone');
  assert.ok(!all.includes('TOPIC_MIN_RELEVANCE'), 'the topic-only floor must be gone');
  return `${others.length} layers share one floor, no private variants remain`;
});

// ── the ledger is read on every turn, so it is parsed once per change ──────
// Measured on this machine: facts.json is 3.4 MB and readFacts took 15 ms,
// almost all of it JSON.parse, on the automatic-recall path of every turn.
await check("an unchanged ledger is served from the cache", async () => {
  const cacheRoot = fs.mkdtempSync(path.join(sandbox, "cache-"));
  await facts.writeFacts(cacheRoot, { version: 1, updatedAt: null, seq: 1, facts: [], topics: [] });
  const first = await facts.readFacts(cacheRoot);
  const second = await facts.readFacts(cacheRoot);
  assert.strictEqual(second, first, "a second read must not re-parse an unchanged file");
  return "same object";
});

await check("writing the ledger drops the cache", async () => {
  const cacheRoot = fs.mkdtempSync(path.join(sandbox, "cache-w-"));
  await facts.writeFacts(cacheRoot, { version: 1, updatedAt: null, seq: 1, facts: [], topics: [] });
  const before = await facts.readFacts(cacheRoot);
  await facts.writeFacts(cacheRoot, { version: 1, updatedAt: null, seq: 2, facts: [], topics: [] });
  const after = await facts.readFacts(cacheRoot);
  assert.notStrictEqual(after, before, "the cache must not outlive its writer");
  assert.strictEqual(after.seq, 2, "the reader must see the new content");
  return "seq 1 -> 2";
});

// The mtime+size guard is the primary defence, but two writes can land in the
// same timestamp tick with the same byte length (seq 1 -> seq 2 is one byte).
// Nothing in a test can force that on NTFS, so the invalidation is pinned where it
// lives: directly after the rename that published the file.
await check("the write path drops the cache explicitly", async () => {
  const source = fs.readFileSync(path.join(here, "..", "lib", "facts.js"), "utf8");
  const marker = "await fs.rename(tmp, file);";
  const at = source.indexOf(marker);
  assert.ok(at > 0, "the write path no longer publishes through a rename");
  const after = source.slice(at, at + 400);
  assert.ok(after.includes("ledgerCache = null;"), "the cache must be dropped when the file is replaced");
  return "invalidation follows the rename";
});

await check("a mutating caller can ask for a private copy", async () => {
  const cacheRoot = fs.mkdtempSync(path.join(sandbox, "cache-f-"));
  await facts.writeFacts(cacheRoot, { version: 1, updatedAt: null, seq: 1, facts: [], topics: [] });
  const shared = await facts.readFacts(cacheRoot);
  const spare = await facts.readFacts(cacheRoot, { fresh: true });
  assert.notStrictEqual(spare, shared, "fresh must bypass the cache");
  spare.facts.push({ text: "only in the private copy" });
  const reread = await facts.readFacts(cacheRoot);
  assert.strictEqual(reread, shared, "the cached object is untouched");
  assert.strictEqual(reread.facts.length, 0, "a rejected mutation must not leak into the cache");
  return "isolated";
});

const failed = results.filter((entry) => !entry.ok);
console.log('');
if (failed.length > 0) {
  console.log(`${failed.length} check(s) failed:`);
  for (const entry of failed) console.log(`  - ${entry.name}: ${entry.error}`);
} else {
  console.log(`all ${results.length} checks passed`);
}
fs.rmSync(sandbox, { recursive: true, force: true });
process.exitCode = failed.length > 0 ? 1 : 0;

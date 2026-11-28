/**
 * Integration test for the four-tier working-memory layer and the self-cleanup
 * compaction pass.
 *
 * Loads the *real* plugin entry (`apply`) against a scratch store, drives it
 * through a minimal Cordis `ctx` stub so the registered agent tool is the
 * production tool, and checks the properties the memory rewrite is built on:
 *
 *   1. Recall searches four tiers coarse→fine: topics, facts, session
 *      memories, and original-transcript windows.
 *   2. A query that only exists in the archived transcript still returns the
 *      excerpt (the deep tier is reachable without scanning every archive).
 *   3. `content` returns excerpts by default and the full transcript on request.
 *   4. `compact` retires superseded facts past the retention window and
 *      keeps live facts, without an LLM call.
 *   5. The tool is named `working_memory` and the HTTP route is unchanged.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const load = (rel) => import(pathToFileURL(path.join(here, '..', rel)).href);

const index = await load('index.js');
const { writeMemory } = await load('lib/memory-store.js');
const { archiveTranscript, readArchivedTranscript, readContentIndex } = await load('lib/content-archive.js');

const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true });
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (error) {
    results.push({ name, ok: false, error: String(error?.message ?? error) });
    console.log(`  FAIL ${name} — ${error?.message ?? error}`);
    console.error(error?.stack ?? error);
  }
}

// Scratch store + minimal Cordis ctx stub.
const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-tiers-'));
// Two tools are registered now: `memory_recall` reads and `working_memory`
// manages. Capture by name — keeping the last registration would silently hand
// every call below to the read tool.
const registeredTools = new Map();
let toolDef = null;
let routeDef = null;
const cleanups = [];
const ctx = {
  get: () => null,
  provide: () => {},
  effect: (fn, label) => {
    const cleanup = fn();
    cleanups.push({ label, cleanup });
    return cleanup;
  },
  tools: {
    register: (def) => {
      registeredTools.set(def.name, def);
      if (def.name === 'working_memory') toolDef = def;
      return def;
    },
  },
  webServer: { register: (def) => { routeDef = def; return def; } },
  // The hook surface: `apply` registers an `agent/pre-step` listener and one
  // system-prompt section. This test does not drive them, it only needs the
  // registration to succeed.
  on: () => () => {},
  inject: () => {},
  slots: {},
};

const config = {
  storeDir: storeRoot,
  autoEnabled: false,
  cleanupMode: 'off',
  compactEnabled: true,
  compactIntervalMinutes: 720,
};
index.apply(ctx, config);
for (const { cleanup } of cleanups) { try { cleanup?.(); } catch { /* ignore */ } }
cleanups.length = 0;

assert.ok(toolDef, 'the working_memory tool must be registered');
const readDef = registeredTools.get('memory_recall');
assert.ok(readDef, 'the memory_recall tool must be registered');
// Reading and managing are two tools now. The checks below were written against
// one tool, so route the two read actions to the tool that owns them rather than
// teaching every call site a new surface.
const call = (action, args = {}) => {
  if (action === 'recall') return readDef.execute({ query: String(args.query ?? '') });
  if (action === 'content') {
    return readDef.execute({
      query: String(args.query ?? ''),
      mode: 'transcript',
      sessionId: Array.isArray(args.sessionIds) ? args.sessionIds[0] : undefined,
      full: args.full === true,
      limit: args.limit,
    });
  }
  return toolDef.execute({ action, ...args });
};

// Seed: one session with a digest memory and an archived transcript.
const sessionId = 'session-tiertest-0001';
const transcript = [
  '用户决定把归档会话提炼器重命名为工作记忆，并长期保留完整原文。',
  '随后确认以原文归档成功为前提，否则拒绝删除日志。',
  '调试时把 zstd 帧偏移量记为 28 b5 2f fd，方便手写解码器。',
  '顺便记一下引力透镜的成像公式。',
].join('\n');
await writeMemory(storeRoot, {
  sessionId,
  title: '记忆核心更换与重命名',
  summary: '把归档会话提炼器改名为工作记忆，并长期保留每个会话的完整原文。',
  decisions: ['显示层改名为工作记忆'],
  facts: ['以原文归档成功为前提'],
  openIssues: [],
  tags: ['记忆', '重命名'],
  createdAt: new Date().toISOString(),
  digestedAt: new Date().toISOString(),
  turns: 3,
  bytes: transcript.length,
  skillRefs: [],
});
await archiveTranscript(storeRoot, {
  sessionId,
  digestedAt: new Date().toISOString(),
  title: '记忆核心更换与重命名',
  cwd: '/tmp/tiertest',
  workspace: null,
  extracted: { sessionId, title: '记忆核心更换与重命名', cwd: '/tmp/tiertest', turns: 3, toolNames: ['bash'], fromSeq: 1, toSeq: 9, transcript },
});

// Seed a couple of facts through the same merge pipeline the digest uses.
await call('remember', { text: '工作记忆采用四层召回：主题、事实、会话记忆、原文摘录。', kind: 'fact', topic: '检索' });
await call('remember', { text: '长期保留完整原文，清理以原文归档成功为前提。', kind: 'fact', topic: '检索' });

await check('the tool is named working_memory', () => {
  assert.strictEqual(toolDef.name, 'working_memory');
  return 'name = working_memory';
});

await check('the http route base is unchanged', () => {
  assert.strictEqual(routeDef.path, '/api/dsh-archived-digest');
  assert.strictEqual(routeDef.kind, 'prefix');
  return routeDef.path;
});

await check('recall returns the four tiers coarse→fine', async () => {
  const out = await call('recall', { query: '工作记忆 原文归档' });
  assert.strictEqual(out.ok, true);
  assert.ok(out.topics.length > 0, 'a topic should match');
  assert.ok(out.facts.length > 0, 'a fact should match');
  assert.ok(out.memories.length > 0, 'a session memory should match');
  assert.ok(out.excerpts.length > 0, 'an archived transcript excerpt should match');
  assert.ok(out.excerpts.every((e) => typeof e.text === 'string' && e.text.length > 0), 'excerpts carry text');
  return `${out.topics.length} topic(s), ${out.facts.length} fact(s), ${out.memories.length} memory(ies), ${out.excerpts.length} excerpt(s)`;
});

await check('recall drills into the transcript for a term only present there', async () => {
  // The query may not appear in any shallow tier, or the assertion would pass
  // without the sweep ever running — which is exactly how it used to pass,
  // riding the old memory tier's "always return five" bug.
  const out = await call('recall', { query: 'zstd 帧偏移量' });
  assert.strictEqual(out.facts.length, 0, 'the fact tier must not answer this one');
  assert.strictEqual(out.memories.length, 0, 'the memory tier must not answer this one');
  assert.strictEqual(out.deepScan, true, 'the answer must come from the archive sweep');
  const joined = out.excerpts.map((e) => e.text).join(String.fromCharCode(10));
  assert.ok(joined.includes('28 b5 2f fd'), 'the deep tier must surface original wording');
  return `${out.excerpts.length} excerpt(s) via sweep`;
});

await check('sharing one common word is not a reason to sweep the archives', async () => {
  // The sweep is a fallback, so it must hold the same bar as the shallow tiers.
  // '量子引力波' shares exactly one bigram ('引力') with the transcript below;
  // treating that as a hit turns every nonsense query into a confident excerpt.
  const out = await call('recall', { query: '量子引力波' });
  assert.strictEqual(out.deepScan, false, 'one shared bigram must not trigger the sweep');
  assert.strictEqual(out.excerpts.length, 0, 'a near-miss must not produce an excerpt');
  return 'no sweep';
});
await check('a query whose words appear nowhere returns no memory and no excerpt', async () => {
  // The old memory score was hits/tokens, a ratio with no absolute floor, so
  // every query returned five memories — 技能合并 matched at ratios of 0.009 and
  // below — and nothing could tell a real match from a coincidence. This pins
  // the floor: a query made of words the store has never seen must return
  // nothing from any tier.
  const out = await call('recall', { query: '紫菜蛋花汤烘焙温度' });
  assert.strictEqual(out.ok, true);
  assert.strictEqual(out.memories.length, 0, `a nonsense query returned ${out.memories.length} memor(ies)`);
  assert.strictEqual(out.excerpts.length, 0, 'a nonsense query must not sweep the archives into an answer');
  assert.strictEqual(out.deepScan, false, 'the sweep must not run when the query matches nothing');
  return 'no memory, no excerpt, no sweep';
});

await check('a short query reaches a memory whose summary is about it', async () => {
  // The mirror image: the floor must not be so high that a two-word query
  // stops finding a long summary that genuinely covers it.
  const out = await call('recall', { query: '重命名' });
  assert.ok(out.memories.length > 0, 'a real query must still find its memory');
  return `${out.memories.length} memor(ies), top = ${String(out.memories[0].title).slice(0, 24)}`;
});

await check('the store overview is reachable without a query', async () => {
  // The read tool refuses an empty query on purpose — an untargeted lookup is
  // how the old ratio scorer produced confident nonsense. The overview lives on
  // the management tool instead.
  const out = await call('status');
  assert.strictEqual(out.ok, true);
  assert.ok(out.counts.memories >= 1);
  assert.ok(out.counts.archived >= 1);
  return `memories=${out.counts.memories}, archived=${out.counts.archived}`;
});

await check('content returns excerpts by default', async () => {
  const out = await call('content', { sessionIds: [sessionId], query: '重命名' });
  assert.strictEqual(out.ok, true);
  const row = out.results[0];
  assert.ok(row.excerpts.length > 0, 'excerpts are returned');
  assert.strictEqual(row.transcript, undefined, 'the full transcript is not returned by default');
  return `${row.excerpts.length} excerpt(s), ${row.chars} chars`;
});

await check('content returns the full transcript on request', async () => {
  const out = await call('content', { sessionIds: [sessionId], query: '重命名', full: true });
  const row = out.results[0];
  assert.strictEqual(row.transcript, transcript, 'full transcript round-trips');
  return `${row.chars} chars`;
});

await check('memories action honours the query', async () => {
  const all = await call('memories', { query: '' });
  const hit = await call('memories', { query: '重命名' });
  assert.ok(all.memories.length >= 1);
  assert.ok(hit.memories.every((m) => /重命名|工作记忆/.test(`${m.title ?? ''}${m.summary ?? ''}`)), 'query filters the result set');
  return `${all.memories.length} total → ${hit.memories.length} hit(s)`;
});

await check('archive round-trips and is idempotent', async () => {
  const first = await readArchivedTranscript(storeRoot, sessionId);
  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.transcript, transcript);
  const again = await archiveTranscript(storeRoot, {
    sessionId,
    digestedAt: new Date().toISOString(),
    title: '记忆核心更换与重命名',
    extracted: { sessionId, title: '记忆核心更换与重命名', turns: 3, fromSeq: 1, toSeq: 9, transcript },
  });
  assert.strictEqual(again.skipped, true, 'an unchanged transcript must not rewrite bytes');
  return 'readback + idempotent skip';
});

await check('the content tier is readable without a health endpoint', async () => {
  // `/health` used to carry these numbers as one more place duplicating the
  // snapshot; the archive tier is now read directly from `/content`.
  const out = await call('content', { query: '重命名' });
  assert.strictEqual(out.ok, true);
  assert.ok(out.total >= 1, 'content reports archived sessions');
  assert.ok(Array.isArray(out.results) && out.results.length >= 1, 'content returns readings');
  return `${out.total} archived session(s), ${out.results.length} result(s)`;
});

await check('compact keeps live facts and retires superseded ones past retention', async () => {
  // Supersede the second fact with a restatement through the merge pipeline.
  const before = await call('facts');
  const target = before.facts.find((f) => f.text.includes('以原文归档成功为前提'));
  assert.ok(target, 'the seeded fact is live before compaction');
  await call('remember', { text: '以原文归档成功为前提，否则拒绝删除日志。', kind: 'fact', topic: '检索' });

  const merged = await call('facts');
  const invalidated = merged.invalidated.filter((f) => f.text.includes('以原文归档成功为前提'));
  assert.ok(invalidated.length >= 1, 'the restatement supersedes the old row');

  // No retention window: nothing is retired.
  const keep = await call('compact', { retentionDays: 0 });
  assert.strictEqual(keep.retiredFacts, 0, 'retention 0 retires nothing');
  const keptRow = await call('facts');
  assert.ok(keptRow.invalidated.some((f) => f.text.includes('以原文归档成功为前提')), 'superseded row survives');

  // A retention window now retires it.
  const swept = await call('compact', { retentionDays: 1 });
  assert.ok(swept.retiredFacts >= 1, 'a retention window retires the superseded row');
  const after = await call('facts');
  assert.ok(!after.invalidated.some((f) => f.text.includes('以原文归档成功为前提')), 'the superseded row is gone');
  assert.ok(after.facts.length > 0, 'live facts remain');
  return `retired ${swept.retiredFacts} superseded fact(s), ${after.facts.length} live kept`;
});

await check('space builds the 3D graph with localized groups', async () => {
  const out = await call('space', {});
  assert.strictEqual(out.ok, true);
  assert.ok(Array.isArray(out.nodes) && out.nodes.length > 0, 'nodes exist');
  assert.ok(Array.isArray(out.edges), 'edges exist');
  const kinds = new Set(out.nodes.map((n) => n.kind));
  assert.ok(kinds.has('topic'), 'a topic node exists');
  assert.ok(kinds.has('refined'), 'a refined node exists');
  assert.ok(kinds.has('category'), 'a category node exists');
  const labels = (out.groups ?? []).map((g) => g.label);
  assert.ok(labels.includes('主题') && labels.includes('原始文档'), 'groups are localized');
  return `${out.nodes.length} nodes, ${out.edges.length} edges`;
});

// The 3D map needs a scene with genuine spread, not one tight ball, and labels
// that are words rather than paragraphs. The *canvas* geometry (projection, fit
// zoom, overlap suppression) is client arithmetic and is asserted in
// `scripts/clienttest.mjs` against the exported functions themselves — mirroring
// it here is how two earlier rounds validated geometry that wasn't running.
await check('the space graph spreads into a real 3D scene', async () => {
  // Seed a real cloud: the base fixture is six nodes, which cannot tell a
  // working layout from a collapsed one. Distinct subjects keep the topics
  // apart so the scene has genuine spread.
  for (let i = 0; i < 24; i += 1) {
    await call('remember', {
      text: `主题${i} 的第 ${i} 条经验：把第 ${i} 类失败归到第 ${i} 组，并记录第 ${i} 次复现的条件。`,
      kind: 'fact',
      topic: `主题${i % 8}`,
    });
  }
  const out = await call('space', { maxRefined: 400 });
  const nodes = out.nodes ?? [];
  assert.ok(nodes.length > 20, `the fixture graph needs a real cloud, got ${nodes.length} node(s)`);

  // Every axis must carry comparable extent. The earlier `sphereDir()` returned
  // `y` without multiplying by the radius, which squashed the scene into a thin
  // disc: everything still projected, so an absolute floor was not enough — the
  // mutated scene still spanned 86 units on `y` against 177 on `x`. Judge each
  // axis against the widest one instead. Measured: 155/177 = 0.88 healthy,
  // 86/177 = 0.49 with the radius dropped on `y`.
  const spread = (axis) => {
    const values = nodes.map((n) => Number(n[axis]) || 0);
    return Math.max(...values) - Math.min(...values);
  };
  const widest = Math.max(...['x', 'y', 'z'].map(spread));
  for (const axis of ['x', 'y', 'z']) {
    const ratio = spread(axis) / widest;
    assert.ok(ratio >= 0.6,
      `the scene must not be flat on ${axis}: ${spread(axis).toFixed(0)} of ${widest.toFixed(0)} units (${ratio.toFixed(2)})`);
  }

  // Labels are handles, not paragraphs; the full text lives in `body`.
  const long = nodes.filter((n) => String(n.label ?? '').length > 32);
  assert.strictEqual(long.length, 0, `labels must stay word-sized, ${long.length} are paragraphs`);
  const facts = nodes.filter((n) => n.kind === 'refined' && n.body);
  assert.ok(facts.length > 0, 'refined nodes keep their full text as body');

  // Distinguishable weights: a cloud where every word is the same size says nothing.
  // Check the fact tier alone — memories and topics having their own sizes would
  // otherwise hide a fact tier that is uniformly the same weight.
  const factNodes = nodes.filter((n) => n.kind === 'refined' && n.kindOf !== 'memory');
  const factSizes = new Set(factNodes.map((n) => (Number(n.size) || 4).toFixed(1)));
  assert.ok(factSizes.size >= 2, `fact sizes must vary, got ${factSizes.size} distinct value(s)`);
  return `${nodes.length} nodes, x/y/z spread ${spread('x').toFixed(0)}/${spread('y').toFixed(0)}/${spread('z').toFixed(0)}, ${factSizes.size} fact sizes`;
});

await check('organize runs the one-click tidy pass', async () => {
  const out = await call('organize', { retentionDays: 0 });
  assert.strictEqual(out.ok, true);
  assert.ok(out.before && out.after, 'before/after stats are returned');
  assert.ok(out.content && typeof out.content.sessions === 'number', 'content stats are returned');
  // `after.facts` is the full health object, not a count — print the live figure.
  return `retired ${out.retiredFacts}, ${out.after.facts?.live ?? '?'} live facts`;
});

await check('archive-idle never deletes and is idempotent', async () => {
  const out = await call('archive-idle', { days: 30 });
  assert.strictEqual(out.ok, true);
  assert.strictEqual(out.days, 30);
  assert.ok(Array.isArray(out.results), 'per-session results are returned');
  const again = await call('archive-idle', { days: 30 });
  assert.strictEqual(again.archived, 0, 'already-archived sessions are not re-archived');
  return `candidates=${out.candidates}, archived=${out.archived}`;
});

// ── the injected block is paid for every turn ─────────────────────────────
// Two measured defects: every block carried an empty rules heading (the recall
// block has a rules section even when no rule exists), and one session summary
// is 600-900 characters, so two of them consumed the whole per-turn budget.
await check("an empty rule set adds no heading to the block", async () => {
  const out = await call("recall", { query: "工作记忆 原文归档" });
  const sections = ["## Topics", "## Facts", "## Session memories", "## Original transcript excerpts"];
  assert.ok(sections.some((heading) => out.block.includes(heading)), "the block must still carry a section");
  assert.strictEqual(out.rules.active, 0, "the fixture must have no rules, or this check proves nothing");
  assert.ok(!out.block.includes("## 规则约束"), "an empty rules heading is pure noise");
  return `${out.block.length} chars, no empty heading`;
});

await check("a long session summary is clipped in the block", async () => {
  const longSummary = "这一段是用来把预算撑爆的摘要。".repeat(60);
  await writeMemory(storeRoot, {
    sessionId: "session-tiertest-long",
    title: "长摘要夹具",
    summary: longSummary,
    decisions: [], facts: [], openIssues: [], tags: ["夹具"],
    createdAt: new Date().toISOString(),
    digestedAt: new Date().toISOString(),
    turns: 1, bytes: longSummary.length, skillRefs: [],
  });
  const out = await call("recall", { query: "长摘要夹具" });
  const line = out.block.split('\n').find((row) => row.includes("session-tiertest-long"));
  assert.ok(line, "the memory should appear in the block");
  assert.ok(longSummary.length > 800, "the fixture must be long enough to need clipping");
  assert.ok(line.length <= 300, `a summary line must stay under the budget, got ${line.length}`);
  assert.ok(line.endsWith("…"), "the cut must be visible, not silent");
  return `${line.length} chars`;
});
process.exit(results.every((r) => r.ok) ? 0 : 1);

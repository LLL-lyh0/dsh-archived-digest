/**
 * Skill-recall tests: the ranker, the merge, and the two gates that keep it quiet.
 *
 * The stakes are one-sided. A recall that returns nothing costs one `skill_recall`
 * call; a recall that pads its output costs every turn of every session, which is
 * exactly the failure this replaced (a 16,001-character catalog per turn).
 * So most of these checks are about what must NOT come back.
 *
 * Usage: node scripts/skillrecall.mjs
 */
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const load = (rel) => import(pathToFileURL(path.join(here, '..', rel)).href);

const R = await load('lib/skill-recall.js');
const { recallLimits } = await load('index.js');
const { relevanceOf } = await load('lib/relevance.js');

const results = [];
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ name, ok: true });
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`  FAIL ${name} — ${error?.message ?? error}`);
  }
}

// ── the length gate ─────────────────────────────────────────────────────────

check('a two-character prompt is not a topic', () => {
  assert.strictEqual(R.shouldRecallSkills('继续'), false);
  assert.strictEqual(R.shouldRecallSkills('执行'), false);
});

check('a query at the floor length is accepted', () => {
  assert.strictEqual(R.shouldRecallSkills('技能目录注入'), true);
  assert.strictEqual(R.shouldRecallSkills('abcde'), false);
  assert.strictEqual(R.shouldRecallSkills('abcdef'), true);
});

check('an empty or whitespace prompt never recalls', () => {
  assert.strictEqual(R.shouldRecallSkills(''), false);
  assert.strictEqual(R.shouldRecallSkills('   '), false);
  assert.strictEqual(R.shouldRecallSkills(undefined), false);
});

// ── filler stripping ────────────────────────────────────────────────────────

check('spoken filler is removed from the scoring key', () => {
  const stripped = R.recallQuery('帮我看看这个 Unity 打包后粒子特效不显示是怎么回事');
  assert.ok(!stripped.includes('帮我'), stripped);
  assert.ok(!stripped.includes('看看'), stripped);
  assert.ok(!stripped.includes('这个'), stripped);
  assert.ok(stripped.includes('Unity'), stripped);
  assert.ok(stripped.includes('粒子特效'), stripped);
});

check('a query that is nothing but filler falls back to the original', () => {
  const original = '帮我看看这个';
  assert.strictEqual(R.recallQuery(original), original);
});

// ── the ranker ──────────────────────────────────────────────────────────────

const candidates = [
  { name: 'unity-mesh-invisible', description: 'Unity 粒子特效 不显示 渲染 mesh 排查', whenToUse: '粒子特效不显示时', source: 'store' },
  { name: 'tauri-android-build', description: 'Windows 上构建 Tauri 2 Android 打包产物', whenToUse: 'tauri android 构建失败', source: 'registry' },
  { name: 'unrelated-thing', description: '关于某种完全无关的数据库连接池调优', whenToUse: '从来不', source: 'store' },
];

check('an on-topic query returns the matching skill first', () => {
  const rows = R.rankSkillCandidates(candidates, 'Unity 粒子特效 不显示 渲染');
  assert.ok(rows.length >= 1, 'no hit');
  assert.strictEqual(rows[0].name, 'unity-mesh-invisible');
});

check('an off-topic query returns nothing rather than the least-bad rows', () => {
  const rows = R.rankSkillCandidates(candidates, '紫菜蛋花汤 怎么做 才好喝');
  assert.deepStrictEqual(rows, []);
});

check('the floor is applied, not merely used for sorting', () => {
  // A partial match: only "Unity" of the query's five bigram units is present
  // (1/5 = 0.20 for the bigram metric; the loose character metric finds 2 of 6
  // — "Unity" and the 子 inside 粒子 — so the score is 0.33). Still under a 0.5
  // floor, so it must be dropped even though it is the best-scoring row.
  const partial = R.rankSkillCandidates(candidates, 'Unity 量子引力波', { floor: 0.5 });
  assert.deepStrictEqual(partial, []);
  // Control: the same query with the floor lowered does surface it, which proves
  // the assertion above was the floor's doing and not an empty candidate set.
  const lowered = R.rankSkillCandidates(candidates, 'Unity 量子引力波', { floor: 0.1 });
  assert.ok(lowered.length > 0, 'control returned nothing');
  assert.strictEqual(lowered[0].name, 'unity-mesh-invisible');
});

check('an unspaced Chinese request is scored on characters, not bigrams', () => {
  // Written the way a user writes: 「帮我看看 Unity 网格旋转坐标占格判定不准的问题」,
  // four keywords and no spaces. The bigram metric keeps only the bigrams that
  // survive inside the candidate (网格/旋转/坐标/占格) and loses every bigram that
  // crosses a word boundary, so it lands under the floor; characters keep the
  // sentence and clear it. Both numbers are asserted so the failure says which.
  const query = '帮我看看 Unity 网格旋转坐标占格判定不准的问题';
  const text = 'Unity 模型的网格定位与旋转表现，包括坐标换算和占格面积';
  const key = R.recallQuery(query);
  const precise = relevanceOf(key, text);
  const loose = R.looseCoverage(key, text);
  assert.ok(loose > precise + 0.2, `loose ${loose.toFixed(3)} vs relevance ${precise.toFixed(3)}`);
  assert.ok(precise < 0.5, `relevance ${precise.toFixed(3)} is not under the 0.5 floor`);
  const rows = R.rankSkillCandidates([{ name: 'unity-grid-occupancy', description: text, source: 'store' }], query);
  assert.strictEqual(rows.length, 1, `dropped by the floor — loose ${loose.toFixed(3)} relevance ${precise.toFixed(3)}`);
});

check('loose coverage stays under the floor for an unrelated request', () => {
  const loose = R.looseCoverage('紫菜蛋花汤 怎么做', 'Unity 模型的网格定位与旋转表现，包括坐标换算和占格面积');
  assert.ok(loose < 0.5, `loose ${loose.toFixed(3)}`);
});
check('the cap is respected', () => {
  const many = [];
  for (let i = 0; i < 20; i += 1) {
    many.push({ name: `skill-${i}`, description: 'Unity 粒子特效 不显示 渲染 mesh 排查', source: 'store' });
  }
  const rows = R.rankSkillCandidates(many, 'Unity 粒子特效 不显示 渲染', { floor: 0, max: 3 });
  assert.strictEqual(rows.length, 3, `${rows.length} rows`);
});

check('a max of zero returns nothing', () => {
  const rows = R.rankSkillCandidates(candidates, 'Unity 粒子特效 不显示 渲染', { floor: 0, max: 0 });
  assert.deepStrictEqual(rows, []);
});

check('ranking is deterministic for equal scores', () => {
  const tied = [
    { name: 'b-skill', description: 'Unity 粒子特效 渲染', source: 'store' },
    { name: 'a-skill', description: 'Unity 粒子特效 渲染', source: 'store' },
  ];
  const first = R.rankSkillCandidates(tied, 'Unity 粒子特效 渲染', { floor: 0 }).map((r) => r.name);
  const second = R.rankSkillCandidates([...tied].reverse(), 'Unity 粒子特效 渲染', { floor: 0 }).map((r) => r.name);
  assert.deepStrictEqual(first, second);
  assert.deepStrictEqual(first, ['a-skill', 'b-skill']);
});

check('a candidate with no description is skipped', () => {
  const rows = R.rankSkillCandidates([{ name: 'empty', description: '', whenToUse: '' }], 'Unity 粒子特效', { floor: 0 });
  assert.deepStrictEqual(rows, []);
});

// ── the merge ───────────────────────────────────────────────────────────────

check('registry and store are unioned', () => {
  const merged = R.mergeSkillCandidates(
    [{ name: 'a', description: 'from registry' }],
    { b: { description: 'from store' } },
  );
  assert.deepStrictEqual(merged.map((m) => m.name).sort(), ['a', 'b']);
});

check('a name in both keeps the registry copy', () => {
  const merged = R.mergeSkillCandidates(
    [{ name: 'same', description: 'registry text' }],
    { same: { description: 'store text' } },
  );
  assert.strictEqual(merged.length, 1);
  assert.strictEqual(merged[0].source, 'registry');
  assert.strictEqual(merged[0].description, 'registry text');
});

check('store-only entries are marked as store so the caller knows where to load them', () => {
  const merged = R.mergeSkillCandidates([], { only: { description: 'x' } });
  assert.strictEqual(merged[0].source, 'store');
});

check('a malformed store entry cannot crash the merge', () => {
  const merged = R.mergeSkillCandidates([], { bad: null, good: { description: 'y' }, '': { description: 'z' } });
  assert.deepStrictEqual(merged.map((m) => m.name), ['good']);
});

// ── rendering ───────────────────────────────────────────────────────────────

check('store-only rows are labelled in the rendered line', () => {
  const lines = R.renderSkillRecall([{ name: 'x', description: 'd', source: 'store' }]);
  assert.ok(lines[0].includes('库内存档'), lines[0]);
  assert.ok(lines[0].includes('`x`'), lines[0]);
});

check('a long description is clipped', () => {
  const lines = R.renderSkillRecall([{ name: 'x', description: 'y'.repeat(500), source: 'registry' }], { descriptionChars: 40 });
  assert.ok(lines[0].length < 120, `${lines[0].length} chars`);
});

// ── limits ──────────────────────────────────────────────────────────────────

check('settings supply the floor and cap', () => {
  const limits = recallLimits({ skillRecallFloor: 0.42, skillRecallMax: 7 });
  assert.strictEqual(limits.floor, 0.42);
  assert.strictEqual(limits.max, 7);
});

check('an unreadable floor falls back to the module default instead of disabling it', () => {
  // NaN would make `score >= floor` always false (silent total suppression) and
  // an out-of-range value would do the same; both must fall back.
  assert.strictEqual(recallLimits({}).floor, R.RECALL_FLOOR);
  assert.strictEqual(recallLimits({ skillRecallFloor: 'nonsense' }).floor, R.RECALL_FLOOR);
  assert.strictEqual(recallLimits({ skillRecallFloor: 5 }).floor, R.RECALL_FLOOR);
});

check('a tool call may raise the cap but not past the hard ceiling', () => {
  assert.strictEqual(recallLimits({}, 12).max, 12);
  assert.strictEqual(recallLimits({}, 500).max, 50);
  assert.strictEqual(recallLimits({ skillRecallMax: 3 }, 9).max, 9);
});

check('the cap is never zero', () => {
  assert.ok(recallLimits({ skillRecallMax: 0 }).max >= 1);
});

const failed = results.filter((entry) => !entry.ok);
if (failed.length === 0) {
  console.log(`\nall ${results.length} checks passed`);
} else {
  console.log(`\n${failed.length} of ${results.length} checks FAILED:`);
  for (const entry of failed) console.log(`  - ${entry.name}`);
}
process.exitCode = failed.length === 0 ? 0 : 1;

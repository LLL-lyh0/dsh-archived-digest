/**
 * Catalogue curation tests: what is retired, what is merged, and what must survive.
 *
 * The stakes are lopsided. Retiring a delegation-protocol retelling costs nothing —
 * nineteen other skills say the same thing. Retiring the skill someone actually
 * loads, or a DSH plugin-engineering lesson this user needs weekly, is a real loss.
 * Merging two skills that only share vocabulary buries one lesson inside a
 * wrong-topic home. So most of these checks are about the guards, not the deletions.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const load = (rel) => import(pathToFileURL(path.join(here, '..', rel)).href);

const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'ad-curate-'));
// Point the mirror root at the scratch directory before the store module loads, so
// nothing here can write to the real `$DSH_HOME/skills`.
process.env.DSH_ARCHIVED_DIGEST_SKILLS = path.join(scratch, 'skills');

const { planCuration, applyCuration, isDelegationMeta, shouldPublish, PROCEDURE_FLOOR, STRONG_SCORE } = await load('lib/skill-curate.js');
const { skillSimilarity } = await load('lib/skill-match.js');
const { writeSkill, readSkillIndex } = await load('lib/memory-store.js');

const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true });
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`  FAIL ${name} — ${error?.message ?? error}`);
  }
}

const delegation = (slug) => ({
  slug,
  title: 'Delegated review with unbound tools',
  description: '在被委托做记忆审查但 mnemon_* 工具绑定缺失时，如何判定闸门能力、保住证据、并以 skipped 结果诚实收尾',
  whenToUse: 'A delegated review finds the mnemon tools unbound.',
  steps: ['List the bound tools.', 'Report skipped instead of writing.'],
  pitfalls: ['Do not fabricate a memory write.'],
});

const engineering = {
  slug: 'dsh-plugin-click-404-debug',
  title: 'DSH plugin click returns 404',
  description: '与 mnemon 无关：插件面板点击请求 404 时先查路由前缀与宿主是否加载了客户端半包。',
  steps: ['Read the registered routes.', 'Compare the client bundle base URL.'],
  pitfalls: ['Do not add a route without registering the client half.'],
};

const index = (entries) => ({ version: 1, updatedAt: '2026-11-27T00:00:00.000Z', entries });

await check('a delegation-protocol retelling nobody loaded is retired', async () => {
  const plan = planCuration(index({ 'delegated-review-a': delegation('delegated-review-a') }), {});
  assert.deepStrictEqual(plan.retire.map((row) => row.slug), ['delegated-review-a']);
});

await check('the same retelling is kept once somebody loaded it', async () => {
  const plan = planCuration(index({ 'delegated-review-a': delegation('delegated-review-a') }), {
    'delegated-review-a': { loads: 2 },
  });
  assert.deepStrictEqual(plan.retire, []);
});

await check('a DSH plugin-engineering skill is never retired, loaded or not', async () => {
  const plan = planCuration(index({ 'dsh-plugin-click-404-debug': engineering }), {});
  assert.deepStrictEqual(plan.retire, []);
  assert.strictEqual(isDelegationMeta(engineering, 0), false);
});

await check('the plan is pure — deciding changes nothing on disk', async () => {
  const before = await fs.readdir(scratch);
  planCuration(index({ 'delegated-review-a': delegation('delegated-review-a') }), {});
  const after = await fs.readdir(scratch);
  assert.deepStrictEqual(after.sort(), before.sort());
});

await check('retirement is reported with a reason', async () => {
  const plan = planCuration(index({ 'mnemon-review-b': delegation('mnemon-review-b') }), {});
  assert.deepStrictEqual(plan.retire[0].reason, 'delegation-meta');
});

// Two skills that teach the same thing in different words: near-identical steps.
const twinA = {
  slug: 'unity-scene-reload-state-restore',
  title: 'restore state after a scene reload',
  description: '会话内状态在 LoadScene 重载同一场景后丢失，落盘并在 Start 末尾恢复。',
  steps: [
    'Serialize the state to disk on change.',
    'Read it back in the first frame after the reload.',
    'Skip the restore when the saved scene differs.',
  ],
  pitfalls: ['Do not restore before the scene objects exist.', 'Do not persist scene-local object references across the reload.'],
};
const twinB = {
  slug: 'unity-scene-reload-session-state-persist',
  title: 'persist session state across a scene reload',
  description: '会话内状态在 LoadScene 重载同一场景后丢失，落盘并在 Start 末尾恢复。',
  steps: [
    'Write the state to disk when it changes.',
    'Load it back on the first frame after the reload.',
    'Skip the restore if the saved scene differs.',
  ],
  pitfalls: ['Do not restore before the scene objects exist.', 'Do not cache the scene name across a reload.'],
};

await check('skills written the same way are folded', async () => {
  const plan = planCuration(index({ [twinA.slug]: twinA, [twinB.slug]: twinB }), {});
  assert.strictEqual(plan.merges.length, 1);
  const cluster = plan.merges[0];
  assert.deepStrictEqual([cluster.keep, ...cluster.drop].sort(), [twinA.slug, twinB.slug].sort());
});

// High vocabulary overlap, disjoint procedures: the git-remote trap. Measured at
// similarity 0.498 / step coverage 0.095 — above the merge threshold, far below the
// procedure floor, which is exactly the band the floor exists to hold back.
const vocabA = {
  slug: 'unity-prefab-variant-architecture-tracing',
  title: 'trace how a prefab variant is assembled',
  description: '一套预制体是否由同一基座 Prefab Variant 派生：基座组件、Variant 覆盖字段、运行时注入，沿链还原数据驱动结构，并记录每一层差异的来源与影响面。',
  whenToUse: ['需要判断一组预制体是否共享同一基座，或需要还原模块系统的数据驱动链路时使用。'],
  steps: [
    'Open the base prefab and list every component on it.',
    'Diff each variant against that base and note the overrides.',
    'Map every overridden field to the code that reads it.',
    'Write the layer table into the report with line evidence.',
  ],
  pitfalls: ['不要因为字段出现在检视面板里就认定它被 Variant 覆盖。'],
  verification: ['报告列出每一层与它覆盖的字段。'],
};
const vocabB = {
  slug: 'unity-prefab-variant-export-rebuild',
  title: 'rebuild exported prefabs from their variants',
  description: '一套预制体是否由同一基座 Prefab Variant 派生：基座组件、Variant 覆盖字段、运行时注入，沿链还原数据驱动结构，并记录每一层差异的来源与影响面。',
  whenToUse: ['需要判断一组预制体是否共享同一基座，或需要还原模块系统的数据驱动链路时使用。'],
  steps: [
    'Export the base bundle to the staging folder.',
    'Unpack each variant into a folder of its own.',
    'Rewrite asset paths after unpacking so nothing dangles.',
    'Reimport the result and assert the counts match.',
  ],
  pitfalls: ['不要因为字段出现在检视面板里就认定它被 Variant 覆盖。'],
  verification: ['报告列出每一层与它覆盖的字段。'],
};

await check('shared vocabulary without shared steps is not merged', async () => {
  const plan = planCuration(index({ [vocabA.slug]: vocabA, [vocabB.slug]: vocabB }), {});
  assert.strictEqual(plan.merges.length, 0, JSON.stringify(plan.merges));
  // Guard the guard: the pair has to reach the merge threshold in the first place,
  // otherwise this check passes because nothing ever clustered and proves nothing.
  assert.ok(plan.pairs >= 1, `the fixture pair must cluster, got ${plan.pairs} pair(s)`);
});

await check('the survivor is the topical centre, not the longest skill', async () => {
  // Three skills in one chain: the ends only meet through the middle. The wordiest
  // member is an end, so "most detail wins" and "closest to everyone wins" disagree —
  // which is the whole reason this pass re-picks the survivor.
  const left = {
    slug: 'unity-late-created-layer-state-sync',
    title: 'sync state for a layer created late',
    description: '对象晚于首帧创建时层状态没有同步，新对象沿用旧状态。补一个日志，补一个探针，再补一次计数。',
    steps: [
      'Detect creation after the first frame.',
      'Re-apply the layer state to the new object.',
      'Log every re-application with the object name.',
      'Add a probe that counts re-applications.',
      'Assert the probe reports one per new object.',
      'Print the probe table when the count differs.',
    ],
    pitfalls: ['Do not assume every object exists at start.'],
    verification: ['The probe reports one re-application per new object.'],
  };
  const mid = {
    slug: 'unity-lazy-object-state-sync',
    title: 'sync state for an object created late',
    description: '对象晚于首帧创建时层状态没有同步，新对象沿用旧状态。重新应用并计数。',
    steps: [
      'Detect creation after the first frame.',
      'Re-apply the layer state to the new object.',
      'Count the re-application so a regression is visible.',
    ],
    pitfalls: ['Do not assume every object exists at start.'],
  };
  const right = {
    slug: 'unity-settled-layer-state-reapply',
    title: 're-apply layer state once an object settles',
    description: '对象晚于首帧创建时层状态没有同步，新对象沿用旧状态。等它稳定后再应用。',
    steps: [
      'Detect creation after the first frame.',
      'Wait until the object settles.',
      'Re-apply the layer state to the new object.',
      'Count the re-application so a regression is visible.',
    ],
    pitfalls: ['Do not assume every object exists at start.'],
    verification: ['A settled object reports one re-application.'],
  };
  const fixture = { [left.slug]: left, [mid.slug]: mid, [right.slug]: right };
  const plan = planCuration(index(fixture), {});
  assert.ok(plan.merges.length >= 1, JSON.stringify(plan.merges));
  const cluster = plan.merges[0];
  const members = [cluster.keep, ...cluster.drop];
  const total = (slug) => members
    .filter((other) => other !== slug)
    .reduce((sum, other) => sum + skillSimilarity(fixture[slug], fixture[other]), 0);
  const centre = members.slice().sort((a, b) => total(b) - total(a))[0];
  assert.strictEqual(cluster.keep, centre, members.map((slug) => `${slug}:${total(slug).toFixed(3)}`).join(' '));
  assert.ok(members.length >= 2);
  const first = planCuration(index(fixture), {}).merges[0].keep;
  const second = planCuration(index({ [right.slug]: right, [mid.slug]: mid, [left.slug]: left }), {}).merges[0].keep;
  assert.strictEqual(first, second);
});

await check('retirement happens before the fold, so a doomed skill is not the keeper', async () => {
  const doomed = { ...delegation('delegated-review-a'), ...twinA, slug: 'delegated-review-a' };
  const plan = planCuration(index({ 'delegated-review-a': doomed, [twinA.slug]: twinA, [twinB.slug]: twinB }), {});
  assert.ok(plan.retire.some((row) => row.slug === 'delegated-review-a'));
  for (const cluster of plan.merges) {
    assert.ok(![cluster.keep, ...cluster.drop].includes('delegated-review-a'), JSON.stringify(cluster));
  }
});

await check('the floors are calibrated below what the matcher can actually reach', async () => {
  // stepCoverage tops out around 0.5 catalogue-wide, so a floor of 0.5 could only
  // ever fire on a re-clone of the same skill. Guard the calibration itself.
  assert.ok(PROCEDURE_FLOOR > 0.2 && PROCEDURE_FLOOR < 0.5, String(PROCEDURE_FLOOR));
  assert.ok(STRONG_SCORE > PROCEDURE_FLOOR && STRONG_SCORE < 0.75, String(STRONG_SCORE));
});

// --- applying for real, on the scratch store -----------------------------------
const applyRoot = path.join(scratch, 'store');
await fs.mkdir(applyRoot, { recursive: true });
await writeSkill(applyRoot, delegation('delegated-review-live'), { foldInto: false });
await writeSkill(applyRoot, twinA, { foldInto: false });
await writeSkill(applyRoot, twinB, { foldInto: false });
const liveIndex = await readSkillIndex(applyRoot);

await check('applying archives the retired skill instead of deleting it', async () => {
  const outcome = await applyCuration(applyRoot, liveIndex, {});
  assert.ok(outcome.retired.includes('delegated-review-live'), JSON.stringify(outcome.retired));
  const trash = await fs.readdir(path.join(applyRoot, 'skill-trash'));
  assert.ok(trash.some((name) => name.startsWith('delegated-review-live')), trash.join(','));
  const after = await readSkillIndex(applyRoot);
  assert.ok(!after.entries['delegated-review-live']);
});

await check('applying folds the duplicate and keeps one entry', async () => {
  const after = await readSkillIndex(applyRoot);
  const survivors = [twinA.slug, twinB.slug].filter((slug) => after.entries[slug]);
  assert.strictEqual(survivors.length, 1, survivors.join(','));
});

await check('the fold carries the merged lesson, not just the name', async () => {
  const after = await readSkillIndex(applyRoot);
  const slug = [twinA.slug, twinB.slug].find((name) => after.entries[name]);
  const entry = after.entries[slug];
  // The loser's unique pitfalls have to land in the survivor. A merge that only kept
  // the name would shrink the catalog while losing the reason the loser existed.
  const carried = JSON.stringify(entry.pitfalls ?? []);
  assert.ok(carried.includes('cache the scene name'), carried);
  assert.ok(carried.includes('persist scene-local object references'), carried);
});

// A distilled skill that only restates the delegation protocol should never reach
// the catalogue: writing it and retiring it on the next compact costs a mirror
// slot and a prompt line in between, and digesting those sessions produces one
// every time.
await check('a delegation retelling is not published at all', () => {
  assert.equal(shouldPublish({ name: 'mnemon-delegated-review-with-unbound-tools', title: 'Mnemon 委派审查：工具未绑定' }), false);
  assert.equal(shouldPublish({ name: 'delegated-memory-review-tool-availability-gate' }), false);
});

await check('a real engineering lesson is published even when it mentions the bridge', () => {
  assert.equal(shouldPublish({
    name: 'dsh-plugin-click-404-debug',
    title: '插件点击 404，但 mnemon 桥是好的',
    description: 'Triage a click that 404s in the DSH plugin panel while the mnemon bridge is healthy.',
  }), true);
});

const failed = results.filter((row) => !row.ok);
console.log('');
if (failed.length === 0) {
  console.log(`all ${results.length} checks passed`);
} else {
  console.log(`${failed.length} of ${results.length} checks FAILED:\n${failed.map((row) => `  - ${row.name}`).join('\n')}`);
  process.exitCode = 1;
}
await fs.rm(scratch, { recursive: true, force: true });

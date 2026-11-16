/**
 * Tests for the skill duplicate matcher.
 *
 * The stakes are asymmetric: a false merge silently destroys a lesson the agent
 * could have used, while a false non-merge merely leaves one extra catalog entry
 * costing tokens. So every assertion here is written to fail *loudly* on an
 * over-eager matcher, and the fixtures are the real pairs this store actually
 * produced rather than invented ones.
 *
 * Run with `node scripts/skillmatchtest.mjs`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  skillBody,
  skillHead,
  stepCoverage,
  skillSimilarity,
  findSkillDuplicates,
  bestHomeFor,
  SKILL_DUPLICATE_THRESHOLD,
  SKILL_AUTO_MERGE_THRESHOLD,
} from '../lib/skill-match.js';
import { readSkillIndex, writeSkill } from '../lib/memory-store.js';

let passed = 0;
const failures = [];
/**
 * Accept either a boolean or a thunk.
 *
 * A thunk is run inside the guard so an `assert` failure is reported as a failed
 * check instead of taking the process down — and, more importantly, so a check
 * written as `check(name, () => { ... })` cannot pass merely because a function
 * object is truthy. That mistake made five of six mutations go unnoticed the first
 * time this file was written.
 */
function check(name, condition, detail = '') {
  let ok = false;
  let note = detail;
  try {
    ok = typeof condition === 'function' ? condition() !== false : condition === true;
  } catch (error) {
    ok = false;
    note = String(error?.message ?? error);
  }
  if (ok) { passed += 1; console.log(`  ok   ${name}${note ? ` — ${note}` : ''}`); }
  else { failures.push(name); console.log(`  FAIL ${name}${note ? ` — ${note}` : ''}`); }
}

/** The three git-commit skills this store actually produced, verbatim shape. */
const GIT_A = {
  slug: 'git-commit-cjk-message-safety',
  title: 'git-commit-cjk-message-safety',
  description: '避免通过 heredoc 向 git commit -m 传递中文导致的字符损坏。',
  whenToUse: '提交信息含中文或其他非 ASCII 字符，且通过 shell heredoc 传入时。',
  steps: [
    '把提交信息写入临时文件，用 git commit -F <file> 或 --amend -F <file> 提交',
    '提交后扫描 commit message 中 U+FFFD 的数量，应为 0',
    '若发现损坏，用 --amend -F 修正而非新建提交',
  ],
  pitfalls: ['损坏往往只有几个汉字，肉眼扫过容易漏', '损坏发生在 shell/终端层，git 本身不报错'],
  verification: ['U+FFFD 数量为 0', 'git log -1 --format=%B 逐字比对预期文本'],
};
const GIT_B = {
  slug: 'git-commit-message-encoding-safety',
  title: 'git-commit-message-encoding-safety',
  description: '避免非 ASCII 提交信息在 shell heredoc 中被损坏，并能检测与修复已经损坏的提交。',
  whenToUse: '提交信息含中文等非 ASCII 字符；git log 里出现问号或乱码；使用 git commit -m 配合 heredoc。',
  steps: [
    '把提交信息写入临时文件（UTF-8）',
    '用 git commit -F <file> 提交，或对已有提交用 git commit --amend -F <file>',
    '检查损坏：统计 message 中 U+FFFD 数量应为 0',
  ],
  pitfalls: ['heredoc 传给 git commit -m 时会静默损坏个别汉字', '损坏不一定可见，必须显式统计 U+FFFD'],
  verification: ['U+FFFD 数量: 0', 'git status 工作区干净'],
};
/** A genuinely different lesson that shares vocabulary with the pair above. */
const UNRELATED = {
  slug: 'unity-mobile-pinch-zoom-fix',
  title: 'unity-mobile-pinch-zoom-fix',
  description: '定位并修复 Unity 移动端双指缩放的死区丢帧与量程缺陷。',
  whenToUse: '移动端双指缩放手感不对：起步丢帧、缩放太慢、或焦点漂移。',
  steps: ['把触摸死区从绝对值改为相对上一帧的位移', '把灵敏度量程按屏幕尺寸归一化'],
  pitfalls: ['死区用绝对值会让慢速手势永远不触发'],
  verification: ['慢速捏合也能连续缩放'],
};
/** The two handover skills this store actually produced: same procedure, names paraphrased apart. */
const HANDOVER_A = {
  "slug": "resume-dsh-handover-session",
  "title": "resume-dsh-handover-session",
  "description": "在上下文交接后安全恢复工作：先读原文恢复待办，再用门禁、git 状态与编译结果核实真实进度，最后产出计划等用户确认。",
  "whenToUse": "收到 dsh-session-handoff 交接包、上下文摘要被截断，或需要接续旧会话但不确定哪些工作已完成/已提交时。",
  "steps": [
    "读取交接文档原文（如 handover-09b8399a-20261021-153721.md），不要依赖上下文里的截断摘要。",
    "从“最近用户消息”的最后一条确定交接待办；若摘要不足以判断进度，先询问而不是猜测推进。",
    "运行项目门禁脚本（如 _zhican/gates 下的 check_motion_single_writer.py 等），记录 PASS/FAIL/SKIP 数量与失败项。",
    "检查 git status/diff，区分“已修复”与“已提交”，确认改动文件数量是否与交接清单一致。",
    "验证未提交改动能编译，并核对关键不变量（如单写者通道、preset mask）后再形成结论。",
    "查找并分析上次会话留下的验证日志（如 preset 4 批量测试日志），把它作为计划依据。",
    "产出下一步计划并请用户确认，确认前不继续改代码。"
  ],
  "pitfalls": [
    "交接摘要可能被截断或由视觉模型生成而不准确；任何细节引用前必须 read 原文文件核对。",
    "门禁全部 PASS 不代表工作已提交；必须单独检查 git 状态，否则会把未提交修复误当成已完成。",
    "不要因为门禁通过就跳过编译验证和关键不变量核查。",
    "交接纪律要求先确认再行动；直接推进可能重复已完成工作或改错方向。"
  ],
  "verification": [
    "门禁输出明确显示 11 PASS / 0 FAIL / 4 SKIP 或等价结果。",
    "git diff 只包含预期改动，且能指出哪些修复尚未提交。",
    "未提交代码通过编译验证，关键失败项（MotionCommit.ReadRowPos/ReadRowDir/ReadRowRot 的 RowRefAt 通道）不再触发门禁失败。",
    "下一步计划已明确列出并等待用户确认。"
  ]
};
const HANDOVER_B = {
  "slug": "resume-dsh-session-handoff",
  "title": "resume-dsh-session-handoff",
  "description": "从 dsh-session-handoff 交接包可靠接续 Unity 工程工作，避免采信过时摘要或被误导到错误待办。",
  "whenToUse": "收到 .dsh/handoff/*.md 交接包或 text2img 摘要，需要接手继续编码时。",
  "steps": [
    "先读交接包引用的原始全文（token-optimizer 的 text2img-originals 路径）或交接 .md 本身，不要只看视觉摘要。",
    "记录工作目录、git 分支、原会话 id、交接触发时的上下文占用。",
    "直接跑 _zhican/gates/ 下整套门禁并统计 PASS/FAIL/SKIP，不要相信交接包写的「某门禁 FAIL」。",
    "编译检查工作树，确认干净。",
    "git status / git diff 盘点未提交的在途改动，逐项审查 diff 本身。",
    "找到计划/spec 的退出标准与偏差登记表，确认剩余工作范围后再动手改。"
  ],
  "pitfalls": [
    "交接包里的待办可能已被前序编辑解决，盲目重做会浪费时间。",
    "摘要失真会引向错误文件或错误结论；任何细节引用前必须 read 原文核对。",
    "跳过对未提交 diff 的审查会漏掉在途引入的真实 bug。"
  ],
  "verification": [
    "门禁套件输出 0 FAIL（例如此次 11 PASS / 0 FAIL / 4 SKIP）。",
    "编译无错误。",
    "git diff 已逐项阅读并记录。"
  ]
};

check('the body is the lesson, not the name', () => {
  const body = skillBody(GIT_A);
  assert.ok(body.includes('U+FFFD'), 'the description/steps must be in the body');
  assert.ok(!body.includes('git-commit-cjk-message-safety'), 'the slug must not be');
  assert.ok(!skillBody({ slug: 'only-a-name' }).includes('only-a-name'), 'a name-only skill has no body');
  assert.ok(skillHead(GIT_A).includes(GIT_A.slug), 'the head is where the name lives');
});

check('a duplicate pair scores high on the lesson', () => {
  const score = skillSimilarity(GIT_A, GIT_B);
  assert.ok(score >= SKILL_AUTO_MERGE_THRESHOLD, `expected >= ${SKILL_AUTO_MERGE_THRESHOLD}, got ${score.toFixed(3)}`);
  return `${score.toFixed(3)}`;
});

check('an unrelated skill is not a duplicate', () => {
  assert.ok(skillSimilarity(GIT_A, UNRELATED) < SKILL_DUPLICATE_THRESHOLD, 'vocabulary overlap alone must not flag');
  return String(skillSimilarity(GIT_A, UNRELATED).toFixed(3));
});

check('a paraphrase of the same procedure is caught even when the names differ', () => {
  // The old heading-only detector scored the real pair 0.072, because a model
  // paraphrased both titles and both descriptions. Comparing the lesson puts it at
  // 0.514 — above the report threshold, below auto-merge. That band is deliberate:
  // the two skills differ in their per-project specifics (which gates, which
  // invariants), so they are worth *showing* as a possible duplicate, not worth
  // folding together unattended.
  const score = skillSimilarity(HANDOVER_A, HANDOVER_B);
  assert.ok(score >= SKILL_DUPLICATE_THRESHOLD, `expected >= ${SKILL_DUPLICATE_THRESHOLD}, got ${score.toFixed(3)}`);
  assert.ok(score < SKILL_AUTO_MERGE_THRESHOLD, `a merely-similar pair must not auto-merge, got ${score.toFixed(3)}`);
  return `${score.toFixed(3)} · reported, not merged`;
});

check('step coverage is two-way, so a narrow skill is not a duplicate of a broad one', () => {
  const narrow = { slug: 'narrow', steps: ['Read the magic bytes', 'Skip the frame header'] };
  const broad = { slug: 'broad', steps: ['Read the magic bytes', 'Skip the frame header', 'Stop at the tail frame', 'Validate the CRC'] };
  // Every step of `narrow` appears in `broad`, so one-way coverage is 1.0. Taking
  // the minimum is what stops a special case from being mistaken for the whole
  // discipline.
  assert.ok(stepCoverage(narrow, broad) < 0.85, `two-way coverage should be well under 1, got ${stepCoverage(narrow, broad).toFixed(3)}`);
  assert.strictEqual(stepCoverage({ steps: [] }, broad), 0, 'no steps means no opinion, not a perfect match');
});

check('clusters are built with union-find, not pairwise merges', () => {
  // Three mutually-similar skills. Merging pairwise in score order would leave two
  // different outcomes depending on which pair went first; clustering must always
  // produce one survivor with two drops.
  const index = { entries: {
    a: { ...GIT_A, slug: 'a' },
    b: { ...GIT_B, slug: 'b' },
    c: { ...GIT_A, slug: 'c', description: GIT_A.description, steps: [...GIT_A.steps, 'extra step'] },
  } };
  const out = findSkillDuplicates(index);
  assert.strictEqual(out.merges.length, 1, `expected one cluster, got ${JSON.stringify(out.merges)}`);
  assert.strictEqual(out.merges[0].drop.length, 2, 'the cluster should absorb both duplicates');
  return `${out.merges[0].keep} absorbed ${out.merges[0].drop.join(',')}`;
});

check('the cluster survivor is the most detailed skill, deterministically', () => {
  // Two copies of one lesson where the second has an extra step. They must still
  // clear auto-merge (differing by one added step does not change what is taught),
  // and the one with more detail must win.
  const lean = { ...GIT_A, slug: 'lean' };
  const fuller = { ...GIT_A, slug: 'fuller', steps: [...GIT_A.steps, '用 --amend -F 修正而不是新建提交'] };
  const index = { entries: { lean, fuller } };
  const forward = findSkillDuplicates(index);
  assert.strictEqual(forward.merges.length, 1, `expected one cluster, got ${JSON.stringify(forward.merges)}`);
  assert.strictEqual(forward.merges[0].keep, 'fuller', `the fuller skill must survive, got ${forward.merges[0].keep}`);
  const reversed = findSkillDuplicates({ entries: { fuller, lean } });
  assert.deepStrictEqual(forward.merges, reversed.merges, 'the result must not depend on index order');
});

check('a pair below the report threshold is not even mentioned', () => {
  const index = { entries: { a: { ...GIT_A, slug: 'a' }, b: { ...UNRELATED, slug: 'b' } } };
  const out = findSkillDuplicates(index);
  assert.strictEqual(out.pairs.length, 0, 'unrelated skills must not appear in the report');
  assert.strictEqual(out.merges.length, 0);
});

check('bestHomeFor only ever names an existing skill', () => {
  const index = { entries: { 'git-commit-cjk-message-safety': GIT_A } };
  const home = bestHomeFor({ name: 'git commit heredoc trouble', ...GIT_B, slug: 'some-new-name' }, index);
  assert.ok(home !== null, 'a near-duplicate should have a home');
  assert.ok(index.entries[home.slug] !== undefined, 'the home must already exist in the index');
  // A brand-new lesson has nowhere to go.
  assert.strictEqual(bestHomeFor(UNRELATED, index), null, 'an unrelated skill must not be folded anywhere');
  // A skill identical in name to the candidate is not its own home.
  assert.strictEqual(bestHomeFor({ ...GIT_A }, { entries: { 'git-commit-cjk-message-safety': GIT_A } }), null,
    'a skill must not be folded into itself');
});

// ── write-time folding, through the real store ──────────────────────────────
const storeRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'skillmatch-'));
process.env.DSH_ARCHIVED_DIGEST_SKILLS = await fs.mkdtemp(path.join(os.tmpdir(), 'skillmatch-mirror-'));
try {
  const first = await writeSkill(storeRoot, { ...GIT_A, name: GIT_A.slug, slug: undefined }, { sessionId: 's1' });
  check('the first skill is created normally', first?.foldedFrom === null, String(first?.slug));

  const second = await writeSkill(storeRoot, { ...GIT_B, name: GIT_B.slug, slug: undefined }, { sessionId: 's2' });
  check('the second (duplicate) skill folds into the first instead of adding an entry',
    second?.foldedFrom === 'git-commit-message-encoding-safety' && second?.slug === 'git-commit-cjk-message-safety',
    `${second?.foldedFrom} → ${second?.slug}`);
  const afterFold = await readSkillIndex(storeRoot);
  check('folding leaves exactly one catalog entry', Object.keys(afterFold.entries).length === 1,
    `${Object.keys(afterFold.entries).length} entries`);
  check('the folded lesson keeps the second session as corroboration',
    (afterFold.entries['git-commit-cjk-message-safety']?.sources ?? []).includes('s2'),
    JSON.stringify(afterFold.entries['git-commit-cjk-message-safety']?.sources));

  const optedOut = await writeSkill(storeRoot, { ...GIT_B, name: 'a-deliberate-sibling', slug: undefined },
    { sessionId: 's3', foldInto: false });
  const afterOptOut = await readSkillIndex(storeRoot);
  check('foldInto:false really does create a sibling', Object.keys(afterOptOut.entries).length === 2 && optedOut?.foldedFrom === null,
    `${Object.keys(afterOptOut.entries).length} entries`);

  const unrelated = await writeSkill(storeRoot, { ...UNRELATED, name: UNRELATED.slug, slug: undefined }, { sessionId: 's4' });
  const afterUnrelated = await readSkillIndex(storeRoot);
  check('a different lesson is still its own entry',
    afterUnrelated.entries['unity-mobile-pinch-zoom-fix'] !== undefined && unrelated?.foldedFrom === null,
    `${Object.keys(afterUnrelated.entries).length} entries`);
} finally {
  await fs.rm(storeRoot, { recursive: true, force: true });
}

// ── removal archives, never deletes ─────────────────────────────────────────
// Automatic merging makes this the load-bearing guarantee: a wrong merge has to be
// recoverable, or an unattended pass can destroy a lesson outright.
const archiveRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'skillarchive-'));
const archiveMirror = await fs.mkdtemp(path.join(os.tmpdir(), 'skillarchive-mirror-'));
process.env.DSH_ARCHIVED_DIGEST_SKILLS = archiveMirror;
try {
  const store = await import('../lib/memory-store.js');
  await store.writeSkill(archiveRoot, { ...GIT_A, name: 'doomed-skill', slug: undefined }, { sessionId: 's1' });
  const archived = await store.removeSkill(archiveRoot, 'doomed-skill');
  check('removing a skill archives it instead of deleting it',
    typeof archived?.archivedTo === 'string' && archived.archivedTo.length > 0, archived?.archivedTo ?? 'no archive path');
  const kept = archived?.archivedTo
    ? await fs.readFile(path.join(archived.archivedTo, 'SKILL.md'), 'utf8').catch(() => null)
    : null;
  check('the archived copy still has the lesson in it',
    typeof kept === 'string' && kept.includes('U+FFFD'), kept === null ? 'archive missing' : 'readable');
  const index = await readSkillIndex(archiveRoot);
  check('the catalog no longer lists the removed skill', index.entries['doomed-skill'] === undefined,
    Object.keys(index.entries).join(',') || '(empty)');

  // The explicit purge path is the only one allowed to skip the archive.
  await store.writeSkill(archiveRoot, { ...GIT_A, name: 'purged-skill', slug: undefined }, { sessionId: 's1' });
  const purged = await store.removeSkill(archiveRoot, 'purged-skill', { purge: true });
  check('purging skips the archive by design', purged?.archivedTo === null, String(purged?.archivedTo));
} finally {
  await fs.rm(archiveRoot, { recursive: true, force: true });
  await fs.rm(archiveMirror, { recursive: true, force: true });
}

// ── a merged survivor keeps every lesson and every source ───────────────────
// A merge writes the losers' steps into the survivor through `writeSkill`, whose
// dedupe only knows about `sessionId`. Unless the loser's sources are passed
// explicitly they are dropped, and the survivor then looks like a single-session
// lesson — which weakens it in every later ranking and merge decision.
const mergeRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'skillmerge-'));
process.env.DSH_ARCHIVED_DIGEST_SKILLS = await fs.mkdtemp(path.join(os.tmpdir(), 'skillmerge-mirror-'));
try {
  const store = await import('../lib/memory-store.js');
  const sc = await import('../lib/selfcheck.js');
  await store.writeSkill(mergeRoot, { ...GIT_A, name: GIT_A.slug, slug: undefined }, { sessionId: 'sess-a', foldInto: false });
  await store.writeSkill(mergeRoot, { ...GIT_B, name: GIT_B.slug, slug: undefined }, { sessionId: 'sess-b', foldInto: false });
  const pre = await store.readSkillIndex(mergeRoot);
  const clusters = (await import('../lib/skill-match.js')).findSkillDuplicates(pre).merges;
  check('the fixture produces one cluster', clusters.length === 1, JSON.stringify(clusters.map((c) => c.keep)));
  await sc.mergeSkills(mergeRoot, pre, clusters, { apply: true });
  const post = await store.readSkillIndex(mergeRoot);
  const survivor = post.entries[clusters[0].keep];
  check('one entry remains after the merge', Object.keys(post.entries).length === 1, Object.keys(post.entries).join(','));
  check('the survivor carries both sessions as evidence',
    (survivor?.sources ?? []).includes('sess-a') && (survivor?.sources ?? []).includes('sess-b'),
    JSON.stringify(survivor?.sources));
  const survivorSteps = new Set((survivor?.steps ?? []).map((s) => String(s).trim().toLowerCase()));
  const lostSteps = [...new Set([...GIT_A.steps, ...GIT_B.steps])]
    .filter((step) => !survivorSteps.has(String(step).trim().toLowerCase()));
  check('no distinct step is lost in the merge', lostSteps.length === 0, lostSteps.join(' | ') || 'all carried');
} finally {
  await fs.rm(mergeRoot, { recursive: true, force: true });
}

console.log(`\n${passed}/${passed + failures.length} checks passed`);
if (failures.length > 0) { console.log('\nfailures:'); for (const f of failures) console.log(`  - ${f}`); process.exitCode = 1; }

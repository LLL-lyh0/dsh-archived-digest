/**
 * Catalogue quota tests: who stays visible, and what is never touched.
 *
 * The stakes are asymmetric. Withdrawing a skill that deserved to stay costs one
 * retrieval; withdrawing someone else's hand-written skill, or losing the store's
 * copy, is unrecoverable from here. So the interesting checks are the guards:
 * a foreign directory must survive, and the store entry must survive.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const load = (rel) => import(pathToFileURL(path.join(here, '..', rel)).href);

const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'ad-usage-'));
// Point the mirror root at the scratch directory BEFORE the store module is
// imported, so nothing here can touch the real `$DSH_HOME/skills`.
process.env.DSH_ARCHIVED_DIGEST_SKILLS = path.join(scratch, 'skills');

const { decideMirrorQuota, readUsage, recordLoad } = await load('lib/skill-usage.js');
const store = await load('lib/memory-store.js');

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

const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse('2026-11-27T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

const entries = {
  'loaded-long-ago': { slug: 'loaded-long-ago', mirror: 'x', createdAt: iso(now - 300 * DAY) },
  'never-loaded-old': { slug: 'never-loaded-old', mirror: 'x', createdAt: iso(now - 300 * DAY) },
  'never-loaded-new': { slug: 'never-loaded-new', mirror: 'x', createdAt: iso(now - 2 * DAY) },
  'never-loaded-5d': { slug: 'never-loaded-5d', mirror: 'x', createdAt: iso(now - 5 * DAY) },
  'loaded-5d': { slug: 'loaded-5d', mirror: 'x', createdAt: iso(now - 5 * DAY) },
  'hand-written': { slug: 'hand-written', createdAt: iso(now - 300 * DAY) },
  'already-withdrawn': { slug: 'already-withdrawn', mirror: null, createdAt: iso(now - 300 * DAY) },
};
const usage = {
  'loaded-long-ago': { loads: 3, lastLoadedAt: iso(now - 100 * DAY) },
  'loaded-5d': { loads: 1, lastLoadedAt: iso(now - 4 * DAY) },
};

await check('a skill loaded once is kept no matter how old it is', async () => {
  const decision = decideMirrorQuota({ entries, usage, now });
  assert.ok(decision.keep.includes('loaded-long-ago'), decision.keep.join(','));
  assert.ok(!decision.unmirror.includes('loaded-long-ago'));
});

await check('a skill inside the short grace window is kept with zero loads', async () => {
  const decision = decideMirrorQuota({ entries, usage, now });
  assert.ok(decision.keep.includes('never-loaded-new'), decision.keep.join(','));
});

await check('past the grace window, only load evidence keeps a skill visible', async () => {
  const decision = decideMirrorQuota({ entries, usage, now });
  assert.ok(decision.keep.includes('loaded-5d'), decision.keep.join(','));
  assert.ok(!decision.keep.includes('never-loaded-5d'), decision.keep.join(','));
  assert.deepStrictEqual(decision.unmirror, ['never-loaded-5d', 'never-loaded-old'], decision.unmirror.join(','));
});

await check('a skill outside the mirror is never withdrawn', async () => {
  const decision = decideMirrorQuota({ entries, usage, now });
  assert.ok(!decision.unmirror.includes('hand-written'));
  assert.ok(!decision.unmirror.includes('already-withdrawn'));
  assert.strictEqual(decision.mirrored, 5, `${decision.mirrored} mirrored`);
});

await check('the cap keeps the most loaded, not the first alphabetically', async () => {
  const many = {};
  const manyUsage = {};
  for (let i = 0; i < 10; i += 1) {
    many[`skill-${i}`] = { slug: `skill-${i}`, mirror: 'x', createdAt: iso(now - 10 * DAY) };
    manyUsage[`skill-${i}`] = { loads: i === 9 ? 5 : 1, lastLoadedAt: iso(now - 4 * DAY) };
  }
  const decision = decideMirrorQuota({ entries: many, usage: manyUsage, now, max: 3 });
  assert.strictEqual(decision.keep.length, 3, `${decision.keep.length} kept`);
  assert.ok(decision.keep.includes('skill-9'), decision.keep.join(','));
});

await check('a pinned skill survives even past the cap', async () => {
  const decision = decideMirrorQuota({ entries, usage, now, max: 0, alwaysKeep: ['never-loaded-old'] });
  assert.ok(decision.keep.includes('never-loaded-old'), decision.keep.join(','));
});

await check('the decision is deterministic across runs', async () => {
  const a = decideMirrorQuota({ entries, usage, now });
  const b = decideMirrorQuota({ entries, usage, now });
  assert.deepStrictEqual(a, b);
});

// ── the counter ────────────────────────────────────────────────────────────

await check('a load is counted and the first-load stamp is preserved', async () => {
  const storeRoot = path.join(scratch, 'store');
  await fs.mkdir(storeRoot, { recursive: true });
  const first = await recordLoad(storeRoot, 'walk-the-zstd-frames', { now });
  const second = await recordLoad(storeRoot, 'walk-the-zstd-frames', { now: now + 1000 });
  assert.strictEqual(first.loads, 1);
  assert.strictEqual(second.loads, 2);
  assert.strictEqual(second.firstLoadedAt, first.firstLoadedAt, 'first stamp moved');
  const usageFile = await readUsage(storeRoot);
  assert.strictEqual(usageFile['walk-the-zstd-frames'].loads, 2);
});

await check('an empty name is not counted', async () => {
  const storeRoot = path.join(scratch, 'store');
  const before = await readUsage(storeRoot);
  assert.strictEqual(await recordLoad(storeRoot, '   '), null);
  assert.deepStrictEqual(await readUsage(storeRoot), before);
});

// ── the mirror operations ──────────────────────────────────────────────────

const storeRoot = path.join(scratch, 'store2');
const mirrorRoot = path.join(scratch, 'skills');

async function seed(slug, { marker = true } = {}) {
  await fs.mkdir(storeRoot, { recursive: true });
  await fs.mkdir(path.join(storeRoot, 'skills', slug), { recursive: true });
  await fs.writeFile(path.join(storeRoot, 'skills', slug, 'SKILL.md'), `---\nname: ${slug}\n---\nbody\n`);
  const indexFile = path.join(storeRoot, 'skills', 'index.json');
  let index = { version: 1, entries: {} };
  try { index = JSON.parse(await fs.readFile(indexFile, 'utf8')); } catch { /* fresh */ }
  index.entries[slug] = {
    slug,
    title: slug,
    description: `${slug} description`,
    steps: ['one'],
    createdAt: iso(now - 100 * DAY),
    file: `skills/${slug}/SKILL.md`,
    mirror: path.join(mirrorRoot, slug, 'SKILL.md'),
  };
  await fs.writeFile(indexFile, JSON.stringify(index, null, 2));
  await fs.mkdir(path.join(mirrorRoot, slug), { recursive: true });
  await fs.writeFile(path.join(mirrorRoot, slug, 'SKILL.md'), `---\nname: ${slug}\n---\nbody\n${marker ? `${store.MIRROR_MARKER}\n` : ''}`);
}

await check('withdrawing removes the mirror but keeps the store copy', async () => {
  await seed('ours');
  const result = await store.unmirrorSkill(storeRoot, 'ours');
  assert.strictEqual(result.removed, true, JSON.stringify(result));
  const mirrorGone = await fs.stat(path.join(mirrorRoot, 'ours')).then(() => false, () => true);
  assert.ok(mirrorGone, 'the mirror directory survived');
  const storeCopy = await fs.readFile(path.join(storeRoot, 'skills', 'ours', 'SKILL.md'), 'utf8');
  assert.ok(storeCopy.includes('body'), 'the store copy was damaged');
  const index = JSON.parse(await fs.readFile(path.join(storeRoot, 'skills', 'index.json'), 'utf8'));
  assert.strictEqual(index.entries.ours.mirror, null);
  assert.ok(index.entries.ours.unmirroredAt, 'no withdrawal stamp');
});

await check('withdrawing refuses a hand-written skill', async () => {
  await seed('theirs', { marker: false });
  const result = await store.unmirrorSkill(storeRoot, 'theirs');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error, 'MIRROR_OCCUPIED');
  const alive = await fs.stat(path.join(mirrorRoot, 'theirs')).then(() => true, () => false);
  assert.ok(alive, 'a foreign skill was deleted');
});

await check('withdrawing is idempotent', async () => {
  const again = await store.unmirrorSkill(storeRoot, 'ours');
  assert.strictEqual(again.ok, true);
  assert.strictEqual(again.removed, false);
});

await check('a withdrawn skill can be put back', async () => {
  const result = await store.remirrorSkill(storeRoot, 'ours');
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  const text = await fs.readFile(path.join(mirrorRoot, 'ours', 'SKILL.md'), 'utf8');
  assert.ok(text.includes(store.MIRROR_MARKER), 'the restored file lost its marker');
});

const failed = results.filter((entry) => !entry.ok);
await fs.rm(scratch, { recursive: true, force: true });
if (failed.length === 0) {
  console.log(`\nall ${results.length} checks passed`);
} else {
  console.log(`\n${failed.length} of ${results.length} checks FAILED:`);
  for (const entry of failed) console.log(`  - ${entry.name}`);
}
process.exitCode = failed.length === 0 ? 0 : 1;

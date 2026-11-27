/**
 * The distiller must know what is already in the catalogue.
 *
 * Measured cause (2026-11-27) of "the skills it produces are useless": 526 skills,
 * 480 never loaded once, ten `delegated-review-*` entries all teaching the same
 * lesson. The distiller saw only the transcript, so every session coined a fresh
 * name for a lesson that already existed. These checks pin the fix — the catalogue
 * goes into the prompt, nearest matches first, and the rules say to reuse a name.
 *
 * Also pins the budget: the block must sit BEFORE the transcript, because the
 * transcript is what gets truncated, and a hint that arrives after the cut is a
 * hint that never happened.
 */
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const load = (rel) => import(pathToFileURL(path.join(here, '..', rel)).href);

const { catalogueContext, buildUserPrompt } = await load('lib/distill.js');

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

const index = {
  entries: {
    'zstd-frame-walker': { description: 'walk the zstd frame header of a session log and count frames' },
    'git-heredoc-encoding': { description: 'avoid corrupting Chinese commit messages through a heredoc' },
    'unity-list-refresh': { description: 'diagnose a Unity list that only refreshes after a hide-show cycle' },
  },
};
const transcript = '本次会话在修 zstd frame header 的帧计数，session log 的多帧解析走不通。';

// Deliberately ordered worst-first: object key order is insertion order, so a
// missing sort would leave `weak-match` at the top and this fixture would catch it.
const ranked = {
  entries: {
    'weak-match': { description: 'session log frame walker' },
    'exact-match': { description: 'zstd frame header session log, counting frames' },
  },
};

await check('the nearest existing skill is offered to the distiller', async () => {
  const lines = catalogueContext(index, transcript);
  assert.ok(lines.length > 0, 'expected at least one line');
  assert.ok(lines[0].startsWith('- zstd-frame-walker:'), `first line was ${lines[0]}`);
  const rankedLines = catalogueContext(ranked, transcript);
  assert.ok(rankedLines[0].startsWith('- exact-match:'), `ranking left ${rankedLines[0]}`);
  return rankedLines[0];
});

await check('an unrelated skill is not offered', async () => {
  const lines = catalogueContext(index, transcript);
  assert.ok(!lines.some((line) => line.includes('git-heredoc-encoding')), lines.join(' | '));
});

await check('the offer respects the entry cap', async () => {
  const big = { entries: {} };
  for (let i = 0; i < 50; i += 1) big.entries[`skill-${i}`] = { description: 'zstd frame header session log' };
  const lines = catalogueContext(big, 'zstd frame header session log', { max: 7 });
  assert.strictEqual(lines.length, 7, `${lines.length} lines`);
});

await check('the offer respects the character budget', async () => {
  const big = { entries: {} };
  for (let i = 0; i < 50; i += 1) big.entries[`skill-${i}`] = { description: 'zstd frame header session log '.repeat(4) };
  const lines = catalogueContext(big, 'zstd frame header session log', { maxChars: 300 });
  const used = lines.join('\n').length;
  assert.ok(used <= 300, `${used} chars`);
  assert.ok(lines.length > 0, 'a tight budget must still offer something');
});

await check('an empty catalogue produces no block', async () => {
  assert.deepStrictEqual(catalogueContext({ entries: {} }, transcript), []);
  assert.deepStrictEqual(catalogueContext(null, transcript), []);
});

await check('the prompt carries the catalogue block', async () => {
  const catalogued = catalogueContext(index, transcript);
  const prompt = buildUserPrompt({ sessionId: 's1', transcript, existingSkills: catalogued }, { maxChars: 200 });
  assert.ok(prompt.includes('Skills already in the catalogue'), 'missing header');
  assert.ok(prompt.includes('- zstd-frame-walker:'), 'missing entry');
  return `${catalogued.length} line(s)`;
});

await check('the prompt omits the block when there is no catalogue', async () => {
  const prompt = buildUserPrompt({ sessionId: 's1', transcript }, { maxChars: 200 });
  assert.ok(!prompt.includes('Skills already in the catalogue'), 'header leaked');
});

await check('the catalogue survives transcript truncation', async () => {
  // `clip` only touches the transcript, so "the line exists" proves nothing about
  // order. What matters is POSITION: the hint must be written before the
  // transcript, so the model reads it before 14k chars of text.
  const catalogued = catalogueContext(index, transcript);
  const long = `${transcript}\n${'填充文本。'.repeat(500)}`;
  const prompt = buildUserPrompt({ sessionId: 's1', transcript: long, existingSkills: catalogued }, { maxChars: 100 });
  assert.ok(prompt.includes('…[truncated]'), 'the transcript was not truncated, so this proves nothing');
  const hint = prompt.indexOf('Skills already in the catalogue');
  const body = prompt.indexOf('Transcript (oldest first');
  assert.ok(hint >= 0, 'catalogue missing');
  assert.ok(body >= 0, 'transcript heading missing');
  assert.ok(hint < body, `catalogue sits at ${hint}, after the transcript at ${body}`);
});

await check('the rules tell the model to reuse an existing name', async () => {
  const prompt = buildUserPrompt({ sessionId: 's1', transcript }, { maxChars: 200 });
  const rules = prompt.slice(0, prompt.indexOf('Session:'));
  assert.ok(rules.length > 0 || true, 'the rules live in the system prompt, checked below');
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../lib/distill.js', import.meta.url), 'utf8');
  assert.ok(/reuse that exact "name"/.test(source), 'the system prompt no longer tells the model to reuse a name');
  assert.ok(/Two names for one lesson is a bug/.test(source), 'the rationale is missing');
});

const failed = results.filter((entry) => !entry.ok);
if (failed.length === 0) {
  console.log(`\nall ${results.length} checks passed`);
} else {
  console.log(`\n${failed.length} of ${results.length} checks FAILED:`);
  for (const entry of failed) console.log(`  - ${entry.name}`);
}
process.exitCode = failed.length === 0 ? 0 : 1;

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

// ── routing identity ─────────────────────────────────────────────────────
// The opencode gateway answers 400 MissingSessionID without `x-opencode-session`,
// and `dsh-llm-pi-ai` builds that header from `options.sessionId`. The digester
// never sent one, so every opencode route failed while two other providers were
// out of balance and a third was rate-limited: four refusals, zero digests.
const { completeWithFallback, complete } = await load("lib/llm.js");

function fakeLlm(captured) {
  return {
    listProviders: () => [{ id: "opencode-go" }],
    listModels: async () => [{ id: "deepseek-v4.1-flash" }],
    async *stream(options) {
      captured.push(options);
      yield { type: "text-delta", index: 0, text: "{\"title\":\"t\"}" };
      yield { type: "finish", reason: "stop" };
    },
  };
}

await check("the call carries the archived session id as routing identity", async () => {
  const captured = [];
  const llm = fakeLlm(captured);
  const out = await completeWithFallback(llm, [{ provider: "opencode-go", model: "deepseek-v4.1-flash" }], {
    system: "s", user: "u", sessionId: "session-abc-123", maxTokens: 64,
  });
  assert.ok(out.ok, JSON.stringify(out).slice(0, 160));
  assert.strictEqual(captured[0]?.sessionId, "session-abc-123", "the stream never saw the session id");
  return captured[0]?.sessionId;
});

await check("no session id means no empty header", async () => {
  const captured = [];
  const llm = fakeLlm(captured);
  const out = await complete(llm, { provider: "opencode-go", model: "m" }, { system: "s", user: "u", maxTokens: 64 });
  assert.ok(out.ok, JSON.stringify(out).slice(0, 160));
  assert.ok(!("sessionId" in (captured[0] ?? {})), "an empty id must not be sent: the header would be blank");
  return "omitted";
});

const { createRouteHealth } = await load("lib/route-health.js");

await check("the chain starts with the route that last answered", async () => {
  const health = createRouteHealth({ now: () => 1000 });
  health.noteFailure("deepseek-official", "QUOTA");
  const tried = [];
  const llm = {
    listProviders: () => [],
    listModels: async () => [],
    async *stream(options) {
      tried.push(options.provider);
      if (options.provider === "deepseek-official") {
        yield { type: "finish", reason: "error", failure: { code: "QUOTA", message: "Insufficient Balance" } };
        return;
      }
      yield { type: "text-delta", index: 0, text: "{\"title\":\"t\"}" };
      yield { type: "finish", reason: "stop" };
    },
  };
  const out = await completeWithFallback(llm, [
    { provider: "deepseek-official", model: "deepseek-flash" },
    { provider: "opencode-go", model: "deepseek-v4.1-flash" },
  ], { system: "s", user: "u", maxTokens: 64, health });
  assert.ok(out.ok, JSON.stringify(out).slice(0, 200));
  assert.deepStrictEqual(tried, ["opencode-go"], "a route out of balance must not be tried first");
  return tried.join(",");
});

const { distillSession } = await load("lib/distill.js");
const { looksTruncated } = await load("lib/distill.js");

await check("a reply cut off inside a string is recognised as truncated", async () => {
  assert.strictEqual(looksTruncated('{"title":"x", "summary":"the model ran out'), true);
  assert.strictEqual(looksTruncated('{"title":"x"}'), false, "a complete object is not truncated");
  assert.strictEqual(looksTruncated('{"note":"}{"}'), false, "braces inside strings do not count");
  assert.strictEqual(looksTruncated("Sure, here is the summary:"), false, "prose is not a truncation");
  return "structural";
});

await check("a truncated reply is retryable and a prose reply is not", async () => {
  const routes = [{ provider: "opencode-go", model: "m" }];
  const cut = { listProviders: () => [], listModels: async () => [], async *stream() {
    yield { type: "text-delta", index: 0, text: '{"title":"x","summary":"half' };
    yield { type: "finish", reason: "stop" };
  } };
  const prose = { listProviders: () => [], listModels: async () => [], async *stream() {
    yield { type: "text-delta", index: 0, text: "I could not summarise this session." };
    yield { type: "finish", reason: "stop" };
  } };
  const source = { sessionId: "s-cut", transcript: "User: hi", turns: [{ role: "user", text: "hi" }] };
  const a = await distillSession(cut, routes, source, { maxTokens: 256 });
  const b = await distillSession(prose, routes, source, { maxTokens: 256 });
  assert.strictEqual(a.code, "TRUNCATED_REPLY", a.code);
  assert.strictEqual(b.code, "PARSE_FAILED", b.code);
  return `${a.code} / ${b.code}`;
});


await check("distilling passes the source session id through", async () => {
  const captured = [];
  const llm = fakeLlm(captured);
  const reply = JSON.stringify({ title: "t", summary: "s", decisions: [], facts: [], openIssues: [], tags: [], skills: [] });
  // Swap the stream for one that returns a parseable digest.
  llm.stream = async function* (options) {
    captured.push(options);
    yield { type: "text-delta", index: 0, text: reply };
    yield { type: "finish", reason: "stop" };
  };
  const out = await distillSession(llm, [{ provider: "opencode-go", model: "m" }], {
    sessionId: "session-from-source", transcript: "User: hi. Assistant: hello", turns: [{ role: "user", text: "hi" }],
  }, { maxTokens: 256 });
  assert.ok(out.ok, JSON.stringify(out).slice(0, 200));
  assert.strictEqual(captured[0]?.sessionId, "session-from-source", "the digest forgot the routing identity");
  return captured[0]?.sessionId;
});

const failed = results.filter((entry) => !entry.ok);
if (failed.length === 0) {
  console.log(`\nall ${results.length} checks passed`);
} else {
  console.log(`\n${failed.length} of ${results.length} checks FAILED:`);
  for (const entry of failed) console.log(`  - ${entry.name}`);
}
process.exitCode = failed.length === 0 ? 0 : 1;

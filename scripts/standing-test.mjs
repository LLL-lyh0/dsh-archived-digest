/**
 * Standing constraints: the block that has to survive compaction.
 *
 * Three claims are tested together, because they only matter as a set:
 *
 *   1. Constraints are *heard* during distillation (lib/distill.js normalises
 *      them, lib/digester.js writes them) and merged instead of duplicated.
 *   2. They are carried on a turn that has no topical match at all — "继续" is
 *      the canonical case, and the old `topical === 0` gate dropped exactly it.
 *   3. A compaction re-states them verbatim on the next turn, once, with a
 *      header that says the words are the user's, not a summary's.
 *
 * The numbers behind (2) and (3) come from a public design thread
 * (chat.deepseek.com/share/4cvv38hiufqx9xe90q): adherence fell 75% -> 15-28%
 * after compaction without outside memory, and verbatim re-injection held it at
 * 42-50%.
 */
import { apply } from '../index.js';
import {
  applyConstraints,
  composeStanding,
  normalizeConstraint,
  normalizeConstraints,
  readStanding,
  STANDING_HEADER,
  STANDING_MAX_CHARS,
  STANDING_REANCHOR_HEADER,
} from '../lib/standing.js';
import { normalizeDigest } from '../lib/distill.js';
import { readRules, rulesFile } from '../lib/rules-store.js';
import { writeMemory } from '../lib/memory-store.js';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const results = [];
async function check(name, body, detail) {
  try {
    const extra = await body();
    const ok = extra === undefined ? true : Boolean(extra?.ok ?? extra);
    results.push({ name, ok, detail: extra?.detail ?? detail });
    console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${(extra?.detail ?? detail) ? ` — ${extra?.detail ?? detail}` : ''}`);
  } catch (error) {
    results.push({ name, ok: false, detail: String(error?.message ?? error) });
    console.log(` FAIL  ${name} — ${String(error?.message ?? error)}`);
  }
}

const storeRoot = await mkdtemp(join(tmpdir(), 'archived-digest-standing-'));
process.env.DSH_ARCHIVED_DIGEST_SKILLS = await mkdtemp(join(tmpdir(), 'archived-digest-standing-skills-'));
await writeFile(join(storeRoot, 'settings.json'), JSON.stringify({
  captureLiveSessions: false,
  autoConsolidate: false,
  retentionEnabled: false,
}), 'utf8');

// ── fake host ──────────────────────────────────────────────────────────────
const registered = { tools: [], effects: [], listeners: [], routes: [], sections: [] };
const disposers = [];
const fakeCtx = {
  effect(fn, label) {
    registered.effects.push(label);
    const dispose = fn();
    if (typeof dispose === 'function') disposers.push(dispose);
    return dispose ?? (() => {});
  },
  get(name) {
    if (name === 'systemPrompt') return { section: (spec) => registered.sections.push(spec) };
    return undefined;
  },
  inject(_names, fn) { fn(fakeCtx); return () => {}; },
  on(name, listener) { registered.listeners.push({ name, listener }); return () => {}; },
  webServer: { register(surface) { registered.routes.push(surface); return () => {}; } },
  tools: { register(tool) { registered.tools.push(tool); return () => {}; } },
};

try {
  apply(fakeCtx, { storeDir: storeRoot });

  const preStep = registered.listeners.find((entry) => entry.name === 'agent/pre-step')?.listener;
  const sessionEvent = registered.listeners.find((entry) => entry.name === 'session/event')?.listener;

  /** Drive one turn the way the host does: a waterfall with a prompt to answer. */
  async function turn(text, { sessionId = 'session-s1', step = 1, signal = { aborted: false }, headerOnly = false } = {}) {
    const next = async () => ({
      kind: 'enter',
      messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }],
    });
    // The real host labels the session `agent.session.header.id`; `{ id }` is
    // the friendlier shape and the one a hand-written harness reaches for.
    // Both must resolve to the same string, or the re-anchor never matches.
    const session = headerOnly ? { header: { id: sessionId } } : { id: sessionId };
    return preStep({ step, signal, cwd: 'D:/code/test', agent: { session } }, next);
  }
  function injectedText(decision) {
    const message = decision?.messages?.[decision.messages.length - 1];
    if (!message || message.id === 'u1') return '';
    return (message.content ?? []).map((part) => part.text ?? '').join('');
  }

  // ── 1. composition ───────────────────────────────────────────────────────
  const ledger = { version: 1, seq: 0, adjudications: [], rules: [] };
  const testOrigin = { sessionId: 'session-s1', cwd: 'D:/code/test' };
  const seeded = await applyConstraints(storeRoot, [
    { action: '文档里不要写形容词，只写实测数字。', strength: 'prefer' },
    { action: '提交前必须先跑全套门禁。', strength: 'must' },
    { action: '不要用 as any，宁可用 unknown 加守卫。', strength: 'must_not' },
  ], { origin: testOrigin });
  await check('heard constraints are written through the rule ledger', () => ({
    ok: seeded.added === 3, detail: JSON.stringify(seeded),
  }));

  const stored = await readRules(storeRoot);
  const composed = composeStanding(stored);
  const hardAt = composed.text.indexOf('【必须】');
  const softAt = composed.text.indexOf('- [principle]');
  await check('a hard rule is stated before a soft one', () => ({
    ok: hardAt > 0 && softAt > hardAt, detail: `${composed.text.length} chars`,
  }));
  await check('the block names the source so it is not read as live user text', () => ({
    ok: composed.text.includes(STANDING_HEADER) && composed.text.includes('以现场为准'),
  }));

  // 160 was too roomy to prove anything: the header alone is ~66 chars, so three
  // short rules still fit and the assertion passed for the wrong reason.
  const tight = composeStanding(stored, { maxChars: 100 });
  await check('a tight budget keeps the hard rules and reports what it dropped', () => ({
    ok: tight.text.includes('【必须】') && tight.text.includes('还有') && tight.dropped > 0,
    detail: `${tight.shown} shown / ${tight.dropped} dropped`,
  }));
  await check('an empty rule center produces no block at all', () => {
    const empty = composeStanding(ledger);
    return { ok: empty.text === '' && empty.shown === 0 };
  });
  await check('a cached standing block is recomposed for each turn context', async () => {
    const here = await readStanding(storeRoot, { context: testOrigin });
    const elsewhere = await readStanding(storeRoot, { context: { sessionId: 'other', cwd: 'D:/code/other' } });
    const back = await readStanding(storeRoot, { context: testOrigin });
    return {
      ok: here.shown === seeded.added && elsewhere.shown === 0 && back.shown === here.shown,
      detail: `${here.shown}/${elsewhere.shown}/${back.shown} shown`,
    };
  });

  // ── 2. what is heard ─────────────────────────────────────────────────────
  await check('scope filtering keeps only rules whose origin matches the turn', () => {
    const scoped = {
      rules: [
        { id: 'global', scope: 'global', origin: null, action: 'g' },
        { id: 'here', scope: 'project', origin: { cwd: 'D:/code/test', sessionId: '' }, action: 'p' },
        { id: 'there', scope: 'project', origin: { cwd: 'D:/code/other', sessionId: '' }, action: 'x' },
        { id: 'unknown', scope: 'project', origin: null, action: '?' },
      ],
    };
    const visible = composeStanding(scoped, { context: { sessionId: 's1', cwd: 'D:/code/test' } });
    return { ok: visible.shown === 1 && !visible.text.includes('x') && !visible.text.includes('?'), detail: `${visible.shown} shown` };
  });
  await check('a retired rule is not revived by a later paraphrase', async () => {
    const { writeRules } = await import('../lib/rules-store.js');
    const ledger = await readRules(storeRoot);
    const before = ledger.rules.find((entry) => entry.action.includes('门禁'));
    // Save the original row so later checks ("a paraphrase is merged", the
    // two-character turn) still see an active rule; this check must not poison
    // the shared fixture it is testing.
    const original = JSON.parse(JSON.stringify(before));
    before.status = 'disabled';
    before.retiredReason = 'standing-filter:test';
    await writeRules(storeRoot, ledger);
    const again = await applyConstraints(storeRoot, [
      { action: '提交前必须先跑全套门禁', strength: 'must' },
    ]);
    const after = (await readRules(storeRoot)).rules.find((entry) => entry.id === before.id);
    const ok = after.status === 'disabled' && again.added === 0 && again.skipped === 1;
    const restored = await readRules(storeRoot);
    const at = restored.rules.findIndex((entry) => entry.id === original.id);
    restored.rules[at] = original;
    await writeRules(storeRoot, restored);
    return { ok, detail: `${after.status}, skipped=${again.skipped}` };
  });
  await check('a task-scoped constraint is rejected even on a later paraphrase', async () => {
    const before = (await readRules(storeRoot)).rules.length;
    const outcome = await applyConstraints(storeRoot, ['本次调研全程只读，不得修改文件。']);
    const after = (await readRules(storeRoot)).rules.length;
    return { ok: outcome.added === 0 && after === before, detail: `skipped=${outcome.skipped}` };
  });
  await check('new constraints carry provenance when the digester supplies it', async () => {
    const outcome = await applyConstraints(storeRoot, ['永远保留证据链。'], {
      origin: { sessionId: 'session-origin', cwd: 'D:/code/test' },
    });
    const created = (await readRules(storeRoot)).rules.find((entry) => entry.action.includes('证据链'));
    return { ok: outcome.added === 1 && created?.origin?.sessionId === 'session-origin', detail: JSON.stringify(created?.origin ?? null) };
  });
  await check('a paragraph is not a constraint', () => ({
    ok: normalizeConstraint({ action: 'x'.repeat(400) }) === null
      && normalizeConstraint({ action: '   ' }) === null
      && normalizeConstraint({ action: '提交前先跑门禁。', strength: 'must' })?.strength === 'must',
  }));
  await check('a bare string from the model still becomes a rule', async () => {
    // The schema asks for objects, but models routinely answer
    // `["提交前跑门禁"]`. Accepting only `{ action }` dropped every entry in
    // silence: the rule centre stayed empty while the transcript above it
    // plainly contained the rule.
    const before = (await readRules(storeRoot)).rules.length;
    const written = await applyConstraints(storeRoot, ['任何新文件都要先写一个会失败的测试。'], { origin: testOrigin });
    const after = (await readRules(storeRoot)).rules.length;
    return { ok: written.added === 1 && after === before + 1, detail: `${before} -> ${after}` };
  });
  await check('a paraphrase is merged, not added as a second rule', async () => {
    const before = (await readRules(storeRoot)).rules.length;
    const again = await applyConstraints(storeRoot, [
      { action: '提交前必须先跑全套门禁', strength: 'must' },
    ], { origin: testOrigin });
    const after = (await readRules(storeRoot)).rules.length;
    return { ok: again.merged === 1 && again.added === 0 && after === before, detail: `${before} -> ${after}` };
  });
  await check('a stronger restatement escalates the existing rule', async () => {
    await applyConstraints(storeRoot, [{ action: '文档里不要写形容词，只写实测数字', strength: 'must_not' }], { origin: testOrigin });
    const rule = (await readRules(storeRoot)).rules.find((entry) => entry.action.includes('形容词'));
    return { ok: rule?.strength === 'must_not', detail: rule?.strength };
  });
  await check('distillation passes constraints through instead of dropping them', () => {
    const digest = normalizeDigest({
      title: 't',
      constraints: [{ action: '不要动 profile 里的别的插件配置。', strength: 'must_not', evidence: '别的地方别动' }],
    }, { sessionId: 'session-s1' });
    return { ok: digest.constraints.length === 1 && digest.constraints[0].strength === 'must_not' };
  });
  await check('constraint normalisation never invents a rule', () => ({
    ok: normalizeConstraints(null).length === 0 && normalizeConstraints([{}]).length === 0,
  }));

  // ── 3. it is carried on a turn with no topical match ─────────────────────
  const plain = await turn('继续');
  const plainText = injectedText(plain);
  await check('a two-character prompt still carries the standing constraints', () => ({
    ok: plainText.includes(STANDING_HEADER) && plainText.includes('提交前必须先跑全套门禁'),
    detail: `${plainText.length} chars`,
  }));
  await check('the block is appended after the prompt, not before it', () => ({
    ok: plain?.messages?.[0]?.id === 'u1' && plain?.messages?.length === 2,
  }));
  await check('the block is stamped as ours', () => {
    const last = plain?.messages?.[plain.messages.length - 1];
    return { ok: String(last?.source?.kind ?? '').startsWith('plugin:dsh-archived-digest'), detail: last?.source?.kind };
  });
  await check('a second step of the same turn does not repeat it', async () => {
    const second = await turn('继续', { step: 2 });
    return { ok: second?.messages?.length === 1 };
  });

  // ── 4. compaction re-states it verbatim, once ────────────────────────────
  sessionEvent?.({ id: 'session-s1' }, { type: 'compaction/end' });
  const afterCompact = await turn('继续');
  const compactText = injectedText(afterCompact);
  await check('the turn after a compaction says these are the words from before it', () => ({
    ok: compactText.includes(STANDING_REANCHOR_HEADER) && !compactText.includes(STANDING_HEADER),
  }));
  await check('the re-anchor happens once, not on every turn after', async () => {
    const next = injectedText(await turn('继续'));
    return { ok: next.includes(STANDING_HEADER) && !next.includes(STANDING_REANCHOR_HEADER) };
  });
  await check('an unrelated session is not re-anchored by it', async () => {
    const other = injectedText(await turn('继续', { sessionId: 'session-s2' }));
    return { ok: other.includes(STANDING_HEADER) && !other.includes(STANDING_REANCHOR_HEADER) };
  });
  await check('the hook and the turn agree on the session name', async () => {
    // `session/event` hands us a session object, `agent/pre-step` hands us an
    // agent. If one reads `.id` and the other reads `.header.id`, the map keys
    // differ and the re-anchor silently never fires. Drive both shapes.
    sessionEvent?.({ header: { id: 'session-hdr' } }, { type: 'compaction/end' });
    const rean = injectedText(await turn('继续', { sessionId: 'session-hdr', headerOnly: true }));
    return { ok: rean.includes(STANDING_REANCHOR_HEADER), detail: rean.slice(0, 24) };
  });

  // ── 5. it can be turned off, and recall no longer rides along ────────────
  await writeMemory(storeRoot, {
    sessionId: 'session-recall-1',
    title: 'zstd 帧校验',
    summary: '把 zstd 多帧解码的校验逻辑收敛到一处。',
    facts: [],
    decisions: [],
    tags: ['zstd'],
    workspace: 'test',
    cwd: 'D:/code/test',
    turns: 3,
    bytes: 900,
  });
  const both = await turn('zstd 帧校验');
  const bothText = injectedText(both);
  await check('a topical match no longer drags recalled history in', () => ({
    // Recall is pull-only now. A memory whose title matches the prompt must not
    // produce a second injected message.
    ok: bothText.includes(STANDING_HEADER) && !bothText.includes('自动召回'),
    detail: `${bothText.length} chars`,
  }));
  await check('the standing block still arrives without a topical match', () => ({
    ok: plainText.includes(STANDING_HEADER),
    detail: `${plainText.length} chars`,
  }));

  await writeFile(join(storeRoot, 'settings.json'), JSON.stringify({
    captureLiveSessions: false,
    autoConsolidate: false,
    retentionEnabled: false,
    standingInject: false,
  }), 'utf8');
  const disabled = injectedText(await turn('继续'));
  await check('the switch really turns the block off', () => ({ ok: disabled === '' }));
} finally {
  for (const dispose of disposers) {
    try { dispose(); } catch { /* best effort */ }
  }
  await rm(storeRoot, { recursive: true, force: true });
}

const failed = results.filter((entry) => !entry.ok);
if (failed.length === 0) {
  console.log(`\nall ${results.length} checks passed`);
} else {
  console.log(`\n${failed.length} of ${results.length} checks FAILED:`);
  for (const entry of failed) console.log(`  - ${entry.name}${entry.detail ? ` — ${entry.detail}` : ''}`);
  process.exitCode = 1;
}

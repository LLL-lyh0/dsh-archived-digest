/**
 * Mutation check for the auto-recall assertions.
 *
 * Each entry breaks one guarantee and names the check that must turn red. A
 * check that stays green means it was never testing that guarantee.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const mutations = [
  {
    name: 'no step guard',
    file: 'index.js',
    pairs: [['    if (Number.isFinite(payload?.step) && payload.step !== 1) return decision;\n', '']],
    expect: 'only the first step of a turn recalls',
  },
  {
    name: 'no halt guard',
    file: 'index.js',
    pairs: [["    if (!decision || decision.kind !== 'enter') return decision;\n", '']],
    expect: 'a halted decision passes through untouched',
  },
  {
    name: 'no minimum prompt length',
    file: 'lib/auto-recall.js',
    pairs: [['  if (trimmed.length < minChars) return false;\n', '']],
    expect: 'a two-character prompt is not a query',
  },
  {
    name: 'injected message loses its source',
    file: 'lib/auto-recall.js',
    pairs: [["  const source = { kind: RECALL_KIND, plugin: RECALL_PLUGIN, form: 'auto-recall' };", '  const source = undefined;']],
    expect: 'the injected message is stamped as ours',
  },
  {
    name: 'in-place push instead of a fresh array',
    file: 'index.js',
    pairs: [["      return { kind: 'enter', messages: [...decision.messages, message] };",
      "      decision.messages.push(message);\n      return { kind: 'enter', messages: decision.messages };"]],
    expect: 'the hook does not mutate the decision it was handed',
  },
  {
    name: 'prepend instead of append',
    file: 'index.js',
    pairs: [["      return { kind: 'enter', messages: [...decision.messages, message] };",
      "      return { kind: 'enter', messages: [message, ...decision.messages] };"]],
    expect: 'the block is appended after the prompt',
  },
  {
    name: 'automatic lookup pays for the deep sweep',
    file: 'index.js',
    pairs: [['        deepSweep: false,', '        deepSweep: true,'], ['        excerptLimit: 0,', '        excerptLimit: 3,']],
    expect: 'a transcript-only match is not swept automatically',
  },
  {
    name: 'empty results are still injected',
    file: 'index.js',
    // Both guards have to go: with the empty rules heading gone from the block,
    // an empty result now also trips the block check, so removing one of them
    // returned the same behaviour and the mutation proved nothing.
    pairs: [
      ['      if (topical > 0) {', '      if (true) {'],
      ["        if (block !== '') parts.push(block);", '        parts.push(block);'],
    ],
    expect: 'a transcript-only match is not swept automatically',
  },
  {
    name: 'no truncation',
    file: 'lib/auto-recall.js',
    pairs: [['  const budget = Math.max(0, maxChars - HEADER.length - FOOTER.length - 8);',
      '  const budget = Number.MAX_SAFE_INTEGER;']],
    expect: 'an oversized block is truncated',
  },
  {
    name: 'own messages are not recognised',
    file: 'lib/auto-recall.js',
    pairs: [["  return source.kind === RECALL_KIND || source.plugin === RECALL_PLUGIN;", '  return false;']],
    expect: 'the injected block is not reused as a query',
  },
  {
    name: 'the read tool is not registered',
    file: 'index.js',
    pairs: [["    name: 'memory_recall',", "    name: 'memory_search',"]],
    expect: 'apply() registered the read tool alongside it',
  },
  {
    name: 'the read tool accepts an empty query',
    file: 'index.js',
    pairs: [["      if (query === '') {\n        return { ok: false, code: 'error.input.query', message: 'query is required' };\n      }\n", '']],
    expect: 'the read tool refuses an empty query',
  },
  {
    name: 'transcript mode silently degrades to search',
    file: 'index.js',
    pairs: [["      if (args?.mode === 'transcript') {", '      if (false) {']],
    expect: 'the read tool returns transcript windows by default',
  },
  {
    name: 'transcript mode always pays for the whole session',
    file: 'index.js',
    pairs: [['          full: args?.full === true,', '          full: true,']],
    expect: 'the read tool returns transcript windows by default',
  },
  {
    name: 'the management tool keeps the read actions',
    file: 'index.js',
    pairs: [["          enum: ['status', 'sessions', 'digest', 'cleanup', 'memories', 'skills', 'skill', 'topics', 'facts', 'remember',",
      "          enum: ['recall', 'content', 'status', 'sessions', 'digest', 'cleanup', 'memories', 'skills', 'skill', 'topics', 'facts', 'remember',"]],
    expect: 'the management tool no longer hides the read actions',
  },
  {
    name: 'the structural gate returns every prompt',
    file: 'lib/auto-recall.js',
    script: 'scripts/hosttest.mjs',
    // Both halves have to go: with only the length test removed, the letter test
    // still rejects an empty subject, so the check would stay green for the wrong
    // reason.
    pairs: [
      ['  if (subject.replace(/[\\s]/g, \'\').length < Math.min(4, minChars)) return false;', ''],
      ['  if (!/[\\p{L}\\p{N}]/u.test(subject)) return false;', ''],
    ],
    expect: 'a continuation prompt is not a query',
  },
  {
    name: 'pending-work facts are never filtered',
    file: 'lib/facts.js',
    script: 'scripts/memorytest.mjs',
    pairs: [['    if (excluded && excluded.has(fact.kind)) continue;\n', '']],
    expect: 'automatic recall can exclude pending-work facts',
  },
  {
    name: 'the exclusion is inverted',
    file: 'lib/facts.js',
    script: 'scripts/memorytest.mjs',
    pairs: [['    if (excluded && excluded.has(fact.kind)) continue;', '    if (excluded && !excluded.has(fact.kind)) continue;']],
    expect: 'automatic recall can exclude pending-work facts',
  },
  {
    name: 'the relevance floor is never applied',
    file: 'lib/facts.js',
    script: 'scripts/memorytest.mjs',
    pairs: [['      if (relevance < minRelevance) continue;\n', '']],
    expect: 'the floor strips weak rows from a real ledger',
  },
  {
    name: 'the relevance floor is inverted',
    file: 'lib/facts.js',
    script: 'scripts/memorytest.mjs',
    pairs: [['      if (relevance < minRelevance) continue;', '      if (relevance > minRelevance && minRelevance > 0) continue;']],
    expect: 'the floor strips weak rows from a real ledger',
  },
  {
    // The call site cannot be proved by a synthetic corpus (see the note in
    // hosttest): with a dozen facts the gate rejects the weak row first and the
    // check stays green. It is proved instead on the real ledger, where the
    // floor is what separates 26 weak rows from the answer.
    name: 'automatic recall does not ask for the floor',
    file: 'index.js',
    script: 'scripts/memorytest.mjs',
    pairs: [['      minRelevance: auto ? MIN_RELEVANCE : 0,', '      minRelevance: 0,']],
    expect: 'the auto-recall call site asks for the calibrated floor',
  },
  {
    name: 'the memory tier has no floor',
    file: 'index.js',
    script: 'scripts/memorytest.mjs',
    pairs: [['    .filter((row) => row.passes && row.score >= minScore)', '    .filter((row) => row.passes)']],
    expect: 'the memory floor strips weak rows from a real ledger',
  },
  {
    name: 'the memory floor is ignored at the call site',
    file: 'index.js',
    script: 'scripts/memorytest.mjs',
    pairs: [["      const scored = rankMemories(Object.values(memoryIndex.entries ?? {}), q, auto ? MIN_RELEVANCE : 0, {",
      "      const scored = rankMemories(Object.values(memoryIndex.entries ?? {}), q, 0, {"]],
    expect: 'the memory floor strips weak rows from a real ledger',
  },
  {
    name: 'the hard filter falls back to the full ranking',
    file: 'index.js',
    script: 'scripts/memorytest.mjs',
    // The behaviour the user rejected: when nothing local matched, cross-project
    // rows were carried in. Restoring it must turn the check red.
    pairs: [['  return ranked.filter(match);', '  return ranked.filter(match).length > 0 ? ranked.filter(match) : ranked;']],
    expect: 'cross-project memories are not injected',
  },
  {
    name: 'the scope is dropped entirely',
    file: 'index.js',
    script: 'scripts/memorytest.mjs',
    pairs: [['  if (!scope) return ranked;', '  if (true) return ranked;']],
    expect: 'cross-project memories are not injected',
  },
  {
    name: 'an unidentifiable project guesses a row',
    file: 'index.js',
    script: 'scripts/memorytest.mjs',
    pairs: [["  if (key === '' && slug === '') return [];", '  if (false) return [];']],
    expect: 'cross-project memories are not injected',
  },
  {
    name: 'the structural gate keeps every continuation',
    file: 'lib/auto-recall.js',
    script: 'scripts/hosttest.mjs',
    pairs: [['  const subject = stripMetaText(trimmed);', '  const subject = trimmed;']],
    expect: 'a continuation prompt is not a query',
  },
  {
    name: 'cross-tier duplicates are all kept',
    file: 'lib/recall-composer.js',
    script: 'scripts/memorytest.mjs',
    pairs: [['    if (kept.some((prior) => similarity(prior.text, text) >= threshold)) {', '    if (false) {']],
    expect: 'cross-tier duplicates are dropped, distinct rows survive',
  },
  {
    name: 'distinct rows are merged by a low threshold',
    file: 'lib/recall-composer.js',
    script: 'scripts/memorytest.mjs',
    pairs: [["export const DEDUPE_SIMILARITY = 0.7;", "export const DEDUPE_SIMILARITY = 0.01;"]],
    expect: 'cross-tier duplicates are dropped, distinct rows survive',
  },
  {
    name: 'the budget silently loses characters',
    file: 'lib/recall-composer.js',
    script: 'scripts/memorytest.mjs',
    pairs: [['  caps[largest] += budget - used;', '  void largest;']],
    expect: 'the recall budget is split and never wastes characters',
  },
];

/**
 * Heal a killed run before measuring anything: a leftover .bak is proof that the
 * previous process died between writing a mutation and restoring it.
 */
let healed = 0;
for (const mutation of mutations) {
  const backup = mutation.file + '.bak';
  if (!existsSync(backup)) continue;
  await writeFile(mutation.file, await readFile(backup, 'utf8'));
  unlinkSync(backup);
  healed += 1;
}
if (healed > 0) console.log('restored ' + healed + ' file(s) from a leftover .bak');
const FROM = Number(process.env.MUTATION_FROM ?? 0) || 0;
const TAKE = Number(process.env.MUTATION_TAKE ?? 1e9) || 1e9;
const picked = mutations.slice(FROM, FROM + TAKE);
if (picked.length !== mutations.length) console.log('running mutations ' + (FROM + 1) + '..' + (FROM + picked.length) + ' of ' + mutations.length);
let missed = 0;
let index = FROM;
for (const mutation of picked) {
  index += 1;
  console.log('[' + index + '/' + mutations.length + '] ' + mutation.name);
  const original = await readFile(mutation.file, 'utf8');
  let mutated = original;
  let applied = true;
  for (const [from, to] of mutation.pairs) {
    if (!mutated.includes(from)) { applied = false; break; }
    mutated = mutated.replace(from, to);
  }
  if (!applied) {
    missed += 1;
    console.log(`SKIP  ${mutation.name} — anchor not found in ${mutation.file}`);
    continue;
  }
  // Persistent backup: the in-memory copy is lost if this process is killed.
  await writeFile(mutation.file + '.bak', original);
  await writeFile(mutation.file, mutated);
  let output = '';
  try {
    output = execFileSync('node', [mutation.script ?? 'scripts/hosttest.mjs'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    output = String(error.stdout ?? '') + String(error.stderr ?? '');
  } finally {
    await writeFile(mutation.file, original);
    if (existsSync(mutation.file + '.bak')) unlinkSync(mutation.file + '.bak');
  }
  // hosttest prints " FAIL  <name>" (padded verdict column); memorytest prints
  // "  FAIL <name>" (single space). Match the verdict token, not the padding.
  const red = new RegExp(`${String.raw`\bFAIL\s+`}${mutation.expect.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(output);
  if (!red) missed += 1;
  console.log(`${red ? 'RED  ' : 'MISS '} ${mutation.name} -> "${mutation.expect}"`);
}

console.log(missed === 0 ? '\nevery mutation turned its check red' : `\n${missed} mutation(s) did not bite`);
process.exitCode = missed === 0 ? 0 : 1;

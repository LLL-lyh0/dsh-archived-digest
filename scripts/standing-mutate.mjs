/**
 * Reverse verification for the standing block.
 *
 * Every mutation below is a change someone could plausibly make while "tidying
 * up", and each one has to turn a named check red. A mutation that stays green
 * means the check was describing the code rather than the behaviour.
 */
import { readFileSync, writeFileSync, copyFileSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const cases = [
  {
    name: 'the topical gate comes back and swallows the quiet turn',
    file: 'index.js',
    from: '      const parts = [];',
    to: '      if (topical === 0) return decision;\n      const parts = [];',
    expect: 'a two-character prompt still carries the standing constraints',
  },
  {
    name: 'a compaction no longer arms the re-anchor',
    file: 'index.js',
    from: '      reanchor.set(id, Date.now());',
    to: '      void 0;',
    expect: 'the turn after a compaction says these are the words from before it',
  },
  {
    name: 'the re-anchor never spends itself',
    file: 'index.js',
    from: '        reanchor.delete(sessionId);',
    to: '        void 0;',
    expect: 'the re-anchor happens once, not on every turn after',
  },
  {
    name: 'the re-anchored block keeps the ordinary header',
    file: 'index.js',
    from: '          ? standing.text.replace(STANDING_HEADER, STANDING_REANCHOR_HEADER)',
    to: '          ? standing.text',
    expect: 'the turn after a compaction says these are the words from before it',
  },
  {
    name: 'the switch is ignored',
    file: 'index.js',
    from: '      const standing = settings.standingInject === false',
    to: '      const standing = false',
    expect: 'the switch really turns the block off',
  },
  {
    name: 'the injection context is dropped again',
    file: 'index.js',
    from: '          context: standingContext,',
    to: '          // context dropped',
    expect: 'scope filtering keeps only rules whose origin matches the turn',
  },
  {
    name: 'a retired rule is revived again',
    file: 'lib/standing.js',
    from: "    if (existing.status === 'disabled') {",
    to: '    if (false) {',
    expect: 'a retired rule is not revived by a later paraphrase',
  },
  {
    name: 'a task-scoped paraphrase is installed again',
    file: 'lib/standing.js',
    from: '  if (!verdict.keep) return { ok: false, error: `standing-filter:${verdict.reason}` };',
    to: '  void 0;',
    expect: 'a task-scoped constraint is rejected even on a later paraphrase',
  },
  {
    name: 'soft rules are stated before hard ones',
    file: 'lib/standing.js',
    from: '  for (const rule of [...hard, ...soft]) {',
    to: '  for (const rule of [...soft, ...hard]) {',
    expect: 'a hard rule is stated before a soft one',
  },
  {
    name: 'the budget is not enforced',
    file: 'lib/standing.js',
    from: '    if (used + line.length + 1 > maxChars) {',
    to: '    if (false) {',
    expect: 'a tight budget keeps the hard rules and reports what it dropped',
  },
  {
    name: 'a restatement becomes a second rule',
    file: 'lib/standing.js',
    from: '  if (existing) {',
    to: '  if (false) {',
    expect: 'a paraphrase is merged, not added as a second rule',
  },
  {
    name: 'a stronger restatement does not escalate the rule',
    file: 'lib/standing.js',
    from: "    if (constraint.strength === 'must' || constraint.strength === 'must_not') existing.strength = constraint.strength;",
    to: '    void 0;',
    expect: 'a stronger restatement escalates the existing rule',
  },
  {
    name: 'a paragraph is accepted as a constraint',
    file: 'lib/standing.js',
    from: "  if (text === '' || text.length > MAX_ACTION_CHARS) return null;",
    to: "  if (text === '') return null;",
    expect: 'a paragraph is not a constraint',
  },
  {
    name: 'distillation drops what it heard',
    file: 'lib/distill.js',
    from: '    constraints: normalizeConstraints(raw.constraints),',
    to: '    constraints: [],',
    expect: 'distillation passes constraints through instead of dropping them',
  },
  {
    name: 'a bare string is dropped again',
    file: 'lib/standing.js',
    from: "  const shape = typeof raw === 'string' ? { action: raw } : (raw ?? {});",
    to: '  const shape = (raw ?? {});',
    expect: 'a bare string from the model still becomes a rule',
  },
  {
    name: 'the two halves disagree on what a session is called',
    file: 'index.js',
    from: "  return String(session?.header?.id ?? session?.id ?? '');",
    to: "  return String(session?.header ?? session?.id ?? '');",
    expect: 'the hook and the turn agree on the session name',
  },
  {
    name: 'the rules are paid for twice',
    file: 'index.js',
    from: '          dropRules: parts.length > 0,',
    to: '          dropRules: false,',
    expect: 'the rules are not paid for twice when recall also matches',
  },
];

let failures = 0;
for (const entry of cases) {
  const backup = `${entry.file}.bak`;
  const original = readFileSync(entry.file, 'utf8');
  const hits = original.split(entry.from).length - 1;
  if (hits !== 1) {
    console.log(`MISS ${entry.name} — anchor matched ${hits} times`);
    failures += 1;
    continue;
  }
  copyFileSync(entry.file, backup);
  try {
    writeFileSync(entry.file, original.replace(entry.from, entry.to));
    let output = '';
    try {
      output = execFileSync('node', ['scripts/standing-test.mjs'], { encoding: 'utf8' });
    } catch (error) {
      output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
    }
    const summary = output.slice(Math.max(0, output.indexOf('checks FAILED:')));
    const flat = summary.replace(/\s+/g, ' ');
    if (flat.includes(entry.expect)) {
      console.log(`  ok  ${entry.name}`);
    } else {
      console.log(`MISS ${entry.name} — expected "${entry.expect}" to go red`);
      failures += 1;
    }
  } finally {
    writeFileSync(entry.file, original);
    if (existsSync(backup)) rmSync(backup, { force: true });
  }
}

if (failures === 0) console.log(`\nevery mutation turned its check red (${cases.length})`);
else console.log(`\n${failures} of ${cases.length} mutations did NOT bite`);
process.exitCode = failures === 0 ? 0 : 1;

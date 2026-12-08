/**
 * Skill-catalog suppression tests.
 *
 * The catalog costs 16,001 characters on a steady turn (measured 2026-12-05:
 * 67 entries, 71% of them from bundled/plugin providers this plugin cannot
 * trim), so the point of these checks is that dropping it is a *narrow*
 * operation: one message kind, nothing else, and never a broken turn.
 *
 * Only the pure helpers are covered here. The hook itself (`pre-step`) needs a
 * live Agent, and lib/hosttest.mjs cannot fabricate one.
 *
 * Usage: node scripts/catalog-suppress.mjs
 */
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const load = (rel) => import(pathToFileURL(path.join(here, '..', rel)).href);

const { shouldSuppressSkillCatalog, withoutSkillCatalog } = await load('index.js');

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

const msg = (kind, text = 'body') => ({ id: `${kind}-1`, source: { kind }, content: [{ type: 'text', text }] });

check('an explicit false opts out of suppression', () => {
  assert.strictEqual(shouldSuppressSkillCatalog({ suppressSkillCatalog: false }), false);
});

check('a missing key suppresses, so older settings files inherit the default', () => {
  assert.strictEqual(shouldSuppressSkillCatalog({}), true);
  assert.strictEqual(shouldSuppressSkillCatalog(undefined), true);
});

check('an explicit true suppresses', () => {
  assert.strictEqual(shouldSuppressSkillCatalog({ suppressSkillCatalog: true }), true);
});

check('the catalog message is the only thing removed', () => {
  const messages = [msg('user'), msg('skill-catalog'), msg('runtime-context'), msg('plugin:other')];
  const kept = withoutSkillCatalog(messages);
  assert.strictEqual(kept.length, 3, `${kept.length} kept`);
  assert.ok(!kept.some((m) => m.source.kind === 'skill-catalog'));
  for (const kind of ['user', 'runtime-context', 'plugin:other']) {
    assert.ok(kept.some((m) => m.source.kind === kind), `${kind} was dropped`);
  }
});

check('removing the catalog preserves message order', () => {
  const messages = [msg('user'), msg('skill-catalog'), msg('time-context'), msg('plugin:dsh-archived-digest:auto-recall')];
  const kept = withoutSkillCatalog(messages).map((m) => m.source.kind);
  assert.deepStrictEqual(kept, ['user', 'time-context', 'plugin:dsh-archived-digest:auto-recall']);
});

check('a decision without a catalog is left exactly as it was', () => {
  const messages = [msg('user'), msg('runtime-context')];
  assert.strictEqual(withoutSkillCatalog(messages).length, messages.length);
});

check('a non-array is passed through instead of throwing', () => {
  assert.strictEqual(withoutSkillCatalog(undefined), undefined);
  assert.strictEqual(withoutSkillCatalog(null), null);
});

check('a message with no source cannot crash the filter', () => {
  const kept = withoutSkillCatalog([{ id: 'x' }, null, msg('skill-catalog'), msg('user')]);
  assert.strictEqual(kept.length, 3, `${kept.length} kept`);
});

check('removing catalogs never empties a turn that still has a user message', () => {
  // The agent loop ends a turn early on an empty message list
  // (dsh-agent-loop/lib/index.js:676-680), so this is the guard that matters.
  const kept = withoutSkillCatalog([msg('user'), msg('skill-catalog')]);
  assert.ok(kept.length > 0, 'a turn was emptied');
});

const failed = results.filter((entry) => !entry.ok);
if (failed.length === 0) {
  console.log(`\nall ${results.length} checks passed`);
} else {
  console.log(`\n${failed.length} of ${results.length} checks FAILED:`);
  for (const entry of failed) console.log(`  - ${entry.name}`);
}
process.exitCode = failed.length === 0 ? 0 : 1;

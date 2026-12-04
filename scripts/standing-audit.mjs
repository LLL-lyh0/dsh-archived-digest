/**
 * Audit (and optionally retire) standing rules that the current filter rejects.
 *
 * The ledger predates the filter: rules written before 2026-12-04 include task
 * scoping ("本次调研全程只读"), delegate instructions ("include the result in the
 * final message") and platform contracts (run_code ordering). They are re-stated
 * on every turn, so they have to be dealt with once, by hand, with the numbers
 * in front of you.
 *
 * Nothing is deleted: retiring sets `status: 'disabled'` (plus `retiredAt` and
 * `retiredReason`), which the rule centre still lists and one edit restores.
 *
 *   node scripts/standing-audit.mjs          # dry run: what would retire, and why
 *   node scripts/standing-audit.mjs --apply  # retire them
 */
import os from 'node:os';
import path from 'node:path';
import { auditStanding, readStanding } from '../lib/standing.js';
import { explainStandingVerdict } from '../lib/standing-filter.js';

const storeRoot = process.env.DSH_ARCHIVED_DIGEST_STORE
  ?? path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'archived-digest');
const apply = process.argv.includes('--apply');

const before = await readStanding(storeRoot, { fresh: true, maxChars: 4000 });
const report = await auditStanding(storeRoot, { apply });

for (const row of report.rows) {
  const mark = row.verdict.keep ? 'keep  ' : (report.applied && report.flagged.includes(row.id) ? 'RETIRE' : 'flag  ');
  console.log(`${mark} ${row.id} [${row.status}] ${String(row.action).slice(0, 54)}`);
  if (!row.verdict.keep) console.log(`         ↳ ${explainStandingVerdict(row.verdict)}`);
}

const after = apply ? await readStanding(storeRoot, { fresh: true, maxChars: 4000 }) : before;
console.log(`\nrules in the block before: ${before.shown} (${before.text.length} chars)`);
console.log(apply
  ? `retired: ${report.retired}; block after: ${after.shown} (${after.text.length} chars)`
  : `would retire: ${report.flagged.length} — re-run with --apply to do it`);
console.log(apply ? '' : '\n(no file was modified)');

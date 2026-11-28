#!/usr/bin/env node
/**
 * Re-open sessions that were retired as `PARSE_FAILED` when the real problem was
 * a reply that ran out of room.
 *
 * Until 2026-11-28 every unparseable reply was classified as permanent, so ten
 * sessions on this machine are sitting in `state.failed` with a message that
 * stops in the middle of the summary string. Those are budget failures: halve
 * the transcript and the same session digests fine. The classifier is fixed, but
 * the records were written before the fix.
 *
 * Usage:
 *   node scripts/reopen-truncated.mjs           # report only
 *   node scripts/reopen-truncated.mjs --apply   # drop them from `failed`
 *
 * Dropping the record is what re-queues a session: `needsDigest` skips anything
 * that is still listed in `state.failed`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { paths } from '../lib/memory-store.js';
import { looksTruncated } from '../lib/distill.js';

// The stored sample is capped at 4,000 characters (`lib/state.js`), so a reply
// that was merely LONG looks exactly like one that was cut off. Only a sample
// shorter than the cap can be judged: if it is unterminated, the model really
// did stop mid-document. The capped ones are listed separately, because
// re-queueing a session that failed for a genuine parse reason just makes it
// fail again -- but they are also not provably fine, so the caller decides.
const SAMPLE_CAP = 4000;
const apply = process.argv.includes('--apply');
const includeCapped = process.argv.includes('--include-capped');
const storeRoot = process.argv.find((arg) => arg.startsWith('--store='))?.slice('--store='.length) ?? null;
const root = storeRoot ?? paths(null).root;

const stateFile = path.join(root, 'state.json');
let state;
try {
  state = JSON.parse(readFileSync(stateFile, 'utf8'));
} catch (error) {
  console.error(`cannot read ${stateFile}: ${error.message}`);
  process.exitCode = 1;
  process.exit();
}

const failed = state.failed ?? {};
const candidates = [];
const capped = [];
for (const [sessionId, record] of Object.entries(failed)) {
  if (record?.code !== 'PARSE_FAILED') continue;
  const sample = String(record.rawSample ?? '');
  const message = String(record.message ?? '');
  // The stored message is "model reply was not JSON: " + the first 400 chars.
  const payload = sample !== '' ? sample : message.replace(/^model reply was not JSON:\s*/, '');
  if (!looksTruncated(payload)) continue;
  const row = { sessionId, at: record.at, chars: payload.length };
  if (payload.length >= SAMPLE_CAP) capped.push(row);
  else candidates.push(row);
}

console.log(`store: ${root}`);
console.log(`failed records: ${Object.keys(failed).length}`);
console.log(`provably truncated PARSE_FAILED records: ${candidates.length}`);
for (const row of capped.slice(0, 10)) {
  console.log(`  (capped) ${row.sessionId}  ${row.at ?? ''}  ${row.chars} chars stored`);
}
console.log(`unjudgeable (sample hit the 4,000-char cap): ${capped.length}`);
for (const row of candidates.slice(0, 20)) {
  console.log(`  ${row.sessionId}  ${row.at ?? ''}  ${row.chars} chars stored`);
}

if (!apply) {
  console.log('\nreport only: pass --apply to re-queue these sessions');
  process.exitCode = 0;
} else {
  const chosen = includeCapped ? [...candidates, ...capped] : candidates;
  for (const row of chosen) delete failed[row.sessionId];
  if (includeCapped && capped.length > 0) {
    console.log('note: --include-capped re-queues records whose sample was cut by our own 4,000-char cap; a long valid reply looks identical.');
  }
  state.failed = failed;
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  console.log(`\nrequeued ${chosen.length} session(s)`);
}

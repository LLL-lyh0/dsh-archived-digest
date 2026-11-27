// Fill in `skill-usage.json` from the session logs.
//
// The load counter shipped today, so on a store that already has 500 skills it
// starts at zero — which makes "never loaded" mean "never loaded *since the
// counter existed*", not "never loaded". The session logs do hold the truth: the
// host records every `skill` tool call with its arguments. Reading them back is
// how the catalogue quota can prune on evidence instead of on age.
//
// Usage: node scripts/backfill-usage.mjs [--apply] [--home <dir>]
// Dry by default: prints what it would count, writes nothing.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { readdirSync } from 'node:fs';

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const HOME = args.includes('--home') ? args[args.indexOf('--home') + 1] : join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh');
const STORE = join(HOME, 'archived-digest');

const { readSessionLogText, parseEvents } = await import('../lib/session-log.js');

const index = JSON.parse(readFileSync(join(STORE, 'skills', 'index.json'), 'utf8'));
const known = new Set(Object.keys(index.entries ?? {}));

const files = [];
function walk(dir, depth) {
  if (depth > 2) return;
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, depth + 1);
    else if (entry.name === 'session.v4.jsonl.zstd') files.push(full);
  }
}
walk(join(HOME, 'sessions'), 0);

const counts = new Map();
let calls = 0;
let sessions = 0;
let unreadable = 0;
for (const file of files) {
  let text = '';
  try {
    text = await readSessionLogText(file);
  } catch {
    unreadable += 1;
    continue;
  }
  if (!text) continue;
  let hit = 0;
  for (const event of parseEvents(text)) {
    if (event?.type !== 'tool/call') continue;
    const name = String(event?.data?.name ?? '');
    if (name !== 'skill' && !name.endsWith(':skill')) continue;
    calls += 1;
    let payload = {};
    try {
      payload = typeof event.data.arguments === 'string' ? JSON.parse(event.data.arguments) : (event.data.arguments ?? {});
    } catch {
      payload = {};
    }
    const slug = String(payload?.name ?? payload?.skill ?? payload?.slug ?? '');
    if (!slug || !known.has(slug)) continue;
    const at = Date.parse(event.time ?? '') || 0;
    const prior = counts.get(slug) ?? { loads: 0, first: at, last: at };
    prior.loads += 1;
    prior.first = prior.first ? Math.min(prior.first, at) : at;
    prior.last = Math.max(prior.last, at);
    counts.set(slug, prior);
    hit += 1;
  }
  if (hit > 0) sessions += 1;
}

const existing = (() => {
  const path = join(STORE, 'skill-usage.json');
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
})();

const merged = { ...existing };
let added = 0;
for (const [slug, row] of counts) {
  const prior = merged[slug] ?? { loads: 0 };
  const loads = Math.max(Number(prior.loads) || 0, row.loads);
  merged[slug] = {
    loads,
    firstLoadedAt: row.first ? new Date(row.first).toISOString() : prior.firstLoadedAt ?? null,
    lastLoadedAt: row.last ? new Date(row.last).toISOString() : prior.lastLoadedAt ?? null,
  };
  if (!existing[slug]) added += 1;
}

const top = [...counts.entries()].sort((a, b) => b[1].loads - a[1].loads).slice(0, 8);
console.log(`scanned ${files.length} logs (${unreadable} unreadable), ${calls} skill calls in ${sessions} sessions`);
console.log(`skills matched in the catalogue: ${counts.size} (of ${known.size})`);
for (const [slug, row] of top) console.log(`  ${String(row.loads).padStart(3)}  ${slug}`);
console.log(`would add ${added} new entries to skill-usage.json`);

if (!APPLY) {
  console.log('dry run — pass --apply to write');
} else if (added === 0 && Object.keys(existing).length > 0) {
  console.log('nothing new to write');
} else {
  writeFileSync(join(STORE, 'skill-usage.json'), `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  console.log('written');
}

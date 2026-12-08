/**
 * How often a distilled skill was actually loaded, and how much of the catalogue
 * is allowed to stay visible.
 *
 * Why this exists, measured on this machine on 2026-11-27:
 *
 *  - 527 skills sat in `$DSH_HOME/skills`, every one of them mirrored by this
 *    plugin, and **480 had never been loaded once**. Their names + descriptions are
 *    injected into every prompt: 53,778 characters ≈ 24,445 tokens per turn, about
 *    48.9M tokens per 2000 turns, 92.8% of it for lessons nobody ever opened.
 *  - The write path adds skills faster than anything removes them (517 → 527 in a
 *    few hours). Without a quota the catalogue only grows.
 *
 * So a skill now carries a load counter, and the mirror — not the store — is what
 * gets trimmed. A trimmed skill is still in `skills/index.json`, still searchable,
 * still returned by the panel; it simply stops paying the per-turn token tax.
 *
 * The rule used to keep anything produced in the last `recentDays` (30 days). With
 * a write path that can create >80 skills in one day, that made the grace window a
 * permanent exemption: measured on this machine, 118 of 120 mirrors were "fresh",
 * so the 120-slot cap withdrew nothing and ~1.1万 tokens/turn were billed for
 * lessons nobody had ever opened. Now a skill stays only if it was actually loaded,
 * or is inside a short `graceDays` creation window (a brand-new skill deserves a
 * few turns before being judged). "Keep what is actually used" must not mean
 * "keep whatever the distiller wrote recently".
 */

import fs from 'node:fs/promises';
import path from 'node:path';

const USAGE_FILE = 'skill-usage.json';
const MAX_TRACKED = 2000;

function usagePath(storeRoot) {
  return path.join(storeRoot, USAGE_FILE);
}

/** `{ [slug]: { loads, lastLoadedAt, firstLoadedAt } }`, or `{}` when unreadable. */
export async function readUsage(storeRoot) {
  try {
    const parsed = JSON.parse(await fs.readFile(usagePath(storeRoot), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function writeUsage(storeRoot, usage) {
  const target = usagePath(storeRoot);
  const tmp = `${target}.tmp-${process.pid}`;
  await fs.writeFile(tmp, `${JSON.stringify(usage, null, 2)}\n`);
  await fs.rename(tmp, target);
}

/**
 * Count one load. Returns the new record, or `null` when the write failed.
 *
 * Never throws: a failed counter must not break the tool call that triggered it —
 * the user asked for a skill, not for bookkeeping.
 */
export async function recordLoad(storeRoot, slug, { now = Date.now() } = {}) {
  const key = String(slug ?? '').trim();
  if (key === '') return null;
  try {
    const usage = await readUsage(storeRoot);
    const stamp = new Date(now).toISOString();
    const existing = usage[key] ?? { loads: 0, firstLoadedAt: stamp, lastLoadedAt: stamp };
    usage[key] = {
      loads: (Number(existing.loads) || 0) + 1,
      firstLoadedAt: existing.firstLoadedAt ?? stamp,
      lastLoadedAt: stamp,
    };
    const keys = Object.keys(usage);
    if (keys.length > MAX_TRACKED) {
      // Trim the least recently loaded, so the file cannot grow without bound.
      const drop = keys
        .sort((a, b) => String(usage[a].lastLoadedAt ?? '').localeCompare(String(usage[b].lastLoadedAt ?? '')))
        .slice(0, keys.length - MAX_TRACKED);
      for (const old of drop) delete usage[old];
    }
    await writeUsage(storeRoot, usage);
    return usage[key];
  } catch {
    return null;
  }
}

/**
 * Apply the cap so that a pin cannot be squeezed out by other rows.
 *
 * Pins carry no evidence of use by themselves, so a plain `slice(0, max)` would
 * evict exactly the rows the caller asked to protect — which is what the first
 * version did until the test for it failed.
 */
function keepWithin(wanted, max) {
  const limit = Math.max(0, max);
  const pinned = wanted.filter((row) => row.pinned);
  const rest = wanted.filter((row) => !row.pinned);
  return [...pinned, ...rest.slice(0, Math.max(0, limit - pinned.length))];
}

/**
 * Which mirrors to keep and which to withdraw.
 *
 * Pure on purpose: the decision is the part worth testing, and it must not depend
 * on the clock or the filesystem to be reproducible.
 */
export function decideMirrorQuota({
  entries = {},
  usage = {},
  max = 120,
  recentDays = 30,
  graceDays = 3,
  now = Date.now(),
  alwaysKeep = [],
} = {}) {
  const pinned = new Set(alwaysKeep.map(String));
  const graceMs = Math.max(0, graceDays) * 24 * 60 * 60 * 1000;
  const rows = [];
  for (const [slug, entry] of Object.entries(entries)) {
    if (!entry || typeof entry !== 'object') continue;
    // Only touch entries we published; a hand-written skill in the same directory
    // is not ours to withdraw.
    if (!entry.mirror) continue;
    const record = usage[slug] ?? {};
    const loads = Number(record.loads) || 0;
    const created = Date.parse(String(entry.createdAt ?? '')) || 0;
    const loadedAt = Date.parse(String(record.lastLoadedAt ?? '')) || 0;
    const fresh = created > 0 && now - created <= graceMs;
    rows.push({ slug, loads, created, loadedAt, fresh, pinned: pinned.has(slug) });
  }

  const wanted = rows.filter((row) => row.pinned || row.loads > 0 || row.fresh);
  // Rank by evidence of use, then by recency, then by name so the outcome is
  // deterministic when callers run the same pass twice.
  wanted.sort((a, b) => {
    if (b.loads !== a.loads) return b.loads - a.loads;
    if (b.loadedAt !== a.loadedAt) return b.loadedAt - a.loadedAt;
    if (b.created !== a.created) return b.created - a.created;
    return a.slug.localeCompare(b.slug);
  });
  const keep = keepWithin(wanted, max);
  const keptSlugs = new Set(keep.map((row) => row.slug));
  const unmirror = rows
    .filter((row) => !keptSlugs.has(row.slug))
    .map((row) => row.slug)
    .sort();

  return {
    keep: keep.map((row) => row.slug),
    unmirror,
    mirrored: rows.length,
    max,
    // Kept for callers that still display `recentDays`; the retention rule now
    // uses `graceDays`, so displaying the old number would be misleading.
    recentDays: graceDays,
    graceDays,
  };
}

/**
 * Recall telemetry: cheap local evidence about whether memory retrieval helps.
 *
 * Every memory_recall / skill_recall call appends one bounded JSON line with the
 * query, result counts, bytes returned and latency. Feedback is stored
 * separately keyed by queryId. Nothing here leaves the machine, and the log is
 * trimmed so it cannot grow without bound.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_LINES = 2000;
const KEEP_LINES = 1500;
let seq = 0;

function metricsDir(storeRoot) {
  return path.join(storeRoot, '.metrics');
}

function eventsFile(storeRoot) {
  return path.join(metricsDir(storeRoot), 'recall.ndjson');
}

function feedbackFile(storeRoot) {
  return path.join(metricsDir(storeRoot), 'feedback.ndjson');
}

export function newQueryId() {
  seq = (seq + 1) % 100000;
  return `q${Date.now().toString(36)}${seq.toString(36)}`;
}

async function appendBounded(file, record) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, `${JSON.stringify(record)}\n`, 'utf8');
  try {
    const stat = await fs.stat(file);
    // Rough guard: each line ~300 bytes; only trim when clearly oversized.
    if (stat.size < MAX_LINES * 600) return;
    const lines = (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean);
    if (lines.length > MAX_LINES) {
      await fs.writeFile(file, `${lines.slice(-KEEP_LINES).join('\n')}\n`, 'utf8');
    }
  } catch {
    /* telemetry must never break recall */
  }
}

/** Record one recall call. Never throws. */
export async function recordRecall(storeRoot, {
  id = newQueryId(),
  tool = 'memory_recall',
  query = '',
  filters = null,
  returned = 0,
  facts = 0,
  topics = 0,
  memories = 0,
  excerpts = 0,
  chars = 0,
  empty = returned === 0,
  latencyMs = 0,
  truncated = false,
  deepScan = false,
} = {}) {
  const record = {
    at: new Date().toISOString(),
    id: String(id),
    tool: String(tool),
    query: String(query).slice(0, 300),
    filters: filters ?? undefined,
    returned: Number(returned) || 0,
    facts: Number(facts) || 0,
    topics: Number(topics) || 0,
    memories: Number(memories) || 0,
    excerpts: Number(excerpts) || 0,
    chars: Number(chars) || 0,
    empty: Boolean(empty),
    latencyMs: Math.max(0, Math.round(Number(latencyMs) || 0)),
    truncated: Boolean(truncated),
    deepScan: Boolean(deepScan),
  };
  try {
    await appendBounded(eventsFile(storeRoot), record);
  } catch {
    /* ignore */
  }
  return record;
}

/** Record whether a recalled result was actually used. Never throws. */
export async function recordFeedback(storeRoot, { queryId, useful, note = '' } = {}) {
  if (!queryId) return { ok: false, code: 'error.input.queryId', message: 'queryId is required' };
  const record = {
    at: new Date().toISOString(),
    queryId: String(queryId),
    useful: Boolean(useful),
    note: String(note ?? '').slice(0, 500),
  };
  try {
    await appendBounded(feedbackFile(storeRoot), record);
    return { ok: true, record };
  } catch (error) {
    return { ok: false, code: 'error.write.feedback', message: String(error?.message ?? error) };
  }
}

async function readLines(file) {
  try {
    return (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

/** Aggregate recent metrics, optionally filtered by tool and/or queryId. */
export async function summarizeMetrics(storeRoot, { limit = 500, tool = null, queryId = null } = {}) {
  const max = Math.max(1, Math.min(5000, Number(limit) || 500));
  const all = await readLines(eventsFile(storeRoot));
  const events = all.filter((row) => (!tool || row.tool === tool) && (!queryId || row.id === queryId)).slice(-max);
  const feedback = await readLines(feedbackFile(storeRoot));
  const feedbackById = new Map();
  for (const row of feedback) if (row?.queryId) feedbackById.set(row.queryId, row);

  const latencies = events.map((row) => Number(row.latencyMs) || 0);
  const chars = events.map((row) => Number(row.chars) || 0);
  const empty = events.filter((row) => row.empty || (Number(row.returned) || 0) === 0).length;
  const useful = events.filter((row) => feedbackById.get(row.id)?.useful === true).length;
  const notUseful = events.filter((row) => feedbackById.get(row.id)?.useful === false).length;
  const byTool = {};
  const queries = new Map();
  for (const row of events) {
    const key = row.tool ?? 'unknown';
    byTool[key] = (byTool[key] ?? 0) + 1;
  }
  for (const row of events) {
    const key = String(row.query ?? '').trim().toLowerCase();
    if (key) queries.set(key, (queries.get(key) ?? 0) + 1);
  }
  const round = (n, digits = 1) => Number(n.toFixed(digits));
  return {
    ok: true,
    window: events.length,
    totalRecorded: all.length,
    empty,
    emptyRate: events.length === 0 ? 0 : round(empty / events.length, 3),
    avgChars: events.length === 0 ? 0 : Math.round(chars.reduce((a, b) => a + b, 0) / chars.length),
    avgLatencyMs: events.length === 0 ? 0 : round(latencies.reduce((a, b) => a + b, 0) / latencies.length, 2),
    p50LatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    truncated: events.filter((row) => row.truncated).length,
    feedback: {
      recorded: useful + notUseful,
      useful,
      notUseful,
      usefulRate: useful + notUseful === 0 ? null : round(useful / (useful + notUseful), 3),
    },
    byTool,
    topQueries: [...queries.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
      .map(([query, count]) => ({ query, count })),
    recent: events.slice(-10).reverse().map((row) => ({
      id: row.id, at: row.at, tool: row.tool, query: row.query,
      returned: row.returned, chars: row.chars, latencyMs: row.latencyMs,
      empty: row.empty, truncated: row.truncated,
      useful: feedbackById.get(row.id)?.useful ?? null,
    })),
  };
}

export async function readRecentQueries(storeRoot, limit = 8) {
  const all = await readLines(eventsFile(storeRoot));
  return all.slice(-Math.max(1, limit));
}

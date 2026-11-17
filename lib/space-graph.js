/**
 * Spatial graph of the working-memory store, for the overview 3D view.
 *
 * The graph is derived from the same store the rest of the plugin reads:
 *   主题 (topic)   - a cluster of related facts, positioned by its composition
 *   类 (category)  - a fact kind (decision / fact / preference / ...), a spatial
 *                   anchor; topics are pulled toward the categories they hold
 *   提炼内容 (refined) - individual facts and per-session memories, placed
 *                   around their topic
 *   原始文档 (doc) - archived full transcripts, attached to their topic
 *
 * Positions are deterministic: the same store always yields the same scene.
 */

import { readFacts, FACT_KINDS } from './facts.js';
import { readMemoryIndex } from './memory-store.js';
import { readContentIndex } from './content-archive.js';

const GOLDEN = Math.PI * (3 - Math.sqrt(5));

function hash32(text) {
  let h = 0x811c9dc5;
  const str = String(text ?? '');
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function sphereDir(index, count, radius) {
  const y = 1 - (2 * (index + 0.5)) / count;
  const rAtY = Math.sqrt(Math.max(0, 1 - y * y));
  const theta = GOLDEN * index;
  // `y` is normalised to [-1, 1] above, so it needs the same radius scaling as
  // x and z. Without it every "sphere" is a disc two units thick: the whole
  // scene collapsed onto a plane and rotating it looked like nothing happened.
  return { x: Math.cos(theta) * rAtY * radius, y: y * radius, z: Math.sin(theta) * rAtY * radius };
}

/**
 * A label short enough to read as a word in the cloud.
 *
 * Facts and memories carry a full sentence (or a whole paragraph, for a
 * distilled memory). Rendered verbatim they overlap into an unreadable mat and
 * the canvas has to clip every one of them, so the cloud gets a short handle and
 * the detail card keeps the full text as `body`.
 */
const LABEL_CHARS = 22;
/**
 * Whitespace runs, built from a char code so the pattern cannot be mangled by
 * the tooling that writes this file — it lost its backslash once already, which
 * silently turned `\s+` into a literal `s+` and left every label un-collapsed.
 */
const WS_RUN = new RegExp(`[${String.fromCharCode(92)}s]+`, 'g');
function shortLabel(text, fallback) {
  const flat = String(text ?? '').replace(WS_RUN, ' ').trim();
  if (flat === '') return String(fallback ?? '');
  // Prefer to break on a clause boundary so the handle still reads like a phrase.
  const head = flat.split(/[。；;，,：:（(]/)[0].trim() || flat;
  if (head.length <= LABEL_CHARS) return head;
  return `${head.slice(0, LABEL_CHARS)}…`;
}
function topicForMemory(entry, topics) {
  const sessionId = entry?.sessionId;
  const bySource = topics.find((topic) => (topic.sources ?? []).includes(sessionId));
  if (bySource) return bySource.label;
  const title = String(entry?.title ?? '').trim();
  if (title === '') return null;
  const byTitle = topics.find((topic) => topic.label && topic.label === title);
  if (byTitle) return byTitle.label;
  return topics
    .filter((topic) => topic.label && title.includes(topic.label))
    .sort((a, b) => b.label.length - a.label.length)[0]?.label ?? null;
}

/** Build the node/edge graph. `maxRefined` / `maxDocs` bound the scene size. */
export async function buildSpaceGraph(storeRoot, options = {}) {
  const maxRefined = Math.max(10, Math.min(2000, Number(options.maxRefined) > 0 ? Number(options.maxRefined) : 400));
  const maxDocs = Math.max(1, Math.min(1000, Number(options.maxDocs) > 0 ? Number(options.maxDocs) : 200));

  const [ledger, memoryIndex, contentIndex] = await Promise.all([
    readFacts(storeRoot),
    readMemoryIndex(storeRoot),
    readContentIndex(storeRoot),
  ]);

  const topics = Array.isArray(ledger.topics) ? ledger.topics : [];
  const liveFacts = (Array.isArray(ledger.facts) ? ledger.facts : []).filter((fact) => !fact.validUntil);
  const memories = Object.entries(memoryIndex.entries ?? {}).map(([sessionId, entry]) => ({ sessionId, ...entry }));
  const docs = Object.entries(contentIndex.entries ?? {}).map(([sessionId, entry]) => ({ sessionId, ...entry }));

  // categories: one anchor per fact kind actually present
  const kinds = FACT_KINDS.filter((kind) => liveFacts.some((fact) => fact.kind === kind));
  const catIndex = new Map(kinds.map((kind, i) => [kind, i]));
  const catAnchors = new Map();
  for (const kind of kinds) catAnchors.set(kind, sphereDir(catIndex.get(kind), kinds.length, 90));

  // topic composition from its facts (by kind)
  const topicFacts = new Map();
  for (const fact of liveFacts) {
    if (!fact.topic) continue;
    const bucket = topicFacts.get(fact.topic) ?? { count: 0, byKind: {} };
    bucket.count += 1;
    bucket.byKind[fact.kind] = (bucket.byKind[fact.kind] ?? 0) + 1;
    topicFacts.set(fact.topic, bucket);
  }

  // Every topic sits on its own point of an even sphere, pulled toward the
  // category its facts lean to. The pull is a blend, not a projection: a pure
  // centroid collapses every topic with the same composition onto one point,
  // which flattened 69 of 76 topics into a 3-unit blob with no depth at all.
  const TOPIC_RADIUS = 150;
  const CATEGORY_PULL = 0.42;
  const topicPos = new Map();
  topics.forEach((topic, i) => {
    const composition = topicFacts.get(topic.label) ?? { count: 0, byKind: {} };
    const kindsPresent = Object.keys(composition.byKind).filter((kind) => catAnchors.has(kind));
    const base = sphereDir(i, Math.max(topics.length, 1), TOPIC_RADIUS);
    let dir = null;
    if (kindsPresent.length > 0) {
      const total = kindsPresent.reduce((sum, kind) => sum + composition.byKind[kind], 0);
      const lean = { x: 0, y: 0, z: 0 };
      for (const kind of kindsPresent) {
        const anchor = catAnchors.get(kind);
        const weight = composition.byKind[kind] / total;
        lean.x += anchor.x * weight;
        lean.y += anchor.y * weight;
        lean.z += anchor.z * weight;
      }
      const len = Math.hypot(lean.x, lean.y, lean.z);
      if (len > 1e-6) dir = { x: lean.x / len, y: lean.y / len, z: lean.z / len };
    }
    const pos = dir
      ? {
        x: base.x * (1 - CATEGORY_PULL) + dir.x * TOPIC_RADIUS * CATEGORY_PULL,
        y: base.y * (1 - CATEGORY_PULL) + dir.y * TOPIC_RADIUS * CATEGORY_PULL,
        z: base.z * (1 - CATEGORY_PULL) + dir.z * TOPIC_RADIUS * CATEGORY_PULL,
      }
      : { x: base.x, y: base.y, z: base.z };
    pos.z += ((hash32(topic.id ?? topic.label) % 100) / 100 - 0.5) * 40;
    topicPos.set(topic.label, pos);
  });

  // sample refined content deterministically
  const factNodes = liveFacts
    .slice()
    .sort((a, b) => Number(b.hits ?? 0) - Number(a.hits ?? 0) || String(b.id).localeCompare(String(a.id)))
    .slice(0, maxRefined);

  const memoryNodes = memories
    .slice()
    .sort((a, b) => String(b.digestedAt ?? '').localeCompare(String(a.digestedAt ?? '')))
    .slice(0, Math.max(1, Math.floor(maxRefined / 2)));

  const docNodes = docs
    .slice()
    .sort((a, b) => String(b.archivedAt ?? b.sessionCreatedAt ?? '').localeCompare(String(a.archivedAt ?? a.sessionCreatedAt ?? '')))
    .slice(0, maxDocs);

  const nodes = [];
  const edges = [];
  const pushNode = (node) => nodes.push(node);

  for (const kind of kinds) {
    const anchor = catAnchors.get(kind);
    pushNode({ id: `c:${kind}`, kind: 'category', label: kind, ref: kind, x: anchor.x, y: anchor.y, z: anchor.z, size: 9 });
  }

  for (const topic of topics) {
    const pos = topicPos.get(topic.label);
    const size = 7 + Math.min(40, (topicFacts.get(topic.label)?.count ?? 0)) * 0.4;
    pushNode({
      id: `t:${topic.id}`, kind: 'topic', label: shortLabel(topic.label, topic.id), body: topic.label, ref: topic.id,
      x: pos.x, y: pos.y, z: pos.z, size,
      factCount: topicFacts.get(topic.label)?.count ?? 0,
    });
  }

  const offsetFor = (key) => {
    const h = hash32(key);
    const a = (h % 1000) / 1000 * Math.PI * 2;
    const r = 26 + ((h >>> 10) % 30);
    return { x: Math.cos(a) * r, y: Math.sin(a) * r, z: (((h >>> 20) % 100) / 100 - 0.5) * 30 };
  };

  for (const fact of factNodes) {
    const pos = topicPos.get(fact.topic) ?? { x: 0, y: 0, z: 0 };
    const off = offsetFor(`f:${fact.id}`);
    pushNode({
      id: `f:${fact.id}`, kind: 'refined', kindOf: fact.kind,
      label: shortLabel(fact.text, fact.id), body: fact.text, ref: fact.id, topic: fact.topic ?? null,
      x: pos.x + off.x, y: pos.y + off.y, z: pos.z + off.z,
      size: 3 + Math.min(9, Math.log2(1 + Number(fact.hits ?? 0)) * 2.2),
    });
  }

  for (const memory of memoryNodes) {
    const label = topicForMemory(memory, topics);
    const pos = label ? topicPos.get(label) : { x: 0, y: 0, z: 0 };
    const off = offsetFor(`m:${memory.sessionId}`);
    pushNode({
      id: `m:${memory.sessionId}`, kind: 'refined', kindOf: 'memory',
      label: shortLabel(memory.title, memory.sessionId), body: memory.title ?? null, ref: memory.sessionId, topic: label,
      x: pos.x + off.x, y: pos.y + off.y, z: pos.z + off.z, size: 4,
    });
  }

  for (const doc of docNodes) {
    const label = topics.find((topic) => (topic.sources ?? []).includes(doc.sessionId))?.label ?? null;
    const pos = label ? topicPos.get(label) : { x: 0, y: 0, z: 0 };
    const off = offsetFor(`d:${doc.sessionId}`);
    pushNode({
      id: `d:${doc.sessionId}`, kind: 'doc',
      label: shortLabel(doc.title, doc.sessionId), body: doc.title ?? null, ref: doc.sessionId, topic: label,
      x: pos.x + off.x, y: pos.y + off.y, z: pos.z + off.z, size: 4,
    });
  }

  // edges
  for (const topic of topics) {
    const topicId = `t:${topic.id}`;
    for (const kind of topic.kinds ?? []) {
      if (catAnchors.has(kind)) edges.push({ from: topicId, to: `c:${kind}`, kind: 'has-category' });
    }
  }
  for (const fact of factNodes) {
    if (!fact.topic) continue;
    const topic = topics.find((candidate) => candidate.label === fact.topic);
    if (!topic) continue;
    edges.push({ from: `t:${topic.id}`, to: `f:${fact.id}`, kind: 'contains' });
  }
  for (const node of nodes) {
    if (node.kind !== 'refined' || !node.topic) continue;
    const topic = topics.find((candidate) => candidate.label === node.topic);
    if (!topic) continue;
    edges.push({ from: `t:${topic.id}`, to: node.id, kind: 'contains' });
  }
  for (const doc of docNodes) {
    const topic = topics.find((candidate) => (candidate.sources ?? []).includes(doc.sessionId));
    if (!topic) continue;
    edges.push({ from: `t:${topic.id}`, to: `d:${doc.sessionId}`, kind: 'sources' });
  }
  for (const fact of factNodes) {
    for (const source of fact.sources ?? []) {
      if (docNodes.some((doc) => doc.sessionId === source)) {
        edges.push({ from: `f:${fact.id}`, to: `d:${source}`, kind: 'derived-from' });
      }
    }
  }
  const count = (kind) => nodes.filter((node) => node.kind === kind).length;
  return {
    ok: true,
    nodes,
    edges,
    groups: [
      { kind: 'topic', label: '主题', count: count('topic') },
      { kind: 'category', label: '类', count: count('category') },
      { kind: 'refined', label: '提炼内容', count: count('refined') },
      { kind: 'doc', label: '原始文档', count: count('doc') },
    ],
    stats: {
      topics: count('topic'),
      categories: count('category'),
      refined: count('refined'),
      docs: count('doc'),
      total: nodes.length,
      storeFacts: liveFacts.length,
      storeMemories: memories.length,
      storeDocs: docs.length,
    },
  };
}

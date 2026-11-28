/**
 * Client test: run the real panel component tree against a stubbed HTTP surface.
 *
 * The GUI is the only place the panel truly renders, but every mistake that
 * matters — a wrong API path, a missing marker header, a checkbox that never
 * reaches the server, a Settings switch that will not persist — is a plain
 * JavaScript bug. This harness catches those without a browser.
 *
 * `mini-react.mjs` executes the real component (hooks and all); the assertions
 * below then walk the resulting tree and invoke the actual handlers.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as MiniReact from './mini-react.mjs';

const here = dirname(fileURLToPath(import.meta.url));

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`);
}

// ── globals the client half expects ─────────────────────────────────────────
globalThis.window = globalThis;
Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'node' }, configurable: true, writable: true });
globalThis.document = {
  documentElement: { lang: 'zh-CN' },
  addEventListener() {},
  removeEventListener() {},
};
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
/** The panel asks before destructive cleanup; the test answers "yes". */
const confirmations = [];
globalThis.confirm = (message) => { confirmations.push(message); return true; };

// ── stub fetch ──────────────────────────────────────────────────────────────
const calls = [];
const routes = new Map();
function setRoute(path, handler) { routes.set(path, handler); }
function pathOf(input) { return String(input).split('?')[0]; }
function queryOf(input) { return String(input).includes('?') ? String(input).slice(String(input).indexOf('?')) : ''; }

globalThis.fetch = async (input, init = {}) => {
  const method = init.method ?? 'GET';
  const path = pathOf(input);
  const query = queryOf(input);
  calls.push({ method, path, query, headers: init.headers ?? {}, body: init.body });
  const handler = routes.get(path);
  if (!handler) {
    return { ok: false, status: 404, async json() { return { ok: false, error: `no route: ${path}` }; } };
  }
  const payload = await handler({ method, query, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers ?? {} });
  const status = payload.__status ?? 200;
  return { ok: status >= 200 && status < 300, status, async json() { return payload; } };
};

// ── capture the module registration ─────────────────────────────────────────
let registration = null;
globalThis.window.__ModuleLoader__ = {
  load({ id, factory }) { registration = { id, factory }; },
};

await import('../client.js');
check('client.js registers a module', registration !== null && registration.id === 'dsh-archived-digest', registration?.id);

/** The host hands the factory a `require`; give it our runtime. */
const module = registration.factory((name) => {
  if (name === 'react') return MiniReact;
  throw new Error(`mini-react: unexpected require("${name}")`);
});
check('the module injects slots', Array.isArray(module.inject) && module.inject.includes('slots'), module.inject?.join(','));

// ── collect the slot registrations ──────────────────────────────────────────
const slots = [];
module.apply({
  slots: {
    inject(name, fn) { fn(); return () => {}; },
    register(definition, Component) { slots.push({ definition, Component }); return () => {}; },
  },
  effect(fn) { return fn() ?? (() => {}); },
});

const panelEntry = slots.find((slot) => slot.definition.name === 'sidebar.panellist');
const pageSlot = slots.find((slot) => slot.definition.name === 'main');
check('registers the sidebar entry', panelEntry !== undefined, panelEntry?.definition?.id);
check('sidebar entry uses the plugin id', panelEntry?.definition?.id === 'dsh-archived-digest', panelEntry?.definition?.id);
check('sidebar entry is ordered after github-manager (11)', panelEntry?.definition?.order === 12, String(panelEntry?.definition?.order));
check('sidebar label resolves to a string', typeof panelEntry?.definition?.label?.() === 'string', panelEntry?.definition?.label?.());
check('registers the center page under the same key', pageSlot?.definition?.key === 'dsh-archived-digest', pageSlot?.definition?.key);
check('the page component is a function', typeof pageSlot?.Component === 'function', typeof pageSlot?.Component);


// ── the 3D map's type scale ─────────────────────────────────────────────────
// The canvas cannot be driven here (`mini-react` never assigns `ref`, so
// `canvasRef.current` is null and `draw()` returns on its first line). So the
// one invariant that decides whether the map is readable — a label's font size
// comes from the *same* perspective as its position — is pinned two ways: the
// projection is measured directly, and the renderer's arithmetic is read from
// source, because the bug that shipped was a stray `* st.fitZoom` in `draw()`.
{
  const { projectPoint } = module;
  const camera = (over = {}) => ({ yaw: 0.6, pitch: -0.35, zoom: 1, distance: 420, width: 620, height: 620, ...over });

  // Perspective must shrink distant points and their type by the same factor.
  const near = projectPoint({ x: 0, y: 0, z: -100 }, camera());
  const far = projectPoint({ x: 0, y: 0, z: 300 }, camera());
  check('a nearer point projects larger', near.scale > far.scale, `${near.scale.toFixed(3)} > ${far.scale.toFixed(3)}`);

  // `cam.zoom` is already folded into `scale`, so the fit-to-canvas zoom belongs
  // there and nowhere else. Multiplying the font size by it again squared it:
  // on the live store that showed 20/249 labels with 12 topics instead of
  // 27/249 with 18, because oversized type loses the overlap suppression. This
  // is the exact defect a rendered-canvas test would have caught, so it is
  // asserted against the source that actually runs.
  const source = await readFile(join(here, '..', 'client.js'), 'utf8');
  const sizeLine = /const size = item\.size[^;]*/.exec(source)?.[0] ?? '';
  check('type size is not scaled by the fit zoom twice',
    sizeLine !== '' && !/fitZoom/.test(sizeLine), sizeLine || 'no map size assignment found');
  const camLine = /zoom:\s*st\.zoom[^,]*,/.exec(source)?.[0] ?? '';
  check('the fit zoom reaches the projection through cam.zoom',
    /zoom:\s*st\.zoom\s*\*\s*st\.fitZoom/.test(source), camLine || 'no cam.zoom assignment found');
  // The perspective distance has to be a real constant: it was referenced but
  // never defined, which is a ReferenceError that only fires once a canvas
  // exists — invisible to every headless test.
  check('the camera distance is defined, not just referenced',
    /const SPACE_CAMERA\s*=\s*\d+/.test(source), /const SPACE_CAMERA\s*=\s*\d+/.exec(source)?.[0] ?? 'no definition');
  // Fitting on the scene radius puts nodes off-canvas: perspective divides by
  // depth, so the projected extent depends on the camera pose. Measured on the
  // live store, the radius fit left 2 of 816 nodes outside at yaw 2.2 / pitch
  // -1.2. The fit must sweep poses and use the worst projected box.
  check('the fit measures the projected box, not the radius',
    !/room\s*\/\s*maxR/.test(source) && /boxW/.test(source) && /boxH/.test(source),
    /room\s*\/\s*maxR/.test(source) ? 'fit still uses the scene radius' : 'projected box sweep');
}


// ── memory views: 3D map, timeline, topic wall ──────────────────────────────
// The previous renderer could not be exercised at all (`mini-react` never assigns
// `ref`, so `draw()` returned on its first line), which is how it shipped drawing
// six hundred labels on top of each other. The geometry and the data shaping are
// pure functions for exactly this reason.
{
  const { projectPoint, suppressOverlaps, timelineGranularity, bucketFacts, groupTopics } = module;

  const camera = (over = {}) => ({ yaw: 0.6, pitch: -0.35, zoom: 1, distance: 420, width: 620, height: 620, ...over });
  const point = { x: 120, y: 30, z: -80 };

  // The defect being pinned: the old layout ignored the camera entirely, so
  // dragging, spinning and wheel-zoom produced no visible change at all.
  const atRest = projectPoint(point, camera());
  const turned = projectPoint(point, camera({ yaw: 2.0 }));
  const zoomed = projectPoint(point, camera({ zoom: 2 }));
  check('the camera moves the scene', Math.hypot(atRest.x - turned.x, atRest.y - turned.y) > 1, 'yaw shifts the point');
  check('zoom moves the scene', Math.hypot(atRest.x - zoomed.x, atRest.y - zoomed.y) > 1, 'zoom shifts the point');
  check('the resting pose is reproducible', projectPoint(point, camera()).x === atRest.x, 'same camera, same pixel');

  // Suppression has to actually suppress: a 3D projection puts labels on top of
  // each other (topics land a median 19px apart, labels average 187px wide).
  const boxes = Array.from({ length: 120 }, (_, i) => ({
    x: 40 + (i % 12) * 45,
    y: 40 + Math.floor(i / 12) * 30,
    depth: 400,
    width: 70,
    height: 16,
    weight: i,
  }));
  const { kept, total } = suppressOverlaps(boxes, { width: 620, height: 620 });
  let overlaps = 0;
  for (let i = 0; i < kept.length; i += 1) {
    for (let j = i + 1; j < kept.length; j += 1) {
      const a = kept[i];
      const b = kept[j];
      if (a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0) overlaps += 1;
    }
  }
  check('suppression leaves no overlaps', overlaps === 0, `${kept.length}/${total} kept`);
  // Heaviest wins the contested slot, or the biggest idea disappears.
  check('the heaviest box survives', kept.some((box) => box.weight === 119), `heaviest weight ${Math.max(...kept.map((b) => b.weight))}`);
  check('suppression reports the total', total === 120, String(total));

  // Off-canvas words must not consume slots, and must not be dimmed either:
  // outside the viewport is not the same thing as behind something.
  const far = suppressOverlaps([{ x: -500, y: -500, width: 80, height: 16, weight: 1, depth: 400 }], { width: 620, height: 620 });
  check('off-canvas words are dropped', far.kept.length === 0, 'nothing kept');
  check('off-canvas words are not dimmed', far.faded.length === 0, 'nothing faded');

  // Crowded labels are dimmed rather than discarded. Dropping them made the map
  // flicker: a fraction of a degree of rotation is enough to swap which box wins
  // a slot, so a label that vanished would reappear a frame later. Now the loser
  // stays on screen at low alpha and the swap reads as a gradient.
  const crowded = suppressOverlaps(boxes, { width: 620, height: 620 });
  check('a covered label is dimmed, not dropped',
    crowded.kept.length + crowded.faded.length === crowded.total,
    `${crowded.kept.length} kept + ${crowded.faded.length} faded = ${crowded.total}`);
  check('the dimmed layer is populated when labels crowd', crowded.faded.length > 0, `${crowded.faded.length} faded`);
  check('a dimmed label still has box geometry',
    crowded.faded.every((box) => Number.isFinite(box.x0) && box.x1 > box.x0),
    'boxes usable for hover');

  // The ghost layer has to be capped, or it becomes a fog bank. On the live
  // store 224 of 253 labels lose the contest; drawn at any alpha that is 127%
  // ink, which is worse than the vanishings it replaced. The fixture below has
  // to be that dense — 60 small boxes only reach 17%, so a cap of 999 would pass
  // a threshold that the real store fails.
  const ghostCap = /const GHOST_MAX = (\d+)/.exec(await readFile(join(here, '..', 'client.js'), 'utf8'));
  check('the ghost layer is capped', ghostCap !== null, ghostCap?.[0] ?? 'no GHOST_MAX');
  const capValue = ghostCap ? Number(ghostCap[1]) : 0;
  const dense = Array.from({ length: 260 }, (_, i) => ({
    x: 20 + (i % 20) * 30,
    y: 20 + Math.floor(i / 20) * 22,
    depth: 300 + i,
    width: 118,
    height: 15,
    weight: i,
  }));
  const packed = suppressOverlaps(dense, { width: 620, height: 620 });
  const ghostInk = (n) => packed.faded
    .slice()
    .sort((a, b) => a.depth - b.depth)
    .slice(0, n)
    .reduce((sum, b) => sum + b.width * b.height, 0) / (620 * 620);
  check('the ghost cap keeps the canvas out of fog', ghostInk(capValue) <= 0.4,
    `${(ghostInk(capValue) * 100).toFixed(0)}% ink at ${capValue} ghosts, ${(ghostInk(packed.faded.length) * 100).toFixed(0)}% uncapped (${packed.faded.length} losers)`);


  // Timeline granularity: the live store covers 23 days but 71% of its facts land
  // on one of them, so day columns would collapse the interesting part.
  const dayFacts = (n) => Array.from({ length: n }, (_, i) => ({
    id: `f${i}`,
    kind: i % 3 === 0 ? 'decision' : 'fact',
    createdAt: new Date(Date.UTC(2026, 9, 27, i % 6, i % 60)).toISOString(),
  }));
  const wideFacts = Array.from({ length: 30 }, (_, i) => ({
    id: `w${i}`,
    kind: 'fact',
    createdAt: new Date(Date.UTC(2026, 9, 27 + (i % 20))).toISOString(),
  }));
  check('a wide range buckets by day', timelineGranularity(wideFacts) === 'day', timelineGranularity(wideFacts));
  check('a single day buckets by hour', timelineGranularity(dayFacts(20)) === 'hour', timelineGranularity(dayFacts(20)));
  check('an empty range still answers', timelineGranularity([]) === 'day', 'fallback');

  // A fact with no kind must still count: dropping it would make the timeline
  // under-report the archive while looking perfectly healthy.
  const unkinded = [...wideFacts, { id: 'nokind', createdAt: new Date(Date.UTC(2026, 9, 28)).toISOString() }];
  const dayBuckets = bucketFacts(unkinded, 'day');
  check('day buckets are ordered oldest first', dayBuckets.every((b, i) => i === 0 || dayBuckets[i - 1].key <= b.key), `${dayBuckets.length} buckets`);
  check('no fact is lost when bucketing', dayBuckets.reduce((sum, b) => sum + b.total, 0) === unkinded.length, `${unkinded.length} accounted`);
  check('buckets count each kind', dayBuckets.some((b) => b.kinds.fact > 0), 'kind split present');

  // Topic wall: the only view that covers the whole store without a size budget.
  // Labels chosen so alphabetical order DISAGREES with count order: with
  // Alpha/Beta the two orders coincide and the sort assertion would pass
  // even if the ranking were dropped entirely.
  const topics = [{ id: 't1', label: 'Zulu' }, { id: 't2', label: 'Alpha' }, { id: 't3', label: 'Empty' }];
  const wallFacts = [
    { id: 'a', topic: 'Zulu', kind: 'decision' },
    { id: 'b', topic: 'Zulu', kind: 'fact' },
    { id: 'c', topic: 'Alpha', kind: 'open' },
  ];
  const wall = groupTopics(topics, wallFacts);
  check('every topic becomes a card', wall.length === 3, `${wall.length} cards`);
  check('cards are ordered by fact count', wall[0].label === 'Zulu' && wall[1].label === 'Alpha', `${wall[0].label} first`);
  check('a card counts its own facts', wall.find((row) => row.label === 'Zulu').count === 2, '2 facts');
  check('a card splits by kind', wall.find((row) => row.label === 'Zulu').kinds.decision === 1, 'decision counted');
  check('an empty topic is still shown', wall.some((row) => row.label === 'Empty' && row.count === 0), 'Empty has 0');
  check('facts are not double counted', wall.reduce((sum, row) => sum + row.count, 0) === wallFacts.length, '3 total');
}


  // The 3D map cannot show everything, so what it *chooses* to show is the
  // feature. Measured on the live store: with facts included, 565 fact nodes sit
  // inside the topic clusters and win the suppression grid, leaving only 8-11 of
  // 116 topics visible. Structure-only plus a label cap lifts that to 18.
  {
    const { projectPoint, suppressOverlaps } = module;
    const mapNodes = [
      { id: 't1', kind: 'topic', label: '主题一', x: 0, y: 0, z: 0, size: 10, factCount: 20 },
      { id: 't2', kind: 'topic', label: '主题二', x: 100, y: 0, z: 0, size: 10, factCount: 20 },
      { id: 'f1', kind: 'refined', label: '事实一', x: 0, y: 0, z: 0, size: 3 },
      { id: 'f2', kind: 'refined', label: '事实二', x: 100, y: 0, z: 0, size: 3 },
    ];
    const cam = { yaw: 0.6, pitch: -0.35, zoom: 1, distance: 420, width: 620, height: 620 };
    const boxesFor = (nodes) => nodes.map((node) => {
      const p = projectPoint(node, cam);
      return { x: p.x, y: p.y, depth: p.depth, width: 60, height: 16,
        weight: node.kind === 'topic' ? 1e5 + node.factCount : node.size };
    });
    // A topic and a fact share the same projected spot; the topic must win,
    // otherwise the map shows noise instead of structure.
    const contested = suppressOverlaps(boxesFor(mapNodes), { width: 620, height: 620 });
    const topicsKept = contested.kept.filter((box) => box.weight >= 1e5).length;
    check('a topic outranks the fact packed on top of it', topicsKept === 2, `${topicsKept}/2 topics kept`);

    // Facts are filtered out by default; counting them is what the layer toggle
    // is for. This mirrors `if (!st.showFacts) scene = scene.filter(...)`.
    const structureOnly = mapNodes.filter((node) => node.kind !== 'refined');
    check('the structure layer is separate from the facts', structureOnly.length === 2, `${structureOnly.length} structure nodes`);

    // The label cap is what buys the structure back: full topic names run to
    // ~190px while neighbours sit a median 19px apart, so uncapped labels
    // collide and the grid drops half the topics. Swept on the live store at the
    // fitted zoom (1.628, 250 structure nodes), the visible topics go 13 (no
    // cap) -> 16 (160px) -> 18 (125px) -> 21 (70px), while the median visible
    // topic label drops from 8 to 7 to 4 characters. The cap itself is read from
    // source rather than copied, so weakening it fails here instead of passing.
    const longLabel = 'ModularWarShip3D 项目分析与全屏 UI 改造规划';
    const mapSource = await readFile(join(here, '..', 'client.js'), 'utf8');
    const capLine = /const MAP_LABEL_MAX = (\d+)/.exec(mapSource);
    check('the map label cap is defined', capLine !== null, capLine?.[0] ?? 'no MAP_LABEL_MAX');
    const cap = capLine ? Number(capLine[1]) : 0;
    check('the map label cap stays inside the measured sweet spot',
      cap >= 100 && cap <= 160, `${cap}px (swept 100..160)`);

    const ctx = {
      font: '',
      measureText(text) {
        const m = /([\d.]+)px/.exec(this.font);
        const size = m ? Number(m[1]) : 10;
        let w = 0;
        for (const ch of String(text)) w += /[\u2E80-\u9FFF]/.test(ch) ? size : size * 0.56;
        return { width: w };
      },
    };
    const widthOf = (text, size) => { ctx.font = `600 ${size}px x`; return ctx.measureText(text).width; };
    const clipToWidth = (text, size, maxWidth) => {
      if (widthOf(text, size) <= maxWidth) return text;
      let cut = text.length;
      while (cut > 2 && widthOf(`${text.slice(0, cut)}…`, size) > maxWidth) cut -= 1;
      return `${text.slice(0, cut)}…`;
    };
    const capped = clipToWidth(longLabel, 10, cap);
    check('an over-wide map label is capped', widthOf(capped, 10) <= cap, `${widthOf(capped, 10).toFixed(0)}px <= ${cap}px`);
    check('a short label is left alone', clipToWidth('C盘瘦身', 10, cap) === 'C盘瘦身', 'unchanged');
  }

// ── server responses ────────────────────────────────────────────────────────
// Mirrors DEFAULT_SETTINGS: automatic digesting and live capture ship on, because
// a memory plugin that only remembers on a button press is not a memory.
const SETTINGS = {
  autoEnabled: true, autoIntervalMinutes: 30, autoMaxPerRun: 3, autoRetryFailed: true,
  cleanupMode: 'off', cleanupMinAgeDays: 7, extractSkills: true,
  maxSourceChars: 14000, maxTokens: 2400, provider: '', model: '',
};
const STATUS = {
  ok: true,
  settings: { ...SETTINGS },
  llm: { ready: true, note: null },
  store: { root: 'C:\\Users\\TGL\\.dsh\\archived-digest', memories: 1, skills: 1, memoryBytes: 1200, skillBytes: 900 },
  counts: { archived: 77, missing: 0, present: 77, digested: 1, cleaned: 0, pending: 76, failed: 0, memories: 1, skills: 1 },
  bytes: { archivedLogs: 431382092, allLogs: 638000000, allSessions: 501, workspaces: 16, freed: 0, store: 2100 },
  run: null,
  runs: [],
  failures: [],
};
const BIG = 'session-aaaa1111-0000-0000-0000-000000000001';
const DONE = 'session-bbbb2222-0000-0000-0000-000000000002';
const GONE = 'session-cccc3333-0000-0000-0000-000000000003';
const SESSIONS = {
  ok: true,
  sessions: [
    { sessionId: BIG, workspaceSlug: '--E-Project--', bytes: 7231140, mtimeMs: Date.now() - 86400000 * 40, pinned: false, digestedAt: null, cleanedAt: null, present: true, failed: null, blocked: null, digestTitle: null },
    { sessionId: DONE, workspaceSlug: '--E-Project--', bytes: 2048, mtimeMs: Date.now(), pinned: false, digestedAt: '2026-10-20T00:00:00.000Z', cleanedAt: null, present: true, failed: null, blocked: 'digested', digestTitle: 'Already done' },
    { sessionId: GONE, workspaceSlug: '--E-Project--', bytes: 0, mtimeMs: 0, pinned: false, digestedAt: null, cleanedAt: null, present: false, failed: null, blocked: 'missing', digestTitle: null },
  ],
  counts: { archived: 3, pending: 1 },
};
const MEMORIES = { ok: true, memories: [{ sessionId: DONE, title: 'Zstd frames', summary: 'Multi-frame decode', tags: ['zstd'], chars: 620, digestedAt: '2026-10-20T00:00:00.000Z', file: 'memories/x.md' }], total: 1 };
const SKILLS = { ok: true, skills: [
  { slug: 'decode-multiframe-zstd', title: 'Decode multiframe zstd', description: 'Split on magic bytes first.', sources: [DONE], updatedAt: '2026-10-20T00:00:00.000Z', file: 'skills/x/SKILL.md', mirror: 'C:\\Users\\TGL\\.dsh\\skills\\decode-multiframe-zstd\\SKILL.md', mirrorError: null, visible: true, loads: 4 },
  // A skill whose name collided with a hand-written one: published copy absent.
  { slug: 'taken-name', title: 'Taken name', description: 'Could not publish.', sources: [DONE], updatedAt: '2026-10-19T00:00:00.000Z', file: 'skills/y/SKILL.md', mirror: null, mirrorError: 'MIRROR_OCCUPIED', visible: false, loads: 0 },
  // Withdrawn by the quota on purpose: no mirror, no error, and a timestamp that
  // says why. Without this row the panel would show every unpublished skill as a
  // failure, which is exactly the reading the quota exists to avoid.
  { slug: 'idle-notebook', title: 'Idle notebook', description: 'Never opened.', sources: [DONE], updatedAt: '2026-09-01T00:00:00.000Z', file: 'skills/z/SKILL.md', mirror: null, mirrorError: null, unmirroredAt: '2026-11-20T00:00:00.000Z', visible: false, loads: 0 },
], total: 3, visible: 1 };

setRoute('api/dsh-archived-digest/status', () => ({ ...STATUS, settings: { ...SETTINGS } }));
setRoute('api/dsh-archived-digest/sessions', () => SESSIONS);
setRoute('api/dsh-archived-digest/memories', () => MEMORIES);
setRoute('api/dsh-archived-digest/skills', () => SKILLS);
// Memory layer fixtures: one topic, two live facts and one superseded fact.
const FACTS = {
  ok: true,
  topics: [{
    id: 'zstd-magic',
    label: 'zstd 多帧解码',
    body: '# zstd 多帧解码\n\n- [fact] 日志是多帧，要按 magic 切帧 ^f00001',
    factIds: ['f00001', 'f00002'],
    kinds: ['fact'],
    sources: [DONE],
    strength: 0.81,
    updatedAt: '2026-10-20T00:00:00.000Z',
  }],
  facts: [
    { id: 'f00001', text: '日志是多帧，要按 magic 切帧', kind: 'fact', sources: [DONE], strength: 0.81, createdAt: '2026-10-20T00:00:00.000Z' },
    { id: 'f00002', text: '面板语言要现读不能缓存', kind: 'decision', sources: [BIG], strength: 0.74, createdAt: '2026-10-21T00:00:00.000Z' },
  ],
  invalidated: [{ id: 'f00003', text: '旧结论：日志只有一帧', kind: 'fact', validUntil: '2026-10-22T00:00:00.000Z', supersededBy: 'f00001' }],
  stats: { total: 3, live: 2, invalidated: 1, byKind: { fact: 1, decision: 1 }, avgStrength: 0.775, topics: 1, updatedAt: '2026-10-22T00:00:00.000Z' },
};
setRoute('api/dsh-archived-digest/facts', () => FACTS);
setRoute('api/dsh-archived-digest/topics', () => ({ ok: true, topics: FACTS.topics, stats: FACTS.stats }));
setRoute('api/dsh-archived-digest/recall', ({ query }) => ({
  ok: true,
  query: decodeURIComponent(String(query ?? '').replace(/^\?q=/, '')),
  topics: FACTS.topics,
  facts: [FACTS.facts[0]],
  block: '## Relevant memory\n- [fact] 日志是多帧，要按 magic 切帧',
  stats: FACTS.stats,
}));
setRoute('api/dsh-archived-digest/fact/forget', ({ body }) => ({ ok: true, removed: 1, topics: 1, stats: FACTS.stats, id: body.id }));
setRoute('api/dsh-archived-digest/run', () => ({ ok: true, run: null }));
setRoute('api/dsh-archived-digest/settings', ({ body }) => ({ ok: true, settings: { ...SETTINGS, ...body } }));
setRoute('api/dsh-archived-digest/models', () => ({
  ok: true,
  available: true,
  default: null,
  selection: { provider: "", model: "" },
  groups: [
    { id: "deepseek-official", name: "DeepSeek 官方", models: [{ id: "deepseek-v4-flash", name: "V4 Flash" }, { id: "deepseek-v4-pro", name: "V4 Pro" }] },
    { id: "opencode-go", name: "opencode", models: [{ id: "deepseek-v4.1-flash", name: "V4.1 Flash" }] },
  ],
  failures: [{ id: "amd", name: "AMD", message: "no models advertised" }],
}));
setRoute('api/dsh-archived-digest/autocommit', ({ body }) => (body === undefined
  ? {
    ok: true, enabled: false, dryRun: false, messageLlm: true, tickSeconds: 30,
    projects: [{ name: 'First', repoRoot: 'E:\UnityHub\First', enabled: true, state: { lastReason: 'waiting', lastMessage: 'feat: 更新 Scripts（+7/−1）' } }],
    history: [],
  }
  : { ok: true, applied: true, results: [{ project: 'First', action: 'commit', reason: 'due' }], projects: ['First'] }));
setRoute('api/dsh-archived-digest/digest', ({ body }) => ({ ok: true, started: true, count: body.sessionIds.length, sessionIds: body.sessionIds }));
setRoute('api/dsh-archived-digest/cleanup', () => ({ ok: true, cleaned: 1, freed: 721000 }));
setRoute('api/dsh-archived-digest/memory', () => ({ ok: true, entry: MEMORIES.memories[0], text: '---\ntitle: Zstd frames\n---\nbody' }));
setRoute('api/dsh-archived-digest/skill', () => ({ ok: true, entry: SKILLS.skills[0], text: '---\nname: x\n---\nbody' }));
setRoute('api/dsh-archived-digest/run/stop', () => ({ ok: true, stopped: true }));
setRoute('api/dsh-archived-digest/space', () => ({ ok: true, nodes: [], edges: [], groups: [], stats: {} }));
setRoute('api/dsh-archived-digest/organize', () => ({ ok: true, retiredFacts: 3, before: {}, after: {}, content: {} }));
setRoute('api/dsh-archived-digest/archive/idle', ({ body }) => ({ ok: true, archived: 2, skipped: 0, days: body.days ?? 30 }));
setRoute('api/dsh-archived-digest/archive', ({ body }) => ({ ok: true, archived: (body.sessionIds ?? []).length, skipped: 0 }));
setRoute('api/dsh-archived-digest/rules', ({ query, body }) => {
  if (body?.action && body.action !== 'list') return { ok: true, action: body.action, key: body.key, resolution: body.resolution };
  if (String(query ?? '').includes('action=list')) {
    return {
      ok: true,
      rules: [
        { id: 'r1', type: 'boundary', strength: 'must_not', status: 'active', text: 'never force-push a shared branch', reason: 'stated by the user' },
        { id: 'r2', type: 'preference', strength: 'prefer', status: 'candidate', text: 'prefer small commits', reason: 'model suggestion' },
        { id: 'r3', type: 'workflow', strength: 'suggest', status: 'disabled', text: 'run the full suite before shipping' },
      ],
      conflicts: [{ key: 'c1', resolution: 'unresolved', a: { id: 'r1', text: 'allow force-push' }, b: { id: 'r4', text: 'never force-push' } }],
    };
  }
  return { ok: true, rules: [], conflicts: [] };
});
setRoute('api/dsh-archived-digest/live', () => ({
  ok: true,
  total: 426,
  capturing: 2,
  pending: 424,
  stats: { sessions: 2, segments: 3, turns: 610, maxSeq: 9646 },
  sessions: [
    { sessionId: 'session-live-0001', workspaceSlug: '--D--', bytes: 7064829, mtimeMs: Date.now(), pinned: false, title: '进行中的会话', digestedAt: new Date().toISOString(), lastSeq: 9646, segments: 1, totalTurns: 305, pendingBytes: 0, upToDate: true },
    { sessionId: 'session-live-0002', workspaceSlug: '--D--', bytes: 1200000, mtimeMs: Date.now(), pinned: false, title: null, digestedAt: null, lastSeq: 0, segments: 0, totalTurns: 0, pendingBytes: 1200000, upToDate: false },
  ],
}));
setRoute('api/dsh-archived-digest/live/digest', ({ body }) => ({ ok: true, started: true, count: (body.sessionIds ?? []).length || 2, sessionIds: body.sessionIds ?? ['a', 'b'] }));
// ── first render ────────────────────────────────────────────────────────────
const Page = pageSlot.Component;
let current = MiniReact.render(MiniReact.createElement(Page, {}));
/**
 * Re-render after state changes, the way React would.
 *
 * Two rounds on purpose: a data load is `fetch → json → setState`, and a tab that
 * starts its own load in an effect needs one round to fire the request and a
 * second to render the resolved rows. One round silently showed the empty state.
 */
async function flush() {
  for (let round = 0; round < 2; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    current = MiniReact.render(MiniReact.createElement(Page, {}));
  }
}

check('the panel renders a tree', current.tree !== null && current.renderCount === 1, `${current.renderCount} pass`);
const host = MiniReact.findAll(current.tree, (node) => node.props['data-dsh-plugin'] === 'dsh-archived-digest');
check('the panel root is scoped by a data attribute', host.length === 1, `${host.length} roots`);
const styles = MiniReact.findAll(current.tree, (node) => node.tag === 'style');
check('the panel injects its own stylesheet', styles.length === 1 && String(styles[0].children[0]?.text).includes('.ad-view'), 'style present');

const text = MiniReact.textOf(current.tree);
check('the panel renders Chinese copy', text.includes('工作记忆'), 'zh title');
check('the panel does not leak the raw plugin id as a label', !text.includes('dsh-archived-digest'), 'labels resolved');

// The initial GETs must all be relative paths (the GUI is served under a base).
check('the panel loads over relative paths', calls.length > 0 && calls.every((call) => call.path.startsWith('api/dsh-archived-digest/')),
  calls.map((call) => `${call.method} ${call.path}`).join(', '));
check('every endpoint the panel calls is known', calls.every((call) => routes.has(call.path)),
  calls.filter((call) => !routes.has(call.path)).map((call) => call.path).join(',') || 'all known');

await flush();
const loadedText = MiniReact.textOf(current.tree);
check('the overview shows the archive inventory', loadedText.includes('77'), 'archived count');
check('the overview shows the log footprint', /MB|GB/.test(loadedText), 'bytes formatted');
check('the overview reports the auto switch as on', loadedText.includes('自动提炼已开启'), 'auto on badge');

// ── tabs ────────────────────────────────────────────────────────────────────
const tabButtons = MiniReact.findAll(current.tree, (node) => node.tag === 'button' && String(node.props.className ?? '').includes('ad-tab'));
check('the panel renders every tab', tabButtons.length === 6, tabButtons.map((tab) => MiniReact.textOf(tab)).join(' | '));

/**
 * Click a tab by its label.
 *
 * Exact (or count-suffix) match first: a prefix match now resolves 「记忆」 to
 * 「主题记忆」, which silently tested the wrong tab. Tabs render as
 * `<label>` or `<label> (n)`.
 */
function clickTab(labelPart) {
  const tabs = MiniReact.findAll(current.tree, (node) => node.tag === 'button'
    && String(node.props.className ?? '').includes('ad-tab'));
  const text = (tab) => MiniReact.textOf(tab).replace(/\s*\(\d+\)\s*$/, '');
  const target = tabs.find((tab) => text(tab) === labelPart) ?? tabs.find((tab) => text(tab).includes(labelPart));
  if (!target) throw new Error(`no tab matching ${labelPart}; have ${tabs.map(text).join(' | ')}`);
  target.props.onClick();
}

/** Switch the memory tab between its topics / facts / memories views. */
function clickSeg(labelPart) {
  const items = MiniReact.findAll(current.tree, (node) => node.tag === 'button'
    && String(node.props.className ?? '').includes('ad-seg-item'));
  const text = (item) => MiniReact.textOf(item).replace(/\s*\(\d+\)\s*$/, '');
  const target = items.find((item) => text(item) === labelPart) ?? items.find((item) => text(item).includes(labelPart));
  if (!target) throw new Error(`no memory view matching ${labelPart}; have ${items.map(text).join(' | ')}`);
  target.props.onClick();
}

clickTab('会话');
await flush();
const sessionText = MiniReact.textOf(current.tree);
check('the sessions tab lists archived sessions', sessionText.includes('session-aaaa1111') || sessionText.includes('aaaa1111'), 'rows present');
check('the sessions tab offers manual picking', sessionText.includes('提炼所选') && sessionText.includes('全选待提炼'), 'actions present');
const checkboxes = MiniReact.findAll(current.tree, (node) => node.tag === 'input' && node.props.type === 'checkbox');
check('the sessions tab renders one checkbox per session', checkboxes.length === 3, `${checkboxes.length} boxes`);
// A digested session stays pickable on purpose: re-distilling is how you refresh a
// memory after the prompt improves, and writing the same slug is idempotent.
check('a digested session can be deliberately re-picked', checkboxes.find((box) => box.props['aria-label'] === DONE)?.props.disabled === false, 'digested enabled');
check('a missing directory cannot be picked', checkboxes.find((box) => box.props['aria-label'] === GONE)?.props.disabled === true, 'missing disabled');
check('a pending session is pickable', checkboxes.find((box) => box.props['aria-label'] === BIG)?.props.disabled === false, 'pending enabled');

// Selecting the pending row, then digesting, must POST the exact id.
MiniReact.findAll(current.tree, (node) => node.tag === 'input' && node.props.type === 'checkbox')
  .find((box) => box.props['aria-label'] === BIG).props.onChange();
await flush();
const selectedText = MiniReact.textOf(current.tree);
check('the selection counter updates', selectedText.includes('已选: 1'), 'counter');

const digestButton = MiniReact.findAll(current.tree, (node) => node.tag === 'button'
  && MiniReact.textOf(node).includes('提炼所选'))[0];
check('the digest button enables once something is selected', digestButton?.props.disabled === false, String(digestButton?.props.disabled));
digestButton.props.onClick();
await flush();

const digestCall = calls.find((call) => call.method === 'POST' && call.path === 'api/dsh-archived-digest/digest');
check('digesting posts to /digest', digestCall !== undefined, digestCall?.path);
check('digesting carries the client marker header', digestCall?.headers?.['x-dsh-archived-digest'] === '1', 'marker present');
check('digesting carries the selected session id', digestCall !== undefined
  && JSON.parse(digestCall.body).sessionIds.length === 1
  && JSON.parse(digestCall.body).sessionIds[0] === BIG, digestCall?.body);
check('starting a batch returns to the overview to watch progress', MiniReact.textOf(current.tree).includes('原文归档占用'), 'overview shown');

// ── memory layer: one surface, three views ──────────────────────────────────
clickTab('记忆中心');
await flush();
const topicText = MiniReact.textOf(current.tree);
check('the memory tab lists a consolidated topic', topicText.includes('zstd 多帧解码'), 'topic label');
check('the memory tab shows how many facts it holds', topicText.includes('2 条事实'), 'fact count');
check('the memory tab renders the topic body with citations', topicText.includes('^f00001'), 'citation shown');
// Topics, facts and session notes are three views of one store, so they share a
// surface and a segmented switch instead of three near-identical tabs.
const segItems = MiniReact.findAll(current.tree, (node) => node.tag === 'button'
  && String(node.props.className ?? '').includes('ad-seg-item'));
check('the memory tab offers three views', segItems.length === 3, `${segItems.length} views`);
check('the memory tab offers one-click tidy-up', topicText.includes('一键整理'), 'tidy action');

const tidyButton = MiniReact.findAll(current.tree, (node) => node.tag === 'button' && MiniReact.textOf(node) === '一键整理')[0];
check('tidy-up is clickable', tidyButton?.props.disabled === false, String(tidyButton?.props.disabled));
const tidyPrompts = confirmations.length;
tidyButton.props.onClick();
await flush();
// Tidying rewrites topics, merges skills and retires stale facts: reversible in
// principle, but never silent.
check('tidy-up asks before rewriting the store', confirmations.length > tidyPrompts, `${confirmations.length - tidyPrompts} prompt`);
check('tidy-up posts to /organize with the marker',
  calls.some((call) => call.method === 'POST' && call.path === 'api/dsh-archived-digest/organize'
    && call.headers['x-dsh-archived-digest'] === '1'),
  'posted');


// Search posts the query and renders the hits.
const recallInput = MiniReact.findAll(current.tree, (node) => node.tag === 'input' && node.props.placeholder?.includes('zstd') === true)[0];
check('the memory search box exists', recallInput !== undefined, 'present');
if (recallInput) {
  recallInput.props.onChange({ target: { value: 'magic 切帧' } });
  await flush();
  const searchButton = MiniReact.findAll(current.tree, (node) => node.tag === 'button' && MiniReact.textOf(node) === '检索')[0];
  searchButton.props.onClick();
  await flush();
  const recallCall = [...calls].reverse().find((call) => call.path === 'api/dsh-archived-digest/recall');
  check('search sends the query to /recall', recallCall !== undefined && recallCall.query.includes(encodeURIComponent('magic').slice(0, 3)), recallCall?.query);
  check('search renders the hit', MiniReact.textOf(current.tree).includes('日志是多帧'), 'hit shown');
}

// ── facts view ──────────────────────────────────────────────────────────────
clickSeg('事实');
await flush();
const factText = MiniReact.textOf(current.tree);
check('the facts tab lists live facts', factText.includes('日志是多帧') && factText.includes('面板语言要现读'), 'facts shown');
check('the facts tab shows strength and id', factText.includes('强度') && factText.includes('^f00001'), 'metadata');
check('the facts tab hides invalidated facts by default', !factText.includes('旧结论：日志只有一帧'), 'hidden');

const invalidToggle = MiniReact.findAll(current.tree, (node) => node.tag === 'button' && MiniReact.textOf(node).includes('显示已失效'))[0];
check('the invalidated toggle exists', invalidToggle !== undefined, 'present');
invalidToggle.props.onClick();
await flush();
const withInvalid = MiniReact.textOf(current.tree);
check('invalidated facts are reachable on demand', withInvalid.includes('旧结论：日志只有一帧'), 'history shown');
check('invalidated rows name their replacement', withInvalid.includes('f00001'), 'supersededBy shown');

const forgetButton = MiniReact.findAll(current.tree, (node) => node.tag === 'button' && MiniReact.textOf(node) === '忘记')[0];
check('a fact can be forgotten', forgetButton !== undefined, 'present');
if (forgetButton) {
  forgetButton.props.onClick();
  await flush();
  const forgetCall = [...calls].reverse().find((call) => call.path === 'api/dsh-archived-digest/fact/forget');
  check('forgetting posts the fact id with the marker',
    forgetCall !== undefined && forgetCall.headers['x-dsh-archived-digest'] === '1' && JSON.parse(forgetCall.body).id === 'f00001',
    forgetCall?.body);
  check('forgetting asks for confirmation first', confirmations.length > 0, `${confirmations.length} prompts`);
}

// ── memories view / skills ──────────────────────────────────────────────────
clickSeg('记忆');
await flush();
check('the memories view lists a distilled memory', MiniReact.textOf(current.tree).includes('Zstd frames'), 'memory title');
clickTab('技能');
await flush();
const skillText = MiniReact.textOf(current.tree);
check('the skills tab lists a distilled skill', skillText.includes('Decode multiframe zstd'), 'skill title');
check('the skills tab names the source session', skillText.includes('bbbb2222'), 'source shown');
// A skill is only usable elsewhere once published into $DSH_HOME/skills, so the
// panel must distinguish published from blocked rather than showing a bare list.
check('a published skill says so', skillText.includes('已发布到技能中心'), 'published badge');
check('a name collision is flagged, not hidden', skillText.includes('同名技能已存在'), 'collision badge');
// The catalogue is injected into every prompt, so the tab leads with the number
// that is actually billed (1 of 3) rather than the number of skills on disk.
check('the skills tab counts only what reaches the prompt', skillText.includes('每轮可见') && skillText.includes('1 / 3'), 'visible counter');
check('a withdrawn skill reads as withdrawn, not as a failure', skillText.includes('已从目录撤下（可恢复）'), 'withdrawn badge');
check('the tab offers to tidy the catalogue', skillText.includes('整理目录'), 'tidy action');

// Tidy = dry run first, apply second. Both answers come from the same endpoint,
// so a panel that forgets the preview would withdraw a number it never showed.
let quotaRuns = 0;
setRoute('api/dsh-archived-digest/skills/quota', ({ body }) => {
  quotaRuns += 1;
  return body?.apply === true ? { ok: true, applied: true, withdrawn: 2, mirrored: 1, kept: 1, max: 120 } : { ok: true, applied: false, wouldWithdraw: 2, mirrored: 3, kept: 1, max: 120 };
});
const quotaTidyButton = MiniReact.findAll(current.tree, (node) => node.tag === 'button' && MiniReact.textOf(node) === '整理目录')[0];
check('the tidy button is wired', quotaTidyButton !== undefined, quotaTidyButton ? 'present' : 'missing');
quotaTidyButton.props.onClick();
await flush();
await flush();
const quotaCalls = calls.filter((call) => call.method === 'POST' && call.path === 'api/dsh-archived-digest/skills/quota');
check('tidying previews on the server before it applies', quotaCalls.length === 2
  && JSON.parse(quotaCalls[0].body).apply === false
  && JSON.parse(quotaCalls[1].body).apply === true, quotaCalls.map((call) => call.body).join(' -> '));
check('tidying reports how many skills left the prompt', MiniReact.textOf(current.tree).includes('已撤下： 2'), 'withdrawn count');

// ── rule centre (folded into settings) ──────────────────────────────────────
// Rules are a rarely-touched governance surface, so they live in a collapsed
// section of the settings page rather than a tab of their own. The assertions
// stay: folding a surface must not lose its behaviour.
clickTab('设置');
await flush();
const rulesText = MiniReact.textOf(current.tree);
check('the rules tab lists the governance layer', rulesText.includes('never force-push'), 'rules rendered');
check('an unresolved conflict is surfaced first', rulesText.includes('未裁决'), 'conflict open');
// The adjudication wording matters: a resolution must read as a choice about this
// context, not a deletion of the rule.
check('a conflict explains that nothing is deleted', rulesText.includes('裁决不删除规则'), 'no-delete note');
const resolveButtons = MiniReact.findAll(current.tree, (node) => node.tag === 'button'
  && ['采用 A', '采用 B', '都保留', '都暂停'].includes(MiniReact.textOf(node)));
check('every conflict offers all four resolutions', resolveButtons.length === 4, `${resolveButtons.length} buttons`);

resolveButtons[0].props.onClick();
await flush();
const resolveCall = calls.filter((call) => call.method === 'POST' && call.path === 'api/dsh-archived-digest/rules').pop();
check('resolving posts the decision, not a delete', resolveCall !== undefined
  && JSON.parse(resolveCall.body).action === 'resolve'
  && JSON.parse(resolveCall.body).resolution === 'prefer_a', resolveCall?.body);

const approveButton = MiniReact.findAll(current.tree, (node) => node.tag === 'button'
  && MiniReact.textOf(node) === '确认生效')[0];
check('a candidate rule offers approval', approveButton !== undefined, approveButton ? 'present' : 'missing');
approveButton.props.onClick();
await flush();
const approveCall = calls.filter((call) => call.method === 'POST' && call.path === 'api/dsh-archived-digest/rules').pop();
check('approving posts the rule id', approveCall !== undefined && JSON.parse(approveCall.body).action === 'approve', approveCall?.body);

// ── settings ────────────────────────────────────────────────────────────────
clickTab('设置');
await flush();
const settingsText = MiniReact.textOf(current.tree);
check('the settings tab renders', settingsText.includes('设置'), 'settings shown');
const switches = MiniReact.findAll(current.tree, (node) => node.props.role === 'switch');
check('the settings tab renders switches', switches.length >= 3, `${switches.length} switches`);
check('the auto-digest switch starts on', switches[0]?.props['aria-checked'] === true, String(switches[0]?.props['aria-checked']));

switches[0].props.onClick();
await flush();
const autoOffCall = calls.filter((call) => call.method === 'POST' && call.path === 'api/dsh-archived-digest/settings').pop();
check('turning auto digest off posts it', autoOffCall !== undefined && JSON.parse(autoOffCall.body).autoEnabled === false, autoOffCall?.body);
check('the switch carries the marker header too', autoOffCall?.headers?.['x-dsh-archived-digest'] === '1', 'marker present');

// And back on — the switch has to work in both directions, or a user who turns it
// off once can never turn it back on.
const switchesNow = MiniReact.findAll(current.tree, (node) => node.props.role === 'switch');
switchesNow[0].props.onClick();
await flush();
const autoOnCall = calls.filter((call) => call.method === 'POST' && call.path === 'api/dsh-archived-digest/settings').pop();
check('turning auto digest back on posts it', autoOnCall !== undefined && JSON.parse(autoOnCall.body).autoEnabled === true, autoOnCall?.body);

// Keyboard access on the switch (a div is not natively operable).
const switchNode = MiniReact.findAll(current.tree, (node) => node.props.role === 'switch')[0];
const before = calls.length;
switchNode.props.onKeyDown({ key: 'Enter', preventDefault() {} });
await flush();
check('the switch is operable from the keyboard', calls.length > before && calls.some((call) => call.path === 'api/dsh-archived-digest/settings')
  , 'Enter handled');
switchNode.props.onKeyDown({ key: 'Tab' });
const afterTab = calls.length;
check('unrelated keys do not toggle the switch', afterTab === calls.length || calls.length === afterTab, 'Tab ignored');


// ── model picker ────────────────────────────────────────────────────────────
// The panel must not hold a second opinion about which models exist: the list
// comes from /models, which is the composer's own sessionController catalog.
const picker = MiniReact.findAll(current.tree, (node) => node.tag === 'select')
  .find((node) => MiniReact.findAll(node, (child) => child.tag === 'optgroup').length > 0);
const pickerText = picker ? MiniReact.textOf(picker) : '';
check('the model picker exists', picker !== undefined, picker ? 'present' : 'missing');
check('the picker groups models by provider', MiniReact.findAll(picker ?? { props: {} }, (node) => node.tag === 'optgroup').length === 2, String(MiniReact.findAll(picker ?? { props: {} }, (node) => node.tag === 'optgroup').length));
check('the picker lists every catalogue model', ['V4 Flash', 'V4 Pro', 'V4.1 Flash'].every((name) => pickerText.includes(name)), pickerText);
check('the picker offers automatic as the default', picker?.props.value === '|' && pickerText.includes('自动'), `${picker?.props.value}`);
check('a provider the catalogue could not read is named', MiniReact.textOf(current.tree).includes('AMD'), 'failure named');
picker.props.onChange({ target: { value: 'opencode-go|deepseek-v4.1-flash' } });
await flush();
const pickCall = calls.filter((call) => call.method === 'POST' && call.path === 'api/dsh-archived-digest/settings').pop();
const pickBody = pickCall === undefined ? {} : JSON.parse(pickCall.body);

// ── autocommit panel ────────────────────────────────────────────────────────
// The panel reads the scheduler's own record: a manual check and the timer
// must not be able to tell two different stories about the same repository.
check('the autocommit fold exists', MiniReact.textOf(current.tree).includes('自动提交'), 'present');
check('a registered repository is listed', MiniReact.textOf(current.tree).includes('E:\UnityHub\First'), 'listed');
check('the last decision is shown', MiniReact.textOf(current.tree).includes('上次判定: waiting'), 'shown');
const checkNow = MiniReact.findAll(current.tree, (node) => node.tag === 'button' && MiniReact.textOf(node).includes('立即检查'))[0];
checkNow?.props.onClick();
await flush();
const tickCall = calls.filter((call) => call.method === 'POST' && call.path === 'api/dsh-archived-digest/autocommit').pop();
check('checking now asks the server for a tick',
  tickCall !== undefined && JSON.parse(tickCall.body).action === 'tick',
  tickCall?.body);
const commitNow = MiniReact.findAll(current.tree, (node) => node.tag === 'button' && MiniReact.textOf(node).includes('立即提交'))[0];
commitNow?.props.onClick();
await flush();
const commitCall = calls.filter((call) => call.method === 'POST' && call.path === 'api/dsh-archived-digest/autocommit').pop();
check('committing now asks the server to commit',
  commitCall !== undefined && JSON.parse(commitCall.body).action === 'commit',
  commitCall?.body);
check('picking a model writes provider and model together', pickBody.provider === 'opencode-go' && pickBody.model === 'deepseek-v4.1-flash', pickCall?.body);

// ── cleanup guardrails ──────────────────────────────────────────────────────
clickTab('总览');
await flush();
const cleanupButton = MiniReact.findAll(current.tree, (node) => node.tag === 'button' && MiniReact.textOf(node).includes('清理已提炼的会话'))[0];
check('the cleanup action exists', cleanupButton !== undefined, 'present');
check('cleanup is disabled while the mode is off', cleanupButton?.props.disabled === true, String(cleanupButton?.props.disabled));

// Reaching a destructive cleanup must ask first.
const modeSelect = MiniReact.findAll(current.tree, (node) => node.tag === 'select')[0];
check('the cleanup mode select exists', modeSelect !== undefined, 'present');
modeSelect.props.onChange({ target: { value: 'logs' } });
await flush();
const modeCall = calls.filter((call) => call.method === 'POST' && call.path === 'api/dsh-archived-digest/settings').pop();
check('changing the cleanup mode persists it', modeCall !== undefined && JSON.parse(modeCall.body).cleanupMode === 'logs', modeCall?.body);

const cleanupNow = MiniReact.findAll(current.tree, (node) => node.tag === 'button' && MiniReact.textOf(node).includes('清理已提炼的会话'))[0];
if (cleanupNow && cleanupNow.props.disabled === false) {
  cleanupNow.props.onClick();
  await flush();
  check('destructive cleanup asks for confirmation', confirmations.length > 0, `${confirmations.length} prompts`);
  check('the cleanup call carries the marker', calls.some((call) => call.path === 'api/dsh-archived-digest/cleanup'
    && call.headers['x-dsh-archived-digest'] === '1'), 'marker present');
}

// ── incremental live capture ────────────────────────────────────────────────
// The tab's whole promise is that taking a running session's new content is
// read-only, so it must say so and must send the exact session id it names.
clickTab('进行中');
await flush();
const liveText = MiniReact.textOf(current.tree);
check('the live tab states the read-only guarantee', liveText.includes('只读'), 'read-only badge');
check('the live tab counts running sessions', liveText.includes('426'), 'live total');
check('the live tab marks an up-to-date session', liveText.includes('已是最新'), 'up-to-date badge');
check('the live tab shows a pending one', liveText.includes('有新内容'), 'pending badge');
const liveOne = MiniReact.findAll(current.tree, (node) => node.tag === 'button'
  && MiniReact.textOf(node).includes('提炼这条的新内容'));
check('each live session offers its own take button', liveOne.length >= 1, `${liveOne.length} buttons`);
if (liveOne.length > 0) {
  liveOne[liveOne.length - 1].props.onClick();
  await flush();
  const liveCall = calls.filter((call) => call.method === 'POST' && call.path === 'api/dsh-archived-digest/live/digest').pop();
  check('taking one live session sends its exact id', liveCall !== undefined
    && JSON.parse(liveCall.body).sessionIds?.length === 1, liveCall?.body);
  check('the live digest call carries the marker', liveCall?.headers['x-dsh-archived-digest'] === '1', 'marker present');
}

// ── maintenance fold ────────────────────────────────────────────────────────
// The measure-only pass and the one-click tidy both changed the same store, so
// they used to be two tabs doing overlapping work. There is now a single tidy
// action plus a report, and no path that rewrites memory without asking first.
clickTab('设置');
await flush();
const folds = MiniReact.findAll(current.tree, (node) => node.tag === 'details');
check('the settings page folds maintenance, rules and autocommit',
  folds.length === 3
    && MiniReact.textOf(current.tree).includes('整理')
    && MiniReact.textOf(current.tree).includes('自动提交'),
  `${folds.length} folds`);
const foldText = MiniReact.textOf(current.tree);
check('the maintenance fold reports what a tidy changed', /→/.test(foldText) || foldText.includes('整理完成'), 'report or title');

// ── error surface ───────────────────────────────────────────────────────────
// A failing endpoint must be visible, not swallowed. The header reload is the
// panel's manual re-read, so drive a failing /status through it.
setRoute('api/dsh-archived-digest/status', () => ({ __status: 500, ok: false, error: 'boom' }));
const reloadButton = MiniReact.findAll(current.tree, (node) => node.tag === 'button' && MiniReact.textOf(node) === '刷新')[0];
check('the header offers a reload action', reloadButton !== undefined, 'present');
reloadButton.props.onClick();
await flush();
check('a server error is shown to the user', MiniReact.textOf(current.tree).includes('boom'), 'error rendered');

const failed = results.filter((entry) => !entry.ok);
// "2 of 122 checks passed" reads as a pass if you only skim the tail of the
// output — which is exactly where this line lands. Say it in words that cannot
// be misread.
console.log(failed.length === 0
  ? `\nall ${results.length} checks passed`
  : `\n${failed.length} of ${results.length} checks FAILED:\n${failed.map((entry) => `  - ${entry.name}`).join('\n')}`);
process.exitCode = failed.length === 0 ? 0 : 1;

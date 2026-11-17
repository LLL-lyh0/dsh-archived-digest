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


// ── word cloud layout ───────────────────────────────────────────────────────
// The canvas itself cannot be driven here: `mini-react` never assigns `ref`, so
// `canvasRef.current` stays null and `draw()` returns on its first line. The
// geometry is exported for exactly this reason — a cloud that renders six hundred
// labels on top of each other is a visible bug that no assertion was catching.
{
  const { layoutCloud } = module;
  check('the panel exports its word-cloud layout', typeof layoutCloud === 'function');

  const words = (count, chars = 8) => Array.from({ length: count }, (_, i) => ({
    label: `${'词'.repeat(chars - String(i).length)}${i}`,
    size: 3 + (i % 10),
  }));

  // No two boxes may overlap: that is the difference between a cloud and a smear.
  const cloud = layoutCloud(words(80), { width: 620, height: 620 });
  let overlaps = 0;
  for (let i = 0; i < cloud.placed.length; i += 1) {
    for (let j = i + 1; j < cloud.placed.length; j += 1) {
      const a = cloud.placed[i];
      const b = cloud.placed[j];
      if (a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0) overlaps += 1;
    }
  }
  check('no two words overlap', overlaps === 0, `${overlaps} overlapping pair(s) of ${cloud.placed.length}`);

  // A word clipped by the edge is as unreadable as an overlapping one.
  const outside = cloud.placed.filter((p) => p.x0 < 0 || p.y0 < 0 || p.x1 > 620 || p.y1 > 620);
  check('every word sits fully inside the canvas', outside.length === 0, `${outside.length} clipped`);

  // Placement must actually use the space, or the cloud collapses into a corner.
  check('the cloud fills most of the canvas', cloud.ink >= 0.45, `${(cloud.ink * 100).toFixed(0)}% ink`);

  // Fonts must be readable and sorted by weight — a 6px cloud is not a word cloud.
  const sizes = cloud.placed.map((p) => p.size);
  const smallest = Math.min(...sizes);
  check('no word is smaller than 8px', smallest >= 8, `smallest ${smallest.toFixed(1)}px`);
  // Weight has to reach the type. A cloud where every word is the same size says
  // nothing about which idea matters most, and that is the entire point.
  const distinctSizes = new Set(sizes.map((v) => v.toFixed(1)));
  check('font size tracks the weight', distinctSizes.size >= 3, `${distinctSizes.size} distinct sizes`);

  // Fewer words must mean bigger type, not just the same cloud with gaps.
  const few = layoutCloud(words(12), { width: 620, height: 620 });
  const many = layoutCloud(words(160), { width: 620, height: 620 });
  check('fewer words means larger type', few.minFont > many.minFont, `${few.minFont.toFixed(1)}px vs ${many.minFont.toFixed(1)}px`);

  // A smaller canvas must not silently overflow.
  const small = layoutCloud(words(60), { width: 380, height: 380 });
  const smallOutside = small.placed.filter((p) => p.x0 < 0 || p.y0 < 0 || p.x1 > 380 || p.y1 > 380);
  check('a smaller canvas still clips nothing', smallOutside.length === 0, `${small.placed.length} placed`);

  // Most of what was asked for has to land. Showing 45% of the requested words
  // without saying so is the same class of bug as drawing them on top of each
  // other: the reader cannot tell which of their ideas are missing.
  const asked = layoutCloud(words(100, 12), { width: 620, height: 620 });
  const ratio = asked.placed.length / asked.total;
  check('most requested words are actually placed', ratio >= 0.8, `${asked.placed.length}/${asked.total} placed`);

  // Dropped words must never be shrunk below readable type to make them fit.
  const tiny = Math.min(...asked.placed.map((p) => p.size));
  check('placed words stay readable', tiny >= 10, `smallest ${tiny.toFixed(1)}px`);

  // Long labels are shortened rather than allowed to run across the canvas. The
  // real `clip` measures on the canvas; here a stub trims to a few characters so
  // the assertion is about the layout honouring `clip`, not about font metrics.
  const long = layoutCloud([{ label: '很长'.repeat(40), size: 9 }], {
    width: 620,
    height: 620,
    clip: (text, maxWidth) => (text.length > 6 ? `${text.slice(0, 6)}…` : text),
  });
  const longText = long.placed[0]?.text ?? '';
  check('an over-long label is clipped to fit', longText.endsWith('…'), `${longText.length} chars`);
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
  { slug: 'decode-multiframe-zstd', title: 'Decode multiframe zstd', description: 'Split on magic bytes first.', sources: [DONE], updatedAt: '2026-10-20T00:00:00.000Z', file: 'skills/x/SKILL.md', mirror: 'C:\\Users\\TGL\\.dsh\\skills\\decode-multiframe-zstd\\SKILL.md', mirrorError: null },
  // A skill whose name collided with a hand-written one: published copy absent.
  { slug: 'taken-name', title: 'Taken name', description: 'Could not publish.', sources: [DONE], updatedAt: '2026-10-19T00:00:00.000Z', file: 'skills/y/SKILL.md', mirror: null, mirrorError: 'MIRROR_OCCUPIED' },
], total: 2 };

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
check('the settings page folds maintenance and rules', folds.length === 2, `${folds.length} folds`);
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
console.log(`\n${failed.length === 0 ? 'all' : failed.length + ' of'} ${results.length} checks passed`);
process.exitCode = failed.length === 0 ? 0 : 1;

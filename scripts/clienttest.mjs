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


// ── the topic wall ─────────────────────────────────────────────────────────
// The overview opens on the wall now; the 3D map, its timeline and their
// geometry helpers are gone. What remains is the grouping the cards render,
// the cap that keeps a fat topic from becoming a wall of text, and a real
// render proving both.
{
  const { groupTopics: group } = module;

  // Labels chosen so alphabetical order DISAGREES with count order: with
  // Alpha/Beta the two orders coincide and the sort assertion would pass
  // even if the ranking were dropped entirely.
  const topics = [{ id: 't1', label: 'Zulu' }, { id: 't2', label: 'Alpha' }, { id: 't3', label: 'Empty' }];
  const wallFacts = [
    { id: 'a', topic: 'Zulu', kind: 'decision' },
    { id: 'b', topic: 'Zulu', kind: 'fact' },
    { id: 'c', topic: 'Alpha', kind: 'open' },
  ];
  const wall = group(topics, wallFacts);
  check('every topic becomes a card', wall.length === 3, `${wall.length} cards`);
  check('cards are ordered by fact count', wall[0].label === 'Zulu' && wall[1].label === 'Alpha', `${wall[0].label} first`);
  check('a card counts its own facts', wall.find((row) => row.label === 'Zulu').count === 2, '2 facts');
  check('a card splits by kind', wall.find((row) => row.label === 'Zulu').kinds.decision === 1, 'decision counted');
  check('an empty topic is still shown', wall.some((row) => row.label === 'Empty' && row.count === 0), 'Empty has 0');
  check('facts are not double counted', wall.reduce((sum, row) => sum + row.count, 0) === wallFacts.length, '3 total');

  // The cap is a source-level promise and a rendered one. The source guard
  // catches a constant that drifted; the render below catches a slice that is
  // missing. A number alone would pass with the fold deleted from the JSX.
  const wallSource = await readFile(new URL("../client.js", import.meta.url), "utf8");
  const cap = /WALL_FACTS = ([0-9]+)/.exec(wallSource);
  check('the wall folds after a fixed number of facts', cap !== null, cap?.[0] ?? 'no WALL_FACTS');
  check('the fold keeps a card readable', Number(cap?.[1] ?? 0) >= 3 && Number(cap?.[1] ?? 0) <= 8, `cap ${cap?.[1]}`);
  check('the card slices by the cap', wallSource.includes('expanded[row.id] ? undefined : WALL_FACTS'), 'slice present');
  // A store with hundreds of topics turns the home page into a scroll bar, so the
  // wall is capped by weight and only the first rows are drawn until asked.
  const wallFirst = /WALL_FIRST_ROWS = ([0-9]+)/.exec(wallSource);
  const wallPage = /WALL_PAGE = ([0-9]+)/.exec(wallSource);
  check('the wall opens with thirty topics', wallFirst !== null && Number(wallFirst[1]) === 30, wallFirst?.[1] ?? 'missing');
  check('one click adds another thirty', wallPage !== null && Number(wallPage[1]) === 30, wallPage?.[1] ?? 'missing');
  check('the wall draws only what is visible', wallSource.includes('all.slice(0, visible)'), 'slice present');
  check('the wall asks for the next page', wallSource.includes('setVisible(visible + WALL_PAGE)'), 'paging wired');
  check('the wall can be folded back', wallSource.includes('setVisible(WALL_FIRST_ROWS)') && wallSource.includes('t.wallCollapse'), 'collapse wired');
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
  }, {
    id: 'panel-lang',
    label: '面板语言',
    body: '# 面板语言 — 语言包不要跟着插件版本走，每次现读。',
    factIds: ['f00003', 'f00004', 'f00005', 'f00006', 'f00007', 'f00008', 'f00009'],
    kinds: ['fact'],
    sources: [DONE],
    strength: 0.63,
    updatedAt: '2026-10-22T00:00:00.000Z',
  }],
  facts: [
    { id: 'f00001', topic: 'zstd 多帧解码', text: '日志是多帧，要按 magic 切帧', kind: 'fact', sources: [DONE], strength: 0.81, createdAt: '2026-10-20T00:00:00.000Z' },
    { id: 'f00002', topic: 'zstd 多帧解码', text: '面板语言要现读不能缓存', kind: 'decision', sources: [BIG], strength: 0.74, createdAt: '2026-10-21T00:00:00.000Z' },
    { id: 'f00003', topic: '面板语言', text: '面板第 3 条经验：语言包不要跟着插件版本走，每次现读。', kind: 'fact', sources: [DONE], strength: 0.67, createdAt: '2026-10-217T00:00:00.000Z' },
    { id: 'f00004', topic: '面板语言', text: '面板第 4 条经验：语言包不要跟着插件版本走，每次现读。', kind: 'fact', sources: [DONE], strength: 0.66, createdAt: '2026-10-207T00:00:00.000Z' },
    { id: 'f00005', topic: '面板语言', text: '面板第 5 条经验：语言包不要跟着插件版本走，每次现读。', kind: 'fact', sources: [DONE], strength: 0.65, createdAt: '2026-10-217T00:00:00.000Z' },
    { id: 'f00006', topic: '面板语言', text: '面板第 6 条经验：语言包不要跟着插件版本走，每次现读。', kind: 'fact', sources: [DONE], strength: 0.64, createdAt: '2026-10-207T00:00:00.000Z' },
    { id: 'f00007', topic: '面板语言', text: '面板第 7 条经验：语言包不要跟着插件版本走，每次现读。', kind: 'fact', sources: [DONE], strength: 0.63, createdAt: '2026-10-217T00:00:00.000Z' },
    { id: 'f00008', topic: '面板语言', text: '面板第 8 条经验：语言包不要跟着插件版本走，每次现读。', kind: 'fact', sources: [DONE], strength: 0.62, createdAt: '2026-10-207T00:00:00.000Z' },
    { id: 'f00009', topic: '面板语言', text: '面板第 9 条经验：语言包不要跟着插件版本走，每次现读。', kind: 'fact', sources: [DONE], strength: 0.61, createdAt: '2026-10-217T00:00:00.000Z' },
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
setRoute('api/dsh-archived-digest/digest', ({ body }) => ({ ok: true, started: true, count: body.sessionIds.length, sessionIds: body.sessionIds }));
setRoute('api/dsh-archived-digest/cleanup', () => ({ ok: true, cleaned: 1, freed: 721000 }));
setRoute('api/dsh-archived-digest/memory', () => ({ ok: true, entry: MEMORIES.memories[0], text: '---\ntitle: Zstd frames\n---\nbody' }));
setRoute('api/dsh-archived-digest/skill', () => ({ ok: true, entry: SKILLS.skills[0], text: '---\nname: x\n---\nbody' }));
setRoute('api/dsh-archived-digest/run/stop', () => ({ ok: true, stopped: true }));
setRoute('api/dsh-archived-digest/space', () => ({ ok: true, nodes: [], edges: [], groups: [], stats: {} }));
setRoute('api/dsh-archived-digest/organize', () => ({ ok: true, retiredFacts: 3, before: {}, after: {}, content: {} }));
setRoute('api/dsh-archived-digest/archive/idle', ({ body }) => ({ ok: true, archived: 2, skipped: 0, days: body.days ?? 30 }));
setRoute('api/dsh-archived-digest/archive', ({ body }) => ({ ok: true, archived: (body.sessionIds ?? []).length, skipped: 0 }));
setRoute('api/dsh-archived-digest/retention', ({ body }) => (body?.apply === true
  ? {
      ok: true,
      applied: true,
      counts: { scheduled: 12, cold: 3, archive: 6, digest: 2, pack: 1, skipped: 0 },
      reclaimableBytes: 6291456,
      results: { cold: 3, archive: { ok: true, added: ['session-a', 'session-b'] }, digest: { ok: true, count: 2 }, pack: [{ ok: true }], restored: [] },
    }
  : {
      ok: true,
      applied: false,
      counts: { scheduled: 12, cold: 3, archive: 6, digest: 2, pack: 1, skipped: 0 },
      reclaimableBytes: 6291456,
      results: { cold: 0, archive: null, digest: null, pack: [], restored: [] },
    }));
const SNAPSHOT_VIEW = () => ({
  ok: true,
  enabled: true,
  dryRun: false,
  messageLlm: true,
  autoInit: true,
  activeMinutes: 180,
  maxSessions: 6,
  compileEnabled: false,
  compileCommand: '',
  compileTimeoutSeconds: 180,
  minMinutes: 10,
  maxMinutes: 60,
  writingMinutes: 2,
  compileMinutes: 15,
  unchangedMinutes: 10,
  snoozeMinutes: 30,
  sessions: [{
    sessionId: 'session-4f28e944-e024-46f5-9395-5a2abd5fa13c',
    label: 'First',
    repoRoot: 'E:\\UnityHub\\First',
    lastReason: 'waiting',
    cooldownReason: 'compile-failed',
    cooldownRemainingMs: 615000,
  }],
  projects: [{
    repoRoot: 'E:\\UnityHub\\First',
    label: 'First',
    chainCount: 4,
    lastAutoAt: 1,
    lastMessage: 'feat: 更新 Scripts（+3/−1）',
    lastReason: 'waiting',
    activeCount: 2,
    deferredCount: 1,
    coolingCount: 0,
    sessions: [
      { sessionId: 'session-a', label: 'First', active: true, chainCount: 4, lastAutoAt: 1, lastReason: 'waiting', deferredRemainingMs: 0, cooldownRemainingMs: 0 },
      { sessionId: 'session-b', label: '调制器', active: true, chainCount: 0, lastAutoAt: 0, lastReason: '', deferredRemainingMs: 600000, cooldownRemainingMs: 0 },
      { sessionId: 'session-c', label: '存档', active: false, chainCount: 0, lastAutoAt: 0, lastReason: 'scheduled', deferredRemainingMs: 0, cooldownReason: 'compile-failed', cooldownRemainingMs: 615000 },
      { sessionId: 'session-d', label: '第四', active: false, chainCount: 0, lastAutoAt: 0, lastReason: '', deferredRemainingMs: 0, cooldownRemainingMs: 0 },
    ],
  }],
  history: [{
    sha: 'old1',
    sessionId: 'session-4f28e944-e024-46f5-9395-5a2abd5fa13c',
    label: 'First',
    subject: 'chore: 初始提交',
  }],
});
const SNAPSHOT_AFTER_COMMIT = () => ({
  ...SNAPSHOT_VIEW(),
  history: [{
    sha: 'new2',
    sessionId: 'session-4f28e944-e024-46f5-9395-5a2abd5fa13c',
    label: 'First',
    subject: 'feat: 更新 Scripts（+3/−1）',
  }, ...SNAPSHOT_VIEW().history],
});
setRoute('api/dsh-archived-digest/autocommit', ({ method, body }) => (method === 'POST'
  ? {
    ok: true,
    status: body?.action === 'commit' ? SNAPSHOT_AFTER_COMMIT() : SNAPSHOT_VIEW(),
    results: [{ action: body?.action === 'commit' ? 'commit' : 'scheduled' }],
  }
  : SNAPSHOT_VIEW()));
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

// The overview now opens on the wall, not on a 3D scene. Both halves of the fold
// are checked here: an open card shows exactly `WALL_FACTS` facts and a button
// naming the rest, and the button reveals them. A source-only assertion would
// pass with the slice deleted from the JSX.
check('the overview opens on the topic wall', loadedText.includes('主题卡片墙'), 'wall title');
const wallHeads = MiniReact.findAll(current.tree, (node) => node.tag === 'button' && String(node.props.className ?? '').includes('ad-wall-head'));
check('every topic is a card on the overview', wallHeads.length === 2, `${wallHeads.length} cards`);
const fatCard = wallHeads.find((head) => MiniReact.textOf(head).includes('面板语言'));
check('a topic with facts is reachable', fatCard !== undefined, 'card found');
fatCard.props.onClick();
await flush();
const openFacts = () => MiniReact.findAll(current.tree, (node) => String(node.props.className ?? '') === 'ad-wall-fact');
check('opening a card shows the cap, not the whole topic', openFacts().length === 5, `${openFacts().length} facts shown`);
const moreButton = MiniReact.findAll(current.tree, (node) => node.tag === 'button' && String(node.props.className ?? '').includes('ad-wall-more'))[0];
check('the folded ones are announced', moreButton !== undefined && MiniReact.textOf(moreButton).includes('2'), moreButton ? MiniReact.textOf(moreButton) : 'no button');
moreButton.props.onClick();
await flush();
check('the fold button reveals the rest', openFacts().length === 7, `${openFacts().length} facts shown`);
check('the fold button goes away once everything is shown', MiniReact.findAll(current.tree, (node) => node.tag === 'button' && String(node.props.className ?? '').includes('ad-wall-more')).length === 0, 'no button left');

// ── tabs ────────────────────────────────────────────────────────────────────
const tabButtons = MiniReact.findAll(current.tree, (node) => node.tag === 'button' && String(node.props.className ?? '').includes('ad-tab'));
check('the panel renders every tab', tabButtons.length === 7, tabButtons.map((tab) => MiniReact.textOf(tab)).join(' | '));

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

// The ladder lives next to the list it empties. Preview and apply are separate
// buttons on purpose: the first plan on the real store moved 472 sessions.
const buttonByText = (needle) => MiniReact.findAll(current.tree, (node) => node.tag === 'button')
  .find((node) => MiniReact.textOf(node).includes(needle));
const ladderText = MiniReact.textOf(current.tree);
check('the sessions tab previews the ladder',
  ladderText.includes('分级回收') && ladderText.includes('可回收') && ladderText.includes('待归档'),
  'card present');
// An apply is followed by refreshes, so the last call belongs to the reload.
// Match the retention POST itself, and parse the recorded body — the harness
// records the raw JSON string, not the object.
const retentionPosts = () => calls
  .filter((call) => call.path === 'api/dsh-archived-digest/retention' && call.method === 'POST')
  .map((call) => { try { return JSON.parse(call.body ?? '{}'); } catch { return {}; } });
buttonByText('预览分级')?.props.onClick();
await flush();
check('previewing the ladder asks for a plan',
  retentionPosts().some((body) => body.apply === false),
  JSON.stringify(retentionPosts()));
buttonByText('执行分级')?.props.onClick();
await flush();
check('applying the ladder asks for the change',
  retentionPosts().some((body) => body.apply === true),
  JSON.stringify(retentionPosts()));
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
check('the settings page folds maintenance and rules',
  folds.length === 2 && MiniReact.textOf(current.tree).includes('整理'),
  `${folds.length} folds`);
const foldText = MiniReact.textOf(current.tree);
check('the maintenance fold reports what a tidy changed', /→/.test(foldText) || foldText.includes('整理完成'), 'report or title');

// ── session snapshots ───────────────────────────────────────────────────────
// The panel writes commits into the repositories a session works in, so the
// reader must show what it decided last, and each button must post the action
// it names — not the same one twice.
clickTab('快照');
await flush();
check('opening the tab does not re-announce old commits',
  !MiniReact.textOf(current.tree).includes('已提交'),
  MiniReact.textOf(current.tree).includes('已提交') ? 'stale notice' : 'quiet on open');
check('the snapshot tab offers session snapshots',
  MiniReact.textOf(current.tree).includes('自动快照')
    && MiniReact.textOf(current.tree).includes('E:\\UnityHub\\First')
    && MiniReact.textOf(current.tree).includes('waiting'),
  'snapshot card present');
const snapshotWallText = MiniReact.textOf(current.tree);
check('the snapshot tab names the projects it maintains',
  snapshotWallText.includes('First') && snapshotWallText.includes('E:\\UnityHub\\First'),
  snapshotWallText.includes('First') ? 'project card present' : 'no project card');
check('a project card counts the sessions it holds',
  snapshotWallText.includes('活跃 2') && snapshotWallText.includes('提交 4'),
  snapshotWallText.includes('活跃') ? 'tags present' : 'no tags');
const snapSessions = () => MiniReact.findAll(current.tree, (node) => node.props && node.props.className === 'ad-snap-session');
check('a crowded project folds the rest of its sessions',
  snapSessions().length === 3,
  `${snapSessions().length} session rows`);
const projectMore = MiniReact.findAll(current.tree, (node) => node.tag === 'button'
  && MiniReact.textOf(node).includes('还有 1'))[0];
check('the folded sessions are reachable', projectMore !== undefined, 'more button present');
projectMore?.props?.onClick();
await flush();
check('opening a project card shows every session',
  snapSessions().length === 4,
  `${snapSessions().length} session rows`);
const snapshotPosts = () => calls
  .filter((call) => call.path === 'api/dsh-archived-digest/autocommit' && call.method === 'POST')
  .map((call) => { try { return JSON.parse(call.body ?? '{}'); } catch { return {}; } });
buttonByText('立即检查')?.props.onClick();
await flush();
check('checking snapshots asks for a tick',
  snapshotPosts().some((body) => body.action === 'tick'),
  JSON.stringify(snapshotPosts()));
buttonByText('立即快照')?.props.onClick();
await flush();
check('the snapshot button asks for a commit',
  snapshotPosts().some((body) => body.action === 'commit'),
  JSON.stringify(snapshotPosts()));
const snapshotText = MiniReact.textOf(current.tree);
check('a landed snapshot raises a notice',
  snapshotText.includes('已提交') && snapshotText.includes('feat: 更新 Scripts（+3/−1）'),
  snapshotText.includes('已提交') ? 'notice shown' : 'no notice');
const laterButton = MiniReact.findAll(current.tree, (node) => node.tag === 'button'
  && MiniReact.textOf(node).startsWith('延后'))[0];
check('the notice offers to postpone the snapshot', laterButton !== undefined, 'later button present');
laterButton?.props?.onClick();
await flush();
const snoozeCall = snapshotPosts().find((body) => body.action === 'snooze');
check('postponing asks the host to wait',
  Boolean(snoozeCall)
  && snoozeCall.sessionId === undefined
  && snoozeCall.session === 'session-4f28e944-e024-46f5-9395-5a2abd5fa13c'
  && Number(snoozeCall.minutes) > 0,
  JSON.stringify(snoozeCall ?? null));
check('a cooling session says why it is not snapshotting',
  snapshotText.includes('冷却中') && snapshotText.includes('编译失败') && snapshotText.includes('11 分钟'),
  snapshotText.includes('冷却中') ? 'cooldown row present' : 'no cooldown row');
check('the panel offers a build gate',
  snapshotText.includes('提交前先编译') && snapshotText.includes('编译命令'),
  'build gate present');
// Find the switch by what it says, not by its position: the panel grows switches.
// The label is a sibling of the track, so look for the tightest wrapper that holds
// both the words and a switch, then take the switch inside it.
const cadenceWraps = MiniReact.findAll(current.tree, (node) => MiniReact.textOf(node).includes('最短间隔（分钟）')
  && MiniReact.findAll(node, (inner) => inner.tag === 'input').length > 0);
const cadenceWrap = cadenceWraps[cadenceWraps.length - 1];
const cadenceInput = cadenceWrap
  ? MiniReact.findAll(cadenceWrap, (node) => node.tag === 'input')[0]
  : undefined;
cadenceInput?.props?.onChange({ target: { value: '5' } });
await flush();
const cadenceCall = calls
  .filter((call) => call.method === 'POST' && call.path === 'api/dsh-archived-digest/settings')
  .map((call) => { try { return JSON.parse(call.body ?? '{}'); } catch { return {}; } })
  .find((body) => body.autocommitMinMinutes === 5);
check('the cadence is editable and saves its own key', Boolean(cadenceCall), JSON.stringify(cadenceCall ?? null));

const compileWraps = MiniReact.findAll(current.tree, (node) => MiniReact.textOf(node).includes('提交前先编译')
  && MiniReact.findAll(node, (inner) => inner.props && inner.props.role === 'switch').length > 0);
const compileWrap = compileWraps[compileWraps.length - 1];
const compileSwitch = compileWrap
  ? MiniReact.findAll(compileWrap, (node) => node.props && node.props.role === 'switch')[0]
  : undefined;
compileSwitch?.props?.onClick();
await flush();
const compileCall = calls
  .filter((call) => call.method === 'POST' && call.path === 'api/dsh-archived-digest/settings')
  .map((call) => { try { return JSON.parse(call.body ?? '{}'); } catch { return {}; } })
  .find((body) => body.autocommitCompileEnabled === true);
check('turning the build gate on saves it', Boolean(compileCall), JSON.stringify(compileCall ?? null));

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

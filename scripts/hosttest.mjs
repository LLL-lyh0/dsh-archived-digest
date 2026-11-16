/**
 * Host smoke test: mount index.js against a fake Cordis context, then drive the
 * HTTP handler the way the panel does.
 *
 * The panel can only be exercised in the running GUI, but everything the panel
 * calls goes through this one handler — so hitting it here proves the wiring
 * (route dispatch, origin fence, settings round-trip, run registry) without a
 * restart.
 */
import { apply } from '../index.js';
import { writeSkill } from '../lib/memory-store.js';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`);
}

// ── fake host ──────────────────────────────────────────────────────────────
const registered = { routes: [], tools: [], effects: [] };
/** Every dispose returned by ctx.effect — run in the finally block. */
const disposers = [];
const fakeCtx = {
  effect(fn, label) {
    registered.effects.push(label);
    const dispose = fn();
    if (typeof dispose === 'function') disposers.push(dispose);
    return dispose ?? (() => {});
  },
  get() { return undefined; },
  async get() { return undefined; },
  inject(names, fn) { fn(fakeCtx); return () => {}; },
  webServer: {
    register(surface) { registered.routes.push(surface); return () => {}; },
  },
  tools: {
    register(tool) { registered.tools.push(tool); return () => {}; },
  },
};

// The store must be redirected: without storeDir the plugin writes into the
// user's real $DSH_HOME. The session logs themselves are read from the real
// home, which is the point — this test decodes a genuinely archived session.
const storeRoot = await mkdtemp(join(tmpdir(), 'archived-digest-host-'));
// Skills publish into `$DSH_HOME/skills`; keep that out of the real catalog too.
// (`skillMirrorRoot()` reads this at call time, so setting it here is in time.)
process.env.DSH_ARCHIVED_DIGEST_SKILLS = await mkdtemp(join(tmpdir(), 'archived-digest-host-skills-'));
try {
  const config = { storeDir: storeRoot };
  apply(fakeCtx, config);

  check('apply() registered the HTTP surface', registered.routes.length === 1, registered.routes[0]?.path);
  check('apply() registered the agent tool', registered.tools.some((tool) => tool.name === 'working_memory'),
    registered.tools.map((tool) => tool.name).join(','));
  check('every registration is wrapped in ctx.effect()', registered.effects.length >= 2, registered.effects.join(' | '));

  const surface = registered.routes[0];
  check('surface is a prefix route', surface?.kind === 'prefix', surface?.kind);

  // ── drive the handler ────────────────────────────────────────────────────
  function makeReq(method, url, body, headers = {}) {
    const chunks = [];
    if (body !== undefined) chunks.push(Buffer.from(JSON.stringify(body), 'utf8'));
    const req = {
      method,
      url,
      headers: { host: '127.0.0.1:58902', 'sec-fetch-site': 'same-origin', ...headers },
      async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk; },
    };
    return req;
  }

  function makeRes() {
    const res = {
      statusCode: 0,
      headers: null,
      body: '',
      writableEnded: false,
      destroyed: false,
      writeHead(code, headers) { res.statusCode = code; res.headers = headers; },
      end(text) { res.body = text; res.writableEnded = true; },
    };
    return res;
  }

  async function call(method, path, body, headers) {
    const res = makeRes();
    await surface.handler(makeReq(method, path, body, headers), res);
    let json;
    try { json = JSON.parse(res.body); } catch { json = undefined; }
    return { status: res.statusCode, json };
  }

  // Origin fence: a non-loopback Host must be refused.
  const bad = await call('GET', '/api/dsh-archived-digest/status', undefined, { host: 'evil.example.com' });
  check('non-loopback Host is refused', bad.status === 403, `status ${bad.status}`);

  const crossSite = await call('GET', '/api/dsh-archived-digest/status', undefined, { 'sec-fetch-site': 'cross-site' });
  check('cross-site request is refused', crossSite.status === 403, `status ${crossSite.status}`);

  // A mutation without the client marker must be refused.
  const noMarker = await call('POST', '/api/dsh-archived-digest/settings', { autoIntervalMinutes: 45 });
  check('mutation without the client marker is refused', noMarker.status === 403, `status ${noMarker.status}`);

  // ── /status ──────────────────────────────────────────────────────────────
  const status = await call('GET', '/api/dsh-archived-digest/status');
  check('/status responds 200', status.status === 200, `status ${status.status}`);
  check('/status reports the archive inventory', typeof status.json?.counts?.archived === 'number' && status.json.counts.archived > 0,
    `archived=${status.json?.counts?.archived}`);
  check('/status reports log bytes', typeof status.json?.bytes?.archivedLogs === 'number' && status.json.bytes.archivedLogs > 0,
    `${status.json?.bytes?.archivedLogs} bytes`);
  check('/status exposes settings', status.json?.settings?.autoEnabled === false, 'autoEnabled defaults to false');
  check('/status reports llm readiness as a boolean', typeof status.json?.llm?.ready === 'boolean', `ready=${status.json?.llm?.ready}`);

  // ── /sessions ────────────────────────────────────────────────────────────
  const sessions = await call('GET', '/api/dsh-archived-digest/sessions');
  check('/sessions lists archived sessions', Array.isArray(sessions.json?.sessions) && sessions.json.sessions.length > 0,
    `${sessions.json?.sessions?.length} rows`);
  const first = sessions.json?.sessions?.[0];
  check('/sessions rows carry what the panel renders',
    first !== undefined && 'sessionId' in first && 'bytes' in first && 'present' in first && 'blocked' in first,
    Object.keys(first ?? {}).join(','));
  // Cleaned sessions are listed but have no directory any more, so "inspect the
  // first row" would test MISSING_DIR instead of the decode path. And a *present*
  // row is not enough either: the shortest archived logs decode to a couple of
  // dozen events and yield EMPTY_SOURCE. Pick a session that is both on disk and
  // substantive, which is what /inspect is meant to preview.
  const presentRows = sessions.json?.sessions?.filter((row) => row.present === true) ?? [];
  check('/sessions exposes sessions still on disk', presentRows.length > 0, `${presentRows.length} present`);
  const presentRow = presentRows.find((row) => Number(row.bytes) > 100000) ?? presentRows[0];
  const cleanedRows = sessions.json?.sessions?.filter((row) => row.cleaned === true) ?? [];
  check('cleaned sessions are reported as cleaned, not missing',
    cleanedRows.length === 0 || cleanedRows.every((row) => row.present === false),
    `${cleanedRows.length} cleaned, ${sessions.json?.counts?.missing ?? '?'} missing`);

  // ── /settings round-trip ─────────────────────────────────────────────────
  const patched = await call('POST', '/api/dsh-archived-digest/settings',
    { autoEnabled: true, autoIntervalMinutes: 45, cleanupMode: 'logs' },
    { 'x-dsh-archived-digest': '1' });
  check('/settings accepts a marked mutation', patched.status === 200 && patched.json?.settings?.autoEnabled === true,
    `autoEnabled=${patched.json?.settings?.autoEnabled}`);
  check('/settings clamps and keeps unrelated keys',
    patched.json?.settings?.autoIntervalMinutes === 45 && patched.json?.settings?.maxSourceChars === 14000,
    `interval=${patched.json?.settings?.autoIntervalMinutes}`);
  const clamped = await call('POST', '/api/dsh-archived-digest/settings', { autoIntervalMinutes: 1 }, { 'x-dsh-archived-digest': '1' });
  check('/settings clamps out-of-range values', clamped.json?.settings?.autoIntervalMinutes === 5,
    `interval=${clamped.json?.settings?.autoIntervalMinutes}`);
  const bogus = await call('POST', '/api/dsh-archived-digest/settings', { autoEnabled: 'yes', notASetting: 1 },
    { 'x-dsh-archived-digest': '1' });
  check('/settings ignores wrong types and unknown keys',
    bogus.json?.settings?.autoEnabled === true && !('notASetting' in (bogus.json?.settings ?? {})), 'guarded');

  // Settings must survive as a file — that is what makes the switch stick.
  const onDisk = JSON.parse(await readFile(join(status.json.store.root, 'settings.json'), 'utf8'));
  check('settings are persisted to disk', onDisk.autoIntervalMinutes === 5 && onDisk.cleanupMode === 'logs',
    `autoIntervalMinutes=${onDisk.autoIntervalMinutes} cleanupMode=${onDisk.cleanupMode}`);

  // Turning it back off must be possible — the user's requirement.
  const off = await call('POST', '/api/dsh-archived-digest/settings', { autoEnabled: false }, { 'x-dsh-archived-digest': '1' });
  check('auto digest can be switched off', off.json?.settings?.autoEnabled === false, 'autoEnabled=false');

  // ── read-only endpoints ──────────────────────────────────────────────────
  const memories = await call('GET', '/api/dsh-archived-digest/memories');
  check('/memories responds', memories.status === 200 && Array.isArray(memories.json?.memories), `${memories.json?.memories?.length} entries`);
  const skills = await call('GET', '/api/dsh-archived-digest/skills');
  check('/skills responds', skills.status === 200 && Array.isArray(skills.json?.skills), `${skills.json?.skills?.length} entries`);

  // Every present session is worth inspecting, but not every one is worth
  // asserting *speaker boundaries* against: a session whose assistant text was
  // never recorded decodes to user turns only, and the panel would legitimately
  // show one column. Probe until a session with real back-and-forth turns up so
  // the two-role assertion below is testing the decoder, not the sample.
  let target = presentRow?.sessionId;
  let inspected = null;
  for (const row of presentRows.slice(0, 12)) {
    const probe = await call('GET', `/api/dsh-archived-digest/inspect?sessionId=${encodeURIComponent(row.sessionId)}`);
    if (probe.json?.ok !== true) continue;
    if (inspected === null) { inspected = probe; target = row.sessionId; }
    const probeRoles = new Set((probe.json?.segments ?? []).map((s) => s.role));
    if (probeRoles.size >= 2) { inspected = probe; target = row.sessionId; break; }
  }
  inspected = inspected ?? await call('GET', `/api/dsh-archived-digest/inspect?sessionId=${encodeURIComponent(target)}`);
  check('/inspect decodes a real session without spending tokens',
    inspected.json?.ok === true && inspected.json?.chars > 0 && inspected.json?.events > 0,
    `${inspected.json?.events} events → ${inspected.json?.chars} chars`);
  check('/inspect preview is non-empty text', typeof inspected.json?.preview === 'string' && inspected.json.preview.length > 0,
    `${inspected.json?.preview?.length} chars`);
  // The panel renders per-speaker turns, so the route has to hand back the
  // boundary, not one flattened string. Without the role tag on each segment the
  // panel cannot tell who said what and falls back to a wall of text.
  const segs = inspected.json?.segments;
  // Two distinct roles, not merely well-formed ones: a card that tags every
  // turn as the user still satisfies a shape check while showing the session
  // exactly backwards, which is the bug this preview was rebuilt to fix.
  const roles = new Set(Array.isArray(segs) ? segs.map((s) => s.role) : []);
  check('/inspect returns speaker-tagged segments',
    Array.isArray(segs) && segs.length > 0
      && segs.every((s) => (s.role === 'user' || s.role === 'assistant') && typeof s.text === 'string')
      && roles.size >= 2,
    `${Array.isArray(segs) ? segs.length : 'no'} segments, roles: ${[...roles].join('/') || '-'}`);
  // The echoed id is what lets the panel title the card; it used to be missing,
  // so the heading rendered as an em dash with nothing after it.
  check('/inspect echoes the session id', inspected.json?.sessionId === target, `${inspected.json?.sessionId ?? 'missing'}`);
  // Both counters have to be present, otherwise the panel cannot say "N earlier
  // turns are not shown" and silently truncates.
  check('/inspect reports how much it showed and how much it kept',
    Number.isInteger(inspected.json?.shownTurns) && Number.isInteger(inspected.json?.keptTurns)
      && inspected.json.shownTurns > 0 && inspected.json.shownTurns <= inspected.json.keptTurns,
    `shown ${inspected.json?.shownTurns} of ${inspected.json?.keptTurns}`);

  const missing = await call('GET', '/api/dsh-archived-digest/inspect?sessionId=session-nope');
  check('/inspect rejects an unknown session', missing.json?.ok === false, missing.json?.code);
  // Every failure branch must name the session, or the panel's error card cannot
  // say which one could not be read.
  check('/inspect names the session it could not read', missing.json?.sessionId === 'session-nope', `${missing.json?.sessionId ?? 'missing'}`);

  const unknown = await call('GET', '/api/dsh-archived-digest/nope');
  check('unknown routes 404', unknown.status === 404, `status ${unknown.status}`);

  // A run must be refusable when the model is unavailable, and must never take
  // the process down.
  const digest = await call('POST', '/api/dsh-archived-digest/digest', { sessionIds: [target] }, { 'x-dsh-archived-digest': '1' });
  check('/digest answers without throwing', typeof digest.json?.ok === 'boolean', JSON.stringify(digest.json).slice(0, 120));

  // The digest above starts a background batch. Let it settle so the run
  // registry is not left mid-flight, and so the NO_LLM path is exercised.
  await new Promise((resolve) => setTimeout(resolve, 800));
  const afterRun = await call('GET', '/api/dsh-archived-digest/run');
  check('/run reports a settled batch', afterRun.json?.run === null || afterRun.json.run.phase !== 'running',
    afterRun.json?.run?.phase ?? 'no run');
  const afterStatus = await call('GET', '/api/dsh-archived-digest/status');
  check('a digest with no llm fails cleanly instead of writing a memory',
    afterStatus.json?.counts?.memories === 0, `memories=${afterStatus.json?.counts?.memories}`);
  check('the failure is recorded for the panel to show',
    (afterStatus.json?.failures ?? []).some((entry) => entry.code === 'NO_LLM'),
    (afterStatus.json?.failures ?? []).map((entry) => entry.code).join(','));

  // ── the agent tool ───────────────────────────────────────────────────────
  const tool = registered.tools.find((entry) => entry.name === 'working_memory');
  const toolStatus = await tool.execute({ action: 'status' });
  check('tool status works', toolStatus?.ok === true && toolStatus.counts.archived > 0, `archived=${toolStatus?.counts?.archived}`);
  const toolSessions = await tool.execute({ action: 'sessions' });
  check('tool sessions works', toolSessions?.ok === true && toolSessions.sessions.length > 0, `${toolSessions?.sessions?.length} rows`);
  const toolBad = await tool.execute({ action: 'nope' });
  check('tool rejects an unknown action', toolBad?.ok === false, toolBad?.code);
  const toolInspect = await tool.execute({ action: 'inspect', sessionIds: [target] });
  check('tool inspect works', toolInspect?.ok === true, `${toolInspect?.chars} chars`);
  // DSH core calls `output.render(args, value)`: the RESULT is the second argument.
  // Always render with two arguments here — a one-argument call passed the args
  // object as the value and echoed the call parameters back to the model, which is
  // exactly how the 2026-11-15 render regression stayed invisible to this file.
  const renderedStatus = tool.output.render({ action: 'status' }, toolStatus);
  check('tool render projects the RESULT, not the call arguments',
    Array.isArray(renderedStatus)
      && renderedStatus[0]?.text?.includes('counts')
      && !renderedStatus[0]?.text?.includes('"action"'),
    renderedStatus[0]?.text?.slice(0, 80));
  const rendered = tool.output.render({ action: 'nope' }, toolBad);
  check('tool render handles failures', Array.isArray(rendered) && rendered[0]?.text?.includes('失败'), rendered[0]?.text?.slice(0, 60));

  // ── governance: the rules surface and the tool action ────────────────────
  // The rule center is only useful if both entry points reach the same ledger,
  // so drive the HTTP route and the agent tool against one store.
  const rulesEmpty = await call('GET', '/api/dsh-archived-digest/rules?action=list');
  check('/rules lists an empty center', rulesEmpty.status === 200 && Array.isArray(rulesEmpty.json?.rules)
    && rulesEmpty.json.rules.length === 0, `status ${rulesEmpty.status}, ${rulesEmpty.json?.rules?.length} rules`);

  const added = await call('POST', '/api/dsh-archived-digest/rules', {
    action: 'add',
    type: 'boundary',
    strength: 'must_not',
    action_text: 'never force-push a shared branch',
    reason: 'stated by the user',
    authority: 'current_instruction',
    condition: { path: 'scope', op: 'eq', value: 'shared' },
  }, { 'x-dsh-archived-digest': '1' });
  check('/rules adds a rule', added.status === 200 && added.json?.ok === true, added.json?.error ?? `status ${added.status}`);
  const addedId = added.json?.rule?.id;
  check('a hard rule is held for review under the default mode', added.json?.rule?.status === 'candidate',
    String(added.json?.rule?.status));

  const badCondition = await call('POST', '/api/dsh-archived-digest/rules', {
    action: 'add',
    type: 'boundary',
    strength: 'must',
    action_text: 'x',
    condition: { path: 'nonsense', op: 'eq', value: 1 },
  }, { 'x-dsh-archived-digest': '1' });
  check('a malformed condition is refused over HTTP', badCondition.json?.ok === false, JSON.stringify(badCondition.json).slice(0, 120));

  const approved = await call('POST', '/api/dsh-archived-digest/rules', { action: 'approve', id: addedId }, { 'x-dsh-archived-digest': '1' });
  check('/rules approves a candidate', approved.json?.ok === true && approved.json?.rule?.status === 'active', String(approved.json?.rule?.status));

  // The agent tool must reach the same ledger — one store, two entry points.
  const toolRules = await tool.execute({ action: 'rules', rulesAction: 'list' });
  check('the tool lists the same rules the route added',
    toolRules?.ok === true && (toolRules?.rules ?? []).some((rule) => rule.id === addedId),
    `${toolRules?.rules?.length} rules via tool`);

  const contextViaTool = await tool.execute({ action: 'rules', rulesAction: 'context' });
  check('the tool compiles a context containing the hard constraint',
    contextViaTool?.ok === true && String(contextViaTool?.text ?? '').includes('never force-push'),
    String(contextViaTool?.text ?? '').slice(0, 60));

  // A hard constraint that cannot fit must fail loudly rather than be dropped.
  const squeezed = await call('POST', '/api/dsh-archived-digest/rules', {
    action: 'context', maxChars: 5,
  }, { 'x-dsh-archived-digest': '1' });
  check('an over-budget hard constraint is reported, not trimmed',
    squeezed.json?.ok === false && squeezed.json?.error === 'hard_constraints_exceed_budget',
    String(squeezed.json?.error));

  // Withdraw is a status change; the rule must remain in the ledger.
  const withdrawn = await call('POST', '/api/dsh-archived-digest/rules', { action: 'withdraw', id: addedId }, { 'x-dsh-archived-digest': '1' });
  check('/rules withdraws without deleting', withdrawn.json?.ok === true && withdrawn.json?.rule?.status === 'disabled',
    String(withdrawn.json?.rule?.status));
  const afterWithdraw = await call('GET', '/api/dsh-archived-digest/rules?action=list');
  check('the withdrawn rule is still in the ledger',
    (afterWithdraw.json?.rules ?? []).some((rule) => rule.id === addedId), 'retained');

  const unknownAction = await call('POST', '/api/dsh-archived-digest/rules', { action: 'nonsense' }, { 'x-dsh-archived-digest': '1' });
  check('an unknown rules action is refused', unknownAction.json?.ok === false, String(unknownAction.json?.error));

  // ── tidy-up: the risky step must stay opt-in ──────────────────────────────
  // `/organize` is an alias for `compact`, but only the route has a `mergeSkills`
  // default to get wrong. Merging the skill catalogue cannot be undone from the
  // panel, so a bare POST must not do it — this assertion exists because the
  // default was once hard-coded to true, silently overriding the checkbox.
  //
  // Seed two skills with identical text but different slugs, otherwise the
  // catalogue is empty and "was anything merged?" is unanswerable.
  const twinSkill = {
    title: 'Zstd frame walker',
    description: 'Walk the frames of a zstd session log without decoding them all.',
    whenToUse: 'The log is large and only the tail matters.',
    steps: ['Read the magic bytes', 'Skip the frame header', 'Stop at the tail frame'],
    pitfalls: ['Assuming one frame per file'],
    verification: ['The decoded event count matches the log index'],
  };
  await writeSkill(storeRoot, { ...twinSkill, slug: 'zstd-frame-walker-a' });
  await writeSkill(storeRoot, { ...twinSkill, slug: 'zstd-frame-walker-b' });
  const seeded = await call('GET', '/api/dsh-archived-digest/skills');
  check('the fixture has two mergeable skills', (seeded.json?.skills ?? []).length === 2,
    `${seeded.json?.skills?.length} entries`);

  const tidyBare = await call('POST', '/api/dsh-archived-digest/organize', {}, { 'x-dsh-archived-digest': '1' });
  check('a bare tidy-up call does not merge skills',
    tidyBare.status === 200 && tidyBare.json?.ok === true, tidyBare.json?.error ?? `status ${tidyBare.status}`);
  if (tidyBare.json?.ok) {
    // `compact` reports the skill count before and after; equal numbers prove
    // nothing was folded away without being asked.
    const before = tidyBare.json?.before?.skills?.skills;
    const after = tidyBare.json?.after?.skills?.skills;
    check('a bare tidy-up leaves the skill catalogue alone',
      before === 2 && after === 2, `${before} → ${after}`);
  }

  // The opposite direction: asking for it must actually merge, or the flag is
  // just as broken as a hard-coded default.
  const tidyMerge = await call('POST', '/api/dsh-archived-digest/organize', { mergeSkills: true }, { 'x-dsh-archived-digest': '1' });
  check('an explicit tidy-up merges the duplicate skills',
    tidyMerge.json?.after?.skills?.skills === 1, `${tidyMerge.json?.before?.skills?.skills} → ${tidyMerge.json?.after?.skills?.skills}`);

  const failed = results.filter((entry) => !entry.ok);
  console.log(`\n${failed.length === 0 ? 'all' : failed.length + ' of'} ${results.length} checks passed`);
  process.exitCode = failed.length === 0 ? 0 : 1;
} finally {
  // Release every effect first: the scheduler holds a live interval, so without
  // this the process would never exit.
  for (const dispose of disposers.splice(0)) {
    try { dispose(); } catch { /* already released */ }
  }
  await rm(storeRoot, { recursive: true, force: true });
  await rm(process.env.DSH_ARCHIVED_DIGEST_SKILLS, { recursive: true, force: true });
}

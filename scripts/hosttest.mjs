/**
 * Host smoke test: mount index.js against a fake Cordis context, then drive the
 * HTTP handler the way the panel does.
 *
 * The panel can only be exercised in the running GUI, but everything the panel
 * calls goes through this one handler — so hitting it here proves the wiring
 * (route dispatch, origin fence, settings round-trip, run registry) without a
 * restart.
 */
import { apply, planSchedule, DRAIN_MIN_BACKLOG } from '../index.js';
import { writeSkill, writeMemory, unmirrorSkill, removeSkill } from '../lib/memory-store.js';
import { archiveTranscript } from '../lib/content-archive.js';
import { RECALL_KIND, promptTextOf, shouldRecall, composeRecallBlock, buildRecallMessage } from '../lib/auto-recall.js';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`);
}

// ── fake host ──────────────────────────────────────────────────────────────
const registered = { routes: [], tools: [], effects: [], listeners: [], sections: [] };
/** Every dispose returned by ctx.effect — run in the finally block. */
const disposers = [];
const fakeCtx = {
  effect(fn, label) {
    registered.effects.push(label);
    const dispose = fn();
    if (typeof dispose === 'function') disposers.push(dispose);
    return dispose ?? (() => {});
  },
  get(name) {
    // Only the prompt service is needed; it is a stub that records sections.
    if (name === 'systemPrompt') {
      return { section: (spec) => registered.sections.push(spec) };
    }
    if (name === 'sessionController') {
      return {
        modelCatalog: async () => ({
          default: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
          groups: [
            { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-v4-flash', name: 'V4 Flash' }] },
            { id: 'opencode-go', name: 'opencode', models: [{ id: 'deepseek-v4.1-flash', name: 'V4.1 Flash' }] },
          ],
          failures: [],
        }),
      };
    }
    return undefined;
  },
  inject(names, fn) { fn(fakeCtx); return () => {}; },
  // `agent/pre-step` is a waterfall: cordis hands each listener the next
  // function, so the fake keeps the listener and the test supplies `next`.
  on(name, listener) {
    registered.listeners.push({ name, listener });
    return () => {};
  },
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
// Snapshots write a journal; the real one names real sessions in real repositories.
process.env.DSH_ARCHIVED_DIGEST_AUTOCOMMIT = join(
  await mkdtemp(join(tmpdir(), 'archived-digest-host-autocommit-')),
  'autocommit.json',
);
/**
 * Nothing may start moving on its own during the test.
 *
 * `apply()` opens three timers (digest scheduler, the graded ladder, snapshots),
 * and the ladder's first pass fires 45 seconds in — while this test is still
 * driving the handler. Two of its steps act on the *real* DSH home: archiving
 * rewrites `workspace.json`, and packing deletes session directories. Left on,
 * the test would quietly reorganise the user's sessions and, worse, its own
 * store is removed at the end, so anything it packed would be gone for good.
 */
await writeFile(join(storeRoot, 'settings.json'), JSON.stringify({
  captureLiveSessions: false,
  autoConsolidate: false,
  retentionEnabled: false,
  autocommitEnabled: false,
}), 'utf8');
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
  // Automatic digesting is on out of the box: a memory plugin that only remembers
  // when someone presses a button is not a memory. The switch still turns it off.
  check('/status exposes settings', status.json?.settings?.autoEnabled === true, 'autoEnabled defaults to on');
  check('/status reports llm readiness as a boolean', typeof status.json?.llm?.ready === 'boolean', `ready=${status.json?.llm?.ready}`);

  // ── /sessions ────────────────────────────────────────────────────────────
  const sessions = await call('GET', '/api/dsh-archived-digest/sessions');
  check('/sessions lists archived sessions', Array.isArray(sessions.json?.sessions) && sessions.json.sessions.length > 0,
    `${sessions.json?.sessions?.length} rows`);
  const first = sessions.json?.sessions?.[0];
  check('/sessions rows carry what the panel renders',
    first !== undefined && 'sessionId' in first && 'bytes' in first && 'present' in first && 'blocked' in first,
    Object.keys(first ?? {}).join(','));
  // Cleaned sessions are listed but have no directory any more, so digesting
  // "the first row" would test MISSING_DIR instead of the decode path. Pick a
  // session that is genuinely still on disk and substantial.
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
  // The list is a search, so it needs the same floor as recall: it used to rank
  // by hits/tokens, a ratio with no absolute floor, so a query about bread
  // baking returned a Unity font-licensing session at 0.02.
  //
  // The store is empty at this point, so seed two memories first — otherwise
  // this check passes on zero entries whether the scorer works or not.
  const seedBase = { createdAt: new Date().toISOString(), turns: 1, facts: [], openIssues: [], decisions: [] };
  const at = (days) => new Date(Date.now() - days * 86400000).toISOString();
  // The oldest of the three, and the only one that matches "zstd 帧" completely.
  await writeMemory(storeRoot, { ...seedBase, digestedAt: at(30), sessionId: 'session-host-zstd', title: '统一 zstd 帧校验', summary: '把 zstd 帧校验逻辑收敛到一处。', tags: ['zstd'] });
  await writeMemory(storeRoot, { ...seedBase, digestedAt: at(20), sessionId: 'session-host-font', title: '字体商用授权核查', summary: '读取 OTF name 表判断字体能否商用。', tags: ['字体'] });
  // Newer than the exact match, but only accounts for half the query ("zstd"
  // without "帧"). If the listing re-sorts by date, this one is shown first.
  await writeMemory(storeRoot, { ...seedBase, digestedAt: at(1), sessionId: 'session-host-zstd2', title: 'zstd 压缩参数调优', summary: '调整 zstd 的等级与窗口大小。', tags: ['zstd'] });
  // A long memory that happens to share one common character with a query about
  // something else entirely. The old ratio scorer (hits / token count) returned
  // it for `紫菜蛋花汤烘焙温度` because one shared character beats a floor of
  // zero; `coverage` asks how much of the query is present and returns 0.
  await writeMemory(storeRoot, {
    ...seedBase,
    digestedAt: at(0),
    sessionId: 'session-host-long',
    title: 'Unity 2D 物理层与渲染层排查记录',
    summary: '记录了对撞层掩码、排序层、材质实例化与批次合并等一连串排查步骤，并附带当时的实验条件与最终判定依据，内容较长且与烹饪无关，只是记录了当时的环境温度与判定依据。',
    tags: ['unity'],
  });

  const real = await call('GET', `/api/dsh-archived-digest/memories?q=${encodeURIComponent('zstd 帧')}`);
  check(
    '/memories finds the memory a real query is about',
    real.status === 200 && real.json?.memories?.length === 2,
    `${real.json?.memories?.length} entries for a real query`
  );

  // Relevance order, not date order. Both of these clear the floor; the exact
  // match is the *oldest* memory in the store, so a final sort by digestedAt
  // would bury it.
  check(
    '/memories shows the best match first, not the newest',
    real.json?.memories?.[0]?.sessionId === 'session-host-zstd',
    `first row is ${real.json?.memories?.[0]?.sessionId}`
  );

  const bread = await call('GET', `/api/dsh-archived-digest/memories?q=${encodeURIComponent('紫菜蛋花汤烘焙温度')}`);
  check(
    '/memories filters out a query about nothing',
    bread.status === 200 && bread.json?.memories?.length === 0,
    `${bread.json?.memories?.length} entries for a nonsense query`
  );

  // ── auto-recall ───────────────────────────────────────────────────────────
  // The memory used to be pull-only, and measurably nobody pulled: 34 calls in
  // 74,779, 19 of them my own probes. These checks pin the push side — that it
  // exists, that it appends, and that it stays inside its budget.
  const preStep = registered.listeners.find((entry) => entry.name === 'agent/pre-step');
  check('apply() registered the pre-step hook', Boolean(preStep), registered.listeners.map((e) => e.name).join(','));

  const guidance = registered.sections.find((section) => section.name === 'dsh-archived-digest:memory');
  const guidanceText = guidance?.text?.() ?? '';
  check('the system prompt gains a memory section', guidanceText.includes('工作记忆'), guidance?.name);
  check('the memory section is cheap enough to pay every turn', guidanceText.length > 0 && guidanceText.length <= 900,
    `${guidanceText.length} chars`);

  const userTurn = (text) => ({
    kind: 'enter',
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }],
  });
  const nextOf = (decision) => async () => decision;
  const drive = (step, decision) => preStep.listener({ step, signal: { aborted: false } }, nextOf(decision));

  const recalled = await drive(1, userTurn('统一 zstd 帧校验'));
  const injected = recalled.messages?.[recalled.messages.length - 1];
  const injectedText = String(injected?.content?.[0]?.text ?? '');
  check('the turn gains one appended message', recalled.messages?.length === 2, `${recalled.messages?.length} messages`);
  // Appended, not prepended: the block belongs next to the prompt. Length alone
  // cannot tell the two apart, so the original turn must still be first.
  check('the block is appended after the prompt', recalled.messages?.[0]?.id === 'u1' && recalled.messages?.[1]?.source?.kind === RECALL_KIND,
    `first is ${recalled.messages?.[0]?.id}`);
  check('the injected message is stamped as ours', injected?.source?.kind === RECALL_KIND, injected?.source?.kind);
  check('the block says where it came from', injectedText.includes('工作记忆自动召回') && injectedText.includes('历史'),
    injectedText.slice(0, 40));
  check('the block carries the memory that matches the prompt', injectedText.includes('统一 zstd 帧校验'),
    injectedText.includes('zstd') ? 'matched zstd' : 'no zstd at all');
  check('the block stays inside its character budget',
    injectedText.length <= 1400, `${injectedText.length} chars of a 1400 budget`);
  check('automatic recall never pays for the excerpt tier',
    !injectedText.includes('Original transcript excerpts'), injectedText.includes('excerpts') ? 'excerpts present' : 'none');

  const idle = await drive(1, userTurn('继续'));
  check('a prompt with no topic is left alone', idle.messages?.length === 1, `${idle.messages?.length} messages`);
  const later = await drive(2, userTurn('统一 zstd 帧校验'));
  check('only the first step of a turn recalls', later.messages?.length === 1, `${later.messages?.length} messages`);
  const skipped = await preStep.listener({ step: 1, signal: { aborted: true } }, nextOf(userTurn('统一 zstd 帧校验')));
  check('an aborted turn is left alone', skipped.messages?.length === 1, `${skipped.messages?.length} messages`);
  // The halted decision carries messages on purpose: with an empty one the
  // prompt guard alone would stop the hook, and the check would pass whether or
  // not the halt guard exists.
  const halted = await preStep.listener({ step: 1, signal: {} }, nextOf({ kind: 'halt', messages: userTurn('统一 zstd 帧校验').messages }));
  check('a halted decision passes through untouched', halted?.kind === 'halt' && halted.messages?.length === 1, halted?.kind);
  check('a two-character prompt is not a query', shouldRecall('继续', { minChars: 6 }) === false, 'minChars gate');

  // Our own block must never become the next query, or a turn with no fresh
  // question would recall its own recall.
  const echo = promptTextOf([
    { role: 'user', content: [{ type: 'text', text: '真实问题：zstd 帧校验' }], source: { kind: 'user' } },
    { role: 'user', content: [{ type: 'text', text: '## 工作记忆自动召回' }], source: { kind: RECALL_KIND } },
  ]);
  check('the injected block is not reused as a query', echo === '真实问题：zstd 帧校验', echo);
  check('a slash command is not a query', shouldRecall('/compact', { minChars: 1 }) === false, 'slash command');
  check('punctuation alone is not a query', shouldRecall('？？？', { minChars: 1 }) === false, 'punctuation');

  // Truncation must be visible and must cut on a line boundary, not mid-sentence.
  const long = Array.from({ length: 200 }, (_, i) => `- 历史${i}：一条足够长的历史结论，用来撑爆这一轮的预算。`).join('\n');
  const tight = composeRecallBlock(long, { maxChars: 600 });
  check('an oversized block is truncated', tight.length <= 600 && tight.includes('已截断'), `${tight.length} chars`);
  const keptLines = tight.split('\n').filter((line) => line.startsWith('- 历史'));
  check('truncation lands on a line boundary',
    tight.includes('已截断') && keptLines.length > 0 && keptLines.every((line) => line.endsWith('预算。')),
    `${keptLines.length} kept, last: ${(keptLines[keptLines.length - 1] ?? '').slice(-12)}`);

  const plain = buildRecallMessage('hi', { id: 'fixed' });
  check('the fallback message keeps the host shape', plain.role === 'user' && plain.id === 'fixed' && plain.source?.kind === RECALL_KIND,
    `${plain.role}/${plain.id}`);
  const built = buildRecallMessage('hi', { createUserMessage: (spec) => ({ viaHost: true, ...spec }) });
  check('the host constructor is used when present', built.viaHost === true && built.source?.kind === RECALL_KIND, String(built.viaHost));

  // The decision is shared with every other listener on the waterfall. Growing
  // its array in place would leak this turn's recall into whatever runs next,
  // and the fresh-literal comparison below cannot see that — so hold one
  // decision object across the call and measure the same array twice.
  const shared = userTurn('统一 zstd 帧校验');
  const before = shared.messages.length;
  const grown = await drive(1, shared);
  check('the hook does not mutate the decision it was handed',
    shared.messages.length === before && grown.messages.length === before + 1,
    `${before} -> ${shared.messages.length}, returned ${grown.messages.length}`);

  // A transcript-only match proves the fixture is real: the tool's own lookup
  // finds it in the archive. The automatic one must not, because the sweep reads
  // every archive and that is a price a per-turn lookup may not pay.
  await archiveTranscript(storeRoot, {
    sessionId: 'session-host-deep',
    extracted: { transcript: '我们把 eelgrass 锚点改成二次曲线，解决了大风浪下的漂移。' },
    digestedAt: at(0),
  });
  const deepTurn = await drive(1, userTurn('eelgrass 锚点 漂移'));
  check('a transcript-only match is not swept automatically', deepTurn.messages?.length === 1, `${deepTurn.messages?.length} messages`);
  const deepTool = await registered.tools.find((tool) => tool.name === 'memory_recall')?.execute({ query: 'eelgrass 锚点 漂移' });
  check('the same query does reach the archive when asked explicitly',
    (deepTool?.excerpts ?? []).length > 0, `${(deepTool?.excerpts ?? []).length} excerpts`);

  // A withdrawn skill must stop counting as a per-turn cost but keep being listed:
  // the panel's whole point is showing what exists next to what is billed.
  await writeSkill(storeRoot, {
    name: 'quota-fixture',
    description: 'A skill seeded only so the catalogue reports something to count.',
    steps: ['seed it', 'count it'],
  }, { foldInto: false });
  const skills = await call('GET', '/api/dsh-archived-digest/skills');
  const modelsJson = await call('GET', '/api/dsh-archived-digest/models');
  // `call()` returns { status, json }: the payload lives under .json.
  const models = modelsJson.json ?? {};
  check('/models answers', modelsJson.status === 200 && models.ok === true, `status ${modelsJson.status}`);
  check('/models offers the same groups the composer lists',
    (models.groups ?? []).map((group) => group.id).join(',') === 'deepseek-official,opencode-go',
    (models.groups ?? []).map((group) => group.id).join(','));
  check('/models reports the pinned selection',
    models.selection?.provider === '' && models.selection?.model === '',
    JSON.stringify(models.selection ?? null));


  check('/skills responds', skills.status === 200 && Array.isArray(skills.json?.skills), `${skills.json?.skills?.length} entries`);

  // A withdrawn skill must stop counting as a per-turn cost but keep being listed:
  // the panel's whole point is showing what exists next to what is billed.
  const victim = skills.json?.skills?.[0]?.slug;
  check('/skills reports how many reach the prompt',
    typeof skills.json?.visible === 'number'
      && skills.json.visible === skills.json.skills.filter((entry) => entry.mirror).length,
    `visible ${skills.json?.visible} of ${skills.json?.skills?.length}`);
  await unmirrorSkill(storeRoot, victim);
  const listedAfterWithdraw = await call('GET', '/api/dsh-archived-digest/skills');
  const withdrawnRow = listedAfterWithdraw.json?.skills?.find((entry) => entry.slug === victim);
  check('a withdrawn skill still lists but stops counting against the prompt',
    withdrawnRow !== undefined && withdrawnRow.visible === false
      && listedAfterWithdraw.json.visible < skills.json.visible,
    `${skills.json?.visible} -> ${listedAfterWithdraw.json?.visible}`);

  // The quota endpoint is a POST and defaults to a dry run, so a panel bug that
  // forgets `apply` can never withdraw anything.
  const quotaPreview = await call('POST', '/api/dsh-archived-digest/skills/quota', {}, { 'x-dsh-archived-digest': '1' });
  check('/skills/quota previews without changing anything',
    quotaPreview.status === 200 && quotaPreview.json?.applied === false
      && typeof quotaPreview.json?.wouldWithdraw === 'number',
    `wouldWithdraw ${quotaPreview.json?.wouldWithdraw}`);

  // The ladder is a plan by default. On the real store the first plan moved 472
  // sessions, so a GET that applied it would rearrange a whole sidebar.
  const ladder = await call('GET', '/api/dsh-archived-digest/retention');
  check('/retention answers with a plan',
    ladder.status === 200 && ladder.json?.ok === true && ladder.json?.applied === false,
    `${ladder.status} ${JSON.stringify(ladder.json?.counts ?? {})}`);
  check('the plan reports every rung',
    ['cold', 'archive', 'digest', 'pack'].every((rung) => typeof ladder.json?.counts?.[rung] === 'number'),
    JSON.stringify(ladder.json?.counts ?? {}));
  // A preview may count, but it must not name a session it moved: `archive`
  // stays null and no pack row is produced until the caller asks for apply.
  check('previewing the ladder moves nothing',
    ladder.json?.applied === false
      && (ladder.json?.results?.archive?.added ?? []).length === 0
      && (ladder.json?.results?.pack ?? []).length === 0
      && (ladder.json?.results?.restored ?? []).length === 0,
    JSON.stringify(ladder.json?.results ?? {}));

  // Loads are counted from the host's tool stream, because a skill that is never
  // loaded is a skill nobody needs. The name may arrive qualified by a plugin
  // namespace, so the leaf identifies the action — and any other tool must not be
  // counted at all.
  const postExecute = registered.listeners.find((entry) => entry.name === 'tools/post-execute');
  check('apply() registered the tool hook', Boolean(postExecute), registered.listeners.map((e) => e.name).join(','));
  const readUsageFile = async () => {
    try { return JSON.parse(await readFile(join(storeRoot, 'skill-usage.json'), 'utf8')); } catch { return {}; }
  };
  const passThrough = async () => ({ kind: 'pass' });
  await postExecute?.listener({ name: 'read', arguments: { name: 'quota-fixture' } }, null, passThrough);
  check('a skill named by another tool is not counted',
    (await readUsageFile())['quota-fixture'] === undefined, JSON.stringify(await readUsageFile()));
  await postExecute?.listener({ name: 'dsh:skill', arguments: { name: 'quota-fixture' } }, null, passThrough);
  const usageAfterLoad = await readUsageFile();
  check('a qualified skill load still counts',
    usageAfterLoad['quota-fixture']?.loads === 1, JSON.stringify(usageAfterLoad['quota-fixture'] ?? null));
  const skillsAfterLoad = await call('GET', '/api/dsh-archived-digest/skills');
  const loadedRow = skillsAfterLoad.json?.skills?.find((entry) => entry.slug === 'quota-fixture');
  check('/skills shows how often a skill was loaded', loadedRow?.loads === 1, `loads ${loadedRow?.loads}`);

  // The seeded skill was only here to be counted; the tidy-up fixture below pins
  // an exact catalogue size, so it has to leave the same way it arrived.
  await removeSkill(storeRoot, 'quota-fixture', { purge: true });
  // The digest below needs a session that is on disk and worth reading.
  const target = presentRow?.sessionId;

  const unknown = await call('GET', '/api/dsh-archived-digest/nope');
  check('unknown routes 404', unknown.status === 404, `status ${unknown.status}`);

  // A run must be refusable when the model is unavailable, and must never take
  // the process down.
  const beforeDigest = await call('GET', '/api/dsh-archived-digest/status');
  const memoriesBefore = beforeDigest.json?.counts?.memories ?? 0;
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
    (afterStatus.json?.counts?.memories ?? -1) === memoriesBefore,
    `memories ${memoriesBefore} -> ${afterStatus.json?.counts?.memories}`);
  check('the failure is recorded for the panel to show',
    (afterStatus.json?.failures?.recent ?? []).some((entry) => entry.code === 'NO_LLM')
      || Number(afterStatus.json?.failures?.byCode?.NO_LLM) > 0,
    JSON.stringify(afterStatus.json?.failures?.byCode ?? afterStatus.json?.failures ?? null).slice(0, 120));
  // A status call used to ship every digested session id and every attempt log:
  // 48 KB on the live store, enough for the harness to spill it to a file.
  check('status answers with counts, not an export',
    afterStatus.json?.store?.digestedSessions === undefined
      && typeof afterStatus.json?.failures?.total === 'number'
      && typeof afterStatus.json?.failures?.byCode === 'object'
      && (afterStatus.json?.runs?.length ?? 0) <= 5,
    `digestedSessions ${afterStatus.json?.store?.digestedSessions === undefined ? 'omitted' : 'present'}, runs ${afterStatus.json?.runs?.length}`);
  const detailed = await call('GET', '/api/dsh-archived-digest/status?detail=1');
  check('detail=1 still returns the export when it is asked for',
    Array.isArray(detailed.json?.store?.digestedSessions),
    `digestedSessions ${Array.isArray(detailed.json?.store?.digestedSessions) ? 'present' : 'missing'}`);

  // ── the agent tool ───────────────────────────────────────────────────────
  // Reading lives in its own tool since 2026-11-27: the 19-action management tool
  // was called 34 times in 74,779 calls, so the read path has to be reachable
  // without knowing an action enum.
  const recallTool = registered.tools.find((entry) => entry.name === 'memory_recall');
  check('apply() registered the read tool alongside it', Boolean(recallTool),
    registered.tools.map((entry) => entry.name).join(','));
  const emptyQuery = await recallTool?.execute({ query: '   ' });
  check('the read tool refuses an empty query', emptyQuery?.ok === false, emptyQuery?.code);
  const readHit = await recallTool?.execute({ query: 'eelgrass 锚点 漂移' });
  check('the read tool returns the four tiers', Array.isArray(readHit?.topics) && Array.isArray(readHit?.facts) && typeof readHit?.block === 'string',
    `topics=${readHit?.topics?.length} facts=${readHit?.facts?.length}`);
  const readTranscript = await recallTool?.execute({ query: 'eelgrass 锚点', mode: 'transcript', sessionId: 'session-host-deep' });
  check('the read tool returns transcript windows by default',
    readTranscript?.ok !== false && (readTranscript?.results ?? []).length > 0
      && typeof readTranscript.results[0].transcript === 'undefined'
      && (readTranscript.results[0].excerpts ?? []).length > 0,
    `${readTranscript?.results?.length} sessions`);
  const readFull = await recallTool?.execute({ query: 'eelgrass 锚点', mode: 'transcript', full: true, sessionId: 'session-host-deep' });
  check('the read tool returns the whole transcript when asked',
    typeof readFull?.results?.[0]?.transcript === 'string'
      && readFull.results[0].transcript.includes('eelgrass'),
    `${String(readFull?.results?.[0]?.transcript ?? '').length} chars`);
  const manageTool = registered.tools.find((entry) => entry.name === 'working_memory');
  const manageActions = manageTool?.parameters?.properties?.action?.enum ?? [];
  check('the management tool no longer hides the read actions', !manageActions.includes('recall') && !manageActions.includes('content'),
    manageActions.join(','));
  // Previewing has to be reachable from the tool too, and it must be the
  // default: the field only moves sessions when the caller says so.
  const ladderProps = manageTool?.parameters?.properties ?? {};
  check('the tool can preview the ladder',
    manageActions.includes('retention') && ladderProps.apply?.type === 'boolean',
    `retention=${manageActions.includes('retention')} apply=${ladderProps.apply?.type}`);

  // ── session snapshots ────────────────────────────────────────────────────
  // A snapshot writes a commit into whatever directory a session is working in,
  // so the reader must be a plan first and the switch must be off on a fresh
  // store. Anything else means installing the plugin commits on its own.
  const snapshots = await call('GET', '/api/dsh-archived-digest/autocommit');
  check('/autocommit answers with the journal',
    snapshots.status === 200 && snapshots.json?.ok === true && Array.isArray(snapshots.json?.sessions),
    `${snapshots.status} ${JSON.stringify(snapshots.json?.sessions ?? null)}`);
  check('snapshots are off until someone turns them on',
    snapshots.json?.enabled === false && snapshots.json?.autoInit === true,
    `enabled=${snapshots.json?.enabled} autoInit=${snapshots.json?.autoInit}`);
  check('the snapshot timer is registered',
    registered.effects.join(' | ').includes('autocommit timer'),
    registered.effects.join(' | '));
  // The ladder's first pass used to fire from an unowned setTimeout: it outlived
  // the plugin (still moving sessions after unload) and held every test run for
  // 45 seconds. Both halves are pinned because either one alone is silent.
  const ladderTimerSource = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  check('the ladder keeps the handle of its first pass',
    ladderTimerSource.includes('first = setTimeout(() => { void pass(); }, 45000);')
      && ladderTimerSource.includes('if (first) clearTimeout(first);'),
    'index.js');
  check('the compaction hook is registered',
    registered.listeners.map((entry) => entry.name).join(',').includes('session/event'),
    registered.listeners.map((entry) => entry.name).join(','));
  const standingSettings = await call('GET', '/api/dsh-archived-digest/settings');
  check('the standing block is on by default with a budget',
    standingSettings.json?.settings?.standingInject === true
      && Number(standingSettings.json?.settings?.standingMaxChars) === 700,
    JSON.stringify({
      inject: standingSettings.json?.settings?.standingInject,
      max: standingSettings.json?.settings?.standingMaxChars,
    }));
  check('the tool can reach the snapshot queue',
    manageActions.includes('autocommit') && ladderProps.session?.type === 'string',
    `autocommit=${manageActions.includes('autocommit')} session=${ladderProps.session?.type}`);
  check('the build gate is off until a command is given',
    snapshots.json?.compileEnabled === false
      && snapshots.json?.compileCommand === ''
      && Number(snapshots.json?.compileTimeoutSeconds) === 180,
    `enabled=${snapshots.json?.compileEnabled} command=${JSON.stringify(snapshots.json?.compileCommand)} timeout=${snapshots.json?.compileTimeoutSeconds}`);
  const settingsView = await call('GET', '/api/dsh-archived-digest/settings');
  check('the snapshot defaults are visible in settings',
    settingsView.json?.settings?.autocommitEnabled === false
      && typeof settingsView.json?.settings?.autocommitActiveMinutes === 'number',
    JSON.stringify({
      enabled: settingsView.json?.settings?.autocommitEnabled,
      active: settingsView.json?.settings?.autocommitActiveMinutes,
    }));
  // Asking for a pass while the feature is off must neither commit nor create a
  // repository: the sessions it would look at are real directories on this disk.
  const offPass = await call('POST', '/api/dsh-archived-digest/autocommit', { action: 'tick' }, {
    'x-dsh-archived-digest': '1',
  });
  const offRows = offPass.json?.results ?? [];
  // Postpone is a journal write issued by the panel's notice, so it has to be
  // reachable over HTTP and it has to refuse an id it has never seen.
  const snoozeUnknown = await call('POST', '/api/dsh-archived-digest/autocommit',
    { action: 'snooze', session: 'session-never-seen' }, { 'x-dsh-archived-digest': '1' });
  // The panel answers "which projects is this maintaining" from the wall, so the
  // status has to group by directory rather than hand back one row per session.
  const journalPath = process.env.DSH_ARCHIVED_DIGEST_AUTOCOMMIT ?? join(storeRoot, 'autocommit.json');
  await writeFile(journalPath, JSON.stringify({
    version: 3,
    sessions: {
      'session-wall-a': { repoRoot: join(storeRoot, 'repo'), cwd: join(storeRoot, 'repo'), chainCount: 2, lastAutoAt: 5, lastMessage: 'feat: 一', lastReason: 'waiting' },
      'session-wall-b': { repoRoot: join(storeRoot, 'repo'), cwd: join(storeRoot, 'repo'), chainCount: 1, lastAutoAt: 4, lastMessage: 'feat: 二', lastReason: 'scheduled' },
    },
    history: [],
  }), 'utf8');
  const wallStatus = await call('GET', '/api/dsh-archived-digest/autocommit');
  const wallProjects = wallStatus.json?.projects ?? [];
  // The store this test seeds is not the only project on the wall — discovery
  // also reads the real home, exactly as it does on the user's machine. So the
  // assertion names the group it seeded instead of assuming it is alone.
  const seededRepo = join(storeRoot, 'repo');
  const seededProject = wallProjects.find((project) => project.repoRoot === seededRepo);
  check('/autocommit groups sessions into projects',
    (seededProject?.sessions ?? []).length === 2,
    JSON.stringify(wallProjects.map((project) => [project.label, project.sessions.length])));
  check('a project card counts its chains',
    seededProject?.chainCount === 3 && seededProject?.activeCount >= 0,
    JSON.stringify(seededProject?.chainCount ?? null));
  // Discovery is what keeps a fresh store from being an empty panel: the journal
  // only knows sessions that already committed.
  const wallSource = await readFile(new URL('../index.js', import.meta.url), 'utf8');
  check('the wall also lists sessions with no journal entry',
    wallSource.includes('for (const candidate of active) {')
    && wallSource.includes('projects: projects.slice(0, 40)'),
    'discovery wired');

  check('/autocommit refuses to postpone an unknown session',
    snoozeUnknown.status === 200 && snoozeUnknown.json?.ok === false
    && snoozeUnknown.json?.code === 'error.input.unknown',
    JSON.stringify(snoozeUnknown.json ?? null));

  check('a disabled pass touches nothing',
    offPass.status === 200
      && offPass.json?.applied === false
      && offRows.every((row) => row.action === 'skip' || row.action === 'error'),
    JSON.stringify(offRows.map((row) => `${row.action}:${row.reason}`)));

  // ── the one step that deletes ────────────────────────────────────────────
  // Packing replaces a session directory with a tarball kept *inside the store*.
  // A redirected store is removed by whoever made it, so allowing the pack there
  // would delete sessions with nothing left to restore from. The wiring lives in
  // index.js rather than a library, so it is pinned by reading the source — the
  // order of the two lines is the whole point and a behavioural test would need
  // a store that is both redirected and packable.
  const ladderSource = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  check('the ladder only packs into a store it owns',
    ladderSource.includes('isDurableStore(root, resolveDshHome())')
      && ladderSource.includes("code: 'STORE_NOT_DURABLE'"),
    ladderSource.includes('isDurableStore') ? 'guard present' : 'guard missing');
  check('the archive is recorded before the directory is deleted',
    ladderSource.indexOf('await writeRetention(root, next);') < ladderSource.indexOf('await fs.rm(entry.dir'),
    `${ladderSource.indexOf('await writeRetention(root, next);')} < ${ladderSource.indexOf('await fs.rm(entry.dir')}`);

  /**
   * The run record has to say what the pack actually cost.
   *
   * A session log is already zstd frames, so gzipping it saves about 3% — quoting
   * only `freedBytes` would read as reclaiming the whole directory. The panel and
   * the journal therefore report the net figure, and this gate keeps the two
   * counters from drifting apart (a subtraction is easy to "clean up" by accident).
   */
  const netSource = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  check('the ladder reports the net bytes, not the gross',
    netSource.includes('summary.netFreedBytes = freedBytes - packedBytes;') &&
      netSource.includes('netFreedBytes: freedBytes - packedBytes') &&
      netSource.includes('packedBytes += packed.bytes') &&
      netSource.includes('let packedBytes = 0;'),
    `summary=${netSource.includes('summary.netFreedBytes = freedBytes - packedBytes;')} record=${netSource.includes('netFreedBytes: freedBytes - packedBytes')} acc=${netSource.includes('packedBytes += packed.bytes')}`);

  const tool = registered.tools.find((entry) => entry.name === 'working_memory');
  const toolStatus = await tool.execute({ action: 'status' });
  check('tool status works', toolStatus?.ok === true && toolStatus.counts.archived > 0, `archived=${toolStatus?.counts?.archived}`);
  const toolSessions = await tool.execute({ action: 'sessions' });
  check('tool sessions works', toolSessions?.ok === true && toolSessions.sessions.length > 0, `${toolSessions?.sessions?.length} rows`);
  const toolBad = await tool.execute({ action: 'nope' });
  check('tool rejects an unknown action', toolBad?.ok === false, toolBad?.code);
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
  const toolRules = await tool.execute({ action: 'rules', rule: { action: 'list' } });
  // A registered tool is billed on every request, so the governance payload has to be
  // one nested object rather than nine flat fields. Pin the shape, not just a count:
  // flattening `rule` back out would silently re-add ~460 tokens to every turn.
  const workingProps = Object.keys(tool.parameters?.properties ?? {});
  check('governance travels as one nested object',
    workingProps.includes('rule') && !workingProps.some((key) => ['rulesAction', 'strength', 'condition', 'resolution', 'key'].includes(key)),
    workingProps.join(','));
  // Registered tools are billed every turn, so the ceiling is on the serialized
  // signature, not just on the property count: adding a field with a paragraph of
  // description costs far more than adding a boolean.
  const signatureChars = JSON.stringify(tool.parameters ?? {}).length;
  check('the tool signature stays small', workingProps.length <= 22 && signatureChars <= 5100,
    `${workingProps.length} properties, ${signatureChars} chars`);
  check('the tool lists the same rules the route added',
    toolRules?.ok === true && (toolRules?.rules ?? []).some((rule) => rule.id === addedId),
    `${toolRules?.rules?.length} rules via tool`);

  const contextViaTool = await tool.execute({ action: 'rules', rule: { action: 'context' } });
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
  // `foldInto: false` because write-time folding is exactly what would otherwise
  // prevent these two from existing: an identical skill now lands *inside* its
  // established home instead of beside it (see `writeSkill`). This fixture needs
  // two entries on disk so the tidy-up switch has something to merge.
  await writeSkill(storeRoot, { ...twinSkill, slug: 'zstd-frame-walker-a' }, { foldInto: false });
  await writeSkill(storeRoot, { ...twinSkill, slug: 'zstd-frame-walker-b' }, { foldInto: false });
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

  // ── write-time folding: a duplicate never becomes a second entry ─────────
  // The catalog tax is paid per skill per turn, so preventing a near-duplicate is
  // worth more than merging it later: a merge needs someone to notice.
  const beforeFold = (await call('GET', '/api/dsh-archived-digest/skills')).json?.skills?.length ?? 0;
  const folded = await writeSkill(storeRoot, {
    name: 'walk the zstd frames again',
    description: 'Walk the frames of a zstd session log without decoding them all.',
    whenToUse: 'The log is large and only the tail matters.',
    steps: ['Read the magic bytes', 'Skip the frame header', 'Stop at the tail frame'],
    pitfalls: ['Assuming one frame per file'],
  }, { sessionId: 'session-fold-probe' });
  const afterFold = (await call('GET', '/api/dsh-archived-digest/skills')).json?.skills?.length ?? 0;
  check('a near-duplicate skill folds into its existing home instead of adding an entry',
    afterFold === beforeFold && typeof folded?.foldedFrom === 'string' && folded.slug !== folded.foldedFrom,
    `${beforeFold} → ${afterFold}, folded ${folded?.foldedFrom} into ${folded?.slug}`);
  // Opting out has to work too, or a caller can never deliberately add a sibling.
  const unfolde = await writeSkill(storeRoot, {
    name: 'walk the zstd frames deliberately separate',
    description: 'Walk the frames of a zstd session log without decoding them all.',
    whenToUse: 'The log is large and only the tail matters.',
    steps: ['Read the magic bytes', 'Skip the frame header', 'Stop at the tail frame'],
    pitfalls: ['Assuming one frame per file'],
  }, { sessionId: 'session-fold-probe', foldInto: false });
  const afterOptOut = (await call('GET', '/api/dsh-archived-digest/skills')).json?.skills?.length ?? 0;
  check('folding can be opted out of explicitly',
    afterOptOut === afterFold + 1 && unfolde?.foldedFrom === null,
    `${afterFold} → ${afterOptOut}`);

  // Scheduling policy is a pure function, so the queue arithmetic is testable
  // without waiting half an hour for a timer.
  const calm = planSchedule({ pending: 3, livePending: 1, autoMaxPerRun: 3, liveMaxPerRun: 2 });
  check('a short queue keeps the configured batch',
    calm.drain === false && calm.archive === 3 && calm.live === 2 && calm.again === false,
    JSON.stringify(calm));

  const backlog = planSchedule({ pending: 100, livePending: 175, autoMaxPerRun: 3, liveMaxPerRun: 2 });
  check('a long queue widens the batch and keeps pulling',
    backlog.drain === true && backlog.archive === 8 && backlog.live === 8 && backlog.again === true,
    JSON.stringify(backlog));

  const almost = planSchedule({ pending: 30, livePending: 0, autoMaxPerRun: 3, liveMaxPerRun: 2 });
  check('a queue narrow enough to finish tonight stops pulling',
    almost.archive === 8 && almost.again === false,
    JSON.stringify(almost));

  const threshold = planSchedule({ pending: DRAIN_MIN_BACKLOG, livePending: 0 });
  check('the drain threshold is the one the constant promises',
    threshold.drain === true && planSchedule({ pending: DRAIN_MIN_BACKLOG - 1, livePending: 0 }).drain === false,
    `${DRAIN_MIN_BACKLOG}`);

  check('the configured batch is never shrunk to drain faster',
    planSchedule({ pending: 40, livePending: 0, autoMaxPerRun: 20, liveMaxPerRun: 20 }).archive === 20,
    '20 stays 20');

  // A timer is the one thing this harness cannot fast-forward, so the wiring
  // between the policy and the interval is pinned in the source instead: the
  // gate has to look at the backlog before it decides to wait.
  const hostSource = await readFile(new URL('../index.js', import.meta.url), 'utf8');
  const gateIndex = hostSource.indexOf('if (!backlogPlan.drain');
  const gateLine = gateIndex < 0 ? '' : hostSource.slice(gateIndex, gateIndex + 120).split(String.fromCharCode(10))[0];
  check('the wait is skipped while there is a backlog',
    gateLine.includes('drain'), gateLine.slice(0, 80));

  check('a finished batch that still has work re-arms the timer immediately',
    hostSource.includes('if (backlogPlan.again) lastRunAt = 0;'), 'lastRunAt = 0');

  // ── the distiller routes like the composer ──────────────────────────────
  // The dialog lists models from sessionController.modelCatalog(). The distiller
  // used to walk llm.listProviders() instead and take only each provider's FIRST
  // model, capped at four providers: on this machine that meant two dead
  // providers, one rate-limited, and a 400 from the fourth, while usable models
  // sat one row below in a list nobody consulted.
  const { modelCatalog, routeCandidates } = await import('../lib/llm.js');
  const composerCatalog = {
    default: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
    groups: [
      { id: 'deepseek-official', name: 'DeepSeek', models: [
        { id: 'deepseek-v4-flash', name: 'V4 Flash' },
        { id: 'deepseek-v4-pro', name: 'V4 Pro', reasoning: { efforts: [{ id: 'high' }] } },
      ] },
      { id: 'opencode-go', name: 'opencode', models: [{ id: 'deepseek-v4.1-flash', name: 'V4.1 Flash' }] },
    ],
    failures: [{ id: 'amd', name: 'AMD', message: 'no models advertised' }],
  };
  const composerCtx = { get: (name) => (name === 'sessionController' ? { modelCatalog: async () => composerCatalog } : null) };
  const streamLlm = { async *stream() { yield { type: 'finish', reason: 'stop' }; } };

  const readCatalog = await modelCatalog(composerCtx, streamLlm);
  check('the catalogue is the composer’s, not a second opinion',
    readCatalog.available === true && readCatalog.groups.length === 2
      && readCatalog.groups[1].models[0].id === 'deepseek-v4.1-flash',
    JSON.stringify(readCatalog.groups.map((group) => group.id)));
  check('a provider the host could not read is reported, not silently dropped',
    readCatalog.failures.length === 1 && readCatalog.failures[0].id === 'amd',
    JSON.stringify(readCatalog.failures));

  const allRoutes = await routeCandidates(streamLlm, { ctx: composerCtx });
  const routeKeys = allRoutes.map((route) => `${route.provider}|${route.model}`);
  check('every catalogue model becomes a route, in catalogue order',
    routeKeys.join(',') === 'deepseek-official|deepseek-v4-flash,deepseek-official|deepseek-v4-pro,opencode-go|deepseek-v4.1-flash',
    routeKeys.join(','));
  check('a provider with several models is not reduced to its first',
    allRoutes.filter((route) => route.provider === 'deepseek-official').length === 2,
    String(allRoutes.filter((route) => route.provider === 'deepseek-official').length));

  const pinned = await routeCandidates(streamLlm, { ctx: composerCtx, provider: 'opencode-go', model: 'deepseek-v4.1-flash' });
  check('a pinned model leads the chain', pinned[0]?.provider === 'opencode-go', JSON.stringify(pinned[0]));
  const forgot = await routeCandidates(streamLlm, { ctx: composerCtx, provider: 'elsewhere', model: 'mystery-1' });
  check('a pinned model the catalogue never heard of is still tried first',
    forgot[0]?.provider === 'elsewhere' && forgot[0]?.model === 'mystery-1', JSON.stringify(forgot[0]));

  const plainLlm = {
    listProviders: () => [{ id: 'a' }, { id: 'b' }],
    listModels: async (id) => (id === 'a'
      ? [{ id: 'a-1' }, { id: 'a-2' }]
      : [{ id: 'b-1' }]),
    async *stream() { yield { type: 'finish', reason: 'stop' }; },
  };
  const fallbackRoutes = await routeCandidates(plainLlm, { ctx: { get: () => null } });
  check('without a composer the llm service still yields every model',
    fallbackRoutes.map((route) => `${route.provider}|${route.model}`).join(',') === 'a|a-1,a|a-2,b|b-1',
    fallbackRoutes.map((route) => `${route.provider}|${route.model}`).join(','));

  const failed = results.filter((entry) => !entry.ok);
  if (failed.length === 0) {
    console.log(`\nall ${results.length} checks passed`);
  } else {
    console.log(`\n${failed.length} of ${results.length} checks FAILED:`);
    for (const entry of failed) console.log(`  - ${entry.name}`);
  }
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

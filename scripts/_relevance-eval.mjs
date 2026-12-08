/**
 * Which relevance formula returns "about the same thing" and not "shares
 * common Chinese characters"?
 *
 * V0 = max(coverage, similarity)            — what the code does today
 * V1 = coverage only                        — asymmetric, query-unit share
 * V2 = max(coverage, similarity minus CJK function characters)
 *
 * Junk queries are real prompts from this session whose answers are NOT in the
 * ledger; a good formula returns none of them. Positive queries are real
 * questions whose answers ARE in the ledger; the top-3 must contain the marker.
 */
import { readFacts } from '../lib/facts.js';
import { coverage, similarity } from '../lib/relevance.js';

const storeRoot = 'C:/Users/TGL/.dsh/archived-digest';
const ledger = await readFacts(storeRoot);
const live = ledger.facts.filter((f) => !f.validUntil);
console.log(`live facts: ${live.length}`);

// ── V2: CJK function characters carry no topical signal ────────────────────
const CJK_STOP = new Set([...'的了在是我你他她它们这那有和与及或也就都而但很更最不没要会能可将把被让使对于为以从到向里上下中间个次些每各其所因为所以如果虽然已经还可才再又还只把被给对']);
const CJK_RUN = /[\u3400-\u9fff]+/g;
function cjkContent(text) {
  const out = new Set();
  for (const run of String(text).match(CJK_RUN) ?? []) {
    for (const ch of run) if (!CJK_STOP.has(ch)) out.add(ch);
  }
  return out;
}
function dice(a, b) {
  if (a.size === 0 && b.size === 0) return 0;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}
const LATIN_WORD = /[a-z0-9_][a-z0-9_.\-/]*/g;
function latinOf(text) {
  const out = new Set();
  for (const w of String(text).toLowerCase().match(LATIN_WORD) ?? []) if (w.length >= 2) out.add(w);
  return out;
}
function similarity2(a, b) {
  const la = latinOf(a); const lb = latinOf(b);
  const ca = cjkContent(a); const cb = cjkContent(b);
  let w = 0; let weight = 0;
  if (la.size || lb.size) { w += dice(la, lb) * 1.4; weight += 1.4; }
  if (ca.size || cb.size) { w += dice(ca, cb); weight += 1; }
  return weight === 0 ? 0 : w / weight;
}

const V0 = (q, t) => Math.max(coverage(q, t), similarity(q, t));
const V1 = (q, t) => Math.max(coverage(q, t), similarity(q, t));
const V2 = (q, t) => coverage(q, t);

const junk = [
  '工作记忆的记忆召回功能有严重bug，在我使用的会话中，我查看其召唤记忆。得出结论：其召唤的记忆属于正确的废话，与本会话正在进行的东西基本无关。',
  '我发现了它记忆插入的bug，其无论会话怎样，都会插入这个片段',
  '这说明该工作记忆的记忆部分就是错误的',
  '工作记忆的记忆召回功能有严重bug',
];

const positives = [
  { q: 'zstd 多帧解码 校验', marker: 'zstd' },
  { q: '门禁脚本', marker: '门禁' },
  { q: '技能合并阈值', marker: '合并' },
  { q: '路由重试 退避', marker: '重试' },
  { q: '常驻规范 压缩后重锚', marker: '重锚' },
  { q: '自动提交 静默时段', marker: '静默' },
];

function topN(fn, q, n = 5) {
  return live.map((f) => ({ f, r: fn(q, f.text) })).filter((x) => x.r >= 0.5)
    .sort((a, b) => b.r - a.r).slice(0, n);
}

console.log('\n── junk queries: hits above 0.5 (want 0) ──');
for (const q of junk) {
  const row = [V0, V1, V2].map((fn) => topN(fn, q, 99).length);
  console.log(`V0=${row[0]} V1=${row[1]} V2=${row[2]}  ${q.slice(0, 28)}…`);
}

console.log('\n── positive queries: is the marker in the top 3? ──');
for (const { q, marker } of positives) {
  const out = [];
  for (const [name, fn] of [['V0', V0], ['V1', V1], ['V2', V2]]) {
    const hits = topN(fn, q, 3);
    const rank = hits.findIndex((x) => String(x.f.text).includes(marker));
    out.push(`${name}:${hits.length ? (rank >= 0 ? `rank ${rank + 1}` : 'not in top3') : 'none'}`);
  }
  console.log(`${out.join('  ')}   ${q}`);
}

console.log('\n── what V0 keeps for the worst junk query, and its components ──');
const worst = junk[0];
for (const { f, r } of topN(V0, worst, 5)) {
  console.log(`v0=${r.toFixed(2)} cov=${coverage(worst, f.text).toFixed(3)} sim=${similarity(worst, f.text).toFixed(3)} sim2=${similarity2(worst, f.text).toFixed(3)} | ${String(f.text).slice(0, 44)}`);
}
process.exit(0);

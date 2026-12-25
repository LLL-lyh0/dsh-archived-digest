/**
 * Re-runnable measurement for the standing-rules layer.
 *
 * The design decisions in lib/standing.js are claims about this machine's own
 * data: how big the block gets, how many rules are duplicates, how much of what
 * the user says is never captured. Claims rot. This script re-derives them.
 *
 * Read-only: it opens the store, the rules ledger and a handful of recent
 * session logs, and prints numbers. It never writes.
 *
 *   node scripts/standing-metrics.mjs
 *   node scripts/standing-metrics.mjs --sessions 30 --chars 700
 */

import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { readRules } from '../lib/rules-store.js';
import { similarity } from '../lib/facts.js';
import {
  STANDING_DEDUPE,
  STANDING_MAX_CHARS,
  STANDING_REANCHOR_HEADER,
  STANDING_HEADER,
  composeStanding,
  normalizeConstraint,
} from '../lib/standing.js';
import { findLogFile, parseEvents, readSessionLogText, stripInjectedText } from '../lib/session-log.js';
import { listLiveSessions, sessionUsageMeta } from '../lib/inventory.js';

const argOf = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  if (at === -1) return fallback;
  const value = Number(process.argv[at + 1]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

const SESSIONS = argOf('sessions', 20);
const BUDGET = argOf('chars', STANDING_MAX_CHARS);
const HOME = process.env.DSH_HOME || join(process.env.USERPROFILE || '', '.dsh');
const STORE = process.env.DSH_ARCHIVED_DIGEST_METRICS_ROOT || join(HOME, 'archived-digest');

/** Rough token count: CJK is about one token per character, latin about 1/4. */
function tokensOf(text) {
  let cjk = 0;
  let other = 0;
  for (const ch of String(text ?? '')) {
    if (/[\u3040-\u30ff\u3400-\u9fff\uff00-\uffef]/.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.round(cjk + other / 4);
}

const pct = (part, whole) => (whole === 0 ? '0%' : `${Math.round((part / whole) * 100)}%`);
const days = (ms) => Math.round(ms / 86_400_000);

function section(title) {
  process.stdout.write(`\n== ${title} ==\n`);
}

function line(label, value) {
  process.stdout.write(`${label.padEnd(30)} ${value}\n`);
}

/*
 * A rule is "stale" when nothing has touched it for 90+ days: the user may have
 * changed how they want to work since. We report it, we do not retire it —
 * silence is not evidence of abandonment.
 */
const STALE_DAYS = 90;

async function ledger() {
  const store = await readRules(STORE);
  // activeRules() compiles the prompt text; the ledger is store.rules.
  const rules = (store.rules ?? []).filter((rule) => rule.status !== 'withdrawn');
  section('台账');
  line('rules', String(rules.length));
  const byStrength = new Map();
  const byAuthority = new Map();
  for (const rule of rules) {
    byStrength.set(rule.strength, (byStrength.get(rule.strength) ?? 0) + 1);
    byAuthority.set(rule.authority, (byAuthority.get(rule.authority) ?? 0) + 1);
  }
  line('strength', [...byStrength].map(([k, v]) => `${k} ${v}`).join(' · ') || '(空)');
  line('authority', [...byAuthority].map(([k, v]) => `${k} ${v}`).join(' · ') || '(空)');
  const ages = rules
    .map((rule) => Date.now() - Date.parse(rule.updatedAt ?? rule.createdAt ?? ''))
    .filter((age) => Number.isFinite(age) && age >= 0);
  if (ages.length > 0) {
    ages.sort((a, b) => a - b);
    const stale = ages.filter((age) => age > STALE_DAYS * 86_400_000).length;
    line('age p50 / max', `${days(ages[Math.floor(ages.length / 2)])}d / ${days(ages[ages.length - 1])}d`);
    line(`stale (> ${STALE_DAYS}d)`, `${stale} (${pct(stale, ages.length)})`);
  }
  return rules;
}

async function budget() {
  const store = await readRules(STORE);
  const block = composeStanding(store, { maxChars: BUDGET });
  section('注入预算');
  line('block chars', `${block.text.length} / ${BUDGET} (${pct(block.text.length, BUDGET)})`);
  line('hard / soft', `${block.hard} / ${block.soft}`);
  line('shown / dropped', `${block.shown} / ${block.dropped}`);
  const header = block.text.startsWith(STANDING_REANCHOR_HEADER) ? 're-anchor' : 'standing';
  line('header', header === 're-anchor' ? '压缩前原文（重锚）' : STANDING_HEADER);
  const tokens = tokensOf(block.text);
  line('tokens per turn', `${tokens} ≈ ${(tokens * 200).toLocaleString('en-US')} / 200 轮`);
  /*
   * The interesting number is not the cost, it is the cost per fact the model
   * actually keeps: a 700-character block that holds two rules is expensive,
   * the same block holding ten is cheap. Report both sides.
   */
  const perRule = block.shown > 0 ? Math.round(BUDGET / block.shown) : 0;
  line('budget per shown rule', block.shown > 0 ? `${perRule} chars` : '(没有规则)');
  return block;
}

function dedupeSensitivity(rules) {
  section('去重阈值敏感度');
  const actions = rules.map((rule) => String(rule.action ?? ''));
  const thresholds = [0.4, 0.5, 0.6, 0.7, 0.8];
  for (const threshold of thresholds) {
    let pairs = 0;
    for (let i = 0; i < actions.length; i += 1) {
      for (let k = i + 1; k < actions.length; k += 1) {
        if (similarity(actions[i], actions[k]) >= threshold) pairs += 1;
      }
    }
    const mark = threshold === STANDING_DEDUPE ? '  <- 当前' : '';
    line(threshold.toFixed(2), `${pairs} 对${mark}`);
  }
  /*
   * A threshold that merges nothing is not conservative, it is inert: every
   * paraphrase of the same instruction becomes a new row that eats the budget.
   */
  const atCurrent = actions.filter((action, i) => actions.slice(0, i).some((prior) => similarity(prior, action) >= STANDING_DEDUPE)).length;
  line('在当前阈值下会被判重', `${atCurrent} / ${actions.length} (${pct(atCurrent, actions.length)})`);
  return atCurrent;
}

/**
 * Two buckets, because they are not the same thing.
 *
 * A task request ("关于3维视图展示，应该使用类似词云的形式") contains an 应该 but
 * describes a deliverable, not a way of working; turning it into a rule would
 * pin a one-off request forever. A standing rule announces its own scope —
 * 每次 / 一律 / 以后 / 始终 — and that is the bucket worth measuring.
 */
const IMPERATIVE = /(不要|别|不准|禁止|必须|一定要|务必|只能|应该|记得|每次|一律|统一|先.{0,12}再|do not|don't|never|always|must|make sure)/i;
const STANDING_MARK = /(每次|一律|以后|今后|始终|永远|总是|from now on|always|never|in general|by default)/i;

function userMessagesOf(text, limit = 40) {
  const events = parseEvents(text);
  const out = [];
  for (const event of events) {
    if (event?.type !== 'user/message') continue;
    // Injected turns arrive as user/message too: system reminders, skill
    // catalogues, our own recall blocks. Counting them as "things the user
    // said" is how the first run reported 33% of messages as rules.
    const kind = String(event?.data?.source?.kind ?? '');
    if (kind.startsWith('plugin:') || kind === 'compact-checkpoint') continue;
    const parts = event?.data?.content ?? event?.data?.message?.content ?? [];
    const body = Array.isArray(parts)
      ? parts.filter((part) => part?.type === 'text').map((part) => String(part.text ?? '')).join('\n')
      : '';
    const trimmed = stripInjectedText(body).trim();
    if (trimmed.length < 8) continue;
    if (/^Background subagent /m.test(trimmed)) continue;
    out.push(trimmed);
    if (out.length >= limit) break;
  }
  return out;
}

async function coverage(rules) {
  section('提炼漏掉多少（最近的会话里）');
  const meta = sessionUsageMeta();
  const live = listLiveSessions({ sessions: [], meta }).sessions ?? [];
  const recent = live
    .slice()
    .sort((a, b) => (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0))
    .slice(0, SESSIONS);
  const known = rules.map((rule) => String(rule.action ?? ''));
  let messages = 0;
  let imperative = 0;
  let strong = 0;
  let strongCovered = 0;
  let covered = 0;
  const samples = [];
  const strongSamples = [];
  for (const session of recent) {
    const log = findLogFile(session.dir);
    if (log === null) continue;
    let text = '';
    try {
      text = readSessionLogText(log);
    } catch {
      continue;
    }
    for (const message of userMessagesOf(text)) {
      messages += 1;
      if (!IMPERATIVE.test(message)) continue;
      imperative += 1;
      const hit = known.some((action) => similarity(action, message) >= 0.35);
      if (hit) covered += 1;
      else if (samples.length < 5) samples.push(message.replace(/\s+/g, ' ').slice(0, 90));
      // A standing rule is a sentence, not a pasted report: require the marker
      // near the start and a message short enough to be one instruction.
      const short = message.length <= 400 && STANDING_MARK.test(message.slice(0, 200));
      if (!short) continue;
      strong += 1;
      if (hit) strongCovered += 1;
      else if (strongSamples.length < 5) strongSamples.push(message.replace(/\s+/g, ' ').slice(0, 90));
    }
  }
  line('扫到的会话 / 用户消息', `${recent.length} / ${messages}`);
  line('带祈使语气的消息', `${imperative} (${pct(imperative, messages)})  <- 上界，混了任务请求`);
  line('自称长期有效的', `${strong} (${pct(strong, messages)})  <- 下界，只看这行`);
  line('下界里已进台账的', `${strongCovered} / ${strong} (${pct(strongCovered, strong)})`);
  line('上界里已进台账的', `${covered} / ${imperative} (${pct(covered, imperative)})`);
  /*
   * This is a floor, not a promise: a blunt regex will catch "不要动这个文件"
   * (a one-off) as often as "不要用 sed 改文件" (a standing rule). The number
   * matters as a trend — it should move as distillation gets better, and no
   * reading of it should be used to auto-create rules.
   */
  if (strongSamples.length > 0) {
    process.stdout.write('自称长期有效、却不在台账里的例子：\n');
    for (const sample of strongSamples) process.stdout.write(`  - ${sample}\n`);
  }
}

async function main() {
  process.stdout.write(`store: ${STORE}\n`);
  process.stdout.write(`budget: ${BUDGET} chars · sessions sampled: ${SESSIONS}\n`);
  if (!(() => {
    try {
      statSync(STORE).isDirectory();
      return true;
    } catch {
      return false;
    }
  })()) {
    process.stdout.write('\n(store 不存在，先让插件跑一次)\n');
    return;
  }
  const rules = await ledger();
  const block = await budget();
  dedupeSensitivity(rules);
  await coverage(rules);
  section('结论线索');
  if (rules.length === 0) {
    process.stdout.write('台账是空的：约束只能来自提炼。等一轮提炼跑完再看，或手动在规则中心写一条。\n');
  } else if (block.dropped > 0) {
    process.stdout.write(`有 ${block.dropped} 条规则没进预算：要么合并同义条目，要么提高 standingMaxChars（会加钱）。\n`);
  } else if (block.shown < 3) {
    process.stdout.write('规则少于 3 条：常驻层现在更像一个占位符，等提炼积累。\n');
  } else {
    process.stdout.write('常驻层在预算内、条目够用。要验证「压缩后还在」，看 standing-test 的重锚用例。\n');
  }
}

await main();

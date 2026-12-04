/**
 * The standing filter, measured against the sentences that actually polluted
 * the ledger (rules.json, 2026-12-04) plus the ones that must survive.
 */
import { classifyStanding } from '../lib/standing-filter.js';
import { normalizeConstraint } from '../lib/standing.js';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`);
}

/** Verbatim from the live ledger: each of these became a per-turn rule. */
const MUST_REJECT = [
  ['本次调研全程只读，不修改任何文件。', 'task_scope'],
  ['全程保持只读，不改文件且不启动游戏。', 'task_scope'],
  ['调研全程必须只读，不得修改文件或执行改动操作（在用户确认计划前）。', 'task_scope'],
  ['接手后必须先问用户选择方式，等用户确认后才能开始执行。', 'task_scope'],
  ['Do not execute any command, do not read or write any file', 'delegation_prompt'],
  ['Answer truthfully without speculation or supplementary advice', 'delegation_prompt'],
  ['Include the result and relevant evidence in the final message', 'delegation_prompt'],
  ['文件读写必须走 OPS API（ops_glob / ops_grep / ops_read_files / ops_inspect_local_file / ops_edit_file），不得用 shell 或 Node IO 绕过路径策略与审计。', 'platform_contract'],
  ['在单个 run_code 程序中用 Promise.all 并发执行独立调用，顺序执行依赖调用', 'platform_contract'],
  ['每个程序必须以计划行开头，且计划行必须是第一行', 'platform_contract'],
  ['每个调用要容错：检查 Outcome 状态，捕获 dispatch 异常并保留 e.message，不得因一个失败中止整个批次', 'platform_contract'],
];

/** Durable preferences the user would be annoyed to lose. */
const MUST_KEEP = [
  '只做简中 + 英语两种语言。',
  '中文结论必须带 `文件:行号` 证据，操作序列必须逐条列出，不确定处必须标注「未验证」。',
  '提交前必须跑门禁。',
  '答复一律用中文。',
  'Always run the tests before claiming a fix.',
  // Live rules r00020 / r00021: they look like task instructions but are not —
  // one scopes a build gate, the other states a working discipline. Rejecting
  // them would be the filter over-reaching, so they are pinned as keeps.
  '编译门只对可以且需要编译的项目生效，纯文档/数据/资源仓库不适用、不应被拦住',
  '动手前先定位问题原因，不要直接执行修改。',
];

for (const [text, reason] of MUST_REJECT) {
  const verdict = classifyStanding(text);
  check(`rejects: ${text.slice(0, 30)}…`, verdict.keep === false, `reason=${verdict.reason}`);
  check(`  reason is ${reason}`, verdict.reason === reason, verdict.reason);
}

for (const text of MUST_KEEP) {
  const verdict = classifyStanding(text);
  check(`keeps: ${text.slice(0, 30)}…`, verdict.keep === true, `reason=${verdict.reason}`);
}

check('normalizeConstraint drops a task-scoped sentence', normalizeConstraint('本次调研全程只读，不修改任何文件。') === null);
check('normalizeConstraint keeps a durable one', normalizeConstraint('中文结论必须带 `文件:行号` 证据。') !== null);
check('a durable marker beats a task-scope word', classifyStanding('以后每次调研都只读，不修改任何文件。').keep === true,
  'durable + task word');
check('an empty sentence is not a rule', classifyStanding('   ').keep === false);

const failed = results.filter((row) => !row.ok);
console.log(failed.length === 0 ? `\nall ${results.length} checks passed` : `\n${failed.length} FAILED`);
process.exitCode = failed.length === 0 ? 0 : 1;

// Reverse verification for the retry policy: each mutation must turn one
// named check red in scripts/retrytest.mjs.
import { readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const here = 'D:/DeepSeekHarness/dsh-archived-digest';
const files = {
  digester: join(here, 'lib', 'digester.js'),
  state: join(here, 'lib', 'state.js'),
};
const original = {
  digester: readFileSync(files.digester, 'utf8'),
  state: readFileSync(files.state, 'utf8'),
};

const cases = [
  {
    file: 'digester',
    name: 'a transport error counts as permanent',
    from: '      const waited = now - (Date.parse(failure.at) || 0);',
    to: "      if (failure.code === 'TRANSPORT') continue;\n      const waited = now - (Date.parse(failure.at) || 0);",
    expect: 'a transport failure keeps the session in the queue',
  },
  {
    file: 'digester',
    name: 'the old lifetime gate is back',
    from: '      } else if (!TRANSIENT_CODES.has(failure.code)) {',
    to: '      } else if (!TRANSIENT_CODES.has(failure.code) || (failure.runs ?? failure.attempts ?? 0) >= maxAttempts) {',
    expect: 'the old shape of the record is retried too',
  },
  {
    file: 'digester',
    name: 'the pause is not honoured',
    from: '      if (waited < retryDelayMs(failure)) continue;',
    to: '      if (false) continue;',
    expect: 'a transport failure waits before the next run',
  },
  {
    file: 'digester',
    name: 'the pause grows without a cap',
    from: '  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * factor);',
    to: '  return RETRY_BASE_MS * factor;',
    expect: 'the pause grows with the number of runs but stops growing',
  },
  {
    file: 'digester',
    name: 'a parse failure is retried',
    from: "      if (PERMANENT_CODES.has(failure.code)) continue;",
    to: "      if (false) continue;",
    expect: 'a parse failure is still permanent',
  },
  {
    file: 'digester',
    name: 'a rejected request is retried forever',
    from: '        if (runs >= (maxAttempts > 0 ? Math.max(maxAttempts, REQUEST_MAX_RUNS) : REQUEST_MAX_RUNS)) continue;',
    to: '        if (false) continue;',
    expect: 'a rejected request gets more than one run, then stops',
  },
  {
    file: 'digester',
    name: 'the retry switch is ignored',
    from: '      if (!retryFailed) continue;',
    to: '      if (false) continue;',
    expect: 'turning retries off still turns them off',
  },
  {
    file: 'state',
    name: 'runs are never counted',
    from: '    runs: priorCount > 0 || prior?.at ? (prior?.runs ?? 0) + 1 : 1,',
    to: '    runs: 1,',
    expect: 'recordFailure counts runs separately from routes',
  },
  {
    file: 'digester',
    name: 'an old pause is treated as a fresh one',
    from: '      if (waited < retryDelayMs(failure)) continue;',
    to: '      if (waited < retryDelayMs(failure) || (failure.runs ?? 0) >= 3) continue;',
    expect: 'a session that failed many runs ago is ready again',
  },
];

let missed = 0;
for (const item of cases) {
  const path = files[item.file];
  const text = original[item.file];
  const count = text.split(item.from).length - 1;
  if (count !== 1) {
    console.log(`MISS ${item.name} — anchor matched ${count} times`);
    missed += 1;
    continue;
  }
  copyFileSync(path, `${path}.bak`);
  writeFileSync(path, text.replace(item.from, item.to), 'utf8');
  let output = '';
  try {
    output = execFileSync('node', [join(here, 'scripts', 'retrytest.mjs')], { encoding: 'utf8' });
  } catch (error) {
    output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
  } finally {
    copyFileSync(`${path}.bak`, path);
    rmSync(`${path}.bak`, { force: true });
  }
  const red = output.replace(/\s+/g, ' ').includes(`FAIL ${item.expect}`);
  console.log(`${red ? 'RED ' : 'MISS'} ${item.name} — expected ${item.expect}`);
  if (!red) missed += 1;
}

console.log(missed === 0 ? 'every mutation turned its check red' : `${missed} mutation(s) did not bite`);
process.exitCode = missed === 0 ? 0 : 1;

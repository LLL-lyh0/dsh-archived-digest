// Reverse verification for the routing fixes: each mutation must turn exactly
// one named check red in scripts/distilltest.mjs or scripts/routehealthtest.mjs.
//
// Background: every digest was failing with 400 MissingSessionID from the
// opencode gateway while two providers had no balance and a third was at
// capacity. The session id that gateway needs was never sent, and the fallback
// chain re-tried the broke routes first on every call.
import { readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const here = 'D:/DeepSeekHarness/dsh-archived-digest';
const files = {
  llm: join(here, 'lib', 'llm.js'),
  distill: join(here, 'lib', 'distill.js'),
  health: join(here, 'lib', 'route-health.js'),
  digester: join(here, 'lib', 'digester.js'),
};
const original = {
  llm: readFileSync(files.llm, 'utf8'),
  distill: readFileSync(files.distill, 'utf8'),
  health: readFileSync(files.health, 'utf8'),
  digester: readFileSync(files.digester, 'utf8'),
};

const cases = [
  {
    file: 'llm',
    name: 'the session id is dropped before the call',
    from: "  if (typeof sessionId === 'string' && sessionId !== '') options.sessionId = sessionId;",
    to: '  if (false) options.sessionId = sessionId;',
    script: 'distilltest.mjs',
    expect: 'the call carries the archived session id as routing identity',
  },
  {
    file: 'llm',
    name: 'an empty session id is still sent',
    from: "  if (typeof sessionId === 'string' && sessionId !== '') options.sessionId = sessionId;",
    to: '  options.sessionId = sessionId;',
    script: 'distilltest.mjs',
    expect: 'no session id means no empty header',
  },
  {
    file: 'distill',
    name: 'the digest forgets the routing identity',
    from: '    sessionId: typeof source?.sessionId === \'string\' ? source.sessionId : undefined,',
    to: '    sessionId: undefined,',
    script: 'distilltest.mjs',
    expect: 'distilling passes the source session id through',
  },
  {
    file: 'llm',
    name: 'the chain always starts at the top',
    from: '  for (const route of health.order(routes)) {',
    to: '  for (const route of routes) {',
    script: 'distilltest.mjs',
    expect: 'the chain starts with the route that last answered',
  },
  {
    file: 'health',
    name: 'a balance rejection is not recorded',
    from: '      if (CREDIT_CODES.has(key)) broke.set(provider, clock());',
    to: '      if (false) broke.set(provider, clock());',
    script: 'routehealthtest.mjs',
    expect: 'a balance rejection sends the route to the back',
  },
  {
    file: 'health',
    name: 'a 429 is treated like an ordinary rejection',
    from: "      else if (key === 'RATE_LIMIT') throttled.set(provider, clock());",
    to: '      else if (false) throttled.set(provider, clock());',
    script: 'routehealthtest.mjs',
    expect: 'a 429 parks the route only briefly',
  },
  {
    file: 'health',
    name: 'a success leaves the rejection in place',
    from: '      broke.delete(provider);',
    to: '      void provider;',
    script: 'routehealthtest.mjs',
    expect: 'a success clears a previous rejection',
  },
  {
    file: 'distill',
    name: 'a cut-off reply is filed as unparseable prose',
    from: "      code: truncated ? 'TRUNCATED_REPLY' : 'PARSE_FAILED',",
    to: "      code: 'PARSE_FAILED',",
    script: 'distilltest.mjs',
    expect: 'a truncated reply is retryable and a prose reply is not',
  },
  {
    file: 'digester',
    name: 'a cut-off reply is never retried',
    from: "  'TRUNCATED_REPLY'," + String.fromCharCode(10),
    to: '',
    script: 'retrytest.mjs',
    expect: 'a cut-off reply is retried, not retired',
  },
  {
    file: 'health',
    name: 'a 5xx is not remembered',
    from: "      else if (key === 'SERVER') ailing.set(provider, clock());",
    to: "      else if (false) ailing.set(provider, clock());",
    script: 'routehealthtest.mjs',
    expect: 'a 5xx parks the route for two minutes, not six hours',
  },
  {
    file: 'health',
    name: 'a parked 5xx does not reorder the chain',
    from: '        const ailingNow = pausedAt(ailing, provider, serverPauseMs) !== null ? 1 : 0;',
    to: '        const ailingNow = 0;',
    script: 'routehealthtest.mjs',
    expect: 'a 5xx parks the route for two minutes, not six hours',
  },
  {
    file: 'digester',
    name: 'a 502 is retired like a permanent failure',
    from: "  'TRUNCATED_REPLY',\n  'SERVER',",
    to: "  'TRUNCATED_REPLY',",
    script: 'retrytest.mjs',
    expect: 'a 502 from the provider is retried, not retired',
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
    output = execFileSync('node', [join(here, 'scripts', item.script)], { encoding: 'utf8' });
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

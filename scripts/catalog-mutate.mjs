#!/usr/bin/env node
/**
 * Reverse verification for the distiller's model catalogue and route order.
 *
 * Each mutation breaks one promise that `scripts/hosttest.mjs` makes about
 * `lib/llm.js`; a mutation that does not turn its check red means the check is
 * decoration. Every mutation is applied to the real file, verified, then
 * restored in `finally`.
 */
import { readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const TARGETS = {
  llm: 'lib/llm.js',
};

const MUTATIONS = [
  {
    name: 'the catalogue falls back to a second opinion',
    file: 'llm',
    from: "if (service && typeof service.modelCatalog === 'function') {",
    to: "if (false && service && typeof service.modelCatalog === 'function') {",
    expect: 'the catalogue is the composer’s, not a second opinion',
  },
  {
    name: 'a provider it could not read disappears',
    file: 'llm',
    from: 'for (const row of catalog?.failures ?? []) {',
    to: 'for (const row of []) {',
    expect: 'a provider the host could not read is reported, not silently dropped',
  },
  {
    name: 'one model per provider is enough',
    file: 'llm',
    from: [
      '      if (out.length >= limit) return out;',
      '      push(group.id, model.id, reasoningOf(model));',
    ].join('\n'),
    to: [
      '      if (out.length >= limit) return out;',
      '      push(group.id, model.id, reasoningOf(model));',
      '      break;',
    ].join('\n'),
    expect: 'a provider with several models is not reduced to its first',
  },
  {
    name: 'routes are deduplicated by provider',
    file: 'llm',
    from: "const key = providerId + '|' + String(model);",
    to: 'const key = providerId;',
    expect: 'a provider with several models is not reduced to its first',
  },
  {
    name: 'the route shortlist comes back',
    file: 'llm',
    from: 'export const DEFAULT_ROUTE_LIMIT = 24;',
    to: 'export const DEFAULT_ROUTE_LIMIT = 2;',
    expect: 'every catalogue model becomes a route, in catalogue order',
  },
  {
    name: 'a pinned model waits its turn',
    file: 'llm',
    from: "  if (want !== '') {",
    to: '  if (false) {',
    expect: 'a pinned model leads the chain',
  },
  {
    name: 'a pinned model the catalogue forgot is dropped',
    file: 'llm',
    from: '    const group = groups.find((entry) => entry.id === want);',
    to: [
      '    const group = groups.find((entry) => entry.id === want);',
      '    if (!group) return out;',
    ].join('\n'),
    expect: 'a pinned model the catalogue never heard of is still tried first',
  },
  {
    name: 'without a composer the llm service is not consulted',
    file: 'llm',
    from: "  if (groups.length > 0 || !llm || typeof llm.listProviders !== 'function') {",
    to: "  if (groups.length >= 0 || !llm || typeof llm.listProviders !== 'function') {",
    expect: 'without a composer the llm service still yields every model',
  },
];

const originals = new Map();
for (const [key, rel] of Object.entries(TARGETS)) originals.set(key, readFileSync(join(root, rel), 'utf8'));

let failed = 0;
for (const mutation of MUTATIONS) {
  const rel = TARGETS[mutation.file];
  const path = join(root, rel);
  const original = originals.get(mutation.file);
  const hits = original.split(mutation.from).length - 1;
  if (hits !== 1) {
    failed += 1;
    console.log(`MISS  ${mutation.name} — anchor matched ${hits} times in ${rel}`);
    continue;
  }
  const backup = `${path}.bak`;
  writeFileSync(backup, original, 'utf8');
  let output = '';
  try {
    writeFileSync(path, original.replace(mutation.from, mutation.to), 'utf8');
    try {
      output = execFileSync(process.execPath, ['scripts/hosttest.mjs'], { cwd: root, encoding: 'utf8' });
    } catch (error) {
      output = String(error.stdout ?? '') + String(error.stderr ?? '');
    }
  } finally {
    writeFileSync(path, original, 'utf8');
    if (existsSync(backup)) rmSync(backup);
  }
  const red = output.replace(/\s+/g, ' ').includes(`FAIL ${mutation.expect}`);
  if (red) {
    console.log(`ok    ${mutation.name} → ${mutation.expect}`);
  } else {
    failed += 1;
    console.log(`MISS  ${mutation.name} → expected ${mutation.expect} to fail`);
    const tail = output.split('\n').filter((line) => line.includes('FAIL')).slice(0, 4);
    for (const line of tail) console.log(`        ${line.trim()}`);
  }
}

// Belt and braces: nothing left mutated on disk.
for (const [key, rel] of Object.entries(TARGETS)) {
  const path = join(root, rel);
  if (readFileSync(path, 'utf8') !== originals.get(key)) {
    writeFileSync(path, originals.get(key), 'utf8');
    console.log(`restored ${rel}`);
  }
  if (existsSync(`${path}.bak`)) rmSync(`${path}.bak`);
}

console.log(failed === 0 ? '\nevery mutation turned its check red' : `\n${failed} mutation(s) failed to bite`);
process.exitCode = failed === 0 ? 0 : 1;

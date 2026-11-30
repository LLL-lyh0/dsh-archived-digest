/**
 * Retention ladder tests.
 *
 * The ladder is the only part of this plugin that changes DSH's own archived
 * list and removes directories, so its tests run entirely in a temporary
 * `DSH_HOME`: the real one holds 524 sessions and the author's conversations.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-test-'));
process.env.DSH_HOME = path.join(temp, 'dsh');
process.env.DSH_ARCHIVED_DIGEST_RETENTION = '';
fs.mkdirSync(path.join(temp, 'dsh', 'storages'), { recursive: true });

const retention = await import('../lib/retention.js');
const pack = await import('../lib/session-pack.js');
const inventory = await import('../lib/inventory.js');

const DAY = 86400000;
const NOW = Date.parse('2026-06-01T12:00:00Z');
const ago = (days) => NOW - days * DAY;

let passed = 0;
const failures = [];
async function check(name, body) {
  try {
    const detail = await body();
    passed += 1;
    console.log(`  ok   ${name}${detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(` FAIL  ${name} — ${String(error?.message ?? error).split('\n')[0]}`);
  }
}

const session = (id, extra = {}) => ({ sessionId: id, mtimeMs: ago(1), bytes: 1000, ...extra });
const plan = (sessions, journal = retention.emptyRetention(), policy = {}) =>
  retention.planRetention({ sessions, journal, now: NOW, policy });
const reasons = (result) => result.skipped.map((row) => `${row.sessionId}:${row.reason}`);
const ids = (rows) => rows.map((row) => row.sessionId);

console.log('policy');

await check('yesterday is nobody\'s business', () => {
  const out = plan([session('a', { mtimeMs: ago(1) })]);
  assert.equal(out.cold.length, 0);
  assert.equal(out.archive.length, 0);
  assert.ok(reasons(out).includes('a:in-use'));
  return 'in-use';
});

await check('four idle days only earn a label', () => {
  const out = plan([session('a', { mtimeMs: ago(4) })]);
  assert.deepEqual(ids(out.cold), ['a']);
  assert.deepEqual(ids(out.archive), []);
  return 'cold';
});

await check('eight idle days leave the active list', () => {
  const out = plan([session('a', { mtimeMs: ago(8) })]);
  assert.deepEqual(ids(out.archive), ['a']);
  assert.deepEqual(ids(out.cold), []);
  return 'archive';
});

await check('a pinned session is never touched', () => {
  const out = plan([session('a', { mtimeMs: ago(400), pinned: true })]);
  assert.equal(out.archive.length + out.cold.length + out.pack.length, 0);
  assert.ok(reasons(out).includes('a:pinned'));
  return 'pinned';
});

await check('a fresh prompt outranks an old mtime', () => {
  const out = plan([session('a', { mtimeMs: ago(40), meta: { lastPromptAt: ago(1) } })]);
  assert.equal(out.archive.length, 0);
  assert.ok(reasons(out).includes('a:in-use'), reasons(out).join(','));
  return 'picked the newest signal';
});

await check('a session written seconds ago is not judged', () => {
  const out = plan([session('a', { mtimeMs: NOW - 60 * 1000 })]);
  assert.equal(out.cold.length + out.archive.length, 0);
  assert.ok(reasons(out).includes('a:being-written'));
  return 'being-written';
});

await check('the newest of the three clocks wins', () => {
  const value = retention.lastUsedOf({ mtimeMs: 1000 }, { lastPromptAt: 2000, createdAt: 3000 });
  assert.equal(value, 3000);
  return value;
});

await check('an archived session becomes memory after three days', () => {
  const journal = { ...retention.emptyRetention(), archived: { a: { at: ago(4) } } };
  const out = plan([session('a', { mtimeMs: ago(30), archived: true })], journal);
  assert.deepEqual(ids(out.digest), ['a']);
  assert.deepEqual(ids(out.pack), []);
  return 'digest';
});

await check('an archived session waits its three days before digesting', () => {
  const journal = { ...retention.emptyRetention(), archived: { a: { at: ago(1) } } };
  const out = plan([session('a', { mtimeMs: ago(30), archived: true })], journal);
  assert.equal(out.digest.length, 0);
  assert.ok(reasons(out).includes('a:digest-waiting'));
  return 'digest-waiting';
});

await check('a digested session is packed only after a week of not being restored', () => {
  const journal = { ...retention.emptyRetention(), archived: { a: { at: ago(8) } } };
  const out = plan([session('a', { mtimeMs: ago(30), archived: true, digestedAt: 'then', bytes: 4096 })], journal);
  assert.deepEqual(ids(out.pack), ['a']);
  assert.equal(out.pack[0].bytes, 4096);
  return 'pack';
});

await check('a digested session packed too early waits', () => {
  const journal = { ...retention.emptyRetention(), archived: { a: { at: ago(2) } } };
  const out = plan([session('a', { mtimeMs: ago(30), archived: true, digestedAt: 'then' })], journal);
  assert.equal(out.pack.length, 0);
  assert.ok(reasons(out).includes('a:pack-waiting'));
  return 'pack-waiting';
});

await check('an undigested session is never packed', () => {
  const journal = { ...retention.emptyRetention(), archived: { a: { at: ago(90) } } };
  const out = plan([session('a', { mtimeMs: ago(100), archived: true, digestedAt: null })], journal);
  assert.equal(out.pack.length, 0);
  assert.deepEqual(ids(out.digest), ['a']);
  return 'digest came first';
});

await check('a packed session is off the ladder', () => {
  const journal = { ...retention.emptyRetention(), packed: { a: { at: 'x', file: 'f' } } };
  const out = plan([session('a', { mtimeMs: ago(400), archived: true, digestedAt: 'y' })], journal);
  assert.equal(out.archive.length + out.pack.length + out.digest.length, 0);
  assert.ok(reasons(out).includes('a:already-packed'));
  return 'already-packed';
});

await check('a cleaned session is off the ladder too', () => {
  const out = plan([session('a', { mtimeMs: ago(400), cleaned: true })]);
  assert.equal(out.archive.length, 0);
  assert.ok(reasons(out).includes('a:cleaned'));
  return 'cleaned';
});

await check('the plan does not touch the journal', () => {
  const journal = retention.emptyRetention();
  const frozen = JSON.stringify(journal);
  plan([session('a', { mtimeMs: ago(40) }), session('b', { mtimeMs: ago(4) })], journal);
  assert.equal(JSON.stringify(journal), frozen);
  return 'pure';
});

await check('only packing reclaims bytes', () => {
  const journal = { ...retention.emptyRetention(), archived: { a: { at: ago(9) }, b: { at: ago(9) } } };
  const out = plan([
    session('a', { mtimeMs: ago(20), archived: true, digestedAt: 'y', bytes: 2048 }),
    session('b', { mtimeMs: ago(600), bytes: 1024 }),
  ], journal);
  assert.equal(retention.reclaimableBytes(out), 2048);
  return 2048;
});

await check('the policy numbers come from the settings, not the constants', () => {
  const out = plan([session('a', { mtimeMs: ago(10) })], retention.emptyRetention(), { coldDays: 12, archiveDays: 30 });
  assert.equal(out.archive.length, 0);
  assert.equal(out.policy.coldDays, 12);
  return 'overridden';
});

console.log('journal');

await check('the journal round-trips through the store', async () => {
  const root = path.join(temp, 'store');
  const journal = { ...retention.emptyRetention(), cold: { a: { at: 'now' } } };
  await retention.writeRetention(root, journal);
  const back = await retention.readRetention(root);
  assert.deepEqual(back.cold, { a: { at: 'now' } });
  assert.ok(back.updatedAt !== null);
  return 'round trip';
});

await check('a broken journal degrades to empty instead of throwing', async () => {
  const root = path.join(temp, 'broken');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(retention.retentionFile(root), '{ not json');
  const back = await retention.readRetention(root);
  assert.deepEqual(back.cold, {});
  assert.equal(back.version, retention.RETENTION_VERSION);
  return 'empty';
});

console.log('packing');

await check('a directory round-trips byte for byte', () => {
  const dir = path.join(temp, 'session-x');
  fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.from([1, 2, 3, 4, 5]));
  fs.writeFileSync(path.join(dir, 'nested', 'note.txt'), 'hello');
  const file = path.join(temp, 'x.tar.gz');
  const packed = pack.packDir({ dir, prefix: 'session-x', outFile: file });
  assert.equal(packed.entries, 2);
  const target = path.join(temp, 'restored');
  const out = pack.unpackFile({ file, targetDir: target });
  assert.equal(out.ok, true);
  assert.deepEqual(fs.readFileSync(path.join(target, 'session-x', 'session.v4.jsonl.zstd')), Buffer.from([1, 2, 3, 4, 5]));
  assert.equal(fs.readFileSync(path.join(target, 'session-x', 'nested', 'note.txt'), 'utf8'), 'hello');
  return `${packed.entries} entries, ${packed.bytes} bytes`;
});

await check('the archive can be counted without being unpacked', () => {
  const dir = path.join(temp, 'count-me');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b');
  const file = path.join(temp, 'count.tar.gz');
  pack.packDir({ dir, outFile: file });
  assert.equal(pack.countEntries(file), 2);
  return 2;
});

await check('a path that would escape the target is refused', () => {
  assert.equal(pack.isSafeEntryName('../evil'), false);
  assert.equal(pack.isSafeEntryName('/etc/passwd'), false);
  assert.equal(pack.isSafeEntryName('C:\\evil'), false);
  assert.equal(pack.isSafeEntryName('a/../../b'), false);
  assert.equal(pack.isSafeEntryName('a/b.txt'), true);
  return 'guard';
});

await check('an archive with an escaping entry is not written at all', () => {
  const block = (name) => {
    const buf = Buffer.alloc(512, 0);
    buf.write(name, 0, 'utf8');
    buf.write('0000644\0', 100, 'ascii');
    buf.write('0000000\0', 108, 'ascii');
    buf.write('0000000\0', 116, 'ascii');
    buf.write('00000000001\0', 124, 'ascii'); // size 1
    buf.write('00000000000\0', 136, 'ascii');
    buf.write('        ', 148, 'ascii');
    buf.write('0', 156, 'ascii');
    buf.write('ustar\0', 257, 'ascii');
    buf.write('00', 263, 'ascii');
    let sum = 0;
    for (const byte of buf) sum += byte;
    buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    return buf;
  };
  const tar = Buffer.concat([block('../escape.txt'), Buffer.from('x'), Buffer.alloc(511), Buffer.alloc(1024)]);
  const file = path.join(temp, 'evil.tar.gz');
  fs.writeFileSync(file, gzipSync(tar));
  const target = path.join(temp, 'evil-target');
  const out = pack.unpackFile({ file, targetDir: target });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'UNSAFE_ENTRY');
  assert.equal(fs.existsSync(path.join(temp, 'escape.txt')), false);
  return 'refused';
});

console.log('workspace store');

function seedWorkspace(extra = '') {
  const home = process.env.DSH_HOME;
  const file = path.join(home, 'storages', 'workspace.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['w1'], archivedSessionIds: ['session-old'], pinnedSessionIds: ['session-pin'] },
    tables: { workspaces: { w1: { path: 'X', title: 'X', sessionIds: ['session-a'] } } },
  }));
  return file;
}

await check('archiving adds nothing twice and keeps the backup', () => {
  const file = seedWorkspace();
  const out = inventory.rewriteArchivedIds({ add: ['session-a', 'session-old'], now: new Date(NOW) });
  assert.equal(out.ok, true);
  assert.deepEqual(out.added, ['session-a']);
  assert.ok(out.backup !== null && fs.existsSync(out.backup));
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(data.global.archivedSessionIds, ['session-old', 'session-a']);
  return out.added;
});

await check('the rest of the store survives the edit', () => {
  const file = seedWorkspace();
  inventory.rewriteArchivedIds({ add: ['session-b'], now: new Date(NOW) });
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(data.global.pinnedSessionIds, ['session-pin']);
  assert.deepEqual(data.global.workspaceIds, ['w1']);
  assert.equal(data.tables.workspaces.w1.title, 'X');
  assert.equal(data.unit.name, 'workspace');
  return 'untouched';
});

await check('restoring removes an id and says so', () => {
  seedWorkspace();
  const out = inventory.rewriteArchivedIds({ remove: ['session-old'], now: new Date(NOW) });
  assert.deepEqual(out.removed, ['session-old']);
  assert.equal(inventory.archivedSessionIds().includes('session-old'), false);
  return out.removed;
});

await check('an unreadable store is refused, not overwritten', () => {
  const home = process.env.DSH_HOME;
  const file = path.join(home, 'storages', 'workspace.json');
  fs.writeFileSync(file, 'not json at all');
  const out = inventory.rewriteArchivedIds({ add: ['session-z'], now: new Date(NOW) });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'WORKSPACE_UNREADABLE');
  assert.equal(fs.readFileSync(file, 'utf8'), 'not json at all');
  return 'left alone';
});

// Packing is the only step that deletes anything, and its replacement file
// lives inside the store. A store somebody else owns and will remove must never
// be allowed to delete session directories: the archive would go with it.
await check('the plugin\'s own store is allowed to pack', () => {
  assert.equal(retention.isDurableStore('C:/Users/TGL/.dsh/archived-digest', 'C:/Users/TGL/.dsh'), true);
  return 'durable';
});

await check('a redirected store is not allowed to pack', () => {
  assert.equal(retention.isDurableStore('C:/Users/TGL/AppData/Local/Temp/archived-digest-host-abc', 'C:/Users/TGL/.dsh'), false);
  return 'refused';
});

await check('an unresolved path is not mistaken for the real store', () => {
  assert.equal(retention.isDurableStore('', 'C:/Users/TGL/.dsh'), false);
  assert.equal(retention.isDurableStore('C:/Users/TGL/.dsh/archived-digest', ''), false);
  return 'refused';
});

await check('the same store spelled with .. is still the same store', () => {
  assert.equal(retention.isDurableStore('C:/Users/TGL/.dsh/archived-digest/../archived-digest', 'C:/Users/TGL/.dsh'), true);
  return 'normalized';
});

fs.rmSync(temp, { recursive: true, force: true });

if (failures.length > 0) {
  console.log(`\n${failures.length} of ${passed + failures.length} checks FAILED:`);
  for (const failure of failures) console.log(`  - ${failure.name}`);
  process.exitCode = 1;
} else {
  console.log(`\nall ${passed} checks passed`);
}

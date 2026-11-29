/**
 * Turn one session directory into one `.tar.gz`, and back.
 *
 * The last rung of the retention ladder packs a session that has been archived
 * and untouched for a week. This is the only rung that actually frees disk, so
 * it has to be the only rung with a real chance of losing something — hence a
 * format with a decoder in this file and tests that round-trip it, rather than a
 * shell-out to `tar`/`Compress-Archive` that may not exist on the next machine.
 *
 * The tar reader is deliberately strict about paths: an entry named `../x` or
 * `C:\\x` is refused rather than written anywhere. We wrote these archives
 * ourselves, so refusing them costs nothing and closes the one hole that makes
 * unpacking untrusted archives dangerous.
 */

import { createWriteStream, createReadStream, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep, dirname } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';

const BLOCK = 512;

function octal(value, width) {
  return `${(value >>> 0).toString(8).padStart(width - 1, '0')}\0`;
}

function header(name, size, mtimeSeconds, mode) {
  const buf = Buffer.alloc(BLOCK, 0);
  buf.write(name.slice(0, 100), 0, 'utf8');
  buf.write(octal(mode, 8), 100, 'ascii');
  buf.write(octal(0, 8), 108, 'ascii');
  buf.write(octal(0, 8), 116, 'ascii');
  buf.write(octal(size, 12), 124, 'ascii');
  buf.write(octal(mtimeSeconds, 12), 136, 'ascii');
  buf.write('        ', 148, 'ascii');
  buf.write('0', 156, 'ascii');
  buf.write('ustar\0', 257, 'ascii');
  buf.write('00', 263, 'ascii');
  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) sum += buf[i];
  buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return buf;
}

function padding(size) {
  const rest = size % BLOCK;
  return rest === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK - rest, 0);
}

function walk(root, dir = '', out = []) {
  const here = dir === '' ? root : join(root, dir);
  let entries;
  try {
    entries = readdirSync(here, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const rel = dir === '' ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) walk(root, rel, out);
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

/**
 * Pack `dir` into `outFile`.
 *
 * @param {{dir: string, prefix?: string, outFile: string, mtimeMs?: number}} input
 */
export function packDir({ dir, prefix = '', outFile, mtimeMs = Date.now() }) {
  const files = walk(dir);
  const pieces = [];
  let bytes = 0;
  for (const rel of files) {
    const full = join(dir, rel.split('/').join(sep));
    let data;
    try {
      data = readFileSync(full);
    } catch {
      continue;
    }
    const name = prefix === '' ? rel : `${prefix}/${rel}`;
    const stat = statSync(full);
    pieces.push(header(name, data.length, Math.floor((stat.mtimeMs || mtimeMs) / 1000), 0o644));
    pieces.push(data);
    pieces.push(padding(data.length));
    bytes += data.length;
  }
  pieces.push(Buffer.alloc(BLOCK * 2, 0));
  const tar = Buffer.concat(pieces);
  const gz = gzipSync(tar, { level: 9 });
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, gz);
  return { ok: true, file: outFile, entries: files.length, sourceBytes: bytes, bytes: gz.length };
}

function readString(buf, offset, length) {
  const slice = buf.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8');
}

function readOctal(buf, offset, length) {
  const text = readString(buf, offset, length).trim();
  return text === '' ? 0 : parseInt(text, 8);
}

/** True when `name` is a plain relative path that cannot escape the target. */
export function isSafeEntryName(name) {
  if (typeof name !== 'string' || name === '') return false;
  if (name.startsWith('/') || name.startsWith('\\')) return false;
  if (/^[a-zA-Z]:/.test(name)) return false;
  const parts = name.split(/[\\/]+/);
  return parts.every((part) => part !== '' && part !== '.' && part !== '..');
}

/**
 * Unpack `file` into `targetDir`, refusing anything that would write outside it.
 *
 * @returns {{ok: boolean, entries: number, bytes: number, code?: string}}
 */
export function unpackFile({ file, targetDir }) {
  let tar;
  try {
    tar = gunzipSync(readFileSync(file));
  } catch (error) {
    return { ok: false, entries: 0, bytes: 0, code: 'NOT_GZIP', error: String(error?.message ?? error) };
  }
  mkdirSync(targetDir, { recursive: true });
  let at = 0;
  let entries = 0;
  let bytes = 0;
  while (at + BLOCK <= tar.length) {
    const block = tar.subarray(at, at + BLOCK);
    if (block.every((byte) => byte === 0)) break;
    const name = readString(block, 0, 100);
    const prefix = readString(block, 345, 155);
    const full = prefix === '' ? name : `${prefix}/${name}`;
    const size = readOctal(block, 124, 12);
    at += BLOCK;
    if (!isSafeEntryName(full)) {
      return { ok: false, entries, bytes, code: 'UNSAFE_ENTRY', error: full };
    }
    const data = tar.subarray(at, at + size);
    const target = join(targetDir, ...full.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
    entries += 1;
    bytes += size;
    at += size;
    const rest = size % BLOCK;
    if (rest !== 0) at += BLOCK - rest;
  }
  return { ok: true, entries, bytes };
}

/** Default archive path for a session, inside the store. */
export function packFileFor(storeRoot, sessionId) {
  return join(String(storeRoot), 'packed', `${sessionId}.tar.gz`);
}

/**
 * Count the entries in an archive without writing any of them.
 *
 * Used as the gate before deleting the source directory: if the gzip does not
 * decompress, or the tar does not parse, the count differs from what the writer
 * reported and the caller refuses to delete. Reading the archive back is the only
 * proof that the bytes on disk are the bytes we meant.
 */
export function countEntries(file) {
  let tar;
  try {
    tar = gunzipSync(readFileSync(file));
  } catch {
    return -1;
  }
  let at = 0;
  let entries = 0;
  while (at + BLOCK <= tar.length) {
    const block = tar.subarray(at, at + BLOCK);
    if (block.every((byte) => byte === 0)) break;
    const name = readString(block, 0, 100);
    if (name === '') break;
    const size = readOctal(block, 124, 12);
    entries += 1;
    at += BLOCK + size;
    const rest = size % BLOCK;
    if (rest !== 0) at += BLOCK - rest;
  }
  return entries;
}

export { createWriteStream, createReadStream };

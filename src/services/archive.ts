/**
 * Archive extraction — the registry providers' equivalent of `rbxm.ts`.
 *
 * Wally serves packages as a ZIP, pesde as a gzipped TAR. Neither ships a
 * prebuilt `.rbxm`, so the payload has to be unpacked before `rojo.ts` can turn
 * it into instances. Extraction is entirely in memory: nothing is written to
 * disk, which also makes the usual zip/tar path-traversal class of bug moot
 * (entry names are keys in a map, never filesystem paths).
 *
 * Both readers are deliberately minimal and live here rather than as a
 * dependency, matching the hand-rolled TOML reader in `manifest.ts`. They
 * support exactly what the two registries emit — stored/deflated zip entries and
 * ustar/GNU tar members — and reject anything else loudly.
 */
import { gunzipSync, inflateRawSync } from 'node:zlib';

/** An extracted archive: POSIX-style relative path -> file contents. */
export type FileMap = Map<string, Buffer>;

/** Normalise an archive entry name to a clean, relative POSIX path. */
function normalizeEntryName(name: string): string | null {
  const cleaned = name.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!cleaned || cleaned.endsWith('/')) return null; // directory entry
  // Defensive: an entry escaping its own root is never legitimate here.
  if (cleaned.split('/').includes('..')) return null;
  return cleaned;
}

// --- ZIP (wally) -------------------------------------------------------------

const ZIP_EOCD = 0x06054b50;
const ZIP_CENTRAL = 0x02014b50;

/**
 * Extract a ZIP archive. Reads the central directory (authoritative for entry
 * names, sizes and compression) rather than scanning local headers, so entries
 * written with a streaming data descriptor still resolve correctly.
 */
export function extractZip(buffer: Buffer): FileMap {
  const files: FileMap = new Map();

  // The end-of-central-directory record sits at the tail, after a variable
  // length comment, so scan backwards for its signature.
  let eocd = -1;
  const scanFloor = Math.max(0, buffer.length - 0xffff - 22);
  for (let i = buffer.length - 22; i >= scanFloor; i--) {
    if (buffer.readUInt32LE(i) === ZIP_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error('Not a ZIP archive (no end-of-central-directory record)');

  const entryCount = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);

  for (let i = 0; i < entryCount; i++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== ZIP_CENTRAL) break;

    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);

    offset += 46 + nameLength + extraLength + commentLength;

    const entryName = normalizeEntryName(name);
    if (!entryName) continue;

    // The local header repeats the name/extra with its own lengths; the payload
    // starts after them. Only the local lengths are trustworthy for this seek.
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);

    if (method === 0) {
      files.set(entryName, Buffer.from(raw));
    } else if (method === 8) {
      files.set(entryName, inflateRawSync(raw));
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for '${entryName}'`);
    }
  }

  return files;
}

// --- TAR (pesde) -------------------------------------------------------------

/**
 * Extract a TAR archive. Handles ustar prefixes and GNU long names (`L`
 * typeflag); skips every non-regular member (directories, links, PAX headers).
 */
export function extractTar(buffer: Buffer): FileMap {
  const files: FileMap = new Map();
  let offset = 0;
  let longName: string | null = null;

  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);

    // Two consecutive zero blocks terminate the archive; one is enough for us.
    if (header.every((byte) => byte === 0)) break;

    const readField = (start: number, length: number) =>
      header.toString('utf8', start, start + length).replace(/\0.*$/, '').trim();

    const rawName = readField(0, 100);
    // Sizes are octal, NUL/space padded. GNU base-256 sizes don't occur here.
    const size = parseInt(readField(124, 12) || '0', 8) || 0;
    const typeflag = String.fromCharCode(header[156]) || '0';
    const prefix = readField(345, 155);

    const dataStart = offset + 512;
    // Members are padded out to a 512-byte boundary.
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (typeflag === 'L') {
      // GNU long name: this member's body is the *next* member's path.
      longName = buffer.toString('utf8', dataStart, dataStart + size).replace(/\0.*$/, '');
      continue;
    }

    const fullName = longName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    longName = null;

    if (typeflag !== '0' && typeflag !== '\0' && typeflag !== '') continue; // not a regular file

    const entryName = normalizeEntryName(fullName);
    if (!entryName) continue;

    files.set(entryName, Buffer.from(buffer.subarray(dataStart, dataStart + size)));
  }

  return files;
}

/** Extract a gzipped TAR (`.tar.gz` / `.tgz`). */
export function extractTarGz(buffer: Buffer): FileMap {
  return extractTar(gunzipSync(buffer));
}

/**
 * Extract by sniffing the magic bytes, so a registry changing its container
 * (or serving an uncompressed tar) doesn't break resolution.
 */
export function extractArchive(buffer: Buffer): FileMap {
  if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) return extractTarGz(buffer);
  if (buffer.length >= 2 && buffer[0] === 0x50 && buffer[1] === 0x4b) return extractZip(buffer);
  // ustar magic sits at offset 257 of the first header block.
  if (buffer.length > 262 && buffer.toString('utf8', 257, 262) === 'ustar') return extractTar(buffer);
  throw new Error('Unrecognised archive format (expected zip, tar or tar.gz)');
}

/** Read a text file from an extracted archive, tolerating a UTF-8 BOM. */
export function readText(files: FileMap, path: string): string | null {
  const buf = files.get(path);
  if (!buf) return null;
  return buf.toString('utf8').replace(/^﻿/, '');
}

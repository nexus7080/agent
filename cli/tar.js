/**
 * Minimal ustar/PAX tar codec — enough to replace the `tar-stream` dependency
 * so the CLI runs from a bare checkout with no `npm install`.
 *
 * Writing is deliberately narrow: regular files only, one uniform mode/owner,
 * since the only producer is `packDir` seeding a sandbox workspace. Long paths
 * use the ustar `prefix` field, falling back to a PAX `path` record when no
 * split fits (a single component over 100 bytes).
 *
 * Reading has to be broader, because the archives we consume come from Docker's
 * getArchive via the server: it emits PAX extended headers (typeflag `x`) for
 * long paths and out-of-range mtimes, and base-256 numeric fields for values
 * that do not fit in octal. Both are handled; GNU `L`/`K` longname records are
 * handled too since older daemons emit those instead.
 *
 * Reads work off a file descriptor rather than a buffer so a large workspace
 * archive is never held in memory whole — callers already stage the tar on disk.
 */

import fs from "node:fs";
import path from "node:path";

const BLOCK = 512;

/* ---------------------------------------------------------------- writing */

function writeOctal(buf, value, offset, length) {
  // `length` includes the trailing NUL, so digits get length-1 columns.
  const digits = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, "0");
  if (digits.length > length - 1) throw new Error(`tar: value ${value} does not fit in ${length} bytes`);
  buf.write(digits, offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

/** Header checksum: unsigned sum of all bytes, with the checksum field read as spaces. */
function checksum(block) {
  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 0x20 : block[i];
  return sum;
}

function headerBlock({ name, prefix = "", mode, uid, gid, size, mtime, typeflag }) {
  const b = Buffer.alloc(BLOCK);
  b.write(name, 0, 100, "utf8");
  writeOctal(b, mode, 100, 8);
  writeOctal(b, uid, 108, 8);
  writeOctal(b, gid, 116, 8);
  writeOctal(b, size, 124, 12);
  writeOctal(b, mtime, 136, 12);
  b.write(typeflag, 156, 1, "ascii");
  b.write("ustar\0", 257, 6, "ascii");
  b.write("00", 263, 2, "ascii");
  if (prefix) b.write(prefix, 345, 155, "utf8");
  // Checksum is written last, over the otherwise-complete block.
  const sum = checksum(b);
  b.write(sum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  b[154] = 0;
  b[155] = 0x20;
  return b;
}

/**
 * Split a path across the ustar `name` (100) and `prefix` (155) fields.
 * Returns null when no split works and PAX is required.
 */
function splitName(name) {
  if (Buffer.byteLength(name) <= 100) return { name, prefix: "" };
  const parts = name.split("/");
  // Shortest tail first: that is the split most likely to fit `name`.
  for (let i = parts.length - 1; i > 0; i -= 1) {
    const prefix = parts.slice(0, i).join("/");
    const tail = parts.slice(i).join("/");
    if (Buffer.byteLength(tail) <= 100 && Buffer.byteLength(prefix) <= 155) return { name: tail, prefix };
  }
  return null;
}

function padding(size) {
  const rem = size % BLOCK;
  return rem === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK - rem);
}

/** A PAX extended-header entry (typeflag `x`) carrying `key=value` records. */
function paxBlocks(records, fallbackName) {
  let body = "";
  for (const [key, value] of Object.entries(records)) {
    const pair = `${key}=${value}\n`;
    // The length prefix counts itself, so it has to be solved for.
    let len = Buffer.byteLength(pair) + 2;
    while (Buffer.byteLength(`${len} ${pair}`) !== len) len = Buffer.byteLength(`${len} ${pair}`);
    body += `${len} ${pair}`;
  }
  const bytes = Buffer.from(body, "utf8");
  const header = headerBlock({
    name: fallbackName.slice(0, 100),
    mode: 0o644,
    uid: 0,
    gid: 0,
    size: bytes.length,
    mtime: 0,
    typeflag: "x",
  });
  return [header, bytes, padding(bytes.length)];
}

/**
 * Serialize entries into a tar archive.
 *
 * Directory entries carry no body and must precede the files inside them, so
 * the extractor creates them with the ownership stated here rather than
 * implicitly as whoever is unpacking.
 *
 * @param {Array<{name:string, body?:Buffer, type?:"file"|"directory", mode?:number, uid?:number, gid?:number, mtime?:number}>} entries
 */
export function packEntries(entries) {
  const out = [];
  for (const entry of entries) {
    const isDir = entry.type === "directory";
    const name = isDir && !entry.name.endsWith("/") ? `${entry.name}/` : entry.name;
    const body = isDir ? Buffer.alloc(0) : entry.body;
    const mode = entry.mode ?? (isDir ? 0o755 : 0o644);
    const uid = entry.uid ?? 0;
    const gid = entry.gid ?? 0;
    const mtime = Math.max(0, Math.floor(entry.mtime ?? 0));
    const typeflag = isDir ? "5" : "0";
    const split = splitName(name);

    if (!split) {
      out.push(...paxBlocks({ path: name }, name));
      // The ustar header still needs *a* name for readers that ignore PAX.
      out.push(headerBlock({ name: name.slice(-100), mode, uid, gid, size: body.length, mtime, typeflag }));
    } else {
      out.push(headerBlock({ ...split, mode, uid, gid, size: body.length, mtime, typeflag }));
    }
    out.push(body, padding(body.length));
  }
  out.push(Buffer.alloc(BLOCK * 2)); // end-of-archive marker
  return Buffer.concat(out);
}

/* ---------------------------------------------------------------- reading */

function readString(block, offset, length) {
  const slice = block.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.toString("utf8", 0, end === -1 ? slice.length : end);
}

/**
 * Numeric fields are octal, except GNU's base-256 escape for values too large
 * to fit — signalled by the high bit of the first byte.
 */
function readNumber(block, offset, length) {
  const slice = block.subarray(offset, offset + length);
  if (slice[0] & 0x80) {
    let value = slice[0] & 0x40 ? -1 : 0;
    for (const byte of slice) value = value * 256 + byte;
    return value;
  }
  const text = readString(block, offset, length).trim();
  if (!text) return 0;
  const value = parseInt(text, 8);
  return Number.isNaN(value) ? 0 : value;
}

function isZeroBlock(block) {
  for (let i = 0; i < BLOCK; i += 1) if (block[i] !== 0) return false;
  return true;
}

function parseHeader(block) {
  const stored = readNumber(block, 148, 8);
  const unsigned = checksum(block);
  let signed = 0;
  for (let i = 0; i < BLOCK; i += 1) {
    const byte = i >= 148 && i < 156 ? 0x20 : block[i];
    signed += byte > 127 ? byte - 256 : byte;
  }
  if (stored !== unsigned && stored !== signed) throw new Error("tar: header checksum mismatch (corrupt or truncated archive)");

  const name = readString(block, 0, 100);
  const magic = readString(block, 257, 6);
  const prefix = magic.startsWith("ustar") ? readString(block, 345, 155) : "";
  return {
    name: prefix ? `${prefix}/${name}` : name,
    size: readNumber(block, 124, 12),
    mode: readNumber(block, 100, 8),
    mtime: readNumber(block, 136, 12),
    typeflag: String.fromCharCode(block[156] || 0x30),
  };
}

/** Parse PAX `LEN key=value\n` records; LEN counts itself. */
function parsePax(buffer) {
  const records = {};
  let offset = 0;
  while (offset < buffer.length) {
    const space = buffer.indexOf(0x20, offset);
    if (space === -1) break;
    const len = parseInt(buffer.toString("ascii", offset, space), 10);
    if (!Number.isFinite(len) || len <= 0 || offset + len > buffer.length) break;
    const record = buffer.toString("utf8", space + 1, offset + len).replace(/\n$/, "");
    const eq = record.indexOf("=");
    if (eq > 0) records[record.slice(0, eq)] = record.slice(eq + 1);
    offset += len;
  }
  return records;
}

function readRange(fd, start, length) {
  const buf = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const n = fs.readSync(fd, buf, read, length - read, start + read);
    if (n === 0) break;
    read += n;
  }
  return buf.subarray(0, read);
}

/**
 * Walk every real entry in a tar file, resolving PAX and GNU longname records.
 * `onEntry(header, body)` receives `{name, size, mode, mtime, type}` and a
 * `{fd, start}` locator for the body bytes; it must not retain the fd.
 */
export function eachEntry(file, onEntry) {
  const fd = fs.openSync(file, "r");
  const block = Buffer.alloc(BLOCK);
  let offset = 0;
  let zeroBlocks = 0;
  let pax = null;
  let globalPax = {};
  let longName = null;

  try {
    for (;;) {
      const n = fs.readSync(fd, block, 0, BLOCK, offset);
      if (n === 0) break;
      if (n < BLOCK) throw new Error("tar: truncated header block");
      offset += BLOCK;

      if (isZeroBlock(block)) {
        zeroBlocks += 1;
        if (zeroBlocks >= 2) break;
        continue;
      }
      zeroBlocks = 0;

      const header = parseHeader(block);
      const bodyStart = offset;
      const skip = (size) => {
        offset = bodyStart + Math.ceil(size / BLOCK) * BLOCK;
      };

      // Metadata-carrying entries describe the *next* real entry.
      if (header.typeflag === "x" || header.typeflag === "g") {
        const records = parsePax(readRange(fd, bodyStart, header.size));
        if (header.typeflag === "g") globalPax = { ...globalPax, ...records };
        else pax = { ...(pax ?? {}), ...records };
        skip(header.size);
        continue;
      }
      if (header.typeflag === "L" || header.typeflag === "K") {
        const value = readRange(fd, bodyStart, header.size).toString("utf8").replace(/\0+$/, "");
        if (header.typeflag === "L") longName = value;
        skip(header.size);
        continue;
      }

      const meta = { ...globalPax, ...(pax ?? {}) };
      if (longName) header.name = longName;
      if (meta.path) header.name = meta.path;
      // A PAX size override matters before the skip: the ustar field reads 0
      // for files too large to encode there.
      if (meta.size !== undefined) header.size = Number(meta.size);
      if (meta.mtime !== undefined) header.mtime = Math.floor(Number(meta.mtime));
      pax = null;
      longName = null;

      // parseHeader normalizes a NUL typeflag (old tars) to "0".
      const type = header.typeflag === "5" ? "directory" : header.typeflag === "0" || header.typeflag === "7" ? "file" : "other";
      onEntry({ ...header, type }, { fd, start: bodyStart });
      skip(header.size);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Copy `length` bytes from `fd` at `start` into a new file at `dest`. */
export function copyBody({ fd, start }, length, dest) {
  const out = fs.openSync(dest, "w");
  const buf = Buffer.alloc(Math.min(length || 1, 1 << 16));
  try {
    let done = 0;
    while (done < length) {
      const want = Math.min(buf.length, length - done);
      const n = fs.readSync(fd, buf, 0, want, start + done);
      if (n === 0) throw new Error("tar: unexpected end of archive body");
      fs.writeSync(out, buf, 0, n);
      done += n;
    }
  } finally {
    fs.closeSync(out);
  }
}

/**
 * Resolve an archive path against `dest`, returning null if it escapes.
 * Archives are semi-trusted (our own server), but `..` and absolute members
 * must never write outside the destination.
 */
export function safeJoin(dest, rel) {
  if (!rel || rel === "." || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) return null;
  if (rel.split("/").some((seg) => seg === "..")) return null;
  const root = path.resolve(dest);
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

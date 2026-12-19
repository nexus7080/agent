/**
 * Tar codec tests.
 *
 * Archives here are assembled byte-by-byte rather than with packEntries, so the
 * reader is checked against the format itself and not just against our writer.
 * The shapes covered are the ones Docker's getArchive actually emits: PAX `x`
 * headers for long paths, GNU `L` longnames from older daemons, and base-256
 * numeric fields.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { packEntries, eachEntry, safeJoin } from "../cli/tar.js";
import { extractTar } from "../cli/sync.js";

function tmpdir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Write a tar buffer to a temp file and return its path. */
function archiveFile(buffer) {
  const file = path.join(tmpdir("tar-"), "archive.tar");
  fs.writeFileSync(file, buffer);
  return file;
}

function rawHeader({ name = "", mode = 0o644, uid = 0, gid = 0, size = 0, mtime = 0, typeflag = "0", prefix = "" }) {
  const b = Buffer.alloc(512);
  b.write(name, 0, 100, "utf8");
  b.write(`${mode.toString(8).padStart(7, "0")}\0`, 100, 8, "ascii");
  b.write(`${uid.toString(8).padStart(7, "0")}\0`, 108, 8, "ascii");
  b.write(`${gid.toString(8).padStart(7, "0")}\0`, 116, 8, "ascii");
  b.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  b.write(`${mtime.toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
  b.write(typeflag, 156, 1, "ascii");
  b.write("ustar\0" + "00", 257, 8, "ascii");
  b.write(prefix, 345, 155, "utf8");
  b.write("        ", 148, 8, "ascii");
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += b[i];
  b.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return b;
}

function pad(body) {
  const rem = body.length % 512;
  return rem === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - rem);
}

function entry(fields, body = Buffer.alloc(0)) {
  return [rawHeader({ ...fields, size: body.length }), body, pad(body)];
}

/** Build a PAX record body: "LEN key=value\n", LEN counting itself. */
function paxBody(records) {
  let out = "";
  for (const [key, value] of Object.entries(records)) {
    const pair = `${key}=${value}\n`;
    let len = Buffer.byteLength(pair) + 2;
    while (Buffer.byteLength(`${len} ${pair}`) !== len) len = Buffer.byteLength(`${len} ${pair}`);
    out += `${len} ${pair}`;
  }
  return Buffer.from(out, "utf8");
}

function archive(...parts) {
  return Buffer.concat([...parts.flat(), Buffer.alloc(1024)]);
}

function readAll(file) {
  const seen = [];
  eachEntry(file, (header, body) => {
    const buf = Buffer.alloc(header.size);
    if (header.size) fs.readSync(body.fd, buf, 0, header.size, body.start);
    seen.push({ name: header.name, type: header.type, size: header.size, mode: header.mode, content: buf.toString("utf8") });
  });
  return seen;
}

test("tar - packEntries roundtrips names, content and metadata", () => {
  const bytes = packEntries([
    { name: "a.txt", body: Buffer.from("alpha"), mode: 0o644, uid: 1001, gid: 1001, mtime: 1700000000 },
    { name: "sub/b.txt", body: Buffer.from("beta"), mode: 0o644, uid: 1001, gid: 1001, mtime: 1700000001 },
  ]);
  assert.equal(bytes.length % 512, 0, "archive must be block-aligned");

  const seen = readAll(archiveFile(bytes));
  assert.deepEqual(seen.map((e) => e.name), ["a.txt", "sub/b.txt"]);
  assert.deepEqual(seen.map((e) => e.content), ["alpha", "beta"]);
  assert.equal(seen[0].mode, 0o644);
  assert.equal(seen[0].type, "file");
});

test("tar - empty and exactly-block-sized bodies keep alignment", () => {
  const bytes = packEntries([
    { name: "empty.txt", body: Buffer.alloc(0) },
    { name: "exact.bin", body: Buffer.alloc(512, 0x41) },
    { name: "after.txt", body: Buffer.from("still here") },
  ]);
  const seen = readAll(archiveFile(bytes));
  assert.deepEqual(seen.map((e) => e.name), ["empty.txt", "exact.bin", "after.txt"]);
  assert.equal(seen[1].size, 512);
  assert.equal(seen[2].content, "still here");
});

test("tar - directory entries precede their contents and carry sandbox ownership", () => {
  const bytes = packEntries([
    { name: "src", type: "directory", mode: 0o755, uid: 1001, gid: 1001, mtime: 1700000000 },
    { name: "src/nested", type: "directory", mode: 0o755, uid: 1001, gid: 1001, mtime: 1700000000 },
    { name: "src/nested/a.txt", body: Buffer.from("alpha"), mode: 0o644, uid: 1001, gid: 1001, mtime: 1700000000 },
  ]);
  const seen = readAll(archiveFile(bytes));

  assert.deepEqual(seen.map((e) => e.name), ["src/", "src/nested/", "src/nested/a.txt"]);
  assert.deepEqual(seen.map((e) => e.type), ["directory", "directory", "file"]);
  assert.equal(seen[0].mode, 0o755, "directories need the execute bit to be traversable");
  assert.equal(seen[2].mode, 0o644);
  assert.deepEqual(seen.map((e) => e.size), [0, 0, 5]);

  // Ownership is the whole point: root-owned dirs lock the agent out.
  for (let offset = 0; offset < bytes.length - 1024; offset += 512) {
    const block = bytes.subarray(offset, offset + 512);
    if (block.every((b) => b === 0)) break;
    const uid = parseInt(block.toString("ascii", 108, 115).trim(), 8);
    const gid = parseInt(block.toString("ascii", 116, 123).trim(), 8);
    assert.equal(uid, 1001, "every header must carry the sandbox uid");
    assert.equal(gid, 1001, "every header must carry the sandbox gid");
    const size = parseInt(block.toString("ascii", 124, 135).trim(), 8) || 0;
    offset += Math.ceil(size / 512) * 512;
  }
});

test("tar - packDirBytes emits every parent directory, parents first", async () => {
  const dir = tmpdir("dirs-");
  fs.mkdirSync(path.join(dir, "a/b/c"), { recursive: true });
  fs.writeFileSync(path.join(dir, "a/b/c/deep.txt"), "deep");
  fs.writeFileSync(path.join(dir, "top.txt"), "top");

  const { packDirBytes } = await import("../cli/sync.js");
  const seen = readAll(archiveFile(packDirBytes(dir)));
  const dirs = seen.filter((e) => e.type === "directory").map((e) => e.name);
  assert.deepEqual(dirs, ["a/", "a/b/", "a/b/c/"], "each level, in parent-first order");

  // No file may appear before the directory containing it.
  for (const entry of seen.filter((e) => e.type === "file")) {
    const parent = entry.name.split("/").slice(0, -1).join("/");
    if (!parent) continue;
    assert.ok(
      seen.findIndex((e) => e.name === `${parent}/`) < seen.indexOf(entry),
      `${parent}/ must be declared before ${entry.name}`,
    );
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("tar - long path uses the ustar prefix field and roundtrips", () => {
  const name = `${"deep".repeat(20)}/${"nested".repeat(10)}/file.txt`;
  assert.ok(name.length > 100);
  const bytes = packEntries([{ name, body: Buffer.from("payload") }]);

  // The prefix field must actually be populated — not silently truncated.
  const prefixField = bytes.subarray(345, 500).toString("utf8").replace(/\0+$/, "");
  assert.ok(prefixField.length > 0, "expected the prefix field to carry the leading components");

  const seen = readAll(archiveFile(bytes));
  assert.equal(seen[0].name, name);
  assert.equal(seen[0].content, "payload");
});

test("tar - unsplittable long name falls back to a PAX path record", () => {
  const name = `${"x".repeat(150)}.txt`; // one component, no slash to split on
  const bytes = packEntries([{ name, body: Buffer.from("pax payload") }]);
  assert.equal(bytes[156], "x".charCodeAt(0), "first entry should be a PAX extended header");

  const seen = readAll(archiveFile(bytes));
  assert.equal(seen.length, 1, "the PAX header itself must not surface as an entry");
  assert.equal(seen[0].name, name);
  assert.equal(seen[0].content, "pax payload");
});

test("tar - reads a Docker-style PAX header overriding a truncated name", () => {
  const long = `workspace/${"long-directory-name/".repeat(6)}file.txt`;
  const records = paxBody({ path: long });
  const file = archiveFile(
    archive(
      entry({ name: "truncated-placeholder", typeflag: "x" }, records),
      entry({ name: long.slice(-100), typeflag: "0" }, Buffer.from("from docker")),
    ),
  );
  const seen = readAll(file);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].name, long);
  assert.equal(seen[0].content, "from docker");
});

test("tar - PAX size override is applied before skipping to the next entry", () => {
  const body = Buffer.from("twelve bytes");
  const file = archiveFile(
    archive(
      // ustar size reads 0, as it does for values that will not fit octal.
      entry({ name: "big.bin", typeflag: "x" }, paxBody({ path: "big.bin", size: String(body.length) })),
      [rawHeader({ name: "big.bin", size: 0, typeflag: "0" }), body, pad(body)],
      entry({ name: "next.txt", typeflag: "0" }, Buffer.from("reached")),
    ),
  );
  const seen = readAll(file);
  assert.deepEqual(seen.map((e) => e.name), ["big.bin", "next.txt"]);
  assert.equal(seen[0].content, "twelve bytes", "PAX size must drive the body read");
  assert.equal(seen[1].content, "reached", "a wrong size here desynchronizes every later entry");
});

test("tar - reads GNU longname (L) records", () => {
  const long = `${"gnu-long-path/".repeat(10)}file.txt`;
  const file = archiveFile(
    archive(
      entry({ name: "././@LongLink", typeflag: "L" }, Buffer.from(`${long}\0`, "utf8")),
      entry({ name: long.slice(0, 100), typeflag: "0" }, Buffer.from("gnu payload")),
    ),
  );
  const seen = readAll(file);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].name, long);
  assert.equal(seen[0].content, "gnu payload");
});

test("tar - reads base-256 encoded numeric fields", () => {
  const body = Buffer.from("base256");
  const header = rawHeader({ name: "b256.txt", size: body.length });
  // Re-encode mtime as base-256 (high bit set), the GNU escape for large values.
  const mtime = 8589934592; // 2^33, beyond an 11-digit octal field's comfort
  const field = Buffer.alloc(12);
  let remaining = mtime;
  for (let i = 11; i >= 0; i -= 1) {
    field[i] = remaining % 256;
    remaining = Math.floor(remaining / 256);
  }
  field[0] |= 0x80;
  field.copy(header, 136);
  header.write("        ", 148, 8, "ascii");
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");

  const seen = readAll(archiveFile(archive([header, body, pad(body)])));
  assert.equal(seen[0].content, "base256");
});

test("tar - a corrupt header is rejected, not silently misread", () => {
  const bytes = packEntries([{ name: "a.txt", body: Buffer.from("alpha") }]);
  bytes[10] = 0x41; // perturb the name, invalidating the stored checksum
  assert.throws(() => readAll(archiveFile(bytes)), /checksum/);
});

test("tar - safeJoin rejects members that escape the destination", () => {
  const dest = "/tmp/dest";
  assert.equal(safeJoin(dest, "ok/file.txt"), path.join(dest, "ok/file.txt"));
  assert.equal(safeJoin(dest, "../escape.txt"), null);
  assert.equal(safeJoin(dest, "a/../../escape.txt"), null);
  assert.equal(safeJoin(dest, "/etc/passwd"), null);
  assert.equal(safeJoin(dest, ""), null);
  assert.equal(safeJoin(dest, "."), null);
  assert.equal(safeJoin(dest, "..hidden/file.txt"), path.join(dest, "..hidden/file.txt"), "'..hidden' is a normal name");
});

test("tar - extractTar never writes outside the destination", async () => {
  const file = archive(
    entry({ name: "../escaped.txt", typeflag: "0" }, Buffer.from("should not land")),
    entry({ name: "/absolute.txt", typeflag: "0" }, Buffer.from("should not land")),
    entry({ name: "safe.txt", typeflag: "0" }, Buffer.from("fine")),
  );

  const parent = tmpdir("escape-");
  const dest = path.join(parent, "dest");
  fs.mkdirSync(dest);
  await extractTar(Readable.from(file), dest);

  assert.equal(fs.existsSync(path.join(parent, "escaped.txt")), false, "traversal member must be dropped");
  assert.equal(fs.existsSync(path.join(dest, "escaped.txt")), false);
  assert.equal(fs.readFileSync(path.join(dest, "safe.txt"), "utf8"), "fine", "safe members still extract");
  fs.rmSync(parent, { recursive: true, force: true });
});

test("tar - extractTar strips a uniform top-level directory (docker getArchive)", async () => {
  const file = archive(
    entry({ name: "workspace/", typeflag: "5" }),
    entry({ name: "workspace/a.txt", typeflag: "0" }, Buffer.from("alpha")),
    entry({ name: "workspace/sub/b.txt", typeflag: "0" }, Buffer.from("beta")),
  );
  const dest = tmpdir("strip-");
  await extractTar(Readable.from(file), dest);

  assert.equal(fs.readFileSync(path.join(dest, "a.txt"), "utf8"), "alpha");
  assert.equal(fs.readFileSync(path.join(dest, "sub/b.txt"), "utf8"), "beta");
  assert.equal(fs.existsSync(path.join(dest, "workspace")), false, "the archive root must not survive as a directory");
  fs.rmSync(dest, { recursive: true, force: true });
});

test("tar - extractTar keeps a shared prefix that is a real file's parent", async () => {
  // Only one top-level name, but not every entry lives under it: nothing to strip.
  const file = archive(
    entry({ name: "src/a.txt", typeflag: "0" }, Buffer.from("alpha")),
    entry({ name: "top.txt", typeflag: "0" }, Buffer.from("top")),
  );
  const dest = tmpdir("noStrip-");
  await extractTar(Readable.from(file), dest);

  assert.equal(fs.readFileSync(path.join(dest, "src/a.txt"), "utf8"), "alpha");
  assert.equal(fs.readFileSync(path.join(dest, "top.txt"), "utf8"), "top");
  fs.rmSync(dest, { recursive: true, force: true });
});

test("tar - non-regular entries (symlinks, fifos) are skipped", async () => {
  const file = archive(
    entry({ name: "link.txt", typeflag: "2" }),
    entry({ name: "real.txt", typeflag: "0" }, Buffer.from("kept")),
  );
  const dest = tmpdir("skip-");
  await extractTar(Readable.from(file), dest);

  assert.equal(fs.existsSync(path.join(dest, "link.txt")), false);
  assert.equal(fs.readFileSync(path.join(dest, "real.txt"), "utf8"), "kept");
  fs.rmSync(dest, { recursive: true, force: true });
});

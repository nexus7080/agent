/**
 * File sync between a local directory and a session workspace.
 *
 * Push is delta-based against a locally-stored manifest: walk the directory,
 * hash files, upload anything whose size or mtime moved. Pull is
 * archive-diff based because the deployed server has no manifest endpoint:
 * download the whole workspace as a tar, extract to a temp dir, hash both
 * trees, and copy only what differs. Correct everywhere, heavier than a delta
 * pull would be.
 *
 * Ignore rules keep `.git` / `node_modules` out of the sandbox by default;
 * AGENT_IGNORE adds comma-separated names.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { packEntries, eachEntry, copyBody, safeJoin } from "./tar.js";

const DEFAULT_IGNORE = new Set([".git", "node_modules", ".DS_Store"]);

export function ignoreNames() {
  const extra = process.env.AGENT_IGNORE
    ? process.env.AGENT_IGNORE.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  return new Set([...DEFAULT_IGNORE, ...extra]);
}

export function shouldIgnore(rel, ignored) {
  if (!rel || rel === ".") return false;
  return rel.split("/").some((seg) => ignored.has(seg));
}

/** Walk a directory, hashing every file. Returns Map<rel, {size, mtimeMs, sha256}>. */
export function walk(dir, ignored = ignoreNames()) {
  const root = path.resolve(dir);
  const out = new Map();
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    const abs = path.join(root, rel);
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (shouldIgnore(childRel, ignored)) continue;
      const childAbs = path.join(abs, ent.name);
      if (ent.isDirectory()) {
        stack.push(childRel);
      } else if (ent.isFile()) {
        const st = fs.statSync(childAbs);
        out.set(childRel, { size: st.size, mtimeMs: st.mtimeMs, sha256: hashFile(childAbs) });
      }
    }
  }
  return out;
}

export function hashFile(abs) {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(abs, "r");
  const buf = Buffer.alloc(1 << 16);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

/** The sandbox user every workspace entry is owned by. Mirrors config.sandbox.uid. */
const SANDBOX_UID = 1001;

/**
 * Pack the directory into a tar buffer, entries named relative to `dir`.
 *
 * Ownership is pinned to the sandbox user and mode to 0644/0755 — the workspace
 * has one owner, and copying local uid/mode into the sandbox only produces
 * files the agent cannot write.
 *
 * Parent directories are emitted explicitly, ahead of their contents. Leave
 * them out and the extractor (running as root) creates them implicitly as
 * root:root, leaving the agent unable to add files to any subdirectory.
 */
export function packDirBytes(dir, ignored = ignoreNames()) {
  const root = path.resolve(dir);
  const files = [...walk(root, ignored).keys()];

  const dirs = new Set();
  for (const rel of files) {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join("/"));
  }

  const entries = [];
  // Lexicographic order puts a parent ahead of everything beneath it.
  for (const rel of [...dirs].sort()) {
    entries.push({
      name: rel,
      type: "directory",
      mode: 0o755,
      uid: SANDBOX_UID,
      gid: SANDBOX_UID,
      mtime: Math.floor(statMtime(path.join(root, rel)) / 1000),
    });
  }
  for (const rel of files) {
    const abs = path.join(root, rel);
    entries.push({
      name: rel,
      body: fs.readFileSync(abs),
      mode: 0o644,
      uid: SANDBOX_UID,
      gid: SANDBOX_UID,
      mtime: Math.floor(fs.statSync(abs).mtimeMs / 1000),
    });
  }
  return packEntries(entries);
}

function statMtime(abs) {
  try {
    return fs.statSync(abs).mtimeMs;
  } catch {
    return Date.now();
  }
}

/** The same archive as a stream, for callers that pipe rather than buffer. */
export function packDir(dir, ignored = ignoreNames()) {
  return Readable.from(packDirBytes(dir, ignored));
}

/**
 * Extract a tar stream into `dest`, stripping a single uniform top-level dir.
 *
 * Docker's getArchive names entries under the archived directory itself
 * ("workspace/a.txt"), while our own packs are flat ("a.txt"). To handle both,
 * the tar is buffered to a temp file and scanned once to find whether every
 * entry shares one top-level component before anything is written.
 */
export async function extractTar(stream, dest) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tar-"));
  const file = path.join(tmpDir, "archive.tar");
  try {
    await pipeline(stream, fs.createWriteStream(file));
    const names = scanTarNames(file);
    extractWithPrefix(file, dest, commonPrefix(names));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function scanTarNames(file) {
  const names = [];
  eachEntry(file, (header) => names.push(header.name.replace(/^\.\//, "")));
  return names;
}

/** The first path component shared by EVERY entry, else null. */
function commonPrefix(names) {
  const firsts = names.map((n) => n.split("/")[0]);
  if (firsts.length === 0 || firsts.some((f) => f === "")) return null;
  return firsts.every((f) => f === firsts[0]) && names.every((n) => n.includes("/")) ? firsts[0] : null;
}

function extractWithPrefix(file, dest, prefix) {
  eachEntry(file, (header, body) => {
    // Prefix stripping must happen before trailing slashes go, or the archive's
    // own root directory entry ("workspace/") survives as a real directory.
    let rel = header.name.replace(/^\.\//, "");
    if (prefix && rel.startsWith(prefix + "/")) rel = rel.slice(prefix.length + 1);
    rel = rel.replace(/\/+$/, "");
    if (header.type === "other") return;

    // A member naming its way out of `dest` is never written, whatever it is.
    const abs = safeJoin(dest, rel);
    if (!abs) return;

    if (header.type === "directory") {
      fs.mkdirSync(abs, { recursive: true });
      return;
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    copyBody(body, header.size, abs);
  });
}

/** Seed the workspace with a whole-directory tar. */
export async function seedFiles(api, sessionId, dir, ignored = ignoreNames()) {
  const files = walk(dir, ignored);
  if (files.size === 0) return { uploaded: 0, manifest: files };
  await api.putTar(sessionId, ".", await packDirBytes(dir, ignored));
  return { uploaded: files.size, manifest: files };
}

/** Push local changes to the workspace. Returns the new manifest. */
export async function pushLocal(api, sessionId, dir, manifest = new Map(), { log = () => {} } = {}) {
  const now = walk(dir);
  let pushed = 0;
  let skippedEmpty = 0;
  for (const [rel, meta] of now) {
    const prev = manifest.get(rel);
    if (!prev || prev.size !== meta.size || prev.mtimeMs !== meta.mtimeMs) {
      if (prev && prev.sha256 === meta.sha256) continue; // touched but unchanged
      // The server rejects an empty request body (400), so a zero-byte file
      // cannot be pushed; skipping beats breaking the turn that triggered it.
      if (meta.size === 0) {
        skippedEmpty += 1;
        continue;
      }
      await api.putFile(sessionId, rel, fs.readFileSync(path.join(path.resolve(dir), rel)));
      pushed += 1;
      log(`pushed ${rel}`);
    }
  }
  if (skippedEmpty) log(`skipped ${skippedEmpty} empty file(s) — server rejects empty uploads`);
  return { manifest: now, pushed };
}

/** Pull remote changes into the local directory. Returns the new manifest. */
export async function pullRemote(api, sessionId, dir, manifest = new Map(), { log = () => {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-sandbox-"));
  try {
    await extractTar(await api.getTar(sessionId, "."), tmp);
    const remote = walk(tmp);
    const local = walk(dir);
    let pulled = 0;

    for (const [rel, meta] of remote) {
      const cur = local.get(rel);
      if (cur && cur.sha256 === meta.sha256) continue; // identical content
      const abs = path.join(path.resolve(dir), rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.copyFileSync(path.join(tmp, rel), abs);
      pulled += 1;
      log(`pulled ${rel}`);
    }

    // Delete locally only files we previously pushed/synced — a brand-new local
    // file the user never pushed is not ours to remove, and a broken seed must
    // not wipe the working tree.
    for (const rel of manifest.keys()) {
      if (remote.has(rel)) continue;
      fs.rmSync(path.join(path.resolve(dir), rel), { force: true });
      log(`removed local ${rel}`);
    }

    return { manifest: walk(dir), pulled };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
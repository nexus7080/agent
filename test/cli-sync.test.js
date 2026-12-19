import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";

import { walk, shouldIgnore, ignoreNames, packDirBytes, extractTar, seedFiles, pushLocal, pullRemote } from "../cli/sync.js";

function tmpdir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function write(dir, rel, content) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

test("sync - shouldIgnore covers defaults and AGENT_IGNORE", () => {
  assert.equal(shouldIgnore("node_modules/x.js", ignoreNames()), true);
  assert.equal(shouldIgnore(".git/config", ignoreNames()), true);
  assert.equal(shouldIgnore("src/.DS_Store", ignoreNames()), true);
  assert.equal(shouldIgnore("src/app.js", ignoreNames()), false);
  process.env.AGENT_IGNORE = "dist, build";
  assert.equal(shouldIgnore("dist/out.js", ignoreNames()), true);
  assert.equal(shouldIgnore("build/x.js", ignoreNames()), true);
  assert.equal(shouldIgnore("src/app.js", ignoreNames()), false);
  delete process.env.AGENT_IGNORE;
});

test("sync - walk hashes files and skips ignored dirs", () => {
  const dir = tmpdir("walk-");
  write(dir, "a.txt", "hello");
  write(dir, "sub/b.txt", "world");
  write(dir, "node_modules/pkg/index.js", "skip me");
  const files = walk(dir);
  assert.deepEqual([...files.keys()].sort(), ["a.txt", "sub/b.txt"]);
  assert.equal(files.get("a.txt").sha256.length, 64);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("sync - packDirBytes + extractTar roundtrip", async () => {
  const src = tmpdir("pack-");
  write(src, "a.txt", "alpha");
  write(src, "sub/b.txt", "beta");
  write(src, ".git/config", "nope");

  const bytes = await packDirBytes(src);
  assert.ok(bytes.length > 0);

  const dest = tmpdir("extract-");
  await extractTar(Readable.from(bytes), dest);
  assert.equal(fs.readFileSync(path.join(dest, "a.txt"), "utf8"), "alpha");
  assert.equal(fs.readFileSync(path.join(dest, "sub/b.txt"), "utf8"), "beta");
  assert.equal(fs.existsSync(path.join(dest, ".git/config")), false);
  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(dest, { recursive: true, force: true });
});

function fakeApi(overrides = {}) {
  return {
    putFile: overrides.putFile ?? (async () => {}),
    putTar: overrides.putTar ?? (async () => {}),
    getTar: overrides.getTar ?? (async () => Readable.from([])),
  };
}

test("sync - pushLocal uploads changed/new, skips empty and unchanged", async () => {
  const dir = tmpdir("push-");
  write(dir, "a.txt", "new content");
  write(dir, "b.txt", "same as manifest");
  write(dir, "c.txt", "brand new");
  write(dir, "empty.txt", "");

  const manifest = new Map([
    ["a.txt", { size: 3, mtimeMs: 1, sha256: "old" }],
    ["b.txt", { size: 17, mtimeMs: 2, sha256: crypto.createHash("sha256").update("same as manifest").digest("hex") }],
  ]);

  const uploaded = [];
  const api = fakeApi({
    putFile: async (_id, rel, buffer) => uploaded.push([rel, buffer.toString("utf8")]),
  });

  const { pushed, manifest: next } = await pushLocal(api, "s1", dir, manifest);
  assert.equal(pushed, 2);
  assert.deepEqual(uploaded.map(([r]) => r).sort(), ["a.txt", "c.txt"]);
  assert.equal(uploaded.find(([r]) => r === "a.txt")[1], "new content");
  assert.equal(next.get("empty.txt").size, 0, "empty file still tracked locally");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("sync - pullRemote copies changed, deletes only manifest-tracked absent files", async () => {
  const remote = tmpdir("remote-");
  write(remote, "a.txt", "remote a");
  write(remote, "shared.txt", "same");
  write(remote, "new.txt", "agent made this");
  const remoteBytes = await packDirBytes(remote);

  const dir = tmpdir("pull-");
  write(dir, "a.txt", "local a (out of date)");
  write(dir, "shared.txt", "same");
  write(dir, "untracked.txt", "user file, never pushed");
  write(dir, "deleted-remotely.txt", "was synced, gone on remote");

  const manifest = new Map([
    ["a.txt", { size: 1, mtimeMs: 1, sha256: "x" }],
    ["shared.txt", { size: 1, mtimeMs: 1, sha256: "x" }],
    ["deleted-remotely.txt", { size: 1, mtimeMs: 1, sha256: "x" }],
  ]);

  const api = fakeApi({ getTar: async () => Readable.from(remoteBytes) });
  const { pulled, manifest: next } = await pullRemote(api, "s1", dir, manifest);

  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "remote a");
  assert.equal(fs.readFileSync(path.join(dir, "new.txt"), "utf8"), "agent made this");
  assert.equal(fs.existsSync(path.join(dir, "deleted-remotely.txt")), false, "tracked + gone remotely -> deleted");
  assert.equal(fs.existsSync(path.join(dir, "untracked.txt")), true, "untracked local file must survive");
  assert.equal(pulled, 2);
  assert.equal(next.get("untracked.txt").sha256.length, 64);

  fs.rmSync(remote, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("sync - seedFiles skips empty directories (no files -> no upload)", async () => {
  const dir = tmpdir("empty-");
  let called = false;
  const api = fakeApi({ putTar: async () => { called = true; } });
  const { uploaded } = await seedFiles(api, "s1", dir);
  assert.equal(uploaded, 0);
  assert.equal(called, false);
  fs.rmSync(dir, { recursive: true, force: true });
});
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { Duplex, PassThrough } from "node:stream";
import { buffer } from "node:stream/consumers";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { seedFiles, pullRemote } from "../cli/sync.js";
import { createClient } from "../cli/api.js";
import Docker from "dockerode";
import express from "express";
import tar from "tar-stream";

// Execute the actual file helper in temporary directories, using Docker's
// multiplexed wire format for stdout/stderr and the real Dockerode demuxer.
function localExec(roots, { Cmd }) {
  const cmd = [...Cmd];
  const root = roots.get(cmd.at(-2));
  assert.ok(root, cmd.at(-2));
  cmd[cmd.length - 2] = root;
  let code;
  return {
    async start({ stdin }) {
      const child = spawn(process.execPath, cmd.slice(1));
      const stream = new PassThrough();
      for (const [type, source] of [[1, child.stdout], [2, child.stderr]]) {
        source.on("data", data => {
          const header = Buffer.alloc(8);
          header[0] = type;
          header.writeUInt32BE(data.length, 4);
          stream.write(Buffer.concat([header, data]));
        });
      }
      child.on("close", status => { code = status; stream.end(); });
      if (!stdin) child.stdin.end();
      return Duplex.from({ readable: stream, writable: child.stdin });
    },
    inspect: async () => ({ ExitCode: code }),
  };
}

async function archive(header, data) {
  const pack = tar.pack();
  pack.entry(header, data);
  pack.finalize();
  return buffer(pack);
}

test("mount HTTP selection, permissions, streaming, archives and path containment", async t => {
  process.env.API_TOKEN = "";
  const dir = mkdtempSync(join(tmpdir(), "mount-files-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const roots = new Map(["/work/workspace", "/work/mounts/source", "/work/mounts/notes"]
    .map(name => [name, join(dir, name)]));
  for (const value of roots.values()) mkdirSync(value, { recursive: true });
  const a = randomUUID(), b = randomUUID();
  const mock = (key, fn) => t.mock.method(Docker.prototype, key, fn);
  mock("listVolumes", async () => ({ Volumes: [a, b].map(id => ({
    Name: "ws-" + id, Labels: { "agent-sandbox.volume": id },
  })) }));
  mock("listContainers", async () => []);
  mock("createVolume", async () => {});
  mock("createContainer", async spec => ({
    id: spec.name, start: async () => {}, remove: async () => {},
  }));
  const { modem } = new Docker();
  mock("getContainer", name => ({
    modem, inspect: async () => ({ Id: name, State: { Running: true } }),
    exec: async spec => localExec(roots, spec),
  }));
  let server;
  t.mock.method(express.application, "listen", function () {
    server = createServer(this).listen(0, "127.0.0.1");
    return server;
  });
  await import("../src/server.js");
  t.after(() => server.close());
  if (!server.listening) await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  const post = (path, body) => fetch(url + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const mounts = [{ volume: a, path: "source" }, { volume: b, path: "notes", readOnly: false, lock: false }];
  const fields = { agent: "echo", model: "echo/default" };
  const response = await post("/sessions", { ...fields, mounts });
  assert.equal(response.status, 201);
  const session = await response.json();
  assert.deepEqual(session.mounts, [mounts[1], { ...mounts[0], readOnly: true, lock: true }]);
  const path = "/sessions/" + session.id;
  assert.deepEqual((await (await fetch(url + path)).json()).mounts, session.mounts);
  assert.equal((await post(path + "/forks", { mounts: [], beforeTurnId: "a".repeat(24) })).status, 400);
  const get = query => fetch(url + path + "/files?" + query);
  const put = (query, body = "data") => fetch(url + path + "/files?" + query, {
    method: "PUT", headers: { "content-type": "application/octet-stream" }, body,
  });
  const target = "mount=notes&path=";
  assert.equal((await get("mount=unknown")).status, 404);
  assert.equal((await get("mount=notes&mount=source")).status, 400);
  assert.equal((await put("mount=source&path=a")).status, 403);
  assert.equal((await put("mount=source&path=.&tar=1")).status, 403);
  assert.equal((await get(target + "../source")).status, 400);
  assert.equal((await get(target + "missing")).status, 404);
  assert.equal((await get(target + ".")).status, 400);
  const sessions = await import("../src/session.js");
  await sessions.withLock(session.id, async () => {
    assert.equal((await get("path=foo")).status, 409);
    assert.equal((await put("path=foo")).status, 409);
    assert.equal((await put(target + "unlocked")).status, 204);
    assert.equal(await (await get(target + "unlocked")).text(), "data");
  });
  await sessions.withFile(session.id, undefined, false, async () => {
    const conflict = await post(path + "/messages", { prompt: "busy" });
    assert.equal(conflict.status, 409);
    assert.match(conflict.headers.get("content-type"), /application\/json/);
  });
  const bytes = Buffer.alloc(180000, 239);
  assert.equal((await put(target + "dir/a.bin", bytes)).status, 204);
  const result = await get(target + "dir/a.bin");
  assert.equal(result.status, 200);
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
  assert.equal((await get("path=dir/a.bin")).status, 404);
  const ls = await (await fetch(url + path + "/ls?mount=notes&path=dir")).json();
  assert.equal(ls.path, "/work/mounts/notes/dir");
  assert.ok(ls.entries.some(line => line.endsWith("a.bin")));
  const cli = createClient({ server: url });
  const local = join(dir, "local");
  const pulled = join(dir, "pulled");
  mkdirSync(join(local, "nested"), { recursive: true });
  mkdirSync(pulled);
  writeFileSync(join(local, "nested", "café.txt"), "hello");
  writeFileSync(join(local, "empty"), "");
  await seedFiles(cli, session.id, local);
  await pullRemote(cli, session.id, pulled);
  assert.equal(readFileSync(join(pulled, "nested", "café.txt"), "utf8"), "hello");
  assert.equal(readFileSync(join(pulled, "empty")).length, 0);
  assert.throws(() => readFileSync(join(pulled, "dir/a.bin")), { code: "ENOENT" });
  const fileTar = await get(target + "dir/a.bin&tar=1");
  assert.equal(fileTar.status, 200);
  assert.equal((await put(target + "copy&tar=1", Buffer.from(await fileTar.arrayBuffer()))).status, 204);
  assert.deepEqual(readFileSync(join(roots.get("/work/mounts/notes"), "copy/a.bin")), bytes);
  const source = roots.get("/work/mounts/source");
  const notes = roots.get("/work/mounts/notes");
  writeFileSync(join(source, "book"), "original");
  assert.equal(await (await get("mount=source&path=book")).text(), "original");
  const tarResponse = await get("mount=source&tar=1");
  assert.equal(tarResponse.status, 200);
  const data = Buffer.from(await tarResponse.arrayBuffer());
  assert.equal((await put(target + "sub&tar=1", data)).status, 204);
  assert.equal(readFileSync(join(notes, "sub/source/book"), "utf8"), "original");
  assert.equal((await put("path=primary", "hello")).status, 204);
  assert.equal(await (await get("path=primary")).text(), "hello");
  symlinkSync(source, join(notes, "link"));
  symlinkSync(join(source, "book"), join(notes, "shortcut"));
  for (const name of ["link/book", "shortcut"]) {
    assert.equal((await get(target + name)).status, 400);
    assert.equal((await get(target + name + "&tar=1")).status, 400);
    assert.equal((await put(target + name)).status, 400);
  }
  for (const header of [{ name: "link/book" }, { name: "../source/book" }, { name: "/book" },
    { name: "book", type: "symlink", linkname: "../source/book" }, { name: "hard", type: "link", linkname: "book" }]) {
    const data = await archive(header, header.type ? undefined : "changed");
    assert.equal((await put(target + ".&tar=1", data)).status, 400);
  }
  assert.equal(readFileSync(join(source, "book"), "utf8"), "original");
});

import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Docker from "dockerode";
import { installedProfiles, profileLabel, repository } from "../src/profiles.js";
import { config } from "../src/config.js";
import * as sandbox from "../src/sandbox.js";
import { createClient as browser } from "../public/api.js";
import { createClient as cli } from "../cli/api.js";

const base = config.sandbox.image;
const image = (name, tag = repository(base) + ":" + name) => ({
  Id: "sha256:" + name, Labels: { [profileLabel]: name }, RepoTags: [tag],
});

test("discovery requires a matching local tag and label and reserves the base", () => {
  const repo = "registry:5000/team/agent";
  const images = [
    image("reader", repo + ":reader"), image("other", "other:other"),
    image("mismatch", repo + ":docs"), image("base", repo + ":base"),
    image("default", repo + ":default"), image("Bad", repo + ":Bad"),
    { RepoTags: [repo + ":untagged"], Labels: null }, { ...image("old"), RepoTags: null },
  ];
  assert.deepEqual([...installedProfiles(images, repo + ":base")], [
    ["default", repo + ":base"], ["reader", "sha256:reader"],
  ]);
});

test("session profiles scope workers, survive reconciliation and follow local rebuilds", async t => {
  const containers = new Map(), volumes = new Map();
  const images = [];
  const mock = (name, handler) => t.mock.method(Docker.prototype, name, handler);
  mock("listImages", async ({ filters }) => {
    assert.deepEqual(JSON.parse(filters), { label: [profileLabel] });
    return images;
  });
  mock("createVolume", async v => volumes.set(v.Name, v));
  mock("getVolume", name => ({ remove: async () => volumes.delete(name) }));
  mock("listVolumes", async ({ filters }) => {
    const [key, value] = JSON.parse(filters).label[0].split("=");
    return { Volumes: [...volumes.values()].filter(v => v.Labels[key] === value) };
  });
  mock("listContainers", async () => [...containers.values()]);
  const cleanups = [];
  mock("createContainer", async spec => {
    if (spec.Entrypoint) {
      cleanups.push(spec);
      return { start: async () => {}, wait: async () => ({ StatusCode: 0 }), remove: async () => {} };
    }
    assert.ok(!containers.has(spec.name));
    const record = { ...spec, Id: spec.name };
    containers.set(spec.name, record);
    return { id: spec.name, start: async () => { record.State = "running"; } };
  });
  mock("getContainer", name => ({
    inspect: async () => {
      if (!containers.has(name)) throw Object.assign(new Error(), { statusCode: 404 });
      return { Id: name, State: { Running: containers.get(name).State === "running" } };
    },
    remove: async () => containers.delete(name),
    putArchive: async pack => pack.resume(),
    exec: async () => ({
      start: async () => Readable.from([]), inspect: async () => ({ ExitCode: 0 }),
    }),
  }));
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  const sessions = await import("../src/session.js?profiles");
  assert.deepEqual(await sandbox.listProfiles(), [{ name: "default" }]);
  for (const name of [null, 42, {}, "", "reader", "agent-sandbox:reader", "../reader", "A"]) {
    await assert.rejects(sessions.create("dsh", "deepseek-flash", null, name), { status: 400 });
  }
  assert.equal(volumes.size, 0);
  images.push(image("reader"));
  assert.deepEqual(await sandbox.listProfiles(), [{ name: "default" }, { name: "reader" }]);
  const root = await sessions.create("dsh", "deepseek-flash");
  const reader = await sessions.create("dsh", "deepseek-flash", root.id, "reader");
  const peer = await sessions.create("dsh", "deepseek-flash", root.id, "reader");
  assert.equal(reader.worker, peer.worker);
  assert.notEqual(root.worker, reader.worker);
  assert.equal(containers.size, 2);
  const name = "dsh-workspace-" + root.id;
  const normal = containers.get(name), special = containers.get(name + "-reader");
  assert.equal(normal.Image, base);
  assert.equal(special.Image, images[0].Id);
  assert.equal(special.Labels[profileLabel], "reader");
  assert.notEqual(normal.HostConfig.Binds[0], special.HostConfig.Binds[0]);
  assert.equal(normal.HostConfig.Binds[1], special.HostConfig.Binds[1]);
  await sessions.withLock(root.id, async () => {
    await assert.rejects(sessions.withLock(reader.id, async () => {}), { status: 409 });
  });
  const echo = await sessions.create("echo", "echo/default", root.id, "reader");
  assert.equal(containers.get(echo.containerId).Image, images[0].Id);
  special.State = "exited";
  images.pop();
  const restored = await import("../src/session.js?profiles-restart");
  await restored.reconcile();
  assert.equal(restored.get(echo.id).profile, "reader");
  assert.equal(restored.publicView(restored.get(reader.id)).containerRunning, false);
  assert.equal(restored.publicView(restored.get(root.id)).containerRunning, true);
  await assert.rejects(restored.ensureRunning(reader.id), { status: 503 });
  assert.equal(containers.get(special.name), special);
  await restored.destroy(reader.id);
  assert.equal(cleanups.length, 1);
  assert.equal(cleanups[0].HostConfig.NetworkMode, "none");
  assert.deepEqual(cleanups[0].HostConfig.Binds, [special.HostConfig.Binds[0]]);
  assert.deepEqual(cleanups[0].Cmd, ["-rf", "--", "/work/.dsh-sessions/" + reader.id]);
  images.push({ ...image("reader"), Id: "sha256:rebuilt" });
  await restored.ensureRunning(peer.id);
  assert.equal(containers.get(special.name).Image, "sha256:rebuilt");
  images.pop();
  await restored.destroy(peer.id);
  await restored.destroy(echo.id);
  assert.equal(containers.size, 1);
  assert.equal(containers.get(name), normal);
  assert.equal((await sandbox.listManagedVolumes())[0].id, root.id);
});

test("CLI and web clients send the profile only when specified", async t => {
  const profiles = [{ name: "reader" }];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(opts.headers.authorization, "Bearer test");
    if (url.endsWith("/profiles")) return Response.json({ profiles });
    return Response.json(JSON.parse(opts.body));
  });
  for (const client of [cli({ server: "http://localhost", token: "test" }), browser(() => "test")]) {
    assert.deepEqual(await client.listProfiles(), profiles);
    const original = { agent: "dsh", model: "deepseek-flash" };
    assert.deepEqual(await client.createSession(original.agent, original.model), original);
    assert.deepEqual(await client.createSession(original.agent, original.model, "ws", "reader"),
      { ...original, volume: "ws", profile: "reader" });
  }
});

test("build helper orders images, supports selective builds and rejects collisions", t => {
  const dir = mkdtempSync(join(tmpdir(), "build-profiles-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "docker"), '#!/bin/sh\necho "$*" >&2\n', { mode: 0o755 });
  const run = (args, tag = "base") => spawnSync("./bin/build-sandboxes.sh", args, {
    encoding: "utf8", env: { PATH: dir + ":" + process.env.PATH, SANDBOX_IMAGE: "host:5000/agent:" + tag },
  });
  const all = run([]);
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stderr, /^build -t host:5000\/agent:base sandbox\n/);
  assert.match(all.stderr, /build --build-arg BASE_IMAGE=host:5000\/agent:base -t host:5000\/agent:reader sandbox\/profiles\/reader/);
  assert.equal(run(["default"]).stderr.trim(), "build -t host:5000/agent:base sandbox");
  assert.match(run(["reader"]).stderr, /^image inspect /);
  assert.equal(run(["../reader"]).status, 1);
  assert.equal(run(["reader"], "reader").status, 1);
});

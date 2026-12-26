import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Docker from "dockerode";
import { normalizeMounts, mountKey, storedMounts } from "../src/mounts.js";
import * as volumes from "../src/volume.js";
import * as sessions from "../src/session.js";

test("validate named mounts, apply defaults and canonicalize only physical worker options", () => {
  const primary = randomUUID();
  const a = { path: "A", volume: randomUUID() };
  const b = { path: "b-2", volume: randomUUID(), readOnly: false, lock: false };
  const mounts = normalizeMounts([b, a], primary);
  assert.deepEqual(mounts, [{ ...a, readOnly: true, lock: true }, b]);
  assert.equal(mountKey(mounts), mountKey(normalizeMounts([a, { ...b, lock: true }])));
  assert.notEqual(mountKey(mounts), mountKey(normalizeMounts([a, { ...b, readOnly: true }])));
  assert.notEqual(mountKey(mounts), mountKey(normalizeMounts([a, { ...b, path: "other" }])));
  assert.deepEqual(storedMounts({}), []);
  assert.equal(storedMounts({ "agent-sandbox.mounts": "{" }), null);
  for (const invalid of [null, {}, [null], Array(17).fill(a), [a, { ...b, path: a.path }],
    [a, { ...b, volume: a.volume }], [{ ...a, volume: primary }], [{ ...b, volume: "host" }],
    [{ ...b, readOnly: 0 }], [{ ...b, lock: "false" }], [{ ...a, source: "/tmp" }],
    ...[".", "..", "/foo", "a/b", "a:b", "a\\b", "x".repeat(64), ""].map(path => [{ ...a, path }])]) {
    assert.throws(() => normalizeMounts(invalid, primary), { status: 400 });
  }
});

test("shared readers, exclusive writers, opt-out, targeted file locks and volume lifecycle", async t => {
  const storage = new Map(), containers = new Map();
  const mock = (key, fn) => t.mock.method(Docker.prototype, key, fn);
  mock("listVolumes", async ({ filters }) => {
    const [key, val] = JSON.parse(filters).label[0].split("=");
    return { Volumes: [...storage.values()].filter(v => v.Labels[key] === val) };
  });
  mock("createVolume", async v => storage.set(v.Name, v));
  mock("getVolume", name => ({ remove: async () => storage.delete(name) }));
  mock("listContainers", async () => [...containers.values()]);
  mock("createContainer", async spec => {
    if (!spec.name) {
      assert.match(spec.HostConfig.Binds[0], /^ws-.*:\/work\/workspace$/);
      return { remove: async () => {} };
    }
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
  }));
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  const create = mounts => sessions.create("echo", "echo/default", null, "default", mounts);
  const owner = await create();
  const mount = { path: "source", volume: owner.id };
  const read = await create([mount]);
  const peer = await create([mount]);
  const writable = { ...mount, readOnly: false };
  const writer = await create([writable]);
  const unlocked = await create([{ ...writable, lock: false }]);
  const noop = async () => {};
  const run = (s, fn = noop) => sessions.withLock(s.id, fn);
  const file = (s, write, fn = noop, name = "source") => sessions.withFile(s.id, name, write, fn);
  const blocked = promise => assert.rejects(promise, { status: 409 });
  await assert.rejects(create([{ ...mount, volume: randomUUID() }]), { status: 404 });
  assert.equal(storage.size, 5);
  assert.deepEqual(containers.get(read.containerId).HostConfig.Mounts, [{
    Source: "ws-" + owner.id, Target: "/work/mounts/source", ReadOnly: true,
    Type: "volume", VolumeOptions: { NoCopy: true },
  }]);
  assert.equal(containers.get(writer.containerId).HostConfig.Mounts[0].ReadOnly, false);
  await run(read, async () => {
    await run(peer, async () => {
      await blocked(run(owner));
      await blocked(run(writer));
      // Failed multi-volume acquisition did not lock the writer's primary.
      await sessions.withFile(writer.id, undefined, true, noop);
    });
    await blocked(file(writer, true));
    await file(writer, false);
    await run(unlocked);
    await file(unlocked, true);
    await assert.rejects(file(read, true), { status: 403 });
  });
  await run(unlocked, () => run(owner));
  await run(owner, async () => {
    await blocked(file(read, false));
    await blocked(run(peer));
    await file(unlocked, true);
  });
  await file(writer, true, async () => {
    await blocked(run(read));
    await blocked(file(writer, false));
    await blocked(sessions.destroy(writer.id, { force: true }));
  });
  await assert.rejects(file(writer, true, async () => { throw new Error("failed"); }), /failed/);
  await run(owner);
  const restored = await import("../src/session.js?mounts");
  await restored.reconcile();
  assert.deepEqual(restored.get(unlocked.id).mounts, unlocked.mounts);
  containers.get(writer.containerId).State = "exited";
  await restored.ensureRunning(writer.id);
  assert.equal(containers.get(writer.containerId).HostConfig.Mounts[0].ReadOnly, false);
  await restored.destroy(owner.id);
  assert.ok(storage.has("ws-" + owner.id));
  for (const s of [read, peer, writer]) await restored.destroy(s.id);
  assert.deepEqual(volumes.referencingSessions(owner.id, restored.list()), [unlocked.id]);
  await blocked(volumes.remove(owner.id, restored.list()));
  await restored.destroy(unlocked.id);
  const release = await volumes.reserve([owner.id]);
  await blocked(volumes.remove(owner.id, []));
  release();
  await volumes.remove(owner.id, []);
  assert.equal(storage.size, 0);
});

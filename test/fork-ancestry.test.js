import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import Docker from "dockerode";
import tar from "tar-stream";
import { config } from "../src/config.js";
import { repository } from "../src/profiles.js";

const native = "session-" + randomUUID();
const forkNative = "session-" + randomUUID();
function dshArchive(id) {
  const pack = tar.pack();
  const records = [{ id }];
  for (const seq of id === native ? [1, 3] : [1]) {
    records.push({
      type: "user/message", surfaceOp: "append", seq, time: 1000,
      data: { source: { kind: "user" }, content: [{ type: "text", text: "same" }] },
    }, { type: "turn/end", seq: seq + 1, data: { reason: { kind: "completed" } } });
  }
  pack.entry({ name: `sessions/work/${id}/session.jsonl` }, records.map(r => JSON.stringify(r)).join("\n") + "\n");
  pack.finalize();
  return pack;
}

// Keep registrations across registry reloads, independent of the worker.
// Stub the Docker side of each agent's native history and fork operations.
function mockDocker(t) {
  t.mock.method(Docker.prototype, "listImages", async () => [{
    Id: "reader-id", Labels: { "agent-sandbox.profile": "reader" }, RepoTags: [repository(config.sandbox.image) + ":reader"],
  }]);
  const volumes = new Map();
  t.mock.method(Docker.prototype, "createVolume", async volume => {
    volumes.set(volume.Name, structuredClone(volume));
  });
  t.mock.method(Docker.prototype, "getVolume", name => ({ remove: async () => volumes.delete(name) }));
  t.mock.method(Docker.prototype, "listVolumes", async ({ filters }) => {
    const [key, value] = JSON.parse(filters).label[0].split("=");
    return { Volumes: [...volumes.values()].filter(v => v.Labels[key] === value) };
  });
  t.mock.method(Docker.prototype, "listContainers", async () => []);
  t.mock.method(Docker.prototype, "getContainer", name => ({
    inspect: async () => ({ Id: name, State: { Running: true } }),
    remove: async () => {},
    getArchive: async ({ path }) => dshArchive(path.includes(name.split("-workspace-")[1].slice(0, 36)) ? native : forkNative),
    putArchive: async pack => pack.resume(),
    async exec({ Cmd }) {
      let result = null;
      if (Cmd.includes("export")) {
        result = {
          info: { id: Cmd.at(-1) },
          messages: [1, 2].map(id => ({
            info: { id: String(id), role: "user", time: { created: 1000 } }, parts: [],
          })),
        };
      } else if (Cmd.includes("fork")) {
        result = forkNative;
      } else if (Cmd.includes("--input-type=module") && name.startsWith("opencode-")) {
        result = { id: "ses_" + randomUUID().replaceAll("-", "") };
      }
      return {
        start: async () => Readable.from([Buffer.from(JSON.stringify(result) + "\n")]),
        inspect: async () => ({ ExitCode: 0 }),
      };
    },
  }));
  t.mock.method(globalThis, "fetch", async (_, options) => options.method === "DELETE"
    ? new Response(null, { status: 204 })
    : Response.json({ opencode: { models: { test: { cost: { input: 0, output: 0 } } } } }));
  return volumes;
}

const agents = [["dsh", "deepseek-flash"], ["opencode", "opencode/test"]];
for (const [agent, model, profile] of agents.flatMap(pair => [[...pair, "default"], [...pair, "reader"]])) {
  test(`${agent} (${profile}) retains immediate fork ancestry through parent deletion and worker loss`, async t => {
    const volumes = mockDocker(t);
    const sessions = await import(`../src/session.js?create=${agent}-${profile}`);
    const mounts = profile === "reader"
      ? [{ path: "library", volume: randomUUID(), readOnly: false, lock: false }] : [];
    for (const { volume } of mounts) {
      volumes.set("ws-" + volume, { Name: "ws-" + volume,
        Labels: { "agent-sandbox.managed": "true", "agent-sandbox.volume": volume } });
    }
    const root = await sessions.create(agent, model, null, profile, mounts);
    const peer = await sessions.create(agent, model, root.id, profile, mounts.map(m => ({ ...m, lock: true })));
    if (mounts.length) {
      const other = await sessions.create(agent, model, root.id, profile);
      assert.notEqual(other.worker, root.worker);
      await sessions.destroy(other.id);
    }
    assert.equal(sessions.publicView(root).forkedFrom, null);
    assert.equal(sessions.publicView(peer).forkedFrom, null);
    root.agentSessionId = agent === "dsh" ? native : "ses_original";

    const [, second] = await sessions.listTurns(root.id);
    const child = await sessions.forkBefore(root.id, second.id);
    const fromRoot = { sessionId: root.id, beforeTurnId: second.id };
    assert.deepEqual(sessions.publicView(child).forkedFrom, fromRoot);

    const [first] = await sessions.listTurns(child.id);
    const grandchild = await sessions.forkBefore(child.id, first.id);
    const fromChild = { sessionId: child.id, beforeTurnId: first.id };
    assert.deepEqual(sessions.publicView(grandchild).forkedFrom, fromChild);
    assert.equal(grandchild.worker, root.worker);
    assert.equal(peer.worker, root.worker);
    assert.equal(volumes.size, 5 + mounts.length); // one workspace and four registrations

    const restarted = await import(`../src/session.js?beforeDelete=${agent}-${profile}`);
    await restarted.reconcile();
    assert.deepEqual(restarted.publicView(restarted.get(child.id)).forkedFrom, fromRoot);
    assert.deepEqual(restarted.publicView(restarted.get(grandchild.id)).forkedFrom, fromChild);

    await restarted.destroy(child.id);
    assert.deepEqual(restarted.publicView(restarted.get(grandchild.id)).forkedFrom, fromChild);
    assert.equal(volumes.size, 4 + mounts.length);

    const restored = await import(`../src/session.js?restart=${agent}-${profile}`);
    await restored.reconcile();
    const listed = restored.list();
    assert.equal(listed.length, 3);
    assert.equal(listed.find(s => s.id === peer.id).forkedFrom, null);
    const fork = listed.find(s => s.id === grandchild.id);
    assert.equal(fork.profile, profile);
    assert.deepEqual(fork.mounts, mounts);
    assert.deepEqual(restored.get(peer.id).mounts, mounts.map(m => ({ ...m, lock: true })));
    assert.equal(restored.get(peer.id).worker, restored.get(fork.id).worker);
    assert.equal(fork.volume, root.id);
    assert.equal(fork.containerRunning, false);
    assert.deepEqual(fork.forkedFrom, fromChild);
    assert.deepEqual(restored.publicView(restored.get(fork.id)), fork);
  });
}

test("legacy and partial registrations have unknown ancestry", async t => {
  const volumes = mockDocker(t);
  const sessions = await import("../src/session.js?legacy");
  const workspace = randomUUID();
  for (const extra of [{}, { "agent-sandbox.fork-parent": workspace },
    { "agent-sandbox.fork-parent": workspace, "agent-sandbox.fork-before-turn": "invalid" }]) {
    const id = randomUUID();
    volumes.set(id, { Labels: {
      "agent-sandbox.opencode-registration": "true", "agent-sandbox.session": id,
      "agent-sandbox.volume": workspace, ...extra,
    } });
  }
  await sessions.reconcile();
  assert.ok(sessions.list().every(s => s.profile === "default"));
  assert.deepEqual(sessions.list().map(s => s.forkedFrom), [null, null, null]);
});

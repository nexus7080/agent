import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import Docker from "dockerode";
import express from "express";

test("profile API and CLI expose names only and reject image or fork overrides", async t => {
  process.env.API_TOKEN = "test-token";
  process.env.SANDBOX_IMAGE = "agent-sandbox:latest";
  t.mock.method(Docker.prototype, "listVolumes", async () => ({ Volumes: [] }));
  t.mock.method(Docker.prototype, "listContainers", async () => []);
  t.mock.method(Docker.prototype, "listImages", async () => [{
    Id: "local-reader", RepoTags: ["agent-sandbox:reader"], Labels: { "agent-sandbox.profile": "reader" },
  }]);
  t.mock.method(Docker.prototype, "createVolume", async () => {});
  t.mock.method(Docker.prototype, "createContainer", async spec => ({
    id: spec.name, start: async () => {},
  }));

  // Exercise the real routes on an ephemeral loopback port.
  let server;
  t.mock.method(express.application, "listen", function () {
    server = createServer(this).listen(0, "127.0.0.1");
    return server;
  });
  await import("../src/server.js");
  t.after(() => server.close());
  if (!server.listening) await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  const request = (path, body) => fetch(url + path, {
    headers: { authorization: "Bearer test-token", "content-type": "application/json" },
    method: body ? "POST" : "GET",
    body: JSON.stringify(body),
  });
  assert.equal((await fetch(url + "/profiles")).status, 401);
  assert.deepEqual(await (await request("/profiles")).json(), {
    default: "default", profiles: [{ name: "default" }, { name: "reader" }],
  });
  const result = await promisify(execFile)(process.execPath, [
    "cli/agent.js", "profiles", "--server", url, "--token", "test-token",
  ]);
  assert.equal(result.stdout.trim(), "default\nreader");
  const fields = { agent: "echo", model: "echo/default" };
  for (const extra of [{ image: "alpine" }, { profile: null }, { profile: "agent-sandbox:reader" }]) {
    assert.equal((await request("/sessions", { ...fields, ...extra })).status, 400);
  }
  for (const profile of [undefined, "reader"]) {
    const response = await request("/sessions", { ...fields, profile });
    assert.equal(response.status, 201);
    const created = await response.json();
    assert.equal(created.profile, profile ?? "default");
    const path = "/sessions/" + created.id;
    assert.equal((await (await request(path)).json()).profile, created.profile);
    assert.equal((await request(path + "/forks", {
      beforeTurnId: "a".repeat(24), profile: "reader",
    })).status, 400);
  }
  const { sessions } = await (await request("/sessions")).json();
  assert.deepEqual(sessions.map(s => s.profile), ["default", "reader"]);
});

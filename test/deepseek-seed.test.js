import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const proxy = fileURLToPath(new URL("../auth-proxy/index.js", import.meta.url));
const admin = "test-admin-only";
const manual = "sk-manual-test";
const startup = "sk-startup-test";
const route = "/deepseek/11111111-1111-4111-8111-111111111111/v1/messages";

async function withProxy(key, upstream, check) {
  const child = spawn(process.execPath, [proxy], {
    env: {
      PROXY_PORT: "0", PROXY_ADMIN_TOKEN: admin, DEEPSEEK_UPSTREAM_BASE_URL: upstream,
      ...(key !== undefined && { DEEPSEEK_API_KEY: key }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  let logs = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", chunk => { logs += chunk; });
  }
  try {
    let url;
    for await (const line of createInterface({ input: child.stdout })) {
      const match = line.match(/listening on (\d+)/);
      if (match) {
        url = `http://127.0.0.1:${match[1]}`;
        break;
      }
    }
    assert.ok(url, "proxy failed to start");
    await check(async (path, options) => fetch(url + path, { signal: AbortSignal.timeout(5000), ...options }));
  } finally {
    child.kill();
    await closed;
  }
  for (const secret of [key, admin, manual].filter(Boolean)) assert.ok(!logs.includes(secret));
  return logs;
}

test("missing, empty and invalid DeepSeek keys leave the proxy unseeded", async () => {
  for (const key of [undefined, "", "invalid-test-key", "sk-ant-oat01-test"]) {
    const logs = await withProxy(key, "http://127.0.0.1:1", async request => {
      assert.deepEqual(await (await request("/healthz")).json(), { ok: true, seeded: [] });
      assert.equal((await request(route, { method: "POST" })).status, 503);
    });
    assert.equal(logs.includes("Ignoring invalid DEEPSEEK_API_KEY"), Boolean(key));
  }
});

test("DeepSeek startup key, temporary admin override, restart and manual-only seeding", async t => {
  const received = [];
  const upstream = createServer((req, res) => {
    received.push(req.headers["x-api-key"]);
    res.end("ok");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => upstream.close());
  const url = `http://127.0.0.1:${upstream.address().port}`;
  async function send(request) {
    assert.deepEqual(await (await request("/healthz")).json(), { ok: true, seeded: ["deepseek"] });
    assert.equal(await (await request(route, { method: "POST" })).text(), "ok");
  }
  async function override(request) {
    const put = token => request("/_admin/token", {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ provider: "deepseek", accessToken: manual }),
    });
    assert.equal((await put("wrong")).status, 401);
    assert.equal((await put(admin)).status, 200);
    await send(request);
  }
  const logs = await withProxy(startup, url, async request => {
    await send(request);
    await override(request);
  });
  assert.doesNotMatch(logs, /no credentials yet/);
  await withProxy(startup, url, send);
  await withProxy(undefined, url, override);
  assert.deepEqual(received, [startup, manual, startup, manual]);
});

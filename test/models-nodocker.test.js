/**
 * Model discovery plumbing. No Docker, no credential, no network.
 *
 * What is worth pinning here is the caching policy rather than any particular
 * model list: a list that goes stale for ten minutes is fine, and a FAILURE
 * that sticks for ten minutes is not — an operator who seeds a credential
 * expects GET /agents to recover on the next call, not after a TTL.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { withCache, clearCache, LISTING_SESSION } from "../src/models.js";

test("withCache - a hit is served without calling again", async () => {
  clearCache();
  let calls = 0;
  const fn = async () => ++calls;

  assert.equal(await withCache("agent-a", fn), 1);
  assert.equal(await withCache("agent-a", fn), 1);
  assert.equal(calls, 1);
});

test("withCache - keys do not collide across agents", async () => {
  clearCache();
  assert.equal(await withCache("agent-a", async () => "a"), "a");
  assert.equal(await withCache("agent-b", async () => "b"), "b");
  assert.equal(await withCache("agent-a", async () => "changed"), "a");
});

test("withCache - failures are not cached", async () => {
  clearCache();
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls === 1) throw new Error("no credential seeded");
    return ["recovered"];
  };

  await assert.rejects(() => withCache("agent-c", flaky), /no credential seeded/);
  // The retry must reach the upstream rather than replaying the failure.
  assert.deepEqual(await withCache("agent-c", flaky), ["recovered"]);
  assert.equal(calls, 2);
});

test("withCache - clearCache() forces a refetch", async () => {
  clearCache();
  let calls = 0;
  const fn = async () => ++calls;

  await withCache("agent-d", fn);
  clearCache();
  assert.equal(await withCache("agent-d", fn), 2);
});

test("the listing session id is not a UUID", () => {
  // Session ids are validated as UUIDs everywhere they name a real session, so
  // the orchestrator's own listing id cannot be mistaken for one — and cannot
  // collide with a sandbox's counter in auth-proxy.
  assert.doesNotMatch(LISTING_SESSION, /^[0-9a-f-]{36}$/i);
});

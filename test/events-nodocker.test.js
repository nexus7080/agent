/**
 * Event bus: replay buffer + fan-out.
 *
 * No Docker and no server — src/events.js is pure state, which is most of why
 * it is its own module.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import * as events from "../src/events.js";
import { config } from "../src/config.js";

function fresh(id) {
  events.drop(id);
  return id;
}

test("replay returns nothing for a session that never ran", () => {
  const id = fresh("s-empty");
  assert.deepEqual(events.replay(id), { events: [], truncated: false });
});

test("turn_start clears the buffer, so replay starts at a turn boundary", () => {
  const id = fresh("s-boundary");
  events.publish(id, { type: "turn_start", agent: "claude" });
  events.publish(id, { type: "text", text: "first turn" });
  events.publish(id, { type: "turn_end", exitCode: 0 });

  events.publish(id, { type: "turn_start", agent: "claude" });
  events.publish(id, { type: "text", text: "second turn" });

  const { events: buffered } = events.replay(id);
  assert.equal(buffered.length, 2);
  assert.equal(buffered[0].type, "turn_start");
  assert.equal(buffered[1].text, "second turn");
});

test("subscribers receive events live, and stop on unsubscribe", () => {
  const id = fresh("s-fanout");
  const a = [];
  const b = [];
  const offA = events.subscribe(id, (e) => a.push(e));
  const offB = events.subscribe(id, (e) => b.push(e));

  events.publish(id, { type: "text", text: "both" });
  assert.equal(events.subscriberCount(id), 2);

  offB();
  events.publish(id, { type: "text", text: "only a" });

  assert.deepEqual(a.map((e) => e.text), ["both", "only a"]);
  assert.deepEqual(b.map((e) => e.text), ["both"]);
  offA();
});

test("a throwing subscriber cannot break the turn for the others", () => {
  const id = fresh("s-hostile");
  const seen = [];
  const off1 = events.subscribe(id, () => {
    throw new Error("wedged watcher");
  });
  const off2 = events.subscribe(id, (e) => seen.push(e));

  assert.doesNotThrow(() => events.publish(id, { type: "text", text: "ok" }));
  assert.equal(seen.length, 1);
  off1();
  off2();
});

test("the byte cap drops oldest-first and reports truncation", () => {
  const id = fresh("s-cap");
  const big = "x".repeat(Math.ceil(config.limits.eventBufferBytes / 4));

  events.publish(id, { type: "turn_start" });
  for (let i = 0; i < 12; i++) events.publish(id, { type: "text", text: big, seq: i });

  const { events: buffered, truncated } = events.replay(id);
  assert.equal(truncated, true, "truncation must be reported, not silent");
  // Oldest went first: turn_start is gone and the newest event survives.
  assert.equal(buffered.at(-1).seq, 11);
  assert.ok(!buffered.some((e) => e.type === "turn_start"));
});

test("drop forgets a session entirely", () => {
  const id = fresh("s-drop");
  events.publish(id, { type: "text", text: "here" });
  assert.equal(events.replay(id).events.length, 1);
  events.drop(id);
  assert.deepEqual(events.replay(id), { events: [], truncated: false });
});

test("unsubscribing the last watcher keeps buffered history", () => {
  const id = fresh("s-keep");
  events.publish(id, { type: "turn_start" });
  const off = events.subscribe(id, () => {});
  off();
  // The history is the point of the buffer; it must outlive the watcher.
  assert.equal(events.replay(id).events.length, 1);
  events.drop(id);
});

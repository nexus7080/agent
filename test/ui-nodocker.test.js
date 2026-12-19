/**
 * The two pieces of the web UI that are logic rather than DOM.
 *
 * Both modules are browser code with no browser dependency, which is why they
 * are importable here at all — and keeping them that way is the point of the
 * split.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { parseFrame } from "../public/sse.js";
import { mergeReplay } from "../public/transcript.js";

// ---------------------------------------------------------------------------
// parseFrame — the browser's copy of cli/sse.js
// ---------------------------------------------------------------------------

test("parseFrame - event name and JSON data become one object", () => {
  assert.deepEqual(parseFrame('event: text\ndata: {"text":"hi"}'), [{ type: "text", text: "hi" }]);
});

test("parseFrame - the data's own type wins over the event name", () => {
  // The server writes both, and `data` is the authority — cli/sse.js spreads it
  // over the name for exactly this reason.
  assert.deepEqual(parseFrame('event: message\ndata: {"type":"error","message":"x"}'), [
    { type: "error", message: "x" },
  ]);
});

test("parseFrame - heartbeat comments carry no data and yield nothing", () => {
  assert.deepEqual(parseFrame(":heartbeat"), []);
  assert.deepEqual(parseFrame(""), []);
});

test("parseFrame - a comment interleaved with a real frame does not break it", () => {
  assert.deepEqual(parseFrame(':heartbeat\nevent: system\ndata: {"subtype":"init"}'), [
    { type: "system", subtype: "init" },
  ]);
});

test("parseFrame - multi-line data is rejoined before parsing", () => {
  assert.deepEqual(parseFrame('event: text\ndata: {"text":\ndata: "two lines"}'), [
    { type: "text", text: "two lines" },
  ]);
});

test("parseFrame - non-JSON data degrades to a raw event rather than throwing", () => {
  assert.deepEqual(parseFrame("event: text\ndata: not json"), [{ type: "raw", payload: "not json" }]);
});

// ---------------------------------------------------------------------------
// mergeReplay — reconciling one replayed turn with local history
// ---------------------------------------------------------------------------

const turn = (n) => [
  { type: "turn_start", agent: "claude", model: "m", firstTurn: n === 1 },
  { type: "text", text: `turn ${n}` },
  { type: "turn_end", exitCode: 0 },
];

test("mergeReplay - reattaching to a turn we already have adds nothing", () => {
  const history = [...turn(1), ...turn(2)];
  assert.deepEqual(mergeReplay(history, turn(2)), history);
});

test("mergeReplay - a turn we missed entirely is appended, keeping older history", () => {
  // The CLI ran turn 2 while this browser was closed. Turn 1 must survive.
  assert.deepEqual(mergeReplay(turn(1), turn(2)), [...turn(1), ...turn(2)]);
});

test("mergeReplay - a turn seen half-way is completed, not duplicated", () => {
  const partial = turn(2).slice(0, 2);
  assert.deepEqual(mergeReplay([...turn(1), ...partial], turn(2)), [...turn(1), ...turn(2)]);
});

test("mergeReplay - an empty history takes the replay whole", () => {
  assert.deepEqual(mergeReplay([], turn(1)), turn(1));
});

test("mergeReplay - an empty replay leaves history untouched", () => {
  assert.deepEqual(mergeReplay(turn(1), []), turn(1));
});

test("mergeReplay - a truncated replay missing its turn_start still splices", () => {
  // The byte cap drops oldest-first, so the replay can begin mid-turn. The
  // overlap is shorter, but it is still a suffix/prefix match.
  const truncated = turn(2).slice(1);
  assert.deepEqual(mergeReplay([...turn(1), ...turn(2).slice(0, 2)], truncated), [
    ...turn(1),
    ...turn(2),
  ]);
});

test("mergeReplay - identical adjacent turns do not collapse into one", () => {
  // Two turns with byte-identical events: the longest-first search matches the
  // whole replay against the tail, so a genuine repeat is NOT re-appended.
  // Recorded as the known cost of matching on content rather than on identity.
  const history = [...turn(1), ...turn(1)];
  assert.deepEqual(mergeReplay(history, turn(1)), history);
});

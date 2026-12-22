import test from "node:test";
import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import Docker from "dockerode";
import { runTurn } from "../src/agent.js";
import { normalize } from "../src/agents/dsh.js";
import * as events from "../src/events.js";

const sessionId = "11111111-1111-4111-8111-111111111111";
const session = { type: "session", sessionId: "session-" + sessionId };
const step = step => ({ type: "status", phase: "step_start", turn: 7, step });
const text = (text, truncated = false) => ({ type: "text", text, truncated });
const final = text => ({ type: "final", sessionId: session.sessionId, reason: { kind: "completed" }, text });

// Exercise the real runner and event bus with Docker's multiplexed stdout.
async function stream(t, lines, saved) {
  const commands = [];
  t.mock.method(Docker.prototype, "getContainer", () => ({
    async exec({ Cmd }) {
      commands.push(Cmd);
      const data = commands.length === 1 ? lines.map(e => JSON.stringify(e)).join("\n") : JSON.stringify(saved);
      const body = Buffer.from(data + "\n");
      const header = Buffer.alloc(8);
      header[0] = 1;
      header.writeUInt32BE(body.length, 4);
      return {
        async start() {
          return new Duplex({
            read() {
              this.push(header);
              this.push(body);
              this.push(null);
            },
            write(chunk, encoding, done) { done(); },
          });
        },
        async inspect() { return { ExitCode: 0 }; },
      };
    },
  }));
  const live = [];
  const off = events.subscribe(sessionId, event => live.push(event));
  t.after(() => { off(); events.drop(sessionId); });
  await runTurn({
    sessionId, agentName: "dsh", model: "deepseek-flash", prompt: "test", firstTurn: false,
    emit: event => events.publish(sessionId, event),
  });
  assert.equal(commands.length, saved ? 2 : 1);
  if (saved) assert.equal(commands[1].at(-4), "messages");
  assert.deepEqual(events.replay(sessionId), { events: live, truncated: false });
  assert.equal(live.at(-1).type, "turn_end");
  return live;
}

test("DSH restores a clipped UTF-8 block without repeating adjacent blocks or prior steps", async t => {
  const prefix = "a".repeat(8191);
  const full = prefix + "🌍</snippets>";
  const live = await stream(t, [
    session, step(1), text("before"), { type: "tool_call", callId: "a", tool: "shell" },
    step(2), text("start"), text(prefix, true), text("end"), final("start" + full + "end"),
  ]);
  const replies = live.filter(e => e.type === "text");
  assert.deepEqual(replies.map(e => e.text), ["before", "start", full, "end"]);
  assert.equal(replies[2].upstreamTruncated, true);
  assert.equal(replies[2].truncated, undefined);
  assert.equal(live.at(-2).type, "result");
});

test("DSH distinguishes earlier clipped messages sharing the same prefix as the final answer", async t => {
  const prefix = "x".repeat(8192);
  const live = await stream(t, [
    session, step(1), text(prefix, true), { type: "tool_call", callId: "a", tool: "shell" },
    step(2), text(prefix, true), final(prefix + "last"),
  ], { "7:1": [prefix + "first"] });
  assert.deepEqual(live.filter(e => e.type === "text").map(e => e.text), [prefix + "first", prefix + "last"]);
  assert.deepEqual(live.slice(3, 7).map(e => e.type), ["text", "tool_use", "system", "text"]);
});

test("DSH recovers a text event stripped by the whole-line cap", async t => {
  const answer = "\u0001".repeat(8000);
  const live = await stream(t, [session, step(1), { type: "text", truncated: true }, final(answer)]);
  assert.equal(live.find(e => e.type === "text").text, answer);
});

test("DSH flags unresolved truncation and never substitutes an unrelated final answer", async t => {
  const live = await stream(t, [session, step(1), text("part", true), final("other")], {});
  assert.equal(live.find(e => e.type === "text").truncated, true);
  assert.match(live.find(e => e.type === "error").message, /truncated/);
  for (const type of ["thinking", "tool_call", "tool_result"]) {
    assert.equal(normalize(JSON.stringify({ type, truncated: true }))[0].truncated, true);
  }
});

test("DSH recovers multiple clipped blocks in a step using their saved positions", async t => {
  const long = "x".repeat(8192);
  const blocks = [long + "one", "middle", long + "two"];
  const live = await stream(t, [
    session, step(1), text(long, true), text("middle"), text(long, true), final(blocks.join("")),
  ], { "7:1": blocks });
  assert.deepEqual(live.filter(e => e.type === "text").map(e => e.text), blocks);
});

test("DSH leaves an ordinary answer untouched and does not append the final summary", async t => {
  const live = await stream(t, [session, step(1), text("hello"), final("hello")]);
  assert.deepEqual(live.filter(e => e.type === "text"), [{ type: "text", role: "assistant", text: "hello" }]);
});

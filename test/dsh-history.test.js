import test from "node:test";
import assert from "node:assert/strict";
import tar from "tar-stream";
import { readArchive } from "../src/agents/dsh-history.js";
import { historyEvents } from "../public/transcript.js";

const root = "session-11111111-1111-4111-8111-111111111111";
const child = "session-22222222-2222-4222-8222-222222222222";
const text = text => ({ type: "text", text });
const prompt = (seq, kind = "user") => ({
  type: "user/message", surfaceOp: "append", seq, time: 1000,
  data: { source: { kind }, content: [text(kind === "user" ? "hello 👋" : "private")] },
});
const log = [
  { id: root },
  { type: "system/message", data: { message: { content: [text("private")] } } },
  prompt(2), prompt(3, "agent-instructions"),
  { ...prompt(4), surfaceOp: "replace" },
  { type: "assistant/message", data: {
    stream: [text("private")], message: { content: [{ type: "reasoning", text: "checking" }, { type: "tool_call" }] },
  } },
  { type: "tool/call", data: { name: "shell", callId: "a", arguments: '{"cmd":"pwd"}' } },
  { type: "tool/result", data: { message: { toolCallId: "a", content: [text("output")] }, meta: "private" } },
  { type: "assistant/message", data: { message: { content: [text("answer")] } } },
  { type: "turn/end", seq: 9, data: { reason: { kind: "completed" } } },
  prompt(10),
  { type: "tool/call", data: { name: "shell", callId: "b", arguments: "invalid" } },
  { type: "tool/result", data: { message: { toolCallId: "b", isError: true, content: [text("failed")] } } },
  { type: "turn/end", seq: 13, data: { reason: { kind: "cancelled" } } },
  prompt(14),
];

function archive(records = log) {
  const pack = tar.pack();
  const add = (name, lines) => pack.entry({ name }, lines.map(e => JSON.stringify(e)).join("\n") + '\n{"torn":');
  add("sessions/ignored.txt", [{ junk: true }]);
  add(`sessions/work/${child}/session.jsonl`, [{ id: child, origin: "subagent" }, prompt(1)]);
  add(`sessions/work/${root}/session.v10.jsonl`, records);
  add(`sessions/work/${root}/session.v2.jsonl`, [{ id: root }]);
  pack.finalize();
  return pack;
}

test("DSH archives recover the root without an ID, preserve fork boundaries and omit private records", async () => {
  const { turns } = await readArchive(archive(), null, true);
  assert.deepEqual(turns.map(t => [t.nativeId, t.boundary, t.status]), [
    ["2", null, "completed"], ["10", 9, "failed"], ["14", 13, "incomplete"],
  ]);
  assert.equal(turns[0].prompt, "hello 👋");
  assert.deepEqual(turns[0].events, [
    { type: "thinking", text: "checking" },
    { type: "tool_use", id: "a", name: "shell", input: { cmd: "pwd" } },
    { type: "tool_result", id: "a", isError: false, content: "output" },
    { type: "text", role: "assistant", text: "answer" },
  ]);
  assert.equal(turns[1].events[0].input, "invalid");
  assert.equal(turns[1].events[1].isError, true);
  assert.doesNotMatch(JSON.stringify(turns), /private/);
  const summary = await readArchive(archive(), root, false);
  assert.deepEqual(summary.turns, turns.map(({ events, ...turn }) => turn));
});

test("DSH rejects mismatched or malformed saved sessions", async () => {
  await assert.rejects(readArchive(archive([{ id: child }]), root, true));
  await assert.rejects(readArchive(archive([{ id: root }, { type: "user/message" }]), root, true));
});

test("UI preserves repeated prompts, order, and more than 400 native events", () => {
  const events = Array.from({ length: 405 }, () => text("output"));
  const rendered = historyEvents(["a", "b"].map(id => ({
    id, prompt: "same", status: "completed", events,
  })), { agent: "dsh", model: "deepseek-flash" });
  assert.equal(rendered.length, 814);
  assert.deepEqual(rendered.filter(e => e.prompt).map(e => e.turnId), ["a", "b"]);
  assert.equal(rendered.at(-1).status, "completed");
});

test("DSH transcript reads a stopped, reconciled worker without starting or touching it", async t => {
  const { default: Docker } = await import("dockerode");
  const sessions = await import("../src/session.js");
  const id = "77777777-7777-4777-8777-777777777777";
  t.mock.method(Docker.prototype, "listContainers", async () => []);
  t.mock.method(Docker.prototype, "listVolumes", async () => ({ Volumes: [{ Labels: {
    "agent-sandbox.agent": "dsh", "agent-sandbox.session": id, "agent-sandbox.volume": id,
    "agent-sandbox.model": "deepseek-flash",
  } }] }));
  t.mock.method(Docker.prototype, "getContainer", name => {
    assert.equal(name, `dsh-workspace-${id}`);
    return { async getArchive({ path }) {
      assert.equal(path, `/work/.dsh-sessions/${id}/.dsh/sessions`);
      return archive();
    } };
  });
  await sessions.reconcile();
  const before = sessions.publicView(sessions.get(id));
  assert.equal(before.containerRunning, false);
  assert.equal(before.capabilities.transcript, true);
  const turns = await sessions.listTurns(id, { includeEvents: true });
  assert.equal(turns.length, 3);
  assert.equal(turns[0].events.at(-1).text, "answer");
  assert.match(turns[0].id, /^[0-9a-f]{24}$/);
  assert.notEqual(turns[0].id, turns[1].id);
  assert.equal(turns[0].boundary, undefined);
  assert.equal(turns[0].nativeId, undefined);
  assert.deepEqual(sessions.publicView(sessions.get(id)), before);
});

test("DSH thinking is visible, collapsible and rendered as plain text", async t => {
  const { renderEvent } = await import("../public/render.js");
  const original = globalThis.document;
  t.after(() => {
    if (original === undefined) delete globalThis.document;
    else globalThis.document = original;
  });
  globalThis.document = {
    createElement(tag) {
      return { tag, append(...children) { this.children = children; } };
    },
  };
  const event = { type: "thinking", text: "checking\n<em>literal</em>" };
  const node = renderEvent(event, { showThinking: true });
  assert.equal(node.tag, "details");
  assert.equal(node.open, true);
  assert.equal(node.children[0].textContent, "Thinking");
  assert.equal(node.children[1].textContent, event.text);
  assert.equal(renderEvent(event).textContent, "[thinking]");
  assert.equal(renderEvent({ type: "thinking", text: null }, { showThinking: true }).textContent, "[thinking]");
});

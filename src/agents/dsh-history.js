import tar from "tar-stream";
import { pipeline } from "node:stream/promises";

// Read only the native session logs. Docker can archive a stopped worker's
// mounted state. Never unpack files, follow links, or return raw session data.
const logPath = /^(?:\.\/)?sessions\/[^/]+\/(session-[a-f0-9-]{36})\/session(?:\.v(\d+))?\.jsonl$/i;

function textContent(message) {
  return message.content.filter(block => block.type === "text").map(block => block.text).join("\n");
}

function argumentsOf(call) {
  try {
    return JSON.parse(call.arguments);
  } catch {
    return call.arguments;
  }
}

function appendOutput(events, { type, data }) {
  if (type === "assistant/message") {
    // The assembled message already includes the streamed deltas. Tool calls
    // have dedicated records, so don't also emit the embedded call blocks.
    for (const block of data.message.content) {
      if (block.type === "text") events.push({ type: "text", role: "assistant", text: block.text });
      if (block.type === "reasoning") events.push({ type: "thinking", text: block.text });
    }
  } else if (type === "tool/call") {
    events.push({ type: "tool_use", id: data.callId, name: data.name, input: argumentsOf(data) });
  } else if (type === "tool/result") {
    events.push({ type: "tool_result", id: data.message.toolCallId, content: textContent(data.message),
      isError: Boolean(data.message.isError || data.error) });
  }
}

async function parseLog(entry, id, includeEvents) {
  const turns = [];
  let header, current, boundary = null;
  let pending = "";
  const decoder = new TextDecoder();
  // Ignore a partial final line from a write in progress. Never attempt repair.
  for await (const chunk of entry) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
    pending = lines.pop();
    for (const line of lines) {
      if (!line) continue;
      const event = JSON.parse(line);
      if (!header) {
        header = event;
        if (header.id !== id) throw new Error("DSH log header mismatch");
        continue;
      }
      if (event.type === "user/message" && event.data.source?.kind === "user" && event.surfaceOp === "append") {
        current = {
          nativeId: String(event.seq), boundary,
          prompt: textContent(event.data),
          createdAt: new Date(event.time).toISOString(),
          status: "incomplete",
          ...(includeEvents && { events: [] }),
        };
        turns.push(current);
      } else if (event.type === "turn/end") {
        if (current) current.status = event.data.reason?.kind === "completed" ? "completed" : "failed";
        current = null;
        boundary = event.seq;
      } else if (current?.events) {
        appendOutput(current.events, event);
      }
    }
  }
  if (!header) throw new Error("Empty DSH log");
  return { turns, origin: header.origin };
}

export async function readArchive(archive, agentSessionId, includeEvents) {
  const logs = new Map();
  const extract = tar.extract();
  await Promise.all([
    pipeline(archive, extract),
    (async () => {
      for await (const entry of extract) {
        const match = entry.header.type === "file" && logPath.exec(entry.header.name);
        const id = match?.[1];
        const version = Number(match?.[2] ?? 0);
        if (!id || (agentSessionId && agentSessionId !== id) || logs.get(id)?.version >= version) {
          entry.resume();
          continue;
        }
        logs.set(id, { version, ...await parseLog(entry, id, includeEvents) });
      }
    })(),
  ]);
  // After orchestrator restart the registry has no native ID yet. Each
  // logical session has a private DSH_HOME containing at most one root.
  const roots = [...logs.values()].filter(log => log.origin !== "subagent");
  if (roots.length > 1 || (agentSessionId && !roots.length)) throw new Error("Cannot identify DSH log");
  return { turns: roots[0]?.turns ?? [] };
}

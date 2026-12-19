/**
 * Parse one SSE frame (already split on blank lines) into event objects.
 *
 * A byte-for-byte copy of cli/sse.js. It is duplicated rather than imported
 * because cli/ is a separate package that the orchestrator image does not
 * contain (the Dockerfile copies src and public, not cli) — and because a file
 * the browser loads must not grow a Node-only import later. test/ui-nodocker
 * covers this copy on its own so the two cannot drift silently.
 */
export function parseFrame(frame) {
  let type = "message";
  let data = "";
  for (const line of frame.split("\n")) {
    if (line.startsWith(":")) continue; // heartbeat / comment
    if (line.startsWith("event:")) type = line.slice(6).trim();
    else if (line.startsWith("data:")) data += (data ? "\n" : "") + line.slice(5).trim();
  }
  if (!data) return [];
  try {
    return [{ type, ...JSON.parse(data) }];
  } catch {
    return [{ type: "raw", payload: data }];
  }
}

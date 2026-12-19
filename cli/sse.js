/** Parse one SSE frame (already split on blank lines) into event objects. */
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
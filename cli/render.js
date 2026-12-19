/**
 * Turn the normalized event stream into CLI output.
 *
 * text goes to stdout; everything else is chatter on stderr so a piped turn
 * (`agent run "x" | jq`) only sees the answer.
 */

export function renderEvent(
  event,
  {
    out = (s) => process.stdout.write(s),
    err = (s) => process.stderr.write(s + "\n"),
    toolResultLimit = 120,
    rawLimit = 200,
  } = {},
) {
  switch (event.type) {
    case "text":
      out(typeof event.text === "string" ? event.text + (event.text.endsWith("\n") ? "" : "\n") : "");
      return false;

    case "turn_start":
      err(`[turn: ${event.agent} · ${event.model}${event.firstTurn ? " · new" : ""}]`);
      return false;

    // `agent tail` only. The preamble exists so an empty buffer reads as
    // "nothing to show yet" rather than as a hung connection.
    case "tail_start": {
      const what =
        event.replayed > 0
          ? `replaying ${event.replayed} event(s)${event.truncated ? " (truncated)" : ""}`
          : "no buffered activity";
      err(`[tail: ${event.status} · ${event.turns} turn(s) · ${what}]`);
      return false;
    }

    case "replay_end":
      err(`[live — Ctrl-C stops watching, the turn keeps running]`);
      return false;

    case "tool_use":
      err(`[tool] ${event.name ?? "unknown"}${event.id ? ` (${String(event.id).slice(0, 8)})` : ""}`);
      return false;

    case "tool_result":
      err(`[tool result] ${event.isError ? "error" : "ok"}${typeof event.content === "string" ? ` — ${truncate(event.content, toolResultLimit)}` : ""}`);
      return false;

    case "system":
      if (event.subtype) err(`[${event.subtype}]`);
      return false;

    case "result":
      err(`[done]${event.isError ? " (error)" : ""}`);
      return false;

    case "error":
      err(`[error] ${event.message ?? "unknown error"}`);
      if (event.detail) err(event.detail);
      return true;

    case "raw":
      err(`[raw] ${typeof event.text === "string" ? truncate(event.text, rawLimit) : JSON.stringify(event.payload ?? event)}`);
      return false;

    default:
      return false;
  }
}

function truncate(s, n) {
  if (n == null || n <= 0) return s;
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
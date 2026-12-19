/**
 * Turn the normalized event stream into DOM nodes — the browser's counterpart
 * to cli/render.js, case for case.
 *
 * ONE RULE, AND IT IS LOAD-BEARING: nothing here ever touches innerHTML.
 * Everything the agent produces reaches this file — file contents it read, web
 * pages it fetched, text an attacker planted for it to find — and this page
 * holds the API token that controls every sandbox on the deployment. Rendering
 * that as markup would hand a prompt-injected agent the operator's console. So
 * text goes in through textContent and only ever becomes text.
 *
 * The same reasoning is why there is no markdown renderer here. It would be a
 * dependency, and it would be an HTML-producing one.
 */

/** @returns {HTMLElement|null} the node to append, or null to render nothing. */
export function renderEvent(event, { showThinking = false } = {}) {
  switch (event.type) {
    case "prompt":
      return block("ev prompt", event.text ?? "");

    case "text":
      // `role` is "assistant" or "user"; a user-role text block is how tool
      // output gets carried back, so the two are worth telling apart.
      return block(`ev text ${event.role === "user" ? "user" : "assistant"}`, event.text ?? "");

    case "thinking": {
      if (!showThinking || typeof event.text !== "string" || !event.text.trim()) return meta("[thinking]");
      const details = disclosure("ev thinking", "Thinking", event.text);
      details.open = true;
      return details;
    }

    case "turn_start": {
      const title = meta(`[turn: ${event.agent} · ${event.model}${event.firstTurn ? " · new" : ""}]`);
      if (event.prompt === undefined) return title;
      const fragment = document.createDocumentFragment();
      fragment.append(title, block("ev prompt", event.prompt));
      return fragment;
    }

    case "turn_end":
      if (event.status) return meta(`[turn end · ${event.status}]`);
      return meta(`[turn end${event.exitCode === null ? "" : ` · exit ${event.exitCode}`}]`);

    case "tail_start": {
      const what =
        event.replayed > 0
          ? `replaying ${event.replayed} event(s)${event.truncated ? " (TRUNCATED — the buffer dropped the start of this turn)" : ""}`
          : "no buffered activity";
      return meta(`[tail: ${event.status} · ${event.turns} turn(s) · ${what}]`);
    }

    case "replay_end":
      return meta("[live]");

    case "tool_use":
      return disclosure(
        "ev tool",
        `▸ ${event.name ?? "unknown"}${event.id ? ` (${String(event.id).slice(0, 8)})` : ""}`,
        event.input === undefined ? null : stringify(event.input),
      );

    case "tool_result":
      return disclosure(
        `ev tool${event.isError ? " error" : ""}`,
        `  ${event.isError ? "error" : "ok"}${typeof event.content === "string" ? ` — ${truncate(event.content, 120)}` : ""}`,
        typeof event.content === "string" && event.content.length > 120 ? event.content : null,
      );

    case "system":
      return event.subtype ? meta(`[${event.subtype}]`) : null;

    case "result": {
      const bits = [];
      if (event.durationMs != null) bits.push(`${(event.durationMs / 1000).toFixed(1)}s`);
      if (event.numTurns != null) bits.push(`${event.numTurns} turn(s)`);
      if (event.totalCostUsd != null) bits.push(`$${event.totalCostUsd.toFixed(4)}`);
      return meta(`[done${event.isError ? " (error)" : ""}${bits.length ? ` · ${bits.join(" · ")}` : ""}]`);
    }

    case "error": {
      const node = block("ev error", `[error] ${event.message ?? "unknown error"}`);
      if (event.detail) node.append(pre(event.detail));
      return node;
    }

    // Unrecognized agent output. Shown rather than dropped so that an agent
    // update degrades visibly — the same reason the server normalizes to `raw`
    // instead of discarding.
    case "raw":
      return block(
        "ev raw",
        `[raw] ${typeof event.text === "string" ? event.text : stringify(event.payload ?? event)}`,
      );

    default:
      return null;
  }
}

function block(className, text) {
  const el = document.createElement("div");
  el.className = className;
  el.textContent = text;
  return el;
}

function meta(text) {
  return block("ev meta", text);
}

function pre(text) {
  const el = document.createElement("pre");
  el.textContent = text;
  return el;
}

/** A one-line summary with the bulk folded away, for tool calls and results. */
function disclosure(className, summaryText, detailText) {
  if (detailText === null) return block(className, summaryText);

  const details = document.createElement("details");
  details.className = className;
  const summary = document.createElement("summary");
  summary.textContent = summaryText;
  details.append(summary, pre(detailText));
  return details;
}

function stringify(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function truncate(s, n) {
  const oneLine = s.replace(/\s+/g, " ").trim();
  return oneLine.length > n ? `${oneLine.slice(0, n)}…` : oneLine;
}

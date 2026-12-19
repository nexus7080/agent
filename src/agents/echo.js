/**
 * Echo agent adapter.
 *
 * A test/dev agent that echoes the prompt back in the same event stream format
 * real agents use. Useful for exercising the orchestrator, SSE pipeline, and
 * client rendering without needing credentials, a model registry, or Docker.
 *
 * The "model" is the literal prompt text — echo has no LLM, so the model
 * field doubles as configuration. This lets sessions be created and turns run
 * through the same API surface as any other agent.
 *
 * Non-Docker only: the CLI script runs directly on the host via
 * child_process.spawn, same as the opencode nodocker tests.
 */

import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ECHO_SCRIPT = join(__dirname, "../../bin/echo-agent.js");

export const name = "echo";

export function env() {
  return [];
}

export function files() {
  return [];
}

/**
 * The echo agent uses a single model id. It exists only to pass
 * assertModel() validation — the echo script ignores it.
 */
export async function listModels() {
  return [{ id: "echo/default", label: "Echo (no LLM)", contextTokens: null }];
}

/**
 * Build the command line for the echo CLI.
 *
 * The script reads the prompt from argv and emits normalized JSON events on
 * stdout. Session continuity is tracked by the script itself via a state file
 * keyed by agentSessionId.
 */
export function buildArgv({ prompt, agentSessionId, firstTurn, model }) {
  const argv = ["node", ECHO_SCRIPT, "--prompt", prompt];
  if (!firstTurn && agentSessionId) {
    argv.push("--session", agentSessionId);
  }
  return argv;
}

/**
 * Normalize one JSON line from the echo script.
 *
 * The script emits the same shapes as real agents so the shared runner and
 * client renderer can be exercised end-to-end without a live model.
 */
export function normalize(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return [{ type: "raw", text: line }];
  }

  const sid = typeof msg.sessionID === "string" && msg.sessionID ? msg.sessionID : null;
  const tag = (e) => (sid ? { ...e, agentSessionId: sid } : e);

  switch (msg.type) {
    case "step_start":
      return [tag({ type: "system", subtype: "step_start" })];

    case "text":
      return typeof msg.text === "string" && msg.text
        ? [tag({ type: "text", role: "assistant", text: msg.text })]
        : [tag({ type: "system", subtype: "text_empty" })];

    case "step_finish":
      return [
        tag({
          type: "result",
          subtype: "stop",
          isError: false,
          text: null,
          durationMs: null,
          numTurns: null,
          usage: null,
          totalCostUsd: null,
        }),
      ];

    case "error":
      return [
        tag({
          type: "error",
          message: typeof msg.message === "string" ? msg.message : "unknown error",
          detail: null,
        }),
      ];

    default:
      return [tag({ type: "raw", payload: msg })];
  }
}

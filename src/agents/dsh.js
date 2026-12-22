import { readFileSync } from "node:fs";
import { config } from "../config.js";
import { readArchive } from "./dsh-history.js";
import * as sandbox from "../sandbox.js";

export const name = "dsh";
export const promptOnStdin = true;

const modelId = "deepseek-flash";
const headlessPatch = `${config.paths.volumeMount}/.dsh-headless.yml`;
const webPatch = `${config.paths.volumeMount}/.dsh-web.yml`;
const stateScript = readFileSync(new URL("./dsh-state.mjs", import.meta.url), "utf8");
const home = id => `${sandbox.sharedState(id)}/.dsh`;
const commonPatch = `- id: agent-default-model
  config:
    provider: deepseek-official
    model: ${modelId}
- id: session-persistence-jsonl
  config:
    root: !!js dshHomePath('sessions')
    compression: none
- id: session-log-deepseek
  config:
    enabled: false
- id: tool-web
  disabled: true
`;

export function listModels() {
  return [{ id: modelId, label: "DeepSeek Flash", contextTokens: 1_048_576 }];
}

export function env() {
  return ["DEEPSEEK_API_KEY=placeholder-injected-at-proxy", "DSH_TELEMETRY_MODE=DISABLED"];
}

export function sessionEnv(id, state) {
  return [
    `DSH_HOME=${state}/.dsh`,
    `DEEPSEEK_BASE_URL=${config.proxies.deepseekBaseUrl.replace(/\/$/, "")}/${id}`,
    // Load the installed addon directly instead of copying it to noexec /tmp.
    "NARB_DISABLE_NATIVE_CACHE=1",
  ];
}

export function files() {
  return [
    { path: headlessPatch, content: commonPatch },
    { path: webPatch, content: commonPatch + "- id: agent-preset-registry\n  disabled: true\n" },
  ];
}

export function buildArgv({ agentSessionId }) {
  return [
    "dsh", "--profile", "headless", "--patch", headlessPatch, "--json",
    // Docker supplies the execution boundary, as it does for the other agents.
    "--permission-mode", "danger-full-access", "--approval-policy", "never",
    ...(agentSessionId ? ["--session-id", agentSessionId] : []),
    "-",
  ];
}

async function stateCommand(id, args, timeoutMs = 30_000) {
  const { exitCode, stdout, stderr } = await sandbox.execCapture(
    id, ["node", "--input-type=module", "-e", stateScript, ...args], { timeoutMs },
  );
  if (exitCode !== 0) {
    throw Object.assign(new Error(stderr.trim() || "DeepSeek Harness session operation failed"), { status: 502 });
  }
  return JSON.parse(stdout.join("\n"));
}

export function recoverSessionId(id) {
  return stateCommand(id, ["recover", home(id)]);
}

export async function rememberSessionId(id, agentSessionId) {
  await stateCommand(id, ["remember", home(id), agentSessionId]);
}

export async function readTranscript(id, agentSessionId, includeEvents = true) {
  const container = await sandbox.getContainer(id);
  try {
    const archive = await container.getArchive({ path: `${home(id)}/sessions` });
    return await readArchive(archive, agentSessionId, includeEvents);
  } catch (error) {
    if (error.statusCode === 404 && !agentSessionId && /no such file|could not find the file/i.test(error.message)) {
      return { turns: [] };
    }
    // A JSON parse error may contain a slice of the private log.
    throw Object.assign(new Error("Could not read DSH conversation history"), { status: 502 });
  }
}

export function readHistory(id, agentSessionId) {
  if (!agentSessionId) return { turns: [] };
  return readTranscript(id, agentSessionId, false);
}

export function forkBefore(id, { sourceId, agentSessionId, boundary }) {
  if (boundary == null) return null;
  return stateCommand(
    id, ["fork", home(id), home(sourceId), agentSessionId, String(boundary), webPatch], 65_000,
  );
}

export function normalize(line) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return [{ type: "raw", text: line }];
  }
  const events = normalizeEvent(event);
  if (event.truncated) {
    for (const item of events) item.truncated = true;
  }
  return events;
}

function normalizeEvent(event) {
  switch (event.type) {
    case "session":
      return [{ type: "system", subtype: "session", agentSessionId: event.sessionId }];
    case "text":
      return [{ type: "text", role: "assistant", text: event.text }];
    case "thinking":
      return [{ type: "thinking", text: event.text }];
    case "tool_call":
      return [{ type: "tool_use", id: event.callId, name: event.tool, input: event.input }];
    case "tool_result":
      return [{ type: "tool_result", id: event.callId, content: event.result,
        isError: Boolean(event.error) || event.status === "error" }];
    case "final":
      return [{ type: "result", subtype: event.reason?.kind ?? "unknown",
        isError: event.reason?.kind !== "completed", text: event.text, agentSessionId: event.sessionId }];
    case "error":
      return [{ type: "error", message: event.message }];
    case "status":
      return [{ type: "system", subtype: event.phase, turn: event.turn, step: event.step }];
    default:
      return [{ type: "raw", payload: event }];
  }
}

// DSH bounds each JSON string to 8 KiB. Its lossless final.text joins all
// text blocks in the last nonempty assistant message, not the entire run.
// Stream normally until a clipped answer, then hold the tail in order.
export function createOutput(id, emit) {
  const pending = [];
  const clipped = [];
  let step = { blocks: [] };
  let last;
  let final;

  return {
    push(event) {
      if (event.type === "system" && event.subtype === "step_start") {
        step = { key: `${event.turn}:${event.step}`, blocks: [] };
      }
      if (event.type === "text") {
        if (event.truncated && !step.clipped) {
          step.clipped = true;
          clipped.push(step);
        }
        step.blocks.push(event);
        if (event.text || event.truncated) last = step;
      }
      if (event.type === "result" && !event.truncated) final = event.text;
      if (clipped.length) pending.push(event);
      else emit(event);
    },

    async finish(agentSessionId) {
      if (!clipped.length) return;
      if (last?.clipped && typeof final === "string") restoreFinal(last.blocks, final);
      const missing = clipped.filter(message => message.blocks.some(block => block.truncated));
      if (missing.length && agentSessionId) {
        try {
          const saved = await stateCommand(id, ["messages", home(id), agentSessionId,
            JSON.stringify(missing.map(message => message.key))]);
          for (const { key, blocks } of missing) {
            blocks.forEach((block, i) => restore(block, saved[key]?.[i]));
          }
        } catch {
          // A cancelled or failed run may have no readable log. Keep the
          // original flagged events and report the incomplete response below.
        }
      }
      for (const event of pending) {
        emit(event);
        if (event.type === "text" && event.truncated) {
          emit({ type: "error", message: "DSH truncated assistant text and the full message was unavailable" });
        }
      }
    },
  };
}

function restoreFinal(blocks, final) {
  const index = blocks.findIndex(block => block.truncated);
  const prefix = blocks.slice(0, index).map(block => block.text).join("");
  const rest = blocks.slice(index + 1);
  // With two gaps the block boundaries are ambiguous. Read the native
  // blocks instead of guessing where to split the answer.
  if (rest.some(block => block.truncated)) return;
  const suffix = rest.map(block => block.text).join("");
  if (!final.startsWith(prefix) || !final.endsWith(suffix)) return;
  restore(blocks[index], final.slice(prefix.length, final.length - suffix.length));
}

function restore(block, text) {
  if (!block.truncated || !text || !text.startsWith(block.text ?? "")) return;
  block.text = text;
  block.upstreamTruncated = true;
  delete block.truncated;
}

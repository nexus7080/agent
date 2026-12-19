/**
 * opencode adapter.
 *
 * Three ways this differs from Claude Code, all of which shaped the shared
 * interface:
 *
 *  1. SESSION IDENTITY IS DISCOVERED, NOT DICTATED. `claude --session-id`
 *     accepts a UUID we choose; `opencode run --session <id>` requires an id
 *     that already exists (passing an unknown one fails with "Session not
 *     found"). So turn 1 runs with no session flag and we capture the id out
 *     of the event stream; later turns pass it back. That is why the registry
 *     carries `agentSessionId` and why normalize() emits it.
 *
 *  2. BASE URL IS CONFIG, NOT ENV. opencode reads provider settings from
 *     opencode.json rather than ANTHROPIC_BASE_URL, so files() writes one into
 *     the sandbox at creation time. Note opencode's baseURL convention
 *     INCLUDES the /v1 suffix, while Claude Code's is the host root — both end
 *     up requesting /v1/messages, which is what auth-proxy matches on.
 *
 *  3. MODEL MUST BE NAMED. opencode has no implicit default, so --model is
 *     always passed — and since this server has no default either, it comes
 *     from the session rather than from config.
 *
 * CREDENTIALS: two paths, and only one of them is the Anthropic one. Models on
 * the `anthropic` provider are proxied exactly as in the Claude adapter —
 * placeholder apiKey, real token attached outside the sandbox. But the models
 * this server actually offers are the FREE ones on opencode's own `opencode`
 * (zen) provider, and those bypass auth-proxy entirely: they go straight from
 * the sandbox to opencode.ai/zen/v1 with NO credential and no proxy.
 *
 * That is deliberate, and it is why the free filter is not merely thrift.
 * Verified against the live gateway: a request with no Authorization header
 * succeeds, and one with a WRONG key is refused 401 — so the sandbox must send
 * nothing at all. OPENCODE_API_KEY is therefore never set, and must not be:
 * a placeholder here would fail where absence works. The result is the only
 * agent of the three with no credential anywhere in its path, at the cost of
 * per-session quota attribution (nothing passes through the proxy to count)
 * and of egress that the README's gap 3 already declines to log.
 */

import { readFileSync } from "node:fs";
import { config } from "../config.js";
import { fetchJson } from "../models.js";
import * as sandbox from "../sandbox.js";

export const name = "opencode";
export const promptOnStdin = true;

const sessionMarker = (id) => `${sandbox.sharedState(id)}/.opencode-session-id`;
const nativeSessionId = /^ses_[a-zA-Z0-9]+$/;
const forkScript = readFileSync(new URL("./opencode-fork.mjs", import.meta.url), "utf8");

const offline = ["env", "OPENCODE_DISABLE_MODELS_FETCH=1", "OPENCODE_DISABLE_AUTOUPDATE=1"];

async function command(id, argv, timeoutMs = 30_000) {
  const { exitCode, stdout, stderr } = await sandbox.execCapture(id, argv, { timeoutMs });
  if (exitCode !== 0) {
    throw Object.assign(new Error(stderr.trim() || "OpenCode session command failed"), { status: 502 });
  }
  return stdout.join("\n");
}

export async function recoverSessionId(id) {
  const saved = await command(id, ["node", "-e",
    "const fs = require('node:fs'); if (fs.existsSync(process.argv[1])) process.stdout.write(fs.readFileSync(process.argv[1]));",
    sessionMarker(id),
  ]);
  if (nativeSessionId.test(saved)) return saved;
  const sessions = JSON.parse(await command(id, [...offline, "opencode", "--pure", "session", "list", "--format", "json"]));
  const candidates = sessions.filter((session) =>
    nativeSessionId.test(session.id) && session.directory === config.paths.workspace);
  if (candidates.length > 1) {
    throw Object.assign(new Error("cannot identify the active OpenCode conversation in this session"), { status: 409 });
  }
  return candidates[0]?.id ?? null;
}

export async function rememberSessionId(id, agentSessionId) {
  if (!nativeSessionId.test(agentSessionId)) throw new Error("invalid OpenCode session identity");
  await command(id, ["node", "-e",
    "const fs = require('node:fs'); const [file, value] = process.argv.slice(1); fs.writeFileSync(file + '.tmp', value, { mode: 0o600 }); fs.renameSync(file + '.tmp', file);",
    sessionMarker(id), agentSessionId,
  ]);
}

export async function readHistory(id, agentSessionId) {
  if (!agentSessionId) return { turns: [], snapshot: null };
  if (!nativeSessionId.test(agentSessionId)) throw new Error("invalid OpenCode session identity");
  const snapshot = await command(id, [...offline, "opencode", "--pure", "export", agentSessionId]);
  const { info, messages } = JSON.parse(snapshot);
  if (info?.id !== agentSessionId || !Array.isArray(messages)) {
    throw Object.assign(new Error("OpenCode did not export the requested conversation"), { status: 502 });
  }
  const turns = [];
  for (const { info, parts } of messages) {
    if (info?.role === "user") {
      turns.push({
        nativeId: info.id,
        prompt: parts.filter((part) => part.type === "text" && !part.synthetic)
          .map((part) => part.text).join("\n"),
        createdAt: new Date(info.time.created).toISOString(),
        status: "incomplete",
      });
    } else if (info?.role === "assistant" && turns.length) {
      const turn = turns.at(-1);
      if (info.error) turn.status = "failed";
      else if (info.finish === "stop") turn.status = "completed";
    }
  }
  return { turns, snapshot };
}

// The helper forks in a scratch store, then imports only the resulting history
// into the child conversation directory within the workspace worker.
export async function forkBefore(id, { agentSessionId, nativeId, snapshot }) {
  const importPath = `${sandbox.sharedState(id)}/.opencode-fork-import.json`;
  await sandbox.writeSandboxFile(id, importPath, snapshot);
  try {
    const result = JSON.parse(await command(id, [...offline, "node", "--input-type=module", "-e",
      forkScript, agentSessionId, nativeId, importPath,
    ], 125_000));
    if (result.id === agentSessionId || !nativeSessionId.test(result.id)) {
      throw Object.assign(new Error("OpenCode did not return a new session identity"), { status: 502 });
    }
    await rememberSessionId(id, result.id);
    return result.id;
  } finally {
    await command(id, ["rm", "-f", importPath]);
  }
}

/** The zen provider, whose free models are the ones offered here. */
const FREE_PROVIDER = "opencode";

/**
 * Models this agent can be given.
 *
 * Read from models.dev — the same registry `opencode models` consults, minus
 * the container boot and the scraping of human-formatted output. Filtered to
 * zero-cost models, which the registry states per model, so the list stays
 * exact without anyone maintaining it.
 */
export async function listModels() {
  const registry = await fetchJson(config.models.registryUrl);
  const provider = registry?.[FREE_PROVIDER];

  if (!provider?.models) {
    throw new Error(`registry has no '${FREE_PROVIDER}' provider`);
  }

  return Object.entries(provider.models)
    .filter(([, m]) => !config.models.opencodeFreeOnly || isFree(m))
    // A model that cannot call tools cannot drive an agent, whatever it costs.
    .filter(([, m]) => m.tool_call !== false)
    .map(([id, m]) => ({
      id: `${FREE_PROVIDER}/${id}`,
      label: m.name ?? id,
      contextTokens: m.limit?.context ?? null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Free means free in both directions. Checking only `input` would admit models
 * that read for nothing and bill for what they write.
 */
function isFree(model) {
  return model.cost?.input === 0 && model.cost?.output === 0;
}

export function sessionEnv(_id, state) {
  return [`XDG_DATA_HOME=${state}/.opencode-data`];
}

export function env() {
  return [
    // Referenced by opencode.json as {env:ANTHROPIC_API_KEY}. auth-proxy
    // discards whatever arrives and substitutes the real credential.
    "ANTHROPIC_API_KEY=placeholder-injected-at-proxy",
    // opencode keeps its own state (including session records) here. Putting
    // it on the per-session volume is what lets a reaped container come back
    // and still resume.
    `XDG_DATA_HOME=${config.paths.opencodeData}`,
    `XDG_CONFIG_HOME=${config.paths.opencodeConfig}`,
  ];
}

/**
 * Files written into the sandbox before the first turn.
 *
 * The baseURL is resolved from our config rather than baked into the image so
 * there is one source of truth for where auth-proxy lives.
 *
 * Note this block governs the `anthropic` provider only, which the free filter
 * currently excludes — so as things stand it routes nothing. It stays because
 * it is the credential path the moment OPENCODE_FREE_ONLY=0 admits a paid
 * model, and because a reader comparing this adapter to claude.js should be
 * able to see where the proxy would be reached.
 */
export function files() {
  const opencodeConfig = {
    $schema: "https://opencode.ai/config.json",
    provider: {
      anthropic: {
        options: {
          // opencode's convention includes /v1; Claude Code's does not.
          baseURL: `${config.proxies.anthropicBaseUrl.replace(/\/$/, "")}/v1`,
          apiKey: "{env:ANTHROPIC_API_KEY}",
        },
      },
    },
  };

  return [
    {
      path: `${config.paths.opencodeConfig}/opencode/opencode.json`,
      content: JSON.stringify(opencodeConfig, null, 2),
    },
  ];
}

/**
 * `--auto` auto-approves any permission not explicitly denied — the opencode
 * equivalent of Claude Code's bypassPermissions, and correct for the same
 * reason: the sandbox runtime is the boundary (kata, not the `runc` default),
 * and a prompt would deadlock a headless run.
 */
export function buildArgv({ agentSessionId, model }) {
  // OpenCode adds literal quotes to positional arguments containing spaces.
  const argv = ["opencode", "run", "--format", "json", "--auto", "--model", model];

  // Turn 1 has no session to resume; the id is captured from the stream.
  if (agentSessionId) {
    argv.push("--session", agentSessionId);
  }

  return argv;
}

/**
 * Normalize one --format json line.
 *
 * Written against real captured output from opencode 1.18.15, not inferred.
 * Every event has the shape:
 *
 *   {type, timestamp, sessionID, part:{type, ...}}
 *
 * Observed events:
 *   step_start   part.type "step-start"
 *   text         part.type "text",        part.text
 *   tool_use     part.type "tool",        part.tool, part.callID, part.state
 *   step_finish  part.type "step-finish", part.reason, part.tokens, part.cost
 *
 * Two shapes differ from Claude Code in ways that matter:
 *
 *  - `sessionID` is top-level on EVERY event, so the id is available from the
 *    very first line. It is attached to every event we emit so the shared
 *    runner captures it regardless of which arrives first.
 *
 *  - A tool call and its result are ONE event, not two: `part.state` carries
 *    `input` and `output` together once `status` is "completed". We split it
 *    into our tool_use + tool_result pair so clients see the same vocabulary
 *    for both agents.
 *
 * Unmatched shapes still fall through to `raw` with the payload intact, so a
 * future schema change degrades visibly rather than silently.
 */
export function normalize(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return [{ type: "raw", text: line }];
  }

  const sid = typeof msg.sessionID === "string" && msg.sessionID ? msg.sessionID : null;
  const part = msg.part ?? {};
  // Stamp the session id on everything; the runner reads it off whichever
  // event it sees first.
  const tag = (e) => (sid ? { ...e, agentSessionId: sid } : e);

  switch (msg.type) {
    case "step_start":
      return [tag({ type: "system", subtype: "step_start" })];

    case "text":
      return typeof part.text === "string" && part.text
        ? [tag({ type: "text", role: "assistant", text: part.text })]
        : [tag({ type: "system", subtype: "text_empty" })];

    case "tool_use": {
      const state = part.state ?? {};
      const id = part.callID ?? null;
      const out = [
        tag({ type: "tool_use", name: part.tool ?? "unknown", input: state.input ?? null, id }),
      ];
      // One event carries both halves once the call has completed.
      if (state.status === "completed" || state.output != null || state.error != null) {
        out.push(
          tag({
            type: "tool_result",
            id,
            isError: Boolean(state.error),
            content: summarize(state.error ?? state.output),
          }),
        );
      }
      return out;
    }

    case "step_finish":
      // Every step emits one of these; only reason "stop" is the end of the
      // turn. "tool-calls" is an intermediate boundary between tool rounds.
      return part.reason === "stop"
        ? [
            tag({
              type: "result",
              subtype: part.reason,
              isError: false,
              // opencode has no final-summary field; the last `text` event is
              // the answer. Left null rather than invented.
              text: null,
              durationMs: null,
              numTurns: null,
              usage: part.tokens ?? null,
              totalCostUsd: part.cost ?? null,
            }),
          ]
        : [tag({ type: "system", subtype: "step_finish", reason: part.reason ?? null })];

    // Not observed in a successful run — opencode reports upstream failures on
    // stderr and emits no stdout JSON at all (see README, known gaps). Kept as
    // a defensive branch in case a future version emits one.
    case "error": {
      const errObj = msg.error ?? part.error ?? msg.message ?? msg;
      return [
        tag({
          type: "error",
          message: formatErrorMessage(errObj),
          detail: typeof errObj === "object" ? JSON.stringify(errObj) : null,
        }),
      ];
    }

    default:
      return [tag({ type: "raw", payload: msg })];
  }
}

function formatErrorMessage(err) {
  if (err == null) return "unknown error";
  if (typeof err === "string") return err;
  if (typeof err === "object") {
    if (typeof err.data?.message === "string") return err.data.message;
    if (typeof err.message === "string") return err.message;
    if (typeof err.name === "string") return err.name;
    return JSON.stringify(err);
  }
  return String(err);
}

function summarize(content) {
  if (content == null) return null;
  const text = typeof content === "string" ? content : JSON.stringify(content);
  return text.length > 2000 ? `${text.slice(0, 2000)}… [${text.length} chars]` : text;
}

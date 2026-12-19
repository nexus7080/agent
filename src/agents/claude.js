/**
 * Claude Code adapter.
 *
 * Session identity: `--session-id` accepts a caller-supplied UUID, so our
 * session id IS Claude's session id. Nothing needs to be captured from the
 * stream. (opencode does not work this way — see ./opencode.js.)
 */

import { config } from "../config.js";
import { fetchJson, LISTING_SESSION } from "../models.js";

export const name = "claude";

/**
 * Models this agent can be given, straight from the subscription.
 *
 * Claude Code has no `models` subcommand — `claude models` is parsed as a
 * prompt — so the list comes from the Anthropic API. Verified that
 * GET /v1/models accepts the sk-ant-oat01- subscription token on
 * `Authorization: Bearer` (an API key on x-api-key is refused), which means it
 * works through auth-proxy exactly as a turn does, with no credential here.
 */
export async function listModels() {
  // config.authProxyUrl, not proxies.anthropicBaseUrl: that one is resolved
  // inside the sandbox network, this call is made from this process.
  const url = `${config.authProxyUrl.replace(/\/$/, "")}/v1/models?limit=100`;
  const body = await fetchJson(url, { headers: { "x-agent-session": LISTING_SESSION } });

  return (body.data ?? []).map((m) => ({
    id: m.id,
    label: m.display_name ?? m.id,
    // /v1/models does not report context windows; null beats inventing one.
    contextTokens: null,
  }));
}

/**
 * Subscription quota for the credential this agent runs on.
 *
 * Same shape as codex's, because the shape is auth-proxy's — it reduces each
 * provider's payload to windows there rather than here, so that neither the
 * account's identity nor its credit spend crosses onto the sandbox network.
 * See the block above GET /_usage/:provider for why that split is where it is.
 *
 * There is no equivalent for opencode: its models are free and unmetered, so
 * there is no quota to report and no credential to report it against.
 */
export async function listUsage() {
  const url = `${config.authProxyUrl.replace(/\/$/, "")}/_usage/anthropic`;
  return fetchJson(url, { headers: { "x-agent-session": LISTING_SESSION } });
}

/** Extra environment for a sandbox running this agent. Never a credential. */
export function env() {
  return [
    // Model traffic goes to auth-proxy, which attaches the real token outside
    // the sandbox. Claude Code appends /v1/... to this, so it is the host root.
    `ANTHROPIC_BASE_URL=${config.proxies.anthropicBaseUrl}`,
    // Claude Code wants *a* credential present to consider itself configured.
    // auth-proxy discards it and substitutes the real one.
    "ANTHROPIC_API_KEY=placeholder-injected-at-proxy",
    `CLAUDE_CONFIG_DIR=${config.paths.claudeHome}`,
  ];
}

/** Files to drop into the sandbox before the first turn. None needed here. */
export function files() {
  return [];
}

/**
 * `bypassPermissions` is correct *here specifically*: the sandbox runtime is
 * the security boundary, and an interactive prompt would deadlock a headless
 * run with nobody to answer it. Note "the sandbox runtime" means SANDBOX_RUNTIME
 * =kata; under the `runc` default there is no boundary and this flag is exactly
 * as dangerous as it sounds.
 */
export function buildArgv({ prompt, sessionId, firstTurn, model }) {
  return [
    "claude",
    "-p",
    prompt,
    // Always explicit. Claude Code would happily pick its own default, but a
    // session whose model is whatever the CLI felt like today is a session
    // whose transcript cannot be reproduced.
    "--model",
    model,
    "--output-format",
    "stream-json",
    // stream-json only emits turn-by-turn events with --verbose.
    "--verbose",
    "--permission-mode",
    "bypassPermissions",
    "--max-turns",
    String(config.limits.maxTurns),
    firstTurn ? "--session-id" : "--resume",
    sessionId,
  ];
}

/**
 * Normalize one stream-json line into our shared event vocabulary.
 * Unrecognized shapes become `raw` rather than being dropped, so a CLI update
 * degrades visibly instead of silently.
 */
export function normalize(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return [{ type: "raw", text: line }];
  }

  switch (msg.type) {
    case "system":
      return [{ type: "system", subtype: msg.subtype ?? null, agentSessionId: msg.session_id ?? null }];

    case "assistant":
    case "user": {
      const events = [];
      for (const block of msg.message?.content ?? []) {
        if (block.type === "text" && block.text) {
          events.push({ type: "text", role: msg.type, text: block.text });
        } else if (block.type === "thinking") {
          events.push({ type: "thinking" });
        } else if (block.type === "tool_use") {
          events.push({ type: "tool_use", name: block.name, input: block.input, id: block.id });
        } else if (block.type === "tool_result") {
          events.push({
            type: "tool_result",
            id: block.tool_use_id,
            isError: Boolean(block.is_error),
            content: summarize(block.content),
          });
        }
      }
      return events;
    }

    case "result":
      return [
        {
          type: "result",
          subtype: msg.subtype ?? null,
          isError: Boolean(msg.is_error),
          text: msg.result ?? null,
          durationMs: msg.duration_ms ?? null,
          numTurns: msg.num_turns ?? null,
          usage: msg.usage ?? null,
          totalCostUsd: msg.total_cost_usd ?? null,
        },
      ];

    default:
      return [{ type: "raw", payload: msg }];
  }
}

/** Tool results can be enormous; keep the stream readable. */
function summarize(content) {
  if (content == null) return null;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((c) => (typeof c === "string" ? c : (c?.text ?? ""))).join("")
        : JSON.stringify(content);
  return text.length > 2000 ? `${text.slice(0, 2000)}… [${text.length} chars]` : text;
}

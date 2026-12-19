/**
 * Codex CLI adapter (OpenAI).
 *
 * Like the other two, this runs on a SUBSCRIPTION rather than an API key — a
 * ChatGPT Plus/Pro login — and like the other two it holds no credential. How
 * that is achieved is the interesting part, because codex does not make it
 * easy:
 *
 *   In its normal ChatGPT-login mode, codex reads a real OAuth token out of
 *   ~/.codex/auth.json and opens a WEBSOCKET to a hardcoded
 *   wss://chatgpt.com/backend-api/codex/responses. Neither the token location
 *   nor that URL is redirectable: `chatgpt_base_url` moves the plugin and
 *   model-listing calls but NOT the websocket (verified — it still dials
 *   chatgpt.com). Left alone, codex would need the real token inside the
 *   sandbox, which is exactly what this project refuses to do.
 *
 *   The way out is a custom `model_providers` entry carrying two fields that
 *   most such entries never set:
 *
 *     requires_openai_auth = true    use auth.json (the subscription path)
 *                                    rather than an API key, so the request is
 *                                    shaped for the ChatGPT backend
 *     supports_websockets  = false   force plain HTTP POST /responses, which
 *                                    is what makes interposing possible at all
 *
 *   Codex then sends `Authorization: Bearer <auth.json access_token>` and
 *   `chatgpt-account-id` to OUR base_url. So we hand it an auth.json whose
 *   token is a PLACEHOLDER, and auth-proxy swaps in the real subscription
 *   token on the way out. Same boundary as Claude Code, reached differently.
 *
 * Two other things it does not share with the existing adapters:
 *
 *  1. SESSION IDENTITY IS DISCOVERED, like opencode — but reliably. Codex
 *     prints `{"type":"thread.started","thread_id":...}` as the first line of
 *     EVERY turn, resumed ones included, so the id is never lost mid-session
 *     the way opencode's can be.
 *
 *  2. QUOTA ATTRIBUTION IS IN THE PATH. Claude Code sends a header via
 *     ANTHROPIC_CUSTOM_HEADERS; codex has no equivalent on this route, so the
 *     session id goes into the base_url and auth-proxy reads it off the path.
 *     That is why files() needs the session id.
 *
 * Verified against codex-cli 0.147.0.
 */

import { config } from "../config.js";
import { fetchJson, LISTING_SESSION } from "../models.js";

export const name = "codex";

/**
 * Models this account is entitled to.
 *
 * There is no `codex models` subcommand (openai/codex#23279 asks for one), but
 * the CLI reads its list from the ChatGPT backend and that endpoint is
 * reachable through auth-proxy with no changes: /chatgpt/<id>/models maps onto
 * <upstream>/models, query string intact.
 *
 * Two verified quirks:
 *
 *  - `client_version` is REQUIRED. Omit it and the backend answers 400. Pass
 *    one it does not recognize (0.50.0, say) and it answers 200 WITH AN EMPTY
 *    LIST — a silent failure that would present as "this agent has no models".
 *    An empty list is therefore treated as an error naming the version, since
 *    an entitlement that is genuinely empty is not a case worth serving.
 *  - The response is entitlement-scoped, so it is the honest answer to "what
 *    can this session actually run" — unlike a hardcoded table, which is how
 *    the old CODEX_MODEL default came to name a model that no longer appears.
 */
export async function listModels() {
  const base = config.authProxyUrl.replace(/\/$/, "");
  const version = encodeURIComponent(config.models.codexClientVersion);
  const url = `${base}/chatgpt/${LISTING_SESSION}/models?client_version=${version}`;

  const body = await fetchJson(url);
  const models = body?.models ?? [];

  if (models.length === 0) {
    throw new Error(
      `backend returned no models for client_version=${config.models.codexClientVersion} — ` +
        "expected when that version is stale; align CODEX_CLIENT_VERSION with the " +
        "@openai/codex version in sandbox/Dockerfile",
    );
  }

  return models.map((m) => ({
    id: m.slug,
    // The backend sends no display name, and inventing one from the slug would
    // be a guess at capitalization.
    label: m.slug,
    contextTokens: null,
  }));
}

/**
 * Subscription quota for the ChatGPT credential.
 *
 * Unlike listModels(), this does NOT go through /chatgpt/<session-id>/…: the
 * usage endpoint is a sibling of the codex upstream rather than a path under
 * it (…/backend-api/wham/usage vs …/backend-api/codex), so auth-proxy fronts
 * it on its own route. No client_version games here either — that requirement
 * is specific to the models endpoint.
 *
 * The window LENGTHS vary by plan, which is why the reply reports
 * windowSeconds rather than naming a fixed 5h/weekly pair: a free account
 * reports a single 30-day primary window where a paid one reports 5 hours.
 */
export async function listUsage() {
  const url = `${config.authProxyUrl.replace(/\/$/, "")}/_usage/chatgpt`;
  return fetchJson(url, { headers: { "x-agent-session": LISTING_SESSION } });
}

/** The provider id written into config.toml. `openai` and friends are reserved. */
const PROVIDER_ID = "auth-proxy";

/** What goes in auth.json where a real token would be. Never a credential. */
const PLACEHOLDER_TOKEN = "placeholder-injected-at-proxy";

export function env() {
  return [
    // Codex keeps config, auth and its session database (sqlite) here, and
    // unpacks its bundled skills here on first run. On the per-session volume
    // so a reaped container comes back able to `resume`.
    `CODEX_HOME=${config.paths.codexHome}`,
  ];
}

/**
 * Files written into the sandbox before the first turn.
 *
 * Note codex APPENDS to config.toml at runtime — it records a
 * `[projects."<cwd>"] trust_level` entry the first time it runs somewhere. We
 * overwrite that on container recreation, which is harmless: verified that a
 * run with `--dangerously-bypass-approvals-and-sandbox` does not consult it.
 */
export function files(sessionId) {
  return [
    { path: `${config.paths.codexHome}/config.toml`, content: configToml(sessionId) },
    { path: `${config.paths.codexHome}/auth.json`, content: authJson() },
  ];
}

/**
 * Hand-rolled rather than via a TOML library: it is eight lines, and adding a
 * dependency to the orchestrator to write eight lines is a bad trade.
 * JSON.stringify is used for the values because TOML basic strings and JSON
 * strings share an escaping syntax.
 */
function configToml(sessionId) {
  // Codex appends "/responses" to this. The session id is a path segment
  // because this route has no way to carry a custom header.
  const baseUrl = `${config.proxies.chatgptBaseUrl.replace(/\/$/, "")}/${sessionId}`;

  return (
    [
      `model_provider = ${JSON.stringify(PROVIDER_ID)}`,
      "",
      `[model_providers.${PROVIDER_ID}]`,
      `name = ${JSON.stringify(PROVIDER_ID)}`,
      `base_url = ${JSON.stringify(baseUrl)}`,
      // "responses" is the only wire protocol codex 0.147 speaks.
      `wire_api = "responses"`,
      // Authenticate from auth.json (the ChatGPT subscription path) rather
      // than from an API key env var. Without this codex wants an OPENAI_API_KEY
      // and bills per token instead of against the subscription.
      `requires_openai_auth = true`,
      // The load-bearing one. Left true, codex bypasses base_url entirely for
      // the turn itself and dials wss://chatgpt.com directly — no proxy, and
      // therefore no way to keep the credential out of the sandbox.
      `supports_websockets = false`,
      "",
    ].join("\n")
  );
}

/**
 * A ChatGPT-mode auth.json holding no credential.
 *
 * Codex only takes the subscription path if this file says `chatgpt`, and it
 * parses `id_token` as a JWT to learn the account id — so the file has to be
 * well-formed even though every value in it is fake. The tokens are
 * placeholders that auth-proxy discards and replaces; the identity claims are
 * obvious dummies, and nothing downstream reads them (auth-proxy overwrites
 * the `chatgpt-account-id` header with the real account's).
 *
 * `last_refresh` is stamped at write time. Codex refreshes a login it
 * considers stale, and a refresh of a placeholder token would fail — but
 * files() runs on every container creation, including the recreation that
 * follows a reap, so in practice this is rewritten long before it ages out.
 */
function authJson() {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);

  const idToken = [
    b64({ alg: "none", typ: "JWT" }),
    b64({
      sub: "sandbox-placeholder",
      email: "sandbox@invalid",
      iat: now,
      // Far enough out that codex never decides this login needs refreshing.
      exp: now + 365 * 24 * 60 * 60,
      "https://api.openai.com/auth": {
        chatgpt_account_id: "placeholder-account",
        chatgpt_plan_type: "pro",
      },
    }),
    // Unsigned: nothing verifies this, and a real-looking signature would only
    // suggest otherwise.
    Buffer.from("unsigned").toString("base64url"),
  ].join(".");

  return `${JSON.stringify(
    {
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        id_token: idToken,
        access_token: PLACEHOLDER_TOKEN,
        refresh_token: PLACEHOLDER_TOKEN,
        account_id: "placeholder-account",
      },
      last_refresh: new Date().toISOString(),
    },
    null,
    2,
  )}\n`;
}

/**
 * Turn 1:  codex exec        [flags] <prompt>
 * Turn 2+: codex exec resume [flags] <session-id> <prompt>
 *
 * Flags must precede the positionals — clap reads a trailing `-C` as an
 * ambiguous value rather than a flag and exits 2. Note `codex exec resume`
 * accepts strictly fewer flags than `codex exec`; in particular there is no
 * `-C/--cd`, which is fine because execStream already runs every command with
 * WorkingDir=/work/workspace.
 *
 * `--dangerously-bypass-approvals-and-sandbox` is correct *here specifically*,
 * for the same two reasons as Claude Code's bypassPermissions: the sandbox
 * runtime is the security boundary, and an approval prompt would deadlock a
 * headless run with nobody to answer it. It also sidesteps codex's own
 * Landlock/seccomp sandbox, which has no business running inside a microVM
 * that already isolates it. Both arguments assume SANDBOX_RUNTIME=kata — under
 * the `runc` default nothing here is contained.
 *
 * There is no `--max-turns` equivalent, so config.limits.maxTurns does not
 * apply to codex; the turn timeout and the proxy request cap are the bounds.
 */
export function buildArgv({ prompt, agentSessionId, firstTurn, model }) {
  const resuming = !firstTurn && Boolean(agentSessionId);

  const argv = ["codex", "exec"];
  if (resuming) argv.push("resume");

  argv.push(
    "--json",
    // The workspace is not a git repo and codex refuses to run outside one.
    "--skip-git-repo-check",
    "--dangerously-bypass-approvals-and-sandbox",
    "--model",
    // Passed per turn rather than written into config.toml so the model in use
    // is visible in the exec'd argv. It is fixed for the life of the session,
    // which also sidesteps codex's non-fatal warning about resuming a thread
    // under a different model than it was recorded with.
    model,
  );

  if (resuming) argv.push(agentSessionId);
  argv.push(prompt);

  return argv;
}

/**
 * Normalize one `--json` line.
 *
 * Written against real captured output from codex-cli 0.147.0, not inferred.
 * Two event families:
 *
 *   thread.started / turn.started / turn.completed / turn.failed / error
 *   item.started / item.updated / item.completed, each wrapping one `item`
 *
 * and eight item types: agent_message, reasoning, command_execution,
 * file_change, mcp_tool_call, web_search, todo_list, error.
 *
 * The mapping decision worth knowing: a tool call arrives as an item.started
 * and an item.completed sharing one `item.id`, which lines up exactly with our
 * tool_use/tool_result pair — started becomes the call, completed becomes the
 * result. Items with no meaningful in-flight phase (web_search, todo_list)
 * emit a lone tool_use on completion.
 *
 * Unmatched shapes fall through to `raw` with the payload intact, so a future
 * schema change degrades visibly rather than silently.
 */
export function normalize(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return [{ type: "raw", text: line }];
  }

  switch (msg.type) {
    // First line of every turn, resumed turns included — which is why codex
    // never loses its session id the way opencode can.
    case "thread.started":
      return [
        { type: "system", subtype: "thread_started", agentSessionId: msg.thread_id ?? null },
      ];

    case "turn.started":
      return [{ type: "system", subtype: "turn_started" }];

    case "item.started":
      return startedItem(msg.item ?? {});

    case "item.updated":
      // Carries incremental state (a command's output growing, say). Reported
      // rather than dropped, but not re-emitted as a duplicate tool_use.
      return [
        {
          type: "system",
          subtype: "item_updated",
          itemType: msg.item?.type ?? null,
          id: msg.item?.id ?? null,
        },
      ];

    case "item.completed":
      return completedItem(msg.item ?? {});

    case "turn.completed":
      return [
        {
          type: "result",
          subtype: "completed",
          isError: false,
          // Codex has no final-summary field on this event; the last
          // agent_message is the answer. Left null rather than invented.
          text: null,
          durationMs: null,
          numTurns: null,
          usage: msg.usage ?? null,
          // Codex reports tokens, never money.
          totalCostUsd: null,
        },
      ];

    // Emitted instead of turn.completed when the turn dies. Both an `error`
    // (so failures look the same across agents) and a `result` (so a client
    // watching for end-of-turn still sees one).
    case "turn.failed": {
      const message = msg.error?.message ?? "turn failed";
      return [
        { type: "error", message, detail: null },
        {
          type: "result",
          subtype: "failed",
          isError: true,
          text: null,
          durationMs: null,
          numTurns: null,
          usage: null,
          totalCostUsd: null,
        },
      ];
    }

    case "error":
      return [{ type: "error", message: msg.message ?? "unknown error", detail: null }];

    default:
      return [{ type: "raw", payload: msg }];
  }
}

/** item.started → the call half of a tool_use/tool_result pair. */
function startedItem(item) {
  switch (item.type) {
    case "command_execution":
      return [
        {
          type: "tool_use",
          name: "command_execution",
          input: { command: item.command ?? null },
          id: item.id ?? null,
        },
      ];

    case "file_change":
      return [
        {
          type: "tool_use",
          name: "file_change",
          input: { changes: item.changes ?? null },
          id: item.id ?? null,
        },
      ];

    case "mcp_tool_call":
      return [
        {
          type: "tool_use",
          name: `${item.server ?? "mcp"}/${item.tool ?? "unknown"}`,
          input: item.arguments ?? null,
          id: item.id ?? null,
        },
      ];

    default:
      // agent_message, reasoning and friends have no in-flight half worth
      // reporting; they are emitted once, on completion.
      return [];
  }
}

/** item.completed → text, thinking, or the result half of a tool call. */
function completedItem(item) {
  switch (item.type) {
    case "agent_message":
      return [{ type: "text", role: "assistant", text: item.text ?? "" }];

    case "reasoning":
      // Claude Code's thinking events carry no text; codex's summaries do, so
      // the extra field is additive rather than a vocabulary change.
      return [{ type: "thinking", text: item.text ?? null }];

    case "command_execution":
      return [
        {
          type: "tool_result",
          id: item.id ?? null,
          isError: item.exit_code != null && item.exit_code !== 0,
          content: summarize(item.aggregated_output),
        },
      ];

    case "file_change":
      return [
        {
          type: "tool_result",
          id: item.id ?? null,
          isError: item.status === "failed",
          content: summarize(item.changes),
        },
      ];

    case "mcp_tool_call":
      return [
        {
          type: "tool_result",
          id: item.id ?? null,
          isError: Boolean(item.error) || item.status === "failed",
          content: summarize(item.error ?? item.result),
        },
      ];

    // No call/result split to make: one event is the whole story.
    case "web_search":
      return [
        { type: "tool_use", name: "web_search", input: { query: item.query ?? null }, id: item.id ?? null },
      ];

    case "todo_list":
      return [
        { type: "tool_use", name: "todo_list", input: { items: item.items ?? null }, id: item.id ?? null },
      ];

    // Codex reports non-fatal warnings this way too — an unrecognized model id,
    // for instance — so an `error` event here does not necessarily end the turn.
    case "error":
      return [{ type: "error", message: item.message ?? "unknown error", detail: null }];

    default:
      return [{ type: "raw", payload: item }];
  }
}

function summarize(content) {
  if (content == null) return null;
  const text = typeof content === "string" ? content : JSON.stringify(content);
  return text.length > 2000 ? `${text.slice(0, 2000)}… [${text.length} chars]` : text;
}

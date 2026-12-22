/**
 * auth-proxy — the credential boundary.
 *
 * Sandboxes are pointed at http://auth-proxy:8080 and given NO token. This
 * process holds the tokens and attaches them on the way out, so a
 * prompt-injected agent has nothing to exfiltrate: the secret does not exist
 * in its address space.
 *
 * Claude goes to /v1/*, Codex to /chatgpt/<session-id>/*, and DSH to
 * /deepseek/<session-id>/v1/*. Each provider's credential is seeded separately.
 *
 * PUT /_admin/token updates the in-memory credentials until restart. Only
 * DeepSeek can also be seeded at startup from the proxy environment.
 *
 * What this does NOT prevent (by construction, and unfixable): a compromised
 * agent can still *call* this proxy and consume quota. That is bounded here by
 * a per-session request cap, and it is confined to the session's lifetime —
 * unlike a stolen year-long token, which works forever from anywhere.
 */

import express from "express";
import { Readable } from "node:stream";
import { normalizeAnthropicUsage, normalizeChatgptUsage } from "./usage.js";

/**
 * An env var, treating empty as unset — the same rule src/config.js uses.
 *
 * Load-bearing for anything compose passes with a `${VAR:-}` default: that
 * hands the container an EMPTY STRING, which `??` happily accepts, so a
 * plain `process.env.X ?? fallback` would resolve an unset override to "".
 */
function env(name, fallback) {
  const raw = process.env[name];
  return raw === undefined || raw === "" ? fallback : raw;
}

const PORT = Number(process.env.PROXY_PORT ?? 8080);
const MAX_PER_SESSION = Number(process.env.PROXY_MAX_REQUESTS_PER_SESSION ?? 500);
const ADMIN_TOKEN = process.env.PROXY_ADMIN_TOKEN ?? "";
// Refuse a credential this close to expiry rather than let a long turn die
// mid-stream on a token that lapses while the response is still arriving.
const EXPIRY_SKEW_MS = Number(process.env.PROXY_EXPIRY_SKEW_MS ?? 60_000);

// Fail at boot, not on the first seed attempt: this process shares a port and a
// network with the sandboxes, so an unguarded /_admin/token would let any agent
// overwrite the credential.
if (!ADMIN_TOKEN) {
  console.error("[auth-proxy] FATAL: PROXY_ADMIN_TOKEN is not set");
  process.exit(1);
}

// OAuth subscription tokens authenticate differently from API keys:
//   - they go on `Authorization: Bearer`, NOT `x-api-key`
//   - /v1/messages rejects them without this beta header
// Getting either wrong produces a confusing 401 rather than a clear error.
const OAUTH_BETA = "oauth-2025-04-20";

const ANTHROPIC_UPSTREAM = env("UPSTREAM_BASE_URL", "https://api.anthropic.com");
const CHATGPT_UPSTREAM =
  env("CHATGPT_UPSTREAM_BASE_URL", "https://chatgpt.com/backend-api/codex");
const DEEPSEEK_UPSTREAM = env("DEEPSEEK_UPSTREAM_BASE_URL", "https://api.deepseek.com/anthropic");

/**
 * Claude Code's own User-Agent, sent on the usage call only.
 *
 * Not required for a 200 — verified, the call succeeds without it — but the
 * rate-limit bucket this endpoint assigns is reported to differ by client, and
 * an aggressively throttled bucket here would surface as an intermittently
 * empty GET /agents. Cheap insurance on a low-volume call.
 */
const CLAUDE_CODE_UA = env("CLAUDE_CODE_USER_AGENT", "claude-code/2.1.226");

/**
 * The providers this proxy fronts. Everything provider-specific is here, so a
 * fourth agent speaking a fourth API is a table entry plus a route.
 *
 *   upstream   where the request actually goes
 *   accepts    rejects the wrong kind of token at seed time, where the error
 *              message can say why, rather than upstream as an opaque 401
 *   headers    what goes out — never the client's Authorization
 *   usage      quota reporting: where to ask, and how to reduce the answer
 *              to numbers — see the block above GET /_usage/:provider
 */
const PROVIDERS = {
  deepseek: {
    upstream: DEEPSEEK_UPSTREAM,
    accepts: {
      test: (token) => /^sk-[A-Za-z0-9_-]+$/.test(token) && !token.startsWith("sk-ant-"),
      describe: "a DeepSeek API key",
    },
    headers: (req, token) => ({
      "x-api-key": token,
      "content-type": req.get("content-type") ?? "application/json",
      "anthropic-version": req.get("anthropic-version") ?? "2023-06-01",
      ...(req.get("anthropic-beta") ? { "anthropic-beta": req.get("anthropic-beta") } : {}),
      accept: req.get("accept") ?? "application/json",
    }),
  },
  anthropic: {
    upstream: ANTHROPIC_UPSTREAM,
    accepts: {
      test: (t) => t.startsWith("sk-ant-oat01-"),
      describe: "an sk-ant-oat01- subscription token",
    },
    headers: (req, token) => ({
      "content-type": req.get("content-type") ?? "application/json",
      "anthropic-version": req.get("anthropic-version") ?? "2023-06-01",
      authorization: `Bearer ${token}`,
      "anthropic-beta": mergeBeta(req.get("anthropic-beta")),
      accept: req.get("accept") ?? "application/json",
    }),

    usage: {
      // Undocumented, and the same endpoint Claude Code's own /usage reads.
      // Note it is NOT under /v1 — the forwarding route would never match it.
      url: env("ANTHROPIC_USAGE_URL", `${ANTHROPIC_UPSTREAM}/api/oauth/usage`),
      headers: (token) => ({
        authorization: `Bearer ${token}`,
        "anthropic-beta": OAUTH_BETA,
        "anthropic-version": "2023-06-01",
        "user-agent": CLAUDE_CODE_UA,
        accept: "application/json",
      }),
      normalize: normalizeAnthropicUsage,
    },
  },

  chatgpt: {
    // Where a real codex sends its turns under a ChatGPT login. Our sandbox
    // codex is configured with base_url=<this host>/chatgpt/<session-id> and
    // appends "/responses", so the session id is stripped along with the
    // prefix and the rest of the path lands here unchanged.
    upstream: CHATGPT_UPSTREAM,
    accepts: {
      // ChatGPT access tokens are JWTs, not sk- keys. Checking for the three
      // dot-separated segments rejects an API key pasted into the wrong slot,
      // which would otherwise fail upstream as an opaque 401.
      test: (t) => t.split(".").length === 3,
      describe: "a ChatGPT OAuth access token (a JWT, from ~/.codex/auth.json)",
    },
    // Unlike the Anthropic route, this forwards the client's headers rather
    // than rebuilding them: the ChatGPT backend expects codex's own
    // originator, session-id and x-codex-* headers, and inventing them here
    // would mean tracking codex's internals forever. The two that carry
    // identity are replaced outright — the sandbox's copies are placeholders.
    headers: (req, token, extra) => {
      const out = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (DROP_HEADERS.has(k)) continue;
        out[k] = v;
      }
      out.authorization = `Bearer ${token}`;
      if (extra?.accountId) out["chatgpt-account-id"] = extra.accountId;
      return out;
    },

    usage: {
      // A SIBLING of the codex upstream, not a path under it
      // (…/backend-api/wham/usage vs …/backend-api/codex), so this cannot be
      // derived from `upstream` without string surgery on someone else's URL.
      url: env("CHATGPT_USAGE_URL", "https://chatgpt.com/backend-api/wham/usage"),
      headers: (token, extra) => {
        const out = {
          authorization: `Bearer ${token}`,
          "user-agent": env("CODEX_USER_AGENT", "codex_cli_rs/0.56.0"),
          accept: "application/json",
        };
        if (extra?.accountId) out["chatgpt-account-id"] = extra.accountId;
        return out;
      },
      normalize: normalizeChatgptUsage,
    },
  },
};

/**
 * Headers never passed upstream.
 *
 * `authorization` and `chatgpt-account-id` are replaced rather than dropped;
 * they are listed so a sandbox-supplied value can never survive by accident.
 * The rest are hop-by-hop or would misdescribe the forwarded request.
 */
const DROP_HEADERS = new Set([
  "authorization",
  "chatgpt-account-id",
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "accept-encoding",
]);

const DEFAULT_PROVIDER = "anthropic";

/**
 * Model listings, which the orchestrator fetches to answer GET /agents.
 *
 * Exempt from the per-session cap, because they are not the session's traffic:
 * one operator refreshing a model picker must not spend the quota that bounds
 * a compromised agent.
 *
 * Matched on METHOD AND PATH rather than on the session id the caller claims,
 * since a sandbox can set `x-agent-session` to anything. That means a sandbox
 * can also issue uncounted GETs to these two paths — which buys it a list of
 * model names it could read off its own config, no model inference, and no
 * credential. Gap 2 in the README (an agent can already reset its own counter)
 * is the larger version of this hole and has the same fix.
 */
const LISTING_PATH = /^\/(v1\/)?models(\?|$)/;

function isListing(req, upstreamPath) {
  return req.method === "GET" && LISTING_PATH.test(upstreamPath);
}

/**
 * One credential slot per provider.
 *
 * `accountId` is only meaningful for chatgpt, where the backend wants the
 * account alongside the token.
 *
 * @type {Map<string, {value: string, accountId: string|null, expiresAt: number|null, source: string, seededAt: number}>}
 */
const credentials = new Map();

function storeCredential(provider, value, source, expiresAt = null, accountId = null) {
  credentials.set(provider, { value, accountId, expiresAt, source, seededAt: Date.now() });
}

function seedDeepSeek(key) {
  if (!key) return;
  if (!PROVIDERS.deepseek.accepts.test(key)) {
    console.warn("[auth-proxy] Ignoring invalid DEEPSEEK_API_KEY. DeepSeek requires manual seeding.");
    return;
  }
  storeCredential("deepseek", key, "environment");
  console.log("[auth-proxy] DeepSeek credential seeded from environment");
}

seedDeepSeek(process.env.DEEPSEEK_API_KEY);

/**
 * Resolve a provider's credential, or the reason there isn't one.
 *
 * `expiresAt: null` means "no known expiry" — the `claude setup-token` case,
 * where the token lasts about a year and carries no expiry metadata, and the
 * usual case for an OpenAI API key. A token lifted from a local
 * ~/.claude/.credentials.json lasts 8 hours and passes its real expiry, so a
 * lapsed one fails here as a clear 503 instead of reaching upstream and coming
 * back as a 401 that looks like an agent bug.
 */
function resolveCredential(provider) {
  const credential = credentials.get(provider);
  if (!credential) {
    return { error: `no ${provider} credential seeded — PUT /_admin/token` };
  }
  if (credential.expiresAt !== null && credential.expiresAt - EXPIRY_SKEW_MS <= Date.now()) {
    return { error: `seeded ${provider} credential has expired — PUT /_admin/token to reseed` };
  }
  return { value: credential.value, accountId: credential.accountId };
}

const app = express();

// Bodies are opaque to us — we forward bytes untouched so we never have to
// keep pace with request-shape changes.
app.use(express.raw({ type: "*/*", limit: "64mb" }));

/** Per-session request counters. Reset when a session is deleted. */
const counters = new Map();

// Which slots are filled, without their contents.
app.get("/healthz", (_req, res) => res.json({ ok: true, seeded: [...credentials.keys()] }));

// The orchestrator calls this on session teardown so counters don't leak.
app.delete("/_admin/sessions/:id", (req, res) => {
  counters.delete(req.params.id);
  res.status(204).end();
});

/** A usage call that hangs would hang GET /agents behind it. */
const USAGE_TIMEOUT_MS = Number(env("PROXY_USAGE_TIMEOUT_MS", 10_000));

/**
 * Quota for one provider, reduced to numbers.
 *
 * WHY THE PROXY NORMALIZES THIS, when model listings are forwarded raw and
 * normalized by the adapter. Both upstream payloads carry more than quota:
 * ChatGPT's names the account's email, user id and account id, and Anthropic's
 * carries credit spend. This route is reachable from the sandbox network — the
 * same hole documented on isListing() — so forwarding either body verbatim
 * would hand a prompt-injected agent the operator's identity for free. Reducing
 * here means the only thing that can leave is a percentage and a timestamp.
 *
 * Uncounted, like the listing paths and for the same reason: an operator
 * refreshing a usage panel is not the session's traffic and must not spend the
 * budget that bounds a compromised agent. This route touches no counter at all.
 *
 * Unauthenticated for the same reason DELETE /_admin/sessions/:id is — the
 * orchestrator holds no admin token, and giving it one to read a percentage
 * would put a credential-rotating secret in a second process.
 */
app.get("/_usage/:provider", async (req, res) => {
  const providerName = req.params.provider;
  const spec = PROVIDERS[providerName]?.usage;

  if (!spec) {
    const known = Object.keys(PROVIDERS).filter((p) => PROVIDERS[p].usage);
    return res.status(404).json({
      error: {
        type: "not_found",
        message: `no usage endpoint for provider '${providerName}'; have: ${known.join(", ")}`,
      },
    });
  }

  const resolved = resolveCredential(providerName);
  if (resolved.error) {
    return res.status(503).json({ error: { type: "api_error", message: resolved.error } });
  }

  let upstream;
  let raw;
  try {
    upstream = await fetch(spec.url, {
      headers: spec.headers(resolved.value, { accountId: resolved.accountId }),
      signal: AbortSignal.timeout(USAGE_TIMEOUT_MS),
    });
    raw = await upstream.text();
  } catch (err) {
    const message =
      err.name === "TimeoutError"
        ? `${providerName} usage timed out after ${USAGE_TIMEOUT_MS}ms`
        : `${providerName} usage request failed: ${err.message}`;
    console.error(`[auth-proxy] ${message}`);
    return res.status(502).json({ error: { type: "api_error", message } });
  }

  if (!upstream.ok) {
    // Pass the status through so a lapsed token reads as 401 rather than as a
    // generic failure, but not the body — see the identity note above.
    console.warn(`[auth-proxy] ${providerName} usage upstream ${upstream.status}`);
    return res.status(upstream.status).json({
      error: {
        type: "api_error",
        message: `${providerName} usage upstream returned ${upstream.status}`,
      },
    });
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return res.status(502).json({
      error: { type: "api_error", message: `${providerName} usage returned non-JSON` },
    });
  }

  res.json({ provider: providerName, ...spec.normalize(parsed), fetchedAt: new Date().toISOString() });
});

/**
 * Guards the credential slot. Scoped to this one route rather than all of
 * /_admin/* so the counter route above keeps working without the orchestrator
 * having to carry a second token — see README "Known gaps" for what that leaves
 * open, and why this port ought to move off the sandbox network entirely.
 */
function requireAdmin(req, res, next) {
  const provided = (req.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (provided !== ADMIN_TOKEN) {
    return res.status(401).json({ error: "unauthorized" });
  }
  next();
}

/**
 * Seed or rotate one provider's credential.
 *
 * `provider` defaults to "anthropic", so every existing seeding recipe keeps
 * working unchanged.
 *
 * The anthropic slot takes either kind of subscription token: `claude
 * setup-token` output (omit expiresAt) or claudeAiOauth.accessToken from a
 * local .credentials.json (pass its expiresAt, and expect to do this every 8
 * hours).
 *
 * The chatgpt slot takes `tokens.access_token` and `tokens.account_id` from a
 * local ~/.codex/auth.json, written there by `codex login`.
 *
 * There is deliberately no GET. Nothing reads a credential back out over HTTP.
 */
app.put("/_admin/token", requireAdmin, (req, res) => {
  let body;
  try {
    body = JSON.parse(req.body?.toString("utf8") || "{}");
  } catch {
    return res.status(400).json({ error: "body must be JSON" });
  }

  const {
    accessToken,
    expiresAt = null,
    source = "admin",
    provider = DEFAULT_PROVIDER,
    accountId = null,
  } = body;

  const spec = PROVIDERS[provider];
  if (!spec) {
    return res.status(400).json({
      error: `unknown provider '${provider}'; expected one of: ${Object.keys(PROVIDERS).join(", ")}`,
    });
  }

  // Each provider authenticates one specific way — the anthropic slot with
  // `Authorization: Bearer` plus the OAuth beta header, which is the
  // subscription path. Wrong-shaped tokens (an sk-ant-api03- API key, which
  // needs `x-api-key` instead) would fail upstream as an opaque 401, so they
  // are rejected here where the error can say why.
  if (typeof accessToken !== "string" || !spec.accepts.test(accessToken)) {
    return res.status(400).json({ error: `accessToken must be ${spec.accepts.describe}` });
  }

  // expiresAt is epoch milliseconds. Rejecting a string is not pedantry: the
  // field is a JSON *number* in Claude Code's .credentials.json, and a reader
  // that quietly accepts the wrong type is a reader that silently never checks
  // expiry at all.
  if (expiresAt !== null && !Number.isFinite(expiresAt)) {
    return res.status(400).json({ error: "expiresAt must be epoch milliseconds or null" });
  }
  if (expiresAt !== null && expiresAt <= Date.now()) {
    return res.status(400).json({ error: "expiresAt is already in the past" });
  }

  // The ChatGPT backend refuses a token without the account it belongs to, and
  // the sandbox's copy of that header is a placeholder, so there is nothing to
  // fall back to. Failing here beats a 401 that looks like an agent bug.
  if (provider === "chatgpt" && (typeof accountId !== "string" || !accountId)) {
    return res.status(400).json({
      error: "chatgpt requires accountId (tokens.account_id from ~/.codex/auth.json)",
    });
  }

  storeCredential(provider, accessToken, String(source), expiresAt,
    typeof accountId === "string" && accountId ? accountId : null);

  const expires = expiresAt === null ? "no known expiry" : new Date(expiresAt).toISOString();
  console.log(`[auth-proxy] ${provider} credential seeded from "${String(source)}" (${expires})`);

  res.json({
    ok: true,
    provider,
    source: String(source),
    expiresAt,
    expiresInSeconds: expiresAt === null ? null : Math.round((expiresAt - Date.now()) / 1000),
  });
});

/**
 * The forwarding path, shared by every provider. The only things that differ
 * are which credential slot is consulted, which headers go out, and where the
 * request lands — all of them read off the PROVIDERS table.
 *
 * `resolvePath` maps the incoming URL to the upstream one and, on the way,
 * reports which session the request belongs to. Anthropic learns that from a
 * header; codex has no way to send one on this route, so its session id is a
 * path segment instead.
 */
function forward(providerName, resolvePath) {
  const spec = PROVIDERS[providerName];

  return async (req, res) => {
    const { sessionId, upstreamPath } = resolvePath(req);

    // Checked before the counter moves: a request we cannot serve should not
    // spend the session's quota.
    const resolved = resolveCredential(providerName);
    if (resolved.error) {
      console.warn(`[auth-proxy] refusing request for session ${sessionId}: ${resolved.error}`);
      return res.status(503).json({
        type: "error",
        error: { type: "api_error", message: resolved.error },
      });
    }

    // Counted per session, not per session-and-provider: the cap bounds what
    // one compromised agent can spend, and it only ever speaks one API.
    // Listings are neither counted nor capped — see isListing().
    if (!isListing(req, upstreamPath)) {
      const used = (counters.get(sessionId) ?? 0) + 1;
      counters.set(sessionId, used);

      if (used > MAX_PER_SESSION) {
        console.warn(`[auth-proxy] session ${sessionId} exceeded ${MAX_PER_SESSION} requests`);
        return res.status(429).json({
          type: "error",
          error: { type: "rate_limit_error", message: "per-session proxy request cap exceeded" },
        });
      }
    }

    const hasBody = !["GET", "HEAD"].includes(req.method);

    // Notably we never forward the client's Authorization header — the sandbox
    // has no credential to send, and echoing an attacker-supplied one would
    // defeat the boundary.
    const headers = spec.headers(req, resolved.value, { accountId: resolved.accountId });

    try {
      const upstream = await fetch(spec.upstream + upstreamPath, {
        method: req.method,
        headers,
        body: hasBody && req.body?.length ? req.body : undefined,
        // Every one of these agents streams; without this Node buffers the
        // whole response and the agent appears to hang until the turn ends.
        duplex: "half",
        ...(providerName === "deepseek" ? { redirect: "error" } : {}),
      });

      res.status(upstream.status);
      for (const [k, v] of upstream.headers) {
        // Let Node recompute framing; copying these corrupts the stream.
        if (k === "content-encoding" || k === "content-length" || k === "transfer-encoding") continue;
        res.setHeader(k, v);
      }

      if (!upstream.body) return res.end();
      Readable.fromWeb(upstream.body).pipe(res);
    } catch (err) {
      console.error(`[auth-proxy] ${providerName} upstream error: ${err.message}`);
      if (!res.headersSent) {
        res.status(502).json({
          type: "error",
          error: { type: "api_error", message: "upstream request failed" },
        });
      } else {
        res.end();
      }
    }
  };
}

/**
 * /chatgpt/<session-id>/<rest> → <upstream>/<rest>
 *
 * The session id is a path segment because codex, on this route, has no way to
 * send a custom header — `env_http_headers` applies only to API-key providers.
 * It is not a secret: the sandbox is told its own id anyway. It is also not
 * trusted for anything but counting; a sandbox that lies about it can only
 * misattribute its own quota, which gap 2 in the README already lets it do.
 */
const CHATGPT_PATH = /^\/chatgpt\/([^/]+)(\/.*)?$/;

app.all(CHATGPT_PATH, forward("chatgpt", (req) => {
  const [, sessionId, rest] = req.path.match(CHATGPT_PATH);
  const query = req.originalUrl.slice(req.path.length);
  return { sessionId, upstreamPath: `${rest ?? ""}${query}` };
}));

const DEEPSEEK_PATH = /^\/deepseek\/([a-f0-9-]{36})(\/v1\/(?:messages|files(?:\/[a-z0-9_-]+)?))$/i;
app.all(DEEPSEEK_PATH, forward("deepseek", (req) => {
  const [, sessionId, upstreamPath] = req.path.match(DEEPSEEK_PATH);
  return { sessionId, upstreamPath: upstreamPath + req.originalUrl.slice(req.path.length) };
}));

app.all(/^\/v1\//, forward("anthropic", (req) => ({
  // The orchestrator stamps this header onto the sandbox's env-derived
  // requests so quota can be attributed per session.
  sessionId: req.get("x-agent-session") ?? "unknown",
  upstreamPath: req.originalUrl,
})));

app.use((_req, res) => res.status(404).json({ error: "not found" }));

function mergeBeta(clientValue) {
  const parts = new Set([OAUTH_BETA]);
  for (const p of (clientValue ?? "").split(",")) {
    const t = p.trim();
    if (t) parts.add(t);
  }
  return [...parts].join(",");
}

const server = app.listen(PORT, () => {
  console.log(`[auth-proxy] listening on ${server.address().port} (cap ${MAX_PER_SESSION}/session)`);
  console.log(`[auth-proxy]   /v1/*                   → ${PROVIDERS.anthropic.upstream}`);
  console.log(`[auth-proxy]   /chatgpt/<session-id>/* → ${PROVIDERS.chatgpt.upstream}`);
  console.log(`[auth-proxy]   /deepseek/<session-id>/* → ${PROVIDERS.deepseek.upstream}`);
  for (const [name, spec] of Object.entries(PROVIDERS)) {
    if (spec.usage) console.log(`[auth-proxy]   /_usage/${name}${" ".repeat(Math.max(0, 16 - name.length))}→ ${spec.usage.url}`);
  }
  if (!credentials.size) console.warn("[auth-proxy] no credentials yet — every request 503s until PUT /_admin/token");
});

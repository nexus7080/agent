/**
 * Model discovery plumbing.
 *
 * Two things every adapter's listModels() needs and none of them should own:
 * a fetch with a timeout, and a TTL cache.
 *
 * WHY NO CONTAINER. The obvious way to ask opencode what models it supports is
 * to run `opencode models` in a sandbox. That means a container boot (seconds,
 * and slower still under kata, which boots a VM), scraping CLI output that has
 * no compatibility contract, and a
 * second container lifecycle to leak on failure — all to reach models.dev,
 * which this process can simply fetch itself. The two subscription agents are
 * the same story: their lists come from HTTP endpoints, reached through
 * auth-proxy so that the credential stays where it is.
 *
 * Nothing here imports an adapter. Adapters import this, and src/agent.js
 * wires the two together, so there is no cycle.
 */

import { config } from "./config.js";

/**
 * The session id the orchestrator's own listing calls travel under.
 *
 * auth-proxy exempts listing requests from the per-session cap by PATH rather
 * than by this id (a sandbox can set the header to anything), so this is for
 * log attribution only — it is not a capability.
 */
export const LISTING_SESSION = "_orchestrator";

/**
 * GET JSON with a deadline.
 *
 * A listing endpoint that hangs would otherwise hang GET /agents and, because
 * model ids are validated at session creation, POST /sessions with it.
 */
export async function fetchJson(url, { headers = {}, timeoutMs } = {}) {
  const signal = AbortSignal.timeout(timeoutMs ?? config.models.timeoutMs);

  let response;
  try {
    response = await fetch(url, { headers, signal });
  } catch (err) {
    // TimeoutError's own message is just "The operation was aborted", which
    // says nothing about which upstream stalled.
    throw new Error(
      err.name === "TimeoutError" ? `timed out after ${config.models.timeoutMs}ms` : err.message,
    );
  }

  const body = await response.text();

  if (!response.ok) {
    // Surface the upstream's own words — an unseeded credential slot answers
    // 503 with a message that says exactly that, and it should reach the
    // caller rather than becoming a generic "listing failed".
    let detail = body.slice(0, 300);
    try {
      const parsed = JSON.parse(body);
      detail = parsed?.error?.message ?? parsed?.detail ?? detail;
    } catch {
      /* not JSON; the raw prefix is the best available */
    }
    throw new Error(`${response.status} ${detail}`.trim());
  }

  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`upstream returned non-JSON (${body.slice(0, 120)})`);
  }
}

/** @type {Map<string, {expiresAt: number, value: unknown}>} */
const cache = new Map();

/**
 * Cache a listing for `ttlMs`, defaulting to config.models.cacheTtlMs.
 *
 * The TTL is per call because the two things cached here decay at completely
 * different rates: a model list is stale after ten minutes, a quota reading is
 * stale after one turn. Sharing the model TTL would make GET /agents report a
 * ten-minute-old percentage, which is worse than not reporting one.
 *
 * Failures are deliberately NOT cached: an unseeded credential is the common
 * first-run failure, and caching it would leave /agents wrong for ten minutes
 * after the operator fixes it.
 */
export async function withCache(key, fn, ttlMs = config.models.cacheTtlMs) {
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value;

  const value = await fn();
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
  return value;
}

/** Drop cached listings. Exported for tests and for a future admin route. */
export function clearCache() {
  cache.clear();
}

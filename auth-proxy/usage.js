/**
 * Usage payloads → windows.
 *
 * Pure functions, kept out of index.js so they can be tested without booting a
 * listener or holding a credential. Everything provider-shaped about quota
 * lives here; index.js owns only where to ask and with which token.
 *
 * WHY REDUCING HAPPENS AT ALL. Both upstreams answer with far more than quota:
 * the ChatGPT one names the account's email, user id and account id, and the
 * Anthropic one carries credit spend. GET /_usage/:provider is reachable from
 * the sandbox network, so anything left in these objects is something a
 * prompt-injected agent can read. Only a percentage and a timestamp survive.
 */

/**
 * Seconds → the shortest honest label, or null.
 *
 * Unrecognized lengths are reported rather than mapped to a guess, because the
 * window length is a PLAN ATTRIBUTE: a free ChatGPT account reports a 30-day
 * primary window where a paid one reports 5 hours, so a hardcoded "5h" would
 * be wrong for a whole class of accounts.
 */
export function windowLabel(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds % 86_400 === 0) return `${seconds / 86_400}d`;
  if (seconds % 3_600 === 0) return `${seconds / 3_600}h`;
  return `${Math.round(seconds / 60)}m`;
}

/** Percentages arrive as 13.700000000000001. One decimal is plenty. */
export function pct(n) {
  return typeof n === "number" && Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}

/**
 * Upstream timestamps → ISO 8601, or null.
 *
 * Anthropic sends microsecond precision with a +00:00 offset and ChatGPT sends
 * epoch seconds. Date handles both; the guard is so an unparseable value
 * becomes null rather than the string "Invalid Date".
 */
export function isoOrNull(value) {
  if (value == null) return null;
  const ms = typeof value === "number" ? value * 1000 : Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Which Anthropic buckets are read, and their labels.
 *
 * Deliberately a fixed list. The same response carries a drawer of codenamed
 * buckets (`tangelo`, `nimbus_quill`, `amber_ladder`, `iguana_necktie`,
 * `cinder_cove` …) that are unreleased features: they appear, change shape and
 * vanish between deploys, so ranging over the object's keys would make this
 * endpoint's output change without anyone touching this repo.
 *
 * The per-model weekly buckets are included because they are real and, on a
 * Max plan, usually the binding constraint. They read null on plans without
 * them and are simply skipped.
 */
const ANTHROPIC_WINDOWS = [
  ["five_hour", "5h"],
  ["seven_day", "7d"],
  ["seven_day_opus", "7d opus"],
  ["seven_day_sonnet", "7d sonnet"],
];

/** Anthropic's /api/oauth/usage payload. */
export function normalizeAnthropicUsage(body) {
  const windows = [];

  for (const [key, label] of ANTHROPIC_WINDOWS) {
    const w = body?.[key];
    const utilization = pct(w?.utilization);
    if (utilization === null) continue;
    windows.push({
      key,
      label,
      utilization,
      resetsAt: isoOrNull(w.resets_at),
      // Not reported by this endpoint. The "seven_day" window is known to roll
      // on a cadence of its own, so deriving a length from the name would be
      // inventing a fact — resetsAt is the only trustworthy answer.
      windowSeconds: null,
    });
  }

  return {
    windows,
    // Not named on this endpoint.
    planType: null,
    // No boolean upstream either; a full window is the only thing that means
    // "this agent cannot currently run".
    limitReached: windows.some((w) => w.utilization >= 100),
  };
}

/** The ChatGPT backend's /wham/usage payload. */
export function normalizeChatgptUsage(body) {
  const rateLimit = body?.rate_limit ?? {};
  const windows = [];

  for (const [key, w] of [
    ["primary", rateLimit.primary_window],
    ["secondary", rateLimit.secondary_window],
  ]) {
    const utilization = pct(w?.used_percent);
    if (utilization === null) continue;
    windows.push({
      key,
      label: windowLabel(w.limit_window_seconds),
      utilization,
      resetsAt: isoOrNull(w.reset_at),
      windowSeconds: w.limit_window_seconds ?? null,
    });
  }

  return {
    windows,
    planType: body?.plan_type ?? null,
    limitReached: Boolean(rateLimit.limit_reached),
  };
}

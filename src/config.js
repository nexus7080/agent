/**
 * Single source of truth for configuration.
 *
 * Everything is read once at import time so that a misconfigured deployment
 * fails loudly at boot rather than on the first request.
 */

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} must be an integer, got ${raw}`);
  return n;
}

function str(name, fallback) {
  const raw = process.env[name];
  return raw === undefined || raw === "" ? fallback : raw;
}

function bool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return raw !== "0" && raw.toLowerCase() !== "false";
}

/**
 * Comma-separated list. Empty means "unset", matching str() and int() — which
 * matters because docker-compose passes `${VAR:-}` through as an empty string,
 * so treating "" as an explicit empty list would silently strip the defaults.
 */
function list(name, fallback) {
  const raw = process.env[name];
  const source = raw === undefined || raw === "" ? fallback : raw;
  return source
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Exactly what dpkg and apt need, and nothing else.
 *
 * CHOWN/FOWNER/FSETID: dpkg chowns and chmods what it extracts, and preserves
 * setuid/setgid bits. DAC_OVERRIDE: /work is owned by uid 1001 in the image, so
 * without it root cannot write to the very volume it is meant to work in — see
 * SANDBOX_ROOT below. SETUID/SETGID: apt drops to the `_apt` user to download,
 * and maintainer scripts use runuser. SETFCAP: packages that ship file
 * capabilities (ping, for one) fail to unpack without it.
 *
 * Deliberately ABSENT, though both are in Docker's default set:
 *   NET_RAW — sandboxes share agent-net with auth-proxy and with EACH OTHER, so
 *             this would let one session ARP-spoof the proxy and read every
 *             other session's model traffic. apt does not need it; ping does.
 *   MKNOD   — inert today (the device cgroup blocks opening what you create),
 *             but it is one loosened setting away from `mknod /dev/sda`.
 */
const APT_CAPS = "CHOWN,DAC_OVERRIDE,FOWNER,FSETID,SETUID,SETGID,SETFCAP";

/**
 * Root inside the sandbox, with enough capability to run `apt-get install`.
 *
 * OFF by default, and the default is the point: normally the agent is an
 * unprivileged uid with CapDrop:["ALL"], which is a meaningfully smaller target
 * than a stock container. Turning this on gives up that margin — see the README
 * gap on what it costs, and read it before pairing this with runtime=runc.
 */
const sandboxRoot = bool("SANDBOX_ROOT", false);

export const config = {
  port: int("PORT", 3000),

  // Static bearer token guarding every route. Empty disables auth, which is
  // only acceptable when the server is bound to localhost.
  apiToken: str("API_TOKEN", ""),

  sandbox: {
    // The entire isolation story lives in this one value. "runc" is a plain
    // container sharing the HOST kernel — the default only because it needs
    // nothing installed, and not an isolation boundary in any sense. "kata" is
    // Kata Containers: each sandbox gets its own kernel inside a microVM,
    // which is the mode this server is meant to run in. Needs KVM on the host.
    runtime: str("SANDBOX_RUNTIME", "runc"),
    image: str("SANDBOX_IMAGE", "agent-sandbox:latest"),
    network: str("SANDBOX_NETWORK", "agent-net"),
    // See APT_CAPS above. These three move TOGETHER — root with no capabilities
    // cannot write to a volume owned by 1001, and uid 1001 holding CAP_CHOWN is
    // a privilege it has no use for — so one switch sets all three, with the
    // individual vars left as escape hatches rather than as the interface.
    root: sandboxRoot,
    user: str("SANDBOX_USER", sandboxRoot ? "root" : "agent"),
    // The NUMERIC form of the above. Docker's putArchive extracts as root and
    // honours the uid/gid in the tar header, so files we push in are owned by
    // whoever this says — and a tar header cannot carry a user *name*. Must
    // match `useradd --uid` in sandbox/Dockerfile or the agent gets files it
    // cannot read.
    uid: int("SANDBOX_UID", sandboxRoot ? 0 : 1001),
    // Added back on top of CapDrop:["ALL"]. Empty unless root mode is on: an
    // unprivileged agent has no use for any of them.
    capAdd: sandboxRoot ? list("SANDBOX_CAP_ADD", APT_CAPS) : [],
    memoryMb: int("SANDBOX_MEMORY_MB", 2048),
    cpus: Number(str("SANDBOX_CPUS", "1")),
    pidsLimit: int("SANDBOX_PIDS_LIMIT", 512),
    tmpfsSizeMb: int("SANDBOX_TMPFS_MB", 256),
  },

  // Which adapter a session uses when the client doesn't say. There is no
  // equivalent for the MODEL: it is chosen per session from what GET /agents
  // reports, and a session cannot be created without one. A default model is
  // the wrong thing to have — it silently pins every session to whatever was
  // current when the env var was last edited, which is how CODEX_MODEL came to
  // name a model the subscription no longer serves.
  defaultAgent: str("DEFAULT_AGENT", "claude"),

  models: {
    // Model lists are fetched, not hardcoded. Each is one HTTP call the
    // orchestrator makes itself — nothing here execs into a sandbox, because
    // GET /agents has to answer when no session exists.
    cacheTtlMs: int("MODELS_CACHE_TTL_MS", 10 * 60 * 1000),
    // The registry `opencode models` reads. Carries per-model cost, which is
    // what makes "free only" an exact filter rather than a maintained list.
    registryUrl: str("MODELS_REGISTRY_URL", "https://models.dev/api.json"),
    // Only opencode models costing nothing are offered. They live on the
    // `opencode` (zen) provider and need no credential at all — see
    // src/agents/opencode.js for why that is load-bearing rather than thrifty.
    opencodeFreeOnly: str("OPENCODE_FREE_ONLY", "1") !== "0",
    // Codex's listing endpoint gates on this: a version it does not recognize
    // returns 200 with an EMPTY list rather than an error. Keep it in step
    // with the @openai/codex version in sandbox/Dockerfile, or every codex
    // session becomes uncreatable with no visible reason.
    codexClientVersion: str("CODEX_CLIENT_VERSION", "0.147.0"),
    // Per-request timeout for the three listing calls.
    timeoutMs: int("MODELS_TIMEOUT_MS", 10_000),
    // Quota readings get their own, much shorter TTL: a model list is stale
    // after ten minutes, a percentage is stale after a turn. 60s matches what
    // the vendors' own clients poll at, and it is what keeps a busy deployment
    // from turning GET /agents into two upstream calls per request.
    usageCacheTtlMs: int("USAGE_CACHE_TTL_MS", 60 * 1000),
  },

  // Where the agent's world lives inside the sandbox, across TWO mounts:
  //
  //   /work            per-session volume — every agent's state directory,
  //                    which is what lets a reaped container come back and
  //                    still resume its conversation. Never shared.
  //   /work/workspace  workspace volume, mounted ON TOP of the one above.
  //                    The only path reachable through the file API, and the
  //                    only thing two sessions can share.
  //
  // The split is not organisational tidiness — merging the two mounts breaks
  // codex. Sharing all of /work would share CODEX_HOME, whose config.toml
  // carries a per-session proxy URL that is rewritten on every container
  // creation, so two codex sessions on one volume would silently bill each
  // other's quota. See src/agents/codex.js.
  paths: {
    volumeMount: "/work",
    workspace: "/work/workspace",
    claudeHome: "/work/.claude",
    opencodeData: "/work/.opencode-data",
    opencodeConfig: "/work/.opencode-config",
    codexHome: "/work/.codex",
  },

  // Endpoints the sandbox is given. Note the sandbox receives NO credential:
  // auth-proxy holds it and injects it outside the sandbox boundary.
  //
  // General egress is direct (no forward proxy), so it is unrestricted and
  // unlogged. Only model traffic is routed.
  proxies: {
    anthropicBaseUrl: str("SANDBOX_ANTHROPIC_BASE_URL", "http://auth-proxy:8080"),
    deepseekBaseUrl: str("SANDBOX_DEEPSEEK_BASE_URL", "http://auth-proxy:8080/deepseek"),
    // Codex speaks the OpenAI Responses API against the ChatGPT backend, so it
    // gets a separate prefix on the same proxy, backed by a separate
    // credential slot and a separate upstream. The session id is appended to
    // this per session — the path is how codex traffic gets attributed, since
    // codex has no way to send a custom header on this route.
    chatgptBaseUrl: str("SANDBOX_CHATGPT_BASE_URL", "http://auth-proxy:8080/chatgpt"),
  },

  // Where the orchestrator reaches auth-proxy. Not the same thing as the URLs
  // handed to the sandbox above: those are resolved inside the sandbox
  // network, this one is used by this process — to drop a session's request
  // counter, and to list models on a credential it is never shown.
  authProxyUrl: str("AUTH_PROXY_ADMIN_URL", "http://auth-proxy:8080"),

  limits: {
    // A turn that outlives this is killed and reported as an error event.
    turnTimeoutMs: int("TURN_TIMEOUT_MS", 15 * 60 * 1000),
    // Containers idle past this are stopped; their volume survives.
    idleTimeoutMs: int("IDLE_TIMEOUT_MS", 10 * 60 * 1000),
    reaperIntervalMs: int("REAPER_INTERVAL_MS", 60 * 1000),
    maxTurns: int("MAX_TURNS", 40),
    maxUploadBytes: int("MAX_UPLOAD_BYTES", 64 * 1024 * 1024),
    maxSessions: int("MAX_SESSIONS", 200),
    // Replay buffer per session, holding the current or most recent turn so a
    // late subscriber to GET /sessions/:id/events sees what it missed. One
    // turn, not a rolling window — see src/events.js. Worst case is this times
    // maxSessions, so 256KB x 20 = 5MB.
    eventBufferBytes: int("EVENT_BUFFER_BYTES", 256 * 1024),
  },

  dockerSocket: str("DOCKER_SOCKET", "/var/run/docker.sock"),
};

/** Names derived from a session or volume id. Both are validated as UUIDs first. */
export const naming = {
  container: (id) => `sandbox-${id}`,
  // Two prefixes because there are two volumes per sandbox — see paths above.
  // A session's own workspace volume uses the session id, so an unshared
  // session still has exactly one name for each.
  volume: (id) => `sess-${id}`,
  workspaceVolume: (id) => `ws-${id}`,
  // Lets us reconcile state after an orchestrator restart without a database.
  labels: (id) => ({
    "agent-sandbox.managed": "true",
    "agent-sandbox.session": id,
  }),
  // Workspace volumes carry the same `managed` label, so one filter finds
  // both containers and volumes.
  volumeLabels: (id) => ({
    "agent-sandbox.managed": "true",
    "agent-sandbox.volume": id,
  }),
  labelFilter: { label: ["agent-sandbox.managed=true"] },
};

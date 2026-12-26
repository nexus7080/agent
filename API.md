# agent-sandbox-server — HTTP API reference

Audience: an LLM acting as a client of this server (writing code against it, or
driving it directly). This document is normative for the wire surface; it is
derived from `src/server.js`, `src/session.js`, `src/agent.js`, `src/volume.js`,
`src/events.js`, `src/config.js` and `src/agents/*`. Where behaviour depends on
deployment config, the env var and its default are named.

---

## 1. What this server is

An orchestrator that runs headless coding-agent CLIs (Claude Code, opencode,
codex) inside per-session Docker sandboxes and exposes them over REST + SSE.

Model of the world, in dependency order:

```
volume               Docker named volume containing files.
  └── session        one agent, one model, a primary workspace and optional mounts.
        └── turn     one prompt → one SSE stream of normalized events.
```

Invariants you can rely on:

- A session has exactly **one agent** and **one model**, fixed at creation. There
  is no endpoint to change either. To switch, create another session.
- A session has one primary workspace and up to 16 additional mounted volumes.
  This configuration is fixed at creation.
- Turns require exclusive access to their primary workspace. Additional mounts
  allow shared reads and optional locking. Conflicts return `409` without queuing.
- The sandbox never holds a model credential. Model traffic is proxied by a
  separate `auth-proxy` process. Nothing in this API exposes a credential, and
  `auth-proxy`'s own routes (`/_admin/*`, `/_usage/*`) are **not** part of this
  API and are not reachable through this server.

---

## 2. Transport, auth, and conventions

Base URL: `http://<host>:<PORT>` (`PORT`, default `3000`).

**Auth.** Every route requires:

```
Authorization: Bearer <API_TOKEN>
```

Exceptions, all of them: `GET /healthz`, `GET /` (302 redirect), and everything
under `/ui/` (static web-UI assets — they contain no secret). `OPTIONS`
preflights are answered before auth. If `API_TOKEN` is empty in the deployment,
auth is disabled entirely and every route is open; do not assume this.

Wrong or missing token → `401 {"error":"unauthorized"}`.

**CORS.** `access-control-allow-origin: *`, no credentials mode,
`content-disposition` exposed. Auth is a header, never a cookie, so a browser
never authenticates on its own.

**Errors.** Every non-2xx JSON response is exactly:

```json
{ "error": "<human-readable message>" }
```

There is no error code enum, no `code` field, and no nested error object. Match
on the HTTP status; treat `error` as text for logs/humans, not for control flow.
The one structural exception is that once an SSE stream's headers are sent,
failures arrive as an `error` **event** inside the stream instead of a status
code (§7.3).

**Ids.** Session ids and volume ids are lowercase UUIDs (v1–v8 accepted). A
syntactically invalid id is `400 invalid session id` / `400 invalid volume id`;
a well-formed but unknown one is `404`.

**Timestamps.** ISO 8601 UTC strings, except volume `createdAt` from
`GET /volumes`, which is Docker's own RFC 3339 string.

---

## 3. Status codes used

| Status | Meaning here |
|---|---|
| `200` | OK (JSON, raw bytes, tar stream, or SSE) |
| `201` | session or volume created |
| `204` | deletion / upload succeeded, no body |
| `302` | `/` → `/ui/` only |
| `400` | malformed input: bad id, missing/unknown model, unknown agent, bad path, empty body, missing `prompt` |
| `401` | bad or missing bearer token |
| `404` | unknown session / volume / workspace path / route |
| `409` | conflict of state: turn in flight, workspace busy, session has no model, volume still referenced |
| `429` | `MAX_SESSIONS` reached |
| `503` | sandbox image unavailable, Docker unreachable (`/healthz`), or model listing upstream unreachable so a model cannot be validated |

`503` on `POST /sessions` means "your request may be fine, we cannot check" —
retry it. `400` means the request is wrong — do not retry unchanged.

---

## 4. Endpoint index

| Method | Path | Body / query | Success |
|---|---|---|---|
| `GET` | `/healthz` | — | `200` or `503` |
| `GET` | `/agents` | — | `200` |
| `GET` | `/profiles` | — | `200` |
| `POST` | `/sessions` | JSON ≤64 KB | `201` session |
| `GET` | `/sessions` | — | `200` `{sessions:[…]}` |
| `GET` | `/sessions/:id` | — | `200` session |
| `DELETE` | `/sessions/:id` | `?force=1` | `204` |
| `GET` | `/volumes` | — | `200` `{volumes:[…]}` |
| `POST` | `/volumes` | — | `201` volume |
| `DELETE` | `/volumes/:id` | — | `204` |
| `PUT` | `/sessions/:id/files` | `?path=REL[&mount=NAME][&tar=1]`, raw body | `204` |
| `GET` | `/sessions/:id/files` | `?path=REL[&mount=NAME][&tar=1]` | `200` bytes / tar |
| `GET` | `/sessions/:id/ls` | `?path=REL[&mount=NAME]` | `200` `{path,entries}` |
| `POST` | `/sessions/:id/messages` | `{"prompt":"…"}` ≤4 MB | `200` SSE |
| `GET` | `/sessions/:id/turns` | optional `?include=events` for DSH | `200` `{turns:[…]}` |
| `GET` | `/sessions/:id/events` | `?replay=0` | `200` SSE |
| `GET` | `/ui/*`, `GET /` | — | static / redirect |

Anything else is `404 {"error":"not found"}`.

---

## 5. Discovery

### `GET /healthz` — unauthenticated liveness

```json
{ "ok": true, "docker": true, "sessions": 3 }
```

`503 {"ok":false,"docker":false,"error":"<docker error>"}` when the Docker
socket is unreachable. `sessions` is the count of registry entries, not of
running containers.

### `GET /agents` — what can be run, and with what

**This is the only source of valid `model` values.** There is no default model
anywhere in the server, and model ids are not stable across deployments or over
time. Call this before creating a session; never hardcode a model id.

```json
{
  "agents": [
    {
      "name": "claude",
      "models": [
        { "id": "claude-sonnet-4-5", "label": "Claude Sonnet 4.5", "contextTokens": null }
      ],
      "error": null,
      "usage": {
        "provider": "anthropic",
        "windows": [
          { "key": "five_hour", "label": "5h", "utilization": 13.7,
            "resetsAt": "2026-09-09T18:00:00.000Z", "windowSeconds": null }
        ],
        "planType": null,
        "limitReached": false,
        "fetchedAt": "2026-09-09T12:00:00.000Z"
      },
      "usageError": null
    }
  ],
  "default": "claude"
}
```

Field semantics:

- `agents[].name` — pass as `agent` to `POST /sessions`. Registered adapters
  include `claude`, `opencode`, `codex`, `echo`, and `dsh`.
- `models[].id` — the exact string `POST /sessions` accepts. Note opencode ids
  are namespaced (`opencode/<model>`); claude and codex ids are bare slugs.
- `contextTokens` — `null` when the upstream does not report it (claude, codex);
  a number for opencode.
- `error` — **per agent, non-fatal**. If the model listing failed, `models` is
  `[]` and `error` is why. Other agents in the same response are unaffected.
  A deployment with only one credential seeded is a supported deployment.
- `usage` — subscription quota, or `null` when the agent has no subscription
  (opencode runs on free models; `echo` has no LLM). Fails independently of
  `models`: `usageError` set with `error: null` is normal and does not block
  session creation.
- `usage.windows[].utilization` — percent used, one decimal. `limitReached` true
  means the agent cannot currently run a turn.
- `default` — the agent used when `POST /sessions` omits `agent`
  (`DEFAULT_AGENT`, default `claude`).

`echo` is a credential-free test agent whose only model is `echo/default`; it
echoes the prompt through the real event pipeline. Use it to exercise clients.

Listings are cached in-process: models `MODELS_CACHE_TTL_MS` (10 min), usage
`USAGE_CACHE_TTL_MS` (60 s). Failures are not cached.

---

## 6. Sessions and volumes

### `GET /profiles`

Returns the default name and the sandbox profiles available to clients. The
server checks local Docker images on each request. The response omits image
references and IDs.

```json
{ "default": "default", "profiles": [{ "name": "default" }, { "name": "reader" }] }
```

The configured base image always has the name `default`. Other names appear
only while the corresponding tagged and labelled image is installed.
If Docker cannot list images, discovery returns `503`.

### Session object

Returned by `POST /sessions`, `POST /sessions/:id/forks`, `GET /sessions/:id`, and inside
`GET /sessions` → `sessions[]`.

```json
{
  "id": "0d8b…-…",
  "forkedFrom": null,
  "profile": "default",
  "mounts": [],
  "agent": "claude",
  "model": "claude-sonnet-4-5",
  "status": "idle",
  "turns": 4,
  "createdAt": "2026-09-09T11:00:00.000Z",
  "lastActive": "2026-09-09T11:42:03.117Z",
  "containerRunning": true,
  "agentSessionId": "0d8b…-…",
  "capabilities": { "fork": false, "transcript": false },
  "volume": "0d8b…-…"
}
```

| Field | Meaning |
|---|---|
| `id` | session id; also the container/volume naming key |
| `profile` | Immutable sandbox profile name. Sessions created before profile support use `default`. |
| `forkedFrom` | Immediate parent and fork point, or `null` for independent sessions and older sessions with unknown ancestry. Sharing a workspace alone does not establish a fork. |
| `agent`, `model` | immutable for the session's life |
| `status` | `"idle"` or `"busy"`. Busy covers a turn, history read, or fork on this session. A sibling may hold the shared workspace lock while this session shows idle. |
| `turns` | attempted turns in this server process. Use the turns endpoint to list persisted conversation turns. |
| `lastActive` | drives the idle reaper |
| `containerRunning` | whether the session's container is running. OpenCode and DSH sessions report the status of the worker for their agent, workspace and profile. The next turn or file call can restart an idle container. |
| `agentSessionId` | the agent CLI's own conversation id. Equals `id` for `claude`; `null` until turn 1 completes for `opencode`/`codex`, then discovered from the stream |
| `capabilities.fork` | whether this session's agent supports history and forks |
| `capabilities.transcript` | whether the turns endpoint supports `?include=events` and live `turn_start` includes the prompt |
| `volume` | Primary workspace ID. Defaults to the session ID. |
| `mounts` | Additional mounts sorted by path, with explicit `readOnly` and `lock` values. Empty for legacy sessions. |

`model` can be `null` only for a session reconciled from a container predating
per-session models. Such a session lists and deletes normally but every turn is
refused with `409`. Delete and recreate it.

### `POST /sessions`

Request (`application/json`, ≤64 KB):

```json
{
  "agent": "dsh",
  "model": "deepseek-flash",
  "volume": "11a50653-90b6-40cf-82a1-35af4422cc0c",
  "profile": "reader",
  "mounts": [
    { "volume": "97c63040-29d5-406b-969b-2927c039c24b", "path": "source", "readOnly": true },
    { "volume": "c29b151a-a765-401a-ba75-91d499ec73c6", "path": "knowledge", "readOnly": false, "lock": false }
  ]
}
```

- `agent` — optional, defaults to `GET /agents` → `default`.
- `model` — **required**. No default exists. Must be an id `GET /agents` lists
  for that agent.
- `profile` — optional. Omit for `default` or pass a name from `GET /profiles`.
  Names match `^[a-z][a-z0-9_-]{0,62}$`. Image references are rejected.
- `volume` — optional. An existing workspace id (a standalone volume, or another
  session's `volume`). Omit for a private workspace named after the new session.
- `mounts` — optional array of up to 16 additional mounts. Omit for `[]`.
  Each entry has these fields.

  | Field | Meaning |
  |---|---|
  | `volume` | Required UUID from `GET /volumes`. Each volume can appear only once across the primary workspace and additional mounts. |
  | `path` | Required unique, case-sensitive name matching `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$`. The destination is `/work/mounts/<path>`. |
  | `readOnly` | Boolean, defaults to `true`. Docker enforces this for the agent, and the file API refuses writes. |
  | `lock` | Boolean, defaults to `true`. Set to `false` to skip acquiring and checking locks for this mount in this session. |

The primary workspace stays at `/work/workspace` and remains the working
directory. Mounts are independent of agent and profile. Replace example UUIDs
with existing volume IDs. Clients cannot supply host paths or Docker names.

Responds `201` with the session object. The server validates these inputs before provisioning.

| Failure | Status | Message shape |
|---|---|---|
| unknown `agent` | `400` | `unknown agent 'x'; expected one of: claude, opencode, codex, echo, dsh` |
| invalid or unknown `profile`, or an `image` field | `400` | invalid name, unknown profile, or instruction to select a profile |
| `model` missing/not a string | `400` | `body must include a 'model' string; GET /agents lists them` |
| model listing upstream down | `503` | `cannot verify models for 'claude': …` |
| `model` not served by that agent | `400` | `unknown model 'x' for agent 'claude'; GET /agents lists the N it serves` |
| invalid mount fields, duplicate volume or path, or more than 16 mounts | `400` | invalid mount configuration |
| unknown additional volume | `404` | unknown volume |
| `volume` malformed | `400` | `invalid volume id` |
| `volume` unknown | `404` | `unknown volume 'x'; GET /volumes lists them` |
| registry full | `429` | `session limit reached (20)` |

OpenCode and DSH share a worker when agent, primary volume, profile and
physical mounts match. Order and `lock` do not affect sharing. Changing a
mount path, volume or read-only flag selects a different worker and state
volume. Each session has its own conversation directory. Other agents
provision a container per session. Mounts and lock settings survive restarts.

A running container keeps its image until recreation. If a profile disappears,
existing sessions retain their name. Operations that require recreating the
container or forking return `503` until the profile is restored. A new session
request for that name returns `400`. Listing and deletion remain available.
To delete a conversation from an offline shared worker with a missing profile,
the server uses the base image to clean only its state directory.

### `DELETE /sessions/:id[?force=1]`

`204` on success. Removes the session's conversation state and registry entry.
A shared workspace container stays available until its last session is deleted.

- Busy session without `?force=1` → `409 cannot delete a session with a turn in
  flight`.
- `?force=1` aborts this session's in-flight turn first (its SSE stream receives
  an `error` event, then ends), then deletes.
- `force` never reaches into another session's turn. A file operation in
  progress on this session returns `409` even with `force=1`.
- Additional mounts confer no ownership. Deleting the session leaves them intact.
- The **workspace** is deleted only if this session owns it (`volume === id`)
  **and** no other session references it. A shared workspace survives, becoming
  standalone. Use `DELETE /volumes/:id` to dispose of it deliberately.

### Volumes

Volume object:

```json
{ "id": "…", "sessions": ["<session-id>", "…"], "standalone": true,
  "createdAt": "2026-09-09T10:00:00Z" }
```

- `sessions` — IDs of sessions using this volume as primary or additional storage, including unlocked and read-only mounts.
- `standalone` — `true` when no session has this id, i.e. the volume is not owned
  by a session and outlives them all. A standalone volume with zero sessions is
  a parked workspace, not a leak.

| Route | Behaviour |
|---|---|
| `GET /volumes` | `{"volumes":[…]}`, listed from Docker labels, so volumes with no live session still appear |
| `POST /volumes` | `201` new empty standalone workspace. No body required |
| `DELETE /volumes/:id` | `204`; `404` unknown; `409 volume is in use by N session(s): …` while any session references it — including sessions whose container the reaper already stopped. There is no `?force=1` here; delete the sessions first |

### Volume locks

Sessions can share files independently of their agent, conversation or profile.
A turn requests an exclusive lock on its primary workspace and on every locked
writable mount, plus a shared lock on each locked read-only mount. These requests
are atomic. A conflict on any volume returns `409` before SSE starts and leaves
the other volumes free. Forks and history operations that take a turn lock
follow the same rule.

- Multiple readers may run together. A writer conflicts with readers and writers.
- File operations lock only the target volume. Listings and downloads take
  shared locks, uploads take exclusive locks. A streaming download holds its
  lock until the transfer finishes or the connection closes.
- A mount with `lock: false` ignores other locks and takes none. This applies
  even when another session uses that volume as its primary workspace.
  Coordinate concurrent writes yourself. Read-only permissions and deletion
  protection still apply. The primary workspace always participates in locking.
- An idle session can encounter a conflict with another session or a file
  transfer. Handle `409` by retrying with backoff.

### Container lifecycle (why calls can be slow)

The server stops or removes containers idle longer than `IDLE_TIMEOUT_MS`
(10 min). Their volumes keep the workspace, additional files and conversation
state. The next `POST /messages` or file call recreates the container and
resumes the conversation (`claude --resume`, `codex exec resume`,
`opencode run --session`). Expect a multi-second first call after idling; under
`SANDBOX_RUNTIME=kata` this boots a microVM.

`GET /sessions/:id/events` deliberately does **not** recreate a container and
does not touch `lastActive` — watching is not running.

On server restart, the registry is rebuilt from Docker labels. OpenCode and
DSH recover their native session IDs from their persisted conversation state.
The SSE replay buffer and per-process turn counter start empty.

---

### `GET /sessions/:id/turns`

Returns user turns in conversation order. The turn IDs are scoped to this session.

```json
{
  "turns": [
    { "id": "fd7fb0b4a1f3a907815a14cd", "prompt": "Run the tests",
      "createdAt": "2026-09-09T11:42:03.117Z", "status": "completed" }
  ]
}
```

Status is `completed`, `failed`, or `incomplete`. Empty conversations return
`{"turns":[]}`.

For DSH, `GET /sessions/:id/turns?include=events` adds an ordered `events`
array to each turn. The turn IDs match the default listing and work for forks.
Other agents return `501` for this option.

```json
{
  "turns": [{
    "id": "fd7fb0b4a1f3a907815a14cd",
    "prompt": "Run the tests",
    "createdAt": "2026-09-09T11:42:03.117Z",
    "status": "completed",
    "events": [{"type":"text","role":"assistant","text":"Tests passed."}]
  }]
}
```

This read-only snapshot uses DSH's saved log. It leaves the worker's running
state and idle timer alone and takes no workspace lock. During execution it
can lag behind the SSE stream. Use `/events` for live updates. Saved output
uses the `text`, `thinking`, `tool_use`, and `tool_result` shapes from section 7.
The prompt and completion status are on the turn itself. System instructions,
injected context, raw model streams, and internal tool metadata are omitted.

### `POST /sessions/:id/forks`

Send `{"beforeTurnId":"<turn ID from the source session>"}` as JSON. Returns
`201` with the new session and a `Location` header. The fork contains the history
before the selected prompt, inherits the source agent, model, profile and all mounts
(including lock settings), and shares the current primary workspace. Send the replacement prompt through the new session's
`POST /messages` route. The source conversation retains its original history.

Passing `profile`, `image`, `volume` or `mounts` to the fork endpoint returns `400`.

The child session includes the immediate parent's server session ID and the
public turn ID from the parent's `GET /sessions/:id/turns` response. For example,
the following fields identify a fork created before the selected prompt.

```json
{
  "id": "7f4c5375-1a80-4d25-9a14-3adf59b362d0",
  "forkedFrom": {
    "sessionId": "0d1a5e54-c83a-46c9-bc0a-f89dd0941c31",
    "beforeTurnId": "fd7fb0b4a1f3a907815a14cd"
  }
}
```

The server records this field only when creating a fork. Forking a child
records that child as the next session's parent. The reference survives
server and container restarts and remains unchanged if the parent is deleted.
Clients should allow for a parent missing from the session list.

Both routes support OpenCode and DSH and return `501` for other agents.
A busy workspace returns `409` for forks and the default turn listing. Forking also returns `404` for an unknown turn
and `429` when the session limit is reached.

## 7. Running a turn — `POST /sessions/:id/messages`

Request (`application/json`, ≤4 MB):

```json
{ "prompt": "refactor bug.py and run the tests" }
```

Response: `200 text/event-stream`, one turn's events, closing when the turn ends.

### 7.1 Pre-stream failures (JSON status codes)

These are checked **before** SSE headers go out, so they are ordinary JSON
errors and are the ones worth branching on:

| Status | Cause |
|---|---|
| `400` | `body must include a non-empty 'prompt' string` |
| `404` | `session not found` |
| `409` | `session is busy with another turn` |
| `409` | `workspace is busy with a turn in session <id>` |
| `409` | `session has no model recorded — it predates per-session models; recreate it` |

After the stream opens, nothing further is reported by status code.

### 7.2 SSE wire format

Each frame:

```
event: text
data: {"type":"text","role":"assistant","text":"…"}

```

- The `data:` JSON always carries its own `type`, identical to the `event:` line.
  Parse the JSON and switch on `type`; ignore the `event:` line if convenient.
- `:heartbeat` comment lines arrive every 15 s. Discard lines starting with `:`.
- Frames are separated by a blank line (`\n\n`). Buffer until you see one.
- Headers include `x-accel-buffering: no`; do not add client-side buffering.

**Disconnecting the POST stream aborts the turn** (the agent process is killed).
If you want to stop reading without stopping work, use `GET /events` instead.

### 7.3 Event vocabulary

Identical across all agents — adapters normalize their CLI's native output into
this set. Unrecognized upstream shapes become `raw` rather than being dropped.

| `type` | Fields | Notes |
|---|---|---|
| `turn_start` | `sessionId`, `agent`, `model`, `firstTurn`, `prompt` (DSH only) | always the first event of a turn; clears the replay buffer |
| `system` | `subtype` (string\|null), sometimes `reason`, `itemType`, `id` | lifecycle noise; safe to ignore for rendering |
| `text` | `role` (`"assistant"`\|`"user"`), `text` | **the model's actual output** |
| `thinking` | `text` (string\|null) | `null` text for claude (content withheld), populated summary for codex |
| `tool_use` | `name`, `input` (object\|null), `id` (string\|null) | a tool call |
| `tool_result` | `id`, `isError` (bool), `content` (string\|null) | pairs with `tool_use` by `id`. Claude, Codex and OpenCode cap content at 2000 characters. DSH reports clipping with `truncated: true`. |
| `result` | `subtype`, `isError`, `text`, `durationMs`, `numTurns`, `usage`, `totalCostUsd` | end-of-agent-run summary; every field except `subtype`/`isError` may be `null` |
| `error` | `message`, `detail` (string\|null) | see below — **not necessarily fatal** |
| `turn_end` | `exitCode` (number\|null), `agentSessionId` | last event of a turn |
| `raw` | `text` (unparseable line) **or** `payload` (parsed but unmapped object) | schema drift surfaced instead of hidden |

Events may additionally carry `agentSessionId` (opencode and echo stamp it on
every event; claude/codex report it on a `system` event).

DSH bounds strings in its JSON output to 8192 UTF-8 bytes. When it clips
assistant text, the server queues that event and subsequent events until
the end of the run. It restores the text from the final answer or the saved
session log, preserving event order. Restored events carry
`upstreamTruncated: true`. Events that remain incomplete carry
`truncated: true`. For unrecovered assistant text the server also emits an
`error` event. These flags are independent of replay eviction on `tail_start`.

Rules a client must follow:

1. **The answer is the concatenation of `text` events with `role: "assistant"`.**
   Do not append `result.text`. DSH repeats its last nonempty assistant message
   there, and other agents may omit it.
2. **Completion is `turn_end`, not `result`.** `result` is absent on some failure
   paths; `turn_end` is emitted on every path, including aborts.
3. `turn_end.exitCode === 0` is success. Non-zero is preceded by an `error` event
   whose `detail` carries the last 4 KB of the agent's stderr — that is the only
   place CLI-level failures (bad flag, proxy rejection, exhausted quota) appear.
   `exitCode: null` means the turn threw before exiting (timeout, abort).
4. An `error` event does not always end the turn: codex reports non-fatal
   warnings this way. Decide fatality from `turn_end.exitCode`.
5. `usage` on `result` is passed through verbatim from the agent and its shape
   differs per agent (claude: Anthropic usage object with `total_cost_usd`
   alongside; opencode: token counts; codex: its own `usage`). Treat as opaque.

Bounds: a turn is killed at `TURN_TIMEOUT_MS` (15 min) and reported as an `error`
event. `MAX_TURNS` (40) caps the agent's internal tool-loop iterations for
`claude` only; `codex` has no equivalent flag, so its bounds are the turn timeout
and the proxy's request cap.

---

## 8. Watching a turn — `GET /sessions/:id/events`

Read-only follow of a session's turn events. Starts nothing, takes no lock,
never recreates a container, and hanging up does not affect a running turn.

Query: `?replay=0` skips history and streams live only.

The stream begins with a preamble so an empty stream is never ambiguous:

```
event: tail_start
data: {"type":"tail_start","status":"busy","turns":2,"agent":"claude",
       "model":"claude-sonnet-4-5","replayed":17,"truncated":false}

… the 17 replayed events, in original order …

event: replay_end
data: {"type":"replay_end"}

… live events …
```

- `replayed` — how many buffered events follow.
- `truncated` — the buffer dropped oldest events (cap `EVENT_BUFFER_BYTES`,
  256 KB). You are seeing a partial turn; say so rather than presenting it whole.
- `replay_end` — always sent, even when `replayed` is 0. It is the only reliable
  boundary between history and live.

The replay buffer holds **one turn**, cleared at each `turn_start`, in memory
only. After a server restart, `replayed` is 0 for every session.

`POST /messages` and this route are subscribers to the same per-session bus, so a
watcher sees byte-identical events to the caller driving the turn — not a
reconstruction. The stream has no natural end (like `tail -f`); only the client
closing it ends it. `404` for an unknown session id.

---

## 9. Files

All file routes default to the primary workspace. To target an additional
mount, set `mount` to its configured name (`path` in the mount object).
The request's `path` is relative to that root. For example, a session with
the mounts above accepts these requests.

```http
GET /sessions/:id/ls?mount=source&path=.
GET /sessions/:id/files?mount=source&path=book.epub
GET /sessions/:id/files?mount=knowledge&path=.&tar=1
PUT /sessions/:id/files?mount=knowledge&path=index.json
PUT /sessions/:id/files?mount=knowledge&path=.&tar=1
```

Invalid selectors, absolute paths, `..` components and paths through
symbolic links return `400`. Unknown mounts return `404`. Uploading to a
read-only mount returns `403`. Lock conflicts return `409`. All three routes
can recreate an idle container and refresh its idle timer. The file API
does not expose agent state directories.

### `PUT /sessions/:id/files?path=REL[&mount=NAME][&tar=1]`

Raw request body. Max `MAX_UPLOAD_BYTES` (64 MB). `204` on success.

- Without `tar=1`, `path` names a file. The sandbox user creates missing
  parent directories and writes the file.
- With `tar=1`, `path` names a destination directory. Send an uncompressed
  tar containing regular files and directories only. The server rejects
  absolute paths, traversal, links and special files before extraction.

Send a nonempty body and a `Content-Type` such as `application/octet-stream`.
Missing paths, empty bodies and malformed archives return `400`.

### `GET /sessions/:id/files?path=REL[&mount=NAME][&tar=1]`

- Without `tar=1`: the file's raw bytes, `content-type:
  application/octet-stream`, plus a `content-disposition` header carrying an
  RFC 5987 filename (non-ASCII names survive). If `path` is a **directory**:
  `400 path is a directory; retry with tar=1 to download it`.
- With `tar=1`: `content-type: application/x-tar`, a tar stream of the path
  (file or directory). `path` defaults to `.` — the whole selected volume.
- Missing path → `404 path not found in workspace`.

Downloading the whole workspace as a tar is the supported way to sync out; there
is no manifest or delta endpoint.

### `GET /sessions/:id/ls?path=REL[&mount=NAME]`

```json
{ "path": "/work/workspace/src", "entries": ["total 12", "drwxr-xr-x 2 agent …"] }
```

`entries` contains the nonempty lines of `ls -la`. Prefer tar downloads for
programmatic access. A missing path returns `404`.

---

## 10. Worked flow

```bash
H="Authorization: Bearer $API_TOKEN"
S=http://localhost:3000

# 1. Discover. Never hardcode a model id.
curl -s -H "$H" $S/agents | jq '.agents[] | {name, n: (.models|length), error}'

# 2. Create a session. model is mandatory.
ID=$(curl -s -XPOST -H "$H" -H 'content-type: application/json' \
      -d '{"agent":"claude","model":"claude-sonnet-4-5"}' $S/sessions | jq -r .id)

# 3. Seed a file (note both headers).
curl -s -XPUT -H "$H" -H 'content-type: application/octet-stream' \
     --data-binary @bug.py "$S/sessions/$ID/files?path=bug.py"

# 4. Run a turn; read the SSE stream to completion.
curl -sN -XPOST -H "$H" -H 'content-type: application/json' \
     -d '{"prompt":"fix bug.py and explain the fix"}' \
     "$S/sessions/$ID/messages"

# 5. Pull the workspace back.
curl -s -H "$H" "$S/sessions/$ID/files?path=.&tar=1" | tar -xf - -C ./out

# 6. Clean up (drops the container and, since it is private, the workspace).
curl -s -XDELETE -H "$H" "$S/sessions/$ID"
```

Multi-agent on one set of files:

```bash
V=$(curl -s -XPOST -H "$H" $S/volumes | jq -r .id)
A=$(curl -s -XPOST -H "$H" -H 'content-type: application/json' \
     -d "{\"agent\":\"claude\",\"model\":\"claude-sonnet-4-5\",\"volume\":\"$V\"}" $S/sessions | jq -r .id)
B=$(curl -s -XPOST -H "$H" -H 'content-type: application/json' \
     -d "{\"agent\":\"codex\",\"model\":\"gpt-5-codex\",\"volume\":\"$V\"}" $S/sessions | jq -r .id)
# A and B see each other's edits immediately, but only one may run a turn at a time.
```

---

## 11. Limits and knobs

| Env var | Default | Effect on the API |
|---|---|---|
| `PORT` | `3000` | listen port |
| `API_TOKEN` | `""` | bearer token; empty disables auth |
| `DEFAULT_AGENT` | `claude` | `agent` when omitted; reported as `default` |
| `MAX_SESSIONS` | `20` | `POST /sessions` → `429` beyond this |
| `MAX_UPLOAD_BYTES` | `64 MB` | `PUT …/files` body cap |
| `TURN_TIMEOUT_MS` | `900000` | turn killed → `error` event |
| `MAX_TURNS` | `40` | claude's internal tool-loop cap |
| `IDLE_TIMEOUT_MS` | `600000` | container reaped; next call recreates it |
| `EVENT_BUFFER_BYTES` | `262144` | replay buffer per session; overflow sets `truncated` |
| `MODELS_CACHE_TTL_MS` | `600000` | `/agents` model list freshness |
| `USAGE_CACHE_TTL_MS` | `60000` | `/agents` quota freshness |
| `SANDBOX_RUNTIME` | `runc` | `kata` is the real isolation boundary; `runc` is not |

Hard-coded: `POST /sessions` body ≤64 KB, `POST /messages` body ≤4 MB, SSE
heartbeat every 15 s, Claude, Codex and OpenCode tool results capped at 2000 chars,
`error.detail` stderr tail 4 KB.

---

## 12. Client checklist

- Call `GET /agents` first; pick `model` from it; never assume a default exists.
- Send `content-type` **and** `content-length` on every file upload.
- Treat `409` as "retry later", `503` as "retry now", `400` as "fix the request".
- End a turn on `turn_end`, not `result`; build the answer from `text` events.
- Keep the POST stream open for the whole turn — closing it kills the turn.
- Use `GET /events` to observe without side effects; use `?replay=0` when you
  only want what happens next.
- Expect `containerRunning: false` and slow first calls; they are normal.
- Reuse sessions across prompts. Conversation state persists across reaping and
  across server restarts (except opencode's `agentSessionId`).

# agent-sandbox-server

An HTTP server that runs coding agents in Docker sandboxes, with files moving
in and out over the Docker archive API.

Isolation is one setting. `runc` is the default and is a plain container —
it needs nothing installed and gives you nothing. **Kata Containers**
(`SANDBOX_RUNTIME=kata`) puts each session in its own microVM with its own
kernel, and is the mode to use for anything you did not write yourself.

```
client ──HTTP/SSE──> orchestrator ──creates──> sandbox (runtime=runc | kata)
                     (has docker.sock)          no credential
                                                state volume, private
                                                workspace volume, shareable
                                                     │
                                                     ├─> auth-proxy ──> api.anthropic.com
                                                     │   (holds the      chatgpt.com/backend-api
                                                     │    tokens)
                                                     └─> internet, direct
                                                         (unrestricted, unlogged)
```

**The sandbox receives no provider credential.** Each agent sends requests
through `auth-proxy`, which holds active credentials in memory and attaches
them to outbound requests outside the sandbox.

The proxy accepts an Anthropic subscription token for Claude Code, a ChatGPT
subscription token for Codex, and a DeepSeek API key for DSH. OpenCode's free
models run without a credential.

Egress is otherwise **open and unlogged**: the agent reaches the internet
directly so that research, `npm install` and `git clone` work without an
allowlist to maintain. See "Known gaps" for what that costs.

---

## TODO

- non-destructive unbind: `agent detach --keep` (or `agent forget`) so dropping
  an attachment does not delete a session you bound to with `--session-id`
- detachable turns: today a turn dies when the client that started it
  disconnects (`req.on("close")` aborts it), so `agent tail` can only follow a
  turn someone else is actively holding open. Decoupling turn lifetime from the
  originating request needs a real cancel route too — `DELETE
  /sessions/:id/messages`, aborting the turn without destroying the session.
- log api calls
- retest opencode under `SANDBOX_RUNTIME=kata`. It hung under gVisor — turn
  started, agent wrote no stdout, heartbeats until the 15m timeout — and the
  likeliest cause was a syscall gVisor does not implement (opencode ships a Bun
  binary where `claude` and `codex` are Node; `io_uring` is the usual suspect,
  and gVisor does not support it). A real guest kernel should make it moot.

---

## Prerequisites

- Linux host with Docker and **root** (registering a container runtime is a
  host-level change)
- A Claude Pro/Max subscription (for `claude` / `opencode`), a ChatGPT
  Plus/Pro subscription (for `codex`), or both
- amd64 or arm64
- Node 26 and Express 5 (only if running the orchestrator outside Docker;
  the images pin `node:26-slim`)
- **For `SANDBOX_RUNTIME=kata`:** working KVM — `/dev/kvm` present and openable.
  On bare metal that is usually just the `kvm_intel`/`kvm_amd` module; if the
  host is itself a VM you need nested virtualization enabled by its parent
  (AWS: a `.metal` instance; GCP: the nested-virt license; Azure: a v3+ size).

### 1. Install Kata Containers (optional, but this is the isolation)

Skip this and you run on `runc`, which is a plain container and not a sandbox.
The server will start and warn at boot.

Install it from the upstream release tarball:
<https://github.com/kata-containers/kata-containers/blob/main/docs/installation.md#install-from-a-pre-built-release-tarball>

```bash
sudo systemctl reload docker
sudo docker info --format '{{range $k,$v := .Runtimes}}{{$k}} {{end}}'   # expect: kata

# prove the kernel boundary is real before going further
uname -r                                             # the host kernel
sudo docker run --rm --runtime=kata alpine uname -r  # must print something else
```

### 2. Configure and build

```bash
cp .env.example .env
$EDITOR .env                # set API_TOKEN and PROXY_ADMIN_TOKEN
./bin/build-sandboxes.sh default   # omit default to also build all profiles
docker compose up -d --build
```

### 3. Seed the credentials

By default, the proxy starts with empty credential slots. Use `PUT /_admin/token`
to seed them after each restart. A request to an unseeded provider returns
HTTP 503. DeepSeek also supports automatic seeding at startup.

Credential slots are seeded independently. The auth proxy's `GET /healthz` lists which are
filled (names only, never values), which is the quickest way to diagnose "one
agent works and the other 503s".

#### Anthropic (`claude`, `opencode`)

Two kinds of token work, both `sk-ant-oat01-`. Both recipes read
`$PROXY_ADMIN_TOKEN` and `$PROXY_HOST_PORT` from your `.env`, so load it first:

```bash
set -a; . ./.env; set +a
```

```bash
# A. Long-lived: ~1 year, no expiry metadata, so omit expiresAt.
TOKEN=$(claude setup-token)
jq -nc --arg t "$TOKEN" '{accessToken:$t, source:"setup-token"}' \
  | curl -sX PUT -H "Authorization: Bearer $PROXY_ADMIN_TOKEN" \
         -H 'content-type: application/json' --data-binary @- \
         http://127.0.0.1:$PROXY_HOST_PORT/_admin/token

# B. Your existing login: 8 hours, so pass the real expiresAt and repeat daily.
jq -c '.claudeAiOauth | {accessToken, expiresAt, source:"local-credentials"}' \
     ~/.claude/.credentials.json \
  | curl -sX PUT -H "Authorization: Bearer $PROXY_ADMIN_TOKEN" \
         -H 'content-type: application/json' --data-binary @- \
         http://127.0.0.1:$PROXY_HOST_PORT/_admin/token
```

Piping the body keeps the token out of argv and out of `ps`. `expiresAt` must be
epoch **milliseconds as a number** — a string is rejected rather than silently
treated as "never expires". With it set, a lapsed token fails as a clear `503`
instead of an upstream `401` that reads like an agent bug.

Option B trades the annual re-mint for a daily one. It also has a ceiling
option A does not: the refresh token behind your local login expires ~30 days
after you log in, so eventually you re-run `claude login` on your laptop
regardless.

#### ChatGPT (`codex`)

Also a subscription, not an API key. Run `codex login` once on your laptop,
then lift the access token and the account id out of the file it writes:

```bash
jq -c '{provider:"chatgpt", accessToken:.tokens.access_token,
        accountId:.tokens.account_id, source:"codex-auth-json"}' \
     ~/.codex/auth.json \
  | curl -sX PUT -H "Authorization: Bearer $PROXY_ADMIN_TOKEN" \
         -H 'content-type: application/json' --data-binary @- \
         http://127.0.0.1:$PROXY_HOST_PORT/_admin/token
```

`accountId` is required: the ChatGPT backend rejects a token without the
account it belongs to, and the sandbox's copy of that header is a placeholder,
so there is nothing to fall back to.

These tokens are short-lived — days at most, not months — and auth-proxy does
**not** refresh them (see "Known gaps"). Re-run the command above, or `codex
login` again first if the refresh window has also lapsed.

---

#### DeepSeek Harness (`dsh`)

For **automatic seeding**, set `DEEPSEEK_API_KEY` in the server's `.env`
before starting Compose. To change or remove the key later, edit `.env` and
run `docker compose up -d auth-proxy`. Only the proxy receives the real key.
Anyone who can read that file or inspect the proxy container can see it.
An empty or missing value leaves the slot empty. An invalid format logs a
warning and leaves manual seeding available. Startup checks the format only.

For **manual seeding**, leave the variable blank to keep the key out of the
container configuration. A manual seed overrides a configured key until the
proxy restarts, when it reloads the environment value.

Run this from your local checkout and paste your DeepSeek API key at the hidden
prompt. The script connects over SSH and uses the proxy settings from your
local `.env`. Use the deployment's `PROXY_ADMIN_TOKEN` and set
`PROXY_HOST_PORT` if the server uses a port other than `18080`.

```bash
./bin/seed-deepseek-key.sh user@192.0.2.10
```

Omit the address to enter it interactively.

Create a session with `agent: "dsh"` and `model: "deepseek-flash"`, or use
`agent attach . --agent dsh --model deepseek-flash`. The sandbox image packages
DeepSeek Harness `0.2.2-rc.5`. The adapter turns off session-log upload and
telemetry and uses the container as the shell execution boundary. DSH
conversations use separate Harness homes and share one DSH container per
workspace and profile.

## Sandbox profiles

Existing sessions and clients that omit `profile` use `default`, the generic
`SANDBOX_IMAGE` (normally `agent-sandbox:latest`). To add PDF and EPUB tools
on a server with the base image already built, run this from the checkout.

```bash
./bin/build-sandboxes.sh reader
```

The reader image includes Python, Poppler, PyMuPDF, pypdf, qpdf, Pandoc,
EbookLib, HTML and XML parsers, ImageMagick, Pillow and fonts. The
build checks the commands and Python imports as the sandbox user.

Once the server supports profiles, building the image makes it available
without restarting the server. Select it in the web form or use the CLI.

```bash
agent profiles
agent attach --name books --agent dsh --model deepseek-flash --profile reader
```

To add another profile, copy `sandbox/profiles/reader/` to
`sandbox/profiles/<name>/` and adapt the build checks. Keep `FROM ${BASE_IMAGE}`, change the
`agent-sandbox.profile` label to match the directory name, install the tools,
and restore `USER agent`. Use lowercase names matching `^[a-z][a-z0-9_-]{0,62}$`.
The name `default` and the base image tag are reserved. Run
`./bin/build-sandboxes.sh` to build the base followed by every profile.
Rebuild derived images after updating the base to include its changes.

The server discovers local images by **both** label and tag. For example,
`reader` requires `agent-sandbox.profile=reader` and `agent-sandbox:reader`
in the default setup. A custom `SANDBOX_IMAGE` changes the repository prefix.
Only trusted operators should install images in this repository. Discovery
checks the tag and label, and relies on the operator for image contents and
base image inheritance. Session requests never pull images.

A session keeps its profile, and forks inherit it. Rebuilding an image takes
effect when a container is created or recreated. Removing the profile tag
prevents new sessions and can block existing sessions when their container
needs recreation. Rebuild the profile to restore access.

## API

All routes require `Authorization: Bearer $API_TOKEN` except `/healthz`.

| Method | Path | Notes |
|---|---|---|
| `GET` | `/profiles` | available sandbox profile names and the default |
| `GET` | `/agents` | each adapter with the models it serves and the quota left on its subscription, + the default agent. A per-agent `error` replaces its list if that source is unreachable; `usageError` does the same for quota, independently |
| `POST` | `/sessions` | `{"agent":"dsh", "model":"deepseek-flash"}` is one example. Omit `agent` to use the configured default. Include `volume` to share an existing workspace. Select an installed sandbox with `profile`. Use `mounts` for additional volumes. Returns `{id, agent, model, volume, profile, mounts, …}`. |
| `GET` | `/sessions` · `/sessions/:id` | list / status |
| `GET` | `/sessions/:id/turns` | list conversation turns as `{turns: [{id, prompt, createdAt, status}]}`. For DSH, `?include=events` adds saved output to each turn |
| `POST` | `/sessions/:id/forks` | `{"beforeTurnId":"…"}` → `201` with a new session that inherits the conversation before that turn |
| `DELETE` | `/sessions/:id` | removes the container and the session's **private** state volume; its workspace goes too unless shared. Add `?force=1` to delete a session with a turn in flight (the turn is aborted first) |
| `GET` | `/volumes` | every workspace, with the sessions looking at each and whether it is `standalone` |
| `POST` | `/volumes` | create an empty workspace → `{id, …}`, ready to pass as `volume` |
| `DELETE` | `/volumes/:id` | delete a workspace and its files; **409** while any session still references it |
| `PUT` | `/sessions/:id/files?path=x.py` | raw bytes; add `&tar=1` to extract an archive |
| `GET` | `/sessions/:id/files?path=x.py` | raw file; add `&tar=1` for a directory |
| `GET` | `/sessions/:id/ls?path=.` | directory listing |
| `POST` | `/sessions/:id/messages` | `{"prompt":"…"}` → **SSE** |
| `GET` | `/sessions/:id/events` | **SSE**, read-only. Replays the current or most recent turn, then follows. `?replay=0` skips the history. Starts nothing, takes no lock, and never recreates a reaped container |
| `GET` | `/healthz` | unauthenticated |
| `GET` | `/ui/` | the web UI — static files, unauthenticated (they hold no secret; the token is typed into the page). `/` redirects here |

SSE event types: `turn_start`, `system`, `text`, `thinking`, `tool_use`,
`tool_result`, `result`, `error`, `turn_end`, `raw`. Unrecognized CLI output
becomes `raw` rather than being dropped, so an agent update degrades visibly
instead of silently. The event vocabulary is the same for every agent.

`/events` adds two of its own at the head of the stream: `tail_start` (session
status, turn count, how many events are about to be replayed, and whether the
buffer was `truncated`) and `replay_end`, which marks the boundary between
history and live. Both exist so a client never has to guess whether an empty
stream means "nothing happened yet" or "the connection is broken".

**Both routes share one stream.** `POST /messages` publishes to a per-session
bus and subscribes to it like any other client, so a watcher on `/events` sees
byte-identical events rather than a reconstruction. The replay buffer holds one
turn — cleared at each `turn_start`, capped by `EVENT_BUFFER_BYTES` (256KB) —
and lives in memory only, so it does not survive an orchestrator restart.

---

## Shared workspaces

Several conversations, one set of files, nothing copied between them. Point a
new session at an existing session's `volume` and both sandboxes mount the same
workspace:

```bash
A=$(curl -s -XPOST -H "$H" -d '{"agent":"claude","model":"claude-sonnet-4-5"}' …/sessions | jq -r .volume)
curl -s -XPOST -H "$H" -d "{\"agent\":\"codex\",\"model\":\"gpt-5-codex\",\"volume\":\"$A\"}" …/sessions
```

The second session runs a different agent on a different subscription and still
sees the first one's edits the moment they land. There is no sync step because
there is nothing to sync — it is one Docker volume with two containers on it.

A workspace can also be created on its own, before any session exists:

```bash
V=$(curl -s -XPOST -H "$H" …/volumes | jq -r .id)
curl -s -XPOST -H "$H" -d "{\"agent\":\"claude\",\"model\":\"claude-sonnet-4-5\",\"volume\":\"$V\"}" …/sessions
curl -s -XPOST -H "$H" -d "{\"agent\":\"codex\",\"model\":\"gpt-5-codex\",\"volume\":\"$V\"}" …/sessions
```

This is the `standalone` kind in `GET /volumes`, and the difference is
ownership: a workspace created this way belongs to no session, so every session
using it can be deleted and new ones created against the same files. One
derived from session A belongs to A — it survives A's deletion while others
still reference it, but it is A that brought it into being.

### Additional mounts

Use `POST /sessions` to attach existing volumes alongside the primary
workspace. For example, a reader session can mount shared books read-only
and write notes to another volume. Replace the IDs with values from
`GET /volumes`.

```json
{
  "agent": "dsh",
  "model": "deepseek-flash",
  "profile": "reader",
  "mounts": [
    { "volume": "97c63040-29d5-406b-969b-2927c039c24b", "path": "source" },
    { "volume": "c29b151a-a765-401a-ba75-91d499ec73c6", "path": "knowledge", "readOnly": false }
  ]
}
```

The agent sees `/work/mounts/source` and `/work/mounts/knowledge`. Use
`GET /sessions/:id/files?mount=source&path=book.epub` to read a book.
The same selector works for uploads, tar archives and directory listings.
The CLI syncs only the primary workspace. Forks inherit all mounts.

Both `readOnly` and `lock` default to `true`. Shared readers can run
concurrently. A writable mount reserves its volume for the whole turn.
Set `"lock": false` on a mount to allow concurrent access when your
application handles coordination. This bypasses locks for that mount on
turns and file requests. It leaves permissions and deletion protection
intact. See [API.md](API.md) for the full rules.

**Workspace and agent state.** OpenCode and DSH share a worker and its state
volume for each combination of agent, primary workspace, profile and mount layout. Each conversation
has its own directory on that volume. Different profiles use separate workers
and can still mount the same workspace. For agents with a dedicated container
per session the mounts look like this.

```
/work              sess-<session-id>   private. CLAUDE_CONFIG_DIR, CODEX_HOME,
                                       XDG_DATA_HOME — the agent's own state
/work/workspace    ws-<volume-id>      primary workspace
/work/mounts/<name> ws-<volume-id>     optional additional volume
```

Sharing all of `/work` would look simpler and is wrong: `CODEX_HOME/config.toml`
carries a per-session proxy URL, rewritten every time a container is created, so
two codex sessions on one volume would end up billing each other's quota with
nothing in the logs to say so.

**Primary workspace locking.** Only one turn can hold a primary workspace
at a time. Conflicts return HTTP `409` before streaming starts. File
operations lock only their target volume.

**Lifecycle.** A session's own workspace is deleted with it. A shared one is
not: it outlives every session that ever pointed at it and goes away only
through `DELETE /volumes/:id`, which refuses while any session still references
it. That asymmetry is deliberate — deleting one conversation must never destroy
files another is working in, and a stray empty volume is a much smaller problem
than a workspace that vanished when the last session was cleaned up.

The reference count is the orchestrator's, not Docker's. Docker refuses to
remove a volume some container still uses, but the reaper deletes idle
containers for some agents, so a shared workspace can have zero
container references — `docker volume rm` would succeed and take the files with
it.

**What is still per session:** the agent, the model, the conversation, and quota
attribution. `ANTHROPIC_CUSTOM_HEADERS` and codex's proxy path both carry the
session id, so each conversation bills to its own bucket in auth-proxy no matter
whose files it is looking at.

---

## CLI

A thin client for the API above, so it works from anywhere that can reach the
server: every command is HTTP + SSE, nothing runs locally. `attach` pairs a
local directory with a session workspace and syncs files across the file API;
turns stream over SSE.

The CLI has no dependencies — only Node builtins — so the `cli/` directory runs
on its own, with no `npm install`, on both Linux and macOS. Copy it anywhere and
run it; `cli/package.json` exists solely to mark the files as ESM.

```bash
node cli/agent.js …   # zero-install
npm link              # or, for an `agent` command on PATH
```

### Commands

```
agent profiles    List installed sandbox profiles.
agent attach [dir] [--name N] [--agent A] [--model M] [--profile P] [--share S] [--server URL] [--token T]
    Create a session (agent + model chosen from flags, saved defaults, or an
    interactive picker) and register it. With a directory, seed its files into
    the session workspace. Re-running it with the same name resumes.
agent attach [dir] --session-id <id>   Bind to an existing server session (e.g. created
    via the API) instead of creating one; agent/model are read from the server.
    Not combinable with --share: that session's workspace is already fixed.
agent attach [dir] --share <name|session|volume>   The line above with --share
    spelled out: create a session against an EXISTING workspace, so two
    conversations share one set of files. A [dir] is pulled rather than seeded —
    the workspace already holds the files.
agent go [dir] [--agent A] [--model M] [--profile P] [--name N] [--session-id <id> | --share S]
    attach + chat + detach in one ephemeral session — nothing is registered, and
    exiting (Ctrl-C, 'exit', or EOF) does the final pull and deletes the session.
    Ctrl-C during a turn interrupts it, then tears down.
agent run "<prompt>" [-s NAME]     One turn, streamed. Ctrl-C kills the process;
    the server aborts the turn when the connection closes.
agent chat [-s NAME]               Interactive REPL over POST /messages. A trailing
    backslash on a line continues the prompt onto the next line (the prompt is
    submitted once the line does not end in "\"). Ctrl-C during a turn
    interrupts it; Ctrl-C while idle exits.
agent push [-s NAME]               Upload local changes to the workspace now.
agent pull [-s NAME]               Download workspace changes into the directory now.
agent tail [-s NAME] [--no-replay]  Follow a session's turn events: replay the
    current (or most recent) turn, then stream live until Ctrl-C. Read-only.
agent status                       List attachments and their live sessions.
agent sessions                     List every session on the server, attached or not.
agent volumes [new | rm <id>]      List workspaces and who shares each; 'new'
    creates an empty one and prints its id for --share; 'rm' deletes one.
agent detach [-s NAME | --all]     Final pull (if a directory is attached), then delete the session.
```

Endpoints (`--server`, `--token` flags; `AGENT_SERVER` / `AGENT_TOKEN` env) are
remembered in `~/.config/agent-sandbox/config.json` after the first attach;
`AGENT_CONFIG_DIR` moves the state. Targeting an attachment: `-s NAME` wins,
else the directory you are inside, else the sole attachment.

**Attachment names.** `--name` defaults to the directory basename, or to
`empty` when no directory is given — so a second dir-less `attach` reuses the
same `empty` entry and *resumes* it, and two directories with the same basename
collide (`already attached to …`). With more than one attachment, always pass an
explicit `--name`, then target it with `-s NAME` or by running inside its
directory.

**Sharing a workspace.** What gets shared is `/work/workspace` in the sandbox —
the directory `push`/`pull` sync against. Additional mounts stay outside that directory.
Each session keeps its own conversation state beside it on a private volume, so
sharing files never means sharing transcripts. `--share` takes whichever handle
you have — an attachment name, a session id, or a volume id — and resolves it
client-side to the workspace that session is looking at:

```bash
agent attach . --name review --agent claude --model claude-sonnet-4-5
agent attach . --name fix --agent codex --model gpt-5-codex --share review
agent volumes     # both sessions listed against one workspace
```

Or create the workspace first, so it belongs to no session at all:

```bash
agent volumes new                    # → 7f3a91c0-… , also printed short
agent attach . --name review --agent claude --model claude-sonnet-4-5 --share 7f3a91c0
agent attach . --name fix --agent codex --model gpt-5-codex --share 7f3a91c0
```

`--share` resolves an attachment name, a session id, or a volume id — in full or
by the 8-character prefix the tables print.

The two flows differ only in who owns the files. Shared from `review`, they are
`review`'s and survive its detach only while `fix` is still attached; created
standalone, they are nobody's, so you can detach both sessions and attach fresh
ones later against the same workspace. Either way `agent volumes rm <id>` is what
finally clears it, and it refuses while any session still points there.

Two attachments on one directory need explicit `--name`s, since the default is
the directory's basename and the second would collide. Each keeps its own
manifest, so `pull` brings back whatever either agent changed.

**Streamed output.** The CLI writes assistant `text` events to stdout. If DSH
clips a long text block, the server waits for the run to finish to restore
that block and deliver the remaining events in order. It reports an error if
recovery fails. The CLI caps stderr tool-result previews at 120 chars and raw events at
200. `--tool-result-limit N` and `--raw-limit N` change those caps on `run`,
`chat`, and `go`; `0` (or a negative number) disables that cap.

### Example session

```bash
cd ~/work/app

agent attach . --server https://agent.example.com --token $API_TOKEN \
               --agent opencode --model opencode/big-pickle
# [attach] seeded 12 file(s) into ab12cd34
# attached 'app' — opencode · opencode/big-pickle · session ab12cd34-…

agent run "bug.py has a bug in add(). Fix it and add a test."
# the agent edits bug.py in the sandbox; the post-turn pull brings the changes
# back into ~/work/app automatically

agent run "what's the current branch?"        # follow-up turns resume the session
agent chat                                    # same, but interactive
agent push                                    # force-upload local edits now
agent pull                                    # force-download sandbox changes now
agent status
agent detach app                              # final pull, then delete the session
```

### How the sync works

Push happens **before** a turn and pull **after** it — nothing moves while the
agent is working, so the agent always sees a stable snapshot. `push` and `pull`
do the same thing on demand. Push is delta-based (files are hashed locally and
only changed ones upload); pull downloads the workspace as a tar and copies
only what differs, so the sandbox is the source of truth for files it created
or edited.

Sync only exists when a directory is attached. An attachment without a
directory (`attach` with no `dir`) never pushes or pulls — `run`/`chat`/`go`
just exchange turns with the session, and `push`/`pull` refuse with "attachment
has no directory".

Two deployment constraints shape the client:

- The server rejects empty request bodies, so zero-byte files are skipped on
  push (logged as a warning).
- There is no delete-file endpoint, so locally-deleted files are not removed in
  the sandbox, and there is no `exec` command because the server has no exec
  endpoint.

Ignored files (`.git`, `node_modules`, `.DS_Store`, plus a comma-separated
`AGENT_IGNORE`) never leave the local directory.

### Edit and resend an OpenCode or DSH prompt

```bash
agent history -s original
agent fork -s original --before <turn-id> --as revised
agent run -s revised "Edited prompt"
```

Both attachments share the agent's container and current workspace files.
Each session keeps its own conversation directory, and the original retains
its full history. Programs running in the shared container can access its
conversation directories. The API exposes
`capabilities.fork` on session responses. History and forks are currently
available for OpenCode and DSH. A fork or CLI history read gets HTTP 409 while a turn is
running in the shared workspace.

### Sessions not created via the CLI

`agent sessions` lists **every** session on the server (from `GET /sessions`),
marking the `ATTACHED` column with an attachment name or `-` for ones created
directly through the API. Orphans cannot be targeted by `agent detach`; the
command prints the `curl` to delete them.

To work with such a session instead of just listing it, bind an attachment to
it:

```bash
agent attach . --session-id <id> --name app
```

`--session-id` **binds, it does not create**. The agent and model are read back
from the server (`GET /sessions/:id`), an unknown id is an error rather than a
new session, and the pairing is written to
`~/.config/agent-sandbox/attachments.json`.

#### What the `[dir]` does here

It is a **one-way push**, not a sync. `attach` seeds the directory by uploading
it as a tar over the workspace root, which has three consequences that only
matter when the session already has files in it:

- Nothing is downloaded at attach time. Files that exist only in the session
  stay there until the first turn's post-pull or an explicit `agent pull`.
- A local file overwrites a same-named file in the workspace. There is no
  conflict detection and no warning.
- An empty local directory uploads nothing at all, so the bind is a no-op on
  the workspace.

So to **adopt** an existing session's files rather than overwrite them, attach
an empty directory and pull:

```bash
mkdir adopted && agent attach adopted --session-id <id> --name app
agent pull -s app
```

Attaching to a **live** session (a turn already running via another client):
the bind and seed push land immediately, but the first `run`/`chat` prompt is
rejected cleanly with `session is busy with another turn (409)` — the chat loop
stays open and the next prompt retries once the turn finishes. Nothing is
pulled mid-turn.

To see what that turn is actually doing rather than just that it is running,
use `agent tail`. It replays what the turn has emitted so far and then follows
it live, without starting anything or taking the lock:

```bash
agent tail -s app
# [tail: busy · 2 turn(s) · replaying 17 event(s)]
# …
# [live — Ctrl-C stops watching, the turn keeps running]
```

On an **idle** session it replays the last turn and then waits for the next
one, so it doubles as "what did it just do?". If the buffer is empty — a
session that never ran, or one whose history predates an orchestrator restart —
it says so rather than hanging silently.

#### Detaching deletes it

> ⚠️ `agent detach` is not an unbind. It does a final pull **if a directory is
> attached**, then `DELETE /sessions/:id?force=1` — the container, the volume
> and the whole conversation are gone, and `force` aborts an in-flight turn to
> do it. This happens whether the CLI created the session or you bound to it
> with `--session-id`, so detaching a session someone else created destroys
> their work.
>
> With **no** directory attached there is no final pull, so everything the
> agent wrote is destroyed and you never had a copy. Bind with an empty
> directory rather than none if you might want the files.

There is currently **no non-destructive unbind**. To drop the local pairing and
leave the server session alive, remove its entry from
`~/.config/agent-sandbox/attachments.json` by hand.

Two related edges worth knowing:

- `agent go --session-id <id>` deletes the session **on exit** — that is what
  `go` is for, but pointed at a session created elsewhere it means quitting the
  REPL destroys it.
- The duplicate check is by attachment *name*, not by session id, so two names
  can point at one session. Detaching either deletes it and leaves the other
  attachment dangling; every command on it then fails with a 404.

## Web UI

`http://localhost:3000/ui/` — sessions, turns, files, workspaces and quota, in
a page with no framework and no build step. Six static files under `public/`,
served by the orchestrator itself.

Enter the `API_TOKEN` once (kept in `localStorage`; **sign out** clears it). A
deployment running with `API_TOKEN` empty never sees the prompt.

Four things about it are worth knowing before you rely on it:

**The tab holds the turn.** A turn dies when the request that started it closes
(`req.on("close")` aborts it), so closing or reloading the page kills any turn
that page started — the browser will warn you first. The flip side is that the
**stop** button works at all: there is no cancel route, so aborting the fetch
*is* the cancel. It follows that stop is only offered for turns this tab
started; a turn started by the CLI or another tab can be watched but not
stopped. See the "detachable turns" entry in the TODO.

**Live output comes from `GET /events`.** `POST /messages` and `/events`
publish from one bus, so a client reading both would see every event twice. The
UI subscribes to the tail and uses the POST only for its status code and to hold
the turn open. One consequence is nice: a turn `agent run` started looks
identical to one typed into the page.

**DSH history travels with the session.** The UI reads saved prompts, replies,
thinking markers, and tool activity from `GET /sessions/:id/turns?include=events`.
This works across browsers and orchestrator restarts without starting a stopped
worker. If you attach mid-turn, you see live output first and the full transcript
once the turn ends. The UI keeps the SSE replay visible if history is unavailable.

Other agents use the browser's local history. The UI merges the server's
one-turn replay with up to 400 events per session in `localStorage`.
Clearing site data clears that browser's saved history.

**Nothing reaches `innerHTML`.** Everything an agent emits — file contents it
read, pages it fetched, text someone planted for it to find — passes through
`public/render.js`, and this page holds the token that controls every sandbox on
the deployment. Rendering agent output as markup would hand a prompt-injected
agent the operator's console, so it is rendered as text and only as text. That
is also why there is no markdown renderer.

The static mount sits **above** the auth middleware in `src/server.js`, because a
browser sends no `Authorization` header on a document request. It serves a CSP
of `default-src 'self'` (hence no inline script or style anywhere in `public/`),
and `connect-src 'self'` pins the page to the orchestrator that served it —
pointing a browser at a remote deployment is what the CLI is for.

---

## Agents

All three CLIs ship in one sandbox image, so a session picks its agent at creation:

```bash
curl -sX POST -H "$H" -H 'content-type: application/json' \
  -d '{"agent":"codex","model":"gpt-5.6-terra"}' localhost:3000/sessions
```

Adapters live in `src/agents/`; adding one means adding a module and
registering it in `src/agents/index.js` — unless it speaks a different
provider's API, as codex does, in which case auth-proxy needs a route and a
credential slot too.

|  | Claude Code | opencode | codex |
|---|---|---|---|
| command | `claude -p …` | `opencode run …` | `codex exec …` |
| stream | `--output-format stream-json --verbose` | `--format json` | `--json` |
| auto-approve | `--permission-mode bypassPermissions` | `--auto` | `--dangerously-bypass-approvals-and-sandbox` |
| model | `--model` | `--model` | `--model` |
| model list from | `GET /v1/models` via auth-proxy | models.dev registry, free only | `GET /models` via auth-proxy |
| turn cap | `--max-turns` | none | none |
| routes to auth-proxy via | `ANTHROPIC_BASE_URL` env | `opencode.json` `provider.anthropic.options.baseURL` | `config.toml` `model_providers.auth-proxy.base_url` |
| **session identity** | **we dictate it** (`--session-id <uuid>`) | **it reports one** — captured from turn 1, replayed as `--session` | **it reports one** — but on *every* turn, replayed as `exec resume <id>` |

That last row is the real asymmetry. `opencode run --session <id>` requires
an id that already exists, so turn 1 runs unsessioned and the adapter scrapes
the id out of the event stream and persists it in the private session volume.
Later turns pass it back. For Claude Code, `agentSessionId === id`. Codex is like
opencode except that it prints `thread.started` at the top of every turn,
resumed ones included, so its id cannot be lost mid-session.

All three hold **no credential**. Claude Code and codex reach their model
through `auth-proxy`; opencode, restricted to free models, reaches
`opencode.ai/zen` directly and needs no credential to exist anywhere.

### Models are chosen per session, and there is no default

`GET /agents` reports what each agent will accept, and `POST /sessions` refuses
a body without a `model` that appears there. Nothing is configurable to a
default, deliberately: the previous design set the model from `OPENCODE_MODEL`
and `CODEX_MODEL`, and by the time this was written `CODEX_MODEL` named
`gpt-5.6-sol`, which the subscription no longer serves. A default model is a
value nobody revisits until every session is broken.

Each list is live, and each comes from a different place:

| agent | source | scope |
|---|---|---|
| claude | `GET /v1/models` on the Anthropic API, through `auth-proxy` | what the subscription serves |
| codex | `GET /models` on the ChatGPT backend, through `auth-proxy` | what that account is entitled to |
| opencode | the models.dev registry — the same one `opencode models` reads | free models only |

None of this execs into a sandbox. `GET /agents` must answer when no session
exists, and a container boot to scrape CLI output is a worse way to reach an
HTTP endpoint this process can call itself. Lists are cached for
`MODELS_CACHE_TTL_MS`; failures are not cached, so seeding a credential fixes
the endpoint on the next call.

Two consequences worth knowing:

- **Session creation depends on the listing call.** A model is validated before
  a container is provisioned, so with an unseeded credential `POST /sessions`
  returns `503` rather than a session that cannot run a turn.
- **The model is fixed for the session's life** and stored in the container's
  `agent-sandbox.model` label, so it survives an orchestrator restart the same
  way the agent name does. A session reconciled from a container predating that
  label reports `"model": null` and refuses turns with `409`.

```bash
curl -s -H "$H" localhost:3000/agents | jq '.agents[] | {name, n: (.models|length), error}'
# {"name":"claude","n":10,"error":null}
# {"name":"opencode","n":26,"error":null}
# {"name":"codex","n":5,"error":null}
```

### Subscription quota is reported alongside the models

Each subscription-backed agent also reports how much of its plan is left, so a
caller can route away from an agent that is about to start refusing turns
instead of discovering it mid-run:

```bash
curl -s -H "$H" localhost:3000/agents | jq '.agents[] | {name, usage, usageError}'
```
```json
{
  "name": "claude",
  "usage": {
    "provider": "anthropic",
    "windows": [
      { "key": "five_hour", "label": "5h", "utilization": 40,
        "resetsAt": "2026-08-09T18:40:00.336Z", "windowSeconds": null },
      { "key": "seven_day", "label": "7d", "utilization": 35,
        "resetsAt": "2026-08-14T06:00:00.336Z", "windowSeconds": null }
    ],
    "planType": null,
    "limitReached": false,
    "fetchedAt": "2026-08-09T18:02:00.933Z"
  },
  "usageError": null
}
```

`opencode` reports `"usage": null` — free models are unmetered, so there is no
subscription to report on and no credential to report it against. That is not
an error and does not set `usageError`.

Both sources are **undocumented vendor endpoints** — the same ones `claude
/usage` and `codex /status` read:

| agent | source | windows |
|---|---|---|
| claude | `GET /api/oauth/usage` on the Anthropic API, through `auth-proxy` | `five_hour`, `seven_day`, plus the per-model weekly buckets when the plan has them |
| codex | `GET /wham/usage` on the ChatGPT backend, through `auth-proxy` | `primary`, and `secondary` when the plan has one |

Four things follow from that, all of them load-bearing:

- **The proxy reduces these payloads; the adapter does not.** Unlike model
  listings, which are forwarded raw, both usage payloads carry more than quota
  — ChatGPT's names the account's email, user id and account id, and
  Anthropic's carries credit spend. `GET /_usage/:provider` is reachable from
  the sandbox network, so `auth-proxy/usage.js` strips everything but a
  percentage and a timestamp before it can be read.
- **Window lengths are read, never assumed.** A free ChatGPT account reports a
  single 30-day `primary` window where a paid one reports 5 hours, so `label`
  is derived from the payload's own `limit_window_seconds`. Anthropic states no
  length at all, so `windowSeconds` is `null` there and `resetsAt` is the only
  trustworthy answer — its `seven_day` window is known to roll on a cadence of
  its own.
- **Anthropic's response also carries codenamed buckets** (`tangelo`,
  `nimbus_quill`, `amber_ladder` …) for unreleased features. Only a fixed list
  of buckets is read, so those never reach the API however often they change.
- **Quota and models fail independently.** A usage endpoint that starts 404ing
  on someone else's schedule sets `usageError` and leaves `models` intact —
  otherwise an undocumented endpoint's bad day would fail every
  `POST /sessions`, which validates models against that same response.

Cached for `USAGE_CACHE_TTL_MS` (default 60s) rather than the ten minutes model
lists get: a model list is stale after ten minutes, a percentage after a turn.

### Why codex needs more than an adapter

Claude Code and opencode both speak the Anthropic Messages API, so both go to
`/v1/*` on the same credential. Codex speaks the OpenAI Responses API against
the ChatGPT backend, and getting it to do so *through* a proxy takes two
non-obvious config fields.

Left to itself, codex under a ChatGPT login reads a real OAuth token out of
`~/.codex/auth.json` and opens a **websocket** to a hardcoded
`wss://chatgpt.com/backend-api/codex/responses`. Neither is redirectable —
`chatgpt_base_url` moves the plugin and model-listing calls but not the
websocket. That would mean the real token inside the sandbox, which is the one
thing this design refuses.

The way out is a custom `model_providers` entry with two fields most such
entries never set:

```toml
requires_openai_auth = true    # authenticate from auth.json (the subscription
                               # path), not from an API key env var
supports_websockets  = false   # force plain HTTP POST /responses, which is
                               # what makes interposing possible at all
```

Codex then sends `Authorization: Bearer <auth.json access_token>` and
`chatgpt-account-id` to *our* `base_url` — so the adapter writes an `auth.json`
whose tokens are placeholders, and auth-proxy swaps in the real ones. Same
boundary as Claude Code, reached by a different road.

One consequence: `base_url` carries the session id
(`/chatgpt/<session-id>`), because `env_http_headers` only applies to API-key
providers and codex has no other way to send `x-agent-session` on this route.
auth-proxy reads the id off the path, so codex gets the per-session quota
attribution that opencode still lacks.

### Example

```bash
export API_TOKEN=... H="Authorization: Bearer $API_TOKEN"

# Pick a model from what this deployment can actually serve. There is no
# default: a POST without one is a 400.
MODEL=$(curl -s -H "$H" localhost:3000/agents \
        | jq -r '.agents[] | select(.name=="claude") | .models[0].id')

ID=$(curl -sX POST -H "$H" -H 'content-type: application/json' \
       -d "{\"agent\":\"claude\",\"model\":\"$MODEL\"}" \
       localhost:3000/sessions | jq -r .id)

echo 'def add(a,b): return a-b' > /tmp/bug.py
curl -sX PUT -H "$H" --data-binary @/tmp/bug.py \
  "localhost:3000/sessions/$ID/files?path=bug.py"

curl -N -X POST -H "$H" -H 'content-type: application/json' \
  -d '{"prompt":"bug.py has a bug in add(). Fix it."}' \
  "localhost:3000/sessions/$ID/messages"

curl -s -H "$H" "localhost:3000/sessions/$ID/files?path=bug.py"   # → return a+b
curl -sX DELETE -H "$H" "localhost:3000/sessions/$ID"
```

---

## Design notes

**Session identity.** `claude --session-id <uuid>` accepts a caller-supplied
UUID, so our session id *is* Claude's session id. Turn 1 passes `--session-id`,
later turns `--resume`. We never parse identity out of the event stream.

**Reaping is cheap.** `CLAUDE_CONFIG_DIR=/work/.claude` puts transcripts on the
per-session volume — as `XDG_DATA_HOME` and `CODEX_HOME` do for the other two —
so the reaper can stop an idle container and the next turn recreates it with
the same history. A stopped OpenCode container keeps its labels so the
orchestrator can find the session after a restart.

**One turn at a time.** Concurrent turns on one session return `409`. Two
`claude` processes writing one transcript corrupt it; queueing would hide the
conflict rather than surface it.

**File ownership.** The file API runs as `SANDBOX_USER`. The orchestrator
writes internal adapter configuration with Docker's `putArchive`, which runs as root and applies
the uid/gid from the tar header, which `tar-stream` defaults to `0`. Leave it
alone and every file the orchestrator writes lands root-owned, so the agent —
running as `SANDBOX_USER` — cannot read its own config. `SANDBOX_UID` carries
the numeric form (a tar header cannot hold a user *name*) and must match
`useradd --uid` in `sandbox/Dockerfile`.

**Docker exec multiplexing.** With `Tty: false`, Docker interleaves stdout and
stderr on one socket with an 8-byte frame header per chunk. `demuxStream` is not
optional — without it those header bytes land inside the JSON you're parsing and
you get intermittent, baffling failures.

**Restart resilience.** Sandboxes carry `agent-sandbox.managed=true` labels; the
orchestrator reconciles its registry from Docker on boot. No database.

---

## Known gaps

1. **Confused deputy (bounded, not fixable).** A compromised agent can call
   `auth-proxy` and consume quota. It cannot take the credential anywhere.
   Nominally bounded by `PROXY_MAX_REQUESTS_PER_SESSION`; confined to the
   session and fully logged, unlike a stolen year-long token. See the next
   entry for why that bound does not currently hold.

2. **The admin surface shares a port and a network with the sandboxes.**
   `auth-proxy` listens on one port on `agent-net`, which is how sandboxes reach
   it — so `/_admin/*` is reachable from inside every sandbox.

   `PUT /_admin/token` is guarded by `PROXY_ADMIN_TOKEN`, which the sandboxes do
   not have. `DELETE /_admin/sessions/:id` is **not guarded**, and an agent
   knows its own session id because it is handed to it in
   `ANTHROPIC_CUSTOM_HEADERS` (`src/sandbox.js`). So an agent can reset its own
   counter and uncap gap 1:

   ```
   curl -X DELETE http://auth-proxy:8080/_admin/sessions/$OWN_ID
   ```

   The fix is to move `/_admin/*` onto a second listener on a network the
   sandboxes do not join, leaving only `/v1/*` on `agent-net`. Until then the
   quota cap is advisory and the credential's protection rests entirely on
   `PROXY_ADMIN_TOKEN` being set and secret.

   `GET /_usage/:provider` is on that same reachable surface and is
   deliberately unauthenticated, for the same reason `DELETE
   /_admin/sessions/:id` is: the orchestrator holds no admin token, and issuing
   it one to read a percentage would put a credential-rotating secret in a
   second process. What a sandbox gets by calling it is a utilization figure
   and a reset time — the account identity and spend in both upstream payloads
   are stripped in `auth-proxy/usage.js` before the response is built, so this
   route leaks nothing the mitigation above would need to claw back.
3. **Workspace exfiltration (accepted, and now undetectable).** Open egress means
   an injected agent can POST your files anywhere. An earlier design routed
   egress through a logging forward proxy on an `internal` network; that was
   removed to cut moving parts, so there is now **no detection surface at all** —
   you cannot answer after the fact whether anything left. Credential isolation
   is unaffected either way.

   If sensitive code ever lands in a sandbox, two things to know: Claude Code's
   `WebSearch` runs **server-side**, so disabling `WebFetch` alone retains most
   research capability with zero general egress; and reinstating the logging
   proxy means adding `internal: true` back to `agent-net`, a forward-proxy
   service, and the `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` env vars in
   `sandboxEnv()` (`src/sandbox.js`).
4. **`ANTHROPIC_CUSTOM_HEADERS` is unverified.** It's how per-session quota
   attribution reaches `auth-proxy`. If the CLI ignores it, the proxy falls back
   to a single shared counter — degraded, not broken. opencode has no equivalent
   flag at all, so opencode sessions share one counter regardless. codex is
   fine here: its session id is a path segment, not a header.
5. **opencode's event schema is inferred, not documented.** Its `--format json`
   output is far less specified than Claude Code's `stream-json`, so
   `src/agents/opencode.js` probes several plausible field names for the session
   id and event types, and falls through to `raw` (payload intact) on anything
   unmatched. Run one opencode turn, watch for a pile of `raw` events, and
   tighten the mapping against what you actually see. If the session id is never
   found, every turn starts a fresh conversation — the visible symptom is turn 2
   not remembering turn 1.
6. **A model list can be wrong in a way that looks like an empty entitlement.**
   codex's listing endpoint requires a `client_version` and answers a version
   it does not recognize with `200` and an EMPTY list. `CODEX_CLIENT_VERSION`
   must therefore track the codex version actually in the image — and
   `sandbox/Dockerfile` installs `@openai/codex` **unpinned**, so a rebuild can
   move the CLI while the env var stays where it was. The adapter turns an
   empty list into an error naming the version rather than reporting an agent
   with no models, but nothing detects a version that is merely *old enough to
   still work*. Pin both or check both. opencode has the mirror-image risk: its
   list is the models.dev registry rather than anything this deployment has
   tried, so an id can be offered and still fail at turn time.
7. **`docker.sock` = host root** for the orchestrator. Contained only by the
   orchestrator being trusted code; every Docker argument is a constant or
   derived from a validated UUID, and commands are always argv arrays.
8. **The default runtime is not a sandbox.** `SANDBOX_RUNTIME` defaults to
   `runc` because that needs nothing installed, which means a deployment nobody
   configured has plain-container isolation and shares the host kernel. Set
   `kata` and verify it with the `uname -r` check above; the boot warning is
   the only thing standing between the default and an unsandboxed agent.
9. **Subscription auth is single-user.** One rate-limit pool, one token per
   provider. Serving anyone but yourself needs API keys.

10. **ChatGPT tokens expire and auth-proxy does not refresh them.**
    The `anthropic` slot can hold a `claude setup-token` that lasts about a
    year; the `chatgpt` slot has no such option, so codex sessions stop with a
    clear `503` and need a reseed. How often is worth measuring rather than
    assuming — the `exp` claim on a token observed in August 2026 gave it ten
    days, not the hours this gap previously claimed. Decode the JWT and look. The fix is for
    auth-proxy to hold `tokens.refresh_token` too and renew against
    `https://auth.openai.com/oauth/token` before expiry — the same job the
    codex CLI does locally, moved to the process that already owns the
    credential. Until then, treat codex as usable in bursts rather than left
    running unattended.

11. **codex's two config fields are load-bearing and undocumented.**
    `requires_openai_auth` and `supports_websockets` are `model_providers`
    fields that do not appear in the published config reference; they were
    found by inspecting the binary and verified against codex-cli 0.147.0. If
    an upgrade renames or ignores `supports_websockets`, codex silently stops
    using `base_url` for the turn itself and dials `wss://chatgpt.com`
    directly. It will then fail — the sandbox's token is a placeholder — so
    this breaks loudly rather than leaking, but it breaks. `--strict-config`
    is passed at seed time in the tests for exactly this reason.

12. **Some codex traffic ignores the proxy.** Plugin and MCP discovery
    (`https://chatgpt.com/backend-api/ps/*`) is hardcoded past `base_url`. It
    goes out with the placeholder token, fails, and is logged as noise on
    stderr; the turn itself is unaffected. Nothing leaks — there is no real
    token in the sandbox to send — but it means those features do not work.

13. **`SANDBOX_ROOT=1` trades most of the container-level margin for `apt`.**
    Off by default. On, the agent is uid 0 holding
    `CHOWN,DAC_OVERRIDE,FOWNER,FSETID,SETUID,SETGID,SETFCAP` — what dpkg and apt
    need, and close enough to Docker's default set that you are running an
    ordinary container rather than a hardened one. `NET_RAW` and `MKNOD` are
    deliberately withheld: sandboxes share `agent-net` with auth-proxy and with
    each other, so `NET_RAW` alone would let one session ARP-spoof the proxy and
    read every other session's model traffic.

    No single capability here is an escape — no `SYS_ADMIN`, no host mount, no
    `docker.sock` in the sandbox, device cgroup intact — so a breakout still
    needs an exploit. It just no longer needs a *kernel* exploit: CVE-2019-5736,
    CVE-2024-21626 and the 2025 procfs set all needed container root and nothing
    else, and 2019-5736 in particular triggers on `docker exec`, which this
    server does on every turn. Under `kata` those caps are held against the
    microVM's own guest kernel, and spending them all still leaves the agent
    inside a VM, so the reasoning does not carry over — which is why
    **`SANDBOX_ROOT=1` with `SANDBOX_RUNTIME=runc` is the one combination to
    avoid**. Note that both are now defaults-adjacent: `runc` is the default
    runtime, so enabling root mode without also setting `kata` lands you here.
    The orchestrator warns about it at boot.

    Two operational surprises, both independent of runtime. Installed packages
    **do not survive the reaper**: only the volumes persist, so after
    `IDLE_TIMEOUT_MS` the container is recreated from the image and anything
    `apt`-installed is gone while the workspace and transcript persist — an
    environment that silently reverts, which reads as flakiness. Bake recurring
    packages into `sandbox/Dockerfile` instead. And files the agent writes
    become root-owned, so turning the toggle back **off** leaves existing
    sessions with volumes their unprivileged uid cannot write; those need
    `docker volume rm sess-<id> ws-<volume-id>` — and note the second name is
    shared, so removing it affects every session pointed at it.

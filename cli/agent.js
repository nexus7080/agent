#!/usr/bin/env node
/**
 * agent — CLI for the agent-sandbox orchestrator.
 *
 * Works remotely: everything is HTTP + SSE against a server that runs the
 * agent CLIs in per-session sandboxes. "attach" pairs a local directory with a
 * session workspace and syncs files across the file API; turns stream over
 * SSE.
 *
 * Sync model: push happens before a turn, pull after it — nothing moves
 * while the agent is working. Sync is the explicit push/pull plus the
 * automatic-around-turn sync.
 */

import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";

import { loadConfig, saveConfig, loadAttachments, saveAttachments, resolveConnection, rememberConnection } from "./config.js";
import { createClient, ApiError } from "./api.js";
import { pickAgentModel } from "./pick.js";
import { renderEvent } from "./render.js";
import { seedFiles, pushLocal, pullRemote, walk } from "./sync.js";

const FLAG_SPEC = {
  session: { alias: "s", type: "string" },
  "session-id": { type: "string" },
  name: { alias: "n", type: "string" },
  agent: { type: "string" },
  profile: { type: "string" },
  model: { type: "string" },
  share: { type: "string" },
  before: { type: "string" },
  as: { type: "string" },
  server: { type: "string" },
  token: { type: "string" },
  dir: { type: "string" },
  all: { type: "boolean" },
  help: { type: "boolean" },
  "tool-result-limit": { type: "number" },
  "raw-limit": { type: "number" },
};

const HELP = `agent — remote agent-sandbox CLI

Usage: agent <command> [options]

Commands:
  attach [dir] [--name N] [--agent A] [--model M] [--profile P] [--share S] [--server URL] [--token T]
      Create a session (agent + model chosen from flags, saved defaults, or an
      interactive picker) and register it. With a directory, seed its files
      into the session workspace.
  attach [dir] --session-id <id>
      Bind to a session created elsewhere (e.g. via the API) instead of
      creating one; the agent and model are read from the server. A [dir] here
      is a one-way PUSH over the session's workspace — same-named files are
      overwritten and nothing is downloaded until you pull. To adopt an
      existing session's files instead, attach an empty dir and 'agent pull'.
      No --share here: that session's workspace was fixed when it was created.
  go [dir] [--agent A] [--model M] [--profile P] [--name N] [--session-id <id> | --share S]
      attach + chat + detach in one ephemeral session — nothing is registered,
      and exiting (Ctrl-C, 'exit', or EOF) does the final pull and deletes it.
      Ctrl-C during a turn interrupts it, then tears down. With --session-id
      that deletion applies to a session you did not create; with --share it
      leaves the shared workspace and its files behind.
  detach [-s NAME | --all]
      Final pull (if a directory is attached), then DELETE the session —
      container, conversation, and the workspace UNLESS another session shares
      it — aborting any turn in flight. Not an unbind, and it applies to
      sessions you bound to with --session-id just the same. To drop the
      pairing but keep the session, remove its entry from
      ~/.config/agent-sandbox/attachments.json.
  run "<prompt>" [-s NAME | --name NAME]
      One turn, streamed (Ctrl-C kills the process; the
      server aborts the turn when the connection closes).
  history [-s NAME]            List user turns and their IDs (OpenCode and DSH).
  fork --before TURN --as NAME [-s SOURCE]
      Create a new attachment from the conversation before TURN. Both
      attachments share the current workspace. Use 'agent run -s NAME' to
      send your revised prompt.
  chat [-s NAME]               Interactive REPL over POST /messages. Ctrl-C during
      a turn interrupts it; Ctrl-C while idle exits.
  push [-s NAME]               Upload local changes to the workspace now.
  pull [-s NAME]               Download workspace changes into the directory now.
  tail [-s NAME] [--no-replay] Follow a session's turn events: replay the
      current (or most recent) turn, then stream live until Ctrl-C. Read-only —
      it starts nothing, and quitting never affects a turn in flight, so this
      is how you look in on a session another client is driving. --no-replay
      skips the history and shows only what happens from now on.
  status                       List attachments and their live sessions.
  profiles                     List installed sandbox profiles.
  sessions                     List every session on the server, attached or not.
  volumes [new | rm <id>]      List workspaces and the sessions sharing each;
      'new' creates an empty one and prints its id for --share; 'rm' deletes one
      (refused while any session still points at it).
  help                         This text.

Options:
  -s, --session NAME   target an attachment by name
  --name N             attachment name (default: directory basename, or "empty")
  --agent A, --model M pick agent / model for a new session
  --profile P          sandbox profile for a new session (default: default)
  --share S            create the session against an existing workspace, named
      by attachment, session id or volume id (attach, go)
  --server URL, --token T   override endpoint / bearer token (also
      AGENT_SERVER / AGENT_TOKEN env, or the saved config)
  --tool-result-limit N     cap tool-result previews on stderr (default 120;
      0 or negative = show the whole result)
  --raw-limit N             cap raw-event text on stderr (default 200;
      0 or negative = show it whole)
  --all                target every attachment (detach)

Naming: --name defaults to the directory's basename, or to 'empty' when no
directory is given. So 'attach' with neither --name nor a dir always creates —
or resumes — the single attachment called 'empty'; a second dir-less attach
pointed at a DIFFERENT session fails ("already exists for session ...") until
you pass --name or detach the first.

Sharing: --share makes a NEW session look at an existing session's files
instead of getting an empty workspace of its own. What is shared is
/work/workspace in the sandbox. Automatic sync only uses this primary
workspace. Each session still keeps its own conversation
beside it (/work/.claude, /work/.codex, ...), so sharing files never means
sharing transcripts. Nothing is copied — it is one volume with two sandboxes on
it — so each sees the other's edits as they land.

Two ways in. Point a session at one that already exists:

  agent attach . --name review --agent claude
  agent attach . --name fix    --agent codex --share review

or create an empty workspace first and hang every session off that:

  agent volumes new                              # prints a volume id
  agent attach . --name review --agent claude --share 7f3a91c0
  agent attach . --name fix    --agent codex  --share 7f3a91c0

The difference is who owns the files. In the first, they belong to 'review' and
outlive it only while 'fix' is still attached; in the second they belong to no
session at all, so you can detach both and attach fresh ones later against the
same workspace. 'agent volumes rm <id>' is what finally clears it.

--share accepts an attachment name, a session id, or a volume id — in full or
by the 8-character prefix the tables print. Three things follow from sharing
rather than copying:
  - only ONE turn runs at a time across the whole workspace; starting a second
    while the first is going is refused with 409
  - a [dir] is PULLED, not seeded, because the workspace already has the files
    (and may have edits the other agent made since)
  - detaching one session leaves the files for the others

Targeting: -s NAME wins; else the attachment whose directory contains your cwd;
else the sole attachment; else an error listing the candidates. The cwd rule
only matches attachments that HAVE a directory, so a dir-less one is reachable
only by name (or by being the only attachment) — which is also how you detach
it:
  agent detach -s empty              # the dir-less attachment
  agent detach -s <basename>         # a dir attachment you never named
  cd <that dir> && agent detach      # same thing, resolved from cwd
Run 'agent status' if you are not sure what a thing ended up called.
`;

function parseArgs(argv) {
  const opts = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      rest.push(...argv.slice(i + 1));
      break;
    }
    let key = null;
    let inline = null;
    if (a.startsWith("--")) {
      const body = a.slice(2);
      const eq = body.indexOf("=");
      if (eq !== -1) {
        key = body.slice(0, eq);
        inline = body.slice(eq + 1);
      } else {
        key = body;
      }
    } else if (a.startsWith("-") && a.length > 1) {
      for (const [long, spec] of Object.entries(FLAG_SPEC)) {
        if (spec.alias === a.slice(1)) {
          key = long;
          break;
        }
      }
      if (!key) throw new Error(`unknown flag '${a}'`);
    } else {
      rest.push(a);
      continue;
    }
    const spec = FLAG_SPEC[key];
    if (!spec) throw new Error(`unknown flag '--${key}'`);
    if (spec.type === "boolean") opts[key] = true;
    else if (spec.type === "number") {
      const raw = inline ?? argv[++i];
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new Error(`--${key} expects a number, got '${raw}'`);
      opts[key] = n;
    } else opts[key] = inline ?? argv[++i];
  }
  return { opts, rest };
}

/** Render limits for the streamed turn output; only defined flags override the defaults. */
function renderOpts(argv) {
  const opts = {};
  if (argv["tool-result-limit"] !== undefined) opts.toolResultLimit = argv["tool-result-limit"];
  if (argv["raw-limit"] !== undefined) opts.rawLimit = argv["raw-limit"];
  return opts;
}

function requireServer({ server, token }) {
  if (!server) {
    throw new Error(
      "no server configured — pass --server URL (and --token T), set AGENT_SERVER, or run 'agent attach --server URL' once",
    );
  }
  return { server, token };
}

function attachmentNameFromDir(dir) {
  return dir ? path.basename(path.resolve(dir)) : "empty";
}

function loadAtts() {
  return loadAttachments();
}

function saveAtts(atts) {
  saveAttachments(atts);
}

function serialize(manifest) {
  const out = {};
  for (const [rel, meta] of manifest) out[rel] = meta;
  return out;
}

function deserialize(obj) {
  const m = new Map();
  for (const [rel, meta] of Object.entries(obj ?? {})) m.set(rel, meta);
  return m;
}

function findAttachmentByCwd(atts) {
  let dir = path.resolve(process.cwd());
  for (;;) {
    const att = Object.values(atts).find((a) => a.dir && path.resolve(a.dir) === dir);
    if (att) return att;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function resolveAttachment(argv, { requireDir = false } = {}) {
  const atts = loadAtts();
  let att = null;
  if (argv.session) {
    att = atts[argv.session] ?? null;
    if (!att) throw new Error(`no attachment named '${argv.session}' (see 'agent status')`);
  } else {
    att = findAttachmentByCwd(atts) ?? null;
    if (!att) {
      const names = Object.keys(atts);
      if (names.length === 1) att = atts[names[0]];
      else if (names.length === 0) throw new Error("no attachments — run 'agent attach' first");
      else
        throw new Error(
          `ambiguous: ${names.length} attachments (${names.join(", ")}); pass -s NAME or run from inside an attached directory`,
        );
    }
  }
  if (requireDir && !att.dir) throw new Error(`attachment '${att.name}' has no directory`);
  return { atts, att };
}

async function ensureConnection(argv) {
  const conn = resolveConnection({ server: argv.server, token: argv.token });
  requireServer(conn);
  if (argv.server || argv.token) rememberConnection({ server: argv.server, token: argv.token });
  return createClient({ server: conn.server, token: conn.token });
}

/**
 * Turn --share into a workspace id.
 *
 * Accepts whichever handle the user has to hand: an attachment name, a session
 * id, or a volume id. The first two are resolved through the session, because
 * "share files with that conversation" is how people think about it — the
 * volume id is an implementation detail they should not have to look up.
 *
 * Resolution is client-side by design; the server knows nothing about
 * attachment names, and giving it a second naming scheme to keep in step with
 * this one would buy nothing.
 */
async function resolveShare(client, share, { sessionId = null } = {}) {
  if (!share) return null;

  // Binding to an existing session and naming a workspace are contradictory
  // asks: that session's volume was fixed when it was created, and there is no
  // rebinding a live conversation onto different files. Silently ignoring the
  // flag would leave the user believing the two are sharing.
  if (sessionId) {
    throw new Error("--share cannot be combined with --session-id; that session's workspace is already fixed");
  }

  const atts = loadAtts();
  if (atts[share]) {
    const session = await client.getSession(atts[share].sessionId);
    return session.volume;
  }

  // A session id: share whatever workspace that session is looking at, which
  // is not the same as its own id once it is itself sharing one. A 400 here
  // means "not a UUID at all" — a mistyped attachment name, most likely — and
  // is as much a miss as a 404, so both fall through to the message below.
  try {
    return (await client.getSession(share)).volume;
  } catch (err) {
    if (err.status !== 404 && err.status !== 400) throw err;
  }

  // A volume id, in full or as a prefix. Prefixes are accepted because every
  // table in this CLI prints ids truncated to 8 characters, so a prefix is what
  // the user has in front of them — refusing it would be refusing our own output.
  const volumes = await client.listVolumes();
  const matches = volumes.filter((v) => v.id === share || v.id.startsWith(share));
  if (matches.length === 1) return matches[0].id;
  if (matches.length > 1) {
    throw new Error(
      `--share '${share}' is ambiguous — ${matches.length} volumes start with it; use more characters`,
    );
  }

  throw new Error(`--share '${share}': no attachment, session or volume by that name (see 'agent volumes')`);
}

// ---------------------------------------------------------------------------
// attach
// ---------------------------------------------------------------------------
async function cmdAttach(argv, rest) {
  const dir = argv.dir || rest[0] || null;
  if (dir) {
    const abs = path.resolve(dir);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error(`not a directory: ${dir}`);
    }
  }
  const client = await ensureConnection(argv);
  const atts = loadAtts();

  const name = argv.name || attachmentNameFromDir(dir);
  if (atts[name]) {
    const existing = atts[name];
    // Resuming, not creating — so there is no workspace choice left to make.
    // Refused rather than ignored for the same reason as the --session-id case.
    if (argv.share) {
      throw new Error(
        `--share only applies when creating a session, and '${name}' already exists (session ${existing.sessionId.slice(0, 8)}); pass --name for a new one`,
      );
    }
    if (argv.profile && argv.profile !== (existing.profile ?? "default")) {
      throw new Error("this attachment uses a different profile, pass --name for a new one");
    }
    if (argv["session-id"] && existing.sessionId !== argv["session-id"]) {
      throw new Error(`attachment '${name}' already exists for session ${existing.sessionId}; pick another name or detach it`);
    }
    if (dir && existing.dir && path.resolve(existing.dir) !== path.resolve(dir)) {
      throw new Error(
        `attachment '${name}' is already attached to ${existing.dir}; pick another name or 'agent detach ${name}'`,
      );
    }
    // Resume: confirm the session still exists; recreate if the server forgot it.
    let session;
    try {
      session = await client.getSession(existing.sessionId);
    } catch (err) {
      if (err.status === 404) {
        console.error(`[attach] session gone, recreating`);
        session = await client.createSession(existing.agent, existing.model, null, existing.profile, existing.mounts);
        existing.sessionId = session.id;
      } else throw err;
    }
    if (dir && !existing.dir) {
      const { uploaded, manifest } = await seedFiles(client, existing.sessionId, path.resolve(dir));
      existing.dir = path.resolve(dir);
      existing.manifest = serialize(manifest);
      console.error(`[attach] seeded ${uploaded} file(s)`);
    }
    existing.mounts = session.mounts;
    existing.profile = session.profile ?? "default";
    existing.lastActive = Date.now();
    saveAtts(atts);
    // The session was just fetched above — pass its status rather than
    // making printAtt look it up again.
    await printAtt(name, existing, null, session.status);
    return;
  }

  // Resolved before the branch, so --share paired with --session-id is refused
  // rather than quietly dropped on the floor.
  const shared = await resolveShare(client, argv.share, { sessionId: argv["session-id"] });

  let session;
  if (argv["session-id"]) {
    // Bind to a session created elsewhere (e.g. via the API), not a new one.
    session = await client.getSession(argv["session-id"]);
    if (!session?.id) throw new Error(`no session with id '${argv["session-id"]}' on the server`);
  } else {
    const conn = resolveConnection({ server: argv.server, token: argv.token });
    const { agent, model } = await pickAgentModel(client, {
      agent: argv.agent,
      model: argv.model,
      defaultAgent: conn.defaultAgent,
      defaultModel: conn.defaultModel,
    });
    if (argv.agent || argv.model) rememberConnection({ defaultAgent: argv.agent, defaultModel: argv.model });
    session = await client.createSession(agent, model, shared, argv.profile);
  }

  const att = {
    name,
    sessionId: session.id,
    agent: session.agent,
    model: session.model,
    profile: session.profile ?? "default",
    mounts: session.mounts,
    volume: session.volume ?? null,
    dir: dir ? path.resolve(dir) : null,
    manifest: {},
    createdAt: Date.now(),
    lastActive: Date.now(),
  };

  if (dir && shared) {
    // Adopt, do not seed. A shared workspace already holds the files — and may
    // hold edits another session's agent has made since — so pushing this
    // directory over it would overwrite work with a stale local copy. Pull
    // instead, which is also what builds the manifest sync needs.
    const { manifest, pulled } = await pullRemote(client, session.id, path.resolve(dir));
    att.manifest = serialize(manifest);
    console.error(`[attach] shared workspace — pulled ${pulled} file(s) rather than seeding`);
  } else if (dir) {
    const { uploaded, manifest } = await seedFiles(client, session.id, path.resolve(dir));
    att.manifest = serialize(manifest);
    console.error(`[attach] seeded ${uploaded} file(s) into ${session.id.slice(0, 8)}`);
  }

  atts[name] = att;
  saveAtts(atts);
  console.log(`attached '${name}' — ${att.agent} · ${att.model} · session ${session.id}`);
  console.log(`  files: ${att.dir ?? "(none)"}${shared ? `  (workspace shared: ${shared.slice(0, 8)})` : ""}`);
  // Only advertise sync when there is a directory to sync. Without one,
  // push/pull/watch all refuse, and detach deletes with no final pull — so
  // "pushes before / pulls after" would be actively misleading here.
  console.log(
    att.dir
      ? `  sync:  'agent run' pushes before / pulls after; 'agent push'/'agent pull' do it on demand`
      : `  sync:  none — turns only. 'agent detach' deletes this session WITHOUT pulling anything back.`,
  );
  console.log(`  watch: 'agent tail -s ${name}' follows turns without starting one`);
}

// ---------------------------------------------------------------------------
// run / chat
// ---------------------------------------------------------------------------
async function runTurnPure(client, att, prompt, render = {}, { signal } = {}) {
  if (att.dir) await pushLocal(client, att.sessionId, att.dir, deserialize(att.manifest));
  const { hadError } = await client.runTurn(att.sessionId, prompt, {
    onEvent: (event) => renderEvent(event, render),
    signal,
  });
  if (att.dir) {
    const { manifest } = await pullRemote(client, att.sessionId, att.dir);
    att.manifest = serialize(manifest);
  }
  return { hadError };
}

/**
 * runTurnPure, recording when the attachment was last used.
 *
 * This used to also set a local `busy` flag for the sync-watch loop to stand
 * aside on. That loop is gone, and the flag was worse than useless elsewhere:
 * it only knew about turns *this* process ran, so `agent status` reported
 * "idle" for a session another client was driving. Status now comes from the
 * server — see printAtt.
 */
async function runTurnOn(client, att, prompt, render = {}, extra = {}) {
  try {
    return await runTurnPure(client, att, prompt, render, extra);
  } finally {
    const atts = loadAtts();
    atts[att.name] = { ...atts[att.name], lastActive: Date.now() };
    saveAtts(atts);
  }
}

async function cmdRun(argv, rest) {
  const prompt = rest.join(" ").trim();
  if (!prompt) throw new Error("usage: agent run \"<prompt>\"");
  const { att } = resolveAttachment({ ...argv, session: argv.session ?? argv.name });
  const client = createClient(requireServer(resolveConnection({ server: argv.server, token: argv.token })));
  const { hadError } = await runTurnOn(client, att, prompt, renderOpts(argv));
  process.exitCode = hadError ? 1 : 0;
}

async function cmdHistory(argv, rest) {
  if (rest.length) throw new Error("usage: agent history [-s NAME]");
  const { att } = resolveAttachment(argv);
  const client = createClient(requireServer(resolveConnection(argv)));
  const turns = await client.listTurns(att.sessionId);
  for (const turn of turns) {
    console.log(`${turn.id}  ${turn.status.padEnd(10)}  ${JSON.stringify(turn.prompt)}`);
  }
}

async function cmdFork(argv, rest) {
  const name = argv.as?.trim();
  if (rest.length || !argv.before || !name) {
    throw new Error("usage: agent fork --before TURN --as NAME [-s SOURCE]");
  }
  const { atts, att } = resolveAttachment(argv);
  if (Object.hasOwn(atts, name)) throw new Error(`attachment '${name}' already exists`);
  const client = createClient(requireServer(resolveConnection(argv)));
  const child = await client.forkSession(att.sessionId, argv.before);
  const current = loadAtts();
  if (Object.hasOwn(current, name)) {
    throw new Error(`attachment '${name}' already exists. The fork is session ${child.id}`);
  }
  const fork = {
    ...att,
    name,
    sessionId: child.id,
    agent: child.agent,
    model: child.model,
    profile: child.profile ?? "default",
    mounts: child.mounts,
    volume: child.volume,
    createdAt: Date.now(),
    lastActive: Date.now(),
  };
  saveAtts({ ...current, [name]: fork });
  console.log(`${name}\t${child.id}`);
}

/** The REPL shared by `chat` and `go`. Resolves when the interface closes. */
function chatLoop(client, att, runTurn = runTurnPure, render = {}, { exitOnInterrupt = false } = {}) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  console.error(`chat: ${att.agent} · ${att.model} · session ${att.sessionId.slice(0, 8)} — type a prompt, 'exit' to quit`);

  let done;
  // Prompts are serialized: readline fires 'line' as lines arrive without
  // waiting, and the server refuses a second turn on a session that is busy.
  // A chain forces one turn at a time even for piped type-ahead.
  let chain = Promise.resolve();

  // A trailing backslash continues onto the next line — the way to insert a
  // newline into a prompt. Buffer lines until one does not end in "\".
  let continuation = "";
  // Abort controller for the turn currently in flight, so SIGINT can stop it.
  let currentAbort = null;

  const processLine = async (line) => {
    const trimmed = line.trim();
    if (trimmed.endsWith("\\")) {
      continuation += trimmed.slice(0, -1) + "\n";
      console.error("...");
      return;
    }
    const prompt = (continuation + trimmed).trim();
    continuation = "";
    if (!prompt) return;
    if (prompt === "exit" || prompt === "quit") return rl.close();
    const turnAbort = new AbortController();
    currentAbort = turnAbort;
    try {
      await runTurn(client, att, prompt, render, { signal: turnAbort.signal });
    } catch (err) {
      if (err?.name === "AbortError") console.error("[interrupted]");
      else console.error(`[error] ${err.message}`);
    } finally {
      if (currentAbort === turnAbort) currentAbort = null;
    }
  };

  rl.on("line", (line) => {
    chain = chain.then(() => processLine(line)).catch(() => {});
  });
  // With piped stdin, EOF fires 'close' while a turn is still running; the
  // caller (go) must not tear down mid-turn, so resolve only once idle.
  const interrupt = () => {
    if (currentAbort) {
      // Interrupt the running turn: aborting the fetch closes the connection,
      // and the server aborts the turn on client disconnect.
      currentAbort.abort();
      console.error("^C — interrupting the turn");
      if (exitOnInterrupt) rl.close();
    } else {
      rl.close();
    }
  };
  // In a TTY, readline runs in raw mode and captures Ctrl-C itself (no SIGINT
  // reaches the process). With piped/background input there is no keypress, so
  // `kill -INT` delivers a real SIGINT — handle that path too.
  rl.on("SIGINT", interrupt);
  process.on("SIGINT", interrupt);
  rl.on("close", () => {
    chain.finally(() => done?.());
  });
  // No process.exit() here: it would truncate buffered stdout from the last
  // turn. Resolving lets the caller finish, then Node exits naturally.
  return new Promise((resolve) => {
    done = resolve;
  });
}

async function cmdChat(argv, _rest) {
  const { atts, att } = resolveAttachment(argv);
  const client = createClient(requireServer(resolveConnection({ server: argv.server, token: argv.token })));
  await chatLoop(client, att, runTurnOn, renderOpts(argv));
}

/** attach + chat + detach-on-exit in one ephemeral session, never touching the registry. */
async function cmdGo(argv, rest) {
  const dir = argv.dir || rest[0] || null;
  if (dir) {
    const abs = path.resolve(dir);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`not a directory: ${dir}`);
  }
  const client = await ensureConnection(argv);

  const shared = await resolveShare(client, argv.share, { sessionId: argv["session-id"] });

  let session;
  if (argv["session-id"]) {
    session = await client.getSession(argv["session-id"]);
    if (!session?.id) throw new Error(`no session with id '${argv["session-id"]}' on the server`);
  } else {
    const conn = resolveConnection({ server: argv.server, token: argv.token });
    const { agent, model } = await pickAgentModel(client, {
      agent: argv.agent,
      model: argv.model,
      defaultAgent: conn.defaultAgent,
      defaultModel: conn.defaultModel,
    });
    if (argv.agent || argv.model) rememberConnection({ defaultAgent: argv.agent, defaultModel: argv.model });
    session = await client.createSession(agent, model, shared, argv.profile);
  }

  const name = argv.name || (dir ? path.basename(path.resolve(dir)) : "session");
  const att = {
    name,
    sessionId: session.id,
    agent: session.agent,
    model: session.model,
    profile: session.profile ?? "default",
    mounts: session.mounts,
    volume: session.volume ?? null,
    dir: dir ? path.resolve(dir) : null,
    manifest: {},
  };

  if (dir && shared) {
    // Same rule as attach: a shared workspace is adopted, never seeded over.
    const { manifest, pulled } = await pullRemote(client, session.id, path.resolve(dir));
    att.manifest = serialize(manifest);
    console.error(`[go] shared workspace — pulled ${pulled} file(s) rather than seeding`);
  } else if (dir) {
    const { uploaded, manifest } = await seedFiles(client, session.id, path.resolve(dir));
    att.manifest = serialize(manifest);
    console.error(`[go] seeded ${uploaded} file(s)`);
  }
  console.error(`go: ${att.agent} · ${att.model} · session ${session.id.slice(0, 8)} — exiting deletes it`);

  await chatLoop(client, att, runTurnPure, renderOpts(argv), { exitOnInterrupt: true });

  if (att.dir) {
    try {
      const { pulled } = await pullRemote(client, att.sessionId, att.dir);
      if (pulled) console.error(`[go] pulled ${pulled} file(s) back`);
    } catch (err) {
      console.error(`[go] final pull failed: ${err.message}`);
    }
  }
  try {
    await client.deleteSession(att.sessionId, { force: true });
    console.log(`gone: session ${session.id} deleted`);
  } catch (err) {
    console.error(`[go] could not delete session: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// push / pull / tail
// ---------------------------------------------------------------------------
async function cmdPush(argv, _rest) {
  const { att } = resolveAttachment(argv, { requireDir: true });
  const client = createClient(requireServer(resolveConnection({ server: argv.server, token: argv.token })));
  const { pushed } = await pushLocal(client, att.sessionId, att.dir, deserialize(att.manifest));
  att.manifest = serialize(walk(att.dir));
  att.lastActive = Date.now();
  const atts = loadAtts();
  atts[att.name] = att;
  saveAtts(atts);
  console.error(`pushed ${pushed} file(s)`);
}

async function cmdPull(argv, _rest) {
  const { atts, att } = resolveAttachment(argv, { requireDir: true });
  const client = createClient(requireServer(resolveConnection({ server: argv.server, token: argv.token })));
  const { manifest, pulled } = await pullRemote(client, att.sessionId, att.dir);
  atts[att.name] = { ...att, manifest: serialize(manifest), lastActive: Date.now() };
  saveAtts(atts);
  console.error(`pulled ${pulled} file(s)`);
}

/**
 * Follow a session's turn events. Replays the current or most recent turn,
 * then streams live until Ctrl-C.
 *
 * Note what this does NOT do: start a turn, hold the session lock, or affect a
 * turn already running. Disconnecting a tail is invisible to the server, which
 * is the whole difference from `run` — there, Ctrl-C aborts the turn.
 */
async function cmdTail(argv, _rest) {
  const { att } = resolveAttachment(argv);
  const client = createClient(requireServer(resolveConnection({ server: argv.server, token: argv.token })));
  const render = renderOpts(argv);

  const controller = new AbortController();
  process.on("SIGINT", () => controller.abort());

  try {
    await client.tailEvents(att.sessionId, {
      onEvent: (event) => renderEvent(event, render),
      signal: controller.signal,
      replay: !argv["no-replay"],
    });
  } catch (err) {
    // An aborted fetch is the documented way to leave; not an error.
    if (err?.name !== "AbortError") throw err;
  }
}

// ---------------------------------------------------------------------------
// detach / status
// ---------------------------------------------------------------------------
async function cmdDetach(argv, _rest) {
  const atts = loadAtts();
  const client = createClient(requireServer(resolveConnection({ server: argv.server, token: argv.token })));
  const targets = argv.all
    ? Object.values(atts)
    : [resolveAttachment(argv, {}).att];

  for (const att of targets) {
    if (att.dir) {
      try {
        const { pulled } = await pullRemote(client, att.sessionId, att.dir);
        if (pulled) console.error(`[detach] pulled ${pulled} file(s) before deleting`);
      } catch (err) {
        console.error(`[detach] final pull failed for '${att.name}': ${err.message}`);
      }
    }
    try {
      await client.deleteSession(att.sessionId, { force: true });
      console.log(`detached '${att.name}' — session ${att.sessionId} deleted`);
    } catch (err) {
      console.error(`[detach] could not delete session for '${att.name}': ${err.message}`);
    }
    delete atts[att.name];
  }
  saveAtts(atts);
}

async function cmdStatus(argv, _rest) {
  const atts = loadAtts();
  const names = Object.keys(atts);
  if (names.length === 0) {
    console.log("no attachments");
    return;
  }
  const client = createClient(requireServer(resolveConnection({ server: argv.server, token: argv.token })));
  for (const name of names) {
    await printAtt(name, atts[name], client);
  }
}

/** Every session on the server — including ones never created via this CLI. */
async function cmdProfiles(argv) {
  const client = createClient(requireServer(resolveConnection(argv)));
  for (const { name } of await client.listProfiles()) console.log(name);
}

async function cmdSessions(argv, _rest) {
  const client = createClient(requireServer(resolveConnection({ server: argv.server, token: argv.token })));
  const atts = loadAtts();
  const bySessionId = new Map(Object.values(atts).map((a) => [a.sessionId, a.name]));

  const sessions = await client.listSessions();
  if (sessions.length === 0) {
    console.log("no sessions on the server");
    return;
  }
  console.log(
    `${"ID".padEnd(10)} ${"AGENT".padEnd(10)} ${"MODEL".padEnd(32)} ${"PROFILE".padEnd(12)} ${"STATUS".padEnd(6)} ${"TURNS".padEnd(6)} ${"SHARES".padEnd(9)} ATTACHED`,
  );
  for (const s of sessions) {
    // Only a workspace that is NOT the session's own is worth a column entry —
    // every session has one, but only a shared id tells you anything.
    const shares = s.volume && s.volume !== s.id ? s.volume.slice(0, 8) : "-";
    console.log(
      `${String(s.id).slice(0, 8).padEnd(10)} ${String(s.agent).padEnd(10)} ${String(s.model ?? "?").padEnd(32)} ${(s.profile ?? "default").padEnd(12)} ${String(s.status).padEnd(6)} ${String(s.turns).padEnd(6)} ${shares.padEnd(9)} ${bySessionId.get(s.id) ?? "-"}`,
    );
    for (const m of s.mounts ?? []) {
      console.log(`  /work/mounts/${m.path}  ${m.volume}  ${m.readOnly ? "ro" : "rw"}${m.lock ? "" : " unlocked"}`);
    }
  }
  const orphaned = sessions.filter((s) => !bySessionId.has(s.id));
  if (orphaned.length > 0) {
    console.error(`\n${orphaned.length} session(s) not created via the CLI (no attachment) — 'agent detach' cannot target them; delete with the API:`);
    console.error(`  curl -X DELETE -H "$H" https://…/sessions/<id>`);
  }
}

/**
 * Every workspace on the server, and who is looking at it.
 *
 * SESSIONS is the column that matters: more than one means several
 * conversations share those files, and 0 on a standalone volume means a
 * workspace parked with nothing attached — which is a normal state, not a leak.
 */
async function cmdVolumes(argv, rest) {
  const client = createClient(requireServer(resolveConnection({ server: argv.server, token: argv.token })));

  // `agent volumes new` prints an id ready to hand to --share.
  if (rest[0] === "new") {
    const v = await client.createVolume();
    // Full id on stdout for scripting; the hint uses the short form the other
    // tables print, which --share resolves by prefix.
    console.log(v.id);
    console.error(`created empty workspace at /work/workspace — 'agent attach <dir> --share ${v.id.slice(0, 8)}' to use it`);
    return;
  }
  if (rest[0] === "rm") {
    const id = rest[1];
    if (!id) throw new Error("usage: agent volumes rm <volume-id>");
    await client.deleteVolume(id);
    console.log(`deleted workspace ${id}`);
    return;
  }

  const volumes = await client.listVolumes();
  if (volumes.length === 0) {
    console.log("no volumes on the server");
    return;
  }
  const atts = Object.values(loadAtts());
  const nameFor = (sessionId) => atts.find((a) => a.sessionId === sessionId)?.name ?? sessionId.slice(0, 8);

  console.log(`${"ID".padEnd(10)} ${"KIND".padEnd(12)} ${"SESSIONS".padEnd(9)} USED BY`);
  for (const v of volumes) {
    console.log(
      `${v.id.slice(0, 8).padEnd(10)} ${(v.standalone ? "standalone" : "session").padEnd(12)} ${String(v.sessions.length).padEnd(9)} ${v.sessions.map(nameFor).join(", ") || "-"}`,
    );
  }
  // On stderr so the table stays pipeable. Worth saying every time: which
  // directory a volume IS is the one thing the id does not tell you.
  console.error(`\nincludes primary workspaces and additional mounts`);
}

/**
 * One attachment line.
 *
 * Status comes from the SERVER when a client is available. It used to come
 * from a local flag set only while this process was running a turn, so a
 * session busy because another client was driving it printed as "idle" — the
 * exact blind spot `agent tail` exists to fix. Falls back to "?" if the
 * lookup fails, which is honest: unknown, not idle.
 */
async function printAtt(name, att, client = null, knownStatus = null) {
  const short = att.sessionId.slice(0, 8);
  let status = knownStatus ?? "?";
  if (!knownStatus && client) {
    try {
      status = (await client.getSession(att.sessionId)).status;
    } catch (err) {
      status = err?.status === 404 ? "gone" : "?";
    }
  }
  console.log(`${name.padEnd(16)} ${String(att.agent).padEnd(10)} ${String(att.model).padEnd(32)} ${(att.dir ?? "(no files)").padEnd(24)} ${short} · ${status}`);
}

// ---------------------------------------------------------------------------
// entry
// ---------------------------------------------------------------------------
async function main(argv) {
  const { opts, rest } = parseArgs(argv);
  if (opts.help || rest.length === 0) {
    console.log(HELP);
    return;
  }
  const [cmd, ...cmdRest] = rest;
  if (Object.hasOwn(opts, "profile") && (!opts.profile || !["attach", "go"].includes(cmd) || opts["session-id"])) {
    throw new Error("--profile requires a name and applies only to new sessions with attach or go");
  }
  const handlers = {
    attach: cmdAttach,
    go: cmdGo,
    detach: cmdDetach,
    run: cmdRun,
    history: cmdHistory,
    fork: cmdFork,
    chat: cmdChat,
    push: cmdPush,
    pull: cmdPull,
    tail: cmdTail,
    status: cmdStatus,
    sessions: cmdSessions,
    profiles: cmdProfiles,
    volumes: cmdVolumes,
    help: () => console.log(HELP),
  };
  const handler = handlers[cmd];
  if (!handler) throw new Error(`unknown command '${cmd}' (try 'agent help')`);
  await handler(opts, cmdRest);
}

main(process.argv.slice(2)).catch((err) => {
  if (err instanceof ApiError) console.error(`error: ${err.message}`);
  else console.error(`error: ${err.message}`);
  process.exit(1);
});

/**
 * HTTP surface.
 *
 * Routes stay thin: validate, delegate to session/sandbox/agent, stream out.
 * Every route is behind a static bearer token; nothing here ever sees the
 * Anthropic credential, which lives only in the auth-proxy process.
 *
 * Express 5: a handler that returns a rejected promise is forwarded to the
 * error middleware automatically, so there is no async wrapper here. Any
 * `throw` — including one after an `await` — lands in the handler at the
 * bottom of this file with its `status` intact.
 */

import { fileURLToPath } from "node:url";
import path from "node:path/posix";
import { buffer, text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { relativePath, uploadPayload, fileOutput } from "./files.js";
import express from "express";
import { config } from "./config.js";
import * as sandbox from "./sandbox.js";
import * as sessions from "./session.js";
import * as agent from "./agent.js";
import * as events from "./events.js";
import * as volumes from "./volume.js";
import { contentDisposition } from "./http.js";

const app = express();
app.disable("x-powered-by");

/** Write one SSE frame, tolerating a stream the client already closed. */
function writeEvent(res, event) {
  if (res.writableEnded) return;
  res.write(`event: ${event.type}\n`);
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

// ---------------------------------------------------------------------------
// CORS
// ---------------------------------------------------------------------------
// Sits above the auth middleware on purpose: a preflight carries no
// Authorization header, so anything below would 401 it and the browser would
// never send the real request.
//
// Note the absence of Access-Control-Allow-Credentials. Auth here is a bearer
// header, never a cookie, so a browser attaches nothing on its own — a hostile
// page can reach these routes but cannot authenticate to them, which is what
// makes a blanket "*" tolerable.
app.use((req, res, next) => {
  res.setHeader("access-control-allow-origin", "*");
  // Response headers are invisible to fetch() unless named here; without this
  // the file download route arrives with no readable filename.
  res.setHeader("access-control-expose-headers", "content-disposition");

  if (req.method === "OPTIONS" && req.get("access-control-request-method")) {
    res.setHeader("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader("access-control-allow-headers", "authorization, content-type");
    res.setHeader("access-control-max-age", "600");
    return res.status(204).end();
  }
  next();
});

// ---------------------------------------------------------------------------
// Web UI
// ---------------------------------------------------------------------------
// Static assets, mounted ABOVE the auth middleware — order in this file is the
// exemption, so nothing below needs a path test. It has to be above: a browser
// sends no Authorization header on a document request, so an authenticated /ui
// could never load its own login form.
//
// Nothing served here is a secret. The token is typed into the page and
// attached by fetch(), which is also why auth stays a bearer header rather than
// becoming a cookie — a cookie would authenticate cross-origin requests on its
// own and take the blanket "*" above with it.
//
// The CSP is strict because we control every byte: no inline script or style
// (see public/index.html), and connect-src 'self' pins the UI to the
// orchestrator that served it. Pointing a browser at a remote deployment is
// what the CLI is for.
const CSP = [
  "default-src 'self'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join("; ");

app.use(
  "/ui",
  express.static(fileURLToPath(new URL("../public", import.meta.url)), {
    // A missing asset is a 404 from inside the mount rather than falling
    // through to the auth middleware below, where it would surface as a
    // baffling 401 on a stylesheet.
    fallthrough: false,
    setHeaders(res) {
      res.setHeader("content-security-policy", CSP);
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("referrer-policy", "no-referrer");
    },
  }),
);

// serve-static's own errors carry the absolute path it tried to stat, and this
// mount is unauthenticated — so a missing stylesheet must not answer with the
// server's filesystem layout.
// Mounted WITHOUT a path: an error handler is reached by position, not by
// prefix, so this catches exactly what the middleware above it threw and lets
// every later route fall through to the handler at the bottom of the file.
app.use((err, _req, res, next) => {
  const status = err.status ?? 500;
  if (status >= 500) return next(err);
  res.status(status).json({ error: status === 404 ? "not found" : "forbidden" });
});

app.get("/", (_req, res) => res.redirect(302, "/ui/"));

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
app.use((req, res, next) => {
  if (req.path === "/healthz") return next();
  if (!config.apiToken) return next(); // localhost-only deployments
  const provided = (req.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (provided !== config.apiToken) {
    return res.status(401).json({ error: "unauthorized" });
  }
  next();
});

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------
app.get("/healthz", async (_req, res) => {
  try {
    await sandbox.ping();
  } catch (err) {
    return res.status(503).json({ ok: false, docker: false, error: err.message });
  }
  res.json({ ok: true, docker: true, sessions: sessions.list().length });
});

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------
/**
 * What can be run, and with which models.
 *
 * Each agent reports its own `error` instead of failing the request, so a
 * deployment with only one credential seeded still gets a useful answer for
 * the agents it can serve. There is a `default` agent but deliberately no
 * default model: `models[].id` is what POST /sessions accepts, and one of them
 * must be named.
 */
app.get("/agents", async (_req, res) => {
  const agents = await agent.listAgents();
  res.json({ agents, default: config.defaultAgent });
});

app.get("/profiles", async (_req, res) => {
  res.set("Cache-Control", "no-store").json({ default: "default", profiles: await sandbox.listProfiles() });
});

app.post("/sessions", express.json({ limit: "64kb" }), async (req, res) => {
  const agentName = req.body?.agent ?? config.defaultAgent;
  if (Object.hasOwn(req.body ?? {}, "image")) {
    return res.status(400).json({ error: "select a sandbox profile by name" });
  }
  // No fallback. create() 400s on a missing or unserved model.
  //
  // `volume` is optional: omit it and the session gets a private
  // workspace named after itself, which is every session that predates this.
  // Name another session's volume and the two share one set of files, with no
  // copying in either direction and no constraint that they run the same agent.
  const s = await sessions.create(agentName, req.body?.model, req.body?.volume ?? null, req.body?.profile, req.body?.mounts);
  res.status(201).json(sessions.publicView(s));
});

app.get("/sessions", (_req, res) => res.json({ sessions: sessions.list() }));

app.get("/sessions/:id", (req, res) => {
  res.json(sessions.publicView(sessions.get(req.params.id)));
});

app.get("/sessions/:id/turns", async (req, res) => {
  const includeEvents = req.query.include === "events";
  res.set("Cache-Control", "no-store");
  res.json({ turns: await sessions.listTurns(req.params.id, { includeEvents }) });
});

app.post("/sessions/:id/forks", express.json({ limit: "64kb" }), async (req, res) => {
  if (Object.hasOwn(req.body ?? {}, "profile") || Object.hasOwn(req.body ?? {}, "image")) {
    return res.status(400).json({ error: "forks inherit the parent sandbox profile" });
  }
  if (Object.hasOwn(req.body ?? {}, "mounts") || Object.hasOwn(req.body ?? {}, "volume")) {
    return res.status(400).json({ error: "forks inherit the parent workspace and mounts" });
  }
  const { beforeTurnId } = req.body ?? {};
  if (typeof beforeTurnId !== "string" || !/^[a-f0-9]{24}$/.test(beforeTurnId)) {
    return res.status(400).json({ error: "body must include a valid beforeTurnId from the session's turn history" });
  }
  const child = await sessions.forkBefore(req.params.id, beforeTurnId);
  res.status(201).location(`/sessions/${child.id}`).json(sessions.publicView(child));
});

app.delete("/sessions/:id", async (req, res) => {
  // ?force=1 skips the busy check and aborts any in-flight turn first. A
  // shared workspace survives this; only a session's own is deleted with it.
  await sessions.destroy(req.params.id, { force: req.query.force === "1" });
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// Volumes
// ---------------------------------------------------------------------------
/**
 * Workspaces, and which sessions are looking at each.
 *
 * Listed from Docker labels rather than from memory, so a standalone volume
 * with no sessions still appears — that is a parked workspace, not a leak.
 */
app.get("/volumes", async (_req, res) => {
  res.json({ volumes: await volumes.list(sessions.list()) });
});

app.post("/volumes", async (_req, res) => {
  res.status(201).json(await volumes.create());
});

app.delete("/volumes/:id", async (req, res) => {
  // No ?force=1 counterpart to the session route on purpose: forcing here
  // would delete files out from under live sessions, and the fix is always to
  // delete those sessions first.
  await volumes.remove(req.params.id, sessions.list());
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

app.put(
  "/sessions/:id/files",
  express.raw({ type: "*/*", limit: config.limits.maxUploadBytes }),
  async (req, res) => {
    const { id } = req.params;
    await sessions.withFile(id, req.query.mount, true, async root => {
      if (!req.query.path) return res.status(400).json({ error: "path query parameter is required" });
      const { relative, input } = await uploadPayload(relativePath(req.query.path), req.body, req.query.tar === "1");
      await sessions.ensureRunning(id);
      await buffer(fileOutput(await sandbox.getContainer(id), "put", root, relative, input));
      res.status(204).end();
    });
  },
);

app.get("/sessions/:id/files", async (req, res) => {
  const { id } = req.params;
  await sessions.withFile(id, req.query.mount, false, async root => {
    const relative = relativePath(req.query.path ?? ".");
    const archive = req.query.tar === "1";
    await sessions.ensureRunning(id);
    const output = fileOutput(await sandbox.getContainer(id), archive ? "tar" : "get", root, relative);
    // Resolve errors such as 404 before committing the response headers.
    const first = await output.next();
    res.setHeader("content-type", archive ? "application/x-tar" : "application/octet-stream");
    if (!archive) res.setHeader("content-disposition", contentDisposition(path.basename(relative)));
    await pipeline(async function* () {
      try {
        if (!first.done) yield first.value;
        yield* output;
      } finally { await output.return(); }
    }, res);
  });
});

app.get("/sessions/:id/ls", async (req, res) => {
  const { id } = req.params;
  await sessions.withFile(id, req.query.mount, false, async root => {
    const relative = relativePath(req.query.path ?? ".");
    await sessions.ensureRunning(id);
    const listing = await text(fileOutput(await sandbox.getContainer(id), "ls", root, relative));
    const entries = listing.split("\n").map(line => line.trim()).filter(Boolean);
    res.json({ path: path.join(root, relative), entries });
  });
});

// ---------------------------------------------------------------------------
// Messages (SSE)
// ---------------------------------------------------------------------------
app.post("/sessions/:id/messages", express.json({ limit: "4mb" }), async (req, res) => {
  const { id } = req.params;
  const prompt = req.body?.prompt;

  if (typeof prompt !== "string" || !prompt.trim()) {
    return res.status(400).json({ error: "body must include a non-empty 'prompt' string" });
  }

  // Acquire the lock BEFORE opening the SSE stream, so a 409 is a clean JSON
  // response. A turn can conflict with another turn or a file transfer on
  // any locked volume.
  const session = sessions.get(id);
  if (session.busy || sessions.lockHolder(session)) {
    return res.status(409).json({ error: sessions.turnConflict(session).message });
  }

  // Also before the stream opens: a session reconciled from a container that
  // predates per-session models has none, and no default exists to run it
  // under. runTurn() guards this too, but only once the SSE headers are out,
  // where the client would get an error EVENT instead of a status.
  if (!session.model) {
    return res.status(409).json({
      error: "session has no model recorded — it predates per-session models; recreate it",
    });
  }

  const controller = new AbortController();
  // Only the client driving this turn can interrupt it by disconnecting.
  res.on("close", () => controller.abort());
  await sessions.withLock(id, async (s) => {
    await sessions.ensureRunning(id);
    await sessions.recoverAgentSession(s);
    if (controller.signal.aborted) return;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.flushHeaders?.();

    const heartbeat = setInterval(() => res.write(":heartbeat\n\n"), 15_000);
    const unsubscribe = events.subscribe(id, (event) => writeEvent(res, event));
    const emit = (event) => events.publish(id, event);

    try {
      const recoversHistory = Boolean(agent.getAdapter(s.agent).recoverSessionId);
      if (!s.agentSessionId && recoversHistory) {
        s.needsAgentRecovery = true;
      }
      const { agentSessionId } = await agent.runTurn({
        sessionId: id,
        agentName: s.agent,
        model: s.model,
        agentSessionId: s.agentSessionId,
        prompt,
        firstTurn: s.turns === 0 && !(recoversHistory && s.agentSessionId),
        emit,
        signal: controller.signal,
      });
      await sessions.setAgentSessionId(id, agentSessionId);
    } catch (err) {
      emit({ type: "error", message: err.message, detail: null });
    } finally {
      clearInterval(heartbeat);
      unsubscribe();
      s.turns += 1;
    }
  }, { controller });
  res.end();
});

/**
 * Follow a session's turn events: replay the current (or most recent) turn,
 * then stream live. Backs `agent tail`.
 *
 * Read-only in every sense that matters. It deliberately does NOT call
 * ensureRunning(): watching a session must not resurrect a container the
 * reaper stopped, or observing would reset the very idle clock it is
 * observing. It also takes no lock — watching is not running.
 *
 * The preamble exists because an empty buffer is otherwise indistinguishable
 * from a broken connection: a session that never ran, or whose history
 * predates a restart, would just hang silently.
 */
app.get("/sessions/:id/events", (req, res) => {
  const { id } = req.params;
  const session = sessions.get(id); // 404s for an unknown id

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.flushHeaders?.();

  const { events: buffered, truncated } = req.query.replay === "0"
    ? { events: [], truncated: false }
    : events.replay(id);

  writeEvent(res, {
    type: "tail_start",
    status: session.busy ? "busy" : "idle",
    turns: session.turns,
    agent: session.agent,
    model: session.model ?? null,
    replayed: buffered.length,
    truncated,
  });
  for (const event of buffered) writeEvent(res, event);
  // One unambiguous "you are now live" marker, sent even when nothing was
  // replayed, so the client never has to infer the boundary.
  writeEvent(res, { type: "replay_end" });

  const unsubscribe = events.subscribe(id, (event) => writeEvent(res, event));
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(":heartbeat\n\n");
  }, 15_000);

  // The stream has no natural end — it outlives any single turn, like tail -f.
  // Only the client hanging up closes it.
  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
    if (!res.writableEnded) res.end();
  });
});

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------
app.use((_req, res) => res.status(404).json({ error: "not found" }));

app.use((err, _req, res, _next) => {
  const status = err.status ?? 500;
  if (status >= 500) console.error("[server]", err);
  if (res.headersSent) return res.end();
  res.status(status).json({ error: err.message ?? "internal error" });
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
const server = app.listen(config.port, async () => {
  console.log(`[server] listening on ${config.port}`);
  console.log(`[server] web ui on http://localhost:${config.port}/ui/`);
  console.log(`[server] sandbox runtime: ${config.sandbox.runtime}`);
  if (config.sandbox.runtime === "runc") {
    console.warn(
      "[server] WARNING: runtime is 'runc' — plain container isolation, no kernel boundary. Set SANDBOX_RUNTIME=kata",
    );
  }
  if (config.sandbox.root) {
    console.warn(
      `[server] WARNING: SANDBOX_ROOT is on — agents run as uid 0 holding ${config.sandbox.capAdd.join(",")}`,
    );
    // Either alone is a considered trade. Together they are an ordinary
    // container running as host root, which is the configuration the published
    // runc escapes were written against.
    if (config.sandbox.runtime === "runc") {
      console.warn(
        "[server] WARNING: SANDBOX_ROOT + runc = container root is HOST root; a runtime bug is a full escape",
      );
    }
  }
  if (!config.apiToken) {
    console.warn("[server] WARNING: API_TOKEN is empty — every route is unauthenticated");
  }
  try {
    const n = await sessions.reconcile();
    if (n) console.log(`[server] reconciled ${n} existing sandbox(es)`);
  } catch (err) {
    console.error(`[server] reconcile failed: ${err.message}`);
  }
  sessions.startReaper();
});

// Drain in-flight turns; leave volumes alone so sessions survive a restart.
let shuttingDown = false;
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] ${sig} received, draining`);
    sessions.stopReaper();
    server.close();

    const deadline = Date.now() + 30_000;
    while (sessions.anyBusy() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
    }
    process.exit(0);
  });
}

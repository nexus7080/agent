/**
 * Sandbox layer — everything that touches Docker.
 *
 * Shared workers are scoped to agent, workspace and sandbox profile.
 * Docker names use validated IDs and profile names. Only server configuration
 * and locally discovered images supply Docker image references.
 */

import Docker from "dockerode";
import tar from "tar-stream";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { config, naming } from "./config.js";
import { profileLabel, installedProfiles, assertProfileName, storedProfile } from "./profiles.js";

const docker = new Docker({ socketPath: config.dockerSocket });
const sharedSessions = new Map();

// Keep pre-profile worker and state names for the default environment.
const suffix = profile => profile === "default" ? "" : `-${profile}`;
const workerName = (agent, id, profile) => `${agent}-workspace-${id}${suffix(profile)}`;
const workerVolume = (agent, id, profile) => `${agent}-state-${id}${suffix(profile)}`;
const registrationName = (agent, id) => `${agent}-session-${id}`;
const workerLabel = (agent) => `agent-sandbox.${agent}-worker`;
const registrationLabel = "agent-sandbox.opencode-registration"; // Keep existing registrations discoverable.
const sharedProcess = readFileSync(new URL("./shared-process.mjs", import.meta.url), "utf8");

async function discoverProfiles() {
  const filters = JSON.stringify({ label: [profileLabel] });
  try {
    return installedProfiles(await docker.listImages({ filters }));
  } catch (cause) {
    throw Object.assign(new Error("could not list local sandbox profiles", { cause }), { status: 503 });
  }
}

export async function listProfiles() {
  const profiles = await discoverProfiles();
  const names = [...profiles.keys()].filter(name => name !== "default").sort();
  return ["default", ...names].map(name => ({ name }));
}

export async function resolveProfile(profile, { existing = false } = {}) {
  assertProfileName(profile);
  if (profile === "default") return config.sandbox.image;
  const image = (await discoverProfiles()).get(profile);
  if (!image) {
    throw Object.assign(new Error(existing
      ? `sandbox profile '${profile}' is no longer installed`
      : `unknown sandbox profile '${profile}'; GET /profiles lists installed profiles`),
    { status: existing ? 503 : 400 });
  }
  return image;
}

export function bindSharedSession(id, workspaceId, adapter, profile = "default") {
  sharedSessions.set(assertSessionId(id), { workspaceId: assertVolumeId(workspaceId), adapter, profile });
}

export function unbindSharedSession(id) {
  sharedSessions.delete(id);
}

export function sharedState(id) {
  const agent = sharedSessions.get(id)?.adapter.name;
  return agent ? `${config.paths.volumeMount}/.${agent}-sessions/${assertSessionId(id)}` : config.paths.volumeMount;
}

export async function registerSharedSession({ id, agent, model, volumeId, forkedFrom, profile = "default" }) {
  await docker.createVolume({
    Name: registrationName(agent, assertSessionId(id)),
    Labels: {
      [registrationLabel]: "true",
      "agent-sandbox.agent": agent,
      "agent-sandbox.session": id,
      "agent-sandbox.volume": assertVolumeId(volumeId),
      "agent-sandbox.model": model ?? "",
      [profileLabel]: profile,
      ...(forkedFrom && {
        "agent-sandbox.fork-parent": forkedFrom.sessionId,
        "agent-sandbox.fork-before-turn": forkedFrom.beforeTurnId,
      }),
    },
  });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The injection boundary: ids become container and volume names. */
export function assertSessionId(id) {
  if (typeof id !== "string" || !UUID_RE.test(id)) {
    const err = new Error("invalid session id");
    err.status = 400;
    throw err;
  }
  return id;
}

/** Same boundary, different noun — a workspace volume id is also a UUID. */
export function assertVolumeId(id) {
  if (typeof id !== "string" || !UUID_RE.test(id)) {
    const err = new Error("invalid volume id");
    err.status = 400;
    throw err;
  }
  return id;
}

/**
 * The two binds every sandbox gets, in the order Docker will apply them.
 *
 * Nested on purpose: the workspace volume lands ON TOP of `/work/workspace`
 * inside the per-session volume, so agent state stays private while the files
 * are shareable. Docker sorts mounts by destination depth, so the inner mount
 * always wins regardless of the order here.
 *
 * Exported for its own test: this one line is the whole sharing mechanism.
 */
export function volumeBinds(sessionId, volumeId) {
  return [
    `${naming.volume(sessionId)}:${config.paths.volumeMount}`,
    `${naming.workspaceVolume(volumeId)}:${config.paths.workspace}`,
  ];
}

export async function ping() {
  await docker.ping();
}

/**
 * Resolve a client-supplied relative path inside the workspace.
 * Rejects absolute paths, traversal, and anything landing outside /work/workspace.
 */
export function resolveWorkspacePath(relative = ".") {
  if (typeof relative !== "string") relative = ".";
  if (relative.startsWith("/")) {
    const err = new Error("path must be relative to the workspace");
    err.status = 400;
    throw err;
  }
  const resolved = path.posix.resolve(config.paths.workspace, relative);
  const root = config.paths.workspace;
  if (resolved !== root && !resolved.startsWith(root + "/")) {
    const err = new Error("path escapes the workspace");
    err.status = 400;
    throw err;
  }
  return resolved;
}

/**
 * Create (or recreate) a session's sandbox container.
 *
 * Named volumes are created implicitly by Docker on first use. Because they are
 * *named* volumes rather than bind mounts, Docker seeds each from the image's
 * content at its mount point, preserving the `agent` ownership baked into
 * sandbox/Dockerfile. That seeding is why a workspace volume must never be
 * written to before its first mount: a pre-populated volume is not empty, so
 * Docker skips the copy and the workspace ends up owned by root.
 *
 * `volumeId` names the workspace volume. It defaults to the session id, which
 * is the unshared case; passing another session's volume id is what makes two
 * conversations see one set of files.
 */
export async function createSandbox({ id: sessionId, agent: agentName, model, volumeId, profile }, image) {
  assertSessionId(sessionId);
  assertVolumeId(volumeId);
  const { getAdapter } = await import("./agents/index.js");
  const adapter = getAdapter(agentName);
  const shared = sharedSessions.has(sessionId);

  const container = await docker.createContainer({
    name: shared ? workerName(agentName, volumeId, profile) : naming.container(sessionId),
    Image: image,
    // The model is a label for the same reason the agent is: reconcile()
    // rebuilds the registry from Docker after a restart, and with no default
    // model to fall back on, a session whose model was only ever in memory
    // could not run another turn.
    Labels: {
      ...(shared ? { "agent-sandbox.managed": "true", [workerLabel(agentName)]: volumeId } : naming.labels(sessionId)),
      "agent-sandbox.agent": agentName,
      "agent-sandbox.model": model ?? "",
      [profileLabel]: profile,
      // Which workspace this session is looking at. Recovered by reconcile()
      // for the same reason as the model: a session that came back bound to
      // its own empty volume instead of the shared one it was created with
      // would lose every file with no error anywhere.
      "agent-sandbox.volume": volumeId,
    },
    User: config.sandbox.user,
    WorkingDir: config.paths.workspace,
    Cmd: ["sleep", "infinity"],
    Env: sandboxEnv(sessionId, adapter),
    HostConfig: {
      // ---- the entire isolation story ----
      Runtime: config.sandbox.runtime,
      NetworkMode: config.sandbox.network,
      // ------------------------------------
      Binds: shared ? [
        `${workerVolume(agentName, volumeId, profile)}:${config.paths.volumeMount}`,
        `${naming.workspaceVolume(volumeId)}:${config.paths.workspace}`,
      ] : volumeBinds(sessionId, volumeId),
      Memory: config.sandbox.memoryMb * 1024 * 1024,
      NanoCpus: Math.round(config.sandbox.cpus * 1e9),
      PidsLimit: config.sandbox.pidsLimit,
      // Drop everything, then add back only what SANDBOX_ROOT asks for (empty
      // when it is off). Docker applies the drop first, so the adds win.
      CapDrop: ["ALL"],
      CapAdd: config.sandbox.capAdd,
      // Kept even in root mode: the agent already starts as uid 0 there, so
      // this costs nothing and still blocks a dropped-privilege process from
      // climbing back up through a setuid binary.
      SecurityOpt: ["no-new-privileges"],
      Tmpfs: {
        "/tmp": `rw,noexec,nosuid,size=${config.sandbox.tmpfsSizeMb}m`,
      },
      RestartPolicy: { Name: "no" },
    },
  }).catch(error => {
    if (error.statusCode === 404 && /no such image/i.test(error.message)) {
      throw Object.assign(new Error(`image unavailable for sandbox profile '${profile}'`), { status: 503 });
    }
    throw error;
  });

  await container.start();

  // Adapter-supplied config files (e.g. opencode.json pointing at auth-proxy).
  // Written after start because it takes an exec to create the parent dirs.
  // The session id is passed because codex bakes it into its proxy base_url —
  // adapters that do not need it ignore the argument.
  for (const file of adapter.files(sessionId)) {
    await writeSandboxFile(sessionId, file.path, file.content);
  }

  return container.id;
}

/**
 * The sandbox environment. Note what is absent: any credential.
 *
 * Shared vars live here; anything agent-specific comes from the adapter, so
 * adding an agent never means editing this function.
 */
function sandboxEnv(sessionId, adapter) {
  return [
    ...adapter.env(),
    // Lets auth-proxy attribute quota per session.
    `ANTHROPIC_CUSTOM_HEADERS=x-agent-session: ${sessionId}`,
    // No HTTP_PROXY/HTTPS_PROXY: general egress goes straight out the default
    // gateway. Unrestricted and unlogged by design — see docker-compose.yml.
    "HOME=/home/agent",
    "TERM=dumb",
    "CI=true",
  ];
}

/**
 * Write a file anywhere in the sandbox.
 *
 * INTERNAL ONLY — unlike putFile(), this deliberately bypasses the workspace
 * containment check so adapters can drop config outside /work/workspace. It is
 * never reachable from an HTTP route, and every caller passes a constant path.
 *
 * OWNERSHIP IS NOT OPTIONAL. putArchive runs as root and applies the uid/gid in
 * the tar header, which tar-stream defaults to 0. Omit them and the agent —
 * which runs as SANDBOX_USER — gets a root-owned 0600 file it cannot read, and
 * the CLI dies with a bare "Permission denied" naming its own config file.
 */
export async function writeSandboxFile(sessionId, absPath, content) {
  const dir = path.posix.dirname(absPath);
  const base = path.posix.basename(absPath);
  const buffer = Buffer.from(content, "utf8");

  const pack = tar.pack();
  pack.entry(
    {
      name: base,
      // 0600: these files hold routing config, and codex rewrites its own
      // config.toml at runtime, so the agent needs write as well as read.
      mode: 0o600,
      uid: config.sandbox.uid,
      gid: config.sandbox.uid,
      size: buffer.length,
    },
    buffer,
  );
  pack.finalize();

  await execCapture(sessionId, ["mkdir", "-p", dir]);
  const container = await getContainer(sessionId);
  await container.putArchive(pack, { path: dir });
}

export async function getContainer(sessionId) {
  assertSessionId(sessionId);
  const shared = sharedSessions.get(sessionId);
  const name = shared
    ? workerName(shared.adapter.name, shared.workspaceId, shared.profile)
    : naming.container(sessionId);
  return docker.getContainer(name);
}

export async function migrateOpenCodeState(id) {
  const legacy = docker.getContainer(naming.container(assertSessionId(id)));
  const worker = await getContainer(id);
  const target = sharedState(id);
  try {
    await legacy.stop();
  } catch (error) {
    if (error.statusCode !== 304) throw error;
  }
  const { exitCode } = await execCapture(id, ["mkdir", "-p", target]);
  if (exitCode !== 0) throw new Error("could not create OpenCode session state directory");
  for (const source of [config.paths.opencodeData, `${config.paths.volumeMount}/.opencode-session-id`]) {
    let archive;
    try {
      archive = await legacy.getArchive({ path: source });
    } catch (error) {
      if (error.statusCode === 404) continue;
      throw error;
    }
    await worker.putArchive(archive, { path: target });
  }
}

export async function containerState(sessionId) {
  try {
    const info = await (await getContainer(sessionId)).inspect();
    return { exists: true, running: info.State.Running, id: info.Id };
  } catch (err) {
    if (err.statusCode === 404) return { exists: false, running: false, id: null };
    throw err;
  }
}

export async function stopContainer(sessionId) {
  const container = await getContainer(sessionId);
  try {
    await container.stop();
  } catch (err) {
    if (err.statusCode !== 304 && err.statusCode !== 404) throw err;
  }
}

/** Stop and remove the container, leaving the volume (and history) intact. */
export async function reapContainer(sessionId) {
  const c = await getContainer(sessionId);
  await removeContainer(c);
}

async function removeContainer(c) {
  try {
    await c.remove({ force: true });
  } catch (err) {
    if (err.statusCode !== 404) throw err;
  }
}

/** Remove a named volume, treating "already gone" as success. */
async function removeVolume(name) {
  try {
    await docker.getVolume(name).remove({ force: true });
  } catch (err) {
    if (err.statusCode !== 404) throw err;
  }
}

/**
 * Remove the container and the session's private state volume — its
 * conversation is gone after this.
 *
 * The workspace volume is removed only when `workspaceVolumeId` names one,
 * which the caller decides: a session's own workspace goes with it, a SHARED
 * one outlives it and is removed through removeWorkspaceVolume() instead. Do
 * not be tempted to infer this from Docker's own refcount — the reaper deletes
 * idle containers, so a shared volume with live sessions routinely has zero
 * container references and `volume rm` would happily succeed.
 */
export async function destroySandbox(sessionId, { workspaceVolumeId = null } = {}) {
  await removeContainer(docker.getContainer(naming.container(assertSessionId(sessionId))));
  await removeVolume(naming.volume(sessionId));
  if (workspaceVolumeId) {
    assertVolumeId(workspaceVolumeId);
    await removeVolume(naming.workspaceVolume(workspaceVolumeId));
  }
}

export async function removeSharedRegistration(id, agent) {
  await removeVolume(registrationName(agent, assertSessionId(id)));
}

export async function removeSharedState(id) {
  if (!sharedSessions.has(id)) return;
  const state = await containerState(id);
  if (!state.running) return;
  const { exitCode } = await execCapture(id, ["rm", "-rf", "--", sharedState(id)]);
  if (exitCode !== 0) throw new Error("could not remove session state");
}

// A removed profile must not prevent deleting one conversation while other
// registrations still need the state volume. Run only rm from the trusted
// base image, with no workspace, network, agent environment or session worker.
export async function removeOfflineState(id) {
  const { adapter, workspaceId, profile } = sharedSessions.get(id);
  const volume = workerVolume(adapter.name, workspaceId, profile);
  const cleanup = await docker.createContainer({
    Image: config.sandbox.image,
    Entrypoint: ["/bin/rm"],
    Cmd: ["-rf", "--", sharedState(id)],
    WorkingDir: "/",
    User: config.sandbox.user,
    HostConfig: {
      Runtime: config.sandbox.runtime,
      Binds: [`${volume}:${config.paths.volumeMount}`],
      NetworkMode: "none",
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges"],
    },
  });
  try {
    await cleanup.start();
    const { StatusCode } = await cleanup.wait();
    if (StatusCode !== 0) throw new Error("could not remove offline session state");
  } finally {
    await removeContainer(cleanup);
  }
}

export async function destroySharedWorker(agent, workspaceId, profile) {
  assertVolumeId(workspaceId);
  await removeContainer(docker.getContainer(workerName(agent, workspaceId, profile)));
  await removeVolume(workerVolume(agent, workspaceId, profile));
}

/**
 * Create a workspace volume if it does not exist.
 *
 * Docker's volume create is idempotent — an existing name returns that volume
 * rather than erroring — so this doubles as "make sure it is there". Creating
 * it explicitly rather than letting the first mount do it is what gets the
 * labels on, which is how GET /volumes finds it when no container references it.
 */
export async function ensureWorkspaceVolume(volumeId) {
  assertVolumeId(volumeId);
  await docker.createVolume({
    Name: naming.workspaceVolume(volumeId),
    Labels: naming.volumeLabels(volumeId),
  });
  return volumeId;
}

export async function removeWorkspaceVolume(volumeId) {
  assertVolumeId(volumeId);
  await removeVolume(naming.workspaceVolume(volumeId));
}

/** Every workspace volume this server manages, whether or not a session uses it. */
export async function listManagedVolumes() {
  const { Volumes } = await docker.listVolumes({ filters: JSON.stringify(naming.labelFilter) });
  return (Volumes ?? [])
    .map((v) => ({
      id: v.Labels?.["agent-sandbox.volume"],
      name: v.Name,
      createdAt: v.CreatedAt ?? null,
    }))
    .filter((v) => v.id && UUID_RE.test(v.id));
}

/**
 * Run a command in the sandbox and stream stdout line-by-line.
 *
 * The non-obvious part: with Tty:false Docker MULTIPLEXES stdout and stderr
 * onto one socket with an 8-byte frame header per chunk. Without demuxStream
 * those header bytes land inside the JSON you are trying to parse, producing
 * intermittent and very confusing parse failures.
 *
 * @returns {Promise<{exitCode:number, stderr:string}>}
 */
export async function execStream(sessionId, argv, { input, onLine, timeoutMs, signal } = {}) {
  signal?.throwIfAborted();
  const container = await getContainer(sessionId);
  const shared = sharedSessions.get(sessionId);
  const pidFile = shared && input !== undefined ? `/tmp/agent-turn-${randomUUID()}` : null;

  const exec = await container.exec({
    Cmd: pidFile ? ["node", "--input-type=module", "-e", sharedProcess, "run", pidFile, ...argv] : argv,
    Env: shared ? [
      ...shared.adapter.sessionEnv(sessionId, sharedState(sessionId)),
      `ANTHROPIC_CUSTOM_HEADERS=x-agent-session: ${sessionId}`,
    ] : undefined,
    AttachStdin: input !== undefined,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    User: config.sandbox.user,
    WorkingDir: config.paths.workspace,
  });

  const stream = await exec.start({ hijack: true, stdin: input !== undefined });

  const stdout = new PassThrough();
  const stderr = new PassThrough();
  docker.modem.demuxStream(stream, stdout, stderr);

  let stderrText = "";
  stderr.on("data", (chunk) => {
    stderrText += chunk.toString("utf8");
    if (stderrText.length > 64_000) stderrText = stderrText.slice(-64_000);
  });

  let buffer = "";
  stdout.setEncoding("utf8").on("data", (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) onLine?.(line);
    }
  });

  let timer;
  let timedOut = false;
  let cancellation;

  const finished = new Promise((resolve, reject) => {
    stream.on("end", resolve);
    stream.on("close", resolve);
    stream.on("error", reject);
  });

  const abort = () => {
    if (timedOut) return;
    timedOut = true;
    if (!pidFile) {
      stream.destroy();
      return;
    }
    cancellation = execCapture(sessionId, [
      "node", "--input-type=module", "-e", sharedProcess, "cancel", pidFile,
    ], { timeoutMs: 5_000 }).then(({ exitCode }) => {
      if (exitCode !== 0) throw new Error("could not stop shared agent process");
    }).catch(() => stopContainer(sessionId)).finally(() => stream.destroy());
  };
  if (timeoutMs) timer = setTimeout(abort, timeoutMs);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  else if (input !== undefined) stream.end(input);

  try {
    await finished;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", abort);
    await cancellation;
  }

  // Flush a trailing line with no newline.
  if (buffer.trim()) onLine?.(buffer.trim());

  if (timedOut) {
    const err = new Error("turn exceeded its time limit");
    err.status = 504;
    throw err;
  }

  const info = await exec.inspect();
  return { exitCode: info.ExitCode ?? 0, stderr: stderrText };
}

/** Run a command and buffer its output. For small things like `ls`. */
export async function execCapture(sessionId, argv, opts = {}) {
  const lines = [];
  const { exitCode, stderr } = await execStream(sessionId, argv, {
    ...opts,
    onLine: (l) => lines.push(l),
  });
  return { exitCode, stdout: lines, stderr };
}

/**
 * Write bytes into the workspace as a single file.
 *
 * Same ownership rule as writeSandboxFile(): without an explicit uid the file
 * lands as root, and an agent asked to *edit* an uploaded file can only do it
 * by unlinking and recreating — which works by accident, because the directory
 * is agent-owned, right up until something opens it for writing in place.
 */
export async function putFile(sessionId, relPath, buffer) {
  const abs = resolveWorkspacePath(relPath);
  const dir = path.posix.dirname(abs);
  const base = path.posix.basename(abs);

  if (base === "." || base === "/") {
    const err = new Error("path must name a file");
    err.status = 400;
    throw err;
  }

  const pack = tar.pack();
  pack.entry(
    { name: base, mode: 0o644, uid: config.sandbox.uid, gid: config.sandbox.uid, size: buffer.length },
    buffer,
  );
  pack.finalize();

  const container = await getContainer(sessionId);
  // Docker will not create intermediate directories for us.
  await execCapture(sessionId, ["mkdir", "-p", dir]);
  await container.putArchive(pack, { path: dir });
}

/** Extract a tar archive into a workspace directory. */
export async function putArchive(sessionId, relDir, tarStream) {
  const abs = resolveWorkspacePath(relDir);
  const container = await getContainer(sessionId);
  await execCapture(sessionId, ["mkdir", "-p", abs]);
  await container.putArchive(tarStream, { path: abs });
}

/** Raw tar stream of a workspace path — used directly for directory downloads. */
export async function getArchive(sessionId, relPath) {
  const abs = resolveWorkspacePath(relPath);
  const container = await getContainer(sessionId);
  try {
    return await container.getArchive({ path: abs });
  } catch (err) {
    if (err.statusCode === 404) {
      const e = new Error("path not found in workspace");
      e.status = 404;
      throw e;
    }
    throw err;
  }
}

/**
 * Read a single file out of the workspace.
 * @returns {Promise<{name:string, buffer:Buffer}|null>} null when the path is a directory
 */
export async function getFile(sessionId, relPath) {
  const archive = await getArchive(sessionId, relPath);
  const extract = tar.extract();

  return new Promise((resolve, reject) => {
    let result = null;

    extract.on("entry", (header, stream, next) => {
      if (header.type !== "file" || result) {
        stream.resume();
        stream.on("end", next);
        return;
      }
      const chunks = [];
      stream.on("data", (c) => chunks.push(c));
      stream.on("end", () => {
        result = { name: path.posix.basename(header.name), buffer: Buffer.concat(chunks) };
        next();
      });
      stream.on("error", reject);
    });

    extract.on("finish", () => resolve(result));
    extract.on("error", reject);
    archive.pipe(extract);
  });
}

/** Reconcile in-memory state with reality after an orchestrator restart. */
export async function listManagedSessions() {
  const [containers, registrations] = await Promise.all([
    docker.listContainers({ all: true, filters: JSON.stringify(naming.labelFilter) }),
    docker.listVolumes({ filters: JSON.stringify({ label: [`${registrationLabel}=true`] }) }),
  ]);
  const workers = new Map();
  for (const container of containers) {
    const agent = container.Labels?.["agent-sandbox.agent"];
    const volume = container.Labels?.[workerLabel(agent)];
    const profile = storedProfile(container.Labels);
    if (volume && profile) workers.set(workerName(agent, volume, profile), container);
  }
  const shared = (registrations.Volumes ?? []).map(({ Labels }) => {
    const agent = Labels?.["agent-sandbox.agent"] ?? "opencode";
    const volume = Labels?.["agent-sandbox.volume"];
    const profile = storedProfile(Labels);
    const worker = workers.get(workerName(agent, volume, profile));
    // The child's registration outlives its parent. Never resolve this
    // reference through a worker, workspace owner, or live session.
    const parent = Labels?.["agent-sandbox.fork-parent"];
    const beforeTurnId = Labels?.["agent-sandbox.fork-before-turn"];
    return {
      sessionId: Labels?.["agent-sandbox.session"],
      profile,
      forkedFrom: UUID_RE.test(parent) && /^[a-f0-9]{24}$/.test(beforeTurnId)
        ? { sessionId: parent, beforeTurnId } : null,
      agent,
      model: Labels?.["agent-sandbox.model"] || null,
      volume,
      running: worker?.State === "running",
      containerId: worker?.Id,
      shared: true,
    };
  }).filter(s => s.profile && UUID_RE.test(s.sessionId) && UUID_RE.test(s.volume));
  const registeredIds = new Set(shared.map(s => s.sessionId));
  const legacy = containers
    .map((c) => ({
      sessionId: c.Labels?.["agent-sandbox.session"],
      profile: storedProfile(c.Labels),
      agent: c.Labels?.["agent-sandbox.agent"] ?? config.defaultAgent,
      // No fallback: a container from before this label existed yields null,
      // and the session is reconciled as unusable rather than silently
      // reassigned to some other model.
      model: c.Labels?.["agent-sandbox.model"] || null,
      // Unlike the model, this one HAS a safe fallback: before shared
      // workspaces existed every session used its own, and that is exactly
      // what the session id names.
      volume: c.Labels?.["agent-sandbox.volume"] || c.Labels?.["agent-sandbox.session"],
      running: c.State === "running",
      containerId: c.Id,
    }))
    .filter((c) => c.profile && c.sessionId && UUID_RE.test(c.sessionId) && !registeredIds.has(c.sessionId));
  return [...shared, ...legacy];
}

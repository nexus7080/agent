/**
 * Session registry.
 *
 * A session is: a UUID, two Docker volumes that outlive its container, and at
 * most one in-flight turn.
 *
 * Three behaviours worth knowing:
 *
 *  - Mutex, held per WORKSPACE rather than per session. Two `claude` processes
 *    writing one transcript will corrupt it, and two agents writing one
 *    workspace will corrupt each other's files, so a concurrent turn gets 409
 *    rather than being queued. Queueing would hide the conflict; the client
 *    should decide what to do. For an unshared session the two are the same
 *    thing, since its workspace id is its own id.
 *
 *  - Reaping. Idle containers are stopped or removed but their volumes survive, and
 *    because CLAUDE_CONFIG_DIR lives on one of them, the next turn recreates
 *    the container and picks the conversation up with `--resume`. Sessions are
 *    therefore cheap to leave lying around.
 *
 *  - Sharing. `volumeId` names the workspace this session looks at. It
 *    defaults to the session's own id; pointing two sessions at one id is how
 *    several conversations — different agents and models included — work on
 *    one set of files with nothing copied between them. See src/volume.js.
 */

import { createHash, randomUUID } from "node:crypto";
import { config } from "./config.js";
import * as sandbox from "./sandbox.js";
import * as events from "./events.js";
import * as volumes from "./volume.js";
import { AGENT_NAMES, getAdapter } from "./agents/index.js";
import { assertModel } from "./agent.js";

/** @type {Map<string, {id:string, volumeId:string, createdAt:number, lastActive:number, busy:boolean, turns:number, containerId:string|null}>} */
const sessions = new Map();
const workers = new Map();

/**
 * Held workspace locks: volumeId -> the session running a turn in it.
 *
 * Keyed by workspace, not by session, so two sessions sharing files take turns
 * instead of racing. Separate from `busy` on the session, which stays the
 * answer to "is THIS session running something" and is what publicView,
 * anyBusy() and destroy() continue to read.
 *
 * @type {Map<string, {sessionId:string, controller:AbortController|null}>}
 */
const locks = new Map();

let reaperTimer = null;
let provisioning = 0;

function assertCapacity() {
  if (sessions.size + provisioning >= config.limits.maxSessions) {
    throw Object.assign(new Error(`session limit reached (${config.limits.maxSessions})`), { status: 429 });
  }
}

function touch(s) {
  s.lastActive = Date.now();
  if (s.worker) s.worker.lastActive = s.lastActive;
  return s;
}

function workerFor(agent, volumeId, profile, containerId = null) {
  const key = `${agent}:${volumeId}:${profile}`;
  if (!workers.has(key)) {
    workers.set(key, { key, agent, volumeId, profile, containerId, lastActive: Date.now(), users: new Set(), pending: 0 });
  }
  return workers.get(key);
}

function notFound() {
  const err = new Error("session not found");
  err.status = 404;
  return err;
}

export function get(id) {
  sandbox.assertSessionId(id);
  const s = sessions.get(id);
  if (!s || s.deleting) throw notFound();
  return s;
}

export function list() {
  return [...sessions.values()].map(publicView);
}

export function publicView(s) {
  return {
    id: s.id,
    forkedFrom: s.forkedFrom ?? null,
    agent: s.agent,
    profile: s.profile,
    // Null only for a session reconciled from a pre-model container, which
    // cannot run a turn — see runTurn().
    model: s.model ?? null,
    status: s.busy ? "busy" : "idle",
    turns: s.turns,
    createdAt: new Date(s.createdAt).toISOString(),
    lastActive: new Date(s.lastActive).toISOString(),
    containerRunning: (s.worker ? s.worker.containerId : s.containerId) !== null,
    // The agent's own conversation id. Equal to `id` for Claude Code (we
    // dictate it); discovered from turn 1's output for opencode.
    agentSessionId: s.agentSessionId,
    capabilities: {
      fork: AGENT_NAMES.includes(s.agent) && Boolean(getAdapter(s.agent).forkBefore),
      transcript: AGENT_NAMES.includes(s.agent) && Boolean(getAdapter(s.agent).readTranscript),
    },
    // Which workspace this session's files live in. Equal to `id` unless the
    // session was created against a shared one.
    volume: s.volumeId,
  };
}

export async function create(agentName = config.defaultAgent, model, volumeId = null, profile = "default") {
  assertCapacity();

  // These checks throw before anything is provisioned: an unknown agent 400s, a
  // model that agent does not serve 400s too, and a workspace that does not
  // exist 404s rather than being conjured up empty. Order matters — assertModel
  // needs a valid agent to ask.
  getAdapter(agentName);
  const image = await sandbox.resolveProfile(profile);
  await assertModel(agentName, model);
  if (volumeId) await volumes.assertExists(volumeId);

  const id = randomUUID();
  // Its own workspace unless told otherwise. Created explicitly so it carries
  // the labels GET /volumes lists it by, then left alone — Docker seeds it
  // from the image on first mount, which is what gets the ownership right.
  const workspace = volumeId ?? id;
  assertCapacity();
  provisioning++;
  try {
    await sandbox.ensureWorkspaceVolume(workspace);
    const values = { id, agent: agentName, model, volumeId: workspace, profile };
    if (getAdapter(agentName).sessionEnv) {
      return await createSharedSession(values, image);
    }
    const containerId = await sandbox.createSandbox(values, image);
    return register({ ...values, containerId });
  } finally {
    provisioning--;
  }
}

function register({ id, agent, model, profile, volumeId, containerId = null, agentSessionId, worker, forkedFrom = null }) {
  const session = {
    id,
    profile,
    forkedFrom,
    agent,
    volumeId,
    model,
    agentSessionId: agentSessionId ?? (agent === "claude" ? id : null),
    needsAgentRecovery: false,
    createdAt: Date.now(),
    lastActive: Date.now(),
    busy: false,
    turns: 0,
    containerId,
    worker,
  };
  sessions.set(id, session);
  return session;
}

async function createSharedSession(values, image, prepare) {
  const { id, agent, volumeId } = values;
  const worker = workerFor(agent, volumeId, values.profile);
  worker.pending++;
  sandbox.bindSharedSession(id, volumeId, getAdapter(worker.agent), worker.profile);
  try {
    await startWorker({ ...values, worker }, image);
    const agentSessionId = prepare ? await prepare() : undefined;
    await sandbox.registerSharedSession(values);
    worker.users.add(id);
    return register({ ...values, agentSessionId, worker });
  } catch (error) {
    await sandbox.removeSharedState(id).catch(cleanupError => {
      console.error(`[opencode] cleanup failed for ${id}: ${cleanupError.message}`);
    });
    sandbox.unbindSharedSession(id);
    throw error;
  } finally {
    worker.pending--;
    await removeUnusedWorker(worker).catch(error => {
      console.error(`[opencode] worker cleanup failed: ${error.message}`);
    });
  }
}

async function removeUnusedWorker(worker) {
  if (worker.users.size || worker.pending) return;
  if (!worker.removing) {
    worker.removing = sandbox.destroySharedWorker(worker.agent, worker.volumeId, worker.profile).finally(() => { worker.removing = null; });
  }
  await worker.removing;
  if (!worker.users.size && !worker.pending) workers.delete(worker.key);
}

async function startWorker(s, selectedImage) {
  const { worker, id } = s;
  await worker.removing;
  if (!worker.starting) {
    worker.starting = (async () => {
      await worker.reaping;
      const state = await sandbox.containerState(id);
      if (state.exists && state.running) worker.containerId = state.id;
      else {
        const image = selectedImage ?? await sandbox.resolveProfile(s.profile, { existing: true });
        if (state.exists) await sandbox.reapContainer(id);
        worker.containerId = await sandbox.createSandbox(s, image);
      }
    })().finally(() => { worker.starting = null; });
  }
  await worker.starting;
  return touch(s);
}

async function migrateOpenCode(s) {
  const { id, volumeId } = s;
  const worker = workerFor(s.agent, volumeId, s.profile);
  worker.pending++;
  sandbox.bindSharedSession(id, volumeId, getAdapter(worker.agent), worker.profile);
  try {
    await s.reaping;
    await startWorker({ ...s, worker });
    await sandbox.migrateOpenCodeState(id);
    await sandbox.registerSharedSession(s);
    worker.users.add(id);
    s.worker = worker;
    await sandbox.destroySandbox(id).catch(error => {
      console.error(`[opencode] legacy sandbox cleanup failed for ${id}: ${error.message}`);
    });
    return s;
  } catch (error) {
    await sandbox.removeSharedState(id).catch(cleanupError => {
      console.error(`[opencode] migration cleanup failed for ${id}: ${cleanupError.message}`);
    });
    sandbox.unbindSharedSession(id);
    throw error;
  } finally {
    worker.pending--;
    await removeUnusedWorker(worker).catch(error => {
      console.error(`[opencode] worker cleanup failed: ${error.message}`);
    });
  }
}

/**
 * Guarantee the session's container exists and is running, recreating it if the
 * reaper took it. Callers get a session whose container is ready to exec into.
 */
export async function ensureRunning(id) {
  const s = get(id);
  if (s.worker) return startWorker(s);
  if (!s.starting) {
    const start = s.agent === "opencode" ? migrateOpenCode : startSandbox;
    s.starting = start(s).finally(() => { s.starting = null; });
  }
  return s.starting;
}

async function startSandbox(s) {
  const { id } = s;
  await s.reaping;
  const state = await sandbox.containerState(id);

  if (state.exists && state.running) {
    s.containerId = state.id;
    return touch(s);
  }

  // Exists but stopped, or gone entirely: rebuild from the volumes. The agent's
  // state directory lives on one, its files on the other, so both the
  // conversation and the workspace survive.
  //
  // Every field the labels carry has to be passed back in. A recreated
  // container that forgot its workspace would silently rebind to an empty
  // volume of its own, and one that forgot its model would come back
  // unrunnable after the next restart.
  const image = await sandbox.resolveProfile(s.profile, { existing: true });
  if (state.exists) await sandbox.reapContainer(id);
  s.containerId = await sandbox.createSandbox(s, image);
  return touch(s);
}

/** Record the agent's own session id once it reports one (opencode). */
export async function setAgentSessionId(id, agentSessionId) {
  const s = sessions.get(id);
  if (!s || !agentSessionId || s.agentSessionId) return;
  await getAdapter(s.agent).rememberSessionId?.(id, agentSessionId);
  s.agentSessionId = agentSessionId;
  s.needsAgentRecovery = false;
}

export async function recoverAgentSession(s) {
  if (!s.needsAgentRecovery) return;
  const adapter = getAdapter(s.agent);
  const agentSessionId = await adapter.recoverSessionId(s.id);
  if (agentSessionId) await setAgentSessionId(s.id, agentSessionId);
  s.needsAgentRecovery = false;
}

function historyAdapter(s) {
  const adapter = getAdapter(s.agent);
  if (!adapter.readHistory || !adapter.forkBefore) {
    throw Object.assign(new Error(`session history and forks are unavailable for ${s.agent}`), { status: 501 });
  }
  return adapter;
}

function publicTurnId(id, nativeId) {
  return createHash("sha256").update(id).update(":").update(nativeId).digest("hex").slice(0, 24);
}

function publicTurns(id, turns) {
  return turns.map(({ nativeId, prompt, createdAt, status, events }) => ({
    id: publicTurnId(id, nativeId), prompt, createdAt, status, ...(events && { events }),
  }));
}

export async function listTurns(id, { includeEvents = false } = {}) {
  const session = get(id);
  if (includeEvents) {
    const adapter = getAdapter(session.agent);
    if (!adapter.readTranscript) {
      throw Object.assign(new Error("persisted transcript unavailable for this agent"), { status: 501 });
    }
    // Snapshot only. Never take the turn lock, touch the idle timer or
    // trigger recovery (which can write the agent session marker).
    if (!session.agentSessionId && !session.needsAgentRecovery) return [];
    const { turns } = await adapter.readTranscript(id, session.agentSessionId);
    return publicTurns(id, turns);
  }
  const adapter = historyAdapter(session);
  return withLock(id, async (s) => {
    if (!s.agentSessionId && !s.needsAgentRecovery) return [];
    await ensureRunning(id);
    await recoverAgentSession(s);
    const { turns } = await adapter.readHistory(id, s.agentSessionId);
    return publicTurns(id, turns);
  });
}

export async function forkBefore(id, beforeTurnId) {
  const session = get(id);
  const adapter = historyAdapter(session);
  if (!session.model) {
    throw Object.assign(new Error("session has no model recorded"), { status: 409 });
  }
  return withLock(id, async (source) => {
    await ensureRunning(id);
    await recoverAgentSession(source);
    const { turns, snapshot } = await adapter.readHistory(id, source.agentSessionId);
    const turn = turns.find(({ nativeId }) => publicTurnId(id, nativeId) === beforeTurnId);
    if (!turn) throw Object.assign(new Error("turn not found in session"), { status: 404 });

    assertCapacity();
    provisioning++;
    const childId = randomUUID();
    const { agent, model, volumeId, profile } = source;
    try {
      const child = {
        id: childId, agent, model, volumeId, profile,
        forkedFrom: { sessionId: source.id, beforeTurnId },
      };
      const image = await sandbox.resolveProfile(profile, { existing: true });
      return await createSharedSession(child, image, () => adapter.forkBefore(childId, {
        sourceId: id, agentSessionId: source.agentSessionId, ...turn, snapshot,
      }));
    } finally {
      provisioning--;
    }
  });
}

/**
 * Which OTHER session is running a turn in this session's workspace, if any.
 *
 * Null when the workspace is free, and null when this very session holds it —
 * "you are busy" and "someone else has your files" are different answers and
 * `busy` already gives the first. Callers use this to refuse before opening a
 * stream, so the client gets a status code instead of an error event.
 */
export function lockHolder(s) {
  const held = locks.get(s.volumeId);
  return held && held.sessionId !== s.id ? held.sessionId : null;
}

/**
 * The 409 for "something is already running here", worded for whichever of the
 * two cases applies. Built here rather than at the route so the pre-stream
 * check and the lock itself cannot describe the same conflict differently.
 */
export function turnConflict(s) {
  const holder = lockHolder(s);
  const err = new Error(
    holder
      ? `workspace is busy with a turn in session ${holder}`
      : "session is busy with another turn",
  );
  err.status = 409;
  return err;
}

/**
 * Run `fn` holding the workspace's exclusive lock.
 * Throws 409 rather than queueing if a turn is already in flight in it.
 *
 * `controller` is the AbortController for the in-flight turn, if any. Storing
 * it lets `destroy(..., { force: true })` cut a busy turn loose before tearing
 * down the session.
 */
export async function withLock(id, fn, { controller } = {}) {
  const s = get(id);
  if (s.busy || locks.has(s.volumeId)) throw turnConflict(s);

  locks.set(s.volumeId, { sessionId: id, controller: controller ?? null });
  s.busy = true;
  s.abortTurn = controller ? () => controller.abort() : null;
  let unlock;
  s.unlocked = new Promise(resolve => { unlock = resolve; });
  touch(s);
  try {
    return await fn(s);
  } finally {
    locks.delete(s.volumeId);
    s.busy = false;
    s.abortTurn = null;
    s.unlocked = null;
    touch(s);
    unlock();
  }
}

/**
 * Remove the session: container, volumes it owns, registry entry, proxy quota.
 *
 * A busy session is refused with 409 unless `force` is set, in which case the
 * in-flight turn is aborted first and the removal proceeds. The aborted turn
 * resolves as a clean error event on its SSE stream, then the container removal
 * kills whatever it left running. Only this session's OWN turn is ever aborted:
 * a sibling holding the workspace lock leaves `busy` false here, so a force
 * delete cannot reach into another session's turn.
 *
 * The workspace goes only if this session owns it AND nobody else is looking at
 * it. Deleting one conversation must never destroy the files another is working
 * in — so a workspace with sharers is left behind even by the session that
 * created it, outliving its creator as a standalone one. DELETE /volumes/:id is
 * where a workspace is disposed of on purpose.
 */
export async function destroy(id, { force = false } = {}) {
  const s = get(id);
  if (s.busy) {
    if (!force || !s.abortTurn) {
      const err = new Error(s.abortTurn
        ? "cannot delete a session with a turn in flight"
        : "cannot delete a session while reading or forking its history");
      err.status = 409;
      throw err;
    }
  }
  s.deleting = true;
  try {
    if (s.busy) {
      s.abortTurn?.();
      if (s.worker || s.agent === "opencode") await s.unlocked;
    }
    await s.reaping;
    await s.starting?.catch(() => {});
    const sharedWithOthers = [...sessions.values()].some((o) => o.id !== id && o.volumeId === s.volumeId);
    const ownsWorkspace = s.volumeId === s.id && !sharedWithOthers && ![...workers.values()].some(worker => worker.volumeId === s.volumeId && worker.pending);
    if (s.worker) {
      const { worker } = s;
      if (worker.users.size > 1 || worker.pending) {
        try {
          await startWorker(s);
          await sandbox.removeSharedState(id);
        } catch (error) {
          if (error.status !== 503 || s.profile === "default") throw error;
          await sandbox.removeOfflineState(id);
        }
      }
      await sandbox.removeSharedRegistration(id, s.agent);
      worker.users.delete(id);
      await removeUnusedWorker(worker);
      sandbox.unbindSharedSession(id);
      if (ownsWorkspace) await sandbox.removeWorkspaceVolume(s.volumeId);
    } else {
      await sandbox.destroySandbox(id, { workspaceVolumeId: ownsWorkspace ? s.volumeId : null });
    }
    sessions.delete(id);
    events.drop(id);
  } finally {
    s.deleting = false;
  }
  await releaseProxyQuota(id);
}

/** Tell auth-proxy to drop this session's request counter. Best-effort. */
async function releaseProxyQuota(id) {
  try {
    await fetch(`${config.authProxyUrl}/_admin/sessions/${id}`, { method: "DELETE" });
  } catch {
    /* the counter expiring late is harmless */
  }
}

/**
 * Rebuild the registry from Docker labels after a restart.
 * Cheaper and less to go wrong than persisting state to a database.
 */
export async function reconcile() {
  const found = await sandbox.listManagedSessions();
  for (const { sessionId, agent, model, volume, running, containerId, shared, profile, forkedFrom = null } of found) {
    if (sessions.has(sessionId)) continue;
    const worker = shared ? workerFor(agent, volume, profile, running ? containerId : null) : undefined;
    if (worker) {
      worker.users.add(sessionId);
      sandbox.bindSharedSession(sessionId, volume, getAdapter(agent), profile);
    }
    sessions.set(sessionId, {
      id: sessionId,
      profile,
      forkedFrom,
      agent,
      // Recovered from the container label, which is the only record that a
      // session was pointed at someone else's workspace. Falls back to its own
      // id — the unshared case, and what a label-less container meant.
      volumeId: volume ?? sessionId,
      // Recovered from the container label. Null for containers created before
      // that label existed; those sessions list and delete normally but refuse
      // turns, since no default exists to run them under.
      model,
      agentSessionId: agent === "claude" ? sessionId : null,
      needsAgentRecovery: AGENT_NAMES.includes(agent) && Boolean(getAdapter(agent).recoverSessionId),
      createdAt: Date.now(),
      lastActive: Date.now(),
      busy: false,
      turns: 0,
      containerId: running ? containerId : null,
      worker,
    });
  }
  return found.length;
}

export function startReaper() {
  if (reaperTimer) return;
  reaperTimer = setInterval(async () => {
    const cutoff = Date.now() - config.limits.idleTimeoutMs;
    for (const s of sessions.values()) {
      if (s.worker) continue;
      if (s.deleting || s.busy || s.starting || s.reaping || s.lastActive > cutoff || s.containerId === null) continue;
      try {
        // A stopped profiled or recoverable container retains its registration labels so
        // history and branches can still be located after an app restart.
        s.reaping = s.profile !== "default" || (AGENT_NAMES.includes(s.agent) && getAdapter(s.agent).recoverSessionId)
          ? sandbox.stopContainer(s.id)
          : sandbox.reapContainer(s.id);
        await s.reaping;
        s.containerId = null;
        console.log(`[reaper] stopped idle sandbox for session ${s.id} (volume kept)`);
      } catch (err) {
        console.error(`[reaper] failed to reap ${s.id}: ${err.message}`);
      } finally {
        s.reaping = null;
      }
    }
    for (const worker of workers.values()) {
      const { volumeId } = worker;
      if (worker.pending || worker.starting || worker.reaping || worker.removing ||
          locks.has(volumeId) || worker.lastActive > cutoff || !worker.containerId) continue;
      const id = worker.users.values().next().value;
      if (!id) continue;
      try {
        worker.reaping = sandbox.stopContainer(id);
        await worker.reaping;
        worker.containerId = null;
      } catch (error) {
        console.error(`[reaper] failed to stop shared workspace ${volumeId}: ${error.message}`);
      } finally {
        worker.reaping = null;
      }
    }
  }, config.limits.reaperIntervalMs);
  reaperTimer.unref?.();
}

export function stopReaper() {
  if (reaperTimer) clearInterval(reaperTimer);
  reaperTimer = null;
}

export function anyBusy() {
  return [...sessions.values()].some((s) => s.busy);
}

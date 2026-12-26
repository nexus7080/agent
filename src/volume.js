/**
 * Workspace volumes — the unit two sessions can share.
 *
 * Docker labels identify managed volumes. Session views identify primary and
 * secondary references, including those without a running container. Pending
 * reservations cover the gap between validation and registration.
 *
 * TWO KINDS, one lifecycle rule:
 *
 *   session-owned   volume id == session id, created implicitly with the
 *                   session, deleted with it. This is every session that never
 *                   asked to share anything.
 *   standalone      created by POST /volumes with an id of its own. Outlives
 *                   every session that ever pointed at it, and goes away only
 *                   when DELETE /volumes/:id says so.
 *
 * The asymmetry is deliberate. Deleting a session must never destroy files
 * another session is working in, and "the last session left, so the files are
 * gone" is a much worse surprise than an empty volume nobody cleaned up.
 */

import { randomUUID } from "node:crypto";
import * as sandbox from "./sandbox.js";

/** Ids of the sessions currently pointing at this volume. */
export function referencingSessions(volumeId, sessionViews) {
  return sessionViews.filter((s) => s.volume === volumeId || s.mounts?.some(m => m.volume === volumeId)).map((s) => s.id);
}

/**
 * Is this volume owned by a session, rather than standing on its own?
 *
 * The id alone answers it: a session-owned volume is named after its session,
 * so the question is whether a session with that exact id exists.
 */
export function isSessionOwned(volumeId, sessionViews) {
  return sessionViews.some((s) => s.id === volumeId);
}

export function publicView(volume, sessionViews) {
  const sessions = referencingSessions(volume.id, sessionViews);
  return {
    id: volume.id,
    sessions,
    // A standalone volume with no sessions is idle, not broken — it is how you
    // park a workspace between conversations.
    standalone: !isSessionOwned(volume.id, sessionViews),
    createdAt: volume.createdAt,
  };
}

/** Create an empty standalone workspace, ready for sessions to be pointed at it. */
export async function create() {
  const id = randomUUID();
  await sandbox.ensureWorkspaceVolume(id);
  return { id, sessions: [], standalone: true, createdAt: new Date().toISOString() };
}

export async function list(sessionViews) {
  const volumes = await sandbox.listManagedVolumes();
  return volumes.map((v) => publicView(v, sessionViews));
}

// A volume can have several pending session creations or one deletion.
const pending = new Map();
const deleting = new Set();

export function reserved(id) {
  return pending.has(id);
}

export async function reserve(ids) {
  for (const id of ids) {
    sandbox.assertVolumeId(id);
    if (deleting.has(id)) throw Object.assign(new Error("volume is being removed"), { status: 409 });
  }
  for (const id of ids) pending.set(id, (pending.get(id) ?? 0) + 1);
  const release = () => {
    for (const id of ids) {
      if (pending.get(id) === 1) pending.delete(id);
      else pending.set(id, pending.get(id) - 1);
    }
  };
  try {
    if (ids.length) await assertExist(ids);
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

export async function assertExist(ids) {
  const volumes = await sandbox.listManagedVolumes();
  for (const id of ids) {
    if (!volumes.some(v => v.id === id)) {
      throw Object.assign(new Error(`unknown volume '${id}'; GET /volumes lists them`), { status: 404 });
    }
  }
}

// Reserve deletion before the first await so creation cannot race it.
export async function removing(id, fn) {
  if (reserved(id) || deleting.has(id)) throw Object.assign(new Error("volume is in use"), { status: 409 });
  deleting.add(id);
  try { return await fn(); } finally { deleting.delete(id); }
}

export async function remove(volumeId, sessionViews) {
  sandbox.assertVolumeId(volumeId);
  const referencing = referencingSessions(volumeId, sessionViews);
  if (referencing.length > 0) {
    throw Object.assign(new Error(
      `volume is in use by ${referencing.length} session(s): ${referencing.join(", ")}; delete them first`,
    ), { status: 409 });
  }
  await removing(volumeId, async () => {
    await assertExist([volumeId]);
    await sandbox.removeWorkspaceVolume(volumeId);
  });
}

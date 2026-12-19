/**
 * Workspace volumes — the unit two sessions can share.
 *
 * A volume is just a Docker named volume holding /work/workspace, so this
 * module keeps no state of its own: it lists from Docker labels and answers
 * questions about them by cross-referencing the session registry, in the same
 * spirit as session.reconcile(). Sessions are passed IN rather than imported,
 * which keeps this module free of a cycle with session.js and makes the
 * reference rules testable without Docker.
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
  return sessionViews.filter((s) => s.volume === volumeId).map((s) => s.id);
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

/**
 * Reject a volume id no session can be created against.
 *
 * Strict for the same reason assertModel() is: without this, a typo'd id would
 * quietly create a NEW empty volume and the client would believe it was
 * sharing files with a session that cannot see any of them.
 */
export async function assertExists(volumeId) {
  sandbox.assertVolumeId(volumeId);
  const volumes = await sandbox.listManagedVolumes();
  if (!volumes.some((v) => v.id === volumeId)) {
    const err = new Error(`unknown volume '${volumeId}'; GET /volumes lists them`);
    err.status = 404;
    throw err;
  }
}

/**
 * Delete a workspace and everything in it.
 *
 * Refused while any session references it — including a session whose
 * container the reaper has already stopped, which is precisely the case
 * Docker's own in-use check would miss.
 */
export async function remove(volumeId, sessionViews) {
  await assertExists(volumeId);

  const referencing = referencingSessions(volumeId, sessionViews);
  if (referencing.length > 0) {
    const err = new Error(
      `volume is in use by ${referencing.length} session(s): ${referencing.join(", ")}; delete them first`,
    );
    err.status = 409;
    throw err;
  }

  await sandbox.removeWorkspaceVolume(volumeId);
}

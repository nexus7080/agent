/**
 * Shared workspaces: the mount layout and the reference rules.
 *
 * No Docker. The two things worth testing without it are the pure ones, and
 * they are pure precisely because they are the parts that go silently wrong:
 * a bind list in the wrong shape shares the wrong directory, and a reference
 * rule that miscounts deletes files somebody is still using.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { volumeBinds } from "../src/sandbox.js";
import { referencingSessions, isSessionOwned, publicView } from "../src/volume.js";
import { config, naming } from "../src/config.js";

const SESSION = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const SHARED = "33333333-3333-4333-8333-333333333333";

// ---------------------------------------------------------------------------
// Mount layout
// ---------------------------------------------------------------------------

test("an unshared session mounts its own workspace, one volume per mount point", () => {
  const binds = volumeBinds(SESSION, SESSION);
  assert.deepEqual(binds, [
    `sess-${SESSION}:/work`,
    `ws-${SESSION}:/work/workspace`,
  ]);
});

test("sharing swaps ONLY the workspace volume — state stays per session", () => {
  const a = volumeBinds(SESSION, SHARED);
  const b = volumeBinds(OTHER, SHARED);

  const stateOf = (binds) => binds.find((x) => x.endsWith(`:${config.paths.volumeMount}`));
  const workspaceOf = (binds) => binds.find((x) => x.endsWith(`:${config.paths.workspace}`));

  assert.equal(workspaceOf(a), workspaceOf(b), "both sessions must see the same workspace volume");
  assert.notEqual(
    stateOf(a),
    stateOf(b),
    "state volumes must stay distinct — a shared CODEX_HOME rewrites one session's proxy URL with the other's",
  );
});

test("the workspace mount is nested inside the state mount, not beside it", () => {
  // If this ever stops holding, the workspace volume stops shadowing the
  // state volume's own workspace directory and sharing silently does nothing.
  assert.ok(
    config.paths.workspace.startsWith(`${config.paths.volumeMount}/`),
    "workspace must be a path under the state mount for the overlay to work",
  );
});

test("volume names cannot collide across the two roles", () => {
  assert.notEqual(naming.volume(SESSION), naming.workspaceVolume(SESSION));
});

// ---------------------------------------------------------------------------
// Reference rules
// ---------------------------------------------------------------------------

const view = (id, volume) => ({ id, volume });

test("referencingSessions finds every session pointed at a workspace", () => {
  const sessions = [view(SESSION, SHARED), view(OTHER, SHARED), view("x", "x")];
  assert.deepEqual(referencingSessions(SHARED, sessions), [SESSION, OTHER]);
});

test("a session's own workspace is session-owned; a standalone one is not", () => {
  const sessions = [view(SESSION, SESSION), view(OTHER, SHARED)];
  assert.equal(isSessionOwned(SESSION, sessions), true);
  assert.equal(isSessionOwned(SHARED, sessions), false, "no session has the shared volume's id");
});

test("a standalone workspace with no sessions is idle, not unreferenced garbage", () => {
  // The distinction the delete rule turns on: this is a parked workspace, and
  // it must survive every session that ever used it.
  const v = publicView({ id: SHARED, createdAt: "2026-01-01T00:00:00Z" }, []);
  assert.deepEqual(v.sessions, []);
  assert.equal(v.standalone, true);
});

test("the creator's workspace stops being session-owned once its creator is gone", () => {
  // What makes it safe for destroy() to leave a referenced workspace behind:
  // with the creating session deleted, nothing has that id any more, so the
  // volume simply lists as standalone rather than as a dangling owned one.
  const survivors = [view(OTHER, SESSION)];
  assert.equal(isSessionOwned(SESSION, survivors), false);
  assert.deepEqual(referencingSessions(SESSION, survivors), [OTHER]);
  assert.equal(publicView({ id: SESSION, createdAt: null }, survivors).standalone, true);
});

test("a reaped session still counts as a reference", () => {
  // The whole reason the refcount is ours and not Docker's: the reaper removes
  // idle containers, so Docker sees no container using this volume at all.
  const sessions = [{ id: SESSION, volume: SHARED, containerRunning: false }];
  assert.deepEqual(referencingSessions(SHARED, sessions), [SESSION]);
});

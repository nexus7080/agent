import { createHash } from "node:crypto";
import { config } from "./config.js";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validName = name => typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(name);
const label = "agent-sandbox.mounts";
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

export function normalizeMounts(input = [], primary) {
  if (!Array.isArray(input) || input.length > 16) fail("mounts must be an array of at most 16 entries");
  const volumes = new Set([primary]);
  const paths = new Set();
  return input.map(entry => {
    if (!entry || typeof entry !== "object" || Object.keys(entry).some(k => !["volume", "path", "readOnly", "lock"].includes(k))) {
      fail("invalid mount fields");
    }
    const { volume, path, readOnly = true, lock = true } = entry;
    if (typeof volume !== "string" || !UUID_RE.test(volume)) fail("invalid mount volume id");
    if (!validName(path)) fail("invalid mount path");
    if (typeof readOnly !== "boolean" || typeof lock !== "boolean") fail("readOnly and lock must be booleans");
    if (volumes.has(volume) || paths.has(path)) fail("duplicate mount volume or path");
    volumes.add(volume);
    paths.add(path);
    return { volume, path, readOnly, lock };
  }).sort((a, b) => a.path < b.path ? -1 : 1);
}

export function mountLabels(mounts) {
  return mounts.length ? { [label]: JSON.stringify(mounts) } : {};
}

export function storedMounts(labels) {
  if (labels?.[label] === undefined) return [];
  try {
    return normalizeMounts(JSON.parse(labels[label]), labels["agent-sandbox.volume"]);
  } catch {
    // Never attach malformed registrations to a worker without mounts.
    return null;
  }
}

// The dot separates this suffix from profile names, which cannot contain it.
// Locks are per session. Only physical mount options affect worker identity.
export function mountKey(mounts) {
  if (!mounts.length) return "";
  const layout = mounts.map(({ volume, path, readOnly }) => [volume, path, readOnly]);
  return ".m-" + createHash("sha256").update(JSON.stringify(layout)).digest("hex");
}

export const mountRoot = name => config.paths.volumeMount + "/mounts/" + name;

export function fileTarget(session, name, write) {
  if (name === undefined) return { root: config.paths.workspace, volume: session.volumeId, lock: true };
  if (!validName(name)) fail("invalid mount parameter");
  const mount = session.mounts.find(m => m.path === name);
  if (!mount) fail("unknown mount", 404);
  if (write && mount.readOnly) fail("mount is read-only", 403);
  return { ...mount, root: mountRoot(name) };
}

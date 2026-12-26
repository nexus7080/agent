// Acquire a whole request synchronously or leave every volume untouched.
// Each operation has its own token, even simultaneous reads by one session.
const held = new Map();

export function turnAccess(session) {
  return [
    { volume: session.volumeId, readOnly: false },
    ...session.mounts.filter(m => m.lock),
  ];
}

export function conflict(access) {
  for (const { volume, readOnly } of access) {
    for (const owner of held.get(volume) ?? []) {
      if (!readOnly || !owner.readOnly) return owner;
    }
  }
  return null;
}

export function acquire(sessionId, access, file = false) {
  const owner = conflict(access);
  if (owner) throw busyError(owner);
  const tokens = access.map(({ volume, readOnly }) => {
    const token = { sessionId, readOnly, file, volume };
    if (!held.has(volume)) held.set(volume, new Set());
    held.get(volume).add(token);
    return token;
  });
  return () => {
    for (const token of tokens) {
      const owners = held.get(token.volume);
      owners.delete(token);
      if (!owners.size) held.delete(token.volume);
    }
  };
}

export function busyError(owner) {
  const message = owner
    ? `workspace is busy with a ${owner.file ? "file operation" : "turn"} in session ${owner.sessionId}`
    : "session is busy with another turn";
  return Object.assign(new Error(message), { status: 409 });
}

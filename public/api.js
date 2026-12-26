/**
 * Browser HTTP client for the orchestrator, mirroring cli/api.js.
 *
 * Same origin only. The page is served by the orchestrator itself, so there is
 * no server field to configure and the CSP on /ui pins connect-src to 'self' —
 * pointing a browser at a remote deployment is what the CLI is for.
 *
 * WHY NOT EventSource. Both streaming routes are unreachable from it: auth here
 * is an Authorization header and EventSource cannot set one, and POST /messages
 * is a POST. So SSE is consumed with fetch + a stream reader, exactly as the
 * CLI does it.
 */

import { parseFrame } from "./sse.js";

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createClient(getToken) {
  /** Auth is a bearer header and never a cookie — see the CORS note in src/server.js. */
  function authHeaders() {
    const token = getToken();
    return token ? { authorization: `Bearer ${token}` } : {};
  }

  async function request(method, url, { body, headers = {}, signal } = {}) {
    const res = await fetch(url, {
      method,
      headers: { ...authHeaders(), ...headers },
      body,
      signal,
    });
    if (!res.ok) throw await apiError(method, url, res);
    return res;
  }

  /** Prefer the server's own words: every route answers `{error}` on failure. */
  async function apiError(method, url, res) {
    let message = `${method} ${url} -> ${res.status}`;
    try {
      const body = await res.json();
      if (body?.error) message = body.error;
    } catch {
      /* body was not JSON */
    }
    return new ApiError(res.status, message);
  }

  const json = async (method, url, body) => {
    const res = await request(method, url, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: body === undefined ? {} : { "content-type": "application/json" },
    });
    return res.status === 204 ? null : res.json();
  };

  return {
    getAgents: () => json("GET", "/agents"),

    listSessions: async () => (await json("GET", "/sessions")).sessions,
    getTranscript: async (id, signal) => {
      const res = await request("GET", `/sessions/${encodeURIComponent(id)}/turns?include=events`, { signal });
      return (await res.json()).turns;
    },
    getSession: (id) => json("GET", `/sessions/${encodeURIComponent(id)}`),
    /** `volume` points the new session at an existing workspace instead of its own. */
    createSession: (agent, model, volume, profile, mounts) =>
      json("POST", "/sessions", { agent, model, volume: volume || undefined, profile, mounts }),
    deleteSession: (id, { force = false } = {}) =>
      json("DELETE", `/sessions/${encodeURIComponent(id)}${force ? "?force=1" : ""}`),

    listProfiles: async () => (await json("GET", "/profiles")).profiles,
    listVolumes: async () => (await json("GET", "/volumes")).volumes,
    createVolume: () => json("POST", "/volumes"),
    deleteVolume: (id) => json("DELETE", `/volumes/${encodeURIComponent(id)}`),

    ls: (id, path = ".") =>
      json("GET", `/sessions/${encodeURIComponent(id)}/ls?path=${encodeURIComponent(path)}`),

    /**
     * A file's bytes, as a Blob.
     *
     * Fetched rather than linked because a plain <a href> carries no
     * Authorization header and would 401. The caller turns this into a download.
     */
    getFile: async (id, path) => {
      const res = await request(
        "GET",
        `/sessions/${encodeURIComponent(id)}/files?path=${encodeURIComponent(path)}`,
      );
      return res.blob();
    },

    putFile: async (id, path, file) => {
      await request("PUT", `/sessions/${encodeURIComponent(id)}/files?path=${encodeURIComponent(path)}`, {
        body: file,
        // express.raw({type:"*/*"}) parses nothing without a content-type, and
        // the PUT would "succeed" with an empty body — see cli/api.js.
        headers: { "content-type": "application/octet-stream" },
      });
    },

    /**
     * Start a turn.
     *
     * Deliberately renders nothing. POST /messages and GET /events publish from
     * one bus (src/server.js), so a client subscribed to both would see every
     * event twice — this UI renders from the tail alone and uses this call only
     * for its status code and for the two things only the originating request
     * can do: hold the turn alive, and abort it.
     *
     * The body is drained and discarded rather than cancelled. Cancelling would
     * close the request, which the server reads as the client hanging up and
     * kills the very turn we just started.
     */
    startTurn: async (id, prompt, { signal } = {}) => {
      const res = await fetch(`/sessions/${encodeURIComponent(id)}/messages`, {
        method: "POST",
        headers: { ...authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({ prompt }),
        signal,
      });
      // A 409 (busy) or 400 arrives as clean JSON here, before any stream
      // opens, which is what lets the UI show a status rather than guess at a
      // half-open stream.
      if (!res.ok) throw await apiError("POST", "/messages", res);

      const reader = res.body.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) return;
      }
    },

    /**
     * Follow a session: replay the current or most recent turn, then stream live.
     *
     * Starts nothing, holds no lock, and never wakes a reaped container, so it
     * is safe to open on selection — including for a turn the CLI started.
     */
    tailEvents: async (id, { onEvent, signal }) => {
      const res = await fetch(`/sessions/${encodeURIComponent(id)}/events`, {
        headers: authHeaders(),
        signal,
      });
      if (!res.ok) throw await apiError("GET", "/events", res);
      await consumeSSE(res.body, onEvent);
    },
  };
}

/** Drain an SSE body, splitting on blank lines and handing each frame to `onEvent`. */
async function consumeSSE(body, onEvent) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buffer.indexOf("\n\n")) !== -1) {
      for (const event of parseFrame(buffer.slice(0, sep))) onEvent(event);
      buffer = buffer.slice(sep + 2);
    }
  }
  if (buffer.trim()) {
    for (const event of parseFrame(buffer)) onEvent(event);
  }
}

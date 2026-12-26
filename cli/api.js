/**
 * Thin HTTP client for the orchestrator's REST surface.
 *
 * Only the endpoints the deployed server actually has are used. Sync pull is
 * therefore archive-diff based (GET files?tar=1 for the whole workspace), not
 * delta-based: a manifest endpoint does not exist on the deployed server, and
 * a whole-workspace tar is correct everywhere it does not.
 */

import { Readable } from "node:stream";
import { parseFrame } from "./sse.js";

export class ApiError extends Error {
  constructor(status, message, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export function createClient({ server, token }) {
  const base = String(server).replace(/\/+$/, "");
  const headers = {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };

  async function request(method, url, { body, headers: extra = {}, duplex } = {}) {
    const allHeaders = { ...headers, ...extra };
    // Two upload footguns the deployed server exposes:
    //  - no content-type header means express.raw({type:"*/*"}) never parses
    //    the body, so the PUT "succeeds" (204) with nothing extracted;
    //  - undici does not always set content-length for Buffer bodies, and the
    //    proxy can read a chunked body as empty.
    if (Buffer.isBuffer(body)) {
      if (!("content-type" in allHeaders)) allHeaders["content-type"] = "application/octet-stream";
      if (!("content-length" in allHeaders)) allHeaders["content-length"] = String(body.length);
    }
    const res = await fetch(`${base}${url}`, {
      method,
      headers: allHeaders,
      body,
      duplex,
    });
    if (res.status < 200 || res.status >= 300) {
      let detail = "";
      try {
        detail = JSON.stringify(await res.json());
      } catch {
        /* body was not JSON */
      }
      throw new ApiError(res.status, `${method} ${url} -> ${res.status}${detail ? ` ${detail}` : ""}`, detail);
    }
    return res;
  }

  return {
    getAgents: async () => {
      const res = await request("GET", "/agents");
      return res.json();
    },

    /** `volume` points the new session at an existing workspace instead of its own. */
    createSession: async (agent, model, volume = null, profile, mounts) => {
      const res = await request("POST", "/sessions", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent, model, volume: volume || undefined, profile, mounts }),
      });
      return res.json();
    },

    listProfiles: async () => {
      const res = await request("GET", "/profiles");
      return (await res.json()).profiles;
    },

    listVolumes: async () => {
      const res = await request("GET", "/volumes");
      return (await res.json()).volumes;
    },

    createVolume: async () => {
      const res = await request("POST", "/volumes");
      return res.json();
    },

    deleteVolume: async (id) => {
      await request("DELETE", `/volumes/${encodeURIComponent(id)}`);
    },

    getSession: async (id) => {
      const res = await request("GET", `/sessions/${encodeURIComponent(id)}`);
      return res.json();
    },

    listTurns: async (id) => {
      const res = await request("GET", `/sessions/${encodeURIComponent(id)}/turns`);
      return (await res.json()).turns;
    },

    forkSession: async (id, beforeTurnId) => {
      const res = await request("POST", `/sessions/${encodeURIComponent(id)}/forks`, {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ beforeTurnId }),
      });
      return res.json();
    },

    listSessions: async () => {
      const res = await request("GET", "/sessions");
      return (await res.json()).sessions;
    },

    deleteSession: async (id, { force = false } = {}) => {
      await request("DELETE", `/sessions/${encodeURIComponent(id)}${force ? "?force=1" : ""}`);
    },

    /** Write a single file into the workspace. */
    putFile: async (id, rel, buffer) => {
      await request("PUT", `/sessions/${encodeURIComponent(id)}/files?path=${encodeURIComponent(rel)}`, {
        body: buffer,
      });
    },

    /** Upload a tar archive, extracted at `rel`. */
    putTar: async (id, rel, buffer) => {
      await request("PUT", `/sessions/${encodeURIComponent(id)}/files?path=${encodeURIComponent(rel)}&tar=1`, {
        body: buffer,
      });
    },

    /** Download a single file's bytes. */
    getFile: async (id, rel) => {
      const res = await request("GET", `/sessions/${encodeURIComponent(id)}/files?path=${encodeURIComponent(rel)}`);
      return Buffer.from(await res.arrayBuffer());
    },

    /** Download a directory (or file) as a tar stream. */
    getTar: async (id, rel = ".") => {
      const res = await request("GET", `/sessions/${encodeURIComponent(id)}/files?path=${encodeURIComponent(rel)}&tar=1`);
      return Readable.fromWeb(res.body);
    },

    ls: async (id, rel = ".") => {
      const res = await request("GET", `/sessions/${encodeURIComponent(id)}/ls?path=${encodeURIComponent(rel)}`);
      return res.json();
    },

    /**
     * Stream one turn from POST /messages.
     * @returns {Promise<{hadError:boolean, sawTurnEnd:boolean}>}
     */
    runTurn: async (id, prompt, { onEvent = () => {}, signal } = {}) => {
      const res = await fetch(`${base}/sessions/${encodeURIComponent(id)}/messages`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ prompt }),
        signal,
      });

      if (res.status < 200 || res.status >= 300) {
        let message = `POST /messages -> ${res.status}`;
        try {
          const body = await res.json();
          if (body?.error) message = `${body.error} (${res.status})`;
        } catch {
          /* not JSON */
        }
        throw new ApiError(res.status, message);
      }

      return consumeSSE(res.body, onEvent);
    },

    /**
     * Follow a session's events: replay the current or most recent turn, then
     * stream live. Unlike runTurn this starts nothing and holds no lock, and
     * hanging up does not affect a turn in flight.
     *
     * The stream has no natural end, so this resolves only when the caller
     * aborts `signal` or the server goes away.
     */
    tailEvents: async (id, { onEvent = () => {}, signal, replay = true } = {}) => {
      const res = await fetch(
        `${base}/sessions/${encodeURIComponent(id)}/events${replay ? "" : "?replay=0"}`,
        { headers, signal },
      );

      if (res.status < 200 || res.status >= 300) {
        let message = `GET /events -> ${res.status}`;
        try {
          const body = await res.json();
          if (body?.error) message = `${body.error} (${res.status})`;
        } catch {
          /* not JSON */
        }
        throw new ApiError(res.status, message);
      }

      return consumeSSE(res.body, onEvent);
    },
  };
}

/**
 * Drain an SSE body, splitting on blank lines and handing each frame to
 * `onEvent`. Shared by runTurn and tailEvents so the two cannot drift.
 *
 * @returns {Promise<{hadError:boolean, sawTurnEnd:boolean}>}
 */
async function consumeSSE(body, onEvent) {
  const stream = Readable.fromWeb(body);
  let buffer = "";
  let hadError = false;
  let sawTurnEnd = false;

  const handle = (event) => {
    onEvent(event);
    if (event.type === "error") hadError = true;
    if (event.type === "turn_end") sawTurnEnd = true;
  };

  for await (const chunk of stream) {
    buffer += chunk.toString("utf8");
    let sep;
    while ((sep = buffer.indexOf("\n\n")) !== -1) {
      for (const event of parseFrame(buffer.slice(0, sep))) handle(event);
      buffer = buffer.slice(sep + 2);
    }
  }
  if (buffer.trim()) {
    for (const event of parseFrame(buffer)) handle(event);
  }

  return { hadError, sawTurnEnd };
}

/**
 * Per-session event fan-out, with a replay buffer for the current turn.
 *
 * Before this existed, a turn's events went to exactly one place: the `res` of
 * the POST that started it. Nothing else could see them and nothing kept them,
 * so a second client could learn a session was `busy` and nothing more.
 *
 * Now `runTurn` publishes here and everyone — the originating POST included —
 * is a subscriber. That is deliberate: it means a watcher and the caller see
 * byte-identical streams, because there is only one stream.
 *
 * WHAT THE BUFFER HOLDS. One turn, not a rolling window. It is cleared on
 * every `turn_start`, so a replay always begins at a turn boundary rather than
 * halfway through one with no way to tell. A byte cap bounds the pathological
 * case (one enormous turn) by dropping oldest-first and setting `truncated`,
 * which the preamble reports so a client never silently shows a partial turn as
 * if it were whole.
 *
 * The buffer is memory only. An orchestrator restart rebuilds sessions from
 * Docker labels (see session.reconcile) but cannot rebuild history, so a
 * subscriber attaching after a restart is told there is nothing to replay.
 */

import { config } from "./config.js";

/** @type {Map<string, {events: object[], bytes: number, truncated: boolean, subscribers: Set<Function>}>} */
const streams = new Map();

function streamFor(sessionId) {
  let s = streams.get(sessionId);
  if (!s) {
    s = { events: [], bytes: 0, truncated: false, subscribers: new Set() };
    streams.set(sessionId, s);
  }
  return s;
}

/** Approximate wire size; the cap is a guardrail, not an accounting system. */
function sizeOf(event) {
  try {
    return JSON.stringify(event).length;
  } catch {
    return 0;
  }
}

/**
 * Record an event and hand it to every current subscriber.
 *
 * Subscriber errors are swallowed on purpose: one wedged watcher must not be
 * able to break the turn for the client actually driving it.
 */
export function publish(sessionId, event) {
  const s = streamFor(sessionId);

  if (event.type === "turn_start") {
    s.events = [];
    s.bytes = 0;
    s.truncated = false;
  }

  s.events.push(event);
  s.bytes += sizeOf(event);
  while (s.bytes > config.limits.eventBufferBytes && s.events.length > 1) {
    s.bytes -= sizeOf(s.events.shift());
    s.truncated = true;
  }

  for (const fn of s.subscribers) {
    try {
      fn(event);
    } catch {
      /* a broken subscriber is not the turn's problem */
    }
  }
}

/** What a new subscriber should be shown before going live. */
export function replay(sessionId) {
  const s = streams.get(sessionId);
  if (!s) return { events: [], truncated: false };
  return { events: [...s.events], truncated: s.truncated };
}

/** @returns {() => void} unsubscribe */
export function subscribe(sessionId, fn) {
  const s = streamFor(sessionId);
  s.subscribers.add(fn);
  return () => {
    s.subscribers.delete(fn);
    // Drop the entry once nothing references it, so a long-lived server does
    // not accumulate one buffer per session it has ever seen. A session with
    // buffered events keeps its entry: that history is the point.
    if (s.subscribers.size === 0 && s.events.length === 0) streams.delete(sessionId);
  };
}

export function subscriberCount(sessionId) {
  return streams.get(sessionId)?.subscribers.size ?? 0;
}

/** Forget a session entirely. Called when the session is destroyed. */
export function drop(sessionId) {
  streams.delete(sessionId);
}

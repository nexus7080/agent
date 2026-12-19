/**
 * Merging a replayed turn into a transcript this browser already had.
 *
 * For agents without stored transcripts, the server replays one turn. Any
 * history beyond that exists only here. On every attach, `GET /events` replays
 * the current or most recent turn — which may be:
 *
 *   - a turn we already watched, if this is a reattach or a page reload;
 *   - a turn we missed entirely, if the CLI or another tab ran it;
 *   - the tail of a turn whose start the byte cap dropped (`truncated`).
 *
 * Turns carry no id, so they cannot be matched by identity. What holds in all
 * three cases is that the overlap, if there is one, is a suffix of our history
 * that is also a prefix of the replay — so that is what this looks for, longest
 * first. No overlap means the replay is genuinely new and is appended whole.
 *
 * Pure and browser-free on purpose: it is the only real logic in the UI, and
 * test/ui-nodocker.test.js imports it directly.
 */
export function mergeReplay(history, replayed) {
  const max = Math.min(history.length, replayed.length);
  for (let k = max; k > 0; k--) {
    if (same(history.slice(-k), replayed.slice(0, k))) return history.concat(replayed.slice(k));
  }
  return history.concat(replayed);
}

/** Structural equality, which for normalized events is JSON equality. */
function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Native history already groups output by prompt, including inherited turns. */
export function historyEvents(turns, { agent, model }) {
  return turns.flatMap(({ id, prompt, status, events }, index) => [
    { type: "turn_start", turnId: id, agent, model, firstTurn: index === 0, prompt },
    ...events,
    { type: "turn_end", turnId: id, status },
  ]);
}

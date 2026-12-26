/**
 * Web UI for the orchestrator.
 *
 * No framework, no build step: this file is the whole application, served
 * statically from /ui and loaded as an ES module.
 *
 * Three decisions the rest of the file follows from:
 *
 *  - THE TAB HOLDS THE TURN. `POST /messages` aborts its turn when the request
 *    closes (src/server.js), so closing or reloading this page kills any turn
 *    it started. That is also what makes the stop button possible at all —
 *    there is no cancel route, so aborting the fetch IS the cancel. See the
 *    "detachable turns" entry in the README's TODO for the fix.
 *
 *  - Live output comes from GET /events, including turns this tab started.
 *  - Agents with persistent transcripts supply history on attach. Other
 *    agents merge the one-turn replay with this browser's local history.
 */

import { createClient, ApiError } from "./api.js";
import { renderEvent } from "./render.js";
import { mergeReplay, historyEvents } from "./transcript.js";

const STORE = "agent-sandbox.";
const MAX_STORED_EVENTS = 400;
const SESSION_POLL_MS = 5_000;
// Matches USAGE_CACHE_TTL_MS: polling faster only re-reads the server's cache.
const AGENT_POLL_MS = 60_000;

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const state = {
  token: localStorage.getItem(`${STORE}token`) ?? "",
  agents: [],
  defaultAgent: null,
  sessions: [],
  volumes: [],
  selected: null,
  /** The open GET /events reader, if any: {id, controller}. */
  tail: null,
  /** Turns THIS tab started: sessionId -> AbortController. Only these can be stopped. */
  turns: new Map(),
  /** sessionId -> event[]; the browser's own history, mirrored to localStorage. */
  transcripts: new Map(),
};

const api = createClient(() => state.token);

const selectedSession = () => state.sessions.find((s) => s.id === state.selected) ?? null;

// ---------------------------------------------------------------------------
// Transcript storage
// ---------------------------------------------------------------------------
function transcript(id) {
  if (state.transcripts.has(id)) return state.transcripts.get(id);
  let events = [];
  try {
    events = JSON.parse(localStorage.getItem(`${STORE}transcript.${id}`) ?? "[]");
  } catch {
    /* corrupt or evicted; an empty history is the honest fallback */
  }
  state.transcripts.set(id, events);
  return events;
}

function setTranscript(id, events) {
  const capped = events.slice(-MAX_STORED_EVENTS);
  state.transcripts.set(id, capped);
  // Deferred: a chatty turn arrives as hundreds of events, and re-serializing
  // the whole transcript on each one is the only thing here big enough to be
  // felt. Memory is authoritative; localStorage is the mirror.
  pendingWrites.add(id);
  writeTimer ??= setTimeout(flushTranscripts, 500);
  return capped;
}

const pendingWrites = new Set();
let writeTimer = null;

function flushTranscripts() {
  clearTimeout(writeTimer);
  writeTimer = null;
  for (const id of pendingWrites) {
    try {
      localStorage.setItem(`${STORE}transcript.${id}`, JSON.stringify(state.transcripts.get(id) ?? []));
    } catch {
      /* quota exceeded — the in-memory copy is still correct for this tab */
    }
  }
  pendingWrites.clear();
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
async function boot() {
  // /healthz is unauthenticated and so tells us nothing about the token. A real
  // route does: 200 means either a good token or a deployment running with
  // API_TOKEN empty, and both should land straight in the app without a prompt.
  try {
    state.sessions = await api.listSessions();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return showLogin();
    return showLogin(err.message);
  }
  await start();
}

function showLogin(message) {
  $("login").hidden = false;
  $("app").hidden = true;
  $("login-error").textContent = message ?? "";
  $("token").focus();
}

let started = false;

async function start() {
  $("login").hidden = true;
  $("app").hidden = false;

  renderSessions();
  await Promise.all([refreshAgents(), refreshVolumes(), refreshProfiles()]);
  selectFromHash();

  // boot() can run more than once — a rejected token sends the user back to the
  // login form — so the timers are pinned to the first success.
  if (started) return;
  started = true;
  setInterval(refreshSessions, SESSION_POLL_MS);
  setInterval(refreshVolumes, SESSION_POLL_MS);
  setInterval(refreshProfiles, AGENT_POLL_MS);
  setInterval(refreshAgents, AGENT_POLL_MS);
}

/** Deep links and the back button, in one direction each. */
function selectFromHash() {
  const id = location.hash.match(/^#\/([0-9a-f-]{36})$/i)?.[1];
  if (id && state.sessions.some((s) => s.id === id)) select(id);
  else if (!id && state.selected) deselect();
}

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------
async function refreshSessions() {
  try {
    state.sessions = await api.listSessions();
  } catch {
    return; // a blip on a 5s poll is not worth a banner
  }
  renderSessions();
  renderSessionHeader();
  renderComposerState();
}

async function refreshAgents() {
  try {
    const body = await api.getAgents();
    state.agents = body.agents;
    state.defaultAgent = body.default;
  } catch (err) {
    $("quota").textContent = `agents unavailable: ${err.message}`;
    return;
  }
  renderAgentPickers();
  renderQuota();
}

async function refreshVolumes() {
  try {
    state.volumes = await api.listVolumes();
  } catch {
    return;
  }
  renderVolumes();
  renderVolumePicker();
}

// ---------------------------------------------------------------------------
// Sessions list
// ---------------------------------------------------------------------------
function renderSessions() {
  const ul = $("sessions");
  ul.replaceChildren();

  if (state.sessions.length === 0) {
    ul.append(li("empty", "no sessions"));
    return;
  }

  for (const s of state.sessions) {
    const item = document.createElement("li");
    item.className = `session${s.id === state.selected ? " selected" : ""}`;

    const button = document.createElement("button");
    button.type = "button";
    button.addEventListener("click", () => select(s.id));

    const title = document.createElement("span");
    title.className = "id";
    title.textContent = `${s.status === "busy" ? "●" : "○"} ${s.id.slice(0, 8)}`;
    if (s.forkedFrom) {
      title.append($("fork-icon").content.cloneNode(true));
      title.title = `Forked from ${s.forkedFrom.sessionId}`;
    }

    const sub = document.createElement("span");
    sub.className = "sub";
    // Independent sessions can share a workspace too.
    const shared = s.volume !== s.id ? ` · ws ${s.volume.slice(0, 8)}` : "";
    sub.textContent = `${s.agent} · ${s.model ?? "no model"}${shared}`;

    button.append(title, sub);
    item.append(button);
    ul.append(item);
  }
}

function li(className, text) {
  const el = document.createElement("li");
  el.className = className;
  el.textContent = text;
  return el;
}

// ---------------------------------------------------------------------------
// New session
// ---------------------------------------------------------------------------
function renderAgentPickers() {
  const agentSelect = $("new-agent");
  const previous = agentSelect.value || state.defaultAgent;
  agentSelect.replaceChildren();

  for (const a of state.agents) {
    const option = document.createElement("option");
    option.value = a.name;
    // An agent whose credential is unseeded reports its own error and keeps the
    // rest of the endpoint working — so it is listed, and listed as unusable.
    option.textContent = a.error ? `${a.name} — ${a.error}` : a.name;
    option.disabled = Boolean(a.error) || a.models.length === 0;
    agentSelect.append(option);
  }
  if (previous && [...agentSelect.options].some((o) => o.value === previous && !o.disabled)) {
    agentSelect.value = previous;
  }
  renderModelPicker();
}

function renderModelPicker() {
  const modelSelect = $("new-model");
  const previous = modelSelect.value;
  const agent = state.agents.find((a) => a.name === $("new-agent").value);
  modelSelect.replaceChildren();

  // There is deliberately no default model on the server: one of these must be
  // named, so the picker never carries a blank "use the default" entry.
  for (const m of agent?.models ?? []) {
    const option = document.createElement("option");
    option.value = m.id;
    option.textContent = m.label ?? m.id;
    modelSelect.append(option);
  }
  if (previous && [...modelSelect.options].some((o) => o.value === previous)) {
    modelSelect.value = previous;
  }
  modelSelect.disabled = modelSelect.options.length === 0;
}

function renderVolumePicker() {
  const select = $("new-volume");
  const previous = select.value;
  select.replaceChildren();

  const own = document.createElement("option");
  own.value = "";
  own.textContent = "private workspace";
  select.append(own);

  for (const v of state.volumes) {
    const option = document.createElement("option");
    option.value = v.id;
    option.textContent = `${v.id.slice(0, 8)} · ${v.sessions.length} session(s)${v.standalone ? "" : " · session-owned"}`;
    select.append(option);
  }
  if (previous && [...select.options].some((o) => o.value === previous)) select.value = previous;
}

async function refreshProfiles() {
  const select = $("new-profile");
  try {
    const profiles = await api.listProfiles();
    const previous = select.value;
    const options = profiles.map(({ name }) => new Option(`profile · ${name}`, name));
    if (previous && !profiles.some(p => p.name === previous)) {
      options.push(new Option(`${previous} (unavailable)`, previous));
    }
    select.replaceChildren(...options);
    select.value = previous || "default";
    select.hidden = options.length <= 1;
  } catch {
    // Keep the current selection on transient errors or older servers.
  }
}

async function createSession(event) {
  event.preventDefault();
  const button = $("new-create");
  button.disabled = true;
  $("new-error").textContent = "";
  try {
    const created = await api.createSession(
      $("new-agent").value, $("new-model").value,
      $("new-volume").value || null, $("new-profile").value,
    );
    await refreshSessions();
    await refreshVolumes();
    select(created.id);
  } catch (err) {
    $("new-error").textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

async function deleteSelected() {
  const session = selectedSession();
  if (!session) return;
  const busy = session.status === "busy";
  const warning = busy
    ? `Session ${session.id.slice(0, 8)} has a turn in flight. Force delete? The turn is aborted first.`
    : `Delete session ${session.id.slice(0, 8)}?`;
  if (!confirm(warning)) return;

  try {
    await api.deleteSession(session.id, { force: busy });
  } catch (err) {
    return alert(err.message);
  }
  // Before the delete, or a deferred write would resurrect the key.
  pendingWrites.delete(session.id);
  state.transcripts.delete(session.id);
  localStorage.removeItem(`${STORE}transcript.${session.id}`);
  deselect();
  await refreshSessions();
  await refreshVolumes();
}

// ---------------------------------------------------------------------------
// Selection and the event tail
// ---------------------------------------------------------------------------
function select(id) {
  if (state.selected === id) return;
  closeTail();
  state.selected = id;
  location.hash = `#/${id}`;

  $("empty").hidden = true;
  $("session").hidden = false;
  renderSessions();
  renderSessionHeader();
  renderTranscript(selectedSession()?.capabilities?.transcript ? [] : transcript(id));
  renderComposerState();
  $("file-out").textContent = "";
  openTail(id);
}

function deselect() {
  closeTail();
  state.selected = null;
  location.hash = "";
  $("empty").hidden = false;
  $("session").hidden = true;
  renderSessions();
}

function closeTail() {
  state.tail?.controller.abort();
  state.tail = null;
}

/**
 * Follow the selected session.
 *
 * The replayed portion is buffered rather than drawn as it arrives: it has to
 * be merged against this browser's own history first, and drawing it twice —
 * once as it streams, once after the merge — would flicker.
 */
function openTail(id) {
  const controller = new AbortController();
  const tail = { id, controller, persistent: selectedSession()?.capabilities?.transcript };
  state.tail = tail;

  let replaying = true;
  let preamble = null;
  const batch = [];
  const live = () => state.tail === tail && state.selected === id;

  // Subscribe first so a turn starting during the snapshot cannot be missed.
  // A native snapshot replaces the replay as a whole. Never splice a partial
  // SSE turn into a snapshot that could already include some of its output.
  let needsHistory = tail.persistent;
  let revision = 0;
  async function loadHistory() {
    const at = ++revision;
    try {
      const turns = await api.getTranscript(id, controller.signal);
      if (!live() || at !== revision) return;
      needsHistory = false;
      if (turns.length) {
        const saved = historyEvents(turns, preamble);
        // Startup failures can occur before DSH saves the attempted prompt.
        // Keep that diagnostic visible alongside the last successful turn.
        const errors = batch.filter(e => e.type === "error");
        if (errors.length && turns.at(-1).status === "completed") {
          const start = batch.find(e => e.type === "turn_start");
          if (start && !batch.some(e => e.type === "text")) saved.push(start);
        }
        saved.push(...errors);
        renderTranscript(saved);
        appendNode(renderEvent({ type: "replay_end" }));
      }
    } catch (error) {
      if (live() && at === revision) {
        appendNode(renderEvent({ type: "error", message: `History unavailable: ${error.message}` }));
      }
    }
  }

  api
    .tailEvents(id, {
      signal: controller.signal,
      onEvent(event) {
        if (state.tail !== tail) return; // a stale reader that has not noticed yet

        if (event.type === "tail_start") {
          preamble = event;
          batch.length = 0;
          replaying = true;
          return;
        }
        if (event.type === "replay_end") {
          replaying = false;
          if (tail.persistent) {
            renderTranscript(batch);
            appendNode(renderEvent(event));
            // The workspace lock can also mean a fork or a CLI history read.
            const midTurn = preamble.status === "busy" && batch.length > 0 &&
              !batch.some(e => e.type === "turn_end");
            if (!midTurn) void loadHistory();
            return;
          }
          if (batch.length > 0) setTranscript(id, mergeReplay(transcript(id), batch));
          if (live()) {
            renderTranscript();
            // The two connection markers are drawn but never stored: they
            // describe this attachment, not the conversation.
            if (preamble) appendNode(renderEvent(preamble));
            appendNode(renderEvent(event));
          }
          return;
        }
        if (replaying) {
          batch.push(event);
          return;
        }
        if (tail.persistent) {
          revision++;
          if (needsHistory) {
            if (event.type === "turn_start") batch.length = 0;
            if (event.type === "error" || event.type === "turn_start") batch.push(event);
            if (event.type === "turn_end") void loadHistory();
          }
        }
        record(id, event);
      },
    })
    .then(
      () => {
        // The stream has no natural end, so reaching here means the server went
        // away or the deployment restarted. Reattach rather than sitting mute.
        if (live()) retryTail(id, "[disconnected — reattaching]");
      },
      (err) => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 404) {
          deselect();
          return void refreshSessions();
        }
        if (live()) retryTail(id, `[tail failed: ${err.message} — retrying]`);
      },
    );
}

function retryTail(id, message) {
  appendNode(renderEvent({ type: "raw", text: message }));
  state.tail = null;
  setTimeout(() => {
    if (state.selected === id && state.tail === null) openTail(id);
  }, 2_000);
}

/** Append one event to a session's history, drawing it if that session is on screen. */
function record(id, event) {
  if (!state.sessions.find(s => s.id === id)?.capabilities?.transcript) {
    setTranscript(id, transcript(id).concat([event]));
  }
  if (state.selected === id) appendNode(renderEvent(event, { showThinking: selectedSession()?.agent === "dsh" }));
  // A turn started by anyone — this tab, another tab, the CLI — ends here.
  if (event.type === "turn_end") void refreshSessions();
}

// ---------------------------------------------------------------------------
// Transcript rendering
// ---------------------------------------------------------------------------
function renderTranscript(events = transcript(state.selected)) {
  const el = $("transcript");
  el.replaceChildren();
  if (!state.selected) return;
  const showThinking = selectedSession()?.agent === "dsh";
  for (const event of events) {
    const node = renderEvent(event, { showThinking });
    if (node) el.append(node);
  }
  el.scrollTop = el.scrollHeight;
}

function appendNode(node) {
  if (!node) return;
  const el = $("transcript");
  // Only chase the bottom if the reader is already there; otherwise scrolling
  // back through a long turn would be yanked away on every event.
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  el.append(node);
  if (atBottom) el.scrollTop = el.scrollHeight;
}

function renderSessionHeader() {
  const session = selectedSession();
  if (!session) return;
  $("session-title").textContent = session.id;
  const parentId = session.forkedFrom?.sessionId;
  $("session-fork").hidden = !parentId;
  const parent = $("fork-parent");
  if (parentId && state.sessions.some(s => s.id === parentId)) {
    parent.href = `#/${parentId}`;
    parent.textContent = parentId.slice(0, 8);
  } else {
    parent.removeAttribute("href");
    parent.textContent = parentId ? `${parentId.slice(0, 8)} (deleted)` : "";
  }
  parent.title = parentId ?? "";
  const shared = session.volume === session.id ? "private workspace" : `workspace ${session.volume.slice(0, 8)} (shared)`;
  $("session-meta").textContent = [
    session.agent,
    session.model ?? "no model recorded",
    `profile ${session.profile ?? "default"}`,
    session.status,
    `${session.turns} turn(s)`,
    session.containerRunning ? "container up" : "container reaped",
    shared,
    ...(session.mounts ?? []).map(m =>
      `/work/mounts/${m.path} (${m.volume.slice(0, 8)}, ${m.readOnly ? "ro" : "rw"}${m.lock ? "" : ", unlocked"})`),
  ].join(" · ");
}

// ---------------------------------------------------------------------------
// Composer
// ---------------------------------------------------------------------------
function renderComposerState() {
  const session = selectedSession();
  if (!session) return;

  const mine = state.turns.has(session.id);
  // Busy without a controller here means someone else is driving — another tab,
  // the CLI, or a sibling session sharing this workspace. Watchable, not
  // stoppable: only the request that started a turn can abort it.
  const theirs = session.status === "busy" && !mine;
  const noModel = !session.model;

  $("send").disabled = mine || theirs || noModel;
  $("stop").disabled = !mine;
  $("prompt").disabled = mine || theirs || noModel;

  $("composer-status").textContent = noModel
    ? "this session predates per-session models and cannot run turns — delete it and create a new one"
    : mine
      ? "turn in flight — closing this tab aborts it"
      : theirs
        ? "busy with a turn started elsewhere; watching"
        : "";
}

async function send(event) {
  event.preventDefault();
  const session = selectedSession();
  const prompt = $("prompt").value.trim();
  if (!session || !prompt) return;

  const id = session.id;
  const controller = new AbortController();
  state.turns.set(id, controller);
  $("prompt").value = "";
  // Transcript-capable agents include the prompt in the live turn_start.
  if (!session.capabilities?.transcript) record(id, { type: "prompt", text: prompt });
  renderComposerState();

  try {
    await api.startTurn(id, prompt, { signal: controller.signal });
  } catch (err) {
    // Not recorded through the tail: a 409 or 400 is refused before any stream
    // opens, so nothing else will ever report it.
    if (!controller.signal.aborted) record(id, { type: "error", message: err.message, detail: null });
  } finally {
    state.turns.delete(id);
    renderComposerState();
    void refreshSessions();
  }
}

function stop() {
  const session = selectedSession();
  if (session) state.turns.get(session.id)?.abort();
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------
async function listFiles() {
  const session = selectedSession();
  if (!session) return;
  const out = $("file-out");
  try {
    const { path, entries } = await api.ls(session.id, $("file-path").value || ".");
    out.textContent = `${path}\n\n${entries}`;
  } catch (err) {
    out.textContent = err.message;
  }
}

async function downloadFile() {
  const session = selectedSession();
  const path = $("file-path").value;
  if (!session || !path) return;
  try {
    const blob = await api.getFile(session.id, path);
    // The route needs an Authorization header, so a plain link cannot fetch it;
    // the bytes come back here and are handed to the browser as an object URL.
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = path.split("/").pop() || "download";
    a.click();
    URL.revokeObjectURL(url);
  } catch (err) {
    $("file-out").textContent = err.message;
  }
}

async function uploadFile(event) {
  const session = selectedSession();
  const file = event.target.files?.[0];
  if (!session || !file) return;

  const base = $("file-path").value || ".";
  // A directory-ish path takes the file's own name; anything else is treated as
  // the destination filename, so a rename on upload stays possible.
  const dest = base === "." || base.endsWith("/") ? `${base === "." ? "" : base}${file.name}` : base;

  $("file-out").textContent = `uploading ${dest}…`;
  try {
    await api.putFile(session.id, dest, file);
    $("file-out").textContent = `uploaded ${dest} (${file.size} bytes)`;
  } catch (err) {
    $("file-out").textContent = err.message;
  } finally {
    event.target.value = "";
  }
}

// ---------------------------------------------------------------------------
// Volumes
// ---------------------------------------------------------------------------
function renderVolumes() {
  const ul = $("volumes");
  ul.replaceChildren();
  if (state.volumes.length === 0) return void ul.append(li("empty", "no workspaces"));

  for (const v of state.volumes) {
    const item = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = `${v.id.slice(0, 8)} · ${v.sessions.length} session(s)${v.standalone ? " · standalone" : ""}`;

    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "rm";
    // Refused server-side while any session references it; the button is
    // disabled here only so the common case does not need a round trip.
    button.disabled = v.sessions.length > 0;
    button.addEventListener("click", async () => {
      if (!confirm(`Delete workspace ${v.id.slice(0, 8)} and every file in it?`)) return;
      try {
        await api.deleteVolume(v.id);
      } catch (err) {
        return alert(err.message);
      }
      await refreshVolumes();
    });

    item.append(label, button);
    ul.append(item);
  }
}

// ---------------------------------------------------------------------------
// Quota
// ---------------------------------------------------------------------------
function renderQuota() {
  const el = $("quota");
  el.replaceChildren();

  for (const a of state.agents) {
    // opencode reports null usage: free models are unmetered, so there is no
    // subscription to report on. That is not an error and is not shown as one.
    if (!a.usage && !a.usageError) continue;

    const span = document.createElement("span");
    span.className = "quota-agent";
    span.textContent = a.usageError
      ? `${a.name}: quota unavailable`
      : `${a.name}: ${a.usage.windows.map((w) => `${w.label ?? w.key} ${w.utilization ?? "?"}%`).join(" · ")}`;
    if (a.usage?.limitReached) span.classList.add("error");
    el.append(span);
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
function wire() {
  $("login-form").addEventListener("submit", (event) => {
    event.preventDefault();
    state.token = $("token").value.trim();
    localStorage.setItem(`${STORE}token`, state.token);
    void boot();
  });

  $("signout").addEventListener("click", () => {
    localStorage.removeItem(`${STORE}token`);
    location.reload();
  });

  $("new-form").addEventListener("submit", createSession);
  $("new-agent").addEventListener("change", renderModelPicker);
  $("session-delete").addEventListener("click", deleteSelected);

  $("composer").addEventListener("submit", send);
  $("stop").addEventListener("click", stop);
  // Enter sends, Shift+Enter is a newline — a prompt is usually one line, and
  // when it is not the textarea is still a textarea.
  $("prompt").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      $("composer").requestSubmit();
    }
  });

  $("file-ls").addEventListener("click", listFiles);
  $("file-get").addEventListener("click", downloadFile);
  $("file-input").addEventListener("change", uploadFile);

  window.addEventListener("hashchange", selectFromHash);

  // A turn dies with the request that started it, so leaving is destructive in
  // a way the browser should ask about.
  window.addEventListener("beforeunload", (event) => {
    flushTranscripts(); // the deferred write must not lose the last few events
    if (state.turns.size > 0) event.preventDefault();
  });
}

wire();
void boot();

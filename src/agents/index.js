/**
 * Adapter registry.
 *
 * An adapter is a plain module exporting:
 *   name        string
 *   env()       string[]  extra sandbox env — never a credential
 *   files(sessionId)  [{path, content}]  written into the sandbox before turn 1
 *   buildArgv({prompt, sessionId, agentSessionId, firstTurn, model})  string[]
 *   promptOnStdin  boolean  OPTIONAL, passes the prompt and EOF on stdin
 *   sessionEnv(id, stateDir)  string[]  OPTIONAL, enables one worker per agent/workspace
 *   normalize(line)  event[]
 *   createOutput(sessionId, emit)  OPTIONAL per-run {push(event), finish(agentSessionId)}
 *   listModels()  Promise<[{id, label, contextTokens}]>
 *   listUsage()   Promise<{windows, planType, limitReached, fetchedAt}>  OPTIONAL
 *   readTranscript(id, agentSessionId)  {turns} with normalized events, OPTIONAL read-only snapshot
 *   readHistory(id, agentSessionId)   {turns, snapshot}  OPTIONAL, with forkBefore
 *   forkBefore(id, {sourceId, agentSessionId, nativeId, snapshot, ...turn})  Promise<string|null>
 *   recoverSessionId(id) / rememberSessionId(id, agentSessionId)  OPTIONAL
 *
 * listModels() answers "what may a session ask for", and every adapter must
 * implement it: there is no default model anywhere in this server, so an agent
 * that cannot say what it serves is an agent no session can be created for.
 * It runs in THIS process, not in a sandbox — see src/models.js.
 *
 * listUsage() answers "how much of the subscription is left", and is optional
 * because not every agent HAS a subscription: opencode runs on free models and
 * omits it, which GET /agents reports as `usage: null` rather than an error.
 * Both implementations are one call to auth-proxy, which does the reducing —
 * an adapter never sees the account identity in those payloads.
 *
 * Adding an agent means adding a module here and nothing else — unless it
 * speaks a different provider's API, as codex does, in which case auth-proxy
 * needs a route and a credential slot for that provider too.
 */

import * as claude from "./claude.js";
import * as opencode from "./opencode.js";
import * as codex from "./codex.js";
import * as echo from "./echo.js";
import * as dsh from "./dsh.js";

const ADAPTERS = new Map([
  [claude.name, claude],
  [opencode.name, opencode],
  [codex.name, codex],
  [echo.name, echo],
  [dsh.name, dsh],
]);

export const AGENT_NAMES = [...ADAPTERS.keys()];

export function getAdapter(agentName) {
  const adapter = ADAPTERS.get(agentName);
  if (!adapter) {
    const err = new Error(`unknown agent '${agentName}'; expected one of: ${AGENT_NAMES.join(", ")}`);
    err.status = 400;
    throw err;
  }
  return adapter;
}

/**
 * Shared turn runner.
 *
 * Agent-specific knowledge lives entirely in src/agents/*. This file owns only
 * what every agent needs: run the command, stream normalized events, and learn
 * the agent's own session id when it reports one.
 *
 * That last part exists because agents disagree about session identity:
 * Claude Code takes an id we dictate, opencode hands one back that we must
 * remember. Capturing it here means neither adapter has to care.
 */

import { config } from "./config.js";
import * as sandbox from "./sandbox.js";
import { getAdapter, AGENT_NAMES } from "./agents/index.js";
import { withCache } from "./models.js";

export { getAdapter, AGENT_NAMES };

/**
 * What models an agent will accept, cached per agent.
 *
 * Every listing is a live call to a subscription or a registry, so this is
 * where the TTL lives rather than in each adapter.
 */
export async function listModels(agentName) {
  const adapter = getAdapter(agentName);
  return withCache(agentName, () => adapter.listModels());
}

/**
 * What quota remains on the subscription behind an agent, cached briefly.
 *
 * Optional per adapter: opencode's models are free and unmetered, so it has no
 * quota to report and returns null rather than an error — "no subscription" is
 * not a failure to describe one.
 */
export async function listUsage(agentName) {
  const adapter = getAdapter(agentName);
  if (typeof adapter.listUsage !== "function") return null;
  return withCache(`usage:${agentName}`, () => adapter.listUsage(), config.models.usageCacheTtlMs);
}

/**
 * Every agent's models and quota at once, each entry reporting its own failures.
 *
 * One unseeded credential must not take down the whole endpoint: a deployment
 * running only claude is a supported deployment, and it should still be able
 * to see claude's models while codex reports why it has none.
 *
 * Models and usage fail INDEPENDENTLY, and both are gathered for every agent
 * concurrently. A quota endpoint is undocumented in both cases and can start
 * 404ing on someone else's schedule; when it does, the agent must keep
 * reporting the models that sessions are validated against, because a usage
 * outage that made every POST /sessions fail would be a self-inflicted one.
 */
export async function listAgents() {
  return Promise.all(
    AGENT_NAMES.map(async (name) => {
      const [models, usage] = await Promise.all([
        listModels(name).then(
          (value) => ({ value, error: null }),
          (err) => ({ value: [], error: err.message }),
        ),
        listUsage(name).then(
          (value) => ({ value, error: null }),
          (err) => ({ value: null, error: err.message }),
        ),
      ]);

      return {
        name,
        models: models.value,
        error: models.error,
        usage: usage.value,
        usageError: usage.error,
      };
    }),
  );
}

/**
 * Reject a model the agent does not serve, before a container is created.
 *
 * Strict on purpose: with no default to fall back on, a typo'd model would
 * otherwise surface as a failed turn on a session that already cost a sandbox.
 * The cost is that session creation depends on the listing call succeeding —
 * which for claude and codex means the credential must already be seeded.
 */
export async function assertModel(agentName, model) {
  if (typeof model !== "string" || !model.trim()) {
    const err = new Error("body must include a 'model' string; GET /agents lists them");
    err.status = 400;
    throw err;
  }

  let models;
  try {
    models = await listModels(agentName);
  } catch (cause) {
    const err = new Error(`cannot verify models for '${agentName}': ${cause.message}`);
    // 503, not 400: the request may be perfectly good and we cannot tell.
    err.status = 503;
    throw err;
  }

  if (!models.some((m) => m.id === model)) {
    const err = new Error(
      `unknown model '${model}' for agent '${agentName}'; GET /agents lists the ${models.length} it serves`,
    );
    err.status = 400;
    throw err;
  }
}

/**
 * Run one turn, emitting normalized events as they arrive.
 *
 * @param {object} args
 * @param {string}   args.sessionId       our session id (also Claude's)
 * @param {string}   args.agentName       which adapter
 * @param {string}   args.model           chosen at session creation; no default
 * @param {string|null} args.agentSessionId  the agent's own id, if known
 * @param {string}   args.prompt
 * @param {boolean}  args.firstTurn
 * @param {(event:object)=>void} args.emit
 * @param {AbortSignal} [args.signal]
 * @returns {Promise<{exitCode:number, agentSessionId:string|null}>}
 */
export async function runTurn({
  sessionId,
  agentName,
  model,
  agentSessionId = null,
  prompt,
  firstTurn,
  emit,
  signal,
}) {
  const adapter = getAdapter(agentName);

  // A session reconciled from a container created before models were required
  // has none recorded. Refusing here is better than letting the agent pick,
  // which would make the session's model unknowable after the fact.
  if (!model) {
    const err = new Error(
      "session has no model recorded — it predates per-session models; delete it and create a new one",
    );
    err.status = 409;
    throw err;
  }

  const argv = adapter.buildArgv({ prompt, sessionId, agentSessionId, firstTurn, model });

  let discovered = agentSessionId;
  const output = adapter.createOutput?.(sessionId, emit);

  emit({ type: "turn_start", sessionId, agent: agentName, model, firstTurn,
    ...(adapter.readTranscript && { prompt }) });

  try {
    const { exitCode, stderr } = await sandbox.execStream(sessionId, argv, {
      input: adapter.promptOnStdin ? prompt : undefined,
      timeoutMs: config.limits.turnTimeoutMs,
      signal,
      onLine: (line) => {
        for (const event of adapter.normalize(line)) {
          // First reported id wins; agents repeat it on many events.
          if (!discovered && event.agentSessionId) discovered = event.agentSessionId;
          if (output) output.push(event);
          else emit(event);
        }
      },
    }).finally(() => output?.finish(discovered));

    if (exitCode !== 0) {
      emit({
        type: "error",
        message: `agent exited with code ${exitCode}`,
        // stderr is the only place CLI-level failures surface — a bad flag, or
        // auth-proxy rejecting the request.
        detail: stderr.slice(-4000) || null,
      });
    }

    emit({ type: "turn_end", exitCode, agentSessionId: discovered });
    return { exitCode, agentSessionId: discovered };
  } catch (err) {
    emit({ type: "error", message: err.message, detail: null });
    emit({ type: "turn_end", exitCode: null, agentSessionId: discovered });
    throw err;
  }
}

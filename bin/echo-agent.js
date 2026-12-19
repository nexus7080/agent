#!/usr/bin/env node

/**
 * Echo agent CLI — a minimal agent that echoes the prompt back.
 *
 * Emits one JSON event per line on stdout in the same shape real agents use,
 * so the orchestrator and client can exercise the full pipeline without Docker,
 * credentials, or an LLM.
 *
 * Usage:
 *   node bin/echo-agent.js --prompt "hello world"
 *   node bin/echo-agent.js --prompt "follow up" --session ses_abc123
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function parseArgs(argv) {
  const args = argv.slice(2);
  const result = { prompt: "", session: null };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--prompt" && args[i + 1]) result.prompt = args[++i];
    if (args[i] === "--session" && args[i + 1]) result.session = args[++i];
  }
  return result;
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

const { prompt, session } = parseArgs(process.argv);

// Session id: resume an existing one or generate a new one.
const sessionId = session ?? `echo-${randomUUID()}`;

// Persist a tiny state file so the orchestrator can verify session continuity
// in nodocker tests (the file path is deterministic based on session id).
const stateDir = `/tmp/echo-agent-state/${sessionId}`;
try {
  mkdirSync(stateDir, { recursive: true });
} catch {}
try {
  const prev = JSON.parse(readFileSync(`${stateDir}/history.json`, "utf8"));
  prev.push(prompt);
  writeFileSync(`${stateDir}/history.json`, JSON.stringify(prev));
} catch {
  writeFileSync(`${stateDir}/history.json`, JSON.stringify([prompt]));
}

emit({ type: "step_start", sessionID: sessionId, timestamp: Date.now() });

// Echo the prompt back, prefixed so the output is clearly distinguishable.
emit({
  type: "text",
  sessionID: sessionId,
  timestamp: Date.now(),
  text: `Echo: ${prompt}`,
});

emit({
  type: "step_finish",
  sessionID: sessionId,
  timestamp: Date.now(),
  reason: "stop",
});

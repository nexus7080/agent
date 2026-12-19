import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import * as opencodeAdapter from "../src/agents/opencode.js";

// Every model this adapter offers is free and needs no login, so the tests can
// run real turns. big-pickle is one of them; there is no default model to set.
const FREE_MODEL = "opencode/big-pickle";

test("opencode adapter - env()", () => {
  const env = opencodeAdapter.env();
  assert.ok(Array.isArray(env));
  assert.ok(env.some((e) => e.startsWith("ANTHROPIC_API_KEY=")));
  assert.ok(env.some((e) => e.startsWith("XDG_DATA_HOME=")));
  assert.ok(env.some((e) => e.startsWith("XDG_CONFIG_HOME=")));
});

test("opencode adapter - files()", () => {
  const files = opencodeAdapter.files();
  assert.ok(Array.isArray(files));
  assert.equal(files.length, 1);
  assert.ok(files[0].path.endsWith("opencode.json"));
  const parsed = JSON.parse(files[0].content);
  assert.equal(parsed.provider?.anthropic?.options?.apiKey, "{env:ANTHROPIC_API_KEY}");
});

test("opencode adapter - buildArgv()", () => {
  // Turn 1 (firstTurn = true)
  const argv1 = opencodeAdapter.buildArgv({
    prompt: "Hello world",
    agentSessionId: null,
    firstTurn: true,
    model: FREE_MODEL,
  });

  assert.equal(argv1[0], "opencode");
  assert.equal(argv1[1], "run");
  assert.ok(opencodeAdapter.promptOnStdin);
  assert.ok(!argv1.includes("Hello world"));
  assert.ok(argv1.includes("--format"));
  assert.ok(argv1.includes("json"));
  assert.ok(argv1.includes("--auto"));
  assert.ok(argv1.includes("--model"));
  assert.equal(argv1[argv1.indexOf("--model") + 1], FREE_MODEL);
  assert.ok(!argv1.includes("--session"));

  // Turn 2 (firstTurn = false, with agentSessionId)
  const argv2 = opencodeAdapter.buildArgv({
    prompt: "Follow up prompt",
    agentSessionId: "ses_test123",
    firstTurn: false,
    model: FREE_MODEL,
  });

  assert.ok(argv2.includes("--session"));
  assert.equal(argv2[argv2.indexOf("--session") + 1], "ses_test123");
});

test("opencode adapter - listModels() offers only free, tool-capable models", async () => {
  const models = await opencodeAdapter.listModels();

  assert.ok(models.length > 0, "registry should yield at least one free model");
  // Every id is provider-qualified, because that is what `--model` takes.
  assert.ok(models.every((m) => m.id.startsWith("opencode/")));
  assert.ok(models.every((m) => typeof m.label === "string" && m.label.length > 0));
  assert.ok(
    models.some((m) => m.id === FREE_MODEL),
    `${FREE_MODEL} is used by the turn tests below and must be offered`,
  );

  // The filter is the point: a paid model reaching this list would mean a
  // session could be created that silently bills a credential nobody seeded.
  const registry = await (await fetch("https://models.dev/api.json")).json();
  for (const { id } of models) {
    const entry = registry.opencode.models[id.slice("opencode/".length)];
    assert.ok(entry, `${id} should exist in the registry`);
    assert.equal(entry.cost.input, 0, `${id} should cost nothing to read`);
    assert.equal(entry.cost.output, 0, `${id} should cost nothing to write`);
  }
});

test("opencode adapter - normalize() line parsing", () => {
  // Test step_start
  const rawStepStart = JSON.stringify({
    type: "step_start",
    timestamp: 1000,
    sessionID: "ses_abc123",
    part: { type: "step-start" },
  });
  const normStepStart = opencodeAdapter.normalize(rawStepStart);
  assert.equal(normStepStart.length, 1);
  assert.equal(normStepStart[0].type, "system");
  assert.equal(normStepStart[0].subtype, "step_start");
  assert.equal(normStepStart[0].agentSessionId, "ses_abc123");

  // Test text
  const rawText = JSON.stringify({
    type: "text",
    timestamp: 1001,
    sessionID: "ses_abc123",
    part: { type: "text", text: "Hello there!" },
  });
  const normText = opencodeAdapter.normalize(rawText);
  assert.equal(normText.length, 1);
  assert.equal(normText[0].type, "text");
  assert.equal(normText[0].text, "Hello there!");
  assert.equal(normText[0].agentSessionId, "ses_abc123");

  // Test step_finish
  const rawStepFinish = JSON.stringify({
    type: "step_finish",
    timestamp: 1002,
    sessionID: "ses_abc123",
    part: { type: "step-finish", reason: "stop", tokens: { total: 100 }, cost: 0 },
  });
  const normStepFinish = opencodeAdapter.normalize(rawStepFinish);
  assert.equal(normStepFinish.length, 1);
  assert.equal(normStepFinish[0].type, "result");
  assert.equal(normStepFinish[0].subtype, "stop");
  assert.equal(normStepFinish[0].agentSessionId, "ses_abc123");

  // Test invalid JSON -> raw
  const rawInvalid = "Non-JSON line output";
  const normInvalid = opencodeAdapter.normalize(rawInvalid);
  assert.equal(normInvalid.length, 1);
  assert.equal(normInvalid[0].type, "raw");
  assert.equal(normInvalid[0].text, rawInvalid);
});

/**
  Helper function to run opencode agent turn directly without Docker using child_process.spawn
 */
async function runTurnNoDocker({ prompt, agentSessionId = null, firstTurn = true, model = FREE_MODEL }) {
  const argv = opencodeAdapter.buildArgv({ prompt, agentSessionId, firstTurn, model });


  let cmd = argv[0];
  let args = argv.slice(1);
  if (cmd === "opencode") {
    cmd = "npx";
    args = ["-y", "opencode-ai", ...argv.slice(1)];
  }

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      // Deliberately NO OPENCODE_API_KEY: the zen gateway serves free models to
      // an unauthenticated request and rejects a wrong key with 401, so absence
      // is the working configuration — the same reason the sandbox is given
      // none. See src/agents/opencode.js.
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const events = [];
    let discoveredSessionId = agentSessionId;
    let stderrText = "";

    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const normalizedEvents = opencodeAdapter.normalize(line);
      for (const event of normalizedEvents) {
        if (!discoveredSessionId && event.agentSessionId) {
          discoveredSessionId = event.agentSessionId;
        }
        events.push(event);
      }
    });

    child.stderr.on("data", (chunk) => {
      stderrText += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      reject(err);
    });
    child.stdin.on("error", reject);
    child.stdin.end(prompt);

    child.on("close", (exitCode) => {
      resolve({
        exitCode,
        events,
        agentSessionId: discoveredSessionId,
        stderr: stderrText,
      });
    });
  });
}

test("opencode execution without Docker - Turn 1 (big-pickle model)", async () => {
  const result = await runTurnNoDocker({
    prompt: "Echo: opencode agent non-docker test",
    firstTurn: true,
    model: "opencode/big-pickle",
  });

  assert.equal(result.exitCode, 0, `opencode failed with stderr: ${result.stderr}`);
  assert.ok(result.agentSessionId, "Should discover agentSessionId from turn 1 stream");
  
  const textEvents = result.events.filter((e) => e.type === "text");
  assert.ok(textEvents.length > 0, "Should contain at least one text response event");
  const fullText = textEvents.map((e) => e.text).join("");
  assert.ok(fullText.length > 0, "Text response should not be empty");

  const resultEvents = result.events.filter((e) => e.type === "result");
  assert.ok(resultEvents.length > 0, "Should contain a result event");
  assert.equal(resultEvents[0].subtype, "stop");
});

test("opencode execution without Docker - Turn 2 session continuity (big-pickle model)", async () => {
  // Turn 1
  const turn1 = await runTurnNoDocker({
    prompt: "Remember this codeword: PINEAPPLE_EXPRESS",
    firstTurn: true,
    model: "opencode/big-pickle",
  });

  assert.equal(turn1.exitCode, 0, `Turn 1 failed: ${turn1.stderr}`);
  const sessionId = turn1.agentSessionId;
  assert.ok(sessionId, "Turn 1 must return session id");

  // Turn 2
  const turn2 = await runTurnNoDocker({
    prompt: "What was the codeword I gave you?",
    agentSessionId: sessionId,
    firstTurn: false,
    model: "opencode/big-pickle",
  });

  assert.equal(turn2.exitCode, 0, `Turn 2 failed: ${turn2.stderr}`);
  assert.equal(turn2.agentSessionId, sessionId, "Turn 2 should retain the same session ID");

  const textEvents = turn2.events.filter((e) => e.type === "text");
  const responseText = textEvents.map((e) => e.text).join("");
  assert.ok(
    responseText.includes("PINEAPPLE_EXPRESS"),
    `Turn 2 should recall codeword from Turn 1 history. Response was: "${responseText}"`
  );
});

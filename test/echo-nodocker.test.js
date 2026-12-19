import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import * as echoAdapter from "../src/agents/echo.js";

test("echo adapter - env()", () => {
  const env = echoAdapter.env();
  assert.ok(Array.isArray(env));
  assert.equal(env.length, 0);
});

test("echo adapter - files()", () => {
  const files = echoAdapter.files();
  assert.ok(Array.isArray(files));
  assert.equal(files.length, 0);
});

test("echo adapter - listModels()", async () => {
  const models = await echoAdapter.listModels();
  assert.ok(Array.isArray(models));
  assert.equal(models.length, 1);
  assert.equal(models[0].id, "echo/default");
  assert.ok(typeof models[0].label === "string");
});

test("echo adapter - buildArgv()", () => {
  // Turn 1 (firstTurn = true)
  const argv1 = echoAdapter.buildArgv({
    prompt: "Hello world",
    agentSessionId: null,
    firstTurn: true,
    model: "echo/default",
  });

  assert.equal(argv1[0], "node");
  assert.ok(argv1.includes("--prompt"));
  assert.ok(argv1.includes("Hello world"));
  assert.ok(!argv1.includes("--session"));

  // Turn 2 (firstTurn = false, with agentSessionId)
  const argv2 = echoAdapter.buildArgv({
    prompt: "Follow up prompt",
    agentSessionId: "echo-test123",
    firstTurn: false,
    model: "echo/default",
  });

  assert.ok(argv2.includes("--session"));
  assert.equal(argv2[argv2.indexOf("--session") + 1], "echo-test123");
});

test("echo adapter - normalize() line parsing", () => {
  // Test step_start
  const rawStepStart = JSON.stringify({
    type: "step_start",
    sessionID: "echo-abc123",
    timestamp: Date.now(),
  });
  const normStepStart = echoAdapter.normalize(rawStepStart);
  assert.equal(normStepStart.length, 1);
  assert.equal(normStepStart[0].type, "system");
  assert.equal(normStepStart[0].subtype, "step_start");
  assert.equal(normStepStart[0].agentSessionId, "echo-abc123");

  // Test text
  const rawText = JSON.stringify({
    type: "text",
    sessionID: "echo-abc123",
    timestamp: Date.now(),
    text: "Echo: Hello there!",
  });
  const normText = echoAdapter.normalize(rawText);
  assert.equal(normText.length, 1);
  assert.equal(normText[0].type, "text");
  assert.equal(normText[0].role, "assistant");
  assert.equal(normText[0].text, "Echo: Hello there!");
  assert.equal(normText[0].agentSessionId, "echo-abc123");

  // Test step_finish
  const rawStepFinish = JSON.stringify({
    type: "step_finish",
    sessionID: "echo-abc123",
    timestamp: Date.now(),
    reason: "stop",
  });
  const normStepFinish = echoAdapter.normalize(rawStepFinish);
  assert.equal(normStepFinish.length, 1);
  assert.equal(normStepFinish[0].type, "result");
  assert.equal(normStepFinish[0].subtype, "stop");
  assert.equal(normStepFinish[0].isError, false);
  assert.equal(normStepFinish[0].agentSessionId, "echo-abc123");

  // Test error
  const rawError = JSON.stringify({
    type: "error",
    sessionID: "echo-abc123",
    message: "something went wrong",
  });
  const normError = echoAdapter.normalize(rawError);
  assert.equal(normError.length, 1);
  assert.equal(normError[0].type, "error");
  assert.equal(normError[0].message, "something went wrong");
  assert.equal(normError[0].agentSessionId, "echo-abc123");

  // Test invalid JSON -> raw
  const rawInvalid = "Non-JSON line output";
  const normInvalid = echoAdapter.normalize(rawInvalid);
  assert.equal(normInvalid.length, 1);
  assert.equal(normInvalid[0].type, "raw");
  assert.equal(normInvalid[0].text, rawInvalid);
});

/**
 * Helper function to run echo agent turn directly without Docker using child_process.spawn
 */
async function runTurnNoDocker({ prompt, agentSessionId = null, firstTurn = true }) {
  const argv = echoAdapter.buildArgv({ prompt, agentSessionId, firstTurn, model: "echo/default" });

  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const events = [];
    let discoveredSessionId = agentSessionId;
    let stderrText = "";

    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const normalizedEvents = echoAdapter.normalize(line);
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

test("echo execution without Docker - Turn 1", async () => {
  const result = await runTurnNoDocker({
    prompt: "Echo: opencode agent non-docker test",
    firstTurn: true,
  });

  assert.equal(result.exitCode, 0, `echo agent failed with stderr: ${result.stderr}`);
  assert.ok(result.agentSessionId, "Should discover agentSessionId from turn 1 stream");

  const textEvents = result.events.filter((e) => e.type === "text");
  assert.ok(textEvents.length > 0, "Should contain at least one text response event");
  const fullText = textEvents.map((e) => e.text).join("");
  assert.ok(
    fullText.includes("Echo: Echo: opencode agent non-docker test"),
    `Text response should echo the prompt. Got: "${fullText}"`,
  );

  const resultEvents = result.events.filter((e) => e.type === "result");
  assert.ok(resultEvents.length > 0, "Should contain a result event");
  assert.equal(resultEvents[0].subtype, "stop");
  assert.equal(resultEvents[0].isError, false);
});

test("echo execution without Docker - Turn 2 session continuity", async () => {
  // Turn 1
  const turn1 = await runTurnNoDocker({
    prompt: "Remember this codeword: PINEAPPLE_EXPRESS",
    firstTurn: true,
  });

  assert.equal(turn1.exitCode, 0, `Turn 1 failed: ${turn1.stderr}`);
  const sessionId = turn1.agentSessionId;
  assert.ok(sessionId, "Turn 1 must return session id");

  // Turn 2
  const turn2 = await runTurnNoDocker({
    prompt: "What was the codeword I gave you?",
    agentSessionId: sessionId,
    firstTurn: false,
  });

  assert.equal(turn2.exitCode, 0, `Turn 2 failed: ${turn2.stderr}`);
  assert.equal(turn2.agentSessionId, sessionId, "Turn 2 should retain the same session ID");

  const textEvents = turn2.events.filter((e) => e.type === "text");
  const responseText = textEvents.map((e) => e.text).join("");
  // Echo agent echoes back the prompt itself, not the history.
  assert.ok(
    responseText.includes("What was the codeword I gave you?"),
    `Turn 2 should echo the prompt. Response was: "${responseText}"`,
  );
});

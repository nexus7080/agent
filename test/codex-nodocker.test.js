/**
 * Codex adapter unit tests. No Docker, no network, no credential.
 *
 * The normalize() fixtures are REAL lines captured from codex-cli 0.147.0 run
 * against a stub Responses endpoint — not hand-written guesses at the schema.
 * If a codex upgrade changes the event shape, these are what should fail.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as codexAdapter from "../src/agents/codex.js";
import { config } from "../src/config.js";

const SESSION_ID = "deadbeef-0000-4000-8000-000000000000";

const fileNamed = (name) =>
  codexAdapter.files(SESSION_ID).find((f) => f.path.endsWith(name));

test("codex adapter - env()", () => {
  const env = codexAdapter.env();
  assert.ok(Array.isArray(env));
  // State must live on the per-session volume or resume breaks after a reap.
  assert.ok(env.some((e) => e === `CODEX_HOME=${config.paths.codexHome}`));
  // Codex authenticates from auth.json, so no key belongs in the environment.
  assert.ok(!env.some((e) => e.startsWith("OPENAI_API_KEY=")));
});

test("codex adapter - config.toml forces the subscription path through the proxy", () => {
  const file = fileNamed("config.toml");
  assert.equal(file.path, `${config.paths.codexHome}/config.toml`);

  const toml = file.content;
  assert.match(toml, /^model_provider = "auth-proxy"$/m);
  assert.match(toml, /^\[model_providers\.auth-proxy\]$/m);
  // "responses" is the only wire protocol codex 0.147 speaks.
  assert.match(toml, /^wire_api = "responses"$/m);
  // Subscription auth (auth.json) rather than a per-token-billed API key.
  assert.match(toml, /^requires_openai_auth = true$/m);
  // The load-bearing one: left true, codex dials wss://chatgpt.com directly
  // and the proxy — and therefore the credential boundary — is bypassed.
  assert.match(toml, /^supports_websockets = false$/m);

  // The session id is in the URL because codex cannot send a custom header on
  // this route; it is how auth-proxy attributes quota.
  assert.ok(
    toml.includes(`base_url = "${config.proxies.chatgptBaseUrl}/${SESSION_ID}"`),
    `base_url should carry the session id, got: ${toml}`,
  );
});

test("codex adapter - auth.json puts codex in ChatGPT mode with no credential", () => {
  const file = fileNamed("auth.json");
  assert.equal(file.path, `${config.paths.codexHome}/auth.json`);

  const auth = JSON.parse(file.content);
  // Anything but "chatgpt" and codex takes the API-key path instead.
  assert.equal(auth.auth_mode, "chatgpt");
  assert.equal(auth.OPENAI_API_KEY, null);
  // Placeholders only. auth-proxy substitutes the real ones outside the box.
  assert.equal(auth.tokens.access_token, "placeholder-injected-at-proxy");
  assert.equal(auth.tokens.refresh_token, "placeholder-injected-at-proxy");

  // Codex parses id_token as a JWT to learn the account, so it has to be
  // well-formed even though every claim in it is a dummy.
  const [, payload] = auth.tokens.id_token.split(".");
  assert.equal(auth.tokens.id_token.split(".").length, 3);
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  assert.equal(claims["https://api.openai.com/auth"].chatgpt_account_id, "placeholder-account");
  // Far-future expiry: codex refreshes a login it thinks is stale, and
  // refreshing a placeholder would fail.
  assert.ok(claims.exp > Date.now() / 1000 + 300 * 24 * 3600);

  // last_refresh is stamped now, for the same reason.
  assert.ok(Date.now() - Date.parse(auth.last_refresh) < 60_000);
});

test("codex adapter - buildArgv() turn 1 vs resume", () => {
  const argv1 = codexAdapter.buildArgv({
    prompt: "Hello world",
    agentSessionId: null,
    firstTurn: true,
    model: "gpt-5.6-terra",
  });

  assert.deepEqual(argv1.slice(0, 2), ["codex", "exec"]);
  assert.ok(!argv1.includes("resume"));
  assert.ok(argv1.includes("--json"));
  assert.ok(argv1.includes("--skip-git-repo-check"));
  assert.ok(argv1.includes("--dangerously-bypass-approvals-and-sandbox"));
  // The model comes from the session, not from config: there is no default.
  assert.equal(argv1[argv1.indexOf("--model") + 1], "gpt-5.6-terra");
  // The prompt is the final positional and is never interpolated into a shell.
  assert.equal(argv1.at(-1), "Hello world");

  const argv2 = codexAdapter.buildArgv({
    prompt: "Follow up",
    agentSessionId: "019fe165-18c7-7dd2-92dc-335b94726104",
    firstTurn: false,
    model: "gpt-5.6-terra",
  });

  assert.deepEqual(argv2.slice(0, 3), ["codex", "exec", "resume"]);
  // `codex exec resume [OPTIONS] [SESSION_ID] [PROMPT]` — clap rejects flags
  // that trail the positionals, so ordering is load-bearing.
  assert.deepEqual(argv2.slice(-2), ["019fe165-18c7-7dd2-92dc-335b94726104", "Follow up"]);
  assert.ok(argv2.indexOf("--model") < argv2.length - 2);
});

test("codex adapter - buildArgv() falls back to a fresh thread with no session id", () => {
  // A session reconciled from Docker labels after an orchestrator restart has
  // lost the thread id, so it must start over rather than pass `resume` a
  // missing positional and exit 2.
  const argv = codexAdapter.buildArgv({
    prompt: "hi",
    agentSessionId: null,
    firstTurn: false,
    model: "gpt-5.6-terra",
  });
  assert.ok(!argv.includes("resume"));
  assert.equal(argv.at(-1), "hi");
});

test("codex adapter - normalize() reports the thread id", () => {
  const [event] = codexAdapter.normalize(
    `{"type":"thread.started","thread_id":"019fe165-18c7-7dd2-92dc-335b94726104"}`,
  );
  assert.equal(event.type, "system");
  assert.equal(event.subtype, "thread_started");
  assert.equal(event.agentSessionId, "019fe165-18c7-7dd2-92dc-335b94726104");
});

test("codex adapter - normalize() agent_message and reasoning", () => {
  const [text] = codexAdapter.normalize(
    `{"type":"item.completed","item":{"id":"item_3","type":"agent_message","text":"Done: the tool printed hello."}}`,
  );
  assert.equal(text.type, "text");
  assert.equal(text.role, "assistant");
  assert.equal(text.text, "Done: the tool printed hello.");

  const [thinking] = codexAdapter.normalize(
    `{"type":"item.completed","item":{"id":"item_1","type":"reasoning","text":"Thinking about the echo."}}`,
  );
  assert.equal(thinking.type, "thinking");
  assert.equal(thinking.text, "Thinking about the echo.");
});

test("codex adapter - normalize() splits a command into tool_use + tool_result", () => {
  const started = codexAdapter.normalize(
    `{"type":"item.started","item":{"id":"item_2","type":"command_execution","command":"/bin/bash -lc 'echo hello-from-tool > out.txt'","aggregated_output":"","exit_code":null,"status":"in_progress"}}`,
  );
  assert.equal(started.length, 1);
  assert.equal(started[0].type, "tool_use");
  assert.equal(started[0].id, "item_2");
  assert.equal(started[0].input.command, "/bin/bash -lc 'echo hello-from-tool > out.txt'");

  const completed = codexAdapter.normalize(
    `{"type":"item.completed","item":{"id":"item_2","type":"command_execution","command":"/bin/bash -lc 'echo hi'","aggregated_output":"hi\\n","exit_code":0,"status":"completed"}}`,
  );
  assert.equal(completed.length, 1);
  assert.equal(completed[0].type, "tool_result");
  // Same id as the tool_use, which is what lets a client pair them up.
  assert.equal(completed[0].id, "item_2");
  assert.equal(completed[0].isError, false);
  assert.equal(completed[0].content, "hi\n");

  const failed = codexAdapter.normalize(
    `{"type":"item.completed","item":{"id":"item_9","type":"command_execution","command":"false","aggregated_output":"","exit_code":1,"status":"completed"}}`,
  );
  assert.equal(failed[0].isError, true);
});

test("codex adapter - normalize() turn.completed and turn.failed", () => {
  const [result] = codexAdapter.normalize(
    `{"type":"turn.completed","usage":{"input_tokens":200,"cached_input_tokens":80,"cache_write_input_tokens":0,"output_tokens":40,"reasoning_output_tokens":10}}`,
  );
  assert.equal(result.type, "result");
  assert.equal(result.isError, false);
  assert.equal(result.usage.input_tokens, 200);
  // Codex reports tokens, never money.
  assert.equal(result.totalCostUsd, null);

  const failed = codexAdapter.normalize(
    `{"type":"turn.failed","error":{"message":"stream disconnected before completion"}}`,
  );
  // Both an error (uniform across agents) and a result (so a client watching
  // for end-of-turn still gets one).
  assert.deepEqual(
    failed.map((e) => e.type),
    ["error", "result"],
  );
  assert.equal(failed[0].message, "stream disconnected before completion");
  assert.equal(failed[1].isError, true);
});

test("codex adapter - normalize() surfaces item-level errors", () => {
  // Codex reports non-fatal warnings this way; this exact line shows up when
  // the configured model id is unknown to it.
  const [event] = codexAdapter.normalize(
    `{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Model metadata for \`mock-model\` not found."}}`,
  );
  assert.equal(event.type, "error");
  assert.match(event.message, /Model metadata/);
});

test("codex adapter - normalize() degrades visibly, never silently", () => {
  const [notJson] = codexAdapter.normalize("Reading additional input from stdin...");
  assert.equal(notJson.type, "raw");
  assert.equal(notJson.text, "Reading additional input from stdin...");

  const [unknownEvent] = codexAdapter.normalize(`{"type":"turn.rescheduled","when":"later"}`);
  assert.equal(unknownEvent.type, "raw");
  assert.equal(unknownEvent.payload.type, "turn.rescheduled");

  const [unknownItem] = codexAdapter.normalize(
    `{"type":"item.completed","item":{"id":"item_4","type":"telepathy","thought":"?"}}`,
  );
  assert.equal(unknownItem.type, "raw");
  assert.equal(unknownItem.payload.type, "telepathy");
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  configDir,
  loadConfig,
  saveConfig,
  loadAttachments,
  saveAttachments,
  resolveConnection,
  rememberConnection,
} from "../cli/config.js";

function isolate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-config-"));
  process.env.AGENT_CONFIG_DIR = dir;
  return dir;
}

test("config - roundtrips and resolves precedence", () => {
  const dir = isolate();
  try {
    saveConfig({ server: "https://a.example", token: "t1", defaultModel: "m1" });
    assert.equal(loadConfig().server, "https://a.example");
    assert.equal(loadConfig().token, "t1");

    // flags beat env, env beats saved config
    assert.equal(resolveConnection({ server: null, token: null }).server, "https://a.example");
    process.env.AGENT_SERVER = "https://env.example";
    assert.equal(resolveConnection({ server: null, token: null }).server, "https://env.example");
    assert.equal(resolveConnection({ server: "https://flag.example", token: null }).server, "https://flag.example");
    assert.equal(resolveConnection({ server: "https://flag.example", token: null }).defaultModel, "m1");
    delete process.env.AGENT_SERVER;
  } finally {
    delete process.env.AGENT_CONFIG_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("config - rememberConnection merges, never drops existing fields", () => {
  const dir = isolate();
  try {
    saveConfig({ server: "https://a.example", token: "t1" });
    rememberConnection({ defaultModel: "m2" });
    const cfg = loadConfig();
    assert.equal(cfg.server, "https://a.example");
    assert.equal(cfg.token, "t1");
    assert.equal(cfg.defaultModel, "m2");
  } finally {
    delete process.env.AGENT_CONFIG_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("config - attachments registry roundtrips", () => {
  const dir = isolate();
  try {
    const att = { name: "web", sessionId: "id-1", agent: "opencode", model: "m", dir: "/x", manifest: {}, busy: false };
    saveAttachments({ web: att });
    const loaded = loadAttachments();
    assert.deepEqual(loaded.web, att);
  } finally {
    delete process.env.AGENT_CONFIG_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("config - configDir honors AGENT_CONFIG_DIR", () => {
  const dir = isolate();
  try {
    assert.equal(configDir(), dir);
  } finally {
    delete process.env.AGENT_CONFIG_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
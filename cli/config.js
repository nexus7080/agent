/**
 * CLI state: one config file (endpoint + token + defaults) and one registry of
 * attachments (a name → session pairing, optionally with a synced directory).
 *
 * Everything is JSON in ~/.config/agent-sandbox/. Writes are atomic (temp +
 * rename) so a Ctrl-C mid-write cannot corrupt the registry.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function configDir() {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), ".config");
  return process.env.AGENT_CONFIG_DIR ?? path.join(base, "agent-sandbox");
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function loadConfig() {
  return readJson(path.join(configDir(), "config.json"), {});
}

export function saveConfig(config) {
  writeJson(path.join(configDir(), "config.json"), config);
}

export function loadAttachments() {
  return readJson(path.join(configDir(), "attachments.json"), {});
}

export function saveAttachments(attachments) {
  writeJson(path.join(configDir(), "attachments.json"), attachments);
}

/**
 * Resolve endpoint + token from, in order: explicit flags, environment
 * (AGENT_SERVER / AGENT_TOKEN), then the saved config.
 */
export function resolveConnection({ server, token }) {
  const saved = loadConfig();
  const resolved = {
    server: server || process.env.AGENT_SERVER || saved.server || null,
    token: token || process.env.AGENT_TOKEN || saved.token || null,
    defaultAgent: saved.defaultAgent ?? null,
    defaultModel: saved.defaultModel ?? null,
  };
  return resolved;
}

export function rememberConnection({ server, token, defaultAgent, defaultModel }) {
  const cfg = loadConfig();
  const next = { ...cfg };
  if (server) next.server = server;
  if (token) next.token = token;
  if (defaultAgent) next.defaultAgent = defaultAgent;
  if (defaultModel) next.defaultModel = defaultModel;
  saveConfig(next);
}
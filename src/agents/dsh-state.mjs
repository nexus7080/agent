import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

const [action, home, ...args] = process.argv.slice(1);
const marker = join(home, ".agent-sandbox-session");
const validId = id => /^session-[a-f0-9-]{36}$/i.test(id ?? "");

async function entries(path) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return [];
  }
}

async function sessionDirectories(root, id) {
  const sessions = join(root, "sessions");
  const dirs = [];
  for (const workspace of await entries(sessions)) {
    if (!workspace.isDirectory()) continue;
    const workspacePath = join(sessions, workspace.name);
    for (const entry of await entries(workspacePath)) {
      if (entry.isDirectory() && validId(entry.name) && (!id || id === entry.name)) {
        dirs.push(join(workspacePath, entry.name));
      }
    }
  }
  return dirs;
}

async function sessionDirectory(root, id) {
  if (!validId(id)) throw new Error("invalid DSH session ID");
  const dirs = await sessionDirectories(root, id);
  if (dirs.length !== 1) throw new Error("could not locate the DSH session log");
  return dirs[0];
}

async function readLog(directory) {
  const filenames = (await entries(directory)).map(entry => entry.name)
    .filter(name => /^session(?:\.v\d+)?\.jsonl$/.test(name))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (!filenames.length) throw new Error("DSH session JSONL log is missing");
  const raw = await readFile(join(directory, filenames.at(-1)), "utf8");
  return raw.slice(0, raw.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map(line => JSON.parse(line));
}

async function recover() {
  try {
    const id = (await readFile(marker, "utf8")).trim();
    if (validId(id)) return id;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const roots = [];
  for (const directory of await sessionDirectories(home)) {
    const [header] = await readLog(directory);
    if (header?.origin !== "subagent" && validId(header?.id)) roots.push(header.id);
  }
  if (roots.length > 1) throw new Error("could not identify the active DSH conversation");
  return roots[0] ?? null;
}

async function webFork(scratch, parentId, atSeq, patch) {
  const server = spawn("dsh", [
    "--profile", "web", "--patch", patch, "--no-open", "--host", "127.0.0.1", "--port", "0",
  ], {
    env: { ...process.env, DSH_HOME: scratch },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(server, "exit");
  const timeout = AbortSignal.timeout(45_000);
  try {
    const launch = await new Promise((resolve, reject) => {
      let output = "";
      server.stdout.setEncoding("utf8").on("data", chunk => {
        output = (output + chunk).slice(-4096);
        const url = output.match(/http:\/\/127\.0\.0\.1:\d+[^\s]*[?&]token=[^\s]+/)?.[0];
        if (url) resolve(new URL(url));
      });
      exited.then(() => reject(new Error("DSH Web exited before listening")), reject);
      timeout.addEventListener("abort", () => reject(new Error("DSH fork timed out")), { once: true });
    });
    const login = await fetch(launch, { redirect: "manual", signal: timeout });
    const cookie = login.headers.get("set-cookie")?.split(";")[0];
    if (!cookie) throw new Error("DSH Web did not issue a session cookie");
    const reply = await fetch(new URL("/api/session/fork", launch.origin), {
      method: "POST",
      headers: { cookie, origin: launch.origin, "content-type": "application/json" },
      body: JSON.stringify({
        type: "client-request", method: "session/fork", rpcId: "fork",
        payload: { args: { request: { sessionId: parentId, atSeq } } },
      }),
      signal: timeout,
    });
    if (!reply.ok) throw new Error(`DSH fork failed (HTTP ${reply.status})`);
    const result = (await reply.json()).result;
    const childId = result?.value?.sessionId;
    if (!result?.ok || !validId(childId) || childId === parentId) {
      throw new Error(result?.error?.message || "DSH did not create a child session");
    }
    return childId;
  } finally {
    server.kill();
    const force = setTimeout(() => server.kill("SIGKILL"), 2000);
    try {
      await exited;
    } finally {
      clearTimeout(force);
    }
  }
}

async function fork(parentHome, parentId, boundary, patch) {
  const source = await sessionDirectory(parentHome, parentId);
  await mkdir(home, { recursive: true });
  const scratch = await mkdtemp(join(dirname(home), "dsh-fork-"));
  try {
    const scratchParent = join(scratch, relative(parentHome, source));
    await mkdir(dirname(scratchParent), { recursive: true });
    await cp(source, scratchParent, { recursive: true, filter: path => !path.endsWith("session.lock") });
    const childId = await webFork(scratch, parentId, Number(boundary), patch);
    const child = await sessionDirectory(scratch, childId);
    const destination = join(home, relative(scratch, child));
    await mkdir(dirname(destination), { recursive: true });
    await rename(child, destination);
    try {
      await cp(join(parentHome, "attachments"), join(home, "attachments"), { recursive: true });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await remember(childId);
    return childId;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function remember(id) {
  if (!validId(id)) throw new Error("invalid DSH session ID");
  await mkdir(home, { recursive: true });
  await writeFile(marker + ".tmp", id, { mode: 0o600 });
  await rename(marker + ".tmp", marker);
  return null;
}

// The headless final event covers only the last answer. Look up earlier
// clipped blocks by native turn and step, never by matching a text prefix.
async function messages(id, keys) {
  const wanted = new Set(JSON.parse(keys));
  const result = {};
  for (const { type, data } of await readLog(await sessionDirectory(home, id))) {
    if (type !== "assistant/message") continue;
    const key = `${data.turn}:${data.step}`;
    if (!wanted.has(key)) continue;
    result[key] = data.message.content.filter(block => block.type === "text").map(block => block.text);
  }
  return result;
}

const operations = { recover, remember, fork, messages };
console.log(JSON.stringify(await operations[action](...args)));

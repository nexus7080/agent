// Runs inside the destination sandbox. The short-lived server reads only
// that sandbox's private OpenCode state.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const [sessionId, messageID, importPath] = process.argv.slice(1);
const run = promisify(execFile);
const timeout = 30_000;
const scratch = await mkdtemp(join(tmpdir(), "opencode-fork-"));
const env = { ...process.env, XDG_DATA_HOME: scratch };
const branchPath = join(scratch, "branch.json");

async function importSession(path, env) {
  try {
    await run("opencode", ["--pure", "import", path], { env, timeout, killSignal: "SIGKILL" });
  } catch (error) {
    const detail = error.killed ? "timed out" : error.stderr?.trim() || error.message;
    throw new Error(`OpenCode session import failed: ${detail}`);
  }
}

try {
  await importSession(importPath, env);
  const fork = await forkSession();
  if (!/^ses_[a-zA-Z0-9]+$/.test(fork.id) || fork.id === sessionId) {
    throw new Error("OpenCode did not return a new session identity");
  }
  // Only the cut history is imported into the destination's permanent state.
  await using output = await open(branchPath, "w", 0o600);
  const exporter = spawn("opencode", ["--pure", "export", fork.id], {
    env,
    stdio: ["ignore", output.fd, "inherit"],
    signal: AbortSignal.timeout(timeout),
    killSignal: "SIGKILL",
  });
  const [code] = await once(exporter, "exit");
  if (code !== 0) throw new Error("OpenCode could not export the fork");
  await importSession(branchPath, process.env);
  console.log(JSON.stringify(fork));
} finally {
  await rm(scratch, { recursive: true, force: true });
}

async function forkSession() {
  const server = spawn("opencode", ["--pure", "serve", "--hostname", "127.0.0.1", "--port", "0"], {
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(server, "exit");
  const deadline = AbortSignal.timeout(timeout);
  try {
    const url = await new Promise((resolve, reject) => {
      let output = "";
      server.stdout.setEncoding("utf8").on("data", (chunk) => {
        output += chunk;
        const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
        if (url) resolve(url);
      });
      exited.then(() => reject(new Error("OpenCode server exited before listening")), reject);
      deadline.addEventListener("abort", () => reject(deadline.reason), { once: true });
    });
    const response = await fetch(`${url}/session/${encodeURIComponent(sessionId)}/fork`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageID }),
      signal: deadline,
    });
    if (!response.ok) throw new Error(`OpenCode fork failed (HTTP ${response.status})`);
    return await response.json();
  } finally {
    server.kill();
    const kill = setTimeout(() => server.kill("SIGKILL"), 1000);
    try {
      await exited;
    } finally {
      clearTimeout(kill);
    }
  }
}

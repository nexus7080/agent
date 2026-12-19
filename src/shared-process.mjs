// Each shared agent turn has its own process group inside the workspace worker,
// so cancellation can stop that turn without stopping the shared container.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const [mode, pidFile, program, ...args] = process.argv.slice(1);
const cancelled = pidFile + ".cancelled";

function killGroup(pid) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

if (mode === "cancel") {
  writeFileSync(cancelled, "", { mode: 0o600 });
  let pid;
  try {
    pid = Number(readFileSync(pidFile, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (Number.isSafeInteger(pid) && pid > 1) killGroup(pid);
} else {
  try {
    if (existsSync(cancelled)) {
      process.exitCode = 1;
    } else {
      const child = spawn(program, args, { stdio: "inherit", detached: true });
      const done = once(child, "close");
      if (child.pid) {
        writeFileSync(pidFile, String(child.pid), { mode: 0o600 });
        if (existsSync(cancelled)) killGroup(child.pid);
      }
      const [code] = await done;
      process.exitCode = code ?? 1;
    }
  } finally {
    rmSync(pidFile, { force: true });
    rmSync(cancelled, { force: true });
  }
}

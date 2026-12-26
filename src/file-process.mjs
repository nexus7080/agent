// Runs inside the sandbox as the configured sandbox user. Walk one component
// at a time with O_NOFOLLOW. Pin the directory with chdir before accessing
// children so a concurrent rename cannot redirect a checked path via a link.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import path from "node:path";

const [operation, root, relative] = process.argv.slice(1);
const { O_RDONLY, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK, O_WRONLY, O_CREAT } = fs.constants;
const invalid = () => { throw Object.assign(new Error("invalid path"), { code: "EINVAL" }); };

function descend(parts, create) {
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") invalid();
    if (create) {
      try { fs.mkdirSync(part); } catch (e) { if (e.code !== "EEXIST") throw e; }
    }
    const fd = fs.openSync(part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    try { process.chdir("/proc/self/fd/" + fd); } finally { fs.closeSync(fd); }
  }
}

function upload(input) {
  // The orchestrator sends a validated manifest followed by raw file bytes.
  const newline = input.indexOf(10);
  if (newline < 0) invalid();
  const entries = JSON.parse(input.subarray(0, newline));
  let offset = newline + 1;
  if (entries.reduce((end, e) => end + e.size, offset) !== input.length) invalid();
  const base = fs.openSync(".", O_DIRECTORY);
  for (const { name, size, directory, mode, mtime } of entries) {
    process.chdir("/proc/self/fd/" + base);
    const parts = name.split("/");
    const file = directory ? null : parts.pop();
    descend(parts, true);
    if (directory) continue;
    if (!file || file === "." || file === "..") invalid();
    const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK, mode);
    try {
      if (!fs.fstatSync(fd).isFile()) invalid();
      fs.ftruncateSync(fd);
      fs.writeFileSync(fd, input.subarray(offset, offset + size));
      if (mtime != null) fs.futimesSync(fd, mtime, mtime);
      offset += size;
    } finally { fs.closeSync(fd); }
  }
  fs.closeSync(base);
}

async function download() {
  const parts = relative.split("/");
  const name = parts.pop() || ".";
  descend(parts, false);
  if (name === "..") invalid();
  const fd = fs.openSync(name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  const stat = fs.fstatSync(fd);
  if (!stat.isDirectory() && !stat.isFile()) invalid();
  if (operation === "get") {
    if (stat.isDirectory()) throw Object.assign(new Error(), { code: "EISDIR" });
    await pipeline(fs.createReadStream(null, { fd }), process.stdout);
    return;
  }
  // Pass only the pinned file or directory to the subprocess. Recursive
  // archives use tar's default handling of links (never dereference them).
  const options = { stdio: ["ignore", "inherit", "inherit", fd] };
  let result;
  if (operation === "ls") {
    if (stat.isDirectory()) {
      process.chdir("/proc/self/fd/" + fd);
      result = spawnSync("ls", ["-la", "."], options);
    } else {
      result = spawnSync("ls", ["-lL", "/proc/self/fd/3"], { ...options, stdio: ["ignore", "pipe", "inherit", fd] });
      process.stdout.write(result.stdout.toString().replace("/proc/self/fd/3", () => name));
    }
  } else {
    const base = path.basename(path.join(root, relative)).replace(/[\\&|]/g, "\\$&");
    const args = stat.isDirectory()
      ? ["-C", "/proc/self/fd/3", "--transform=flags=r;s|^\\.|" + base + "|", "."]
      : ["-C", "/proc/self/fd", "--dereference", "--transform=s|^3$|" + base + "|", "3"];
    result = spawnSync("tar", ["-cf", "-", ...args], options);
  }
  fs.closeSync(fd);
  if (result.status !== 0) throw new Error("file command failed");
}

try {
  const input = operation === "put" ? await buffer(process.stdin) : null;
  process.chdir("/");
  descend(root.split("/"), false);
  if (input) {
    descend(relative.split("/"), true);
    upload(input);
  } else await download();
} catch (error) {
  console.error("file-error:" + (error.code || "EIO"));
  process.exitCode = 1;
}

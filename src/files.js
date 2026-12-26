import tar from "tar-stream";
import { readFileSync } from "node:fs";
import path from "node:path/posix";
import { PassThrough } from "node:stream";
import { buffer } from "node:stream/consumers";
import { config } from "./config.js";

const helper = readFileSync(new URL("./file-process.mjs", import.meta.url), "utf8");
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

export function relativePath(value) {
  if (typeof value !== "string" || value.startsWith("/") || value.includes("\0") ||
      value.split("/").includes("..") || Buffer.byteLength(value) > 4096) {
    fail(400, "invalid path or path escapes the workspace");
  }
  return path.normalize(value).replace(/\/$/, "") || ".";
}

// Decode the entire bounded upload before sending anything into the worker.
// Only plain directories and files are representable in the wire format.
export async function uploadPayload(relative, body, archive) {
  if (!Buffer.isBuffer(body) || !body.length) fail(400, "empty request body");
  const entries = [], chunks = [];
  if (archive) {
    const extract = tar.extract();
    extract.end(body);
    try {
      for await (const entry of extract) {
        const { type, name, mode, mtime, size } = entry.header;
        const clean = relativePath(name);
        const directory = type === "directory";
        if ((!directory && (type !== "file" || clean === ".")) || (directory && size)) {
          fail(400, "archive must contain only regular files and directories");
        }
        const data = await buffer(entry);
        if (data.length !== size) fail(400, "invalid archive size");
        entries.push({ name: clean, directory, size, mode: mode & 0o777, mtime: mtime?.getTime() / 1000 });
        chunks.push(data);
      }
    } catch (error) {
      if (error.status === 400) throw error;
      fail(400, "invalid tar archive");
    }
  } else {
    if (relative === ".") fail(400, "path must name a file");
    entries.push({ name: path.basename(relative), size: body.length, mode: 0o644 });
    chunks.push(body);
    relative = path.dirname(relative);
  }
  return { relative, input: Buffer.concat([Buffer.from(JSON.stringify(entries) + "\n"), ...chunks]) };
}

// Docker multiplexes binary stdout and stderr. Keep data binary and apply
// backpressure while a client downloads a large file or workspace archive.
export async function* fileOutput(container, operation, root, relative, input) {
  const exec = await container.exec({
    Cmd: ["node", "--input-type=module", "-e", helper, "--", operation, root, relative],
    User: config.sandbox.user, WorkingDir: "/", Tty: false,
    AttachStdin: !!input, AttachStdout: true, AttachStderr: true,
  });
  const socket = await exec.start({ hijack: true, stdin: !!input });
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let errors = "";
  stderr.setEncoding("utf8").on("data", data => { errors = (errors + data).slice(-4096); });
  socket.on("error", err => stdout.destroy(err));
  socket.on("end", () => stdout.end());
  socket.on("close", () => { if (!socket.readableEnded) stdout.destroy(new Error("file stream interrupted")); });
  container.modem.demuxStream(socket, stdout, stderr);
  try {
    if (input) socket.end(input);
    for await (const chunk of stdout) {
      socket.pause();
      yield chunk;
      socket.resume();
    }
    const info = await exec.inspect();
    if (info.ExitCode !== 0 || errors.includes("file-error:")) {
      if (/file-error:ENOENT/.test(errors)) fail(404, "path not found in workspace");
      if (/file-error:EISDIR/.test(errors)) fail(400, "path is a directory; retry with tar=1 to download it");
      if (/file-error:(ELOOP|ENOTDIR|EINVAL|ENAMETOOLONG)/.test(errors)) fail(400, "invalid path or symbolic link");
      if (/file-error:(EACCES|EPERM|EROFS)/.test(errors)) fail(403, "permission denied");
      fail(500, "sandbox file operation failed");
    }
  } finally {
    socket.destroy();
  }
}

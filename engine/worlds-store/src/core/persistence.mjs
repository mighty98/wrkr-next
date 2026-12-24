import { syncDirectory } from "@thewrkr/worlds-core/core/host-platform";
import fs from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
export const digest = (value) =>
  `sha256:${createHash("sha256")
    .update(
      typeof value === "string" || Buffer.isBuffer(value)
        ? value
        : JSON.stringify(value),
    )
    .digest("hex")}`;
export function atomicWrite(file, value, { maxBytes } = {}) {
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0))
    throw new Error("Invalid atomic record byte ceiling");
  // Serialization can fail; do it before creating any filesystem obligation.
  const serialized = JSON.stringify(value, null, 2);
  if (serialized === undefined) throw new Error("Atomic record must be JSON serializable");
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (maxBytes !== undefined && bytes > maxBytes)
    throw Object.assign(new Error("Atomic record exceeds byte ceiling"), {
      code: "RECORD_BYTES_FULL", details: { bytes, maxBytes },
    });
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  let identity, closed = false, published = false;
  try {
    identity = fs.fstatSync(fd);
    fs.writeFileSync(fd, serialized);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    closed = true;
    fs.renameSync(tmp, file);
    published = true;
    syncDirectory(path.dirname(file));
  } catch (error) {
    if (!closed) {
      try { fs.closeSync(fd); } catch (closeError) { error.closeError = closeError.message; }
    }
    // A failed publication must not leak our partial record. Never remove a
    // substituted path or roll back a rename whose directory sync failed.
    if (!published && identity) {
      try {
        const current = fs.lstatSync(tmp);
        if (!current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino)
          throw new Error("Atomic temporary record identity changed");
        fs.unlinkSync(tmp);
      } catch (cleanupError) {
        if (cleanupError.code !== "ENOENT") error.cleanupError = cleanupError.message;
      }
    }
    throw error;
  }
}
export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw e;
  }
}
export function exclusiveLock(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, "daemon.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid }));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const old = readJson(file, {});
      if (!Number.isInteger(old.pid))
        throw new Error("Invalid daemon lock; manual recovery required");
      try {
        process.kill(old.pid, 0);
      } catch (error) {
        if (error.code === "ESRCH") {
          fs.unlinkSync(file);
          continue;
        }
        throw error;
      }
      throw new Error("the wrkr directory already has a live daemon");
    }
  }
  throw new Error("Cannot acquire daemon lock");
}
export function identifier(value, label = "id") {
  if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,47}$/.test(value))
    throw new Error(`Invalid ${label}`);
  return value;
}
export async function digestFile(file) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return `sha256:${hash.digest("hex")}`;
}

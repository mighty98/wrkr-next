import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { EffectiveExecutionClosureV1, ExecutionTreeCommitmentV1 } from "../contracts.js";

export type ExecutionTreeEntry =
  | { path: string; kind: "directory"; mode: number }
  | { path: string; kind: "symlink"; mode: number; target: string }
  | { path: string; kind: "file"; mode: number; bytes: number; sha256: string };

export interface ExecutionTreeProgress {
  phase: "inventory" | "hashing" | "commitment" | "complete";
  entriesSeen: number; filesSeen: number; filesHashed: number; bytesHashed: number; totalBytes: number | null;
}
type ProgressObserver = (progress: ExecutionTreeProgress) => Promise<void>;

export function composeEffectiveExecutionClosure(input: Omit<EffectiveExecutionClosureV1, "compositionSha256">): EffectiveExecutionClosureV1 {
  return { ...input, compositionSha256: digest(canonical(input)) };
}

/**
 * Hash the exact finite filesystem tree that will be mounted into a
 * certifying process.  The walk does not follow symlinks, rejects special
 * files, binds empty directories and executable modes, and hashes file bytes
 * with bounded parallelism.  No ignore file or language adapter can subtract
 * from this authority.
 */
export async function measureExecutionTree(rootPath: string, sourcePaths: readonly string[] = [], inventoryMode: ExecutionTreeCommitmentV1["inventoryMode"] = "complete-tree", onProgress?: ProgressObserver): Promise<ExecutionTreeCommitmentV1> {
  return (await measureExecutionTreeInventory(rootPath, sourcePaths, inventoryMode, onProgress)).commitment;
}

/** Return the canonical entry inventory behind the root commitment. Keeping
 * this explicit lets admission resolve /work paths without reopening a mutable
 * checkout: recomputing the root over these entries proves inclusion. */
export async function measureExecutionTreeInventory(rootPath: string, sourcePaths: readonly string[] = [], inventoryMode: ExecutionTreeCommitmentV1["inventoryMode"] = "complete-tree", onProgress?: ProgressObserver): Promise<{ commitment: ExecutionTreeCommitmentV1; entries: ExecutionTreeEntry[] }> {
  return await measureTree(rootPath, sourcePaths, inventoryMode, false, onProgress);
}

/** Match the complete-tree snapshot's one fixed exclusion: root Git metadata
 * is removed before mounting. Ignore files cannot exclude execution inputs. */
export async function measureCheckoutExecutionTree(rootPath: string, sourcePaths: readonly string[], onProgress?: ProgressObserver): Promise<ExecutionTreeCommitmentV1> {
  return (await measureTree(rootPath, sourcePaths, "complete-tree", true, onProgress)).commitment;
}

/** The measured copy recipe uses the same fixed root-Git exclusion and exact
 * entries as checkout commitment verification. No second discovery pass. */
export async function measureCheckoutExecutionTreeInventory(rootPath: string, sourcePaths: readonly string[], onProgress?: ProgressObserver): Promise<{commitment: ExecutionTreeCommitmentV1; entries: ExecutionTreeEntry[]}> {
  return await measureTree(rootPath, sourcePaths, "complete-tree", true, onProgress);
}

async function measureTree(rootPath: string, sourcePaths: readonly string[], inventoryMode: ExecutionTreeCommitmentV1["inventoryMode"], excludeRootGit: boolean, onProgress?: ProgressObserver): Promise<{ commitment: ExecutionTreeCommitmentV1; entries: ExecutionTreeEntry[] }> {
  const root = await realpath(rootPath);
  const pendingFiles: Array<{ path: string; full: string; mode: number; bytes: number }> = [];
  const entries: ExecutionTreeEntry[] = [];
  let filesHashed = 0, bytesHashed = 0, totalBytes: number | null = null, lastProgress = 0;
  const progress = async (phase: ExecutionTreeProgress["phase"], force = false): Promise<void> => {
    if (!onProgress || !force && performance.now() - lastProgress < 2000) return;
    lastProgress = performance.now();
    await onProgress({ phase, entriesSeen: entries.length + pendingFiles.length,
      filesSeen: pendingFiles.length, filesHashed, bytesHashed, totalBytes });
  };
  await progress("inventory", true);
  const walk = async (directory: string): Promise<void> => {
    const children = (await readdir(directory, { withFileTypes: true }))
      .filter(child => !(excludeRootGit && directory === root && child.name === ".git"))
      .sort((left, right) => left.name.localeCompare(right.name));
    // Bound both active metadata requests and retained sibling metadata. Do
    // not recursively fan out workers: a deep tree must not multiply the cap.
    for (let offset = 0; offset < children.length; offset += 64) {
      const batch = await parallelMap(children.slice(offset, offset + 64), 12, async child => {
        const full = join(directory, child.name), details = await lstat(full);
        return { full, details, path: portable(relative(root, full)),
          target: details.isSymbolicLink() ? await readlink(full) : undefined };
      });
      for (const { full, path, details, target } of batch) {
        const mode = details.mode & 0o7777;
        if (details.isDirectory()) {
          entries.push({ path, kind: "directory", mode });
          await walk(full);
        } else if (details.isFile()) {
          pendingFiles.push({ path, full, mode, bytes: details.size });
        } else if (details.isSymbolicLink()) {
          entries.push({ path, kind: "symlink", mode, target: target! });
        } else {
          throw new Error(`Effective execution closure contains unsupported entry '${path}'.`);
        }
      }
      await progress("inventory");
    }
  };
  await walk(root);
  totalBytes = pendingFiles.reduce((sum, file) => sum + file.bytes, 0);
  await progress("hashing", true);
  const fileEntries = await parallelMap(pendingFiles, 12, async ({ path, full, mode, bytes }): Promise<ExecutionTreeEntry> => {
    const sha256 = await hashFile(full, bytes);
    filesHashed++; bytesHashed += bytes;
    await progress("hashing");
    return { path, kind: "file", mode, bytes, sha256 };
  });
  await progress("commitment", true);
  // Repository-sized inventories exceed V8's function-argument limit. Append
  // without turning every file into an argument to one call.
  for (const entry of fileEntries) entries.push(entry);
  entries.sort((left, right) => left.path.localeCompare(right.path));
  const commitment = commitExecutionTreeEntries(entries, sourcePaths, inventoryMode);
  if (onProgress) await onProgress({ phase: "complete", entriesSeen: entries.length,
    filesSeen: fileEntries.length, filesHashed, bytesHashed, totalBytes });
  return { commitment, entries };
}

/** Recompute a measured inventory without reading a mutable checkout. Same
 * canonical algorithm as measurement; rejects ambiguous path/type metadata. */
export function commitExecutionTreeEntries(entries: readonly ExecutionTreeEntry[], sourcePaths: readonly string[],
  inventoryMode: ExecutionTreeCommitmentV1["inventoryMode"]): ExecutionTreeCommitmentV1 {
  const normalizedSources = new Set(sourcePaths.map(cleanPath)), sourceAncestors = new Set<string>();
  for (const path of normalizedSources) {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index++) sourceAncestors.add(parts.slice(0, index).join("/"));
  }
  let previous: string | null = null, fileCount = 0, totalBytes = 0;
  const directories = new Set<string>();
  for (const entry of entries) {
    if (typeof entry.path !== "string" || cleanPath(entry.path) !== entry.path || entry.path.includes("\0")
      || previous !== null && previous.localeCompare(entry.path) >= 0
      || !Number.isSafeInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o7777) throw new Error("Invalid or unordered execution inventory entry.");
    const parent = entry.path.slice(0, entry.path.lastIndexOf("/"));
    if (entry.path.includes("/") && !directories.has(parent)) throw new Error("Execution inventory omits a required parent directory.");
    if (entry.kind === "directory") directories.add(entry.path);
    else if (entry.kind === "file") {
      if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || !/^[a-f0-9]{64}$/u.test(entry.sha256)) throw new Error("Invalid measured file entry.");
      fileCount++; totalBytes += entry.bytes;
      if (!Number.isSafeInteger(totalBytes)) throw new Error("Execution inventory byte count exceeds exact integer accounting.");
    } else if (entry.kind !== "symlink" || typeof entry.target !== "string" || entry.target.includes("\0")) throw new Error("Invalid execution inventory entry kind or link target.");
    previous = entry.path;
  }
  return {inventoryMode, rootSha256: digestEntries(entries),
    auxiliarySha256: digestEntries(entries, entry => !normalizedSources.has(entry.path) && !(entry.kind === "directory" && sourceAncestors.has(entry.path))),
    entryCount: entries.length, fileCount, totalBytes};
}

async function hashFile(path: string, expectedBytes: number): Promise<string> {
  // Tiny dependency files dominate repository inventories. Avoid a stream's
  // event/buffer machinery, but never let a concurrently growing file turn a
  // bounded metadata observation into an unbounded readFile allocation.
  if (expectedBytes <= 64 * 1024) {
    const handle = await open(path, "r");
    try {
      const buffer = Buffer.allocUnsafe(expectedBytes + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const read = await handle.read(buffer, bytes, buffer.length - bytes, null);
        if (read.bytesRead === 0) break;
        bytes += read.bytesRead;
      }
      if (bytes !== expectedBytes) throw new Error("Execution input size changed while its content was being measured.");
      return createHash("sha256").update(buffer.subarray(0, bytes)).digest("hex");
    } finally {
      // Settle only after descriptor closure, including mismatch/read failure.
      await handle.close();
    }
  }
  return await new Promise((resolvePromise, reject) => {
    const hash = createHash("sha256"), stream = createReadStream(path);
    let bytes = 0, result: string | null = null, failure: Error | null = null;
    stream.on("data", (chunk) => { bytes += chunk.length; hash.update(chunk); });
    stream.once("error", error => { failure = error; });
    stream.once("end", () => { result = hash.digest("hex"); });
    // EOF is not descriptor closure. Settle only after autoClose so the worker
    // drain really precedes snapshot cleanup, including read/open failures.
    stream.once("close", () => {
      if (failure) reject(failure);
      else if (result === null) reject(new Error("Execution input stream closed before complete measurement."));
      else if (bytes !== expectedBytes) reject(new Error("Execution input size changed while its content was being measured."));
      else resolvePromise(result);
    });
  });
}

async function parallelMap<T, R>(values: readonly T[], concurrency: number, work: (value: T) => Promise<R>): Promise<R[]> {
  const output = new Array<R>(values.length); let cursor = 0, failed = false, failure: unknown;
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (!failed && cursor < values.length) {
      const index = cursor; cursor += 1;
      try { output[index] = await work(values[index]!); }
      catch (error) { if (!failed) { failed = true; failure = error; } }
    }
  }));
  // Drain in-flight reads before the caller can remove a failed snapshot.
  if (failed) throw failure;
  return output;
}

function cleanPath(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//u, "");
  if (!normalized || normalized.startsWith("/") || normalized.split("/").some((part) => !part || part === "." || part === "..")) throw new Error(`Invalid execution-closure path '${path}'.`);
  return normalized;
}
function portable(path: string): string { return path.split(sep).join("/"); }
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
/** Preserve the exact canonical JSON array bytes without cloning every entry
 * or retaining a repository-sized serialized string and auxiliary array. */
function digestEntries(entries: readonly ExecutionTreeEntry[], include: (entry: ExecutionTreeEntry) => boolean = () => true): string {
  const hash = createHash("sha256");
  hash.update("[");
  let first = true;
  for (const entry of entries) {
    if (!include(entry)) continue;
    if (!first) hash.update(",");
    hash.update(canonical(entry));
    first = false;
  }
  return hash.update("]").digest("hex");
}
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])); return value; }

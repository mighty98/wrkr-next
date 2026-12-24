import { createHash } from "node:crypto";
import { lstat, readFile, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { privateMode } from "../host-platform.js";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { ExecutionTreeCommitmentV1 } from "../contracts.js";
import { commitExecutionTreeEntries, type ExecutionTreeEntry } from "./execution-closure.js";

export interface ExecutionInputManifestReference {
  artifact: string;
  sha256: string;
  bytes: number;
}

export interface ExecutionInputInventory {
  executionTree: ExecutionTreeCommitmentV1;
  sourcePaths: string[];
  entries: ExecutionTreeEntry[];
}

/** Filesystem inclusion only. Required paths come from the caller's impact
 * analysis; this does not certify that that analysis is complete or that a
 * reduced execution has equivalent behavior. */
export function verifyExecutionInputSubset(reference: ExecutionInputInventory, selected: ExecutionInputInventory,
  requiredPaths: readonly string[]) {
  for (const inventory of [reference, selected]) {
    if (!isDeepStrictEqual(commitExecutionTreeEntries(inventory.entries, inventory.sourcePaths,
      inventory.executionTree.inventoryMode), inventory.executionTree)) throw new Error("Inventory commitment mismatch.");
    const paths = new Set(inventory.entries.map(entry => entry.path));
    if (new Set(inventory.sourcePaths).size !== inventory.sourcePaths.length
      || inventory.sourcePaths.some(path => !paths.has(path))) throw new Error("Invalid inventory source partition.");
  }
  if (reference.executionTree.inventoryMode !== "complete-tree") throw new Error("Subset reference must be a complete tree.");
  const referenceEntries = new Map(reference.entries.map(entry => [entry.path, entry]));
  const selectedPaths = new Set(selected.entries.map(entry => entry.path));
  for (const entry of selected.entries) {
    if (!isDeepStrictEqual(referenceEntries.get(entry.path), entry)) throw new Error(`Selected input differs from reference: ${entry.path}`);
  }
  const expectedSources = reference.sourcePaths.filter(path => selectedPaths.has(path)).sort();
  if (!isDeepStrictEqual([...selected.sourcePaths].sort(), expectedSources)) throw new Error("Subset reclassifies source inputs.");
  for (const path of requiredPaths) {
    if (!referenceEntries.has(path) || !selectedPaths.has(path)) throw new Error(`Required input missing: ${path}`);
  }
  return {claim: "byte-identical-input-subset-only" as const, certifiesBehavioralParity: false as const,
    referenceRootSha256: reference.executionTree.rootSha256, selectedRootSha256: selected.executionTree.rootSha256,
    retainedEntries: selected.entries.length, omittedEntries: reference.entries.length - selected.entries.length,
    retainedBytes: selected.executionTree.totalBytes, omittedBytes: reference.executionTree.totalBytes - selected.executionTree.totalBytes};
}

const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

/** Reuse the measured inventory; do not rescan a mutable reference tree later.
 * This reference must be carried by an authenticated execution receipt. */
export async function retainExecutionInputManifest(evidenceDirectory: string, executionTree: ExecutionTreeCommitmentV1,
  sourcePaths: string[], entries: ExecutionTreeEntry[]): Promise<ExecutionInputManifestReference> {
  // Bounded serialization: the reference inventory can contain hundreds of
  // thousands of entries. Do not allocate another repository-sized JSON string.
  function* chunks() {
    yield `{"schemaVersion":1,"executionTree":${JSON.stringify(executionTree)},"sourcePaths":${JSON.stringify(sourcePaths)},"entries":[`;
    let chunk = "", first = true;
    for (const entry of entries) {
      chunk += `${first ? "" : ","}${JSON.stringify(entry)}`; first = false;
      if (chunk.length >= 262144) { yield chunk; chunk = ""; }
    }
    yield `${chunk}]}`;
  }
  const hash = createHash("sha256"); let byteCount = 0;
  for (const chunk of chunks()) { hash.update(chunk); byteCount += Buffer.byteLength(chunk); }
  const sha256 = hash.digest("hex"), artifact = `execution-inputs-${sha256}.json`, path = join(evidenceDirectory, artifact);
  let file;
  try { file = await open(path, "wx", 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    await loadExecutionInputManifest(evidenceDirectory, {artifact, sha256, bytes: byteCount}, executionTree);
    return {artifact, sha256, bytes: byteCount};
  }
  try {
    for (const chunk of chunks()) await file.writeFile(chunk);
  } catch (error) {
    await file.close(); await unlink(path); throw error;
  }
  await file.close();
  return {artifact, sha256, bytes: byteCount};
}

export async function loadExecutionInputManifest(evidenceDirectory: string, reference: ExecutionInputManifestReference,
  expectedTreeValue: unknown) {
  const expectedTree = z.object({inventoryMode: z.enum(["complete-tree", "static-source-closure", "exact-support"]),
    rootSha256: z.string().regex(/^[a-f0-9]{64}$/u), auxiliarySha256: z.string().regex(/^[a-f0-9]{64}$/u),
    entryCount: z.number().int().nonnegative(), fileCount: z.number().int().nonnegative(), totalBytes: z.number().int().nonnegative(),
  }).strict().parse(expectedTreeValue);
  if (!/^[a-f0-9]{64}$/u.test(reference.sha256)
    || reference.artifact !== `execution-inputs-${reference.sha256}.json`
    || !Number.isSafeInteger(reference.bytes) || reference.bytes < 1) throw new Error("Invalid execution inventory coordinate.");
  const path = join(evidenceDirectory, reference.artifact), details = await lstat(path);
  if (!details.isFile() || details.isSymbolicLink() || details.size !== reference.bytes || !privateMode(details)) {
    throw new Error("Execution inventory is not the exact private regular artifact.");
  }
  const bytes = await readFile(path);
  if (digest(bytes) !== reference.sha256) throw new Error("Execution inventory bytes differ from the authenticated reference.");
  const value = JSON.parse(bytes.toString("utf8")) as {schemaVersion: number; executionTree: ExecutionTreeCommitmentV1; sourcePaths: string[]; entries: ExecutionTreeEntry[]};
  if (value.schemaVersion !== 1 || !isDeepStrictEqual(value.executionTree, expectedTree)
    || !Array.isArray(value.entries) || value.entries.length !== expectedTree.entryCount || !Array.isArray(value.sourcePaths)) {
    throw new Error("Execution inventory does not describe the authenticated tree.");
  }
  if (!isDeepStrictEqual(commitExecutionTreeEntries(value.entries, value.sourcePaths, expectedTree.inventoryMode), expectedTree)) {
    throw new Error("Execution inventory entries do not reproduce the authenticated tree commitment.");
  }
  return value;
}

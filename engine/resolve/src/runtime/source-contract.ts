import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";

/** A language/protocol adapter's source relationship, not an assertion that a
 * deployed peer executes the current checkout. Possible edges widen review;
 * their unresolved premises may never disappear at a certification boundary. */
export interface SourceContractCandidate {
  schemaVersion: 1;
  id: string;
  adapter: string;
  contractSha256: string;
  caller: SourceContractCoordinate;
  target: SourceContractCoordinate;
  evidence: Array<{ path: string; sha256: string }>;
  unresolved: ["build-parity", "service-identity"];
}

export interface SourceContractCoordinate {
  path: string;
  symbol: string;
  sha256: string;
  startLine: number;
  endLine: number;
}

export function sourceContractCandidateId(value: Omit<SourceContractCandidate, "id">): string {
  return `SOURCE-CONTRACT-${hash(JSON.stringify(stable(value)))}`;
}

export function verifySourceContractCandidate(value: SourceContractCandidate): void {
  const { id, ...body } = value;
  if (value.schemaVersion !== 1 || !value.adapter.trim() || !digest(value.contractSha256)
    || JSON.stringify(value.unresolved) !== '["build-parity","service-identity"]'
    || id !== sourceContractCandidateId(body)) throw new Error("Source contract candidate has invalid identity or erased unresolved premises.");
  for (const item of [value.caller, value.target]) {
    if (!item.symbol.trim() || !Number.isSafeInteger(item.startLine) || !Number.isSafeInteger(item.endLine)
      || item.startLine < 1 || item.endLine < item.startLine) throw new Error("Source contract candidate lacks an exact callable coordinate.");
  }
  for (const item of [value.caller, value.target, ...value.evidence]) {
    if (!digest(item.sha256) || !item.path || item.path.startsWith("/") || item.path.includes("\\")
      || item.path.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Source contract evidence must bind relative paths and exact bytes.");
  }
}

/** Run before AND after graph construction. Compiler outputs and dependency
 * evidence may be ignored by Git and therefore absent from its tree digest. */
export async function verifySourceContractInputs(workspace: string, candidates: readonly SourceContractCandidate[]): Promise<void> {
  const root = await realpath(workspace), inputs = new Map<string, string>();
  for (const candidate of candidates) {
    verifySourceContractCandidate(candidate);
    for (const item of [candidate.caller, candidate.target, ...candidate.evidence]) {
      if (inputs.has(item.path) && inputs.get(item.path) !== item.sha256) throw new Error(`Source contract inputs disagree about ${item.path}.`);
      inputs.set(item.path, item.sha256);
    }
  }
  for (const [path, expected] of inputs) {
    const absolute = await realpath(resolve(root, path));
    if (!absolute.startsWith(`${root}${sep}`)) throw new Error(`Source contract input escapes the workspace: ${path}`);
    const info = await stat(absolute);
    if (!info.isFile() || info.size > 64_000_000) throw new Error(`Source contract input is not a bounded regular file: ${path}`);
    if (hash(await readFile(absolute)) !== expected) throw new Error(`Source contract input changed: ${path}; inspect the contract at the current revision.`);
  }
}

function digest(value: string): boolean { return /^[a-f0-9]{64}$/u.test(value); }
function hash(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function stable(value: unknown): unknown { return Array.isArray(value) ? value.map(stable) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])) : value; }

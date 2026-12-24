import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const cleanPath = (value: string) => {
  if (!value || value.startsWith("/") || value.split(/[\\/]/u).some(part => !part || part === "." || part === "..")) throw new Error("Symbolic command observation has an unsafe source path.");
  return value.replaceAll("\\", "/");
};

/** Structural, source-bound external observation. It is deliberately not a
 * runtime receipt: its finite flag is false and it cannot close any gap. */
export interface WorldsSymbolicCommandLanguageObservation {
  kind: "WorldsSymbolicCommandLanguageObservation";
  version: 1;
  status: "observed-symbolic";
  source: { path: string; digest: `sha256:${string}`; ranges: Array<{ startLine: number; endLine: number; role: "parser" | "parser-bridge" | "dispatcher" }> };
  domain: { kind: "open-command-array-v1"; variables: Array<{ name: string; type: string; constraint: string }>; finite: false };
  coverage: { parser: string; bridge: string; dispatcher: string; sink: string; proven: string };
  frontier: { kind: "open-command-values"; closure: false; message: string };
}

/** Resolve representation of a source-bound symbolic language. It retains
 * openness as an explicit property, rather than turning a symbolic input
 * domain into enumerated routes, state, or provider operations. */
export interface NerveOpenDomainDescriptor {
  kind: "open-command-language";
  sourceKey: string;
  source: { path: string; sha256: string; ranges: WorldsSymbolicCommandLanguageObservation["source"]["ranges"] };
  domain: { kind: "open-command-array-v1"; variables: WorldsSymbolicCommandLanguageObservation["domain"]["variables"]; finite: false };
  coverage: WorldsSymbolicCommandLanguageObservation["coverage"];
  frontier: { kind: "open-command-values"; closure: false; message: string };
}

function validIdentifier(value: string): boolean { return /^[A-Za-z_$][\w$]*$/u.test(value); }

/**
 * Admits only the exact, intentionally-open Worlds observation against
 * current source bytes. A descriptor has no signer, no execution identity and
 * no closure field; callers cannot use it as a runtime or full-world proof.
 */
export async function adaptWorldsSymbolicCommandLanguageObservation(root: string, sourceKey: string, observation: WorldsSymbolicCommandLanguageObservation): Promise<NerveOpenDomainDescriptor> {
  if (!sourceKey || observation.kind !== "WorldsSymbolicCommandLanguageObservation" || observation.version !== 1 || observation.status !== "observed-symbolic") throw new Error("Unsupported symbolic command observation.");
  const path = cleanPath(observation.source.path);
  if (relative(root, join(root, path)).replaceAll("\\", "/") !== path) throw new Error("Symbolic command observation escapes its repository root.");
  const bytes = await readFile(join(root, path), "utf8");
  const digest = `sha256:${sha256(bytes)}`;
  if (observation.source.digest !== digest) throw new Error("Symbolic command observation source digest is stale or mismatched.");
  const roles = observation.source.ranges.map(range => range.role).sort();
  if (roles.join(",") !== "dispatcher,parser,parser-bridge" || observation.source.ranges.some(range => !Number.isInteger(range.startLine) || !Number.isInteger(range.endLine) || range.startLine < 1 || range.endLine < range.startLine || range.endLine > bytes.split("\n").length)) throw new Error("Symbolic command observation ranges are incomplete.");
  if (observation.domain.kind !== "open-command-array-v1" || observation.domain.finite !== false || observation.frontier.kind !== "open-command-values" || observation.frontier.closure !== false || ![observation.coverage.parser, observation.coverage.bridge, observation.coverage.dispatcher, observation.coverage.sink].every(validIdentifier)) throw new Error("Symbolic command observation does not preserve the required open domain.");
  if (!observation.domain.variables.length || new Set(observation.domain.variables.map(variable => variable.name)).size !== observation.domain.variables.length || observation.domain.variables.some(variable => !variable.name || !variable.type || !variable.constraint)) throw new Error("Symbolic command observation has an invalid domain declaration.");
  return Object.freeze({ kind: "open-command-language", sourceKey, source: { path, sha256: sha256(bytes), ranges: observation.source.ranges.map(range => ({ ...range })) }, domain: { kind: "open-command-array-v1" as const, variables: observation.domain.variables.map(variable => ({ ...variable })), finite: false as const }, coverage: { ...observation.coverage }, frontier: { ...observation.frontier, closure: false as const } });
}

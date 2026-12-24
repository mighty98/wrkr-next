import { parseInvocationPlan as parseSharedInvocationPlan } from "@thewrkr/worlds/invocation-plan";
import { createHash } from "node:crypto";
import { isBuiltin } from "node:module";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { setImmediate as yieldToRuntime } from "node:timers/promises";
import ts from "typescript";
import { callbackCaptureSource } from "./callback-world.js";
import type { EcmaProjectResolution, EcmaProjectResolver } from "../runtime/ecma-project-resolution.js";
import type { WorkspaceRuntimeMapping } from "../runtime/ecma-workspace-resolution.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

type MockOutcome =
  | { kind: "return"; value?: Json }
  | { kind: "return-argument"; index: number }
  | { kind: "invoke-argument"; index: number; arguments: MockNode[] }
  | { kind: "capture-argument"; index: number; path: Array<string | number>; slot: string; value?: Json }
  | { kind: "return-node"; node: MockNode }
  | { kind: "throw"; name: string; message: string; code: string | null }
  | { kind: "defer"; gate: string; outcome: TerminalMockOutcome };

type TerminalMockOutcome = Exclude<MockOutcome, { kind: "defer" }>;

type StatefulBranch =
  | { mutation: "keep" | "delete"; outcome: MockOutcome }
  | { mutation: "set"; value: Json; outcome: MockOutcome };

export type MockNode =
  | { kind: "value"; value: Json }
  | { kind: "date"; epochMilliseconds: number | null }
  | { kind: "bigint"; decimal: string }
  | { kind: "array"; items: MockNode[] }
  | { kind: "object"; properties: Record<string, MockNode> }
  | { kind: "absent"; authority: SourceOptionalAbsenceAuthorityV1 }
  | { kind: "function"; mode: "sync" | "async"; outcomes: MockOutcome[] }
  | { kind: "stateful-function"; mode: "sync" | "async"; cell: string; key: { argument: number; path: Array<string | number> }; absent: StatefulBranch; present: StatefulBranch }
  | { kind: "guard"; coordinate: string };

export function requiresCallbackScenario(spec: ModuleWorldSpec | null | undefined, argumentsOrPlan: unknown): boolean {
  const outcomeRequires = (outcome: MockOutcome): boolean => outcome.kind === "capture-argument"
    || outcome.kind === "defer" && outcomeRequires(outcome.outcome)
    || outcome.kind === "return-node" && nodeRequires(outcome.node)
    || outcome.kind === "invoke-argument" && outcome.arguments.some(nodeRequires);
  const nodeRequires = (node: MockNode): boolean => node.kind === "array" ? node.items.some(nodeRequires)
    : node.kind === "object" ? Object.values(node.properties).some(nodeRequires)
    : node.kind === "function" ? node.outcomes.some(outcomeRequires)
    : node.kind === "stateful-function" ? outcomeRequires(node.absent.outcome) || outcomeRequires(node.present.outcome) : false;
  const argumentRequires = (value: unknown): boolean => Array.isArray(value) ? value.some(argumentRequires)
    : record(value) ? "$resolveMockNode" in value ? nodeRequires(value.$resolveMockNode as MockNode) : Object.values(value).some(argumentRequires) : false;
  return Boolean(spec?.modules.some(module => Object.values(module.exports).some(nodeRequires))) || argumentRequires(argumentsOrPlan);
}

/** Necessary capability check, not reachability proof. A release cannot work
 * unless an explicit deferred control can wait on that gate. Actual ordering
 * and exercise are still checked by the runtime scheduler. */
export function validateScenarioGateDeclarations(plan: InvocationPlan, spec?: ModuleWorldSpec): void {
  const gates = new Set<string>();
  const outcome = (value: MockOutcome): void => {
    if (value.kind === "defer") { gates.add(value.gate); outcome(value.outcome); }
    else if (value.kind === "return-node") node(value.node);
    else if (value.kind === "invoke-argument") value.arguments.forEach(node);
  };
  const node = (value: MockNode): void => {
    if (value.kind === "array") value.items.forEach(node);
    else if (value.kind === "object") Object.values(value.properties).forEach(node);
    else if (value.kind === "function") value.outcomes.forEach(outcome);
    else if (value.kind === "stateful-function") { outcome(value.absent.outcome); outcome(value.present.outcome); }
  };
  const argumentsIn = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(argumentsIn);
    else if (record(value)) {
      if ("$resolveMockNode" in value) node(value.$resolveMockNode as MockNode);
      else Object.values(value).forEach(argumentsIn);
    }
  };
  spec?.modules.forEach(module => Object.values(module.exports).forEach(node));
  argumentsIn(plan);
  for (const step of plan.steps) if (step.op === "parallel") for (const action of step.schedule) {
    const gate = typeof action === "string" ? action : action.op === "release" ? action.gate : null;
    if (gate !== null && !gates.has(gate)) throw new Error(`Schedule releases gate '${gate}' without a declared deferred control. Bind an async defer outcome at the intended boundary before execution; naming a gate does not create an interruption point.`);
  }
}

export interface SourceOptionalAbsenceAuthorityV1 {
  schemaVersion: 1;
  issuer: "resolve-source-optional-contract@1";
  kind: "source-optional-property";
  path: string;
  property: string;
  sourceSha256: string;
  treeDigest: string;
  anchorSha256: string;
  hmacSha256: string;
}

export interface LocalModuleCut {
  from: string;
  specifier: string;
}

interface ModuleWorldModule {
  specifier: string;
  from?: string;
  exports: Record<string, MockNode>;
}

export interface ModuleWorldSpec {
  schemaVersion: 1 | 2;
  modules: ModuleWorldModule[];
}

/** Host-installed transport for the one proof-grade async module-mock subset.
 * The target receives neither a receipt key nor a mutable host plan. */
export interface AsyncModuleWorldTransportV1 {
  schemaVersion: 1;
  clientEnvironment: string;
  requestPath: string;
  commandId: string;
  callIndex: 0;
  mockPath: string;
  correlationNonce: string;
}

export interface ModuleWorldClosure {
  schemaVersion: 2;
  boundaryPath: string;
  sourceFiles: Array<{ path: string; sha256: string }>;
  localEdges: Array<{ from: string; specifier: string; to: string }>;
  localCuts: Array<{ from: string; specifier: string; to: string; sha256: string }>;
  projectResolutionEvidence: Array<{
    from: string;
    specifier: string;
    to: string;
    resolverSha256: string;
    compilerOptionsSha256: string;
    evidenceFiles: Array<{ path: string; sha256: string }>;
    runtimeMapping?: WorkspaceRuntimeMapping;
  }>;
  mockableImports: string[];
  resources?: { inspectedSourceBytes: number; manifestBytes: number; maxSourceBytes: number; maxManifestBytes: number };
  sha256: string;
}

export interface RuntimeImportRequirement {
  specifier: string;
  requiredExports: string[];
  namespaceBindings: string[];
  forms: Array<"default" | "dynamic" | "named" | "namespace" | "require" | "side-effect" | "re-export">;
}

export interface ModuleWorldSynthesisSource {
  path: string;
  body: string;
}

export interface ModuleWorldSynthesisResult {
  schemaVersion: 1;
  ready: boolean;
  dependencyMode: "guarded" | "installed";
  retainedInstalledImports: string[];
  closureSha256: string;
  controlsSha256: string;
  moduleMocksJson: string | null;
  draftModuleMocksJson: string;
  guardedCoordinates: string[];
  requiredExplicitControls: Array<{ coordinate: string; reason: "side-effect-or-dynamic-module" | "value-sensitive-import" }>;
  controlsContract: {
    schemaVersion: 1;
    exportShape: { specifier: string; exportName: string; node: string; from?: string };
    emptyModuleShape: { specifier: string; from?: string };
    acceptsCompleteModuleWorld: true;
  };
}

export type InvocationExpectation =
  | { outcome: "returned"; value?: Json }
  | { outcome: "threw"; name?: string; message?: string; code?: string | null };

type InvocationCall =
  | { op: "call-export"; exportName: string; arguments: Json[]; saveAs?: string }
  | { op: "call-trpc"; contractId: string; arguments: Json[] }
  | { op: "call-method"; receiver: string; methodName: string; arguments: Json[]; sourceMethod?: string }
  | { op: "call-path"; receiver: string; path: Array<string | number>; arguments: Json[] }
  | { op: "call-captured"; slot: string; arguments: Json[] };

export type InvocationParallelLane = InvocationCall & { id: string; expect: InvocationExpectation; abortSignalArgument?: number };

export type InvocationScheduleAction =
  | { op: "release"; gate: string }
  | { op: "advance-time"; milliseconds: number }
  | { op: "abort"; lane: string; reason?: string };

export type InvocationPlanStep = (
  | { id: string; op: "construct"; exportName: string; arguments: Json[]; saveAs: string }
  | ({ id: string } & InvocationCall)
  | { id: string; op: "dispose"; receiver: string; methodName: string }
  | { id: string; op: "discard"; receiver: string }
  | { id: string; op: "release-captured"; slot: string }
  | { id: string; op: "advance-time"; milliseconds: number }
  | { id: string; op: "parallel"; lanes: InvocationParallelLane[]; schedule: InvocationScheduleAction[] }
) & { expect?: InvocationExpectation };

export interface InvocationPlan {
  schemaVersion: 1 | 2;
  clock?: { startMs: number };
  steps: InvocationPlanStep[];
}

const SOURCE_EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"] as const;
const MAX_CLOSURE_BYTES = 8 * 1024 * 1024;
// Bound retained evidence independently from source bytes: many tiny modules
// or a dense import graph can have a large manifest. This is an input envelope,
// not a promise about V8 RSS or runtime cost (execution has separate limits).
const MAX_CLOSURE_MANIFEST_BYTES = 2 * 1024 * 1024;

/** A planning envelope was exhausted; no partial execution closure exists. */
export class ModuleWorldBudgetError extends Error {
  override name = "ModuleWorldBudgetError";
}

async function readModuleSource(path: string, maxBytes: number): Promise<Buffer> {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("Module-world source must be a regular file.");
    if (info.size > maxBytes) throw new ModuleWorldBudgetError(`Module-world source byte budget exceeded at '${path}' (${maxBytes} bytes remaining).`);
    const chunks: Buffer[] = [];
    let size = 0;
    // Bounded reads also handle growth between stat and read; readFile alone
    // can allocate arbitrarily past a preflight size check.
    while (true) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - size + 1));
      const { bytesRead } = await file.read(chunk);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > maxBytes) throw new ModuleWorldBudgetError(`Module-world source byte budget exceeded at '${path}'.`);
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, size);
  } finally { await file.close(); }
}

/** Inspect one module's immediate boundary without traversing initialization
 * dependencies. This is planning evidence only, never an execution closure. */
export async function inspectModuleWorldImports(boundaryAbsolute: string, workspaceAbsolute: string, projectResolver?: EcmaProjectResolver) {
  try {
  const workspace = await realpath(workspaceAbsolute);
  const boundary = await containedRealFile(boundaryAbsolute, workspace);
  if (!SOURCE_EXTENSIONS.includes(extname(boundary).toLowerCase() as typeof SOURCE_EXTENSIONS[number])) throw new Error("Direct module inspection requires an ECMAScript source file.");
  const readBounded = async (path: string): Promise<Buffer> => {
    if ((await stat(path)).size > MAX_CLOSURE_BYTES) throw new Error("Direct module inspection source exceeds its byte limit.");
    const bytes = await readFile(path);
    if (bytes.byteLength > MAX_CLOSURE_BYTES) throw new Error("Direct module inspection source grew beyond its byte limit.");
    return bytes;
  };
  const bytes = await readBounded(boundary), body = bytes.toString("utf8"), boundaryPath = portable(relative(workspace, boundary));
  const requirements = new Map(directRuntimeImportRequirements(body).map(item => [item.specifier, item]));
  const imports = [];
  const observed = new Map<string, string>([[boundary, digest(bytes)]]);
  const specifiers = directStaticImports(body);
  if (specifiers.size > 256) throw new Error("Direct module inspection exceeds 256 immediate imports.");
  for (const specifier of specifiers) {
    const requirement = requirements.get(specifier) ?? { specifier, requiredExports: [], namespaceBindings: [], forms: [] };
    const { target, projectResolution } = await resolveModuleWorldImport(boundary, workspace, specifier, requirement.forms, projectResolver);
    const targetSha256 = target ? digest(await readBounded(target)) : null;
    if (target && targetSha256) {
      const previous = observed.get(target);
      if (previous && previous !== targetSha256) throw new Error("Module target changed during direct inspection.");
      observed.set(target, targetSha256);
    }
    for (const evidence of projectResolution?.evidenceFiles ?? []) {
      const path = await containedRealFile(resolve(workspace, evidence.path), workspace);
      const previous = observed.get(path);
      if (previous && previous !== evidence.sha256) throw new Error("Module resolution metadata changed during direct inspection.");
      observed.set(path, evidence.sha256);
    }
    imports.push({ ...requirement, kind: target ? "owned" as const : isBuiltin(specifier) ? "builtin" as const : "external" as const,
      target: target ? { path: portable(relative(workspace, target)), sha256: targetSha256! } : null,
      resolution: projectResolution ?? null });
  }
  for (const [path, sha256] of observed) if (digest(await readBounded(path)) !== sha256) throw new Error("Module source changed during direct inspection; retry current bytes.");
  const result = { schemaVersion: 1 as const, kind: "module-world-direct-inspection" as const, ready: false as const, certifies: false as const,
    boundaryPath, sourceSha256: digest(bytes), imports,
    localCutCandidates: imports.flatMap(item => item.target ? [{ from: boundaryPath, specifier: item.specifier, to: item.target.path, targetSha256: item.target.sha256, requiredExports: item.requiredExports, forms: item.forms }] : []),
    note: "Immediate imports only, not a complete runtime closure or a proof of non-effect. Owned targets remain real by default. Inspect their source before choosing any explicit importer-specific cut; do not cut the logic being tested or assume module initialization is irrelevant. Re-run closure mode with the selected cuts to derive execution requirements and control contracts." };
  return { ...result, inspectionSha256: digest(JSON.stringify(result)) };
  } finally { await projectResolver?.dispose?.(); }
}

async function resolveModuleWorldImport(absolute: string, workspace: string, specifier: string, forms: readonly string[], projectResolver?: EcmaProjectResolver): Promise<{ target: string | null; projectResolution: EcmaProjectResolution | null }> {
  const path = portable(relative(workspace, absolute));
  const projectResolution = !localSpecifier(specifier) ? projectResolver?.resolve(path, specifier) ?? await projectResolver?.resolveWorkspace?.(path, specifier, forms) ?? null : null;
  if (!localSpecifier(specifier) && !projectResolution?.internal) return { target: null, projectResolution };
  if (projectResolution?.diagnostics.length) throw new Error(`Module-world project resolution for '${specifier}' from '${path}' is not exact: ${projectResolution.diagnostics.join("; ")}`);
  if (projectResolution?.internal && projectResolution.candidates.length !== 1) throw new Error(`Module-world project alias '${specifier}' from '${path}' resolves to ${projectResolution.candidates.length} tracked runtime candidates; the execution closure is ambiguous.`);
  const target = projectResolution?.internal ? await containedRealFile(resolve(workspace, projectResolution.candidates[0]!), workspace) : await resolveLocalImport(absolute, specifier, workspace);
  if (!target) throw new Error(`Module-world cannot resolve local import '${specifier}' from '${path}'. The execution closure is incomplete.`);
  return { target, projectResolution };
}

export function moduleWorldRequirements(allowedImports: Set<string>, localCuts: LocalModuleCut[] = []): Record<string, unknown> {
  return {
    schemaVersion: 2,
    directStaticImports: [...allowedImports].sort(),
    mockableImports: [...allowedImports].sort(),
    localCuts,
    rootShape: { schemaVersion: 2, modules: [
      { specifier: "<one exact mockableImports value>", exports: { namedExport: "<MockNode>" } },
      { from: "<one exact localCuts.from value>", specifier: "<its exact localCuts.specifier value>", exports: { namedExport: "<MockNode>" } },
    ] },
    mockNodes: {
      value: { kind: "value", value: "<finite plain JSON>" },
      date: { kind: "date", epochMilliseconds: "<integer within ECMAScript Date range; null means Invalid Date>" },
      bigint: { kind: "bigint", decimal: "<canonical signed decimal integer, at most 256 digits>" },
      array: { kind: "array", items: [{ kind: "value", value: false }, "<MockNode>"] },
      object: { kind: "object", properties: { method: "<MockNode>" } },
      absent: { kind: "absent", authority: "<exact object returned by source_optional_absence_authority>", meaning: "declare one source-contract-authorized absent object property; valid only inside object.properties" },
      function: { kind: "function", mode: "async", outcomes: [{ kind: "return", value: true }] },
      statefulFunction: { kind: "stateful-function", mode: "async", cell: "logical-store", key: { argument: 0, path: ["id"] }, absent: { mutation: "set", value: true, outcome: { kind: "return", value: "created" } }, present: { mutation: "keep", outcome: { kind: "return", value: "duplicate" } } },
      guard: { kind: "guard", coordinate: "<host-generated import coordinate>" },
    },
    outcomeShapes: [
      { kind: "return", meaning: "return JavaScript undefined" },
      { kind: "return", value: "<finite plain JSON>" },
      { kind: "return-argument", index: 0 },
      { kind: "invoke-argument", index: 0, arguments: [{ kind: "object", properties: { enabled: { kind: "value", value: true } } }] },
      { kind: "capture-argument", index: 1, path: [], slot: "onSave" },
      { kind: "return-node", node: { kind: "function", mode: "sync", outcomes: [{ kind: "return-argument", index: 0 }] } },
      { kind: "throw", name: "Unavailable", message: "synthetic outage", code: "E_UNAVAILABLE" },
      { kind: "defer", gate: "write-ready", outcome: { kind: "return", value: true } },
    ],
    controlledOutcomeTemplate: { $resolveControl: "<vector-id>", cases: {
      "<value-a>": { kind: "return", value: true },
      "<value-b>": { kind: "throw", name: "Unavailable", message: "synthetic outage", code: "E_UNAVAILABLE" },
    } },
    argumentMockTemplate: { $resolveMockNode: { kind: "object", properties: {
      logger: { kind: "object", properties: { error: { kind: "function", mode: "sync", outcomes: [{ kind: "return", value: null }] } } },
    } } },
    invocationPlanV2: {
      rootShape: { schemaVersion: 2, clock: { startMs: 0 }, steps: ["<one or more operation objects>"] },
      expectReturned: { outcome: "returned", value: "<optional exact finite JSON; omit to accept any returned value>" },
      expectThrew: { outcome: "threw", name: "<optional>", message: "<optional>", code: "<optional string or null>" },
      operations: {
        callExport: { id: "render", op: "call-export", exportName: "default", arguments: [], saveAs: "view", expect: { outcome: "returned" } },
        callMethod: { id: "advance", op: "call-method", receiver: "instance", methodName: "advance", arguments: [], expect: { outcome: "returned" } },
        sourceBoundMethod: { id: "advance", op: "call-method", receiver: "instance", methodName: "advance", sourceMethod: "Controller.prototype.advance", arguments: [], expect: { outcome: "returned" } },
        trpcCaller: { id: "request", op: "call-trpc", contractId: "<protocol_contract_inspect controlContract.id>", arguments: ["<raw caller context>", "<raw input>"], expect: { outcome: "returned" } },
        callPath: { id: "choose", op: "call-path", receiver: "view", path: ["onChooseOrg"], arguments: ["org-b"], expect: { outcome: "returned" } },
        callCaptured: { id: "save", op: "call-captured", slot: "onSave", arguments: ["value"], expect: { outcome: "returned" } },
        releaseCaptured: { id: "releaseSave", op: "release-captured", slot: "onSave", expect: { outcome: "returned" } },
        construct: { id: "create", op: "construct", exportName: "Controller", arguments: [], saveAs: "instance", expect: { outcome: "returned" } },
        discard: { id: "releaseView", op: "discard", receiver: "view", expect: { outcome: "returned" } },
        dispose: { id: "close", op: "dispose", receiver: "instance", methodName: "close", expect: { outcome: "returned" } },
        advanceTime: { id: "tick", op: "advance-time", milliseconds: 1000, expect: { outcome: "returned" } },
        parallel: { id: "race", op: "parallel", lanes: [
          { id: "a", op: "call-path", receiver: "view", path: ["onChooseOrg"], arguments: ["org-a"], expect: { outcome: "returned" } },
          { id: "b", op: "call-path", receiver: "view", path: ["onChooseOrg"], arguments: ["org-b"], expect: { outcome: "returned" } },
        ], schedule: [{ op: "release", gate: "b" }, { op: "release", gate: "a" }], expect: { outcome: "returned" } },
      },
      rule: "Every v2 step and every parallel lane needs expect. Every saveAs slot must later be discarded or disposed. All fields shown are exact; saveAs and exact returned value are optional only where stated.",
    },
    rules: [
      "Pass this entire object as JSON text in moduleMocksTemplateJson.",
      "Root keys are exactly schemaVersion and modules. Use schemaVersion 2 when local cuts are present; schemaVersion 1 remains accepted for external-only worlds.",
      "External module keys are exactly specifier and exports; specifier must be copied exactly from mockableImports.",
      "A local-cut module has exactly from, specifier, and exports. Copy the from/specifier pair exactly from localCuts; the production importer remains real while that one dependency edge is replaced.",
      "Every export and object property is a MockNode with an explicit kind.",
      "Plain JSON objects and object MockNodes are closed controls: reading an undeclared property aborts proof as a ResolveUndeclaredControl gap. To model a contract-permitted optional field, first call source_optional_absence_authority for the exact property and source declaration, then copy its signed authority into {kind:'absent',authority:<receipt>} inside object.properties. Model prose or a merely defensive consumer cannot authorize absence.",
      "Function outcomes are a non-empty sequence and each outcome includes every field shown for its kind; return-node safely models factories such as decorators and clients, and throw.code may be null.",
      "invoke-argument calls one function argument with host-materialized MockNode arguments; use it for selectors, callbacks, hooks, and inversion-of-control without caller-authored code.",
      "capture-argument retains the real callback at arguments[index] followed by path (an empty path selects that argument), without invoking it. It returns undefined unless an optional finite JSON value is supplied. Only v2 scenarios can capture callbacks. Later call-captured steps invoke them with undefined this; use a product-bound function when this matters. Explicit own data properties are supported; accessors and prototype traversal need a separate adapter. Each live callback slot must be release-captured before scenario completion; releasing only drops the test driver's reference and does not prove the product unsubscribed. Duplicate live slots, missing captures and leaked captures invalidate the scenario even if the product catches the control error. Capture, invocation and release are traced separately; none alone certifies exhaustive graph closure.",
      "An async function may defer one terminal outcome at a named host-owned gate. A v2 parallel plan must release every reached gate exactly once in its explicit schedule.",
      "Synchronous function nodes are constructable so imported base classes and client constructors can remain code-free controlled dependencies.",
      "A stateful-function chooses absent/present from a host-owned cell keyed by one primitive argument path. Its mutation happens before its outcome, so a thrown response can model an ambiguous post-commit failure without caller-authored code. Every transition is recorded.",
      "When an invocation argument needs a callable port, wrap one complete MockNode as {$resolveMockNode:<MockNode>}; Resolve materializes it after parsing and records calls under $arguments[index].",
      "A $resolveControl placeholder replaces one complete concrete node/outcome/value and must enumerate every frozen vector value.",
      "A guard is a host-synthesized poison dependency. Static validation permits it only where every use is interceptable; touching it aborts execution and no proof receipt may be issued.",
    ],
  };
}

/** Discover the real local source closure that will execute beneath a boundary.
 * Relative modules and resolved repository packages stay real. Only external
 * package/builtin boundaries are mockable. Missing or escaping owned edges are rejected rather than silently
 * turning a partial world into proof. */
export interface ModuleWorldDiscoveryLifecycle {
  signal?: AbortSignal;
  /** Diagnostics only; never part of source identity or proof authority. */
  onProgress?: (phase: string) => Promise<void>;
}

export async function discoverModuleWorldClosure(boundaryAbsolute: string, workspaceAbsolute: string, requestedCuts: LocalModuleCut[] = [], projectResolver?: EcmaProjectResolver, lifecycle: ModuleWorldDiscoveryLifecycle = {}): Promise<ModuleWorldClosure> {
  try {
  const checkpoint = async (phase: string): Promise<void> => {
    lifecycle.signal?.throwIfAborted();
    await lifecycle.onProgress?.(phase.slice(0, 300));
    // A resolved promise alone cannot service an MCP cancellation request.
    await yieldToRuntime(undefined, { signal: lifecycle.signal });
    lifecycle.signal?.throwIfAborted();
  };
  lifecycle.signal?.throwIfAborted();
  const workspace = await realpath(workspaceAbsolute);
  const boundary = await containedRealFile(boundaryAbsolute, workspace);
  const cutKeys = new Set(requestedCuts.map((cut) => localCutKey(cleanRelativePath(cut.from), cut.specifier)));
  if (cutKeys.size !== requestedCuts.length) throw new Error("Module-world local cut is duplicated.");
  const pending = [boundary];
  const queued = new Set([boundary]);
  const visited = new Set<string>();
  const sourceFiles: Array<{ path: string; sha256: string }> = [];
  const localEdges: Array<{ from: string; specifier: string; to: string }> = [];
  const localCuts: Array<{ from: string; specifier: string; to: string; sha256: string }> = [];
  const projectResolutionEvidence: ModuleWorldClosure["projectResolutionEvidence"] = [];
  const usedCuts = new Set<string>();
  const mockable = new Set<string>();
  let totalBytes = 0;
  // Reserve the fixed envelope; each retained record is charged before append.
  let manifestBytes = 1024 + Buffer.byteLength(portable(relative(workspace, boundary)));
  const retain = (record: unknown): void => {
    manifestBytes += Buffer.byteLength(JSON.stringify(record)) + 1;
    if (manifestBytes > MAX_CLOSURE_MANIFEST_BYTES) throw new ModuleWorldBudgetError(`Module-world manifest byte budget exceeds ${MAX_CLOSURE_MANIFEST_BYTES} bytes. Inspect mode:'direct' for explicit boundary planning; no partial closure was admitted.`);
  };

  while (pending.length) {
    const absolute = pending.pop()!;
    if (visited.has(absolute)) continue;
    await checkpoint(`module-world:source:${visited.size}:${portable(relative(workspace, absolute))}`);
    visited.add(absolute);
    const bytes = await readModuleSource(absolute, MAX_CLOSURE_BYTES - totalBytes);
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_CLOSURE_BYTES) throw new ModuleWorldBudgetError(`Module-world local source closure exceeds ${MAX_CLOSURE_BYTES} bytes.`);
    const path = portable(relative(workspace, absolute));
    const sourceRecord = { path, sha256: digest(bytes) };
    retain(sourceRecord);
    sourceFiles.push(sourceRecord);
    if (!SOURCE_EXTENSIONS.includes(extname(absolute).toLowerCase() as typeof SOURCE_EXTENSIONS[number])) continue;
    const requirements = new Map(directRuntimeImportRequirements(bytes.toString("utf8")).map(requirement => [requirement.specifier, requirement.forms]));
    for (const specifier of directStaticImports(bytes.toString("utf8"))) {
      await checkpoint(`module-world:import:${sourceFiles.length}:${path}->${specifier}`);
      const { target, projectResolution } = await resolveModuleWorldImport(absolute, workspace, specifier, requirements.get(specifier) ?? [], projectResolver);
      lifecycle.signal?.throwIfAborted();
      if (!target) { if (!mockable.has(specifier)) retain(specifier); mockable.add(specifier); continue; }
      const to = portable(relative(workspace, target));
      if (projectResolution?.internal) {
        const evidence = {
        from: path,
        specifier,
        to,
        resolverSha256: projectResolution.resolverSha256,
        compilerOptionsSha256: projectResolution.compilerOptionsSha256,
        evidenceFiles: projectResolution.evidenceFiles,
        ...(projectResolution.runtimeMapping ? { runtimeMapping: projectResolution.runtimeMapping } : {}),
        };
        retain(evidence);
        projectResolutionEvidence.push(evidence);
      }
      const cutKey = localCutKey(path, specifier);
      if (cutKeys.has(cutKey)) {
        const bytes = await readModuleSource(target, MAX_CLOSURE_BYTES - totalBytes);
        totalBytes += bytes.byteLength;
        const cut = { from: path, specifier, to, sha256: digest(bytes) };
        retain(cut);
        localCuts.push(cut);
        usedCuts.add(cutKey);
        continue;
      }
      const edge = { from: path, specifier, to };
      retain(edge);
      localEdges.push(edge);
      if (!queued.has(target)) { queued.add(target); pending.push(target); }
    }
  }
  const unusedCuts = [...cutKeys].filter((key) => !usedCuts.has(key));
  if (unusedCuts.length) throw new Error(`Module-world local cut(s) are not reachable exact runtime edges: ${unusedCuts.map((key) => { const separator = key.indexOf("\0"); return `'${key.slice(0, separator)}' -> '${key.slice(separator + 1)}'`; }).join(", ")}.`);
  sourceFiles.sort((left, right) => left.path.localeCompare(right.path));
  localEdges.sort((left, right) => `${left.from}\0${left.specifier}\0${left.to}`.localeCompare(`${right.from}\0${right.specifier}\0${right.to}`));
  localCuts.sort((left, right) => localCutKey(left.from, left.specifier).localeCompare(localCutKey(right.from, right.specifier)));
  projectResolutionEvidence.sort((left, right) => `${left.from}\0${left.specifier}\0${left.to}`.localeCompare(`${right.from}\0${right.specifier}\0${right.to}`));
  const resources = { inspectedSourceBytes: totalBytes, manifestBytes, maxSourceBytes: MAX_CLOSURE_BYTES, maxManifestBytes: MAX_CLOSURE_MANIFEST_BYTES };
  const body = { schemaVersion: 2 as const, boundaryPath: portable(relative(workspace, boundary)), sourceFiles, localEdges, localCuts, projectResolutionEvidence, mockableImports: [...mockable].sort(), resources };
  await checkpoint(`module-world:closure-complete:${sourceFiles.length}`);
  return { ...body, sha256: digest(JSON.stringify(body)) };
  } finally { await projectResolver?.dispose?.(); }
}

export function moduleWorldClosureRequirements(closure: ModuleWorldClosure): Record<string, unknown> {
  const compact = closure.sourceFiles.length > 80 || closure.localEdges.length > 160;
  return {
    ...moduleWorldRequirements(new Set(closure.mockableImports), closure.localCuts.map(({ from, specifier }) => ({ from, specifier }))),
    requiredClosedWorldImports: closure.mockableImports.filter((specifier) => !builtinImport(specifier)),
    requiredLocalCuts: closure.localCuts.map(({ from, specifier, to, sha256 }) => ({ from, specifier, to, sha256 })),
    closure: {
      sha256: closure.sha256,
      sourceFileCount: closure.sourceFiles.length,
      localEdgeCount: closure.localEdges.length,
      localCutCount: closure.localCuts.length,
      ...(closure.resources ? { resources: closure.resources } : {}),
      ...(compact ? {} : {
        realSourceFiles: closure.sourceFiles.map(({ path }) => path),
        localEdges: closure.localEdges,
      }),
      localCuts: closure.localCuts,
      sourceProjections: (closure.projectResolutionEvidence ?? []).filter(item => item.runtimeMapping?.buildParity === "unverified"),
      rule: "The listed source files, including resolved repository packages, remain real. Each explicit local cut replaces only its exact importer edge and requires a control. sourceProjections identify compiler-mapped source execution whose installed-build parity is still unverified; they are not live-runtime proof. requiredClosedWorldImports lists imports requiring controls only in fully guarded execution. Isolated installed-dependency execution retains omitted external imports as actual packages and binds their dependency bytes; missing packages require preparation. Do not invent library behavior merely to satisfy this list. Built-in Node modules remain real unless explicitly controlled. Neither mode proves installation, initialization or deployment parity from this manifest alone.",
    },
  };
}

/** Build the smallest loadable closed dependency world for one exact source
 * closure. The caller supplies semantic decisions only for imports whose value
 * matters. Every other import is a poison guard: it can be linked, but any
 * property read/call/construction aborts before a proof receipt. This makes the
 * refinement loop path-sensitive without inventing benign dependency values. */
export function synthesizeModuleWorld(
  closure: ModuleWorldClosure,
  sources: ModuleWorldSynthesisSource[],
  controlsJson = '{"schemaVersion":1,"exports":[],"emptyModules":[]}',
  dependencyMode: "guarded" | "installed" = "guarded",
): ModuleWorldSynthesisResult {
  const sourceByPath = validatedSynthesisSources(closure, sources);
  const importIndex = synthesisImportIndex(sourceByPath);
  const controls = parseSynthesisControls(closure, controlsJson);
  const modules = requiredSynthesisModules(closure, controls).filter(module =>
    dependencyMode === "guarded" || module.from !== undefined
    || controls.exports.some(control => synthesisModuleKey(control) === synthesisModuleKey(module))
    || controls.emptyModules.has(synthesisModuleKey(module)));
  const guardedCoordinates: string[] = [];
  const requiredExplicitControls: ModuleWorldSynthesisResult["requiredExplicitControls"] = [];
  const resultModules: ModuleWorldModule[] = [];

  for (const module of modules) {
    const requirements = synthesisRuntimeRequirements(module, importIndex);
    const explicit = controls.exports.filter((item) => synthesisModuleKey(item) === synthesisModuleKey(module));
    const exports: Record<string, MockNode> = {};
    const requiredExports = new Set(requirements.flatMap((item) => item.requiredExports));
    for (const control of explicit) requiredExports.add(control.exportName);
    if (!requiredExports.size) {
      if (!controls.emptyModules.has(synthesisModuleKey(module))) {
        requiredExplicitControls.push({ coordinate: synthesisModuleDisplay(module), reason: "side-effect-or-dynamic-module" });
      }
      // ESM virtual modules need at least one export even for a side-effect-only
      // import. It is deliberately unreferenced and carries no behavior.
      exports.__resolve_empty_module__ = { kind: "value", value: null };
    }
    for (const exportName of [...requiredExports].sort()) {
      const control = explicit.find((item) => item.exportName === exportName);
      if (control) { exports[exportName] = control.node; continue; }
      const coordinate = `${synthesisModuleDisplay(module)}#${exportName}`;
      if (!guardSafeForExport(module, exportName, sourceByPath, importIndex)) {
        requiredExplicitControls.push({ coordinate, reason: "value-sensitive-import" });
      }
      exports[exportName] = { kind: "guard", coordinate };
      guardedCoordinates.push(coordinate);
    }
    resultModules.push({ ...(module.from ? { from: module.from } : {}), specifier: module.specifier, exports });
  }
  const spec: ModuleWorldSpec = { schemaVersion: closure.localCuts.length ? 2 : 1, modules: resultModules.sort((left, right) => moduleMockKey(left).localeCompare(moduleMockKey(right))) };
  const draftModuleMocksJson = JSON.stringify(spec);
  const ready = requiredExplicitControls.length === 0;
  return {
    schemaVersion: 1,
    ready,
    dependencyMode,
    retainedInstalledImports: closure.mockableImports.filter(specifier => !builtinImport(specifier)
      && !modules.some(module => module.from === undefined && module.specifier === specifier)).sort(),
    closureSha256: closure.sha256,
    controlsSha256: digest(controls.canonicalJson),
    moduleMocksJson: ready ? draftModuleMocksJson : null,
    draftModuleMocksJson,
    guardedCoordinates: guardedCoordinates.sort(),
    requiredExplicitControls: requiredExplicitControls.sort((left, right) => left.coordinate.localeCompare(right.coordinate)),
    controlsContract: {
      schemaVersion: 1,
      exportShape: { specifier: "<exact import specifier>", exportName: "<exact export name>", node: "<MockNode>" },
      emptyModuleShape: { specifier: "<exact side-effect-only import specifier>" },
      acceptsCompleteModuleWorld: true,
    },
  };
}

/** Recompute guard safety from the exact source-hashed closure. This is the
 * admission-side check: callers cannot smuggle a truthy guard into a boolean,
 * equality, arithmetic, aliasing, return, or other non-interceptable use. */
export function validateModuleWorldGuards(closure: ModuleWorldClosure, sources: ModuleWorldSynthesisSource[], spec: ModuleWorldSpec): void {
  const sourceByPath = validatedSynthesisSources(closure, sources);
  const importIndex = synthesisImportIndex(sourceByPath);
  const allowedModules = new Set([
    ...closure.mockableImports.map((specifier) => externalMockKey(specifier)),
    ...closure.localCuts.map(({ from, specifier }) => localCutKey(from, specifier)),
  ]);
  for (const module of spec.modules) {
    const key = moduleMockKey(module);
    if (!allowedModules.has(key)) throw new Error(`Guarded module '${synthesisModuleDisplay(module)}' is outside the exact closure.`);
    for (const [exportName, node] of Object.entries(module.exports)) {
      const guards = collectGuardNodes(node);
      if (!guards.length) continue;
      if (guards.length !== 1 || node.kind !== "guard") throw new Error(`Guard '${synthesisModuleDisplay(module)}#${exportName}' must occupy one complete imported export.`);
      const expected = `${synthesisModuleDisplay(module)}#${exportName}`;
      if (node.coordinate !== expected) throw new Error(`Guard coordinate '${node.coordinate}' does not match '${expected}'.`);
      if (!guardSafeForExport(module, exportName, sourceByPath, importIndex)) throw new Error(`Guard '${expected}' has a non-interceptable value-sensitive use and requires an explicit semantic control.`);
    }
  }
}

/** Whether this world supplies a callable/value behavior that must be observed
 * at runtime. Host-generated poison guards are fail-closed sentinels: not
 * reaching one is the desired result and cannot produce a call record. The
 * synthetic empty-module marker likewise exists only so Node can instantiate a
 * source-proven side-effect-free module. Real supplied controls still require
 * an exercised call before they can contribute proof authority. */
export function moduleWorldRequiresCallEvidence(spec: ModuleWorldSpec): boolean {
  return spec.modules.some(({ exports }) => Object.entries(exports).some(([name, node]) =>
    node.kind !== "guard" && !(name === "__resolve_empty_module__" && node.kind === "value" && node.value === null),
  ));
}

interface SynthesisModuleCoordinate { specifier: string; from?: string }
interface SynthesisControl extends SynthesisModuleCoordinate { exportName: string; node: MockNode }

function parseSynthesisControls(closure: ModuleWorldClosure, value: string): { exports: SynthesisControl[]; emptyModules: Set<string>; canonicalJson: string } {
  let raw: unknown;
  try { raw = JSON.parse(value); } catch { throw new Error("module-world synthesis controls are not valid JSON."); }
  if (record(raw) && [1, 2].includes(Number(raw.schemaVersion)) && Array.isArray(raw.modules)) {
    const complete = parseModuleWorld(value, closure).spec;
    const exports: Array<{ specifier: string; from?: string; exportName: string; node: MockNode }> = [];
    const emptyModules: Array<{ specifier: string; from?: string }> = [];
    for (const module of complete.modules) {
      const entries = Object.entries(module.exports).filter(([, node]) => node.kind !== "guard");
      if (entries.length === 1 && entries[0]![0] === "__resolve_empty_module__") {
        emptyModules.push({ ...(module.from ? { from: module.from } : {}), specifier: module.specifier });
        continue;
      }
      for (const [exportName, node] of entries) exports.push({ ...(module.from ? { from: module.from } : {}), specifier: module.specifier, exportName, node });
    }
    raw = { schemaVersion: 1, exports, emptyModules };
  }
  if (record(raw) && raw.schemaVersion === 1 && Array.isArray(raw.exports) && raw.emptyModules === undefined && Object.keys(raw).sort().join(",") === "exports,schemaVersion") raw = { ...raw, emptyModules: [] };
  if (record(raw) && raw.schemaVersion === 1 && Array.isArray(raw.emptyModules) && raw.exports === undefined && Object.keys(raw).sort().join(",") === "emptyModules,schemaVersion") raw = { ...raw, exports: [] };
  if (!record(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.exports) || !Array.isArray(raw.emptyModules) || Object.keys(raw).sort().join(",") !== "emptyModules,exports,schemaVersion") throw new Error("controlsJson must be either a complete {schemaVersion:1|2,modules:[...]} module world or exactly {schemaVersion:1,exports:[{specifier,exportName,node,optional from}],emptyModules:[{specifier,optional from}]}.");
  const allowed = new Set([
    ...closure.mockableImports.map((specifier) => externalMockKey(specifier)),
    ...closure.localCuts.map(({ from, specifier }) => localCutKey(from, specifier)),
  ]);
  const seenExports = new Set<string>();
  const exports = raw.exports.map((item, index): SynthesisControl => {
    if (!record(item) || typeof item.specifier !== "string" || typeof item.exportName !== "string" || !record(item.node)) throw new Error(`Synthesis export control ${index + 1} must be exactly {specifier,exportName,node}${record(item) && item.from !== undefined ? " plus from" : ""}. Received keys: ${record(item) ? Object.keys(item).sort().join(",") : typeof item}.`);
    const from = item.from === undefined ? undefined : cleanRelativePath(String(item.from));
    const expected = from ? "exportName,from,node,specifier" : "exportName,node,specifier";
    if (Object.keys(item).sort().join(",") !== expected || !/^(?:default|[A-Za-z_$][A-Za-z0-9_$]*)$/u.test(item.exportName)) throw new Error(`Synthesis export control ${index + 1} must have exact keys {${expected}} and a valid exportName. Received keys: ${Object.keys(item).sort().join(",")}.`);
    const key = from ? localCutKey(from, item.specifier) : externalMockKey(item.specifier);
    if (!allowed.has(key)) throw new Error(`Synthesis export control '${from ? `${from} -> ` : ""}${item.specifier}#${item.exportName}' is outside the exact closure.`);
    const unique = `${key}\0${item.exportName}`;
    if (seenExports.has(unique)) throw new Error(`Synthesis export control '${item.exportName}' is duplicated.`);
    seenExports.add(unique);
    const node = parseNode(item.node, `${item.specifier}#${item.exportName}`, 0, false);
    if (collectGuardNodes(node).length) throw new Error("Synthesis controls cannot supply guard nodes; guards are host-generated.");
    return { ...(from ? { from } : {}), specifier: item.specifier, exportName: item.exportName, node };
  });
  const emptyModules = new Set<string>();
  const normalizedEmpty = raw.emptyModules.map((item, index) => {
    if (!record(item) || typeof item.specifier !== "string") throw new Error(`Synthesis empty-module control ${index + 1} is malformed.`);
    const from = item.from === undefined ? undefined : cleanRelativePath(String(item.from));
    const expected = from ? "from,specifier" : "specifier";
    if (Object.keys(item).sort().join(",") !== expected) throw new Error(`Synthesis empty-module control ${index + 1} is malformed.`);
    const key = from ? localCutKey(from, item.specifier) : externalMockKey(item.specifier);
    if (!allowed.has(key) || emptyModules.has(key)) throw new Error(`Synthesis empty-module control '${from ? `${from} -> ` : ""}${item.specifier}' is invalid or duplicated.`);
    emptyModules.add(key);
    return { ...(from ? { from } : {}), specifier: item.specifier };
  });
  const normalizedExports = exports
    .map(({ node, exportName, ...coordinate }) => ({ ...coordinate, exportName, node }))
    .sort((left, right) => `${synthesisModuleKey(left)}\0${left.exportName}`.localeCompare(`${synthesisModuleKey(right)}\0${right.exportName}`));
  normalizedEmpty.sort((left, right) => synthesisModuleKey(left).localeCompare(synthesisModuleKey(right)));
  const canonicalJson = JSON.stringify({ schemaVersion: 1, exports: normalizedExports, emptyModules: normalizedEmpty });
  return { exports, emptyModules, canonicalJson };
}

function requiredSynthesisModules(closure: ModuleWorldClosure, controls: { exports: SynthesisControl[]; emptyModules: Set<string> }): SynthesisModuleCoordinate[] {
  const required = new Map<string, SynthesisModuleCoordinate>();
  for (const specifier of closure.mockableImports.filter((item) => !builtinImport(item))) required.set(externalMockKey(specifier), { specifier });
  for (const { from, specifier } of closure.localCuts) required.set(localCutKey(from, specifier), { from, specifier });
  // Built-ins remain real unless the proof explicitly elects to control one.
  for (const item of controls.exports) required.set(synthesisModuleKey(item), { ...(item.from ? { from: item.from } : {}), specifier: item.specifier });
  for (const key of controls.emptyModules) if (!required.has(key)) {
    if (key.startsWith("external\0")) required.set(key, { specifier: key.slice("external\0".length) });
    else {
      const separator = key.indexOf("\0");
      if (separator <= 0 || separator === key.length - 1) throw new Error("Synthesis local module coordinate is malformed.");
      required.set(key, { from: key.slice(0, separator), specifier: key.slice(separator + 1) });
    }
  }
  return [...required.values()].sort((left, right) => synthesisModuleKey(left).localeCompare(synthesisModuleKey(right)));
}

type SynthesisImportIndex = Map<string, Map<string, RuntimeImportRequirement[]>>;

function synthesisImportIndex(sources: Map<string, string>): SynthesisImportIndex {
  // Facts are scoped to freshly hash-verified source bytes. Retain only import
  // records, not every AST or a cache that could survive a source/config change.
  const index: SynthesisImportIndex = new Map();
  for (const [path, source] of sources) for (const requirement of directRuntimeImportRequirements(source)) {
    const paths = index.get(requirement.specifier) ?? new Map<string, RuntimeImportRequirement[]>();
    const values = paths.get(path) ?? [];
    values.push(requirement); paths.set(path, values); index.set(requirement.specifier, paths);
  }
  return index;
}

function synthesisRuntimeRequirements(module: SynthesisModuleCoordinate, index: SynthesisImportIndex): RuntimeImportRequirement[] {
  const paths = index.get(module.specifier);
  return module.from ? paths?.get(module.from) ?? [] : [...(paths?.values() ?? [])].flat();
}

function validatedSynthesisSources(closure: ModuleWorldClosure, sources: ModuleWorldSynthesisSource[]): Map<string, string> {
  const expected = new Map(closure.sourceFiles.map(({ path, sha256 }) => [path, sha256]));
  const actual = new Map<string, string>();
  for (const source of sources) {
    const path = cleanRelativePath(source.path);
    if (!expected.has(path) || actual.has(path) || digest(source.body) !== expected.get(path)) throw new Error(`Synthesis source '${path}' is absent, duplicated, or does not match the exact closure.`);
    actual.set(path, source.body);
  }
  const missing = [...expected.keys()].filter((path) => !actual.has(path));
  if (missing.length) throw new Error(`Module-world synthesis lacks exact source: ${missing.join(", ")}.`);
  return actual;
}

function guardSafeForExport(module: SynthesisModuleCoordinate, exportName: string, sources: Map<string, string>, index: SynthesisImportIndex): boolean {
  const relevant = module.from ? [module.from] : [...(index.get(module.specifier)?.keys() ?? [])];
  let observed = false;
  for (const path of relevant) {
    const usage = importBindingUsage(sources.get(path)!, module.specifier, exportName);
    if (!usage.declared) continue;
    observed = true;
    if (!usage.guardSafe) return false;
  }
  return observed;
}

function importBindingUsage(source: string, specifier: string, exportName: string): { declared: boolean; guardSafe: boolean } {
  const file = ts.createSourceFile("module.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const bindings: Array<{ declaration: ts.Identifier; local: string; exportName: string | null; namespace: boolean }> = [];
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== specifier || statement.importClause?.isTypeOnly) continue;
    const clause = statement.importClause;
    if (!clause) continue;
    if (clause.name) bindings.push({ declaration: clause.name, local: clause.name.text, exportName: "default", namespace: false });
    if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) bindings.push({ declaration: clause.namedBindings.name, local: clause.namedBindings.name.text, exportName: null, namespace: true });
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) for (const element of clause.namedBindings.elements) if (!element.isTypeOnly) bindings.push({ declaration: element.name, local: element.name.text, exportName: element.propertyName?.text ?? element.name.text, namespace: false });
  }
  let declared = false, guardSafe = true;
  for (const binding of bindings) {
    if (!binding.namespace && binding.exportName !== exportName) continue;
    if (binding.namespace) {
      let namespaceDeclaresExport = false;
      const inspect = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && node !== binding.declaration && node.text === binding.local) {
          const parent = node.parent;
          if (ts.isPropertyAccessExpression(parent) && parent.expression === node && parent.name.text === exportName) {
            namespaceDeclaresExport = true;
            if (!interceptableUse(parent)) guardSafe = false;
          } else if (ts.isElementAccessExpression(parent) && parent.expression === node && ts.isStringLiteral(parent.argumentExpression) && parent.argumentExpression.text === exportName) {
            namespaceDeclaresExport = true;
            if (!interceptableUse(parent)) guardSafe = false;
          }
        }
        ts.forEachChild(node, inspect);
      };
      inspect(file); declared ||= namespaceDeclaresExport;
      continue;
    }
    declared = true;
    const inspect = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node !== binding.declaration && node.text === binding.local && identifierIsValueReference(node) && !interceptableUse(node)) guardSafe = false;
      ts.forEachChild(node, inspect);
    };
    inspect(file);
  }
  return { declared, guardSafe };
}

function interceptableUse(node: ts.Expression): boolean {
  const parent = node.parent;
  return ts.isCallExpression(parent) && parent.expression === node
    || ts.isNewExpression(parent) && parent.expression === node
    || ts.isPropertyAccessExpression(parent) && parent.expression === node
    || ts.isElementAccessExpression(parent) && parent.expression === node;
}

function identifierIsValueReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node || ts.isPropertyAssignment(parent) && parent.name === node || ts.isMethodDeclaration(parent) && parent.name === node || ts.isPropertyDeclaration(parent) && parent.name === node) return false;
  return !(ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)
    || ts.isBindingElement(parent) && parent.name === node
    || ts.isVariableDeclaration(parent) && parent.name === node
    || ts.isParameter(parent) && parent.name === node
    || ts.isFunctionDeclaration(parent) && parent.name === node
    || ts.isClassDeclaration(parent) && parent.name === node);
}

function collectGuardNodes(node: MockNode): Array<Extract<MockNode, { kind: "guard" }>> {
  if (node.kind === "guard") return [node];
  if (node.kind === "object") return Object.values(node.properties).flatMap(collectGuardNodes);
  if (node.kind === "function") return node.outcomes.flatMap(guardsInOutcome);
  if (node.kind === "stateful-function") return [node.absent.outcome, node.present.outcome].flatMap(guardsInOutcome);
  return [];
}

function guardsInOutcome(outcome: MockOutcome): Array<Extract<MockNode, { kind: "guard" }>> {
  if (outcome.kind === "return-node") return collectGuardNodes(outcome.node);
  if (outcome.kind === "defer") return guardsInOutcome(outcome.outcome);
  return [];
}

function synthesisModuleKey(module: SynthesisModuleCoordinate): string { return module.from ? localCutKey(module.from, module.specifier) : externalMockKey(module.specifier); }
function synthesisModuleDisplay(module: SynthesisModuleCoordinate): string { return module.from ? `${module.from} -> ${module.specifier}` : module.specifier; }

/** Read only the requested local-cut coordinates before closure discovery. Full
 * node validation still happens in parseModuleWorld after the host has proven
 * that every requested edge is real and reachable. */
export function requestedLocalModuleCuts(value: string): LocalModuleCut[] {
  let raw: unknown;
  try { raw = JSON.parse(value); }
  catch { throw new Error("moduleMocksJson is not valid JSON."); }
  if (!record(raw) || !Array.isArray(raw.modules)) return [];
  const cuts: LocalModuleCut[] = [];
  for (const item of raw.modules) {
    if (!record(item) || item.from === undefined) continue;
    if (raw.schemaVersion !== 2 || typeof item.from !== "string" || typeof item.specifier !== "string" || !cutSpecifier(item.specifier)) throw new Error("Local module cuts require schemaVersion 2, a workspace-relative importer, and its exact import specifier.");
    cuts.push({ from: cleanRelativePath(item.from), specifier: item.specifier });
  }
  return cuts;
}

/** Parse the deliberately code-free dependency DSL used by owned boundaries. */
export function parseModuleWorld(value: string, allowed: Set<string> | ModuleWorldClosure): { spec: ModuleWorldSpec; canonicalJson: string } {
  let raw: unknown;
  try { raw = JSON.parse(value); }
  catch { throw new Error("moduleMocksJson is not valid JSON."); }
  if (!record(raw) || ![1, 2].includes(Number(raw.schemaVersion)) || !Array.isArray(raw.modules) || raw.modules.length > 256 || Object.keys(raw).sort().join(",") !== "modules,schemaVersion") throw new Error("moduleMocksJson must have exactly {schemaVersion:1|2, modules:[...]} with 0-256 modules. Call module_world_requirements for the boundary-specific DSL and exact import coordinates.");
  const allowedImports = allowed instanceof Set ? allowed : new Set(allowed.mockableImports);
  const allowedCuts = allowed instanceof Set ? new Set<string>() : new Set(allowed.localCuts.map(({ from, specifier }) => localCutKey(from, specifier)));
  const seen = new Set<string>();
  const modules = raw.modules.map((item, moduleIndex) => {
    if (!record(item) || typeof item.specifier !== "string" || !record(item.exports)) throw new Error(`Module mock ${moduleIndex + 1} is malformed.`);
    const specifier = item.specifier;
    const from = item.from === undefined ? undefined : cleanRelativePath(String(item.from));
    const expectedKeys = from === undefined ? "exports,specifier" : "exports,from,specifier";
    if (Object.keys(item).sort().join(",") !== expectedKeys || from !== undefined && (raw.schemaVersion !== 2 || !cutSpecifier(specifier))) throw new Error(`Module mock ${moduleIndex + 1} is malformed.`);
    const key = from === undefined ? externalMockKey(specifier) : localCutKey(from, specifier);
    if (from === undefined ? !allowedImports.has(specifier) : !allowedCuts.has(key)) throw new Error(`Module mock '${from ? `${from} -> ` : ""}${specifier}' is not a host-discovered mockable import or local edge of the owned production closure.`);
    if (seen.has(key)) throw new Error(`Module mock '${from ? `${from} -> ` : ""}${specifier}' is duplicated.`);
    seen.add(key);
    const entries = Object.entries(item.exports);
    if (!entries.length || entries.length > 80) throw new Error(`Module mock '${specifier}' needs 1-80 exports.`);
    const exports = Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)).map(([name, node]) => {
      if (name !== "default" && !/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(name)) throw new Error(`Module mock '${specifier}' has invalid export '${name}'.`);
      return [name, parseNode(node, `${specifier}#${name}`, 0, true)];
    }));
    return { ...(from === undefined ? {} : { from }), specifier, exports };
  }).sort((left, right) => moduleMockKey(left).localeCompare(moduleMockKey(right)));
  const spec: ModuleWorldSpec = { schemaVersion: Number(raw.schemaVersion) as 1 | 2, modules };
  return { spec, canonicalJson: JSON.stringify(spec) };
}

export function missingClosedWorldImports(closure: ModuleWorldClosure, spec: ModuleWorldSpec): string[] {
  const supplied = new Set(spec.modules.map(moduleMockKey));
  return [
    ...closure.mockableImports.filter((specifier) => !builtinImport(specifier) && !supplied.has(externalMockKey(specifier))),
    ...closure.localCuts.filter(({ from, specifier }) => !supplied.has(localCutKey(from, specifier))).map(({ from, specifier }) => `${from} -> ${specifier}`),
  ];
}

function builtinImport(specifier: string): boolean {
  return specifier.startsWith("node:") || ["assert", "assert/strict", "async_hooks", "buffer", "child_process", "cluster", "console", "constants", "crypto", "dgram", "diagnostics_channel", "dns", "dns/promises", "domain", "events", "fs", "fs/promises", "http", "http2", "https", "module", "net", "os", "path", "path/posix", "path/win32", "perf_hooks", "process", "punycode", "querystring", "readline", "readline/promises", "repl", "stream", "stream/consumers", "stream/promises", "stream/web", "string_decoder", "sys", "timers", "timers/promises", "tls", "trace_events", "tty", "url", "util", "util/types", "v8", "vm", "wasi", "worker_threads", "zlib"].includes(specifier);
}

/** Runtime static/literal-dynamic import inventory. Type-only edges do not execute. */
export function directStaticImports(source: string): Set<string> {
  const imports = new Set<string>();
  const tokens = lexicalTokens(source);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== "word" || index > 0 && tokens[index - 1]!.value === ".") continue;
    if (token.value === "require" && tokens[index + 1]?.value === "(" && tokens[index + 2]?.kind === "string") imports.add(tokens[index + 2]!.value);
    if (token.value === "import") {
      if (tokens[index + 1]?.value === "type" || tokens[index + 1]?.value === ".") continue;
      if (tokens[index + 1]?.kind === "string") { imports.add(tokens[index + 1]!.value); continue; }
      if (tokens[index + 1]?.value === "(" && tokens[index + 2]?.kind === "string") { imports.add(tokens[index + 2]!.value); continue; }
      const from = findStatementToken(tokens, index + 1, "from");
      if (from >= 0 && tokens[from + 1]?.kind === "string") imports.add(tokens[from + 1]!.value);
    }
    if (token.value === "export") {
      if (tokens[index + 1]?.value === "type") continue;
      if (!["{", "*"].includes(tokens[index + 1]?.value ?? "")) continue;
      const from = findStatementToken(tokens, index + 1, "from");
      if (from >= 0 && tokens[from + 1]?.kind === "string") imports.add(tokens[from + 1]!.value);
    }
  }
  return imports;
}

/** Extract the ESM/CJS export names that must exist merely to instantiate a
 * source file. This is authoring guidance, not a proof shortcut: the runtime
 * still loads the real local closure and Node validates the resulting module. */
export function directRuntimeImportRequirements(source: string): RuntimeImportRequirement[] {
  const tokens = lexicalTokens(source), values = new Map<string, { requiredExports: Set<string>; namespaceBindings: Set<string>; forms: Set<RuntimeImportRequirement["forms"][number]> }>();
  const entry = (specifier: string) => {
    const existing = values.get(specifier);
    if (existing) return existing;
    const created = { requiredExports: new Set<string>(), namespaceBindings: new Set<string>(), forms: new Set<RuntimeImportRequirement["forms"][number]>() };
    values.set(specifier, created); return created;
  };
  const namespaceProperties = (local: string): string[] => tokens.flatMap((token, index) => token.kind === "word" && token.value === local && tokens[index + 1]?.value === "." && tokens[index + 2]?.kind === "word" ? [tokens[index + 2]!.value] : []);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== "word" || index > 0 && tokens[index - 1]!.value === ".") continue;
    if (token.value === "import") {
      if (tokens[index + 1]?.value === "type" || tokens[index + 1]?.value === ".") continue;
      if (tokens[index + 1]?.kind === "string") { entry(tokens[index + 1]!.value).forms.add("side-effect"); continue; }
      if (tokens[index + 1]?.value === "(" && tokens[index + 2]?.kind === "string") { entry(tokens[index + 2]!.value).forms.add("dynamic"); continue; }
      const from = findStatementToken(tokens, index + 1, "from");
      if (from < 0 || tokens[from + 1]?.kind !== "string") continue;
      const value = entry(tokens[from + 1]!.value), clause = tokens.slice(index + 1, from);
      if (clause[0]?.kind === "word") { value.requiredExports.add("default"); value.forms.add("default"); }
      for (let cursor = 0; cursor < clause.length; cursor += 1) {
        if (clause[cursor]?.value === "{" || clause[cursor - 1]?.value === ",") {
          const candidate = clause[cursor]?.value === "{" ? clause[cursor + 1] : clause[cursor];
          if (candidate?.kind === "word" && candidate.value !== "type") { value.requiredExports.add(candidate.value); value.forms.add("named"); }
        }
        if (clause[cursor]?.value === "*" && clause[cursor + 1]?.value === "as" && clause[cursor + 2]?.kind === "word") {
          const local = clause[cursor + 2]!.value; value.namespaceBindings.add(local); value.forms.add("namespace");
          for (const property of namespaceProperties(local)) value.requiredExports.add(property);
        }
      }
      continue;
    }
    if (token.value === "export" && ["{", "*"].includes(tokens[index + 1]?.value ?? "")) {
      const from = findStatementToken(tokens, index + 1, "from");
      if (from < 0 || tokens[from + 1]?.kind !== "string") continue;
      const value = entry(tokens[from + 1]!.value); value.forms.add("re-export");
      if (tokens[index + 1]?.value === "{") for (let cursor = index + 2; cursor < from; cursor += 1) {
        const candidate = tokens[cursor];
        if (candidate?.kind === "word" && candidate.value !== "type" && (tokens[cursor - 1]?.value === "{" || tokens[cursor - 1]?.value === ",")) value.requiredExports.add(candidate.value);
      }
      continue;
    }
    if (token.value === "require" && tokens[index + 1]?.value === "(" && tokens[index + 2]?.kind === "string") {
      const value = entry(tokens[index + 2]!.value); value.forms.add("require");
      if (tokens[index - 1]?.value === "=" && tokens[index - 2]?.kind === "word") {
        const local = tokens[index - 2]!.value; value.namespaceBindings.add(local);
        for (const property of namespaceProperties(local)) value.requiredExports.add(property);
      }
    }
  }
  return [...values.entries()].map(([specifier, value]) => ({ specifier, requiredExports: [...value.requiredExports].sort(), namespaceBindings: [...value.namespaceBindings].sort(), forms: [...value.forms].sort() })).sort((left, right) => left.specifier.localeCompare(right.specifier));
}

interface LexicalToken { kind: "word" | "string" | "punct"; value: string }

function lexicalTokens(source: string): LexicalToken[] {
  const tokens: LexicalToken[] = [];
  let index = 0;
  while (index < source.length) {
    const current = source[index]!;
    if (/\s/u.test(current)) { index += 1; continue; }
    if (current === "/" && source[index + 1] === "/") { index = source.indexOf("\n", index + 2); if (index < 0) break; continue; }
    if (current === "/" && source[index + 1] === "*") { const end = source.indexOf("*/", index + 2); if (end < 0) break; index = end + 2; continue; }
    if (current === "/" && regexCanStart(tokens.at(-1))) {
      index += 1; let characterClass = false;
      while (index < source.length) {
        if (source[index] === "\\") index += 2;
        else if (source[index] === "[") { characterClass = true; index += 1; }
        else if (source[index] === "]") { characterClass = false; index += 1; }
        else if (source[index] === "/" && !characterClass) { index += 1; while (/[A-Za-z]/u.test(source[index] ?? "")) index += 1; break; }
        else index += 1;
      }
      continue;
    }
    if (current === "'" || current === '"') {
      const quote = current; let value = ""; index += 1;
      while (index < source.length && source[index] !== quote) {
        if (source[index] === "\\" && index + 1 < source.length) { value += source[index + 1]!; index += 2; }
        else { value += source[index]!; index += 1; }
      }
      if (index < source.length) index += 1;
      tokens.push({ kind: "string", value }); continue;
    }
    if (current === "`") {
      index += 1;
      while (index < source.length) {
        if (source[index] === "\\") index += 2;
        else if (source[index] === "`") { index += 1; break; }
        else index += 1;
      }
      continue;
    }
    if (/[A-Za-z_$]/u.test(current)) {
      let end = index + 1;
      while (end < source.length && /[A-Za-z0-9_$]/u.test(source[end]!)) end += 1;
      tokens.push({ kind: "word", value: source.slice(index, end) }); index = end; continue;
    }
    tokens.push({ kind: "punct", value: current }); index += 1;
  }
  return tokens;
}

function findStatementToken(tokens: LexicalToken[], start: number, expected: string): number {
  for (let index = start; index < tokens.length && index < start + 200; index += 1) {
    if (tokens[index]!.value === ";") return -1;
    if (tokens[index]!.kind === "word" && tokens[index]!.value === expected) return index;
  }
  return -1;
}

function regexCanStart(previous: LexicalToken | undefined): boolean {
  if (!previous) return true;
  if (previous.kind === "punct") return ["(", "[", "{", ",", ":", ";", "=", "!", "?", "&", "|"].includes(previous.value);
  return previous.kind === "word" && ["return", "case", "throw", "yield", "await", "else", "do", "typeof", "instanceof", "in", "of"].includes(previous.value);
}

/** Source installed by the host before the target module is imported. */
export function ownedModuleWorldPrelude(spec: ModuleWorldSpec, nonce: string, localSourceUrls: Record<string, string> = {}, boundaryTransport?: AsyncModuleWorldTransportV1): string {
  const symbol = `resolve.module-world.${nonce}`;
  const contextSymbol = `resolve.invocation-context.${nonce}`;
  const gateSymbol = `resolve.gate-controller.${nonce}`;
  return `import { registerHooks } from "node:module";\n${boundaryTransport ? 'import { request as resolveBoundaryHttpRequest } from "node:http";\n' : ""}`
    + `const resolveModuleDataTargets=new WeakMap();const resolveModuleDataProxy=(target,handler)=>{const proxy=new Proxy(target,handler);resolveModuleDataTargets.set(proxy,target);return proxy};\n`
    + `const spec=${JSON.stringify(spec)};\nconst calls=[];\nconst resolveModuleTrace=globalThis[Symbol.for(${JSON.stringify(`resolve.call-trace.${nonce}`)})]??[];globalThis[Symbol.for(${JSON.stringify(`resolve.call-trace.${nonce}`)})]=resolveModuleTrace;\n`
    + `const resolveBoundaryTransport=${JSON.stringify(boundaryTransport ?? null)};\nconst resolveBoundaryStable=value=>JSON.stringify(value,(_key,item)=>item&&typeof item==="object"&&!Array.isArray(item)?Object.fromEntries(Object.entries(item).sort(([left],[right])=>left.localeCompare(right))):item);\nconst resolveBoundaryExchange=resolveBoundaryTransport?async(args,path,index)=>{if(path!==resolveBoundaryTransport.mockPath||index!==resolveBoundaryTransport.callIndex)throw new Error("Async module boundary observed an undeclared mock coordinate");const base=process.env[resolveBoundaryTransport.clientEnvironment];if(!base)throw new Error("Async module boundary endpoint is unavailable");const body=resolveBoundaryStable({args,callIndex:index,commandId:resolveBoundaryTransport.commandId,mockPath:path,schemaVersion:1});const url=new URL(resolveBoundaryTransport.requestPath,base);const response=await new Promise((resolve,reject)=>{const request=resolveBoundaryHttpRequest(url,{method:"POST",headers:{"content-type":"application/json","content-length":String(Buffer.byteLength(body))}},incoming=>{const chunks=[];incoming.on("data",chunk=>chunks.push(chunk));incoming.on("end",()=>resolve({status:incoming.statusCode,body:Buffer.concat(chunks).toString("utf8")}));incoming.on("error",reject)});request.on("error",reject);request.end(body)});if(response.status!==200)throw new Error("Async module boundary adapter rejected the exact exchange");const decoded=JSON.parse(response.body);if(decoded.schemaVersion!==1||decoded.commandId!==resolveBoundaryTransport.commandId||decoded.callIndex!==index||decoded.mockPath!==path||decoded.correlationNonce!==resolveBoundaryTransport.correlationNonce)throw new Error("Async module boundary adapter response has the wrong correlation coordinate");return decoded}:null;\n`
    + `const resolveModuleState=globalThis[Symbol.for(${JSON.stringify(`resolve.mock-state.${nonce}`)})]??new Map();globalThis[Symbol.for(${JSON.stringify(`resolve.mock-state.${nonce}`)})]=resolveModuleState;\n`
    + `const clone=value=>value===undefined?{$resolveType:"undefined"}:JSON.parse(JSON.stringify(value,(_key,item)=>typeof item==="bigint"?{$resolveType:"bigint",value:String(item)}:item));\n`
    + `const resolveProtocolRead=key=>typeof key==="symbol"||key==="then"||key==="toJSON";const resolveControlGap=(path,key)=>{const coordinate=path+"."+String(key);const outcome={kind:"undeclared-control",coordinate,operation:"get"};const scope=resolveModuleContext();const call={path:coordinate,index:0,args:[],outcome,...(scope?{scope:clone(scope)}:{})};calls.push(call);resolveModuleTrace.push(call);const error=new Error("Resolve mock object has no declared semantic control for "+coordinate);error.name="ResolveUndeclaredControl";error.code="RESOLVE_UNDECLARED_CONTROL";throw error};const resolveStrictObject=(entries,absent,path)=>resolveModuleDataProxy(Object.fromEntries(entries),{get:(target,key,receiver)=>resolveProtocolRead(key)||Reflect.has(target,key)?Reflect.get(target,key,receiver):absent.has(key)?undefined:resolveControlGap(path,key)});const resolveStrictJson=(value,path)=>value===undefined?undefined:Array.isArray(value)?value.map((item,index)=>resolveStrictJson(item,path+"["+index+"]")):value&&typeof value==="object"?resolveStrictObject(Object.entries(value).map(([key,item])=>[key,resolveStrictJson(item,path+"."+key)]),new Set(),path):value;\n`
    + `const resolveModuleTransition=(node,args)=>{let keyValue=args[node.key.argument];for(const segment of node.key.path)keyValue=keyValue?.[segment];if(!["string","number","boolean"].includes(typeof keyValue))throw new Error("Stateful mock key did not resolve to a primitive");const key=typeof keyValue+":"+JSON.stringify(keyValue);let cell=resolveModuleState.get(node.cell);if(!cell){cell=new Map();resolveModuleState.set(node.cell,cell)}const present=cell.has(key);const branch=present?node.present:node.absent;const before=present?clone(cell.get(key)):{$resolveType:"absent"};if(branch.mutation==="set")cell.set(key,clone(branch.value));else if(branch.mutation==="delete")cell.delete(key);const after=cell.has(key)?clone(cell.get(key)):{$resolveType:"absent"};return{outcome:branch.outcome,stateTransition:{cell:node.cell,key:keyValue,branch:present?"present":"absent",mutation:branch.mutation,before,after}}};\n`
    + `const resolveModuleContext=()=>globalThis[Symbol.for(${JSON.stringify(contextSymbol)})]?.current?.();const resolveModuleComplete=(outcome,args,path)=>{${callbackCaptureSource(nonce, "resolveStrictJson")}if(outcome.kind==="throw"){const error=new Error(outcome.message);error.name=outcome.name;if(outcome.code!==null)error.code=outcome.code;throw error}if(outcome.kind==="return-argument")return args[outcome.index];if(outcome.kind==="invoke-argument"){const candidate=args[outcome.index];if(typeof candidate!=="function")throw new Error("Mock invoke-argument target is not callable");return Reflect.apply(candidate,undefined,outcome.arguments.map((node,index)=>build(node,path+"<argument>["+index+"]")))}if(outcome.kind==="return-node")return build(outcome.node,path+"<return>");return resolveStrictJson(outcome.value,path+"<return>")};\n`
    + `const build=(node,path)=>{if(node.kind==="date")return new Date(node.epochMilliseconds===null?NaN:node.epochMilliseconds);if(node.kind==="bigint")return BigInt(node.decimal);if(node.kind==="value")return resolveStrictJson(node.value,path);if(node.kind==="array")return node.items.map((value,index)=>build(value,path+"["+index+"]"));if(node.kind==="object"){const entries=[];const absent=new Set();for(const [key,value] of Object.entries(node.properties)){if(value.kind==="absent")absent.add(key);else entries.push([key,build(value,path+"."+key)])}return resolveStrictObject(entries,absent,path)}if(node.kind==="guard"){let guardIndex=0;const fail=(operation,args=[])=>{const outcome={kind:"guard",coordinate:node.coordinate,operation};const scope=resolveModuleContext();const call={path,index:guardIndex++,args:clone(args),outcome,...(scope?{scope:clone(scope)}:{})};calls.push(call);resolveModuleTrace.push(call);const error=new Error("Resolve requires an explicit semantic control for "+node.coordinate+" before "+operation);error.name="ResolveUnconfiguredBoundary";error.code="RESOLVE_UNCONFIGURED_BOUNDARY";throw error};const target=function(...args){return fail("call",args)};return new Proxy(target,{get:(_target,key)=>fail("get",[typeof key==="symbol"?String(key):key]),set:(_target,key,value)=>fail("set",[typeof key==="symbol"?String(key):key,value]),apply:(_target,_receiver,args)=>fail("call",args),construct:(_target,args)=>fail("construct",args),has:(_target,key)=>fail("has",[typeof key==="symbol"?String(key):key]),ownKeys:()=>fail("ownKeys"),deleteProperty:(_target,key)=>fail("delete",[typeof key==="symbol"?String(key):key]),defineProperty:(_target,key)=>fail("defineProperty",[typeof key==="symbol"?String(key):key]),getOwnPropertyDescriptor:(_target,key)=>fail("getOwnPropertyDescriptor",[typeof key==="symbol"?String(key):key]),getPrototypeOf:()=>fail("getPrototypeOf"),setPrototypeOf:()=>fail("setPrototypeOf"),isExtensible:()=>fail("isExtensible"),preventExtensions:()=>fail("preventExtensions")})}let index=0;const invoke=async(args)=>{const callIndex=index++;const selected=node.kind==="stateful-function"?resolveModuleTransition(node,args):{outcome:node.outcomes[Math.min(callIndex,node.outcomes.length-1)]};let outcome=selected.outcome;let adapterCorrelation;if(resolveBoundaryExchange){const response=await resolveBoundaryExchange(clone(args),path,callIndex);outcome=response.outcome;adapterCorrelation={commandId:response.commandId,callIndex:response.callIndex,mockPath:response.mockPath,correlationNonce:response.correlationNonce}}const scope=resolveModuleContext();const call={path,index:callIndex,args:clone(args),outcome:clone(outcome),...(adapterCorrelation?{adapterCorrelation}:{}),...(scope?{scope:clone(scope)}:{}),...(selected.stateTransition?{stateTransition:selected.stateTransition}:{})};calls.push(call);resolveModuleTrace.push(call);if(outcome.kind==="defer"){const controller=globalThis[Symbol.for(${JSON.stringify(gateSymbol)})];if(!controller)throw new Error("Deferred mock outcome requires a v2 parallel schedule");return controller.wait(outcome.gate).then(()=>resolveModuleComplete(outcome.outcome,args,path))}return resolveModuleComplete(outcome,args,path)};if(node.mode==="async")return async(...args)=>await invoke(args);if(resolveBoundaryExchange)throw new Error("Synchronous module mocks cannot use the async Boundary Adapter");return function(...args){const callIndex=index++;const selected=node.kind==="stateful-function"?resolveModuleTransition(node,args):{outcome:node.outcomes[Math.min(callIndex,node.outcomes.length-1)]};const outcome=selected.outcome;const scope=resolveModuleContext();const call={path,index:callIndex,args:clone(args),outcome:clone(outcome),...(scope?{scope:clone(scope)}:{}),...(selected.stateTransition?{stateTransition:selected.stateTransition}:{})};calls.push(call);resolveModuleTrace.push(call);return resolveModuleComplete(outcome,args,path)}};\n`
    + `const localSourceUrls=${JSON.stringify(localSourceUrls)};\nconst moduleKey=item=>item.from===undefined?"external\\0"+item.specifier:(localSourceUrls[item.from]??item.from)+"\\0"+item.specifier;\nconst display=item=>item.from===undefined?item.specifier:item.from+" -> "+item.specifier;\n`
    + `const modules=new Map(spec.modules.map(item=>[moduleKey(item),Object.fromEntries(Object.entries(item.exports).map(([name,node])=>[name,build(node,display(item)+"#"+name)]))]));\n`
    + `globalThis[Symbol.for(${JSON.stringify(symbol)})]={calls};\n`
    + `registerHooks({resolve(specifier,context,nextResolve){const local=String(context.parentURL??"")+"\\0"+specifier;const key=modules.has(local)?local:modules.has("external\\0"+specifier)?"external\\0"+specifier:null;if(key)return{url:"resolve-mock:"+Buffer.from(key).toString("base64url"),shortCircuit:true};return nextResolve(specifier,context)},load(url,context,nextLoad){if(!url.startsWith("resolve-mock:"))return nextLoad(url,context);const key=Buffer.from(url.slice(13),"base64url").toString();const names=Object.keys(modules.get(key));const lines=names.map((name,index)=>{const binding="__resolveExport"+index;return "const "+binding+"=globalThis[Symbol.for("+${JSON.stringify(JSON.stringify(symbol))}+")].modules.get("+JSON.stringify(key)+")["+JSON.stringify(name)+"];export {"+binding+" as "+JSON.stringify(name)+"};"});return{format:"module",source:lines.join("\\n"),shortCircuit:true}}});\n`
    + `globalThis[Symbol.for(${JSON.stringify(symbol)})].modules=modules;\n`;
}

export function moduleWorldCallsExpression(nonce: string): string {
  return `globalThis[Symbol.for(${JSON.stringify(`resolve.module-world.${nonce}`)})]?.calls ?? []`;
}

export function combinedWorldCallsExpression(nonce: string): string {
  return `globalThis[Symbol.for(${JSON.stringify(`resolve.call-trace.${nonce}`)})] ?? []`;
}

/** Canonicalize the invocation payload and validate the same code-free nodes
 * when a context object needs callable ports (logger, clock, callback, etc.). */
export function parseInvocationArguments(value: unknown): { value: Json[]; canonicalJson: string; hasMocks: boolean } {
  if (!Array.isArray(value)) throw new Error("Boundary argumentsJson must encode a JSON array of function arguments.");
  let hasMocks = false;
  const visit = (item: unknown, path: string, depth: number): Json => {
    if (depth > 20) throw new Error(`Boundary argument '${path}' is too deep.`);
    if (item === null || typeof item === "string" || typeof item === "boolean" || typeof item === "number" && Number.isFinite(item)) return item;
    if (Array.isArray(item)) return item.map((child, index) => visit(child, `${path}[${index}]`, depth + 1));
    if (!record(item)) throw new Error(`Boundary argument '${path}' is not finite plain JSON.`);
    if (Object.prototype.hasOwnProperty.call(item, "$resolveMockNode")) {
      if (Object.keys(item).length !== 1) throw new Error(`Boundary argument mock '${path}' must contain only $resolveMockNode.`);
      hasMocks = true;
      return { $resolveMockNode: parseNode(item.$resolveMockNode, path, 0, false) as unknown as Json };
    }
    return Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => [key, visit(child, `${path}.${key}`, depth + 1)]));
  };
  const parsed = value.map((item, index) => visit(item, `$arguments[${index}]`, 0));
  return { value: parsed, canonicalJson: JSON.stringify(parsed), hasMocks };
}

/** Validate a code-free lifecycle plan. Slots retain real objects inside one
 * fresh process; values never cross the process boundary or become executable
 * caller-provided code. */
export function parseInvocationPlan(value: unknown): { plan: InvocationPlan; canonicalJson: string; hasMocks: boolean } {
  return parseSharedInvocationPlan(value, { parseArguments: parseInvocationArguments });
}

/** Host-installed argument materializer. Functions are created only from the
 * validated DSL and every invocation is captured beside module-mock calls. */
export function ownedArgumentWorldPrelude(nonce: string): string {
  const symbol = `resolve.argument-world.${nonce}`;
  const contextSymbol = `resolve.invocation-context.${nonce}`;
  const gateSymbol = `resolve.gate-controller.${nonce}`;
  return `const resolveArgumentCalls=[];\nconst resolveArgumentTrace=globalThis[Symbol.for(${JSON.stringify(`resolve.call-trace.${nonce}`)})]??[];globalThis[Symbol.for(${JSON.stringify(`resolve.call-trace.${nonce}`)})]=resolveArgumentTrace;\n`
    + `const resolveArgumentDataTargets=new WeakMap();const resolveArgumentDataProxy=(target,handler)=>{const proxy=new Proxy(target,handler);resolveArgumentDataTargets.set(proxy,target);return proxy};\n`
    + `const resolveArgumentState=globalThis[Symbol.for(${JSON.stringify(`resolve.mock-state.${nonce}`)})]??new Map();globalThis[Symbol.for(${JSON.stringify(`resolve.mock-state.${nonce}`)})]=resolveArgumentState;\n`
    + `const resolveArgumentClone=value=>value===undefined?{$resolveType:"undefined"}:JSON.parse(JSON.stringify(value,(_key,item)=>typeof item==="bigint"?{$resolveType:"bigint",value:String(item)}:item));\n`
    + `const resolveArgumentProtocolRead=key=>typeof key==="symbol"||key==="then"||key==="toJSON";const resolveArgumentControlGap=(path,key)=>{const coordinate=path+"."+String(key);const outcome={kind:"undeclared-control",coordinate,operation:"get"};const scope=resolveArgumentContext();const call={path:coordinate,index:0,args:[],outcome,...(scope?{scope:resolveArgumentClone(scope)}:{})};resolveArgumentCalls.push(call);resolveArgumentTrace.push(call);const error=new Error("Resolve mock object has no declared semantic control for "+coordinate);error.name="ResolveUndeclaredControl";error.code="RESOLVE_UNDECLARED_CONTROL";throw error};const resolveArgumentStrictObject=(entries,absent,path)=>resolveArgumentDataProxy(Object.fromEntries(entries),{get:(target,key,receiver)=>resolveArgumentProtocolRead(key)||Reflect.has(target,key)?Reflect.get(target,key,receiver):absent.has(key)?undefined:resolveArgumentControlGap(path,key)});const resolveArgumentStrictJson=(value,path)=>value===undefined?undefined:Array.isArray(value)?value.map((item,index)=>resolveArgumentStrictJson(item,path+"["+index+"]")):value&&typeof value==="object"?resolveArgumentStrictObject(Object.entries(value).map(([key,item])=>[key,resolveArgumentStrictJson(item,path+"."+key)]),new Set(),path):value;\n`
    + `const resolveArgumentTransition=(node,args)=>{let keyValue=args[node.key.argument];for(const segment of node.key.path)keyValue=keyValue?.[segment];if(!["string","number","boolean"].includes(typeof keyValue))throw new Error("Stateful mock key did not resolve to a primitive");const key=typeof keyValue+":"+JSON.stringify(keyValue);let cell=resolveArgumentState.get(node.cell);if(!cell){cell=new Map();resolveArgumentState.set(node.cell,cell)}const present=cell.has(key);const branch=present?node.present:node.absent;const before=present?resolveArgumentClone(cell.get(key)):{$resolveType:"absent"};if(branch.mutation==="set")cell.set(key,resolveArgumentClone(branch.value));else if(branch.mutation==="delete")cell.delete(key);const after=cell.has(key)?resolveArgumentClone(cell.get(key)):{$resolveType:"absent"};return{outcome:branch.outcome,stateTransition:{cell:node.cell,key:keyValue,branch:present?"present":"absent",mutation:branch.mutation,before,after}}};\n`
    + `const resolveArgumentContext=()=>globalThis[Symbol.for(${JSON.stringify(contextSymbol)})]?.current?.();const resolveArgumentComplete=(outcome,args,path)=>{${callbackCaptureSource(nonce, "resolveArgumentStrictJson")}if(outcome.kind==="throw"){const error=new Error(outcome.message);error.name=outcome.name;if(outcome.code!==null)error.code=outcome.code;throw error}if(outcome.kind==="return-argument")return args[outcome.index];if(outcome.kind==="invoke-argument"){const candidate=args[outcome.index];if(typeof candidate!=="function")throw new Error("Mock invoke-argument target is not callable");return Reflect.apply(candidate,undefined,outcome.arguments.map((node,index)=>resolveBuildArgumentNode(node,path+"<argument>["+index+"]")))}if(outcome.kind==="return-node")return resolveBuildArgumentNode(outcome.node,path+"<return>");return resolveArgumentStrictJson(outcome.value,path+"<return>")};\n`
    + `const resolveBuildArgumentNode=(node,path)=>{if(node.kind==="date")return new Date(node.epochMilliseconds===null?NaN:node.epochMilliseconds);if(node.kind==="bigint")return BigInt(node.decimal);if(node.kind==="value")return resolveArgumentStrictJson(node.value,path);if(node.kind==="array")return node.items.map((value,index)=>resolveBuildArgumentNode(value,path+"["+index+"]"));if(node.kind==="object"){const entries=[];const absent=new Set();for(const [key,value] of Object.entries(node.properties)){if(value.kind==="absent")absent.add(key);else entries.push([key,resolveBuildArgumentNode(value,path+"."+key)])}return resolveArgumentStrictObject(entries,absent,path)}let index=0;const invoke=(args)=>{const callIndex=index++;const selected=node.kind==="stateful-function"?resolveArgumentTransition(node,args):{outcome:node.outcomes[Math.min(callIndex,node.outcomes.length-1)]};const outcome=selected.outcome;const scope=resolveArgumentContext();const call={path,index:callIndex,args:resolveArgumentClone(args),outcome:resolveArgumentClone(outcome),...(scope?{scope:resolveArgumentClone(scope)}:{}),...(selected.stateTransition?{stateTransition:selected.stateTransition}:{})};resolveArgumentCalls.push(call);resolveArgumentTrace.push(call);if(outcome.kind==="defer"){const controller=globalThis[Symbol.for(${JSON.stringify(gateSymbol)})];if(!controller)throw new Error("Deferred mock outcome requires a v2 parallel schedule");return controller.wait(outcome.gate).then(()=>resolveArgumentComplete(outcome.outcome,args,path))}return resolveArgumentComplete(outcome,args,path)};if(node.mode==="async")return async(...args)=>await invoke(args);return function(...args){return invoke(args)}};\n`
    + `const resolveMaterializeArguments=(value,path="$arguments")=>Array.isArray(value)?value.map((item,index)=>resolveMaterializeArguments(item,path+"["+index+"]")):value&&typeof value==="object"&&Object.keys(value).length===1&&Object.prototype.hasOwnProperty.call(value,"$resolveMockNode")?resolveBuildArgumentNode(value.$resolveMockNode,path):value&&typeof value==="object"?Object.fromEntries(Object.entries(value).map(([key,item])=>[key,resolveMaterializeArguments(item,path+"."+key)])):value;\n`
    + `globalThis[Symbol.for(${JSON.stringify(symbol)})]={calls:resolveArgumentCalls};\n`;
}

export function argumentWorldCallsExpression(nonce: string): string {
  return `globalThis[Symbol.for(${JSON.stringify(`resolve.argument-world.${nonce}`)})]?.calls ?? []`;
}

function parseNode(value: unknown, path: string, depth: number, guardsAllowed: boolean, absenceAllowed = false): MockNode {
  if (depth > 12 || !record(value) || typeof value.kind !== "string") throw new Error(`Module mock node '${path}' is malformed or too deep.`);
  if (value.kind === "absent") {
    if (!absenceAllowed || Object.keys(value).sort().join(",") !== "authority,kind" || !validSourceOptionalAuthority(value.authority)) throw new Error(`Absent mock '${path}' requires an exact host-issued source optional-property authority and is valid only as an explicitly named object property.`);
    return { kind: "absent", authority: structuredClone(value.authority) };
  }
  if (value.kind === "guard") {
    if (!guardsAllowed || Object.keys(value).sort().join(",") !== "coordinate,kind" || typeof value.coordinate !== "string" || !value.coordinate.length || value.coordinate.length > 1_000 || /[\r\n\0]/u.test(value.coordinate)) throw new Error(`Guard mock '${path}' is malformed or is not permitted in this world.`);
    return { kind: "guard", coordinate: value.coordinate };
  }
  if (value.kind === "value") {
    if (Object.keys(value).sort().join(",") !== "kind,value") throw new Error(`Value mock '${path}' has unknown fields.`);
    return { kind: "value", value: plainJson(value.value, path) };
  }
  if (value.kind === "date") {
    if (Object.keys(value).sort().join(",") !== "epochMilliseconds,kind"
      || value.epochMilliseconds !== null && (!Number.isSafeInteger(value.epochMilliseconds) || Math.abs(Number(value.epochMilliseconds)) > 8_640_000_000_000_000)) throw new Error(`Date mock '${path}' requires an exact bounded epoch integer or null for Invalid Date.`);
    return { kind: "date", epochMilliseconds: value.epochMilliseconds as number | null };
  }
  if (value.kind === "bigint") {
    if (Object.keys(value).sort().join(",") !== "decimal,kind" || typeof value.decimal !== "string"
      || !/^(?:0|-?[1-9][0-9]{0,255})$/u.test(value.decimal)) throw new Error(`BigInt mock '${path}' requires a canonical decimal integer of at most 256 digits.`);
    return { kind: "bigint", decimal: value.decimal };
  }
  if (value.kind === "array") {
    if (Object.keys(value).sort().join(",") !== "items,kind" || !Array.isArray(value.items) || value.items.length > 100) throw new Error(`Array mock '${path}' is malformed.`);
    return { kind: "array", items: value.items.map((item, index) => parseNode(item, `${path}[${index}]`, depth + 1, guardsAllowed)) };
  }
  if (value.kind === "object") {
    if (Object.keys(value).sort().join(",") !== "kind,properties" || !record(value.properties) || Object.keys(value.properties).length > 100) throw new Error(`Object mock '${path}' is malformed.`);
    return { kind: "object", properties: Object.fromEntries(Object.entries(value.properties).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => {
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key)) throw new Error(`Object mock '${path}' has invalid property '${key}'.`);
      return [key, parseNode(item, `${path}.${key}`, depth + 1, guardsAllowed, true)];
    })) };
  }
  if (value.kind === "function") {
    if (Object.keys(value).sort().join(",") !== "kind,mode,outcomes" || !["sync", "async"].includes(String(value.mode)) || !Array.isArray(value.outcomes) || value.outcomes.length < 1 || value.outcomes.length > 100) throw new Error(`Function mock '${path}' is malformed. Required exact keys: kind, mode, outcomes. mode is "sync" or "async"; outcomes is an array of 1–100 outcomes (not outcome or sequence). Minimal shape: {"kind":"function","mode":"async","outcomes":[{"kind":"return","value":null}]}. A return value is plain JSON, not a MockNode. Replace the example value with the source-grounded scenario; this error does not authorize a mock or prove behavior.`);
    const outcomes = value.outcomes.map((outcome, index) => parseMockOutcome(outcome, `${path}[${index}]`, depth, guardsAllowed));
    if (value.mode === "sync" && outcomes.some(({ kind }) => kind === "defer")) throw new Error(`Synchronous function mock '${path}' cannot use a deferred gate outcome.`);
    return { kind: "function", mode: value.mode as "sync" | "async", outcomes };
  }
  if (value.kind === "stateful-function") {
    if (Object.keys(value).sort().join(",") !== "absent,cell,key,kind,mode,present" || !["sync", "async"].includes(String(value.mode)) || typeof value.cell !== "string" || !/^[A-Za-z0-9_.:-]{1,160}$/u.test(value.cell) || !record(value.key) || Object.keys(value.key).sort().join(",") !== "argument,path" || !Number.isInteger(value.key.argument) || Number(value.key.argument) < 0 || Number(value.key.argument) >= 100 || !Array.isArray(value.key.path) || value.key.path.length > 20) throw new Error(`Stateful function mock '${path}' is malformed.`);
    const keyPath = value.key.path.map((segment, index) => {
      if (typeof segment === "number" && Number.isInteger(segment) && segment >= 0 && segment < 100_000) return segment;
      if (typeof segment === "string" && /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(segment)) return segment;
      throw new Error(`Stateful function mock '${path}' has invalid key path segment ${index}.`);
    });
    const absent = parseStatefulBranch(value.absent, `${path}.absent`, depth, guardsAllowed);
    const present = parseStatefulBranch(value.present, `${path}.present`, depth, guardsAllowed);
    if (value.mode === "sync" && [absent.outcome, present.outcome].some(({ kind }) => kind === "defer")) throw new Error(`Synchronous stateful function mock '${path}' cannot use a deferred gate outcome.`);
    return {
      kind: "stateful-function", mode: value.mode as "sync" | "async", cell: value.cell,
      key: { argument: Number(value.key.argument), path: keyPath },
      absent,
      present,
    };
  }
  throw new Error(`Module mock node '${path}' has unsupported kind '${value.kind}'.`);
}

export function moduleWorldAbsences(spec: ModuleWorldSpec): Array<{ coordinate: string; property: string; authority: SourceOptionalAbsenceAuthorityV1 }> {
  const output: Array<{ coordinate: string; property: string; authority: SourceOptionalAbsenceAuthorityV1 }> = [];
  const outcome = (value: MockOutcome, path: string): void => {
    if (value.kind === "return-node") node(value.node, `${path}<return>`);
    else if (value.kind === "invoke-argument") value.arguments.forEach((item, index) => node(item, `${path}<argument>[${index}]`));
    else if (value.kind === "defer") outcome(value.outcome, `${path}<defer>`);
  };
  const node = (value: MockNode, path: string): void => {
    if (value.kind === "array") value.items.forEach((item, index) => node(item, `${path}[${index}]`));
    else if (value.kind === "object") for (const [property, item] of Object.entries(value.properties)) {
      const coordinate = `${path}.${property}`;
      if (item.kind === "absent") output.push({ coordinate, property, authority: item.authority });
      else node(item, coordinate);
    }
    else if (value.kind === "function") value.outcomes.forEach((item, index) => outcome(item, `${path}[${index}]`));
    else if (value.kind === "stateful-function") {
      outcome(value.absent.outcome, `${path}<state-absent>`);
      outcome(value.present.outcome, `${path}<state-present>`);
    }
  };
  for (const module of spec.modules) for (const [name, value] of Object.entries(module.exports)) node(value, `${module.from ? `${module.from} -> ` : ""}${module.specifier}#${name}`);
  return output;
}

function validSourceOptionalAuthority(value: unknown): value is SourceOptionalAbsenceAuthorityV1 {
  if (!record(value) || Object.keys(value).sort().join(",") !== "anchorSha256,hmacSha256,issuer,kind,path,property,schemaVersion,sourceSha256,treeDigest") return false;
  return value.schemaVersion === 1 && value.issuer === "resolve-source-optional-contract@1" && value.kind === "source-optional-property"
    && typeof value.path === "string" && Boolean(value.path) && typeof value.property === "string" && /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(value.property)
    && [value.sourceSha256, value.treeDigest, value.anchorSha256, value.hmacSha256].every((item) => typeof item === "string" && /^[a-f0-9]{64}$/u.test(item));
}

function parseStatefulBranch(value: unknown, path: string, depth: number, guardsAllowed: boolean): StatefulBranch {
  if (!record(value) || !["keep", "set", "delete"].includes(String(value.mutation))) throw new Error(`Stateful function branch '${path}' is malformed.`);
  if (value.mutation === "set") {
    if (Object.keys(value).sort().join(",") !== "mutation,outcome,value") throw new Error(`Stateful function branch '${path}' is malformed.`);
    return { mutation: "set", value: plainJson(value.value, path), outcome: parseMockOutcome(value.outcome, `${path}.outcome`, depth, guardsAllowed) };
  }
  if (Object.keys(value).sort().join(",") !== "mutation,outcome") throw new Error(`Stateful function branch '${path}' is malformed.`);
  return { mutation: value.mutation as "keep" | "delete", outcome: parseMockOutcome(value.outcome, `${path}.outcome`, depth, guardsAllowed) };
}

function parseMockOutcome(value: unknown, path: string, depth: number, guardsAllowed: boolean): MockOutcome {
  if (!record(value) || typeof value.kind !== "string") throw new Error(`Function mock outcome '${path}' is malformed.`);
  if (value.kind === "capture-argument" && ["index,kind,path,slot", "index,kind,path,slot,value"].includes(Object.keys(value).sort().join(","))
    && Number.isInteger(value.index) && Number(value.index) >= 0 && Number(value.index) < 100
    && typeof value.slot === "string" && /^[A-Za-z_$][A-Za-z0-9_$]{0,79}$/u.test(value.slot)
    && Array.isArray(value.path) && value.path.length <= 20 && value.path.every(segment => typeof segment === "string" && /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(segment) && !["__proto__", "prototype", "constructor"].includes(segment) || typeof segment === "number" && Number.isInteger(segment) && segment >= 0 && segment < 100_000)) {
    return { kind: "capture-argument", index: Number(value.index), slot: value.slot, path: value.path as Array<string | number>, ...(Object.prototype.hasOwnProperty.call(value, "value") ? { value: plainJson(value.value, path) } : {}) };
  }
  if (value.kind === "return" && Object.keys(value).sort().join(",") === "kind") return { kind: "return" };
  if (value.kind === "return" && Object.keys(value).sort().join(",") === "kind,value") return { kind: "return", value: plainJson(value.value, path) };
  if (value.kind === "return-argument" && Object.keys(value).sort().join(",") === "index,kind" && Number.isInteger(value.index) && Number(value.index) >= 0 && Number(value.index) < 100) return { kind: "return-argument", index: Number(value.index) };
  if (value.kind === "invoke-argument" && Object.keys(value).sort().join(",") === "arguments,index,kind" && Number.isInteger(value.index) && Number(value.index) >= 0 && Number(value.index) < 100 && Array.isArray(value.arguments) && value.arguments.length <= 100) return { kind: "invoke-argument", index: Number(value.index), arguments: value.arguments.map((item, index) => parseNode(item, `${path}.arguments[${index}]`, depth + 1, guardsAllowed)) };
  if (value.kind === "return-node" && Object.keys(value).sort().join(",") === "kind,node") return { kind: "return-node", node: parseNode(value.node, `${path}.return`, depth + 1, guardsAllowed) };
  if (value.kind === "throw" && Object.keys(value).sort().join(",") === "code,kind,message,name" && typeof value.name === "string" && typeof value.message === "string" && (value.code === null || typeof value.code === "string")) return { kind: "throw", name: value.name.slice(0, 100), message: value.message.slice(0, 1000), code: value.code };
  if (value.kind === "defer" && Object.keys(value).sort().join(",") === "gate,kind,outcome" && typeof value.gate === "string" && /^[A-Za-z][A-Za-z0-9_.:-]{0,159}$/u.test(value.gate)) {
    const outcome = parseMockOutcome(value.outcome, `${path}.outcome`, depth + 1, guardsAllowed);
    if (outcome.kind === "defer") throw new Error(`Deferred mock outcome '${path}' cannot contain another deferred outcome.`);
    return { kind: "defer", gate: value.gate, outcome };
  }
  throw new Error(`Function mock outcome '${path}' is malformed. Use an exact documented outcome shape: {kind:"return",value:<plain JSON>}, {kind:"return-node",node:<MockNode>}, {kind:"return-argument",index:0}, {kind:"invoke-argument",index:0,arguments:[<MockNode>]}, or {kind:"throw",name:"Error",message:"scenario error",code:null}. Callback arguments are MockNodes; ordinary return values are plain JSON. These are control shapes, not evidence of target behavior.`);
}

function plainJson(value: unknown, path: string): Json {
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((item) => plainJson(item, path));
  if (!record(value) || Object.keys(value).some((key) => key.startsWith("$resolve"))) throw new Error(`Module mock value '${path}' is not finite plain JSON.`);
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, plainJson(item, path)]));
}

async function resolveLocalImport(importer: string, specifier: string, workspace: string): Promise<string | null> {
  if (specifier.startsWith("/")) throw new Error(`Module-world local import '${specifier}' is absolute and cannot be source-bound portably.`);
  const base = resolve(dirname(importer), specifier);
  const extension = extname(base).toLowerCase();
  const candidates = [base];
  if (!extension) {
    candidates.push(...SOURCE_EXTENSIONS.map((item) => `${base}${item}`), ...SOURCE_EXTENSIONS.map((item) => join(base, `index${item}`)));
  } else if ([".js", ".jsx", ".mjs", ".cjs"].includes(extension)) {
    const stem = base.slice(0, -extension.length);
    candidates.push(...[".ts", ".tsx", ".mts", ".cts"].map((item) => `${stem}${item}`));
  }
  for (const candidate of candidates) {
    const details = await stat(candidate).catch(() => null);
    if (!details?.isFile()) continue;
    return await containedRealFile(candidate, workspace);
  }
  return null;
}

async function containedRealFile(path: string, workspace: string): Promise<string> {
  const absolute = await realpath(path);
  if (absolute !== workspace && !absolute.startsWith(`${workspace}${sep}`)) throw new Error(`Module-world local source escapes the frozen workspace: ${path}`);
  if (!(await stat(absolute)).isFile()) throw new Error(`Module-world source is not a regular file: ${path}`);
  return absolute;
}

function localSpecifier(specifier: string): boolean { return specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("/"); }
// Ownership is established by native/compiler resolution plus the discovered
// (importer, specifier) pair, not by spelling. Named workspace packages and
// private package imports can be owned edges just like relative imports.
function cutSpecifier(specifier: string): boolean { return Boolean(specifier) && !specifier.startsWith("/") && !/[\0\r\n\\]/u.test(specifier); }
function cleanRelativePath(path: string): string {
  const portablePath = portable(path.trim());
  if (!portablePath || portablePath.startsWith("/") || portablePath.startsWith("./") || portablePath.split("/").some((part) => !part || part === "." || part === "..")) throw new Error(`Module-world local cut importer '${path}' is not a clean workspace-relative path.`);
  return portablePath;
}
function externalMockKey(specifier: string): string { return `external\0${specifier}`; }
function localCutKey(from: string, specifier: string): string { return `${from}\0${specifier}`; }
function moduleMockKey(module: Pick<ModuleWorldModule, "from" | "specifier">): string { return module.from === undefined ? externalMockKey(module.specifier) : localCutKey(module.from, module.specifier); }
function portable(path: string): string { return path.split(sep).join("/"); }
function digest(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }

function record(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }

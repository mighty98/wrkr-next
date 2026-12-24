import { createHash } from "node:crypto";
import ts from "typescript";
import type { CausalAdapterManifestV1 } from "../runtime/causal-protocol.js";
import type { TrpcContractWitness } from "../runtime/trpc-contract.js";

export type BoundaryControlCapabilityV1 =
  | "value"
  | "return"
  | "throw"
  | "callback"
  | "ambient-state"
  | "release-order"
  | "abort"
  | "advance-time";

export interface BoundaryControlSourceV1 {
  path: string;
  source: string;
}

export interface BoundaryControlLocalEdgeV1 {
  from: string;
  specifier: string;
  to: string;
}

export interface BoundaryControlLocalCutV1 extends BoundaryControlLocalEdgeV1 {
  sha256: string;
}

export interface BoundarySourceAnchorV1 {
  path: string;
  sourceSha256: string;
  syntaxPath: number[];
  start: number;
  end: number;
  anchorSha256: string;
}

export type BoundaryControlCoordinateV1 =
  | { kind: "argument"; exportPath: string[]; parameterIndex: number; propertyPath: string[]; operation: "read" }
  | { kind: "callback"; exportPath: string[]; parameterIndex: number; propertyPath: string[]; invocationIndex: number; via: "direct" | "schedule" }
  | { kind: "import"; from: string; specifier: string; exportPath: string[]; operation: "call" | "construct" | "read"; localCutSha256?: string }
  | { kind: "ambient"; global: "localStorage" | "sessionStorage"; operation: "getItem" | "key" | "length"; key: { kind: "literal"; value: string } | { kind: "argument"; parameterIndex: number; propertyPath: string[] } | { kind: "none" } }
  | { kind: "schedule"; scheduler: "queueMicrotask" | "setImmediate" | "setTimeout"; occurrence: number; delayMs: number | null; callback: "inline" | { parameterIndex: number; propertyPath: string[] } };

export type BoundaryControlInjectionSurfaceV1 =
  | { kind: "argument"; parameterIndex: number; propertyPath: string[] }
  | { kind: "module"; from?: string; specifier: string; exportPath: string[] }
  | { kind: "ambient"; global: "localStorage" | "sessionStorage"; key: string | null }
  | { kind: "schedule"; eventAnchorSha256: string };

export interface BoundaryControlPortV1 {
  id: `PORT-${string}`;
  coordinate: BoundaryControlCoordinateV1;
  injectionSurface: BoundaryControlInjectionSurfaceV1;
  capabilities: BoundaryControlCapabilityV1[];
  conflictKey: string;
  anchor: BoundarySourceAnchorV1;
  completeness: "exact";
}

export type BoundaryControlOpenKindV1 =
  | "ambiguous-control-flow"
  | "callback-escape"
  | "computed-property"
  | "dynamic-ambient-key"
  | "dynamic-import"
  | "mutable-alias"
  | "native-promise-schedule"
  | "real-local-call"
  | "shadowed-binding"
  | "unsupported-entrypoint"
  | "unsupported-schedule"
  | "unresolved-call"
  | "unresolved-import";

export interface BoundaryControlOpenFindingV1 {
  id: `OPEN-${string}`;
  kind: BoundaryControlOpenKindV1;
  reason: string;
  affectedCapabilities: BoundaryControlCapabilityV1[];
  anchor: BoundarySourceAnchorV1;
}

export interface BoundaryControlContractV1 {
  schemaVersion: 1;
  id: string;
  boundaryPath: string;
  exportPath: string[];
  sourceFiles: Array<{ path: string; sha256: string }>;
  localEdges: BoundaryControlLocalEdgeV1[];
  localCuts: BoundaryControlLocalCutV1[];
  closureSha256: string;
  ports: BoundaryControlPortV1[];
  openFindings: BoundaryControlOpenFindingV1[];
  completeness: { status: "exact" | "open"; openFindingIds: string[] };
  /** Present only for the universal process ABI. The manifest is
   * operator-owned; its digest and exact source inventory are frozen here. */
  processAdapter?: { id: string; manifestSha256: string };
  contractSha256: string;
  invocation?: { kind: "instance-method"; classExport: string; methodName: string; sourceMethod: string; schemaVersion: 2 }
    | { kind: "trpc-caller"; routerExport: string; route: string[]; operation: "query" | "mutation"; schemaVersion: 2; artifact: string; artifactSha256: string; vendor: TrpcContractWitness["vendor"] };
}

export interface DeriveBoundaryControlContractInputV1 {
  boundaryPath: string;
  exportName: string;
  sources: readonly BoundaryControlSourceV1[];
  localEdges?: readonly BoundaryControlLocalEdgeV1[];
  localCuts?: readonly BoundaryControlLocalCutV1[];
}

export interface DeriveProcessBoundaryControlContractInputV1 {
  boundaryPath: string;
  sources: readonly BoundaryControlSourceV1[];
  adapter: CausalAdapterManifestV1;
}

export interface BoundaryControlBindingReferenceV1 {
  boundaryId: string;
  contractId: string;
  boundaryPath: string;
  exportName: string;
  portId: string;
  capability: BoundaryControlCapabilityV1;
}

type ArgumentReference = {
  kind: "argument";
  parameterIndex: number;
  propertyPath: string[];
  /** True only while the reference still names a value that the caller binds
   * directly (a parameter/destructured parameter, or an immutable alias of
   * one). Property lookup clears this bit: `input.replace()` is controlled by
   * the input value, not by an imaginary injectable `input.replace` callback. */
  directlyCallable: boolean;
};
type ImportReference = { kind: "import"; from: string; specifier: string; exportPath: string[]; controllable: boolean; localCutSha256?: string };
type AmbientReference = { kind: "ambient"; global: "localStorage" | "sessionStorage"; propertyPath: string[] };
type SchedulerReference = { kind: "scheduler"; name: "queueMicrotask" | "setImmediate" | "setInterval" | "setTimeout" };
type Reference = ArgumentReference | ImportReference | AmbientReference | SchedulerReference;

interface AnalysisContext {
  boundaryPath: string;
  exportPath: string[];
  sourceFile: ts.SourceFile;
  sourceSha256: string;
  root: ts.FunctionLikeDeclaration;
  bindings: Map<string, Reference>;
  shadowedNames: Set<string>;
  locallyDeclaredNames: Set<string>;
  ports: BoundaryControlPortV1[];
  openFindings: BoundaryControlOpenFindingV1[];
  portSignatures: Set<string>;
  openSignatures: Set<string>;
  callbackOccurrences: Map<string, number>;
  scheduleOccurrences: Map<string, number>;
  callableArgumentKeys: Set<string>;
}

const AMBIENT_GLOBALS = new Set(["localStorage", "sessionStorage"] as const);
const CONTROL_FLOW_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.CaseBlock,
  ts.SyntaxKind.CatchClause,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.SwitchStatement,
  ts.SyntaxKind.TryStatement,
  ts.SyntaxKind.WhileStatement,
]);

/** Derive only source-proven control surfaces for one exact JS/TS export.
 * Unsupported or ambiguous syntax is retained as an open finding; it never
 * becomes a usable port merely because a model named a nearby file. */
export function deriveBoundaryControlContract(input: DeriveBoundaryControlContractInputV1): BoundaryControlContractV1 {
  const boundaryPath = cleanPath(input.boundaryPath), exportPath = parseExportPath(input.exportName);
  const sourceInputs = [...input.sources].map(({ path, source }) => ({ path: cleanPath(path), source }));
  if (!sourceInputs.length) throw new Error("Boundary control analysis requires at least one source file.");
  if (new Set(sourceInputs.map(({ path }) => path)).size !== sourceInputs.length) throw new Error("Boundary control source paths must be unique.");
  const boundary = sourceInputs.find(({ path }) => path === boundaryPath);
  if (!boundary) throw new Error(`Boundary control source closure does not contain '${boundaryPath}'.`);
  const sourceFiles = sourceInputs.map(({ path, source }) => ({ path, sha256: sha256(source) })).sort(comparePath);
  const localEdges = normalizeEdges(input.localEdges ?? []), localCuts = normalizeCuts(input.localCuts ?? []);
  for (const edge of localEdges) if (!sourceFiles.some(({ path }) => path === edge.from) || !sourceFiles.some(({ path }) => path === edge.to)) throw new Error(`Local edge '${edge.from}' -> '${edge.to}' escapes the supplied source closure.`);
  for (const cut of localCuts) if (!localEdges.some((edge) => edge.from === cut.from && edge.specifier === cut.specifier && edge.to === cut.to)) throw new Error(`Local cut '${cut.from}' '${cut.specifier}' is not a supplied local edge.`);
  for (const cut of localCuts) if (sourceFiles.find(({ path }) => path === cut.to)?.sha256 !== cut.sha256) throw new Error(`Local cut '${cut.from}' '${cut.specifier}' is not bound to the exact target source bytes.`);
  const closureSha256 = hashCanonical({ sourceFiles, localEdges, localCuts });
  const scriptKind = /\.[cm]?[jt]sx$/iu.test(boundaryPath) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(boundaryPath, boundary.source, ts.ScriptTarget.Latest, true, scriptKind);
  const ports: BoundaryControlPortV1[] = [], openFindings: BoundaryControlOpenFindingV1[] = [];
  const root = findEntrypoint(sourceFile, exportPath);
  if (!root) {
    const anchor = sourceAnchor(sourceFile, sourceFiles.find(({ path }) => path === boundaryPath)!.sha256, sourceFile);
    openFindings.push(openFinding(boundaryPath, exportPath, "unsupported-entrypoint", `Export '${exportPath.join(".")}' is absent or outside the exact function/object-method subset.`, ["value", "return", "throw", "callback"], anchor));
  } else {
    const bindings = importBindings(sourceFile, localEdges, localCuts, exportPath, openFindings);
    const rootBindings = parameterBindings(root, sourceFile, boundaryPath, exportPath, openFindings);
    for (const [name, reference] of rootBindings) bindings.set(name, reference);
    const shadowedNames = duplicateBindingNames(root, bindings), locallyDeclaredNames = declaredNames(sourceFile, root);
    const context: AnalysisContext = {
      boundaryPath, exportPath, sourceFile, sourceSha256: sourceFiles.find(({ path }) => path === boundaryPath)!.sha256,
      root, bindings, shadowedNames, locallyDeclaredNames, ports, openFindings, portSignatures: new Set(), openSignatures: new Set(openFindings.map(({ id }) => id)), callbackOccurrences: new Map(), scheduleOccurrences: new Map(), callableArgumentKeys: new Set(),
    };
    for (const name of shadowedNames) addOpen(context, root, "shadowed-binding", `Binding '${name}' is shadowed inside the selected export, so its uses cannot be assigned one source coordinate.`, ["value", "return", "throw", "callback"]);
    deriveModuleInstantiationOpen(context);
    deriveAliases(context);
    context.callableArgumentKeys = directCallableArgumentKeys(root.body, context);
    visitExecutable(root.body, context);
  }
  ports.sort((left, right) => left.id.localeCompare(right.id));
  openFindings.sort((left, right) => left.id.localeCompare(right.id));
  const unsigned = {
    schemaVersion: 1 as const, boundaryPath, exportPath, sourceFiles, localEdges, localCuts, closureSha256, ports, openFindings,
    ...(root && ts.isMethodDeclaration(root) && ts.isClassDeclaration(root.parent) ? { invocation: { kind: "instance-method" as const, classExport: exportPath[0]!, methodName: exportPath[2]!, sourceMethod: exportPath.join("."), schemaVersion: 2 as const } } : {}),
    completeness: { status: openFindings.length ? "open" as const : "exact" as const, openFindingIds: openFindings.map(({ id }) => id) },
  };
  const contractSha256 = hashCanonical(unsigned);
  return { ...unsigned, id: `BCON-${contractSha256.slice(0, 16).toUpperCase()}`, contractSha256 };
}

/** Issue the same exact control authority for any tracked executable. The
 * language-neutral core understands only argv coordinates; an adapter may be
 * implemented in any language and is frozen outside the target repository. */
export function deriveProcessBoundaryControlContract(input: DeriveProcessBoundaryControlContractInputV1): BoundaryControlContractV1 {
  const boundaryPath = cleanPath(input.boundaryPath), exportPath = ["$process"];
  if (input.adapter.entrypoint !== boundaryPath || !input.adapter.controlBindings) throw new Error("Process control authority requires an adapter for the exact entrypoint with explicit control bindings.");
  const sourceInputs = [...input.sources].map(({ path, source }) => ({ path: cleanPath(path), source }));
  if (!sourceInputs.length || new Set(sourceInputs.map(({ path }) => path)).size !== sourceInputs.length) throw new Error("Process control source inventory is empty or duplicated.");
  if (JSON.stringify(sourceInputs.map(({ path }) => path).sort()) !== JSON.stringify([...input.adapter.sourcePaths].map(cleanPath).sort())) throw new Error("Process control source inventory does not match the adapter manifest.");
  const boundary = sourceInputs.find(({ path }) => path === boundaryPath);
  if (!boundary) throw new Error("Process control source inventory omits the executable entrypoint.");
  const controlIds = Object.keys(input.adapter.controlDomain).sort(), bindingIds = Object.keys(input.adapter.controlBindings).sort();
  if (JSON.stringify(controlIds) !== JSON.stringify(bindingIds)) throw new Error("Process adapter bindings must cover the exact finite control domain.");
  const indices = bindingIds.map((id) => input.adapter.controlBindings![id]!.index);
  if (indices.some((index) => !Number.isSafeInteger(index) || index < 0 || index > 127) || new Set(indices).size !== indices.length) throw new Error("Process adapter argument bindings must be unique bounded indices.");
  const sourceFiles = sourceInputs.map(({ path, source }) => ({ path, sha256: sha256(source) })).sort(comparePath);
  const manifestSha256 = hashCanonical(input.adapter), processAdapter = { id: input.adapter.id, manifestSha256 };
  const closureSha256 = hashCanonical({ sourceFiles, processAdapter });
  const anchor: BoundarySourceAnchorV1 = { path: boundaryPath, sourceSha256: sha256(boundary.source), syntaxPath: [], start: 0, end: boundary.source.length, anchorSha256: hashCanonical({ path: boundaryPath, sourceSha256: sha256(boundary.source), start: 0, end: boundary.source.length, authority: processAdapter }) };
  const ports = bindingIds.map((controlId): BoundaryControlPortV1 => {
    const parameterIndex = input.adapter.controlBindings![controlId]!.index;
    const coordinate: BoundaryControlCoordinateV1 = { kind: "argument", exportPath, parameterIndex, propertyPath: [], operation: "read" };
    const injectionSurface: BoundaryControlInjectionSurfaceV1 = { kind: "argument", parameterIndex, propertyPath: [] };
    const capabilities: BoundaryControlCapabilityV1[] = ["value"];
    return { id: portId(boundaryPath, exportPath, coordinate, injectionSurface, capabilities, anchor), coordinate, injectionSurface, capabilities, conflictKey: hashCanonical(injectionSurface), anchor, completeness: "exact" };
  }).sort((left, right) => left.id.localeCompare(right.id));
  const unsigned = { schemaVersion: 1 as const, boundaryPath, exportPath, sourceFiles, localEdges: [], localCuts: [], closureSha256, ports, openFindings: [], completeness: { status: "exact" as const, openFindingIds: [] }, processAdapter };
  const contractSha256 = hashCanonical(unsigned);
  return { ...unsigned, id: `BCON-${contractSha256.slice(0, 16).toUpperCase()}`, contractSha256 };
}

/** Raw caller coordinates are not resolver callback coordinates. The compiler
 * witness establishes a possible source route; execution must retain the actual
 * router, parser and middleware. These ports certify ingress control only. */
export function deriveTrpcBoundaryControlContract(input: Omit<DeriveBoundaryControlContractInputV1, "exportName"> & { witness: TrpcContractWitness; artifact: string; artifactSha256: string }): BoundaryControlContractV1 {
  const { witness } = input, query = witness.query;
  if ((query.entryKind ?? "router") !== "router" || !query.exportName || !/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(query.exportName)
    || witness.status !== "resolved-source" || witness.typeStatus !== "resolved-type" || witness.gaps.length || witness.inputGaps?.length
    || witness.vendor.name !== "@trpc/server" || witness.vendor.version !== "11.18.0"
    || !["query", "mutation"].includes(witness.operation ?? "") || !witness.targets.length
    || !query.route.length || query.route.some(segment => !/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(segment) || ["__proto__", "prototype", "constructor", "then"].includes(segment))) throw new Error("tRPC controls require a complete installed-vendor source router witness for a query or mutation.");
  if (!/^protocol-contract-[0-9a-f-]+\.json$/u.test(input.artifact) || !/^[a-f0-9]{64}$/u.test(input.artifactSha256)) throw new Error("tRPC controls require their immutable compiler artifact.");
  if (input.localCuts?.length) throw new Error("tRPC route controls cannot replace local router construction dependencies.");
  const boundaryPath = cleanPath(input.boundaryPath);
  if (query.sourcePath !== boundaryPath) throw new Error("tRPC witness belongs to another source entry.");
  const exportPath = [query.exportName, ...query.route];
  const base = deriveBoundaryControlContract({ ...input, exportName: query.exportName });
  for (const target of witness.targets) if (!base.sourceFiles.some(source => source.path === target.path && source.sha256 === target.sha256)) throw new Error("tRPC source target is outside the unchanged executable source closure.");
  const source = input.sources.find(source => source.path === boundaryPath)!;
  const anchor: BoundarySourceAnchorV1 = { path: boundaryPath, sourceSha256: sha256(source.source), syntaxPath: [], start: 0, end: source.source.length, anchorSha256: hashCanonical({ source: sha256(source.source), witness, artifactSha256: input.artifactSha256 }) };
  const ports = [0, 1].map((parameterIndex): BoundaryControlPortV1 => {
    const coordinate: BoundaryControlCoordinateV1 = { kind: "argument", exportPath, parameterIndex, propertyPath: [], operation: "read" };
    const injectionSurface: BoundaryControlInjectionSurfaceV1 = { kind: "argument", parameterIndex, propertyPath: [] };
    const capabilities: BoundaryControlCapabilityV1[] = ["value"];
    return { id: portId(boundaryPath, exportPath, coordinate, injectionSurface, capabilities, anchor), coordinate, injectionSurface, capabilities, conflictKey: hashCanonical(injectionSurface), anchor, completeness: "exact" };
  }).sort((a, b) => a.id.localeCompare(b.id));
  const open = openFinding(boundaryPath, exportPath, "unresolved-call", "These are raw caller context (argument 0) and raw input (argument 1), not parsed resolver arguments. Middleware may reject or transform them. Handler execution, initialization, effects and state coverage require independent observations.", ["return", "throw", "callback"], anchor);
  const invocation = { kind: "trpc-caller" as const, routerExport: query.exportName, route: query.route, operation: witness.operation as "query" | "mutation", schemaVersion: 2 as const, artifact: input.artifact, artifactSha256: input.artifactSha256, vendor: witness.vendor };
  const unsigned = { schemaVersion: 1 as const, boundaryPath, exportPath, sourceFiles: base.sourceFiles, localEdges: base.localEdges, localCuts: base.localCuts, closureSha256: base.closureSha256, ports, openFindings: [open], completeness: { status: "open" as const, openFindingIds: [open.id] }, invocation };
  const contractSha256 = hashCanonical(unsigned);
  return { ...unsigned, id: `BCON-${contractSha256.slice(0, 16).toUpperCase()}`, contractSha256 };
}

/** Validate the complete self-commitment before trusting any lookup. */
export function validateBoundaryControlContract(contract: BoundaryControlContractV1): void {
  const { id: _id, contractSha256: _digest, ...unsigned } = contract;
  const expected = hashCanonical(unsigned);
  if (contract.contractSha256 !== expected || contract.id !== `BCON-${expected.slice(0, 16).toUpperCase()}`) throw new Error("Boundary control contract digest does not match its content.");
  if (contract.ports.some(({ completeness }) => completeness !== "exact")) throw new Error("Only exact source-derived ports may appear in a boundary control contract.");
  if (new Set(contract.ports.map(({ id }) => id)).size !== contract.ports.length || new Set(contract.openFindings.map(({ id }) => id)).size !== contract.openFindings.length) throw new Error("Boundary control contract IDs must be unique.");
  for (const port of contract.ports) {
    const expectedId = portId(contract.boundaryPath, contract.exportPath, port.coordinate, port.injectionSurface, port.capabilities, port.anchor);
    if (port.id !== expectedId) throw new Error(`Boundary control port '${port.id}' does not match its source coordinate.`);
  }
}

/** Re-derive from source, catching stale or caller-substituted contracts. */
export function verifyBoundaryControlContract(contract: BoundaryControlContractV1, input: DeriveBoundaryControlContractInputV1): void {
  if (contract.processAdapter) throw new Error("A process control contract must be verified against its operator-owned process adapter.");
  validateBoundaryControlContract(contract);
  const current = deriveBoundaryControlContract(input);
  if (canonicalJson(current) !== canonicalJson(contract)) throw new Error("Boundary control contract does not match the current source closure.");
}

export function verifyProcessBoundaryControlContract(contract: BoundaryControlContractV1, input: DeriveProcessBoundaryControlContractInputV1): void {
  validateBoundaryControlContract(contract);
  if (!contract.processAdapter) throw new Error("Boundary control contract is not a process adapter contract.");
  const current = deriveProcessBoundaryControlContract(input);
  if (canonicalJson(current) !== canonicalJson(contract)) throw new Error("Process boundary control contract does not match the current adapter or source inventory.");
}

export function lookupBoundaryControlPort(contract: BoundaryControlContractV1, portIdValue: string): BoundaryControlPortV1 | undefined {
  validateBoundaryControlContract(contract);
  return contract.ports.find(({ id }) => id === portIdValue);
}

export function validateBoundaryControlBinding(contract: BoundaryControlContractV1, binding: BoundaryControlBindingReferenceV1): BoundaryControlPortV1 {
  validateBoundaryControlContract(contract);
  if (binding.contractId !== contract.id || cleanPath(binding.boundaryPath) !== contract.boundaryPath || parseExportPath(binding.exportName).join(".") !== contract.exportPath.join(".")) throw new Error("Boundary control binding does not target the exact frozen contract coordinate.");
  const port = contract.ports.find(({ id }) => id === binding.portId);
  if (!port) throw new Error(`Boundary control port '${binding.portId}' is not exact or does not exist.`);
  if (!port.capabilities.includes(binding.capability)) throw new Error(`Boundary control port '${binding.portId}' cannot receive '${binding.capability}'.`);
  return port;
}

function importBindings(sourceFile: ts.SourceFile, localEdges: BoundaryControlLocalEdgeV1[], localCuts: BoundaryControlLocalCutV1[], entryExportPath: string[], openFindings: BoundaryControlOpenFindingV1[]): Map<string, Reference> {
  const values = new Map<string, Reference>();
  const ref = (specifier: string, exportPath: string[]): ImportReference => {
    const edge = localEdges.find(({ from, specifier: candidate }) => from === sourceFile.fileName && candidate === specifier);
    const cut = localCuts.find(({ from, specifier: candidate, to }) => from === sourceFile.fileName && candidate === specifier && to === edge?.to);
    return { kind: "import", from: sourceFile.fileName, specifier, exportPath, controllable: !edge || Boolean(cut), ...(cut ? { localCutSha256: cut.sha256 } : {}) };
  };
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text, clause = statement.importClause;
    // A relative specifier names local source. Without its supplied edge the
    // target is unknown, so its bindings stay unbound behind an open finding
    // instead of becoming controllable module ports.
    if (clause && !clause.isTypeOnly && /^\.\.?(?:\/|$)/u.test(specifier) && !localEdges.some(({ from, specifier: candidate }) => from === sourceFile.fileName && candidate === specifier)) {
      openFindings.push(openFinding(sourceFile.fileName, entryExportPath, "unresolved-import", `Relative import '${specifier}' has no supplied local edge, so its target is outside the proven source closure.`, ["value", "return", "throw", "callback"], sourceAnchor(sourceFile, sha256(sourceFile.text), statement)));
      continue;
    }
    if (!clause?.isTypeOnly) {
      if (clause?.name) values.set(clause.name.text, ref(specifier, ["default"]));
      if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) values.set(clause.namedBindings.name.text, ref(specifier, []));
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) for (const element of clause.namedBindings.elements) if (!element.isTypeOnly) values.set(element.name.text, ref(specifier, [element.propertyName?.text ?? element.name.text]));
    }
  }
  return values;
}

function parameterBindings(root: ts.FunctionLikeDeclaration, sourceFile: ts.SourceFile, boundaryPath: string, exportPath: string[], openFindings: BoundaryControlOpenFindingV1[]): Map<string, Reference> {
  const values = new Map<string, Reference>();
  const bind = (name: ts.BindingName, parameterIndex: number, propertyPath: string[]): void => {
    if (ts.isIdentifier(name)) { values.set(name.text, { kind: "argument", parameterIndex, propertyPath, directlyCallable: true }); return; }
    if (ts.isObjectBindingPattern(name)) {
      for (const element of name.elements) {
        if (element.dotDotDotToken || element.propertyName && !ts.isIdentifier(element.propertyName) && !ts.isStringLiteralLike(element.propertyName) && !ts.isNumericLiteral(element.propertyName)) {
          const anchor = sourceAnchor(sourceFile, sha256(sourceFile.text), element);
          openFindings.push(openFinding(boundaryPath, exportPath, "computed-property", "Rest or computed parameter binding is outside the exact argument-port subset.", ["value", "callback"], anchor));
          continue;
        }
        const property = element.propertyName && (ts.isIdentifier(element.propertyName) || ts.isStringLiteralLike(element.propertyName) || ts.isNumericLiteral(element.propertyName)) ? element.propertyName.text : ts.isIdentifier(element.name) ? element.name.text : null;
        if (property !== null) bind(element.name, parameterIndex, [...propertyPath, property]);
      }
      return;
    }
    for (const [index, element] of name.elements.entries()) {
      if (!element || ts.isOmittedExpression(element)) continue;
      if (element.dotDotDotToken) {
        const anchor = sourceAnchor(sourceFile, sha256(sourceFile.text), element);
        openFindings.push(openFinding(boundaryPath, exportPath, "computed-property", "Rest array parameter binding is outside the exact argument-port subset.", ["value", "callback"], anchor));
      } else bind(element.name, parameterIndex, [...propertyPath, String(index)]);
    }
  };
  // A top-level rest parameter binds an array of the remaining arguments, not
  // one positional argument. It stays unbound, so every use of it is an open
  // finding or an unresolved call rather than an exact port on its index.
  root.parameters.forEach((parameter, index) => {
    if (!parameter.dotDotDotToken) { bind(parameter.name, index, []); return; }
    const anchor = sourceAnchor(sourceFile, sha256(sourceFile.text), parameter);
    openFindings.push(openFinding(boundaryPath, exportPath, "computed-property", "Rest parameter binding is outside the exact argument-port subset.", ["value", "callback"], anchor));
  });
  return values;
}

function duplicateBindingNames(root: ts.FunctionLikeDeclaration, initial: Map<string, Reference>): Set<string> {
  const counts = new Map([...initial.keys()].map((name) => [name, 1]));
  const record = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) counts.set(name.text, (counts.get(name.text) ?? 0) + 1);
    else for (const element of name.elements) if (element && !ts.isOmittedExpression(element)) record(element.name);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node)) record(node.name);
    if (node !== root && ts.isFunctionLike(node)) for (const parameter of node.parameters) record(parameter.name);
    ts.forEachChild(node, visit);
  };
  if (root.body) visit(root.body);
  return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
}

function deriveAliases(context: AnalysisContext): void {
  const declarations: ts.VariableDeclaration[] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer) declarations.push(node);
    if (ts.isFunctionLike(node)) return;
    ts.forEachChild(node, collect);
  };
  if (context.root.body) collect(context.root.body);
  let changed = true;
  while (changed) {
    changed = false;
    for (const declaration of declarations) {
      const list = declaration.parent;
      const isConst = ts.isVariableDeclarationList(list) && Boolean(list.flags & ts.NodeFlags.Const);
      const resolved = resolveReference(declaration.initializer!, context);
      if (!resolved) continue;
      if (!isDirectRootDeclaration(declaration, context.root)) { addOpen(context, declaration, "ambiguous-control-flow", "A block- or callback-scoped alias is not visible at one unambiguous entrypoint coordinate.", capabilitiesForReference(resolved)); continue; }
      if (!isConst) { addOpen(context, declaration, "mutable-alias", "A mutable alias cannot authorize an exact control port.", capabilitiesForReference(resolved)); continue; }
      if (ts.isIdentifier(declaration.name)) {
        if (!context.bindings.has(declaration.name.text) && !context.shadowedNames.has(declaration.name.text)) { context.bindings.set(declaration.name.text, resolved); changed = true; }
        continue;
      }
      if (ts.isObjectBindingPattern(declaration.name)) for (const element of declaration.name.elements) {
        if (element.dotDotDotToken || !ts.isIdentifier(element.name)) { addOpen(context, element, "computed-property", "Only statically named immutable destructuring aliases are exact.", capabilitiesForReference(resolved)); continue; }
        const property = element.propertyName && (ts.isIdentifier(element.propertyName) || ts.isStringLiteralLike(element.propertyName)) ? element.propertyName.text : element.name.text;
        const child = appendReference(resolved, property);
        if (child && !context.bindings.has(element.name.text) && !context.shadowedNames.has(element.name.text)) { context.bindings.set(element.name.text, child); changed = true; }
      }
    }
  }
}

function visitExecutable(node: ts.Node | undefined, context: AnalysisContext): void {
  if (!node) return;
  const visit = (current: ts.Node): void => {
    if (current !== node && ts.isFunctionLike(current)) return;
    if (ts.isJsxElement(current) || ts.isJsxSelfClosingElement(current) || ts.isJsxFragment(current) || ts.isTaggedTemplateExpression(current)) {
      addOpen(context, current, "unresolved-call", "JSX or tagged-template execution requires a runtime/compiler boundary outside the exact static port subset.", ["value", "return", "throw"]);
      return;
    }
    if ((ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) && current.questionDotToken) addOpen(context, current, "computed-property", "Optional property access has an execution-dependent receiver.", ["value", "return", "throw"]);
    if (ts.isCallExpression(current) || ts.isNewExpression(current)) analyzeCall(current, context);
    if (ts.isElementAccessExpression(current) && !staticElementName(current.argumentExpression)) {
      const reference = resolveReference(current.expression, context);
      if (reference && reference.kind !== "scheduler") addOpen(context, current, "computed-property", "A computed property cannot be assigned one immutable source port.", capabilitiesForReference(reference));
    }
    if (isOutermostReferenceExpression(current)) analyzeRead(current, context);
    ts.forEachChild(current, visit);
  };
  visit(node);
}

function analyzeCall(call: ts.CallExpression | ts.NewExpression, context: AnalysisContext): void {
  if (ts.isCallExpression(call) && call.expression.kind === ts.SyntaxKind.ImportKeyword) { addOpen(context, call, "dynamic-import", "Dynamic import selection is not an exact module-world port.", ["return", "throw"]); return; }
  if (ts.isCallExpression(call) && call.questionDotToken) { addOpen(context, call, "computed-property", "Optional invocation has an execution-dependent target.", ["return", "throw", "callback"]); return; }
  const expression = call.expression;
  if (!expression) return;
  if (isNativePromiseSchedule(expression)) addOpen(context, call, "native-promise-schedule", "Native Promise scheduling is observable but not an exact controllable schedule port.", ["release-order"]);
  const reference = resolveReference(expression, context);
  if (!reference) {
    if (!isHarmlessKnownCall(expression)) addOpen(context, call, "unresolved-call", "Call target cannot be resolved to an exact argument, import, ambient, or scheduler port.", ["return", "throw", "callback"]);
    return;
  }
  if (ambiguousControlFlow(call, context.root)) { addOpen(context, call, "ambiguous-control-flow", "A call under branching or repeated control flow has no single statically complete occurrence.", capabilitiesForReference(reference)); return; }
  if (reference.kind === "argument") {
    if (!reference.directlyCallable) {
      const receiver = argumentCallReceiver(call, reference, context);
      addPort(context, call, { kind: "argument", exportPath: context.exportPath, parameterIndex: receiver.parameterIndex, propertyPath: receiver.propertyPath, operation: "read" }, { kind: "argument", parameterIndex: receiver.parameterIndex, propertyPath: receiver.propertyPath }, ["value"]);
      return;
    }
    const occurrenceKey = `${reference.parameterIndex}:${reference.propertyPath.join(".")}`, occurrence = (context.callbackOccurrences.get(occurrenceKey) ?? 0) + 1;
    context.callbackOccurrences.set(occurrenceKey, occurrence);
    addPort(context, call, { kind: "callback", exportPath: context.exportPath, parameterIndex: reference.parameterIndex, propertyPath: reference.propertyPath, invocationIndex: occurrence - 1, via: "direct" }, { kind: "argument", parameterIndex: reference.parameterIndex, propertyPath: reference.propertyPath }, ["callback", ...(callResultConsumed(call) ? ["return" as const] : []), "throw"]);
    return;
  }
  if (reference.kind === "import") {
    if (!reference.controllable) { addOpen(context, call, "real-local-call", `Local import '${reference.specifier}' remains real; derive ports from its reachable source or cut the exact edge.`, ["return", "throw", "callback"]); return; }
    const coordinate: BoundaryControlCoordinateV1 = { kind: "import", from: reference.from, specifier: reference.specifier, exportPath: reference.exportPath, operation: ts.isNewExpression(call) ? "construct" : "call", ...(reference.localCutSha256 ? { localCutSha256: reference.localCutSha256 } : {}) };
    addPort(context, call, coordinate, { kind: "module", ...(reference.localCutSha256 ? { from: reference.from } : {}), specifier: reference.specifier, exportPath: reference.exportPath }, [...(callResultConsumed(call) ? ["return" as const] : []), "throw"]);
    for (const argument of call.arguments ?? []) {
      const passed = resolveReference(argument, context);
      if (passed?.kind === "argument" && context.callableArgumentKeys.has(argumentKey(passed))) addOpen(context, argument, "callback-escape", "A source-proven callable argument crosses into a dependency; source alone does not prove whether the dependency invokes it.", ["callback"]);
    }
    return;
  }
  if (reference.kind === "ambient") { analyzeAmbientCall(call, reference, context); return; }
  analyzeSchedule(call, reference, context);
}

function analyzeRead(node: ts.Node, context: AnalysisContext): void {
  if (node.parent && (ts.isCallExpression(node.parent) || ts.isNewExpression(node.parent)) && node.parent.expression === node) return;
  if (isWriteTarget(node)) return;
  const reference = resolveReference(node as ts.Expression, context);
  if (!reference) return;
  const portable = reference.kind === "argument" || reference.kind === "import" && reference.controllable || reference.kind === "ambient" && reference.propertyPath.at(-1) === "length";
  // A read that would be a port but sits under branching has no single
  // statically complete occurrence, exactly like a call; it stays open.
  if (ambiguousControlFlow(node, context.root)) { if (portable) addOpen(context, node, "ambiguous-control-flow", "A read under branching or repeated control flow has no single statically complete occurrence.", capabilitiesForReference(reference)); return; }
  if (reference.kind === "argument") addPort(context, node, { kind: "argument", exportPath: context.exportPath, parameterIndex: reference.parameterIndex, propertyPath: reference.propertyPath, operation: "read" }, { kind: "argument", parameterIndex: reference.parameterIndex, propertyPath: reference.propertyPath }, ["value"]);
  if (reference.kind === "import" && reference.controllable) addPort(context, node, { kind: "import", from: reference.from, specifier: reference.specifier, exportPath: reference.exportPath, operation: "read", ...(reference.localCutSha256 ? { localCutSha256: reference.localCutSha256 } : {}) }, { kind: "module", ...(reference.localCutSha256 ? { from: reference.from } : {}), specifier: reference.specifier, exportPath: reference.exportPath }, ["value"]);
  if (reference.kind === "ambient" && reference.propertyPath.at(-1) === "length") addPort(context, node, { kind: "ambient", global: reference.global, operation: "length", key: { kind: "none" } }, { kind: "ambient", global: reference.global, key: null }, ["ambient-state"]);
}

function analyzeAmbientCall(call: ts.CallExpression | ts.NewExpression, reference: AmbientReference, context: AnalysisContext): void {
  if (ts.isNewExpression(call)) { addOpen(context, call, "computed-property", "Ambient storage cannot be constructed.", ["ambient-state"]); return; }
  const operation = reference.propertyPath.at(-1);
  if (operation !== "getItem" && operation !== "key") return;
  const argument = call.arguments[0];
  if (operation === "key" && argument && ts.isNumericLiteral(unwrap(argument))) {
    addPort(context, call, { kind: "ambient", global: reference.global, operation, key: { kind: "literal", value: unwrap(argument).getText(context.sourceFile) } }, { kind: "ambient", global: reference.global, key: null }, ["ambient-state"]);
    return;
  }
  if (!argument) { addOpen(context, call, "dynamic-ambient-key", `Ambient ${operation} has no exact key argument.`, ["ambient-state"]); return; }
  const value = unwrap(argument);
  if (ts.isStringLiteralLike(value)) {
    addPort(context, call, { kind: "ambient", global: reference.global, operation, key: { kind: "literal", value: value.text } }, { kind: "ambient", global: reference.global, key: value.text }, ["ambient-state"]);
    return;
  }
  const keyReference = resolveReference(value, context);
  if (keyReference?.kind === "argument") {
    addPort(context, call, { kind: "ambient", global: reference.global, operation, key: { kind: "argument", parameterIndex: keyReference.parameterIndex, propertyPath: keyReference.propertyPath } }, { kind: "ambient", global: reference.global, key: null }, ["ambient-state"]);
    return;
  }
  addOpen(context, call, "dynamic-ambient-key", `Ambient ${operation} key is not a literal or exact argument coordinate.`, ["ambient-state"]);
}

function analyzeSchedule(call: ts.CallExpression | ts.NewExpression, reference: SchedulerReference, context: AnalysisContext): void {
  if (ts.isNewExpression(call) || reference.name === "setInterval") { addOpen(context, call, "unsupported-schedule", `Scheduler '${reference.name}' is repeated or constructed and has no finite occurrence.`, ["release-order", "advance-time"]); return; }
  const callback = call.arguments[0], delay = call.arguments[1];
  if (!callback) { addOpen(context, call, "unsupported-schedule", `Scheduler '${reference.name}' has no callback.`, ["release-order"]); return; }
  let callbackCoordinate: "inline" | { parameterIndex: number; propertyPath: string[] };
  if (ts.isArrowFunction(unwrap(callback)) || ts.isFunctionExpression(unwrap(callback))) callbackCoordinate = "inline";
  else {
    const callbackReference = resolveReference(callback, context);
    if (callbackReference?.kind !== "argument") { addOpen(context, call, "unsupported-schedule", `Scheduler '${reference.name}' callback is not inline or an exact argument port.`, ["release-order", "callback"]); return; }
    callbackCoordinate = { parameterIndex: callbackReference.parameterIndex, propertyPath: callbackReference.propertyPath };
    const occurrenceKey = `${callbackReference.parameterIndex}:${callbackReference.propertyPath.join(".")}`, occurrence = (context.callbackOccurrences.get(occurrenceKey) ?? 0) + 1;
    context.callbackOccurrences.set(occurrenceKey, occurrence);
    addPort(context, call, { kind: "callback", exportPath: context.exportPath, parameterIndex: callbackReference.parameterIndex, propertyPath: callbackReference.propertyPath, invocationIndex: occurrence - 1, via: "schedule" }, { kind: "argument", parameterIndex: callbackReference.parameterIndex, propertyPath: callbackReference.propertyPath }, ["callback"]);
  }
  let delayMs: number | null = null;
  if (reference.name === "setTimeout") {
    const unwrappedDelay = delay ? unwrap(delay) : undefined;
    if (unwrappedDelay && !ts.isNumericLiteral(unwrappedDelay)) { addOpen(context, call, "unsupported-schedule", "setTimeout delay is not a finite numeric literal.", ["advance-time", "release-order"]); return; }
    delayMs = unwrappedDelay ? Number(unwrappedDelay.text) : 0;
  }
  const occurrence = context.scheduleOccurrences.get(reference.name) ?? 0;
  context.scheduleOccurrences.set(reference.name, occurrence + 1);
  const capabilities: BoundaryControlCapabilityV1[] = reference.name === "setTimeout" ? ["advance-time", "release-order"] : ["release-order"];
  const anchor = sourceAnchor(context.sourceFile, context.sourceSha256, call);
  addPort(context, call, { kind: "schedule", scheduler: reference.name, occurrence, delayMs, callback: callbackCoordinate }, { kind: "schedule", eventAnchorSha256: anchor.anchorSha256 }, capabilities);
  const unwrappedCallback = unwrap(callback);
  if (ts.isArrowFunction(unwrappedCallback) || ts.isFunctionExpression(unwrappedCallback)) visitExecutable(unwrappedCallback.body, context);
}

function resolveReference(expression: ts.Expression, context: AnalysisContext): Reference | null {
  const value = unwrap(expression);
  if (ts.isIdentifier(value)) {
    if (context.shadowedNames.has(value.text)) return null;
    const bound = context.bindings.get(value.text);
    if (bound) return bound;
    if (context.locallyDeclaredNames.has(value.text)) return null;
    if (AMBIENT_GLOBALS.has(value.text as "localStorage" | "sessionStorage")) return { kind: "ambient", global: value.text as "localStorage" | "sessionStorage", propertyPath: [] };
    if (["queueMicrotask", "setImmediate", "setInterval", "setTimeout"].includes(value.text)) return { kind: "scheduler", name: value.text as SchedulerReference["name"] };
    return null;
  }
  if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) {
    if (value.questionDotToken) return null;
    const property = ts.isPropertyAccessExpression(value) ? value.name.text : staticElementName(value.argumentExpression);
    if (property === null) return null;
    if ((ts.isIdentifier(value.expression)) && ["globalThis", "self", "window"].includes(value.expression.text) && AMBIENT_GLOBALS.has(property as "localStorage" | "sessionStorage")) return { kind: "ambient", global: property as "localStorage" | "sessionStorage", propertyPath: [] };
    const parent = resolveReference(value.expression, context);
    return parent ? appendReference(parent, property) : null;
  }
  return null;
}

function appendReference(reference: Reference, property: string): Reference | null {
  if (reference.kind === "argument") return { ...reference, propertyPath: [...reference.propertyPath, property], directlyCallable: false };
  if (reference.kind === "import") return { ...reference, exportPath: [...reference.exportPath, property] };
  if (reference.kind === "ambient") return { ...reference, propertyPath: [...reference.propertyPath, property] };
  return null;
}

function addPort(context: AnalysisContext, node: ts.Node, coordinate: BoundaryControlCoordinateV1, injectionSurface: BoundaryControlInjectionSurfaceV1, capabilities: BoundaryControlCapabilityV1[]): void {
  const anchor = sourceAnchor(context.sourceFile, context.sourceSha256, node), sortedCapabilities = [...new Set(capabilities)].sort() as BoundaryControlCapabilityV1[];
  const id = portId(context.boundaryPath, context.exportPath, coordinate, injectionSurface, sortedCapabilities, anchor);
  if (context.portSignatures.has(id)) return;
  context.portSignatures.add(id);
  context.ports.push({ id, coordinate, injectionSurface, capabilities: sortedCapabilities, conflictKey: hashCanonical(injectionSurface), anchor, completeness: "exact" });
}

function directCallableArgumentKeys(node: ts.Node | undefined, context: AnalysisContext): Set<string> {
  const keys = new Set<string>();
  if (!node) return keys;
  const visit = (current: ts.Node): void => {
    if (ts.isCallExpression(current)) {
      const reference = resolveReference(current.expression, context);
      if (reference?.kind === "argument" && reference.directlyCallable) keys.add(argumentKey(reference));
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
  return keys;
}

/** Return the value coordinate that owns a non-direct method call.  Calling
 * `remoteUrl.replace()` consumes `remoteUrl`; the caller cannot replace the
 * String prototype method at an argument property port.  For nested values,
 * `options.client.send()` consumes the exact `options.client` receiver. */
function argumentCallReceiver(call: ts.CallExpression | ts.NewExpression, reference: ArgumentReference, context: AnalysisContext): ArgumentReference {
  const expression = unwrap(call.expression);
  if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
    const receiver = resolveReference(expression.expression, context);
    if (receiver?.kind === "argument") return receiver;
  }
  return { ...reference, propertyPath: reference.propertyPath.slice(0, -1), directlyCallable: false };
}

function deriveModuleInstantiationOpen(context: AnalysisContext): void {
  for (const statement of context.sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && !statement.importClause) addOpen(context, statement, "dynamic-import", `Side-effect import '${statement.moduleSpecifier.text}' has no value-bearing control port.`, ["return", "throw"]);
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) addOpen(context, statement, "dynamic-import", "Re-exported module initialization is outside the selected export's exact use graph.", ["return", "throw"]);
    if (ts.isImportEqualsDeclaration(statement)) addOpen(context, statement, "dynamic-import", "TypeScript import-equals requires a separate exact module adapter.", ["value", "return", "throw"]);
  }
}

function argumentKey(reference: ArgumentReference): string { return `${reference.parameterIndex}:${reference.propertyPath.join(".")}`; }

function addOpen(context: AnalysisContext, node: ts.Node, kind: BoundaryControlOpenKindV1, reason: string, capabilities: BoundaryControlCapabilityV1[]): void {
  const item = openFinding(context.boundaryPath, context.exportPath, kind, reason, capabilities, sourceAnchor(context.sourceFile, context.sourceSha256, node));
  if (context.openSignatures.has(item.id)) return;
  context.openSignatures.add(item.id); context.openFindings.push(item);
}

function openFinding(boundaryPath: string, exportPath: string[], kind: BoundaryControlOpenKindV1, reason: string, capabilities: BoundaryControlCapabilityV1[], anchor: BoundarySourceAnchorV1): BoundaryControlOpenFindingV1 {
  const affectedCapabilities = [...new Set(capabilities)].sort() as BoundaryControlCapabilityV1[];
  const id = `OPEN-${hashCanonical({ boundaryPath, exportPath, kind, reason, affectedCapabilities, anchor }).slice(0, 16).toUpperCase()}` as const;
  return { id, kind, reason, affectedCapabilities, anchor };
}

function portId(boundaryPath: string, exportPath: string[], coordinate: BoundaryControlCoordinateV1, injectionSurface: BoundaryControlInjectionSurfaceV1, capabilities: BoundaryControlCapabilityV1[], anchor: BoundarySourceAnchorV1): `PORT-${string}` {
  return `PORT-${hashCanonical({ boundaryPath, exportPath, coordinate, injectionSurface, capabilities, anchor }).slice(0, 16).toUpperCase()}`;
}

function findEntrypoint(sourceFile: ts.SourceFile, exportPath: string[]): ts.FunctionLikeDeclaration | null {
  const [rootName, ...members] = exportPath;
  let value: ts.Node | undefined;
  for (const statement of sourceFile.statements) {
    if (ts.isClassDeclaration(statement) && hasExport(statement) && ((rootName === "default" && hasDefault(statement)) || statement.name?.text === rootName)) {
      if (members.length !== 2 || members[0] !== "prototype" || statement.heritageClauses?.length || ts.canHaveDecorators(statement) && ts.getDecorators(statement)?.length) return null;
      const matching = statement.members.filter(member => propertyName(member.name) === members[1]);
      const method = matching.length === 1 ? matching[0] : undefined;
      if (!method || !ts.isMethodDeclaration(method) || !method.body || method.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.StaticKeyword || modifier.kind === ts.SyntaxKind.PrivateKeyword || modifier.kind === ts.SyntaxKind.ProtectedKeyword) || ts.canHaveDecorators(method) && ts.getDecorators(method)?.length) return null;
      return method;
    }
    if (ts.isFunctionDeclaration(statement) && hasExport(statement) && ((rootName === "default" && hasDefault(statement)) || statement.name?.text === rootName)) { value = statement; break; }
    if (ts.isVariableStatement(statement) && hasExport(statement)) for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name) && declaration.name.text === rootName) value = declaration.initializer;
    if (rootName === "default" && ts.isExportAssignment(statement)) value = statement.expression;
  }
  for (const member of members) {
    value = unwrapNode(value);
    if (!value || !ts.isObjectLiteralExpression(value)) return null;
    const property = value.properties.find((candidate) => propertyName(candidate.name) === member);
    value = property && (ts.isPropertyAssignment(property) ? property.initializer : ts.isMethodDeclaration(property) ? property : undefined);
  }
  value = unwrapNode(value);
  return value && isFunctionLikeWithBody(value) ? value : null;
}

function sourceAnchor(sourceFile: ts.SourceFile, sourceSha256: string, node: ts.Node): BoundarySourceAnchorV1 {
  const start = node.getStart(sourceFile), end = node.getEnd();
  const syntaxPath: number[] = []; let current: ts.Node = node;
  while (current.parent) {
    const parent = current.parent, children: ts.Node[] = [];
    parent.forEachChild((child) => { children.push(child); });
    const index = children.indexOf(current);
    if (index < 0) throw new Error("Boundary control analyzer could not derive an exact syntax coordinate.");
    syntaxPath.unshift(index); current = parent;
  }
  return { path: sourceFile.fileName, sourceSha256, syntaxPath, start, end, anchorSha256: sha256(sourceFile.text.slice(start, end)) };
}

function ambiguousControlFlow(node: ts.Node, root: ts.Node): boolean {
  let current = node.parent;
  while (current && current !== root) { if (CONTROL_FLOW_KINDS.has(current.kind)) return true; current = current.parent; }
  return false;
}

function isNativePromiseSchedule(expression: ts.LeftHandSideExpression): boolean {
  if (ts.isPropertyAccessExpression(expression) && ["then", "catch", "finally"].includes(expression.name.text)) return true;
  const path = expressionPath(expression);
  return Boolean(path && path[0] === "Promise" && ["all", "allSettled", "any", "race", "resolve", "reject"].includes(path.at(-1)!));
}

function isHarmlessKnownCall(expression: ts.LeftHandSideExpression): boolean {
  const path = expressionPath(expression);
  return Boolean(path && (["Boolean", "Number", "String"].includes(path[0]!) || path.join(".") === "JSON.stringify" || path.join(".") === "JSON.parse"));
}

/** A successful call result is a controllable value only when product code
 * consumes it. Rejection/throw remains a real control even for an ignored or
 * merely-awaited result. This blocks laundering arbitrary finite values into
 * cleanup calls whose return value cannot affect product behavior. */
function callResultConsumed(call: ts.CallExpression | ts.NewExpression): boolean {
  let current: ts.Expression = call;
  while (true) {
    const parent = current.parent;
    if (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent) || ts.isNonNullExpression(parent) || ts.isAwaitExpression(parent)) {
      current = parent;
      continue;
    }
    return !ts.isExpressionStatement(parent) && !ts.isVoidExpression(parent);
  }
}

function expressionPath(expression: ts.Expression): string[] | null {
  const value = unwrap(expression);
  if (ts.isIdentifier(value)) return [value.text];
  if (ts.isPropertyAccessExpression(value)) { const parent = expressionPath(value.expression); return parent ? [...parent, value.name.text] : null; }
  if (ts.isElementAccessExpression(value)) { const property = staticElementName(value.argumentExpression), parent = expressionPath(value.expression); return property !== null && parent ? [...parent, property] : null; }
  return null;
}

function isOutermostReferenceExpression(node: ts.Node): boolean {
  if (!ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return false;
  if (isDeclarationName(node)) return false;
  const parent = node.parent;
  if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node) return false;
  return true;
}

function isWriteTarget(node: ts.Node): boolean {
  const parent = node.parent;
  if (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return true;
  return (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator)
    || ts.isDeleteExpression(parent) && parent.expression === node;
}

function declaredNames(sourceFile: ts.SourceFile, root: ts.FunctionLikeDeclaration): Set<string> {
  const names = new Set<string>();
  const record = (name: ts.BindingName | ts.DeclarationName | undefined): void => {
    if (!name) return;
    if (ts.isIdentifier(name)) names.add(name.text);
    else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) for (const element of name.elements) if (element && !ts.isOmittedExpression(element)) record(element.name);
  };
  for (const parameter of root.parameters) record(parameter.name);
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node)) record(node.name);
    if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) record(node.name);
    // An import left unbound (for example a relative import without its edge)
    // must never resolve to the ambient or scheduler global it shadows.
    if (ts.isImportClause(node) || ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isImportEqualsDeclaration(node)) record(node.name);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return names;
}

function isDirectRootDeclaration(declaration: ts.VariableDeclaration, root: ts.FunctionLikeDeclaration): boolean {
  return ts.isVariableDeclarationList(declaration.parent)
    && ts.isVariableStatement(declaration.parent.parent)
    && Boolean(root.body && ts.isBlock(root.body))
    && declaration.parent.parent.parent === root.body;
}

function isDeclarationName(node: ts.Node): boolean {
  const parent = node.parent;
  return (ts.isVariableDeclaration(parent) && parent.name === node)
    || (ts.isParameter(parent) && parent.name === node)
    || (ts.isImportClause(parent) && parent.name === node)
    || ts.isImportSpecifier(parent)
    || ts.isNamespaceImport(parent)
    || (ts.isBindingElement(parent) && (parent.name === node || parent.propertyName === node))
    || (ts.isFunctionDeclaration(parent) && parent.name === node)
    || (ts.isPropertyAccessExpression(parent) && parent.name === node)
    || (ts.isPropertyAssignment(parent) && parent.name === node)
    || (ts.isMethodDeclaration(parent) && parent.name === node);
}

function capabilitiesForReference(reference: Reference): BoundaryControlCapabilityV1[] {
  if (reference.kind === "argument") return ["value", "callback", "return", "throw"];
  if (reference.kind === "import") return ["value", "return", "throw", "callback"];
  if (reference.kind === "ambient") return ["ambient-state"];
  return ["release-order", "advance-time"];
}

function normalizeEdges(edges: readonly BoundaryControlLocalEdgeV1[]): BoundaryControlLocalEdgeV1[] {
  const values = edges.map(({ from, specifier, to }) => ({ from: cleanPath(from), specifier, to: cleanPath(to) })).sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)));
  if (new Set(values.map(canonicalJson)).size !== values.length) throw new Error("Boundary control local edges must be unique.");
  return values;
}

function normalizeCuts(cuts: readonly BoundaryControlLocalCutV1[]): BoundaryControlLocalCutV1[] {
  const values = cuts.map(({ from, specifier, to, sha256: digest }) => ({ from: cleanPath(from), specifier, to: cleanPath(to), sha256: digest })).sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)));
  if (values.some(({ sha256: digest }) => !/^[a-f0-9]{64}$/u.test(digest))) throw new Error("Boundary control local cut hashes must be lowercase SHA-256 values.");
  if (new Set(values.map(canonicalJson)).size !== values.length) throw new Error("Boundary control local cuts must be unique.");
  return values;
}

function parseExportPath(value: string): string[] {
  if (!/^(?:default|[A-Za-z_$][A-Za-z0-9_$]*)(?:\.[A-Za-z_$][A-Za-z0-9_$]*){0,7}$/u.test(value)) throw new Error(`Invalid boundary export coordinate '${value}'.`);
  return value.split(".");
}

function cleanPath(value: string): string {
  const cleaned = value.replace(/\\/gu, "/").replace(/^\.\//u, "");
  if (!cleaned || cleaned.startsWith("/") || cleaned.split("/").includes("..")) throw new Error(`Boundary control path '${value}' must be repository-relative.`);
  return cleaned;
}

function comparePath(left: { path: string }, right: { path: string }): number { return left.path.localeCompare(right.path); }
function propertyName(name: ts.PropertyName | undefined): string | null { return name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) ? name.text : null; }
function staticElementName(value: ts.Expression | undefined): string | null { const item = value && unwrap(value); return item && (ts.isStringLiteralLike(item) || ts.isNumericLiteral(item)) ? item.text : null; }
function hasExport(node: ts.Node): boolean { return Boolean(ts.getModifiers(node as ts.HasModifiers)?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)); }
function hasDefault(node: ts.Node): boolean { return Boolean(ts.getModifiers(node as ts.HasModifiers)?.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword)); }
function isFunctionLikeWithBody(node: ts.Node): node is ts.FunctionLikeDeclaration { return ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node); }
function unwrapNode(node: ts.Node | undefined): ts.Node | undefined { let value = node; while (value && (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isTypeAssertionExpression(value) || ts.isNonNullExpression(value) || ts.isSatisfiesExpression(value))) value = value.expression; return value; }
function unwrap(expression: ts.Expression): ts.Expression { return unwrapNode(expression) as ts.Expression; }
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function hashCanonical(value: unknown): string { return sha256(canonicalJson(value)); }
function canonicalJson(value: unknown): string { return JSON.stringify(canonical(value)); }
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonical(item)]));
  return value;
}

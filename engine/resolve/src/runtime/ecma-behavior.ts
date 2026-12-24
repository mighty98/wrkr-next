import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { extname, posix } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { BehaviorEntity, BehaviorEvidence, BehaviorGap, BehaviorGraph, BehaviorRule, BehaviorTransfer, DeltaDimension } from "./behavior-graph.js";
import { BEHAVIOR_KERNEL_SHA256 } from "./behavior-graph.js";
import { HEAP_REFERENCE_KERNEL_SHA256, solveHeapReferences, type HeapReferenceModel, type HeapReferenceSolution } from "./heap-references.js";
import { createEcmaModuleSnapshot, ECMA_MODULE_SNAPSHOT_SHA256, type EcmaModuleLink } from "./ecma-module-snapshot.js";

export interface EcmaBehaviorSource { path: string; body: string; }
export interface EcmaBehaviorInput {
  sourceKey: string;
  sources: EcmaBehaviorSource[];
  compilerOptions?: ts.CompilerOptions;
  resolutionFiles?: EcmaBehaviorSource[];
}

export const ECMA_BEHAVIOR_ANALYZER_ID = "resolve-ecma-behavior@11";
export const ECMA_BEHAVIOR_ANALYZER_SHA256 = createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).update(HEAP_REFERENCE_KERNEL_SHA256).update(BEHAVIOR_KERNEL_SHA256).update(ECMA_MODULE_SNAPSHOT_SHA256).digest("hex");

interface Owner {
  id: string;
  name: string;
  node: ts.SourceFile | ts.FunctionLikeDeclaration | ts.ClassLikeDeclaration;
  path: string;
  evidence: BehaviorEvidence;
  parameters: string[];
  parameterSymbols: Map<ts.Symbol, string>;
  controlInputs?: string[];
  entryId: string;
  returnId: string;
  errorId: string;
}
type FunctionWithBody = ts.FunctionLikeDeclaration & { body: ts.ConciseBody };
type Invocation = ts.CallExpression | ts.NewExpression;
interface HeapAllocation {
  owner: Owner;
  literal?: ts.ObjectLiteralExpression | ts.ArrayLiteralExpression;
  parameterIndex?: number;
  receiver?: boolean;
  constructedBy?: Owner;
}
interface CallTarget { callee: Owner; receiver?: { expression: ts.Expression; locations: string[] }; }

interface BuildState {
  checker: ts.TypeChecker;
  paths: Map<string, string>;
  owners: Owner[];
  ownerByDeclaration: Map<ts.Declaration, Owner>;
  entities: Map<string, BehaviorEntity>;
  rules: Map<string, BehaviorRule>;
  gaps: Map<string, BehaviorGap>;
  bindings: Map<ts.Symbol, { id: string; owner: Owner }>;
  resolvedCalls: Array<CallTarget & { node: Invocation; caller: Owner; ports: CallPorts; callSiteId: string }>;
  implicitBases: Map<Owner, Owner>;
  heap?: {
    solution: HeapReferenceSolution;
    allocations: Map<string, HeapAllocation>;
    pointerFor: (node: ts.Expression, owner: Owner) => string | undefined;
    escapedLayouts: Set<string>;
    escapedClasses: Set<ts.ClassLikeDeclaration>;
    opaqueLayoutEffects: boolean;
  };
}

const DATA_DIMENSIONS: DeltaDimension[] = ["value", "shape", "presence", "cardinality", "identity", "authority"];
const PRIMITIVE_DATA_DIMENSIONS: DeltaDimension[] = ["value", "shape", "presence", "cardinality"];
const ERROR_DIMENSIONS: DeltaDimension[] = ["error", "value", "shape"];
const SCHEDULE_DIMENSIONS: DeltaDimension[] = ["timing", "ordering", "lifecycle"];
const CODE_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const VIRTUAL_ROOT = "/__resolve_ecma_behavior__";

/** Extracts source-backed exact or conservative ECMAScript dependencies.
 * Candidate method targets require receiver provenance and retain a blocking
 * dispatch gap. Neither inferred candidates nor heap summaries prove closure. */
export function buildEcmaBehaviorGraph(input: EcmaBehaviorInput): BehaviorGraph {
  return buildEcmaBehaviorAnalysis(input).graph;
}

export function buildEcmaBehaviorAnalysis(input: EcmaBehaviorInput): { graph: BehaviorGraph; moduleLinks: EcmaModuleLink[] } {
  if (!input.sourceKey.trim() || !input.sources.length) throw new Error("ECMAScript behavior analysis requires an exact source key and at least one source.");
  const sources = normalizeSources(input.sources), paths = new Map(sources.map(({ path }) => [virtualPath(path), path]));
  const { program, moduleLinks } = createProgram(sources, input.compilerOptions, input.resolutionFiles ?? []), checker = program.getTypeChecker();
  const state: BuildState = { checker, paths, owners: [], ownerByDeclaration: new Map(), entities: new Map(), rules: new Map(), gaps: new Map(), bindings: new Map(), resolvedCalls: [], implicitBases: new Map() };

  for (const sourceFile of program.getSourceFiles().filter(({ fileName }) => paths.has(fileName)).sort((left, right) => paths.get(left.fileName)!.localeCompare(paths.get(right.fileName)!))) collectOwners(sourceFile, state);
  prepareImplicitConstructors(state);
  for (const owner of state.owners) collectBindings(owner, state);
  state.heap = collectHeapReferences(state);
  markEscapingLayouts(state);
  for (const owner of state.owners) analyzeOwner(owner, state);
  attachImplicitConstruction(state);
  attachHeapValueFlows(state);
  attachMutationExits(state);
  for (const link of moduleLinks.values()) if (["source-build-candidate", "workspace-source-candidate"].includes(link.status) && link.to) {
    const candidatePaths = new Set([link.to]);
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const dependency of moduleLinks.values()) if (candidatePaths.has(dependency.from) && dependency.to && !candidatePaths.has(dependency.to)) { candidatePaths.add(dependency.to); expanded = true; }
    }
    // Source-layout candidates connect diagnostics but cannot establish that
    // the installed package executes these source bytes. Keep that obligation
    // on the producer's effects so a changed export cannot bypass it.
    for (const owner of state.owners.filter(owner => candidatePaths.has(owner.path))) {
      addGap(state, owner.returnId, "version-skew", DATA_DIMENSIONS, owner.evidence, "host-universe-receipt", `module-build:${link.from}:${link.specifier}`);
      addGap(state, owner.errorId, "version-skew", ERROR_DIMENSIONS, owner.evidence, "host-universe-receipt", `module-build:${link.from}:${link.specifier}`);
    }
    // A barrel need not own executable functions. Attach the same obligation
    // to resolved cross-package call results, including re-exported symbols.
    for (const call of state.resolvedCalls.filter(call => candidatePaths.has(call.callee.path) && !candidatePaths.has(call.caller.path))) {
      addGap(state, call.ports.resultId, "version-skew", DATA_DIMENSIONS, call.caller.evidence, "host-universe-receipt", `module-build:${link.specifier}:${call.callSiteId}`);
      addGap(state, call.ports.errorId, "version-skew", ERROR_DIMENSIONS, call.caller.evidence, "host-universe-receipt", `module-build:${link.specifier}:${call.callSiteId}`);
    }
  }
  for (const diagnostic of program.getSyntacticDiagnostics().filter(({ file }) => file && paths.has(file.fileName))) {
    const sourceFile = diagnostic.file!, owner = state.owners.find(({ node }) => node === sourceFile)!;
    addGap(state, owner.errorId, "unsupported-construct", ["value", "shape", "error"], owner.evidence, "static-resolution", `syntax:${diagnostic.start ?? 0}`);
  }
  const graph: BehaviorGraph = {
    schemaVersion: 1,
    sourceKey: input.sourceKey,
    entities: [...state.entities.values()].sort(byId),
    rules: [...state.rules.values()].sort(byId),
    gaps: [...state.gaps.values()].sort(byId),
  };
  return { graph, moduleLinks: [...moduleLinks.values()].sort((left, right) => `${left.from}\0${left.specifier}`.localeCompare(`${right.from}\0${right.specifier}`)) };
}

function normalizeSources(values: EcmaBehaviorSource[]): EcmaBehaviorSource[] {
  const output = values.map(({ path, body }) => {
    const clean = path.replace(/\\/gu, "/").replace(/^\.\//u, "");
    if (!clean || clean.startsWith("/") || clean.split("/").includes("..") || !CODE_EXTENSIONS.has(extname(clean).toLowerCase()) || typeof body !== "string") throw new Error("ECMAScript behavior source must be a relative supported code path with an exact body.");
    return { path: clean, body };
  }).sort((left, right) => left.path.localeCompare(right.path));
  if (new Set(output.map(({ path }) => path)).size !== output.length) throw new Error("ECMAScript behavior sources contain a duplicate path.");
  return output;
}

function createProgram(sources: EcmaBehaviorSource[], overrides: ts.CompilerOptions | undefined, resolutionFiles: EcmaBehaviorSource[]) {
  const bodies = new Map(sources.map(({ path, body }) => [virtualPath(path), body]));
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true, checkJs: true, noEmit: true, skipLibCheck: true, jsx: ts.JsxEmit.ReactJSX, ...overrides,
  };
  const base = ts.createCompilerHost(options, true);
  const snapshot = createEcmaModuleSnapshot(VIRTUAL_ROOT, sources, resolutionFiles, options);
  const libraryDirectory = posix.dirname(ts.getDefaultLibFilePath(options));
  const library = (path: string) => posix.dirname(path) === libraryDirectory && /^lib\..*\.d\.ts$/u.test(posix.basename(path));
  const host: ts.CompilerHost = {
    ...base,
    getCurrentDirectory: () => VIRTUAL_ROOT,
    fileExists: path => bodies.has(normalizeVirtual(path)) || (library(path) && base.fileExists(path)),
    readFile: path => bodies.get(normalizeVirtual(path)) ?? (library(path) ? base.readFile(path) : undefined),
    getSourceFile: (fileName, languageVersion) => {
      const normalized = normalizeVirtual(fileName), body = bodies.get(normalized);
      return body === undefined ? library(fileName) ? base.getSourceFile(fileName, languageVersion) : undefined : ts.createSourceFile(normalized, body, languageVersion, true, scriptKind(normalized));
    },
    resolveModuleNames: (moduleNames, containingFile) => moduleNames.map(specifier => snapshot.resolve(specifier, containingFile)),
    resolveTypeReferenceDirectives: names => names.map(() => undefined),
    writeFile: () => undefined,
  };
  return { program: ts.createProgram({ rootNames: [...bodies.keys()], options, host }), moduleLinks: snapshot.links };
}

function collectOwners(sourceFile: ts.SourceFile, state: BuildState): void {
  const path = state.paths.get(sourceFile.fileName)!, moduleOwner = createOwner(sourceFile, `<module:${path}>`, path, state);
  const visit = (node: ts.Node): void => {
    if (ts.isClassLike(node) && !node.members.some(ts.isConstructorDeclaration)) {
      const owner = createOwner(node, `${node.name?.text ?? `<class@${lineOf(node)}>`}.constructor`, path, state);
      state.ownerByDeclaration.set(node, owner);
    }
    if (isFunctionWithBody(node)) {
      const owner = createOwner(node, functionName(node, sourceFile), path, state);
      state.ownerByDeclaration.set(node, owner);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  state.ownerByDeclaration.set(sourceFile, moduleOwner);
}

function createOwner(node: Owner["node"], name: string, path: string, state: BuildState): Owner {
  const source = node.getSourceFile(), start = node === source ? 0 : node.getStart(source), id = `symbol:${path}:${start}:${safeName(name)}`, evidence = evidenceFor(path, source.text);
  const parameters = ts.isSourceFile(node) || ts.isClassLike(node) ? [] : node.parameters.map((_parameter, index) => `parameter:${id}:${index}`);
  const owner: Owner = { id, name, node, path, evidence, parameters, parameterSymbols: new Map(), entryId: `activation:entry:${id}`, returnId: `return:${id}`, errorId: `error:${id}` };
  addEntity(state, entity(id, "symbol", name, `${path}#${name}`, "process", evidence));
  if (!ts.isSourceFile(node)) addEntity(state, entity(owner.entryId, "activation", `${name}.entry`, `${path}#${name}`, "expression", evidence), owner);
  addEntity(state, entity(owner.returnId, "return", `${name}.return`, `${path}#${name}`, "expression", evidence), owner);
  addEntity(state, entity(owner.errorId, "error", `${name}.error`, `${path}#${name}`, "expression", evidence), owner);
  if (!ts.isSourceFile(node) && !ts.isClassLike(node)) node.parameters.forEach((parameter, index) => {
    const parameterId = parameters[index]!, parameterName = parameter.name.getText(source);
    addEntity(state, entity(parameterId, "parameter", `${name}.${parameterName}`, `${path}#${name}`, "request", evidence, bindingNames(parameter.name)), owner);
    for (const identifier of bindingIdentifiers(parameter.name)) { const symbol = state.checker.getSymbolAtLocation(identifier); if (symbol) owner.parameterSymbols.set(symbol, parameterId); }
  });
  state.owners.push(owner); return owner;
}

function analyzeOwner(owner: Owner, state: BuildState): void {
  const root = ownerRoot(owner);
  if (!root) return;
  if (ts.isArrowFunction(owner.node) && !ts.isBlock(owner.node.body)) analyzeReturn(owner.node.body, owner.node.body, owner, state);
  walkOwner(owner, (node) => {
    if (ts.isReturnStatement(node)) analyzeReturn(node, node.expression, owner, state);
    else if (ts.isThrowStatement(node)) analyzeThrow(node, owner, state);
    else if (ts.isAwaitExpression(node)) analyzeAwait(node, owner, state);
    else if (ts.isCallExpression(node) || ts.isNewExpression(node)) analyzeCall(node, owner, state);
    else if (ts.isPropertyDeclaration(node) && node.initializer && (ts.isClassLike(owner.node) || ts.isConstructorDeclaration(owner.node)) && !node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.StaticKeyword)) analyzeReceiverInitializer(node, owner, state);
    else if (isBranchNode(node)) analyzeBranch(node, owner, state);
    else if (ts.isVariableDeclaration(node)) analyzeBinding(node, owner, state);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) analyzeWrite(node, node.left, node.right, owner, state);
    else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) analyzeWrite(node, node.operand, node.operand, owner, state);
    else if (ts.isDeleteExpression(node)) analyzeWrite(node, node.expression, node.expression, owner, state);
  });
}

function ownerRoot(owner: Owner): ts.Node | undefined { return ts.isSourceFile(owner.node) || ts.isClassLike(owner.node) ? owner.node : owner.node.body; }

/** Visit code evaluated by this owner, not merely syntax nested beneath it.
 * Class definition evaluates computed names/static initialization; instance
 * initialization belongs to construction. Use this boundary for both effects
 * and control discovery so skipped bodies cannot leak back through guards. */
function walkOwner(owner: Owner, callback: (node: ts.Node) => void): void {
  const walk = (node: ts.Node): void => {
    if (isFunctionWithBody(node) || ts.isTypeNode(node)) return;
    if (ts.isClassLike(node)) {
      for (const heritage of node.heritageClauses ?? []) for (const type of heritage.types) walk(type.expression);
      for (const member of node.members) {
        if (member.name && ts.isComputedPropertyName(member.name)) walk(member.name.expression);
        if (ts.isPropertyDeclaration(member) && member.initializer && isStaticField(member)) walk(member.initializer);
        if (ts.isClassStaticBlockDeclaration(member)) walk(member.body);
      }
      return;
    }
    callback(node); ts.forEachChild(node, walk);
  };
  const initialize = (source: ts.ClassLikeDeclaration): void => {
    for (const member of source.members) if (ts.isPropertyDeclaration(member) && member.initializer && !isStaticField(member)) { callback(member); walk(member.initializer); }
  };
  if (ts.isClassLike(owner.node)) { initialize(owner.node); return; }
  if (ts.isConstructorDeclaration(owner.node)) initialize(owner.node.parent);
  const root = ownerRoot(owner); if (root) walk(root);
}

function isStaticField(node: ts.PropertyDeclaration): boolean { return node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.StaticKeyword) === true; }

function analyzeReturn(node: ts.Node, expression: ts.Expression | undefined, owner: Owner, state: BuildState): void {
  const dimensions = expression && provablyPrimitive(expression) ? PRIMITIVE_DATA_DIMENSIONS : DATA_DIMENSIONS;
  const transfers: BehaviorTransfer[] = [transfer("$logic", owner.returnId, dimensions)];
  if (expression) {
    bindDeferredValues(expression, owner, owner.returnId, state);
    for (const input of expressionInputs(expression, owner, state)) transfers.push(transfer(input, owner.returnId, dimensions));
  }
  for (const input of [...ownerControlInputs(owner, state), ...catchControlInputs(node, owner, state)]) transfers.push(transfer(input, owner.returnId, dimensions, "control"));
  addRule(state, rule(owner, `return:${node.getStart()}`, transfers, guardFor(node, owner), "success", scheduleFor(node), [owner.evidence]));
}

function provablyPrimitive(node: ts.Expression): boolean {
  if (ts.isLiteralExpression(node) || node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) return true;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) return provablyPrimitive(node.expression);
  if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node) || ts.isTypeOfExpression(node) || ts.isVoidExpression(node)) return true;
  if (ts.isConditionalExpression(node)) return provablyPrimitive(node.whenTrue) && provablyPrimitive(node.whenFalse);
  if (!ts.isBinaryExpression(node)) return false;
  const nonPrimitive = new Set<ts.SyntaxKind>([
    ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.CommaToken,
    ts.SyntaxKind.EqualsToken, ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.MinusEqualsToken, ts.SyntaxKind.AsteriskEqualsToken,
    ts.SyntaxKind.AsteriskAsteriskEqualsToken, ts.SyntaxKind.SlashEqualsToken, ts.SyntaxKind.PercentEqualsToken,
    ts.SyntaxKind.LessThanLessThanEqualsToken, ts.SyntaxKind.GreaterThanGreaterThanEqualsToken, ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
    ts.SyntaxKind.AmpersandEqualsToken, ts.SyntaxKind.BarEqualsToken, ts.SyntaxKind.CaretEqualsToken,
    ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
  ]);
  return !nonPrimitive.has(node.operatorToken.kind);
}

function analyzeThrow(node: ts.ThrowStatement, owner: Owner, state: BuildState): void {
  const thrownId = `error:throw:${owner.id}:${node.getStart()}`;
  addEntity(state, entity(thrownId, "error", `${owner.name}.throw@${lineOf(node)}`, `${owner.path}#${owner.name}`, "expression", owner.evidence), owner);
  const parameters = [...new Set([...expressionInputs(node.expression, owner, state), ...ownerControlInputs(owner, state), ...catchControlInputs(node, owner, state)])], transfers = parameters.length
    ? parameters.map((parameter) => transfer(parameter, thrownId, [...BEHAVIOR_OUTPUT_DIMENSIONS], "control"))
    : [];
  transfers.push(transfer("$logic", thrownId, ERROR_DIMENSIONS));
  addRule(state, rule(owner, `throw:${node.getStart()}`, transfers, guardFor(node, owner), "error", { kind: "sync" }, [owner.evidence]));
  routeException(node, thrownId, owner, state);
}

function catchPort(node: ts.CatchClause, owner: Owner, state: BuildState): string {
  const id = `state:catch:${owner.id}:${node.getStart()}`;
  addEntity(state, entity(id, "state", `${owner.name}.catch@${lineOf(node)}`, `${owner.path}#${owner.name}`, "request", owner.evidence), owner);
  if (node.variableDeclaration) for (const identifier of bindingIdentifiers(node.variableDeclaration.name)) {
    const symbol = state.checker.getSymbolAtLocation(identifier), binding = symbol && state.bindings.get(symbol);
    if (binding) addRule(state, rule(owner, `catch-binding:${binding.id}`, [transfer(id, binding.id, DATA_DIMENSIONS, "control")], "unknown", "error", { kind: "sync" }, [owner.evidence]));
  }
  // Exception-handler control and finally overrides are not a complete CFG.
  addGap(state, id, "unsupported-construct", [...BEHAVIOR_OUTPUT_DIMENSIONS], owner.evidence, "static-resolution", `catch-control:${node.getStart()}`);
  return id;
}

function catchControlInputs(node: ts.Node, owner: Owner, state: BuildState): string[] {
  const inputs: string[] = [];
  for (let parent = node.parent; parent && parent !== owner.node; parent = parent.parent) if (ts.isCatchClause(parent)) inputs.push(catchPort(parent, owner, state));
  return inputs;
}

function routeException(node: ts.Node, source: string, owner: Owner, state: BuildState): void {
  let destination = owner.errorId, caught = false;
  for (let current = node; current.parent && current.parent !== owner.node; current = current.parent) {
    const parent = current.parent;
    if (!ts.isTryStatement(parent)) continue;
    if (parent.finallyBlock) addGap(state, source, "unsupported-construct", [...BEHAVIOR_OUTPUT_DIMENSIONS], owner.evidence, "static-resolution", `finally-override:${parent.getStart()}`);
    if (current === parent.tryBlock && parent.catchClause) { destination = catchPort(parent.catchClause, owner, state); caught = true; break; }
  }
  addRule(state, rule(owner, `exception-route:${source}`, [transfer(source, destination, caught ? BEHAVIOR_OUTPUT_DIMENSIONS : ERROR_DIMENSIONS, caught ? "control" : "data")], guardFor(node, owner), "error", scheduleFor(node), [owner.evidence], caught ? "conservative" : "exact"));
}

function analyzeBranch(node: BranchNode, owner: Owner, state: BuildState): void {
  const expression = branchExpressionOrNull(node), id = `state:branch:${owner.id}:${node.getStart()}`;
  addEntity(state, entity(id, "state", `${owner.name}.branch@${lineOf(node)}`, `${owner.path}#${owner.name}`, "expression", owner.evidence), owner);
  const dependencies = expressionInputs(expression ?? undefined, owner, state), transfers = dependencies.length
    ? dependencies.map((parameter) => transfer(parameter, id, [...BEHAVIOR_OUTPUT_DIMENSIONS], "control"))
    : [transfer("$logic", id, ["value", "ordering"])] ;
  addRule(state, rule(owner, `branch:${node.getStart()}`, transfers, { expression: expression?.getText() ?? "true", evidence: [owner.evidence] }, "success", { kind: "sync" }, [owner.evidence]));
}

function analyzeAwait(node: ts.AwaitExpression, owner: Owner, state: BuildState): void {
  const id = `scheduler:${owner.id}:${node.getStart()}`;
  addEntity(state, entity(id, "scheduler", `${owner.name}.await@${lineOf(node)}`, `${owner.path}#${owner.name}`, "request", owner.evidence), owner);
  const parameters = expressionInputs(node.expression, owner, state), transfers = parameters.length
    ? parameters.map((parameter) => transfer(parameter, id, SCHEDULE_DIMENSIONS, "control"))
    : [];
  transfers.push(transfer("$logic", id, SCHEDULE_DIMENSIONS));
  addRule(state, rule(owner, `await:${node.getStart()}`, transfers, guardFor(node, owner), "success", { kind: "await", orderingKey: id }, [owner.evidence]));
}

function analyzeCall(node: Invocation, caller: Owner, state: BuildState): void {
  const ports = ensureCallPorts(node, caller, state), directCallee = resolveDirectCallee(node, state), awaited = isAwaited(node);
  const operation = operationKey(node);
  const argumentsList = node.arguments ?? [], constructing = ts.isNewExpression(node) || isSuperCall(node);
  const controls = [...ownerControlInputs(caller, state), ...catchControlInputs(node, caller, state)];
  const deferredRejection = !awaited && directCallee && !ts.isSourceFile(directCallee.node) && directCallee.node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword);
  if (deferredRejection) addGap(state, ports.errorId, "unsupported-construct", [...BEHAVIOR_OUTPUT_DIMENSIONS], caller.evidence, "static-resolution", `deferred-rejection:${node.getStart()}`);
  else routeException(node, ports.errorId, caller, state);
  if (controls.length) addRule(state, rule(caller, `call-control:${operation}`, controls.flatMap(input => [
    transfer(input, ports.resultId, BEHAVIOR_OUTPUT_DIMENSIONS, "control"),
    transfer(input, ports.errorId, ERROR_DIMENSIONS, "control"),
    ...ports.argumentIds.map(target => transfer(input, target, DATA_DIMENSIONS, "control")),
  ]), guardFor(node, caller), "success", { kind: "sync" }, [caller.evidence], "conservative"));
  argumentsList.forEach((argument, index) => bindDeferredValues(argument, caller, ports.argumentIds[index]!, state));
  const inputTransfers = argumentsList.flatMap((argument, index) => {
    const target = ports.argumentIds[index]!;
    return [
      transfer("$logic", target, DATA_DIMENSIONS),
      ...expressionInputs(argument, caller, state).map(source => transfer(source, target, DATA_DIMENSIONS)),
    ];
  });
  if (inputTransfers.length) addRule(state, rule(caller, `argument-values:${operation}`, inputTransfers, guardFor(node, caller), "success", { kind: "sync" }, [caller.evidence]));
  const targets: CallTarget[] = directCallee ? [{ callee: directCallee }] : resolveMethodCandidates(node, caller, state);
  for (const target of targets) {
    const { callee, receiver } = target;
    const callSiteId = receiver ? `${ports.orderingKey}:${callee.id}` : ports.orderingKey;
    const ruleKey = receiver ? `${operation}:${callee.id}` : operation;
    state.resolvedCalls.push({ node, caller, callee, ports, callSiteId, ...(receiver ? { receiver } : {}) });
    const boundary = (kind: "enter" | "return"): NonNullable<BehaviorTransfer["callContext"]> => ({ kind, callSiteId, calleeSymbolId: callee.id });
    // Stack activation is not an asynchronous scheduling boundary. Await,
    // queue and timer operations retain their separate scheduler entities.
    const invocationId = `activation:invoke:${callSiteId}`;
    addEntity(state, entity(invocationId, "activation", `${caller.name}.invoke@${lineOf(node)}`, `${caller.path}#${caller.name}`, "expression", caller.evidence), caller);
    const exactSynchronousActivation = directCallee === callee && !constructing && !awaited && !receiver
      && !ts.isSourceFile(callee.node) && !callee.node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword);
    // A change in whether/when this call executes affects its body even if it
    // has no arguments or no return value. Argument-value changes alone do not
    // activate all callee logic: ignored arguments must remain irrelevant.
    const invocationDimensions: DeltaDimension[] = ["presence", "timing", "ordering", "lifecycle"];
    addRule(state, rule(caller, `call-invocation:${ruleKey}`, [
      transfer("$logic", invocationId, invocationDimensions, "control"),
      ...controls.map(input => transfer(input, invocationId, invocationDimensions, "control")),
      { ...transfer(invocationId, callee.entryId, invocationDimensions), callContext: boundary("enter") },
    ], guardFor(node, caller), "success", awaited ? { kind: "await", orderingKey: ports.orderingKey } : { kind: "sync" }, combinedEvidence(caller.evidence, callee.evidence), exactSynchronousActivation ? "exact" : "conservative"));
    const argumentTransfers: BehaviorTransfer[] = [transfer("$logic", ports.resultId, [...BEHAVIOR_OUTPUT_DIMENSIONS]), transfer("$logic", ports.errorId, ERROR_DIMENSIONS)];
    if (receiver) {
      const content = receiverPort(callee, state), input = `state:call-receiver:${callSiteId}`;
      if (!state.heap!.allocations.has(content)) state.heap!.allocations.set(content, { owner: callee, receiver: true });
      addEntity(state, entity(input, "state", `${caller.name}.receiver-input@${lineOf(node)}`, `${caller.path}#${caller.name}`, "expression", caller.evidence), caller);
      addRule(state, rule(caller, `receiver-input:${ruleKey}`, [transfer("$logic", input, DATA_DIMENSIONS), ...expressionInputs(receiver.expression, caller, state).map(from => transfer(from, input, DATA_DIMENSIONS)),
        { ...transfer(input, content, DATA_DIMENSIONS), callContext: boundary("enter") }], guardFor(node, caller), "success", { kind: "sync" }, combinedEvidence(caller.evidence, callee.evidence), "conservative"));
    }
    argumentsList.forEach((_argument, index) => {
      const argumentId = ports.argumentIds[index]!;
      const parameterId = callee.parameters[index]; if (parameterId) argumentTransfers.push({ ...transfer(argumentId, parameterId, DATA_DIMENSIONS), callContext: boundary("enter") });
    });
    for (let index = argumentsList.length; index < callee.parameters.length; index += 1) {
      const argumentId = addMissingArgumentPort(node, caller, state, ports, index); argumentTransfers.push(transfer("$logic", argumentId, ["presence"]), { ...transfer(argumentId, callee.parameters[index]!, ["presence"]), callContext: boundary("enter") });
    }
    if (argumentTransfers.length) addRule(state, rule(caller, `call-arguments:${ruleKey}`, argumentTransfers, guardFor(node, caller), "success", awaited ? { kind: "await", orderingKey: ports.orderingKey } : { kind: "sync" }, combinedEvidence(caller.evidence, callee.evidence)));
    const returns = constructing ? constructionResults(callee, state) : [callee.returnId];
    if (returns.length) addRule(state, rule(caller, `call-return:${ruleKey}`, returns.map(from => ({ ...transfer(from, ports.resultId, DATA_DIMENSIONS), callContext: boundary("return") })), guardFor(node, caller), "success", awaited ? { kind: "await", orderingKey: ports.orderingKey } : { kind: "sync" }, combinedEvidence(caller.evidence, callee.evidence), constructing || receiver ? "conservative" : "exact"));
    if (constructing) addGap(state, ports.resultId, "unsupported-construct", [...BEHAVIOR_OUTPUT_DIMENSIONS], caller.evidence, "static-resolution", `construction-heap:${node.getStart()}`);
    let errorTarget = ports.errorId;
    if (receiver && !awaited && !ts.isSourceFile(callee.node) && callee.node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)) {
      errorTarget = `error:deferred-method:${callSiteId}`;
      addEntity(state, entity(errorTarget, "error", `${caller.name}.deferred-method-error@${lineOf(node)}`, `${caller.path}#${caller.name}`, "expression", caller.evidence), caller);
      addGap(state, errorTarget, "unsupported-construct", [...BEHAVIOR_OUTPUT_DIMENSIONS], caller.evidence, "static-resolution", `deferred-method:${ruleKey}`);
    }
    addRule(state, rule(caller, `call-error:${ruleKey}`, [{ ...transfer(callee.errorId, errorTarget, ERROR_DIMENSIONS), callContext: boundary("return") }], guardFor(node, caller), "error", awaited ? { kind: "await", orderingKey: ports.orderingKey } : { kind: "sync" }, combinedEvidence(caller.evidence, callee.evidence)));
  }
  if (isSuperCall(node)) {
    addRule(state, rule(caller, `super-receiver:${operation}`, [transfer(ports.resultId, receiverPort(caller, state), DATA_DIMENSIONS)], guardFor(node, caller), "success", { kind: "sync" }, [caller.evidence], "conservative"));
    addGap(state, ports.resultId, "dynamic-dispatch", [...BEHAVIOR_OUTPUT_DIMENSIONS], caller.evidence, "static-resolution", `super-target:${node.getStart()}`);
  }
  if (directCallee) return;
  if (ts.isCallExpression(node) && httpBoundary(node, state.checker)) { analyzeHttpCall(node, caller, ports, state); return; }
  const dependencies = [
    ...expressionInputs(node.expression, caller, state),
    ...ports.argumentIds,
  ];
  addRule(state, rule(caller, `dynamic-call-input:${operation}`, [
    transfer("$logic", ports.resultId, [...BEHAVIOR_OUTPUT_DIMENSIONS], "control"),
    transfer("$logic", ports.errorId, ERROR_DIMENSIONS),
    ...[...new Set(dependencies)].map((parameter) => transfer(parameter, ports.resultId, [...BEHAVIOR_OUTPUT_DIMENSIONS], "control")),
  ], guardFor(node, caller), "success", awaited ? { kind: "await", orderingKey: ports.orderingKey } : { kind: "sync" }, [caller.evidence], "conservative"));
  addGap(state, ports.resultId, "dynamic-dispatch", [...DATA_DIMENSIONS, "error", "timing", "side-effect"], caller.evidence, "static-resolution", `call:${node.getStart()}`);
}

function analyzeHttpCall(node: ts.CallExpression, owner: Owner, ports: CallPorts, state: BuildState): void {
  const operation = operationKey(node), requestId = `request:${owner.id}:${operation}`, responseId = `response:${owner.id}:${operation}`, destination = staticDestination(node.arguments[0]);
  addEntity(state, entity(requestId, "request", `${owner.name}.http-request@${lineOf(node)}`, destination?.authority ?? null, "request", owner.evidence));
  addEntity(state, entity(responseId, "response", `${owner.name}.http-response@${lineOf(node)}`, destination?.authority ?? null, "request", owner.evidence));
  const dependencies = ports.argumentIds, requestTransfers = dependencies.length
    ? [...new Set(dependencies)].map((parameter) => transfer(parameter, requestId, DATA_DIMENSIONS))
    : [];
  requestTransfers.push(transfer("$logic", requestId, [...BEHAVIOR_OUTPUT_DIMENSIONS]));
  addRule(state, rule(owner, `http-request:${operation}`, requestTransfers, guardFor(node, owner), "success", isAwaited(node) ? { kind: "await", orderingKey: ports.orderingKey } : { kind: "sync" }, [owner.evidence]));
  addRule(state, rule(owner, `http-response:${operation}`, [transfer(requestId, responseId, [...DATA_DIMENSIONS, "error", "timing"]), transfer(responseId, ports.resultId, [...DATA_DIMENSIONS, "error", "timing"])], guardFor(node, owner), "success", isAwaited(node) ? { kind: "await", orderingKey: ports.orderingKey } : { kind: "sync" }, [owner.evidence], "conservative"));
  if (!destination) addGap(state, requestId, "unknown-authority", ["value", "identity", "authority", "side-effect"], owner.evidence, "static-resolution", `http-destination:${node.getStart()}`);
  addGap(state, responseId, "external-consumers", [...DATA_DIMENSIONS, "error", "timing", "side-effect"], owner.evidence, "host-universe-receipt", `http-response:${node.getStart()}`);
}

interface CallPorts { resultId: string; errorId: string; argumentIds: string[]; orderingKey: string; }
function ensureCallPorts(node: Invocation, owner: Owner, state: BuildState): CallPorts {
  const base = `${owner.id}:${operationKey(node)}`, resultId = `state:call-result:${base}`, errorId = `error:call:${base}`, orderingKey = `call:${base}`, argumentIds: string[] = [];
  addEntity(state, entity(resultId, "state", `${owner.name}.call-result@${lineOf(node)}`, `${owner.path}#${owner.name}`, "expression", owner.evidence), owner);
  addEntity(state, entity(errorId, "error", `${owner.name}.call-error@${lineOf(node)}`, `${owner.path}#${owner.name}`, "expression", owner.evidence), owner);
  (node.arguments ?? []).forEach((argument, index) => {
    const id = `state:call-argument:${base}:${index}`; argumentIds.push(id);
    addEntity(state, entity(id, "state", `${owner.name}.argument[${index}]@${lineOf(argument)}`, `${owner.path}#${owner.name}`, "expression", owner.evidence), owner);
  });
  return { resultId, errorId, argumentIds, orderingKey };
}
function addMissingArgumentPort(node: Invocation, owner: Owner, state: BuildState, ports: CallPorts, index: number): string {
  const id = `state:call-argument:${owner.id}:${operationKey(node)}:${index}`; ports.argumentIds[index] = id;
  addEntity(state, entity(id, "state", `${owner.name}.argument[${index}]=missing@${lineOf(node)}`, `${owner.path}#${owner.name}`, "expression", owner.evidence), owner); return id;
}

function resolveDirectCallee(call: Invocation, state: BuildState): Owner | null {
  if (isSuperCall(call)) {
    for (let parent: ts.Node | undefined = call.parent; parent; parent = parent.parent) {
      if (ts.isConstructorDeclaration(parent)) return resolveBaseConstructor(parent.parent, state);
      if (isFunctionWithBody(parent) && !ts.isArrowFunction(parent)) return null;
    }
    return null;
  }
  // An inherited TypeScript signature may point at the base declaration. It
  // does not mean construction skips the derived class and its initializers.
  if (ts.isNewExpression(call)) return resolveSourceConstructor(call.expression, state);
  if (!isStaticallyNamedCall(call.expression, state.checker)) return null;
  const declaration = state.checker.getResolvedSignature(call)?.getDeclaration();
  return declaration && state.ownerByDeclaration.get(declaration) || null;
}

function isSuperCall(call: Invocation): boolean { return ts.isCallExpression(call) && call.expression.kind === ts.SyntaxKind.SuperKeyword; }

function resolveSourceConstructor(value: ts.Expression, state: BuildState): Owner | null {
  if (!isStaticallyNamedConstructor(value, state.checker)) return null;
  const expression = unwrapExpression(value);
  let symbol = state.checker.getSymbolAtLocation(expression);
  if (symbol && (symbol.flags & ts.SymbolFlags.Alias) !== 0) symbol = state.checker.getAliasedSymbol(symbol);
  const declarations: ts.Node[] = ts.isClassExpression(expression) || ts.isFunctionExpression(expression) ? [expression] : symbol?.declarations ?? [];
  const candidates = new Map<string, Owner>();
  for (const declaration of declarations) {
    const source = ts.isVariableDeclaration(declaration) && declaration.initializer ? unwrapExpression(declaration.initializer) : declaration;
    const owner = ts.isClassLike(source) ? state.ownerByDeclaration.get(source) ?? source.members.filter(ts.isConstructorDeclaration).map(member => state.ownerByDeclaration.get(member)).find(Boolean)
      : isFunctionWithBody(source) ? state.ownerByDeclaration.get(source) : undefined;
    if (owner) candidates.set(owner.id, owner);
  }
  return candidates.size === 1 ? [...candidates.values()][0]! : null;
}

function resolveBaseConstructor(source: ts.ClassLikeDeclaration, state: BuildState): Owner | null {
  const heritage = source.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
  return heritage ? resolveSourceConstructor(heritage.expression, state) : null;
}

/** Default derived constructors forward arguments without executing a synthetic
 * spread expression. Materialize positional summary ports to a finite fixed
 * point, including chains; unsupported rest/ambient argument semantics still
 * require the constructor/heap frontier. */
function prepareImplicitConstructors(state: BuildState): void {
  for (const owner of state.owners) if (ts.isClassLike(owner.node)) {
    const base = resolveBaseConstructor(owner.node, state);
    if (base) state.implicitBases.set(owner, base);
    else if (owner.node.heritageClauses?.some(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)) {
      addGap(state, receiverPort(owner, state), "dynamic-dispatch", [...BEHAVIOR_OUTPUT_DIMENSIONS], owner.evidence, "static-resolution", `implicit-super:${owner.id}`);
    }
  }
  let changed: boolean;
  do {
    changed = false;
    for (const [owner, base] of state.implicitBases) while (owner.parameters.length < base.parameters.length) {
      const index = owner.parameters.length, id = `parameter:${owner.id}:${index}`;
      owner.parameters.push(id); changed = true;
      addEntity(state, entity(id, "parameter", `${owner.name}.forwarded[${index}]`, `${owner.path}#${owner.name}`, "request", owner.evidence), owner);
    }
  } while (changed);
}

function attachImplicitConstruction(state: BuildState): void {
  for (const [owner, base] of state.implicitBases) {
    const callSiteId = `implicit-super:${owner.id}`, receiver = receiverPort(owner, state), invocation = `activation:invoke:${callSiteId}`;
    addEntity(state, entity(invocation, "activation", `${owner.name}.implicit-super`, `${owner.path}#${owner.name}`, "expression", owner.evidence), owner);
    const boundary = (kind: "enter" | "return"): NonNullable<BehaviorTransfer["callContext"]> => ({ kind, callSiteId, calleeSymbolId: base.id });
    addRule(state, rule(owner, "implicit-super", [
      transfer("$logic", invocation, ["presence", "timing", "ordering", "lifecycle"], "control"),
      { ...transfer(invocation, base.entryId, ["presence", "timing", "ordering", "lifecycle"]), callContext: boundary("enter") },
      ...owner.parameters.map((parameter, index) => ({ ...transfer(parameter, base.parameters[index]!, DATA_DIMENSIONS), callContext: boundary("enter") })),
      ...constructionResults(base, state).map(from => ({ ...transfer(from, receiver, DATA_DIMENSIONS), callContext: boundary("return") })),
      { ...transfer(base.errorId, owner.errorId, ERROR_DIMENSIONS), callContext: boundary("return") },
      transfer("$logic", receiver, BEHAVIOR_OUTPUT_DIMENSIONS, "control"),
    ], "unknown", "success", { kind: "sync" }, combinedEvidence(owner.evidence, base.evidence), "conservative"));
    // The runtime constructor prototype can differ from the source heritage.
    addGap(state, receiver, "dynamic-dispatch", [...BEHAVIOR_OUTPUT_DIMENSIONS], owner.evidence, "static-resolution", callSiteId);
    owner.parameters.forEach((_parameter, index) => {
      const location = parameterObjectId(owner, index), from = mutationPort(parameterObjectId(base, index), state);
      const output = `state:implicit-super-mutation:${owner.id}:${index}`;
      addEntity(state, entity(output, "state", `${owner.name}.forwarded-mutation[${index}]`, `${owner.path}#${owner.name}`, "request", owner.evidence), owner);
      addRule(state, rule(owner, `implicit-super-mutation:${index}`, [
        { ...transfer(from, output, BEHAVIOR_OUTPUT_DIMENSIONS), callContext: boundary("return") },
        transfer(output, location, BEHAVIOR_OUTPUT_DIMENSIONS), transfer(output, mutationPort(location, state), BEHAVIOR_OUTPUT_DIMENSIONS),
      ], "unknown", "success", { kind: "sync" }, combinedEvidence(owner.evidence, base.evidence), "conservative"));
    });
  }
}

/** These are possible source-backed targets, not immutable dispatch. Receiver
 * allocation provenance selects the class; spelling alone never selects one.
 * The call keeps its dynamic-dispatch frontier even when a candidate exists. */
function resolveMethodCandidates(call: Invocation, caller: Owner, state: BuildState): CallTarget[] {
  if (!ts.isCallExpression(call)) return [];
  const member = unwrapExpression(call.expression);
  if (!ts.isPropertyAccessExpression(member) && !ts.isElementAccessExpression(member)) return [];
  const name = ts.isPropertyAccessExpression(member) ? member.name.text : heapExpressionKey(member.argumentExpression);
  if (name === null) return [];
  const pointer = state.heap!.pointerFor(member.expression, caller), candidates = new Map<string, CallTarget>();
  for (const location of pointer ? state.heap!.solution.pointsTo.get(pointer) ?? [] : []) {
    if (location === null) continue;
    const allocation = state.heap!.allocations.get(location);
    const owner = allocation?.constructedBy ?? (allocation?.receiver ? allocation.owner : undefined);
    if (!owner) continue;
    let source = ts.isClassLike(owner.node) ? owner.node : ts.isClassLike(owner.node.parent) ? owner.node.parent : undefined;
    if (!source) continue;
    const visited = new Set<ts.ClassLikeDeclaration>();
    while (source && !visited.has(source)) {
      visited.add(source);
      const members = source.members.filter(item => item.name && heapFieldName(item.name) === name
        && !(ts.canHaveModifiers(item) && ts.getModifiers(item)?.some(modifier => modifier.kind === ts.SyntaxKind.StaticKeyword)));
      for (const method of members) {
        if (!ts.isMethodDeclaration(method) || !method.body) continue;
        const callee = state.ownerByDeclaration.get(method);
        if (!callee) continue;
        const candidate = candidates.get(callee.id) ?? { callee, receiver: { expression: member.expression, locations: [] } };
        candidate.receiver!.locations.push(location); candidates.set(callee.id, candidate);
      }
      // Own fields/accessors also shadow base methods. Dynamic assignments,
      // unknown computed keys and prototype changes remain a dispatch gap.
      if (members.length) break;
      const base: Owner["node"] | undefined = resolveBaseConstructor(source, state)?.node;
      source = base && (ts.isClassLike(base) ? base : ts.isConstructorDeclaration(base) ? base.parent : undefined);
    }
  }
  return [...candidates.values()];
}

function isStaticallyNamedConstructor(expression: ts.Expression, checker: ts.TypeChecker): boolean {
  const value = unwrapExpression(expression);
  if (ts.isClassExpression(value) || ts.isFunctionExpression(value)) return true;
  let symbol = checker.getSymbolAtLocation(value);
  if (symbol && (symbol.flags & ts.SymbolFlags.Alias) !== 0) symbol = checker.getAliasedSymbol(symbol);
  if (!ts.isIdentifier(value) && !(ts.isPropertyAccessExpression(value) && ts.isIdentifier(value.expression) && checker.getSymbolAtLocation(value.expression)?.declarations?.some(ts.isNamespaceImport))) return false;
  return symbol?.declarations?.some(declaration => ts.isClassDeclaration(declaration) || ts.isFunctionDeclaration(declaration)
    || ts.isVariableDeclaration(declaration) && Boolean(declaration.initializer && (ts.isClassExpression(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) && (ts.getCombinedNodeFlags(declaration.parent) & ts.NodeFlags.Const) !== 0) === true;
}

/** Receiver content is distinct from a callable's explicit return value. A
 * constructor normally yields its receiver, but an object return replaces it.
 * Ambiguous completion paths conservatively retain both, with a heap gap. */
function constructionResults(owner: Owner, state: BuildState): string[] {
  const returns: ts.ReturnStatement[] = [], root = ownerRoot(owner);
  const visit = (node: ts.Node): void => {
    if (isFunctionWithBody(node) || ts.isClassLike(node) && node !== root) return;
    if (ts.isReturnStatement(node)) returns.push(node);
    ts.forEachChild(node, visit);
  };
  if (root) visit(root);
  const definitelyObject = (expression: ts.Expression | undefined): boolean => {
    if (!expression) return false;
    const node = unwrapExpression(expression);
    return ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isNewExpression(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isClassExpression(node) || node.kind === ts.SyntaxKind.ThisKeyword;
  };
  const mayReturnObject = returns.some(({ expression }) => expression && !provablyPrimitive(expression) && unwrapExpression(expression).kind !== ts.SyntaxKind.NullKeyword);
  const finalReturn = root && ts.isBlock(root) ? root.statements.at(-1) : undefined;
  const replaced = returns.length === 1 && finalReturn === returns[0] && definitelyObject(returns[0]?.expression);
  return [...(!replaced ? [receiverPort(owner, state)] : []), ...(mayReturnObject ? [owner.returnId] : [])];
}

function receiverPort(owner: Owner, state: BuildState): string {
  let receiverOwner = owner;
  // Arrow functions capture lexical this; ordinary nested functions do not.
  if (ts.isArrowFunction(owner.node)) {
    for (let parent = owner.node.parent; parent; parent = parent.parent) {
      if ((isFunctionWithBody(parent) && !ts.isArrowFunction(parent)) || ts.isClassLike(parent) || ts.isSourceFile(parent)) {
        const candidate = state.ownerByDeclaration.get(parent) ?? (ts.isClassLike(parent) ? state.ownerByDeclaration.get(parent.members.find(ts.isConstructorDeclaration)!) : undefined);
        if (candidate) { receiverOwner = candidate; break; }
      }
    }
  }
  const id = `state:receiver:${receiverOwner.id}`;
  addEntity(state, entity(id, "state", `${receiverOwner.name}.receiver`, `${receiverOwner.path}#${receiverOwner.name}`, "request", receiverOwner.evidence), receiverOwner);
  addGap(state, id, "unsupported-construct", [...BEHAVIOR_OUTPUT_DIMENSIONS], owner.evidence, "static-resolution", `receiver-heap:${receiverOwner.id}`);
  if (receiverOwner !== owner) addGap(state, id, "runtime-registration", [...BEHAVIOR_OUTPUT_DIMENSIONS], owner.evidence, "static-resolution", `captured-receiver:${owner.id}`);
  return id;
}

function analyzeReceiverInitializer(node: ts.PropertyDeclaration, owner: Owner, state: BuildState): void {
  const target = receiverPort(owner, state);
  bindDeferredValues(node.initializer!, owner, target, state);
  addRule(state, rule(owner, `field-initializer:${node.getStart()}`, [
    transfer("$logic", target, BEHAVIOR_OUTPUT_DIMENSIONS, "control"),
    ...expressionInputs(node.initializer, owner, state).map(input => fieldWrite(transfer(input, target, BEHAVIOR_OUTPUT_DIMENSIONS, "control"), heapFieldName(node.name))),
  ], guardFor(node, owner), "success", { kind: "sync" }, [owner.evidence], "conservative"));
}

function isStaticallyNamedCall(expression: ts.Expression, checker: ts.TypeChecker): boolean {
  const unwrapped = unwrapExpression(expression);
  if (ts.isFunctionExpression(unwrapped) || ts.isArrowFunction(unwrapped)) return true;
  if (ts.isIdentifier(unwrapped)) {
    const symbol = checker.getSymbolAtLocation(unwrapped), declarations = symbol?.declarations ?? [];
    return declarations.some((declaration) => ts.isFunctionDeclaration(declaration) || ts.isImportSpecifier(declaration) || ts.isImportClause(declaration)
      || ts.isVariableDeclaration(declaration) && isConstFunctionVariable(declaration));
  }
  if (ts.isPropertyAccessExpression(unwrapped) && ts.isIdentifier(unwrapped.expression)) {
    const root = checker.getSymbolAtLocation(unwrapped.expression);
    return root?.declarations?.some(ts.isNamespaceImport) === true;
  }
  return false;
}

function httpBoundary(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  const expression = unwrapExpression(call.expression);
  if (ts.isIdentifier(expression) && ["fetch", "$fetch"].includes(expression.text)) return !checker.getSymbolAtLocation(expression)?.declarations?.some((item) => !item.getSourceFile().isDeclarationFile);
  if (!ts.isPropertyAccessExpression(expression)) return false;
  const method = expression.name.text.toLowerCase(), root = expression.expression.getText();
  return ["get", "post", "put", "patch", "delete", "request", "head"].includes(method) && /^(?:axios|http|https)$/u.test(root);
}

function staticDestination(value: ts.Expression | undefined): { value: string; authority: string } | null {
  if (!value) return null;
  const expression = unwrapExpression(value);
  const text = ts.isStringLiteralLike(expression) || ts.isNoSubstitutionTemplateLiteral(expression) ? expression.text : null;
  if (text === null) return null;
  try { const url = new URL(text); return { value: url.href, authority: url.origin }; }
  catch { return text.startsWith("/") ? { value: text, authority: "same-origin" } : null; }
}

/** Register lexical cells before extracting uses. Symbol identity, not spelling,
 * distinguishes shadowed bindings. A cell is a may-value join, not SSA: writes
 * and cross-activation capture remain explicit semantic frontiers. */
function collectBindings(owner: Owner, state: BuildState): void {
  for (const [symbol, id] of owner.parameterSymbols) state.bindings.set(symbol, { id, owner });
  walkOwner(owner, (node) => {
    if (ts.isVariableDeclaration(node)) for (const identifier of bindingIdentifiers(node.name)) {
      const symbol = state.checker.getSymbolAtLocation(identifier);
      if (!symbol) continue;
      const id = `state:binding:${owner.id}:${identifier.getStart()}`;
      state.bindings.set(symbol, { id, owner });
      addEntity(state, entity(id, "state", `${owner.name}.local:${identifier.text}@${lineOf(identifier)}`, `${owner.path}#${owner.name}`, ts.isSourceFile(owner.node) ? "process" : "request", owner.evidence), owner);
    }
  });
}

/** Reference constraints are separate from value/effect transfers. In
 * particular, copying a primitive value never creates a backwards mutation
 * edge, and a property store resolves its immediate base (outer.inner), not
 * just the outermost identifier. No heap closure authority is issued here. */
function collectHeapReferences(state: BuildState): NonNullable<BuildState["heap"]> {
  const model: HeapReferenceModel = { allocations: [], copies: [], stores: [], loads: [], unknowns: [] };
  const allocations = new Map<string, HeapAllocation>();
  const pointers = new Map<string, string>();
  const key = (node: ts.Node, owner: Owner): string => `${owner.id}:${operationKey(node)}`;
  const binding = (node: ts.Identifier): string | undefined => {
    let symbol = ts.isShorthandPropertyAssignment(node.parent) ? state.checker.getShorthandAssignmentValueSymbol(node.parent) : state.checker.getSymbolAtLocation(node);
    if (symbol && (symbol.flags & ts.SymbolFlags.Alias) !== 0) symbol = state.checker.getAliasedSymbol(symbol);
    return symbol && state.bindings.get(symbol)?.id;
  };
  const allocate = (pointer: string, owner: Owner, literal?: ts.ObjectLiteralExpression | ts.ArrayLiteralExpression): void => {
    if (allocations.has(pointer)) return;
    const activation = state.entities.get(pointer)?.activationOwnerSymbolId;
    allocations.set(pointer, { owner: state.owners.find(item => item.id === activation) ?? owner, ...(literal ? { literal } : {}) });
    model.allocations.push({ pointer, location: pointer });
  };
  const reference = (expression: ts.Expression, owner: Owner): string => {
    const node = unwrapExpression(expression), nodeKey = key(node, owner), cached = pointers.get(nodeKey);
    if (cached) return cached;
    let pointer = `reference:${nodeKey}`;
    if (ts.isIdentifier(node)) pointer = binding(node) ?? pointer;
    else if (ts.isCallExpression(node) || ts.isNewExpression(node)) pointer = ensureCallPorts(node, owner, state).resultId;
    else if (node.kind === ts.SyntaxKind.ThisKeyword) pointer = receiverPort(owner, state);
    else if (ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)) {
      pointer = `state:heap-object:${nodeKey}`;
      addEntity(state, entity(pointer, "state", `${owner.name}.object@${lineOf(node)}`, `${owner.path}#${owner.name}`, "request", owner.evidence), owner);
    }
    pointers.set(nodeKey, pointer);
    if (ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)) {
      allocate(pointer, owner, node);
      if (ts.isObjectLiteralExpression(node)) for (const property of node.properties) {
        if (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) {
          const value = ts.isPropertyAssignment(property) ? property.initializer : property.name;
          model.stores.push({ base: pointer, field: heapFieldName(property.name), value: reference(value, owner) });
        } else {
          const unknown = `reference:unknown-member:${key(property, owner)}`;
          model.unknowns.push(unknown); model.stores.push({ base: pointer, field: null, value: unknown });
        }
      }
      else node.elements.forEach((item, index) => {
        if (ts.isOmittedExpression(item)) return;
        if (ts.isSpreadElement(item)) {
          const unknown = `reference:unknown-spread:${key(item, owner)}`;
          model.unknowns.push(unknown); model.stores.push({ base: pointer, field: null, value: unknown });
        } else model.stores.push({ base: pointer, field: String(index), value: reference(item, owner) });
      });
    } else if (ts.isNewExpression(node)) {
      // This result is an aliasable reference even when its concrete object is
      // returned by the constructor. Unknown replacement identity is retained;
      // allocation-site labels do not prove disjointness in that case.
      allocate(pointer, owner);
      const callee = resolveDirectCallee(node, state);
      if (callee && constructionResults(callee, state).includes(receiverPort(callee, state))) allocations.get(pointer)!.constructedBy = callee;
      if (!callee || constructionResults(callee, state).includes(callee.returnId)) model.unknowns.push(pointer);
    } else if (node.kind === ts.SyntaxKind.ThisKeyword) { allocate(pointer, owner); allocations.get(pointer)!.receiver = true; }
    else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      model.loads.push({ base: reference(node.expression, owner), field: ts.isPropertyAccessExpression(node) ? node.name.text : heapExpressionKey(node.argumentExpression), to: pointer });
    } else if (ts.isConditionalExpression(node)) {
      model.copies.push({ from: reference(node.whenTrue, owner), to: pointer }, { from: reference(node.whenFalse, owner), to: pointer });
    } else if (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) {
      model.copies.push({ from: reference(node.left, owner), to: pointer }, { from: reference(node.right, owner), to: pointer });
    } else if (ts.isCallExpression(node)) {
      const callee = resolveDirectCallee(node, state);
      if (callee && isFunctionWithBody(callee.node) && !callee.node.asteriskToken && !callee.node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)) {
        model.copies.push({ from: callee.returnId, to: pointer });
      } else model.unknowns.push(pointer);
    } else if (ts.isIdentifier(node)) {
      if (!binding(node)) model.unknowns.push(pointer);
    } else if (!provablyPrimitive(node) || node.kind === ts.SyntaxKind.RegularExpressionLiteral) model.unknowns.push(pointer);
    return pointer;
  };
  for (const owner of state.owners) {
    if (ts.isArrowFunction(owner.node) && !ts.isBlock(owner.node.body)) model.copies.push({ from: reference(owner.node.body, owner), to: owner.returnId });
    model.unknowns.push(...owner.parameters);
    owner.parameters.forEach((parameter, index) => {
      const location = parameterObjectId(owner, index);
      addEntity(state, entity(location, "state", `${owner.name}.parameter-object[${index}]`, `${owner.path}#${owner.name}`, "request", owner.evidence), owner);
      allocate(location, owner); allocations.get(location)!.parameterIndex = index;
      model.allocations.push({ pointer: parameter, location });
    });
    walkOwner(owner, node => {
      if (ts.isExpression(node)) reference(node, owner);
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const to = binding(node.name); if (to) model.copies.push({ from: reference(node.initializer, owner), to });
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const target = unwrapExpression(node.left), value = reference(node.right, owner);
        if (ts.isIdentifier(target)) { const to = binding(target); if (to) model.copies.push({ from: value, to }); }
        else if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) model.stores.push({ base: reference(target.expression, owner), field: ts.isPropertyAccessExpression(target) ? target.name.text : heapExpressionKey(target.argumentExpression), value });
      } else if (ts.isReturnStatement(node) && node.expression) {
        model.copies.push({ from: reference(node.expression, owner), to: owner.returnId });
      } else if (ts.isPropertyDeclaration(node) && node.initializer) {
        const receiver = receiverPort(owner, state); allocate(receiver, owner);
        allocations.get(receiver)!.receiver = true;
        model.stores.push({ base: receiver, field: heapFieldName(node.name), value: reference(node.initializer, owner) });
      }
    });
  }
  return { solution: solveHeapReferences(model), allocations, pointerFor: (node, owner) => pointers.get(key(unwrapExpression(node), owner)), escapedLayouts: new Set(), escapedClasses: new Set(), opaqueLayoutEffects: false };
}

function markEscapingLayouts(state: BuildState): void {
  const heap = state.heap!;
  const closedReturns = privateDirectCallables(state);
  const escape = (expression: ts.Expression, owner: Owner, boundPointer?: string): void => {
    const pointer = boundPointer ?? heap.pointerFor(expression, owner);
    const queue = [...(pointer ? heap.solution.pointsTo.get(pointer) ?? [] : [])];
    for (let index = 0; index < queue.length; index += 1) {
      const location = queue[index]!;
      if (location === null || heap.escapedLayouts.has(location)) continue;
      heap.escapedLayouts.add(location);
      const allocation = heap.allocations.get(location), receiver = allocation?.receiver ? allocation.owner : undefined;
      const source = receiver && (ts.isClassLike(receiver.node) ? receiver.node : ts.isClassLike(receiver.node.parent) ? receiver.node.parent : undefined);
      if (source) heap.escapedClasses.add(source);
      for (const values of heap.solution.slots.get(location)?.values() ?? []) for (const nested of values) queue.push(nested);
    }
  };
  for (const owner of state.owners) {
    if (ts.isSourceFile(owner.node)) {
      const module = state.checker.getSymbolAtLocation(owner.node);
      for (let symbol of module ? state.checker.getExportsOfModule(module) : []) {
        if ((symbol.flags & ts.SymbolFlags.Alias) !== 0) symbol = state.checker.getAliasedSymbol(symbol);
        const binding = state.bindings.get(symbol);
        const declaration = symbol.declarations?.find(ts.isVariableDeclaration);
        if (binding && declaration && ts.isIdentifier(declaration.name)) escape(declaration.name, owner, binding.id);
      }
    }
    if (ts.isArrowFunction(owner.node) && !ts.isBlock(owner.node.body)) escape(owner.node.body, owner);
    walkOwner(owner, node => {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        // Opaque code has no proven heap frame: it may modify prototypes or
        // descriptors even without receiving a local object as an argument.
        // Refinement requires a trusted effect summary, not presumed purity.
        const resolved = Boolean(resolveDirectCallee(node, state) || resolveMethodCandidates(node, owner, state).length);
        if (!resolved) heap.opaqueLayoutEffects = true;
        for (const argument of node.arguments ?? []) escape(argument, owner);
        const member = unwrapExpression(node.expression);
        if ((ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member)) && !resolved) escape(member.expression, owner);
      } else if (ts.isReturnStatement(node) && node.expression && !closedReturns.has(owner)) escape(node.expression, owner);
      else if (ts.isExportAssignment(node)) escape(node.expression, owner);
      else if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        const member = unwrapExpression(node.left);
        if (ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member)) {
          const pointer = heap.pointerFor(member.expression, owner), locations = pointer ? heap.solution.pointsTo.get(pointer) : undefined;
          if (!locations?.size || locations.has(null)) heap.opaqueLayoutEffects = true;
        }
        if (ts.isPropertyAccessExpression(member) && member.name.text === "__proto__" || ts.isElementAccessExpression(member) && [null, "__proto__"].includes(heapExpressionKey(member.argumentExpression))) escape(member.expression, owner);
      }
    });
  }
}

/** A private declaration used only as a direct callee returns into represented
 * callers, not an unknown observer. Any value use, export, alias, constructor
 * use or script-global binding retains the conservative escape rule. This is
 * not purity: opaque calls and writes still invalidate layout precision. */
function privateDirectCallables(state: BuildState): Set<Owner> {
  const candidates = new Map<ts.Symbol, Owner>();
  for (const owner of state.owners) {
    const node = owner.node;
    if (!ts.isFunctionDeclaration(node) || !node.name || !ts.isExternalModule(node.getSourceFile())
      || node.modifiers?.some(modifier => [ts.SyntaxKind.ExportKeyword, ts.SyntaxKind.DefaultKeyword].includes(modifier.kind))) continue;
    const symbol = state.checker.getSymbolAtLocation(node.name);
    if (symbol) candidates.set(symbol, owner);
  }
  const names = new Set([...candidates.keys()].map(symbol => symbol.name));
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && (names.has(node.text) || ts.isExportSpecifier(node.parent))) {
      let symbol = ts.isShorthandPropertyAssignment(node.parent) ? state.checker.getShorthandAssignmentValueSymbol(node.parent)
        : ts.isExportSpecifier(node.parent) ? state.checker.getExportSpecifierLocalTargetSymbol(node.parent)
        : state.checker.getSymbolAtLocation(node);
      if (symbol && (symbol.flags & ts.SymbolFlags.Alias) !== 0) symbol = state.checker.getAliasedSymbol(symbol);
      const owner = symbol && candidates.get(symbol);
      if (owner && ts.isFunctionDeclaration(owner.node) && node !== owner.node.name) {
        let expression: ts.Node = node;
        while (expression.parent && ts.isExpression(expression.parent) && unwrapExpression(expression.parent) === node) expression = expression.parent;
        if (!expression.parent || !ts.isCallExpression(expression.parent) || expression.parent.expression !== expression) candidates.delete(symbol!);
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const owner of state.owners) if (ts.isSourceFile(owner.node)) visit(owner.node);
  return new Set(candidates.values());
}

function heapExpressionKey(node: ts.Expression | undefined): string | null {
  if (!node) return null;
  const value = unwrapExpression(node);
  return ts.isStringLiteralLike(value) || ts.isNumericLiteral(value) ? value.text : null;
}
function heapFieldName(node: ts.PropertyName): string | null {
  return ts.isComputedPropertyName(node) ? heapExpressionKey(node.expression) : node.text;
}

function fieldWrite(value: BehaviorTransfer, field: string | null): BehaviorTransfer {
  return { ...value, selectorMap: field === null || field === "__proto__" ? { kind: "all" } : { kind: "field-write", field } };
}

/** Narrow only represented ordinary data objects. Accessor/proxy-capable or
 * unknown references keep whole-object influence; a spelling is not a layout
 * proof. Array structure and reference escape remain conservative here. */
function supportsFieldProjection(expression: ts.Expression, owner: Owner, state: BuildState): boolean {
  if (state.heap!.opaqueLayoutEffects) return false;
  const pointer = state.heap!.pointerFor(expression, owner), locations = pointer ? state.heap!.solution.pointsTo.get(pointer) : undefined;
  if (!locations?.size || locations.has(null)) return false;
  for (const location of locations) {
    if (location !== null && state.heap!.escapedLayouts.has(location)) return false;
    const allocation = location && state.heap!.allocations.get(location);
    if (!allocation) return false;
    if (allocation.literal) {
      if (!ts.isObjectLiteralExpression(allocation.literal) || allocation.literal.properties.some(property =>
        !ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)
        || heapFieldName(property.name!) === null || heapFieldName(property.name!) === "__proto__")) return false;
      continue;
    }
    const receiver = allocation.constructedBy ?? (allocation.receiver ? allocation.owner : undefined);
    let source = receiver && (ts.isClassLike(receiver.node) ? receiver.node : ts.isClassLike(receiver.node.parent) ? receiver.node.parent : undefined);
    if (!source) return false;
    const visited = new Set<ts.ClassLikeDeclaration>();
    while (source) {
      if (visited.has(source)) return false;
      visited.add(source);
      if (state.heap!.escapedClasses.has(source)) return false;
      if (source.members.some(member => ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member) || member.name && heapFieldName(member.name) === null)) return false;
      if (!source.heritageClauses?.some(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)) break;
      const base: Owner["node"] | undefined = resolveBaseConstructor(source, state)?.node;
      source = base && (ts.isClassLike(base) ? base : ts.isConstructorDeclaration(base) ? base.parent : undefined);
      if (!source) return false;
    }
  }
  return true;
}

function attachHeapValueFlows(state: BuildState): void {
  const heap = state.heap!;
  for (const [location, { owner, literal }] of heap.allocations) if (literal) {
    const values = ts.isObjectLiteralExpression(literal) ? literal.properties.flatMap(property => {
      if (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) {
        const value = ts.isPropertyAssignment(property) ? property.initializer : property.name;
        bindDeferredValues(value, owner, location, state, heapFieldName(property.name));
        return [...expressionInputs(value, owner, state).map(input => fieldWrite(transfer(input, location, DATA_DIMENSIONS), heapFieldName(property.name))),
          ...(ts.isComputedPropertyName(property.name) ? expressionInputs(property.name.expression, owner, state).map(input => transfer(input, location, DATA_DIMENSIONS, "control")) : [])];
      }
      return expressionInputs(property, owner, state).map(input => transfer(input, location, DATA_DIMENSIONS, "control"));
    }) : literal.elements.flatMap(item => expressionInputs(item, owner, state).map(input => transfer(input, location, DATA_DIMENSIONS, "control")));
    addRule(state, rule(owner, `heap-initializer:${literal.getStart()}`, [transfer("$logic", location, DATA_DIMENSIONS), ...values], guardFor(literal, owner), "success", { kind: "sync" }, [owner.evidence], "conservative"));
  }
  const bindingOwners = new Map([...state.bindings.values()].map(item => [item.id, item.owner]));
  for (const [pointer, locations] of heap.solution.pointsTo) {
    const owner = bindingOwners.get(pointer);
    if (!owner) continue;
    for (const location of locations) {
      if (location === null || location === pointer || !heap.allocations.has(location)) continue;
      addRule(state, rule(owner, `heap-content:${digest(`${location}\0${pointer}`).slice(0, 24)}`, [transfer(location, pointer, BEHAVIOR_OUTPUT_DIMENSIONS)], "unknown", "success", { kind: "sync" }, combinedEvidence(heap.allocations.get(location)!.owner.evidence, owner.evidence), "conservative"));
    }
  }
}

function parameterObjectId(owner: Owner, index: number): string { return `state:parameter-object:${owner.id}:${index}`; }

/** A mutation exit receives only writes/effect projections, never argument
 * values or local parameter rebinding. The caller-local output port restores
 * its matched context before a write may escape to another activation. */
function mutationPort(location: string, state: BuildState): string {
  const owner = state.heap!.allocations.get(location)!.owner, id = `state:mutation:${location}`;
  addEntity(state, entity(id, "state", `${state.entities.get(location)!.name}.mutation`, `${owner.path}#${owner.name}`, "request", owner.evidence), owner);
  return id;
}

function attachMutationExits(state: BuildState): void {
  for (const { node, caller, callee, ports, callSiteId, receiver } of state.resolvedCalls) {
    const project = (from: string, label: string, argument: ts.Expression, receiverLocations?: string[]): void => {
      const output = `state:call-mutation:${callSiteId}:${label}`;
      addEntity(state, entity(output, "state", `${caller.name}.mutation[${label}]@${lineOf(node)}`, `${caller.path}#${caller.name}`, "expression", caller.evidence), caller);
      const pointer = state.heap!.pointerFor(argument, caller), targets = new Set<string>();
      const locations = receiverLocations ? new Set(receiverLocations) : pointer ? state.heap!.solution.pointsTo.get(pointer) : undefined;
      for (const location of locations ?? []) if (location !== null && state.heap!.allocations.has(location)) {
        targets.add(location);
        const allocation = state.heap!.allocations.get(location)!;
        if (allocation.parameterIndex !== undefined || allocation.receiver) targets.add(mutationPort(location, state));
      }
      if (!targets.size || locations?.has(null)) for (const input of expressionInputs(argument, caller, state)) targets.add(input);
      addRule(state, rule(caller, `call-mutation:${callSiteId}:${label}`, [
        { ...transfer(from, output, BEHAVIOR_OUTPUT_DIMENSIONS), callContext: { kind: "return", callSiteId, calleeSymbolId: callee.id } },
        ...[...targets].map(target => transfer(output, target, BEHAVIOR_OUTPUT_DIMENSIONS)),
      ], guardFor(node, caller), "success", isAwaited(node) ? { kind: "await", orderingKey: ports.orderingKey } : { kind: "sync" }, combinedEvidence(caller.evidence, callee.evidence), "conservative"));
    };
    (node.arguments ?? []).forEach((argument, index) => {
      if (callee.parameters[index]) project(mutationPort(parameterObjectId(callee, index), state), String(index), argument);
    });
    if (receiver) project(mutationPort(receiverPort(callee, state), state), "receiver", receiver.expression, receiver.locations);
  }
}

function analyzeBinding(node: ts.VariableDeclaration, owner: Owner, state: BuildState): void {
  const targets = bindingIdentifiers(node.name).flatMap(identifier => {
    const symbol = state.checker.getSymbolAtLocation(identifier), binding = symbol && state.bindings.get(symbol);
    return binding ? [binding.id] : [];
  });
  const imprecise = !ts.isIdentifier(node.name) || (ts.getCombinedNodeFlags(node.parent) & ts.NodeFlags.Const) === 0;
  const inputs = [...new Set([...expressionInputs(node.initializer, owner, state), ...(!ts.isIdentifier(node.name) ? expressionInputs(node.name, owner, state) : [])])];
  for (const target of targets) {
    addRule(state, rule(owner, `binding:${node.getStart()}:${target}`, [
      transfer("$logic", target, DATA_DIMENSIONS),
      ...inputs.filter(input => input !== target).map(input => transfer(input, target, DATA_DIMENSIONS)),
      ...ownerControlInputs(owner, state).map(input => transfer(input, target, DATA_DIMENSIONS, "control")),
    ], guardFor(node, owner), "success", scheduleFor(node), [owner.evidence], imprecise ? "conservative" : "exact"));
    if (imprecise) addGap(state, target, "unsupported-construct", [...BEHAVIOR_OUTPUT_DIMENSIONS], owner.evidence, "static-resolution", `binding-state:${node.getStart()}`);
  }
}

function analyzeWrite(node: ts.Node, destination: ts.Expression, value: ts.Expression, owner: Owner, state: BuildState): void {
  let root = unwrapExpression(destination);
  while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) root = unwrapExpression(root.expression);
  const targets: string[] = [], selected = unwrapExpression(destination);
  let unresolvedReference = false;
  if (ts.isPropertyAccessExpression(selected) || ts.isElementAccessExpression(selected)) {
    const pointer = state.heap?.pointerFor(selected.expression, owner);
    for (const location of pointer ? state.heap?.solution.pointsTo.get(pointer) ?? [] : []) {
      if (location === null) unresolvedReference = true;
      else if (state.heap?.allocations.has(location)) targets.push(location);
    }
  }
  if (!targets.length || unresolvedReference) {
    if (ts.isPropertyAccessExpression(selected) || ts.isElementAccessExpression(selected)) {
      const rootPointer = state.heap?.pointerFor(root, owner);
      for (const location of rootPointer ? state.heap?.solution.pointsTo.get(rootPointer) ?? [] : []) if (location !== null && state.heap?.allocations.has(location) && !targets.includes(location)) targets.push(location);
    }
    const fallback = ts.isIdentifier(root) ? expressionInputs(root, owner, state) : root.kind === ts.SyntaxKind.ThisKeyword ? [receiverPort(owner, state)] : [];
    targets.push(...fallback.filter(target => !targets.includes(target)));
  }
  if (!targets.length) {
    const id = `state:unknown-write:${owner.id}:${node.getStart()}`;
    addEntity(state, entity(id, "state", `${owner.name}.unknown-write@${lineOf(node)}`, null, "request", owner.evidence));
    targets.push(id);
  }
  if (ts.isPropertyAccessExpression(selected) || ts.isElementAccessExpression(selected)) {
    for (const target of [...targets]) {
      const allocation = state.heap?.allocations.get(target);
      if (allocation && (allocation.parameterIndex !== undefined || allocation.receiver)) targets.push(mutationPort(target, state));
    }
  }
  const inputs = [...new Set([...expressionInputs(value, owner, state), ...expressionInputs(destination, owner, state)])];
  const field = (ts.isPropertyAccessExpression(selected) || ts.isElementAccessExpression(selected)) && supportsFieldProjection(selected.expression, owner, state)
    ? ts.isPropertyAccessExpression(selected) ? selected.name.text : heapExpressionKey(selected.argumentExpression) : null;
  for (const target of targets) {
    bindDeferredValues(value, owner, target, state);
    addRule(state, rule(owner, `write:${node.getStart()}:${target}`, [
      transfer("$logic", target, BEHAVIOR_OUTPUT_DIMENSIONS, "control"),
      ...inputs.map(input => fieldWrite(transfer(input, target, BEHAVIOR_OUTPUT_DIMENSIONS, "control"), field)),
      ...ownerControlInputs(owner, state).map(input => transfer(input, target, BEHAVIOR_OUTPUT_DIMENSIONS, "control")),
    ], guardFor(node, owner), "success", scheduleFor(node), [owner.evidence], "conservative"));
    // Joining versions retains possible effects but does not establish ordering,
    // heap aliasing, property setters, or the absence of other observers.
    addGap(state, target, "unsupported-construct", [...BEHAVIOR_OUTPUT_DIMENSIONS], owner.evidence, "static-resolution", `write-state:${node.getStart()}`);
  }
}

/** Operand dependencies shared by definitions, arguments, outputs and guards.
 * A call contributes its result, never a shortcut through its arguments: a
 * callee may ignore an argument. Nested bodies execute in their own owner. */
function expressionInputs(node: ts.Node | undefined, owner: Owner, state: BuildState): string[] {
  if (!node) return [];
  const values = new Set<string>();
  const visit = (item: ts.Node): void => {
    if (isFunctionWithBody(item) || ts.isTypeNode(item)) return;
    if (ts.isObjectLiteralExpression(item)) {
      const pointer = state.heap!.pointerFor(item, owner);
      if (pointer) { values.add(pointer); return; }
    }
    if (ts.isPropertyAccessExpression(item) || ts.isElementAccessExpression(item)) {
      const operation = operationKey(item), id = `state:field-read:${owner.id}:${operation}`;
      const field = ts.isPropertyAccessExpression(item) ? item.name.text : heapExpressionKey(item.argumentExpression);
      addEntity(state, entity(id, "state", `${owner.name}.field-read@${lineOf(item)}`, `${owner.path}#${owner.name}`, "expression", owner.evidence), owner);
      const mapping: BehaviorTransfer["selectorMap"] = field !== null && supportsFieldProjection(item.expression, owner, state) ? { kind: "field-read", field } : { kind: "all" };
      const inputs: BehaviorTransfer[] = expressionInputs(item.expression, owner, state).map(from => ({ ...transfer(from, id, DATA_DIMENSIONS), selectorMap: mapping }));
      if (ts.isElementAccessExpression(item)) inputs.push(...expressionInputs(item.argumentExpression, owner, state).map(from => transfer(from, id, DATA_DIMENSIONS, "control")));
      if (inputs.length) addRule(state, rule(owner, `field-read:${operation}`, inputs, guardFor(item, owner), "success", { kind: "sync" }, [owner.evidence], "conservative"));
      values.add(id); return;
    }
    if (ts.isCallExpression(item) || ts.isNewExpression(item)) { values.add(ensureCallPorts(item, owner, state).resultId); return; }
    if (item.kind === ts.SyntaxKind.ThisKeyword) { values.add(receiverPort(owner, state)); return; }
    if (ts.isIdentifier(item)) {
      let symbol = ts.isShorthandPropertyAssignment(item.parent)
        ? state.checker.getShorthandAssignmentValueSymbol(item.parent)
        : state.checker.getSymbolAtLocation(item);
      if (symbol && (symbol.flags & ts.SymbolFlags.Alias) !== 0) symbol = state.checker.getAliasedSymbol(symbol);
      const binding = symbol && state.bindings.get(symbol);
      if (binding) {
        values.add(binding.id);
        if (binding.owner !== owner) addGap(state, binding.id, "runtime-registration", [...BEHAVIOR_OUTPUT_DIMENSIONS], owner.evidence, "static-resolution", `captured-binding:${owner.id}`);
      }
    }
    ts.forEachChild(item, visit);
  };
  visit(node); return [...values].sort();
}

/** An escaping function transports possible future behavior, not execution of
 * its body during registration. Keep that dependency on the returned/argument
 * value without activating every rule owned by the registrar. Dispatch,
 * captured state and lifetime still require a stronger adapter: this transfer
 * is conservative and always carries an explicit runtime-registration gap. */
function bindDeferredValues(expression: ts.Expression, registrar: Owner, targetId: string, state: BuildState, field?: string | null): void {
  const callbacks = new Map<string, Owner>(), visited = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    if (visited.has(node) || ts.isTypeNode(node)) return;
    visited.add(node);
    // Ordinary object literals carry deferred behavior on their actual heap
    // fields. attachHeapValueFlows binds those fields once; flattening their
    // callbacks onto the entire return/argument value contaminates siblings.
    // Unknown layouts retain the original whole-value dependency.
    if (ts.isObjectLiteralExpression(node) && supportsFieldProjection(node, registrar, state)) return;
    if (isFunctionWithBody(node)) {
      const callback = state.ownerByDeclaration.get(node);
      if (callback) callbacks.set(callback.id, callback);
      return;
    }
    // A call's result is not the callbacks supplied to that call. Its actual
    // return flow is analyzed separately; a registrar may ignore an argument.
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) return;
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
      let symbol = ts.isIdentifier(node) && ts.isShorthandPropertyAssignment(node.parent)
        ? state.checker.getShorthandAssignmentValueSymbol(node.parent)
        : state.checker.getSymbolAtLocation(node);
      if (symbol && (symbol.flags & ts.SymbolFlags.Alias) !== 0) symbol = state.checker.getAliasedSymbol(symbol);
      for (const declaration of symbol?.declarations ?? []) {
        if (isFunctionWithBody(declaration)) visit(declaration);
        else if (ts.isVariableDeclaration(declaration) && declaration.initializer && (ts.getCombinedNodeFlags(declaration.parent) & ts.NodeFlags.Const) !== 0) visit(declaration.initializer);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(expression);
  for (const callback of callbacks.values()) {
    addRule(state, rule(callback, `deferred-value:${targetId}:${JSON.stringify(field ?? null)}`, [
      transfer("$logic", targetId, BEHAVIOR_OUTPUT_DIMENSIONS, "control"),
      transfer(callback.returnId, targetId, BEHAVIOR_OUTPUT_DIMENSIONS, "control"),
      transfer(callback.errorId, targetId, BEHAVIOR_OUTPUT_DIMENSIONS, "control"),
    ].map(value => field === undefined ? value : fieldWrite(value, field)), "unknown", "success", { kind: "sync" }, combinedEvidence(callback.evidence, registrar.evidence), "conservative"));
    addGap(state, targetId, "runtime-registration", [...BEHAVIOR_OUTPUT_DIMENSIONS], registrar.evidence, "static-resolution", `deferred:${callback.id}:${targetId}`);
  }
}

function guardFor(node: ts.Node, owner: Owner): BehaviorRule["guard"] {
  const expression = enclosingGuardExpression(node, owner);
  return expression ? { expression: expression.getText(), evidence: [owner.evidence] } : "unknown";
}
function ownerControlInputs(owner: Owner, state: BuildState): string[] {
  if (owner.controlInputs) return owner.controlInputs;
  const result = new Set<string>();
  walkOwner(owner, (node) => {
    const expression = branchExpressionOrNull(node);
    if (expression) for (const input of expressionInputs(expression, owner, state)) result.add(input);
  });
  owner.controlInputs = [...result].sort();
  return owner.controlInputs;
}
function enclosingGuardExpression(node: ts.Node, owner: Owner): ts.Expression | null {
  let current: ts.Node | undefined = node.parent;
  while (current && current !== owner.node) { const expression = branchExpressionOrNull(current); if (expression) return expression; current = current.parent; }
  return null;
}

function scheduleFor(node: ts.Node): BehaviorRule["schedule"] {
  let current: ts.Node | undefined = node;
  while (current) { if (ts.isAwaitExpression(current)) return { kind: "await", orderingKey: `await:${current.getSourceFile().fileName}:${current.getStart()}` }; if (isFunctionWithBody(current)) break; current = current.parent; }
  return { kind: "sync" };
}
function isAwaited(node: ts.Node): boolean { let current: ts.Node | undefined = node.parent; while (current) { if (ts.isAwaitExpression(current)) return true; if (isFunctionWithBody(current)) return false; current = current.parent; } return false; }

function rule(owner: Owner, suffix: string, transfers: BehaviorTransfer[], guard: BehaviorRule["guard"], branch: BehaviorRule["branch"], schedule: BehaviorRule["schedule"], evidence: BehaviorEvidence[], certainty: BehaviorRule["certainty"] = "exact"): BehaviorRule {
  const invocationTransfers: BehaviorTransfer[] = ts.isSourceFile(owner.node) ? [] : transfers.filter(item => item.from === "$logic").map(item => ({ ...item, from: owner.entryId, influence: "control" }));
  return { id: `rule:${owner.id}:${suffix}`, ownerSymbolId: owner.id, transfers: [...transfers, ...invocationTransfers], guard, branch, schedule, transactionId: null, idempotencySelectors: null, certainty, evidence };
}
const BEHAVIOR_OUTPUT_DIMENSIONS: readonly DeltaDimension[] = ["value", "shape", "presence", "cardinality", "identity", "authority", "error", "timing", "ordering", "side-effect", "lifecycle"];
function transfer(from: string | "$logic", to: string, dimensions: readonly DeltaDimension[], influence: BehaviorTransfer["influence"] = "data"): BehaviorTransfer { return { from, to, dimensions: [...dimensions], influence, selectorMap: influence === "control" ? { kind: "all" } : "identity" }; }
// Nested operations can share a start offset: a.b and a.b.c, or f() and
// f()(). Span and syntax kind are part of identity, not just presentation.
function operationKey(node: ts.Node): string { return `${node.getStart()}:${node.getEnd()}:${node.kind}`; }
function entity(id: string, kind: BehaviorEntity["kind"], name: string, authority: string | null, lifetime: BehaviorEntity["lifetime"], evidence: BehaviorEvidence, selectors: string[] = ["*"]): BehaviorEntity {
  return { id, kind, name, authority, contractId: null, selectorSpace: [...selectors].sort(), identityDimensions: [], lifetime, evidence: [evidence] };
}
function addEntity(state: BuildState, value: BehaviorEntity, owner?: Owner): void {
  if (owner && !ts.isSourceFile(owner.node)) value.activationOwnerSymbolId = owner.id;
  state.entities.set(value.id, value);
}
function addRule(state: BuildState, value: BehaviorRule): void { state.rules.set(value.id, value); }
function addGap(state: BuildState, frontierEntityId: string, reason: BehaviorGap["reason"], dimensions: DeltaDimension[], evidence: BehaviorEvidence, closureRequirement: BehaviorGap["closureRequirement"], suffix: string): void {
  const id = `gap:${digest(`${frontierEntityId}\0${reason}\0${suffix}`).slice(0, 24)}`;
  state.gaps.set(id, { id, frontierEntityId, reason, dimensions: [...new Set(dimensions)].sort(), closureRequirement, evidence: [evidence] });
}

function evidenceFor(path: string, body: string): BehaviorEvidence { return { path, sourceSha256: digest(body), analyzerId: ECMA_BEHAVIOR_ANALYZER_ID, analyzerSha256: ECMA_BEHAVIOR_ANALYZER_SHA256 }; }
function combinedEvidence(...values: BehaviorEvidence[]): BehaviorEvidence[] { return [...new Map(values.map((item) => [`${item.path}:${item.sourceSha256}`, item])).values()].sort((left, right) => left.path.localeCompare(right.path)); }
function bindingIdentifiers(name: ts.BindingName): ts.Identifier[] { if (ts.isIdentifier(name)) return [name]; return name.elements.flatMap((element) => ts.isOmittedExpression(element) ? [] : bindingIdentifiers(element.name)); }
function bindingNames(name: ts.BindingName): string[] { return bindingIdentifiers(name).map(({ text }) => text).sort(); }
type BranchNode = ts.IfStatement | ts.ConditionalExpression | ts.WhileStatement | ts.DoStatement | ts.ForStatement | ts.SwitchStatement;
function isBranchNode(node: ts.Node): node is BranchNode { return ts.isIfStatement(node) || ts.isConditionalExpression(node) || ts.isWhileStatement(node) || ts.isDoStatement(node) || ts.isForStatement(node) || ts.isSwitchStatement(node); }
function branchExpressionOrNull(node: ts.Node): ts.Expression | null { return ts.isConditionalExpression(node) ? node.condition : ts.isForStatement(node) ? node.condition ?? null : ts.isIfStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node) || ts.isSwitchStatement(node) ? node.expression : ts.isCaseClause(node) ? node.expression : null; }
function functionName(node: ts.FunctionLikeDeclaration, source: ts.SourceFile): string {
  if (ts.isConstructorDeclaration(node)) return `${node.parent.name?.text ?? `<class@${lineOf(node.parent)}>`}.constructor`;
  if (node.name) return node.name.getText(source);
  if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) return node.parent.name.text;
  if (ts.isPropertyAssignment(node.parent)) return node.parent.name.getText(source);
  return `<anonymous@${lineOf(node)}>`;
}
function isFunctionWithBody(node: ts.Node): node is FunctionWithBody { return ts.isFunctionLike(node) && "body" in node && Boolean(node.body); }
function isConstFunctionVariable(declaration: ts.VariableDeclaration): boolean { return Boolean(declaration.initializer && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer)) && declaration.parent.flags & ts.NodeFlags.Const); }
function unwrapExpression(value: ts.Expression): ts.Expression { let current = value; while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current) || ts.isTypeAssertionExpression(current)) current = current.expression; return current; }
function lineOf(node: ts.Node): number { return node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1; }
function scriptKind(path: string): ts.ScriptKind { const extension = extname(path).toLowerCase(); return extension === ".tsx" ? ts.ScriptKind.TSX : extension === ".jsx" ? ts.ScriptKind.JSX : [".js", ".mjs", ".cjs"].includes(extension) ? ts.ScriptKind.JS : ts.ScriptKind.TS; }
function virtualPath(path: string): string { return posix.join(VIRTUAL_ROOT, path); }
function normalizeVirtual(path: string): string { return path.replace(/\\/gu, "/"); }
function safeName(value: string): string { return value.replace(/[^A-Za-z0-9_.<>-]+/gu, "_"); }
function byId<T extends { id: string }>(left: T, right: T): number { return left.id.localeCompare(right.id); }
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }

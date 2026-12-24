import { createHash } from "node:crypto";
import ts from "typescript";
import { extname, posix } from "node:path";
import {
  behaviorGraphDigest,
  issueBehaviorUniverseReceipt,
  type BehaviorGraph,
  type BehaviorUniverseReceipt,
} from "../runtime/behavior-graph.js";
import {
  ECMA_BEHAVIOR_ANALYZER_ID,
  ECMA_BEHAVIOR_ANALYZER_SHA256,
  buildEcmaBehaviorGraph,
  type EcmaBehaviorSource,
} from "../runtime/ecma-behavior.js";
import { BEHAVIOR_OBSERVABLE_ADAPTER_ID } from "../runtime/behavior-observable.js";
import { verifyNerveGraphReceipt, type NerveGraph, type NerveGraphReceipt } from "../runtime/nerve-graph.js";

export const ECMA_PURE_UNIVERSE_ISSUER = "resolve-ecma-pure-universe@1";

export interface EcmaPureSourceEnvelopeV1 {
  schemaVersion: 1;
  analyzer: typeof ECMA_PURE_UNIVERSE_ISSUER;
  entryPaths: string[];
  sources: Array<{ path: string; sha256: string; bytes: number }>;
  inventorySha256: string;
}

/**
 * Validate the source-only half of the pure-ECMAScript authority.  This is
 * intentionally reusable by the execution adapter: a stdout observation is
 * eligible for authentication only when every executable local module is in
 * this exact, side-effect-free subset.  Graph closure is checked separately by
 * issueEcmaPureUniverseReceipt.
 */
export function analyzeEcmaPureSourceUniverse(sourcesInput: EcmaBehaviorSource[], entryPathsInput: string[]): EcmaPureSourceEnvelopeV1 {
  const sources = [...sourcesInput].map(({ path, body }) => ({ path: cleanPath(path), body })).sort((left, right) => left.path.localeCompare(right.path));
  const entryPaths = [...new Set(entryPathsInput.map(cleanPath))].sort();
  if (!sources.length || !entryPaths.length || new Set(sources.map(({ path }) => path)).size !== sources.length) throw new Error("Pure ECMAScript universe requires unique source and entry inventories.");
  requireClosedStaticImports(sources, entryPaths);
  requireExactReachableInventory(sources, entryPaths);
  validatePureSources(sources);
  const inventory = sources.map(({ path, body }) => ({ path, sha256: sha256(body), bytes: Buffer.byteLength(body) }));
  return { schemaVersion: 1, analyzer: ECMA_PURE_UNIVERSE_ISSUER, entryPaths, sources: inventory, inventorySha256: sha256(canonical({ entryPaths, sources: inventory })) };
}

export interface EcmaPureUniverseInput {
  graph: BehaviorGraph;
  sources: EcmaBehaviorSource[];
  entryPaths: string[];
  nerveGraph: NerveGraph;
  nerveReceipt: NerveGraphReceipt;
  key: Uint8Array;
  expiresAt: string;
  issuedAt?: string;
  trustedAnalyzers?: ReadonlyMap<string, string>;
}

/**
 * Issue global-closure authority only for the deliberately tiny ECMAScript
 * subset whose data/control behavior the current analyzer models completely.
 * Unsupported syntax widens to a richer adapter instead of receiving a receipt.
 */
export function issueEcmaPureUniverseReceipt(input: EcmaPureUniverseInput): BehaviorUniverseReceipt {
  const sources = [...input.sources].sort((left, right) => left.path.localeCompare(right.path));
  if (!sources.length || new Set(sources.map(({ path }) => path)).size !== sources.length) throw new Error("Pure ECMAScript universe requires a unique, non-empty source inventory.");
  verifyNerveGraphReceipt(input.nerveReceipt, input.nerveGraph, input.key);
  if (!input.nerveGraph.certifiable || input.nerveGraph.uncertainties.some(({ blocking }) => blocking) || input.graph.sourceKey !== input.nerveGraph.graphId) throw new Error("Pure ECMAScript universe requires the exact certifiable Nerve impact universe.");
  const sourcePaths = new Set(sources.map(({ path }) => cleanPath(path)));
  const impacted = new Set(input.nerveGraph.impactedNodeIds), requiredPaths = new Set(input.nerveGraph.nodes.filter(({ id }) => impacted.has(id)).flatMap(({ evidencePaths }) => evidencePaths.map(cleanPath)).filter(isCodePath));
  for (const entry of input.entryPaths.map(cleanPath)) requiredPaths.add(entry);
  if (!sameSet(sourcePaths, requiredPaths)) throw new Error(`Pure ECMAScript source inventory differs from the host impact universe; required: ${[...requiredPaths].sort().join(", ")}.`);
  verifyNerveInventory(input.nerveGraph, sources);
  const sourceEnvelope = analyzeEcmaPureSourceUniverse(sources, input.entryPaths);
  if (input.graph.gaps.length) throw new Error("Pure ECMAScript universe cannot close a graph with unresolved behavior gaps.");
  const sourceSha = new Map(sources.map(({ path, body }) => [cleanPath(path), sha256(body)]));
  const trusted = input.trustedAnalyzers ?? new Map([[ECMA_BEHAVIOR_ANALYZER_ID, ECMA_BEHAVIOR_ANALYZER_SHA256]]);
  const evidence = [
    ...input.graph.entities.flatMap(({ evidence }) => evidence),
    ...input.graph.rules.flatMap(({ evidence }) => evidence),
    ...input.graph.gaps.flatMap(({ evidence }) => evidence),
  ];
  const evidencedPaths = new Set<string>();
  for (const item of evidence) {
    const path = cleanPath(item.path), expectedSource = sourceSha.get(path), expectedAnalyzer = trusted.get(item.analyzerId);
    if (!expectedSource || item.sourceSha256 !== expectedSource) throw new Error(`Behavior evidence for '${path}' is absent from or differs from the exact source inventory.`);
    if (!expectedAnalyzer || item.analyzerSha256 !== expectedAnalyzer) throw new Error(`Behavior evidence uses untrusted analyzer '${item.analyzerId}'.`);
    evidencedPaths.add(path);
  }
  const missing = [...sourceSha.keys()].filter((path) => !evidencedPaths.has(path));
  if (missing.length) throw new Error(`Pure ECMAScript universe contains unanalyzed source: ${missing.join(", ")}.`);
  verifyAnalyzerOutput(input.graph, sources);
  const inventorySha256 = sourceEnvelope.inventorySha256;
  const analyzerSetSha256 = sha256(canonical([...trusted.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([id, digest]) => ({ id, digest }))));
  return issueBehaviorUniverseReceipt({
    graphDigest: behaviorGraphDigest(input.graph), sourceKey: input.graph.sourceKey, closure: "complete-source-universe",
    inventorySha256: sha256(canonical({ inventorySha256, nerveGraphSha256: sha256(canonical(input.nerveGraph)) })), analyzerSetSha256, issuer: ECMA_PURE_UNIVERSE_ISSUER, expiresAt: input.expiresAt, ...(input.issuedAt ? { issuedAt: input.issuedAt } : {}),
  }, input.key);
}

function validatePureSources(values: EcmaBehaviorSource[]): void {
  const parsed = values.map(({ path, body }) => ts.createSourceFile(cleanPath(path), body, ts.ScriptTarget.ESNext, true, scriptKind(path)));
  for (const source of parsed) {
    const diagnostics = (source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
    if (diagnostics.length) throw new Error(`Pure ECMAScript universe cannot parse '${source.fileName}'.`);
    const calls = callableBindings(source);
    for (const statement of source.statements) validateTopLevel(statement, source, calls);
  }
}

function callableBindings(source: ts.SourceFile): Set<string> {
  const calls = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) calls.add(statement.name.text);
    if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name) && declaration.initializer && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) calls.add(declaration.name.text);
    if (ts.isImportDeclaration(statement) && statement.importClause) {
      if (statement.importClause.name) calls.add(statement.importClause.name.text);
      const bindings = statement.importClause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) calls.add(element.name.text);
    }
  }
  return calls;
}

function validateTopLevel(node: ts.Statement, source: ts.SourceFile, calls: ReadonlySet<string>): void {
  if (ts.isImportDeclaration(node)) {
    if (!ts.isStringLiteral(node.moduleSpecifier) || !node.moduleSpecifier.text.startsWith(".")) unsupported(node, source, "external or dynamic import");
    if (node.importClause?.isTypeOnly || node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings) && node.importClause.namedBindings.elements.some(({ isTypeOnly }) => isTypeOnly)) unsupported(node, source, "type-only runtime dependency");
    return;
  }
  if (ts.isExportDeclaration(node)) {
    if (node.moduleSpecifier && (!ts.isStringLiteral(node.moduleSpecifier) || !node.moduleSpecifier.text.startsWith("."))) unsupported(node, source, "external re-export");
    return;
  }
  if (ts.isExportAssignment(node)) { unsupported(node, source, "export assignment"); }
  if (ts.isFunctionDeclaration(node)) { validateFunction(node, source, calls); return; }
  if (ts.isVariableStatement(node)) {
    if ((node.declarationList.flags & ts.NodeFlags.Const) === 0) unsupported(node, source, "mutable top-level binding");
    for (const declaration of node.declarationList.declarations) {
      if (!declaration.initializer || !(ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) unsupported(declaration, source, "non-function top-level initialization");
      validateFunction(declaration.initializer, source, calls);
    }
    return;
  }
  if (ts.isEmptyStatement(node)) return;
  unsupported(node, source, "top-level side effect or unsupported declaration");
}

function verifyAnalyzerOutput(graph: BehaviorGraph, sources: EcmaBehaviorSource[]): void {
  const rebuilt = buildEcmaBehaviorGraph({ sourceKey: graph.sourceKey, sources });
  const suppliedBase: BehaviorGraph = {
    ...graph,
    entities: graph.entities.filter(({ kind }) => kind !== "observable"),
    rules: graph.rules.filter((rule) => !rule.evidence.some(({ analyzerId }) => analyzerId === BEHAVIOR_OBSERVABLE_ADAPTER_ID)),
  };
  if (canonical(suppliedBase) !== canonical(rebuilt)) throw new Error("Pure ECMAScript universe graph is not the exact trusted analyzer output plus a verified observable overlay.");
  const overlayEntities = graph.entities.filter(({ kind }) => kind === "observable"), overlayRules = graph.rules.filter((rule) => rule.evidence.some(({ analyzerId }) => analyzerId === BEHAVIOR_OBSERVABLE_ADAPTER_ID));
  if (!overlayEntities.length && !overlayRules.length) return;
  if (!overlayEntities.length || overlayRules.length !== overlayEntities.length * 2) throw new Error("Pure ECMAScript universe requires one exact return/error observable overlay per product contract.");
  for (const observable of overlayEntities) {
    if (!observable.observableBinding || !observable.evidence.every(({ analyzerId }) => analyzerId === BEHAVIOR_OBSERVABLE_ADAPTER_ID)) throw new Error("Pure ECMAScript universe contains an unauthenticated observable overlay.");
    const incoming = overlayRules.filter((rule) => rule.transfers.some(({ to }) => to === observable.id));
    if (incoming.length !== 2 || incoming.some((rule) => rule.transfers.length !== 1 || rule.certainty !== "exact" || rule.schedule.kind !== "sync" || rule.transactionId !== null)) throw new Error("Pure ECMAScript universe observable overlay does not exactly bind return and error ports.");
  }
}

function verifyNerveInventory(graph: NerveGraph, sources: EcmaBehaviorSource[]): void {
  const receipts = new Map(graph.fileReceipts.map((receipt) => [cleanPath(receipt.path), receipt]));
  for (const { path: rawPath, body } of sources) {
    const path = cleanPath(rawPath), receipt = receipts.get(path);
    if (!receipt || receipt.disposition !== "analyzed" || receipt.sha256 !== sha256(body) || receipt.bytes !== Buffer.byteLength(body)) throw new Error(`Pure ECMAScript Nerve inventory is stale or unauthenticated for '${path}'.`);
  }
}

function validateFunction(node: ts.FunctionLikeDeclaration, source: ts.SourceFile, calls: ReadonlySet<string>): void {
  if (node.asteriskToken || node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.AsyncKeyword)) unsupported(node, source, "async or generator function");
  for (const parameter of node.parameters) {
    if (!ts.isIdentifier(parameter.name) || parameter.initializer || parameter.dotDotDotToken) unsupported(parameter, source, "destructured, default, or rest parameter");
  }
  if (!node.body) unsupported(node, source, "bodyless function");
  const values = new Set(node.parameters.map(({ name }) => (name as ts.Identifier).text));
  if (ts.isBlock(node.body)) for (const statement of node.body.statements) validateFunctionStatement(statement, source, values, calls);
  else validateExpression(node.body, source, values, calls);
}

function validateFunctionStatement(node: ts.Statement, source: ts.SourceFile, values: ReadonlySet<string>, calls: ReadonlySet<string>): void {
  if (ts.isReturnStatement(node)) { if (node.expression) validateExpression(node.expression, source, values, calls); return; }
  if (ts.isThrowStatement(node)) { validateExpression(node.expression, source, values, calls); return; }
  if (ts.isIfStatement(node)) {
    validateExpression(node.expression, source, values, calls); validateBranch(node.thenStatement, source, values, calls); if (node.elseStatement) validateBranch(node.elseStatement, source, values, calls); return;
  }
  if (ts.isBlock(node)) { for (const statement of node.statements) validateFunctionStatement(statement, source, values, calls); return; }
  if (ts.isEmptyStatement(node)) return;
  unsupported(node, source, "mutation, loop, local alias, exception handler, or side effect");
}

function validateBranch(node: ts.Statement, source: ts.SourceFile, values: ReadonlySet<string>, calls: ReadonlySet<string>): void {
  if (ts.isBlock(node)) for (const statement of node.statements) validateFunctionStatement(statement, source, values, calls);
  else validateFunctionStatement(node, source, values, calls);
}

function validateExpression(node: ts.Expression, source: ts.SourceFile, values: ReadonlySet<string>, calls: ReadonlySet<string>): void {
  if (ts.isIdentifier(node)) { if (!values.has(node.text)) unsupported(node, source, "ambient, mutable, or unbound identifier"); return; }
  if (ts.isLiteralExpression(node) || node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword) return;
  if (node.kind === ts.SyntaxKind.ThisKeyword) unsupported(node, source, "ambient this binding");
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) { validateExpression(node.expression, source, values, calls); return; }
  if (ts.isPrefixUnaryExpression(node)) {
    if ([ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken, ts.SyntaxKind.DeleteKeyword].includes(node.operator)) unsupported(node, source, "mutating unary expression");
    validateExpression(node.operand, source, values, calls); return;
  }
  if (ts.isBinaryExpression(node)) {
    if (isAssignment(node.operatorToken.kind) || [ts.SyntaxKind.CommaToken, ts.SyntaxKind.InKeyword, ts.SyntaxKind.InstanceOfKeyword].includes(node.operatorToken.kind)) unsupported(node, source, "assignment, sequence, proxy-capable, or overloadable expression");
    validateExpression(node.left, source, values, calls); validateExpression(node.right, source, values, calls); return;
  }
  if (ts.isConditionalExpression(node)) { validateExpression(node.condition, source, values, calls); validateExpression(node.whenTrue, source, values, calls); validateExpression(node.whenFalse, source, values, calls); return; }
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) unsupported(node, source, "getter-, Proxy-, or prototype-capable property access");
  if (ts.isCallExpression(node)) {
    if (!ts.isIdentifier(node.expression) || !calls.has(node.expression.text)) unsupported(node, source, "unproven method, virtual, ambient, or dynamic call");
    for (const argument of node.arguments) validateExpression(argument, source, values, calls); return;
  }
  if (ts.isArrayLiteralExpression(node)) { for (const element of node.elements) { if (ts.isSpreadElement(element)) unsupported(element, source, "spread"); validateExpression(element as ts.Expression, source, values, calls); } return; }
  if (ts.isObjectLiteralExpression(node)) {
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property) || ts.isComputedPropertyName(property.name)) unsupported(property, source, "computed, shorthand, accessor, method, or spread property");
      validateExpression(property.initializer, source, values, calls);
    }
    return;
  }
  if (ts.isTemplateExpression(node)) { for (const span of node.templateSpans) validateExpression(span.expression, source, values, calls); return; }
  if (ts.isNoSubstitutionTemplateLiteral(node)) return;
  unsupported(node, source, "unmodeled expression");
}

function isAssignment(kind: ts.SyntaxKind): boolean { return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment; }
function requireClosedStaticImports(sources: EcmaBehaviorSource[], entryPaths: string[]): void {
  const paths = new Set(sources.map(({ path }) => cleanPath(path)));
  for (const entry of entryPaths) if (!paths.has(entry)) throw new Error(`Pure ECMAScript entry '${entry}' is absent from the host impact inventory.`);
  for (const { path: rawPath, body } of sources) {
    const path = cleanPath(rawPath), source = ts.createSourceFile(path, body, ts.ScriptTarget.ESNext, true, scriptKind(path));
    for (const statement of source.statements) {
      const specifier = (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : null;
      if (!specifier?.startsWith(".")) continue;
      const base = posix.normalize(posix.join(posix.dirname(path), specifier)), candidates = extname(base) ? [base] : [base, ...[".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"].map((extension) => `${base}${extension}`), ...[".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"].map((extension) => `${base}/index${extension}`)];
      if (!candidates.some((candidate) => paths.has(candidate))) throw new Error(`Pure ECMAScript universe omitted or could not resolve '${specifier}' imported by '${path}'.`);
    }
  }
}
function requireExactReachableInventory(sources: EcmaBehaviorSource[], entryPaths: string[]): void {
  const byPath = new Map(sources.map((source) => [cleanPath(source.path), source]));
  const reached = new Set<string>(), queue = [...entryPaths];
  while (queue.length) {
    const path = queue.pop()!;
    if (reached.has(path)) continue;
    const item = byPath.get(path);
    if (!item) throw new Error(`Pure ECMAScript entry '${path}' is absent from the source inventory.`);
    reached.add(path);
    const parsed = ts.createSourceFile(path, item.body, ts.ScriptTarget.ESNext, true, scriptKind(path));
    for (const statement of parsed.statements) {
      const specifier = (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : null;
      if (!specifier?.startsWith(".")) continue;
      const resolved = resolveStaticImport(path, specifier, byPath);
      if (!resolved) throw new Error(`Pure ECMAScript universe omitted or could not resolve '${specifier}' imported by '${path}'.`);
      queue.push(resolved);
    }
  }
  const extras = [...byPath.keys()].filter((path) => !reached.has(path));
  if (extras.length) throw new Error(`Pure ECMAScript universe contains unanalyzed source: ${extras.join(", ")} (not reachable from an entry).`);
}
function resolveStaticImport(path: string, specifier: string, sources: ReadonlyMap<string, unknown>): string | null {
  const base = posix.normalize(posix.join(posix.dirname(path), specifier));
  const candidates = extname(base) ? [base] : [base, ...[".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"].map((extension) => `${base}${extension}`), ...[".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"].map((extension) => `${base}/index${extension}`)];
  return candidates.find((candidate) => sources.has(candidate)) ?? null;
}
function isCodePath(path: string): boolean { return /\.(?:[cm]?[jt]sx?)$/iu.test(path); }
function sameSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean { return left.size === right.size && [...left].every((value) => right.has(value)); }
function unsupported(node: ts.Node, source: ts.SourceFile, reason: string): never {
  const position = source.getLineAndCharacterOfPosition(node.getStart(source));
  throw new Error(`Pure ECMAScript universe rejected ${reason} at ${source.fileName}:${position.line + 1}:${position.character + 1}.`);
}
function cleanPath(path: string): string {
  const clean = path.replace(/\\/gu, "/").replace(/^\.\//u, "");
  if (!clean || clean.startsWith("/") || clean.split("/").includes("..")) throw new Error("Pure ECMAScript universe source path is unsafe.");
  return clean;
}
function scriptKind(path: string): ts.ScriptKind { return /\.tsx$/iu.test(path) ? ts.ScriptKind.TSX : /\.jsx$/iu.test(path) ? ts.ScriptKind.JSX : /\.[cm]?ts$/iu.test(path) ? ts.ScriptKind.TS : ts.ScriptKind.JS; }
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)]));
  return value;
}

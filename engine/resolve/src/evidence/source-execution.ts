import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import ts from "typescript";
import { posix } from "node:path";
import type { CommandEvidence } from "../contracts.js";
import { verifyPureEcmaBoundaryReceipt } from "./pure-ecma-boundary.js";

/** Runtime evidence of callable entry during ONE invocation. This is not
 * branch/path completeness, data-flow proof, or a state/type contract oracle.
 * Other runtimes may provide the same source coordinates through their own
 * authenticated adapters; V8 authority is deliberately limited to an exact
 * source universe that cannot access or forge the collector channel. */
export interface SourceExecutionReceiptV1 {
  schemaVersion: 1;
  issuer: "resolve-source-execution@1";
  adapter: "v8-precise-coverage@1";
  phase: "invocation-only";
  claim: "callable-entry-observed";
  commandId: string;
  treeDigest: string;
  boundaryReceiptSha256: string;
  pureBoundaryReceiptSha256: string;
  rawSha256: string;
  functions: Array<{
    path: string; sourceSha256: string; symbol: string;
    startLine: number; endLine: number;
    startOffset: number; endOffset: number; count: number;
  }>;
  /** Source-proven identity projections, not a guessed dynamic call stack.
   * A unique call site must be in a direct return position. Combined with
   * observed entry this prevents an unused/masked call from borrowing the
   * public oracle. Transforming projections need their own observables. */
  returnCarriers: Array<{ from: { path: string; symbol: string }; to: { path: string; symbol: string }; callOffset: number; projection: "identity" }>;
  hmacSha256: string;
}

interface V8FunctionCoverage {
  functionName: string;
  isBlockCoverage: boolean;
  ranges: Array<{ startOffset: number; endOffset: number; count: number }>;
}
export interface V8SourceExecutionObservation {
  schemaVersion: 1;
  phase: "invocation-only";
  scripts: Array<{ path: string; source: string; functions: V8FunctionCoverage[] }>;
}

/** Host-owned runner support. No debug port is opened and target bytes are
 * not rewritten. Start AFTER import and take once AFTER the invocation, so
 * initialization and earlier executions cannot be borrowed as target evidence.
 * Precise coverage disables optimization: these timings are not a speed
 * benchmark. See https://chromedevtools.github.io/devtools-protocol/v8/Profiler/.
 * This channel is trustworthy only with the separate pure-source authority;
 * arbitrary Node code could manipulate a same-process inspector. */
export function ownedV8SourceExecutionCollector(sourceUrls: ReadonlyArray<{ path: string; url: string }>): { prelude: string; start: string; finish: string } {
  return {
    prelude: `import { Session as ResolveCoverageSession } from "node:inspector";
const resolveCoverageSession=new ResolveCoverageSession();
resolveCoverageSession.connect();
const resolveCoveragePost=(method,params={})=>new Promise((resolve,reject)=>resolveCoverageSession.post(method,params,(error,result)=>error?reject(error):resolve(result)));
await resolveCoveragePost("Debugger.enable");
await resolveCoveragePost("Profiler.enable");
const resolveCoveragePaths=new Map(${JSON.stringify(sourceUrls.map(({ path, url }) => [url, path]))});
`,
    start: `await resolveCoveragePost("Profiler.startPreciseCoverage",{callCount:true,detailed:true,allowTriggeredUpdates:false});\n`,
    finish: `const resolveCoverageResult=await resolveCoveragePost("Profiler.takePreciseCoverage");
const resolveSourceExecution={schemaVersion:1,phase:"invocation-only",scripts:[]};
for(const script of resolveCoverageResult.result){const path=resolveCoveragePaths.get(script.url);if(!path)continue;const {scriptSource}=await resolveCoveragePost("Debugger.getScriptSource",{scriptId:script.scriptId});resolveSourceExecution.scripts.push({path,source:scriptSource,functions:script.functions});}
await resolveCoveragePost("Profiler.stopPreciseCoverage");
resolveCoverageSession.disconnect();
`,
  };
}

export function issueSourceExecutionReceipt(input: { command: CommandEvidence; raw: unknown; key: Uint8Array }): SourceExecutionReceiptV1 {
  const pure = verifyPureEcmaBoundaryReceipt(input.command, input.key);
  const raw = parseObservation(input.raw);
  const functions: SourceExecutionReceiptV1["functions"] = [];
  for (const script of raw.scripts) {
    const source = pure.sourceEnvelope.sources.find(item => item.path === script.path);
    if (!source || source.sha256 !== sha(script.source)) throw new Error("Source execution script differs from the exact authenticated source bytes; a transformed source needs a separate verified mapping adapter.");
    const parsed = ts.createSourceFile(script.path, script.source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const callables = topLevelCallables(parsed);
    for (const observed of script.functions) {
      const range = observed.ranges[0]!;
      if (range.count === 0) continue;
      const matches = callables.filter(item => item.startOffset === range.startOffset && item.endOffset === range.endOffset);
      // Module evaluation, anonymous runtime code, types, values and arbitrary
      // containing spans are not callable-entry evidence for a graph symbol.
      if (matches.length !== 1) continue;
      const item = matches[0]!;
      functions.push({ path: script.path, sourceSha256: source.sha256, ...item, count: range.count });
    }
  }
  functions.sort((a, b) => a.path.localeCompare(b.path) || a.startOffset - b.startOffset);
  if (new Set(functions.map(item => `${item.path}:${item.symbol}`)).size !== functions.length) throw new Error("Source execution has ambiguous duplicate callable coordinates.");
  const returnCarriers = identityReturnCarriers(raw, functions);
  const unsigned = {
    schemaVersion: 1 as const, issuer: "resolve-source-execution@1" as const, adapter: "v8-precise-coverage@1" as const,
    phase: "invocation-only" as const, claim: "callable-entry-observed" as const,
    commandId: input.command.id, treeDigest: input.command.treeBefore,
    boundaryReceiptSha256: input.command.boundaryProvenance!.receiptSha256,
    pureBoundaryReceiptSha256: sha(canonical(pure)), rawSha256: sha(canonical(raw)), functions, returnCarriers,
  };
  return { ...unsigned, hmacSha256: sign(unsigned, input.key) };
}

export function verifySourceExecutionReceipt(command: CommandEvidence, key: Uint8Array): SourceExecutionReceiptV1 {
  const pure = verifyPureEcmaBoundaryReceipt(command, key), receipt = command.sourceExecution;
  if (!receipt) throw new Error("Command has no authenticated internal source execution observation.");
  const { hmacSha256, ...unsigned } = receipt;
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-source-execution@1" || receipt.adapter !== "v8-precise-coverage@1"
    || receipt.phase !== "invocation-only" || receipt.claim !== "callable-entry-observed"
    || receipt.commandId !== command.id || receipt.treeDigest !== command.treeBefore || command.treeBefore !== command.treeAfter
    || receipt.boundaryReceiptSha256 !== command.boundaryProvenance?.receiptSha256 || receipt.pureBoundaryReceiptSha256 !== sha(canonical(pure))
    || !hex(receipt.rawSha256) || !hex(hmacSha256) || !timingSafeEqual(Buffer.from(hmacSha256, "hex"), Buffer.from(sign(unsigned, key), "hex"))) throw new Error("Source execution receipt is unauthenticated or belongs to another invocation/source world.");
  for (const item of receipt.functions) {
    if (!pure.sourceEnvelope.sources.some(source => source.path === item.path && source.sha256 === item.sourceSha256)
      || !item.symbol || !positive(item.count) || !positive(item.startLine) || !positive(item.endLine) || item.endLine < item.startLine
      || !nonnegative(item.startOffset) || !positive(item.endOffset) || item.endOffset <= item.startOffset) throw new Error("Source execution receipt has invalid source/callable coordinates.");
  }
  return receipt;
}

function identityReturnCarriers(raw: V8SourceExecutionObservation, observed: SourceExecutionReceiptV1["functions"]): SourceExecutionReceiptV1["returnCarriers"] {
  const result: SourceExecutionReceiptV1["returnCarriers"] = [];
  for (const script of raw.scripts) {
    const source = ts.createSourceFile(script.path, script.source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const bindings = new Map<string, { path: string; symbol: string }>();
    for (const item of topLevelCallables(source)) bindings.set(item.symbol, { path: script.path, symbol: item.symbol });
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !statement.moduleSpecifier.text.startsWith(".")) continue;
      const path = posix.normalize(posix.join(posix.dirname(script.path), statement.moduleSpecifier.text));
      const imported = raw.scripts.filter(item => item.path === path);
      if (imported.length !== 1) continue;
      const importedSource = ts.createSourceFile(path, imported[0]!.source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      const exports = new Map<string, string>();
      for (const node of importedSource.statements) {
        if (!ts.canHaveModifiers(node) || !ts.getModifiers(node)?.some(item => item.kind === ts.SyntaxKind.ExportKeyword)) continue;
        if (ts.isFunctionDeclaration(node) && node.name) exports.set(ts.getModifiers(node)?.some(item => item.kind === ts.SyntaxKind.DefaultKeyword) ? "default" : node.name.text, node.name.text);
        if (ts.isVariableStatement(node)) for (const declaration of node.declarationList.declarations) if (ts.isIdentifier(declaration.name)) exports.set(declaration.name.text, declaration.name.text);
      }
      const clause = statement.importClause;
      if (clause?.name && exports.has("default")) bindings.set(clause.name.text, { path, symbol: exports.get("default")! });
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) for (const item of clause.namedBindings.elements) {
        const symbol = exports.get(item.propertyName?.text ?? item.name.text);
        if (symbol) bindings.set(item.name.text, { path, symbol });
      }
    }
    const visitCallable = (symbol: string, callable: ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction) => {
      if (!callable.body || !observed.some(item => item.path === script.path && item.symbol === symbol)) return;
      const parameters = new Set(callable.parameters.flatMap(parameter => ts.isIdentifier(parameter.name) ? [parameter.name.text] : []));
      const calls = new Map<string, ts.CallExpression[]>(), returned = new Set<ts.CallExpression>();
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) calls.set(node.expression.text, [...(calls.get(node.expression.text) ?? []), node]);
        ts.forEachChild(node, visit);
      };
      const returnExpression = (node: ts.Expression): void => {
        if (ts.isParenthesizedExpression(node)) returnExpression(node.expression);
        else if (ts.isConditionalExpression(node)) { returnExpression(node.whenTrue); returnExpression(node.whenFalse); }
        else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) returned.add(node);
      };
      const returns = (node: ts.Node): void => { if (ts.isReturnStatement(node) && node.expression) returnExpression(node.expression); ts.forEachChild(node, returns); };
      visit(callable.body);
      if (ts.isBlock(callable.body)) returns(callable.body); else returnExpression(callable.body);
      for (const [name, sites] of calls) {
        const from = bindings.get(name);
        if (!from || parameters.has(name) || sites.length !== 1 || !returned.has(sites[0]!) || !observed.some(item => item.path === from.path && item.symbol === from.symbol)) continue;
        // Two imported names can identify the same function. Count resolved
        // uses, not identifier spelling, or a condition call through alias A
        // could masquerade as an unexecuted return call through alias B.
        const resolvedUses = [...calls].filter(([alias]) => !parameters.has(alias) && bindings.get(alias)?.path === from.path && bindings.get(alias)?.symbol === from.symbol).flatMap(([, sites]) => sites);
        if (resolvedUses.length !== 1) continue;
        result.push({ from, to: { path: script.path, symbol }, callOffset: sites[0]!.getStart(source), projection: "identity" });
      }
    };
    for (const statement of source.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name) visitCallable(statement.name.text, statement);
      if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name) && declaration.initializer && (ts.isFunctionExpression(declaration.initializer) || ts.isArrowFunction(declaration.initializer))) visitCallable(declaration.name.text, declaration.initializer);
    }
  }
  return result.sort((a, b) => canonical(a).localeCompare(canonical(b)));
}

function topLevelCallables(source: ts.SourceFile): Omit<SourceExecutionReceiptV1["functions"][number], "path" | "sourceSha256" | "count">[] {
  const result: ReturnType<typeof topLevelCallables> = [];
  const add = (symbol: string, declaration: ts.Node, callable: ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction) => {
    const startOffset = ts.isFunctionDeclaration(callable)
      ? callable.getChildren(source).find(child => child.kind === ts.SyntaxKind.FunctionKeyword)?.getStart(source)
      : callable.getStart(source);
    if (startOffset === undefined) return;
    result.push({ symbol, startLine: source.getLineAndCharacterOfPosition(declaration.getStart(source)).line + 1,
      endLine: source.getLineAndCharacterOfPosition(declaration.end).line + 1, startOffset, endOffset: callable.end });
  };
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) add(statement.name.text, statement, statement);
    if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) add(declaration.name.text, declaration, declaration.initializer);
    }
  }
  return result;
}

function parseObservation(value: unknown): V8SourceExecutionObservation {
  if (!record(value) || value.schemaVersion !== 1 || value.phase !== "invocation-only" || !Array.isArray(value.scripts)) throw new Error("Invalid V8 source execution observation.");
  const paths = new Set<string>();
  for (const script of value.scripts) {
    if (!record(script) || typeof script.path !== "string" || !script.path || paths.has(script.path) || typeof script.source !== "string" || !Array.isArray(script.functions)) throw new Error("Invalid or duplicate V8 source script.");
    paths.add(script.path);
    for (const item of script.functions) {
      if (!record(item) || typeof item.functionName !== "string" || typeof item.isBlockCoverage !== "boolean" || !Array.isArray(item.ranges) || !item.ranges.length) throw new Error("Invalid V8 callable coverage.");
      for (const range of item.ranges) {
        if (!record(range) || !nonnegative(range.startOffset) || !positive(range.endOffset) || !nonnegative(range.count)
          || Number(range.endOffset) <= Number(range.startOffset) || Number(range.endOffset) > script.source.length) throw new Error("Invalid V8 callable range.");
      }
    }
  }
  return value as unknown as V8SourceExecutionObservation;
}
function positive(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) > 0; }
function nonnegative(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0; }
function record(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function hex(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function sha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function sign(value: object, key: Uint8Array): string { if (key.byteLength < 32) throw new Error("Source execution requires a host proof key."); return createHmac("sha256", key).update("resolve:source-execution:v1\0").update(canonical(value)).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { return Array.isArray(value) ? value.map(stable) : record(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])) : value; }

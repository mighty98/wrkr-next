import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import ts from "typescript";
import { verifyBoundaryFabricReceipt, type BoundaryFabricPlanV1, type BoundaryFabricReceiptV1 } from "./boundary-fabric.js";
import type { ModuleWorldSpec, MockNode } from "../simulation/module-world.js";

type Primitive = string | number | boolean;

export const ASYNC_MODULE_BOUNDARY_ENUMERATOR_ID = "resolve-exact-async-import-call@2" as const;
export const ASYNC_MODULE_BOUNDARY_ENUMERATOR_IMPLEMENTATION_SHA256 = sha("resolve:exact-async-import-call:typescript-ast:v2");
export const ASYNC_MODULE_BOUNDARY_ENUMERATOR_CONFORMANCE_SHA256 = sha("resolve:exact-async-import-call:conformance:literal-union-single-awaited-named-import-identity-or-boolean-not:v2");

export interface AsyncModuleBoundaryDomainV1 {
  schemaVersion: 1;
  analyzer: typeof ASYNC_MODULE_BOUNDARY_ENUMERATOR_ID;
  boundaryPath: string;
  sourceSha256: string;
  exportName: string;
  selectorParameter: string;
  selectorDomain: Primitive[];
  selectedValue: Primitive;
  resultTransform: "identity" | "boolean-not";
  mock: { specifier: string; exportName: string; localName: string; path: string };
  completeness: { exactAstShape: true; unsupportedConstructs: [] };
  enumeratorSha256: string;
}

export type AsyncModuleBoundaryAnalysis =
  | { status: "supported"; domain: AsyncModuleBoundaryDomainV1; outcome: unknown }
  | { status: "open"; reasons: string[] };

export interface AsyncModuleBoundaryTransportV1 {
  schemaVersion: 1;
  clientEnvironment: string;
  requestPath: string;
  commandId: string;
  callIndex: 0;
  mockPath: string;
  correlationNonce: string;
}

export interface AsyncModuleBoundaryCorrelationReceiptV1 {
  schemaVersion: 1;
  issuer: "resolve-async-module-correlation@1";
  commandId: string;
  attemptId: string;
  treeDigest: string;
  boundarySha256: string;
  enumeratorSha256: string;
  selectorDomainSha256: string;
  selectedValueSha256: string;
  mockPath: string;
  callIndex: 0;
  argumentsSha256: string;
  outcomeSha256: string;
  correlationNonce: string;
  boundaryFabricReceiptSha256: string;
  issuedAt: string;
  nonce: string;
  hmacSha256: string;
}

/**
 * Deliberately tiny soundness envelope. It certifies only:
 *
 *   import { call } from "pkg";
 *   export async function f(x: "a" | "b") { return await call(x); }
 *   export async function f(x: false | true) { return !(await call(x)); }
 *
 * Everything else remains open. In particular JS/untyped parameters, aliases,
 * wrappers, destructuring, computed dispatch, reflection, multiple calls and
 * synchronous mocks are never silently treated as an exhaustive domain.
 */
export function enumerateExactAsyncModuleBoundary(input: {
  boundaryPath: string;
  source: string;
  exportName: string;
  arguments: unknown[];
  moduleWorld: ModuleWorldSpec;
}): AsyncModuleBoundaryAnalysis {
  const reasons: string[] = [];
  const sourceFile = ts.createSourceFile(input.boundaryPath, input.source, ts.ScriptTarget.Latest, true, scriptKind(input.boundaryPath));
  if (input.exportName.includes(".")) reasons.push("dotted exports are outside the exact async-call envelope");
  if (input.arguments.length !== 1) reasons.push("boundary must receive exactly one selector argument");
  if (input.moduleWorld.modules.length !== 1) reasons.push("exactly one mocked module is required");
  const mockedModule = input.moduleWorld.modules[0];
  if (!mockedModule || mockedModule.from !== undefined) reasons.push("only one direct external import mock is supported");
  const mockEntries = mockedModule ? Object.entries(mockedModule.exports) : [];
  if (mockEntries.length !== 1) reasons.push("mocked module must expose exactly one controlled export");
  const [mockExportName, mockNode] = mockEntries[0] ?? ["", undefined];
  if (!mockNode || mockNode.kind !== "function" || mockNode.mode !== "async") reasons.push("mocked boundary must be an async function");
  if (mockNode?.kind === "function" && mockNode.outcomes.length !== 1) reasons.push("one fresh run must have exactly one configured outcome");
  if (mockNode?.kind === "function" && ["defer", "return-node"].includes(mockNode.outcomes[0]?.kind ?? "")) reasons.push("deferred and function-valued outcomes are outside the exact envelope");

  const imports = sourceFile.statements.filter(ts.isImportDeclaration);
  const functions = sourceFile.statements.filter(ts.isFunctionDeclaration);
  const executableOthers = sourceFile.statements.filter((statement) => !ts.isImportDeclaration(statement) && !ts.isFunctionDeclaration(statement) && !ts.isInterfaceDeclaration(statement) && !ts.isTypeAliasDeclaration(statement) && !isDirective(statement));
  if (imports.length !== 1 || executableOthers.length) reasons.push("module contains imports or executable top-level constructs outside the exact envelope");
  const declaration = imports[0];
  const specifier = declaration && ts.isStringLiteralLike(declaration.moduleSpecifier) ? declaration.moduleSpecifier.text : "";
  const named = declaration?.importClause?.namedBindings && ts.isNamedImports(declaration.importClause.namedBindings) ? declaration.importClause.namedBindings.elements : [];
  if (!mockedModule || specifier !== mockedModule.specifier || named.length !== 1 || declaration?.importClause?.name) reasons.push("mock must match one exact named import");
  const imported = named[0];
  const importedName = imported?.propertyName?.text ?? imported?.name.text ?? "";
  const localName = imported?.name.text ?? "";
  if (importedName !== mockExportName) reasons.push("mock export does not match the imported symbol");

  const candidate = functions.find((fn) => fn.name?.text === input.exportName);
  if (!candidate || !hasModifier(candidate, ts.SyntaxKind.ExportKeyword) || !hasModifier(candidate, ts.SyntaxKind.AsyncKeyword)) reasons.push("target must be one exported async function declaration");
  if (functions.length !== 1) reasons.push("module must contain exactly one function declaration");
  const parameter = candidate?.parameters[0];
  if (!candidate || candidate.parameters.length !== 1 || !parameter || !ts.isIdentifier(parameter.name) || parameter.questionToken || parameter.initializer || parameter.dotDotDotToken) reasons.push("target must have one required identifier parameter");
  const domain = parameter?.type ? literalDomain(parameter.type) : null;
  if (!domain || domain.length < 2) reasons.push("selector requires an explicit finite literal-union annotation with at least two values");
  if (domain && (domain.length > 64 || new Set(domain.map(canonical)).size !== domain.length)) reasons.push("selector domain is duplicated or exceeds 64 values");
  const statement = candidate?.body?.statements[0];
  const expression = statement && ts.isReturnStatement(statement) ? statement.expression : undefined;
  const negatedOperand = expression && ts.isPrefixUnaryExpression(expression) && expression.operator === ts.SyntaxKind.ExclamationToken
    ? ts.isParenthesizedExpression(expression.operand) ? expression.operand.expression : expression.operand
    : undefined;
  const resultTransform = expression && ts.isAwaitExpression(expression)
    ? "identity" as const
    : negatedOperand && ts.isAwaitExpression(negatedOperand)
      ? "boolean-not" as const
      : null;
  const awaited = resultTransform === "identity" && expression && ts.isAwaitExpression(expression)
    ? expression.expression
    : resultTransform === "boolean-not" && negatedOperand && ts.isAwaitExpression(negatedOperand)
      ? negatedOperand.expression
      : undefined;
  if (!candidate?.body || candidate.body.statements.length !== 1 || !awaited || !ts.isCallExpression(awaited) || !ts.isIdentifier(awaited.expression) || awaited.expression.text !== localName || awaited.arguments.length !== 1 || !ts.isIdentifier(awaited.arguments[0]!) || awaited.arguments[0]!.text !== parameter?.name.getText(sourceFile)) reasons.push("body must be exactly `return await importedCall(selector)`");
  if (resultTransform === "boolean-not" && domain?.some((value) => typeof value !== "boolean")) reasons.push("boolean-not result transform requires an exact boolean selector domain");
  const selected = input.arguments[0];
  if (!primitive(selected) || !domain?.some((value) => canonical(value) === canonical(selected))) reasons.push("selected argument is not an exact member of the finite selector domain");
  if (reasons.length || !mockedModule || !mockNode || mockNode.kind !== "function" || !domain || !primitive(selected) || !resultTransform) return { status: "open", reasons: [...new Set(reasons)].sort() };
  const sourceSha256 = sha(input.source), mockPath = `${mockedModule.specifier}#${mockExportName}`;
  const basis = { analyzer: ASYNC_MODULE_BOUNDARY_ENUMERATOR_ID, boundaryPath: input.boundaryPath, sourceSha256, exportName: input.exportName, selectorParameter: parameter!.name.getText(sourceFile), selectorDomain: domain, resultTransform, mock: { specifier: mockedModule.specifier, exportName: mockExportName, localName, path: mockPath }, completeness: { exactAstShape: true as const, unsupportedConstructs: [] as [] } };
  return { status: "supported", domain: { schemaVersion: 1, ...basis, selectedValue: selected, enumeratorSha256: sha(canonical(basis)) }, outcome: mockNode.outcomes[0] };
}

export function asyncModuleBoundaryRequestBody(transport: AsyncModuleBoundaryTransportV1, args: unknown[]): string {
  return canonical({ schemaVersion: 1, commandId: transport.commandId, callIndex: transport.callIndex, mockPath: transport.mockPath, args });
}

export function createAsyncModuleBoundaryPlan(input: {
  adapter: BoundaryFabricPlanV1["adapter"];
  transport: AsyncModuleBoundaryTransportV1;
  arguments: unknown[];
  outcome: unknown;
}): BoundaryFabricPlanV1 {
  const request = asyncModuleBoundaryRequestBody(input.transport, input.arguments);
  const response = canonical({ schemaVersion: 1, commandId: input.transport.commandId, callIndex: 0, mockPath: input.transport.mockPath, correlationNonce: input.transport.correlationNonce, outcome: input.outcome });
  const state = { commandId: input.transport.commandId, nextCallIndex: 0 };
  return { schemaVersion: 1, adapter: input.adapter, transport: { kind: "http", clientEnvironment: [input.transport.clientEnvironment] }, stateOwnerId: `async-module:${input.transport.commandId}`, initialState: state, exchanges: [{ id: `module-call:${input.transport.commandId}:0`, operationId: input.transport.commandId, transactionId: input.transport.correlationNonce, request: { method: "POST", path: input.transport.requestPath, bodySha256: sha(request), bodyBytes: Buffer.byteLength(request), headers: { "content-type": "application/json" } }, response: { status: 200, headers: { "content-type": "application/json" }, bodyBase64: Buffer.from(response).toString("base64") }, stateBefore: state, stateAfter: { commandId: input.transport.commandId, nextCallIndex: 1 } }] };
}

export function issueAsyncModuleBoundaryCorrelation(input: {
  commandId: string; attemptId: string; treeDigest: string; boundarySha256: string;
  domain: AsyncModuleBoundaryDomainV1; transport: AsyncModuleBoundaryTransportV1;
  transcript: unknown[]; plan: BoundaryFabricPlanV1; receipt: BoundaryFabricReceiptV1; key: Uint8Array;
  issuedAt?: string;
}): AsyncModuleBoundaryCorrelationReceiptV1 {
  requireKey(input.key);
  const fabricSha256 = verifyBoundaryFabricReceipt(input.receipt, input.plan, deriveRunKey(input.key, input.attemptId));
  if (input.commandId !== input.transport.commandId || input.domain.mock.path !== input.transport.mockPath || input.receipt.runId !== input.attemptId || input.receipt.events.length !== 1 || input.receipt.events[0]?.operationId !== input.commandId || input.receipt.events[0]?.transactionId !== input.transport.correlationNonce) throw new Error("Async module boundary correlation does not belong to the same command, attempt, mock, and exchange.");
  const matching = input.transcript.filter((item): item is Record<string, unknown> => record(item) && item.path === input.domain.mock.path);
  const call = matching[0], correlation = record(call?.adapterCorrelation) ? call.adapterCorrelation : null;
  if (matching.length !== 1 || call?.index !== 0 || !Array.isArray(call.args) || !correlation || correlation.commandId !== input.commandId || correlation.callIndex !== 0 || correlation.mockPath !== input.domain.mock.path || correlation.correlationNonce !== input.transport.correlationNonce || canonical(call.outcome) !== canonical((JSON.parse(Buffer.from(input.plan.exchanges[0]!.response.bodyBase64, "base64").toString()) as { outcome: unknown }).outcome)) throw new Error("Semantic transcript is not in exact one-to-one correspondence with the authenticated adapter exchange.");
  const unsigned = { schemaVersion: 1 as const, issuer: "resolve-async-module-correlation@1" as const, commandId: input.commandId, attemptId: input.attemptId, treeDigest: input.treeDigest, boundarySha256: input.boundarySha256, enumeratorSha256: input.domain.enumeratorSha256, selectorDomainSha256: sha(canonical(input.domain.selectorDomain)), selectedValueSha256: sha(canonical(input.domain.selectedValue)), mockPath: input.domain.mock.path, callIndex: 0 as const, argumentsSha256: sha(canonical(call.args)), outcomeSha256: sha(canonical(call.outcome)), correlationNonce: input.transport.correlationNonce, boundaryFabricReceiptSha256: fabricSha256, issuedAt: input.issuedAt ?? new Date().toISOString(), nonce: randomUUID() };
  return { ...unsigned, hmacSha256: sign(unsigned, input.key) };
}

export function verifyAsyncModuleBoundaryCorrelation(receipt: AsyncModuleBoundaryCorrelationReceiptV1, expected: { commandId: string; attemptId: string; treeDigest: string; boundarySha256: string; enumeratorSha256: string }, key: Uint8Array): string {
  requireKey(key); const { hmacSha256, ...unsigned } = receipt;
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-async-module-correlation@1" || receipt.commandId !== expected.commandId || receipt.attemptId !== expected.attemptId || receipt.treeDigest !== expected.treeDigest || receipt.boundarySha256 !== expected.boundarySha256 || receipt.enumeratorSha256 !== expected.enumeratorSha256 || receipt.callIndex !== 0 || !Number.isFinite(Date.parse(receipt.issuedAt)) || ![receipt.selectorDomainSha256, receipt.selectedValueSha256, receipt.argumentsSha256, receipt.outcomeSha256, receipt.boundaryFabricReceiptSha256, hmacSha256].every(hex) || !safe(hmacSha256, sign(unsigned, key))) throw new Error("Async module boundary correlation receipt is malformed, unauthenticated, or belongs to another source/command/attempt/enumerator.");
  return sha(canonical(receipt));
}

export function deriveBoundaryFabricRunKey(key: Uint8Array, attemptId: string): Buffer { return deriveRunKey(key, attemptId); }
function deriveRunKey(key: Uint8Array, attemptId: string): Buffer { return createHmac("sha256", key).update("resolve:boundary-run:v1\0").update(attemptId).digest(); }
function literalDomain(node: ts.TypeNode): Primitive[] | null { const nodes = ts.isUnionTypeNode(node) ? node.types : [node]; const values: Primitive[] = []; for (const item of nodes) { if (ts.isLiteralTypeNode(item)) { const literal = item.literal; if (ts.isStringLiteralLike(literal)) values.push(literal.text); else if (ts.isNumericLiteral(literal)) values.push(Number(literal.text)); else if (literal.kind === ts.SyntaxKind.TrueKeyword) values.push(true); else if (literal.kind === ts.SyntaxKind.FalseKeyword) values.push(false); else return null; } else return null; } return values; }
function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean { return Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((item) => item.kind === kind)); }
function isDirective(node: ts.Statement): boolean { return ts.isExpressionStatement(node) && ts.isStringLiteral(node.expression); }
function scriptKind(path: string): ts.ScriptKind { return path.endsWith(".tsx") ? ts.ScriptKind.TSX : path.endsWith(".jsx") ? ts.ScriptKind.JSX : path.endsWith(".js") || path.endsWith(".mjs") || path.endsWith(".cjs") ? ts.ScriptKind.JS : ts.ScriptKind.TS; }
function primitive(value: unknown): value is Primitive { return typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value); }
function record(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function requireKey(key: Uint8Array): void { if (key.byteLength < 32) throw new Error("Async module boundary correlation key must contain at least 32 bytes."); }
function sign(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:async-module-correlation:v1\0").update(canonical(value)).digest("hex"); }
function safe(left: string, right: string): boolean { return hex(left) && hex(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function sha(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (record(value)) return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])); return value; }

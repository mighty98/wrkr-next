import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import ts from "typescript";
import { inspectEcmaImportDiagnostics, type EcmaImportDiagnostic } from "./ecma-import-diagnostics.js";
import { serializableEcmaCompilerOptions } from "./ecma-execution-project.js";
import { enclosingEcmaSymbol } from "./topology-packs.js";
import { traceCompilerContract, type ContractCompiler } from "./compiler-contract.js";

export interface TrpcContractQuery {
  sourcePath: string;
  exportName?: string;
  sourceSymbol?: string;
  entryKind?: "router" | "client" | "client-factory" | "call-site";
  callLine?: number;
  route: string[];
  operation?: "query" | "mutation" | "subscription";
}

export interface TrpcContractSource {
  path: string;
  symbol: string | null;
  startLine: number;
  endLine: number;
  sha256: string;
}

export interface TrpcContractDeclaration extends Omit<TrpcContractSource, "symbol"> {
  startOffset: number;
  endOffset: number;
}

export interface TrpcContractWitness {
  adapter: "trpc-type-contract@1";
  query: TrpcContractQuery;
  status: "resolved-source" | "incomplete";
  typeStatus: "resolved-type" | "incomplete";
  /** A type contract does not establish evaluation, reachability, deployment,
   * physical database identity, or build/source parity. */
  assurance: "type-contract-only";
  deploymentAuthority: null;
  compilerVersion: string;
  compilerOptionsSha256: string;
  programSha256: string;
  compilerImplementationSha256?: string;
  compilerFilesystemSha256?: string;
  vendor: { name: "@trpc/server"; version: string; manifestSha256: string };
  clientVendor?: { name: "@trpc/client"; version: string; manifestSha256: string };
  clientProjection?: { nullable: boolean; intersectionMembers: number; assurance: "possible-dispatch-only" };
  mounts: Array<{ segment: string; declarations: TrpcContractSource[]; emittedDeclarations?: TrpcContractDeclaration[] }>;
  targets: TrpcContractSource[];
  operation: string | null;
  gaps: string[];
  inputGaps?: EcmaImportDiagnostic[];
  callSite?: TrpcContractSource & { startOffset: number; endOffset: number; operation: string };
}

/** Nullability does not change a procedure's declared target; it makes the
 * invocation conditional. An extension is transparent only if it cannot
 * override the selected route. Alternative receivers remain ambiguous. */
export function projectTrpcClientType(type: ts.Type, checker: ts.TypeChecker, route: readonly string[]): { type: ts.Type; nullable: boolean; intersectionMembers: number; record?: ts.Type; brand?: ts.Symbol } | null {
  let current = type, nullable = false;
  if (current.isUnion()) {
    const members = current.types.filter(member => !(member.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)));
    if (members.length !== 1) return null;
    nullable = members.length !== current.types.length;
    current = members[0]!;
  }
  const alias = (value: ts.Type) => value.aliasSymbol?.name === "TRPCClient" && value.aliasTypeArguments?.length === 1;
  if (alias(current)) return { type: current, nullable, intersectionMembers: 1 };
  if (!current.isIntersection()) return null;
  const decorated = (value: ts.Type) => value.aliasSymbol?.name === "DecoratedProcedureRecord" && value.aliasTypeArguments?.length === 2;
  const clients = current.types.filter(value => alias(value) || decorated(value));
  if (clients.length !== 1) return null;
  for (const member of current.types.filter(item => item !== clients[0])) {
    if (member.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)
      || checker.getPropertyOfType(member, route[0]!)
      || checker.getIndexInfosOfType(member).some(index => !(index.type.flags & ts.TypeFlags.Unknown))) return null;
  }
  const client = clients[0]!;
  if (decorated(client)) {
    // TypeScript flattens TRPCClient's own intersection when the application
    // extends it. Retain its vendor-declared untyped-client brand; a similarly
    // named mapped type without that provenance is not an authenticated client.
    const brands = current.types.filter(item => item !== client).flatMap(member => checker.getPropertiesOfType(member)).filter(property => property.declarations?.some(declaration => {
      for (let node: ts.Node | undefined = declaration; node; node = node.parent) if (ts.isTypeAliasDeclaration(node)) return node.name.text === "TRPCClient";
      return false;
    }));
    if (brands.length !== 1) return null;
    return { type: client, nullable, intersectionMembers: current.types.length, record: client.aliasTypeArguments![1]!, brand: brands[0]! };
  }
  return { type: client, nullable, intersectionMembers: current.types.length };
}

/** Compiler selection only. A call-site receiver is identified by its type,
 * not its identifier spelling; no application code is evaluated. */
export function selectTrpcContractEntry(program: ts.Program, source: ts.SourceFile, query: TrpcContractQuery): { type?: ts.Type; call?: ts.CallExpression; operation?: string; gap?: string } {
  const checker = program.getTypeChecker();
  if (query.entryKind !== "call-site") {
    const module = checker.getSymbolAtLocation(source);
    const exported = module && checker.getExportsOfModule(module).find(symbol => symbol.name === query.exportName);
    if (!exported) return { gap: "The requested contract export is not present in the compiler module." };
    const entry = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    let type = entry.flags & ts.SymbolFlags.TypeAlias ? checker.getDeclaredTypeOfSymbol(entry) : checker.getTypeOfSymbolAtLocation(entry, source);
    if (query.entryKind === "client-factory") {
      const signatures = type.getCallSignatures();
      if (signatures.length !== 1) return { gap: "Client factory inspection requires one concrete call signature; overload selection needs a call-site witness." };
      type = checker.getReturnTypeOfSignature(signatures[0]!);
    }
    return { type };
  }
  const selected = selectTrpcContractCall(source, query);
  if ("gap" in selected) return selected;
  return { type: checker.getTypeAtLocation(selected.receiver), call: selected.call, operation: selected.operation };
}

export function selectTrpcContractCall(source: ts.SourceFile, query: TrpcContractQuery): { call: ts.CallExpression; receiver: ts.Expression; operation: string } | { gap: string } {
  if (!query.sourceSymbol) return { gap: "Call-site inspection requires its exact sourceSymbol, including for non-exported callers." };
  if (query.callLine !== undefined && (!Number.isSafeInteger(query.callLine) || query.callLine < 1)) return { gap: "Call-site line must be a positive integer." };
  const calls = new Map<number, { call: ts.CallExpression; receiver: ts.Expression; operation: string }>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && enclosingEcmaSymbol(node) === query.sourceSymbol) {
      const method = node.expression.name.text;
      const operation = method === "mutate" ? "mutation" : method === "query" ? "query" : method === "subscribe" ? "subscription" : undefined;
      let receiver = node.expression.expression;
      let matched = Boolean(operation);
      for (let index = query.route.length - 1; index >= 0 && matched; index--) {
        if (!ts.isPropertyAccessExpression(receiver) || receiver.name.text !== query.route[index]) matched = false;
        else receiver = receiver.expression;
      }
      if (matched && (!query.operation || query.operation === operation) && (query.callLine === undefined || source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 === query.callLine)) {
        calls.set(node.getStart(source), { call: node, receiver, operation: operation! });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (calls.size !== 1) return { gap: `Call-site selection found ${calls.size} exact route calls in the requested source symbol. Specify callLine to disambiguate; candidate lines: ${[...calls.values()].map(({ call }) => source.getLineAndCharacterOfPosition(call.getStart(source)).line + 1).join(", ") || "none"}.` };
  const selected = [...calls.values()][0]!;
  return selected;
}

/** Read the installed compiler-visible contract, not a guessed server filename.
 * The caller supplies an immutable program/source inventory. This adapter never
 * executes target code and never grants runtime topology authority. */
export function traceTrpcContract(program: ts.Program, workspace: string, sourcePaths: ReadonlySet<string>, vendorDirectory: string, query: TrpcContractQuery, clientVendorDirectory?: string, onProgress?: (phase: string) => void): TrpcContractWitness {
  return traceCompilerContract(legacyContractCompiler(program, workspace, sourcePaths), workspace, sourcePaths, vendorDirectory, query, clientVendorDirectory, onProgress);
}

export function legacyContractCompiler(program: ts.Program, workspace: string, sourcePaths: ReadonlySet<string>): ContractCompiler<ts.Type, ts.Symbol> {
  const root = realpathSync(workspace), checker = program.getTypeChecker();
  const files = new Map(program.getSourceFiles().map(file => [canonicalPath(file.fileName), file]));
  const programFiles = [...files].map(([path, file]) => ({ path: portable(relative(root, path)), sha256: hash(file.text) })).sort((a, b) => a.path.localeCompare(b.path));
  return {
    version: ts.version,
    optionsSha256: hash(JSON.stringify(serializableEcmaCompilerOptions(program.getCompilerOptions()))),
    programSha256: hash(JSON.stringify(programFiles)),
    select(query) {
      const file = files.get(canonicalPath(resolve(root, query.sourcePath)));
      if (!file) return { gap: "The compiler program does not contain the requested source." };
      const selected = selectTrpcContractEntry(program, file, query);
      return { ...(selected.type ? { type: selected.type } : {}), ...(selected.gap ? { gap: selected.gap } : {}),
        ...(selected.call ? { callSite: {
          path: query.sourcePath, symbol: enclosingEcmaSymbol(selected.call),
          startLine: file.getLineAndCharacterOfPosition(selected.call.getStart(file)).line + 1,
          endLine: file.getLineAndCharacterOfPosition(selected.call.end).line + 1,
          startOffset: selected.call.getStart(file), endOffset: selected.call.end, sha256: hash(file.text), operation: selected.operation!,
        } } : {}) };
    },
    info(type) {
      return {
        unsafe: Boolean(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)),
        nullish: Boolean(type.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)),
        ...(type.isUnion() ? { union: type.types } : {}),
        ...(type.isIntersection() ? { intersection: type.types } : {}),
        ...(type.aliasSymbol ? { alias: type.aliasSymbol } : {}),
        aliasArguments: type.aliasTypeArguments ?? [],
        ...(type.isStringLiteral() ? { literal: type.value } : {}),
      };
    },
    name: symbol => symbol.name,
    declarations(symbol) {
      return (symbol.declarations ?? []).map(node => {
        const file = node.getSourceFile(), absolutePath = canonicalPath(file.fileName), startOffset = node.getStart(file);
        const ancestorTypeAliases: string[] = [];
        for (let parent: ts.Node | undefined = node; parent; parent = parent.parent) if (ts.isTypeAliasDeclaration(parent)) ancestorTypeAliases.push(parent.name.text);
        return { absolutePath, path: portable(relative(root, absolutePath)), symbol: enclosingEcmaSymbol(node),
          startOffset, endOffset: node.end,
          startLine: file.getLineAndCharacterOfPosition(startOffset).line + 1,
          endLine: file.getLineAndCharacterOfPosition(node.end).line + 1,
          sha256: hash(file.text), declarationFile: file.isDeclarationFile, ancestorTypeAliases };
      });
    },
    property(type, key) {
      const symbol = checker.getPropertyOfType(type, key);
      return symbol ? { symbol, type: checker.getTypeOfSymbolAtLocation(symbol, symbol.valueDeclaration ?? symbol.declarations?.[0] ?? program.getSourceFiles()[0]!) } : undefined;
    },
    properties: type => checker.getPropertiesOfType(type),
    indexes: type => checker.getIndexInfosOfType(type).map(index => ({ unknown: Boolean(index.type.flags & ts.TypeFlags.Unknown) })),
    exports(path) {
      const file = files.get(canonicalPath(resolve(root, path))), symbol = file && checker.getSymbolAtLocation(file);
      return symbol ? checker.getExportsOfModule(symbol) : [];
    },
    symbolType(symbol) {
      const actual = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      return actual.flags & ts.SymbolFlags.TypeAlias ? checker.getDeclaredTypeOfSymbol(actual) : checker.getTypeOfSymbolAtLocation(actual, actual.valueDeclaration ?? actual.declarations?.[0] ?? program.getSourceFiles()[0]!);
    },
    resolveAlias: symbol => symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol,
    importDiagnostics: () => inspectEcmaImportDiagnostics(program, root, sourcePaths),
    diagnostics(paths) {
      const messages: string[] = [];
      for (const path of paths) {
        const file = files.get(canonicalPath(path));
        if (file) for (const diagnostic of [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)]) messages.push(`Compiler diagnostic ${diagnostic.code} in ${portable(relative(root, path))}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`);
      }
      for (const diagnostic of program.getOptionsDiagnostics()) messages.push(`Compiler configuration: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`);
      return messages;
    },
  };
}

function within(root: string, path: string): boolean { return path === root || path.startsWith(`${root}${sep}`); }
function portable(path: string): string { return path.split(sep).join("/"); }
function canonicalPath(path: string): string { try { return realpathSync(path); } catch { return resolve(path); } }
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }

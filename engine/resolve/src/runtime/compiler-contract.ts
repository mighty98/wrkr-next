import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { EcmaImportDiagnostic } from "./ecma-import-diagnostics.js";
import type { TrpcContractQuery, TrpcContractWitness, TrpcContractDeclaration, TrpcContractSource } from "./trpc-contract.js";

/** The contract algorithm consumes semantic facts, never a compiler's numeric
 * flags, AST layout or remote handles. Each backend retains its own native
 * objects. This keeps provenance/admission rules identical across compilers. */
export interface ContractCompiler<T, S> {
  version: string;
  optionsSha256: string;
  programSha256: string;
  select(query: TrpcContractQuery): { type?: T; callSite?: NonNullable<TrpcContractWitness["callSite"]>; gap?: string };
  info(type: T): { unsafe: boolean; nullish: boolean; union?: readonly T[]; intersection?: readonly T[]; alias?: S; aliasArguments: readonly T[]; literal?: string };
  name(symbol: S): string;
  declarations(symbol: S): CompilerDeclaration[];
  property(type: T, key: string): { symbol: S; type: T } | undefined;
  properties(type: T): readonly S[];
  indexes(type: T): Array<{ unknown: boolean }>;
  exports(path: string): readonly S[];
  symbolType(symbol: S): T | undefined;
  resolveAlias(symbol: S): S;
  importDiagnostics(): EcmaImportDiagnostic[];
  diagnostics(paths: readonly string[]): string[];
}

export interface CompilerDeclaration extends TrpcContractDeclaration {
  absolutePath: string;
  symbol: string | null;
  declarationFile: boolean;
  ancestorTypeAliases: string[];
}

export function projectContractClient<T, S>(compiler: ContractCompiler<T, S>, type: T, route: readonly string[]): { type: T; nullable: boolean; intersectionMembers: number; record?: T; brand?: S } | null {
  let current = type, nullable = false;
  const union = compiler.info(current).union;
  if (union) {
    const members = union.filter(member => !compiler.info(member).nullish);
    if (members.length !== 1) return null;
    nullable = members.length !== union.length; current = members[0]!;
  }
  const alias = (value: T, name: string, arity: number) => {
    const info = compiler.info(value);
    return info.alias !== undefined && compiler.name(info.alias) === name && info.aliasArguments.length === arity;
  };
  if (alias(current, "TRPCClient", 1)) return { type: current, nullable, intersectionMembers: 1 };
  const intersection = compiler.info(current).intersection;
  if (!intersection) return null;
  const clients = intersection.filter(value => alias(value, "TRPCClient", 1) || alias(value, "DecoratedProcedureRecord", 2));
  if (clients.length !== 1) return null;
  for (const member of intersection.filter(value => value !== clients[0])) {
    if (compiler.info(member).unsafe || compiler.property(member, route[0]!) || compiler.indexes(member).some(index => !index.unknown)) return null;
  }
  const client = clients[0]!;
  if (alias(client, "DecoratedProcedureRecord", 2)) {
    const brands = intersection.filter(value => value !== client).flatMap(value => [...compiler.properties(value)]).filter(symbol => compiler.declarations(symbol).some(declaration => declaration.ancestorTypeAliases.includes("TRPCClient")));
    if (brands.length !== 1) return null;
    return { type: client, nullable, intersectionMembers: intersection.length, record: compiler.info(client).aliasArguments[1]!, brand: brands[0]! };
  }
  return { type: client, nullable, intersectionMembers: intersection.length };
}

export function traceCompilerContract<T, S>(compiler: ContractCompiler<T, S>, workspace: string, sourcePaths: ReadonlySet<string>, vendorDirectory: string, query: TrpcContractQuery, clientVendorDirectory?: string, onProgress?: (phase: string) => void): TrpcContractWitness {
  const root = realpathSync(workspace), vendorRoot = realpathSync(vendorDirectory);
  const manifest = readFileSync(join(vendorRoot, "package.json"), "utf8"), descriptor = JSON.parse(manifest) as { name?: unknown; version?: unknown };
  if (descriptor.name !== "@trpc/server" || typeof descriptor.version !== "string") throw new Error("tRPC contract analysis requires the installed server package identity.");
  if (!query.route.length || query.route.some(segment => !segment || segment.includes("."))) throw new Error("A contract query requires nonempty, unjoined route segments.");
  if (query.entryKind === "call-site" ? !query.sourceSymbol || query.exportName !== undefined : !query.exportName || query.sourceSymbol !== undefined || query.callLine !== undefined) throw new Error("Supply sourceSymbol and optional callLine for a call-site, or exportName for an exported contract entry, not both.");
  const source = resolve(root, query.sourcePath);
  if (!within(root, source) || !sourcePaths.has(portable(relative(root, source)))) throw new Error("Contract entry is outside the committed source inventory.");
  const result: TrpcContractWitness = {
    adapter: "trpc-type-contract@1", query: { ...query, route: [...query.route] }, status: "incomplete", typeStatus: "incomplete", assurance: "type-contract-only", deploymentAuthority: null,
    compilerVersion: compiler.version, compilerOptionsSha256: compiler.optionsSha256, programSha256: compiler.programSha256,
    vendor: { name: "@trpc/server", version: descriptor.version, manifestSha256: hash(manifest) }, mounts: [], targets: [], operation: null, gaps: [],
  };
  let typeGap = false;
  const gap = (reason: string, kind: "type" | "source" = "type") => { if (kind === "type") typeGap = true; if (!result.gaps.includes(reason)) result.gaps.push(reason); };
  if (descriptor.version !== "11.18.0") { gap(`tRPC ${descriptor.version} has not passed this adapter's contract conformance.`); return result; }
  onProgress?.("contract:entry-type");
  const selected = compiler.select(query);
  onProgress?.("contract:input-diagnostics");
  const inputGaps = compiler.importDiagnostics();
  if (inputGaps.length) {
    result.inputGaps = inputGaps;
    for (const item of inputGaps) gap(`Unresolved compiler import '${item.specifier}' in ${item.path}:${item.line}. Verify dependency inputs and build outputs before diagnosing downstream type errors.`);
  }
  if (selected.type === undefined) { gap(selected.gap ?? "The requested entry has no compiler type."); return result; }
  let current: T = selected.type;
  if (selected.callSite) result.callSite = selected.callSite;
  let projectedRecord: T | undefined;
  if (query.entryKind && query.entryKind !== "router") {
    if (!clientVendorDirectory) { gap("The installed tRPC client package identity is required for typed-client inspection."); return result; }
    const clientRoot = realpathSync(clientVendorDirectory), clientManifest = readFileSync(join(clientRoot, "package.json"), "utf8"), clientDescriptor = JSON.parse(clientManifest) as { name?: unknown; version?: unknown };
    if (clientDescriptor.name !== "@trpc/client" || clientDescriptor.version !== "11.18.0") { gap("The installed tRPC client release has not passed this adapter's contract conformance."); return result; }
    result.clientVendor = { name: "@trpc/client", version: clientDescriptor.version, manifestSha256: hash(clientManifest) };
    const projection = projectContractClient(compiler, current, query.route), alias = projection ? compiler.info(projection.type).alias : undefined;
    if (!projection || alias === undefined || !compiler.declarations(alias).length
      || projection.brand !== undefined && compiler.declarations(projection.brand).some(declaration => !within(clientRoot, declaration.absolutePath))
      || compiler.declarations(alias).some(declaration => !within(clientRoot, declaration.absolutePath))) {
      gap("The selected value is not one compiler-retained TRPCClient contract declared by the installed package."); return result;
    }
    result.clientProjection = { nullable: projection.nullable, intersectionMembers: projection.intersectionMembers, assurance: "possible-dispatch-only" };
    projectedRecord = projection.record;
    if (projectedRecord === undefined) current = compiler.info(projection.type).aliasArguments[0]!;
  }
  const property = (type: T, key: string): { symbol: S; type: T } | undefined => {
    if (compiler.info(type).unsafe) { gap(`Contract selection '${key}' reaches an unresolved or impossible type.`); return undefined; }
    const member = compiler.property(type, key);
    if (!member) gap(`Contract selection '${key}' has no statically declared property.`);
    return member;
  };
  if (projectedRecord !== undefined) current = projectedRecord;
  else {
    const definition = property(current, "_def"); if (!definition) return result;
    const declarations = compiler.declarations(definition.symbol);
    if (!declarations.length || declarations.some(declaration => !within(vendorRoot, declaration.absolutePath))) { gap("The router metadata is not declared by the installed tRPC package."); return result; }
    const record = property(definition.type, "record"); if (!record) return result;
    current = record.type;
  }
  const sources = (symbol: S, emitted: TrpcContractDeclaration[]): TrpcContractSource[] => {
    const found = new Map<string, TrpcContractSource>();
    for (const declaration of compiler.declarations(symbol)) {
      const { path, startLine, endLine, startOffset, endOffset, sha256 } = declaration;
      if (within(root, declaration.absolutePath) && declaration.declarationFile) emitted.push({ path, startLine, endLine, startOffset, endOffset, sha256 });
      if (!sourcePaths.has(path) || !within(root, declaration.absolutePath) || declaration.declarationFile) { gap("A selected route is declared outside the owned implementation source; build/source mapping is required.", "source"); continue; }
      found.set(`${path}:${startLine}:${endLine}`, { path, symbol: declaration.symbol, startLine, endLine, sha256 });
    }
    return [...found.values()].sort((a, b) => a.path.localeCompare(b.path) || a.startLine - b.startLine);
  };
  for (const segment of query.route) {
    onProgress?.(`contract:route:${segment}`);
    const member = property(current, segment); if (!member) return result;
    const emittedDeclarations: TrpcContractDeclaration[] = [], declarations = sources(member.symbol, emittedDeclarations);
    result.mounts.push({ segment, declarations, ...(emittedDeclarations.length ? { emittedDeclarations } : {}) });
    if (!declarations.length) gap(`Route segment '${segment}' lacks an owned source declaration.`, "source");
    if (declarations.length > 1) gap(`Route segment '${segment}' has multiple source declarations; runtime disambiguation is required.`, "source");
    current = member.type;
  }
  result.targets = result.mounts.at(-1)?.declarations ?? [];
  const procedure = property(current, "_def"), operation = procedure && property(procedure.type, "type");
  if (operation) result.operation = compiler.info(operation.type).literal ?? null;
  if (!result.operation || !["query", "mutation", "subscription"].includes(result.operation)) gap("The selected route is not one concrete tRPC procedure kind.");
  if (query.operation && query.operation !== result.operation) gap(`The requested ${query.operation} does not match the declared ${result.operation ?? "unknown"} procedure.`);
  if (result.callSite && result.callSite.operation !== result.operation) gap(`The call-site ${result.callSite.operation} does not match the declared ${result.operation ?? "unknown"} procedure.`);
  const selectedFiles = [...new Set([source, ...result.mounts.flatMap(mount => mount.declarations.map(item => resolve(root, item.path)))])];
  for (const diagnostic of compiler.diagnostics(selectedFiles)) gap(diagnostic);
  if (!result.gaps.length && result.targets.length === 1) result.status = "resolved-source";
  if (!typeGap) result.typeStatus = "resolved-type";
  return result;
}

function within(root: string, path: string): boolean { return path === root || path.startsWith(`${root}${sep}`); }
function portable(path: string): string { return path.split(sep).join("/"); }
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }

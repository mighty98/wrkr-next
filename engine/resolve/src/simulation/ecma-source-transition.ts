import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import ts from "typescript";
import { buildEcmaBehaviorGraph, type EcmaBehaviorSource } from "../runtime/ecma-behavior.js";
import { behaviorGraphDigest, type BehaviorGraph, type ImpactSeed } from "../runtime/behavior-graph.js";
import { BEHAVIOR_OBSERVABLE_ADAPTER_ID } from "../runtime/behavior-observable.js";

export interface EcmaSourceTransitionReceipt {
  schemaVersion: 1;
  issuer: "resolve-ecma-source-transition@1";
  patchSha256: string;
  files: Array<{ path: string; baseSha256: string | null; fixedSha256: string | null; mode: "symbol-delta" | "module-context"; changedSymbols: string[] }>;
  base: { sourceKey: string; graphSha256: string; symbolIds: string[] };
  fixed: { sourceKey: string; graphSha256: string; symbolIds: string[] };
  hmacSha256: string;
}

/** Exact source-to-source change footprint, not caller-selected roots. A
 * callable body edit seeds that callable; changed imports/exports/module
 * context conservatively seed every callable in the file. The analyzer still
 * propagates every permitted dimension from those seeds. Purity, global source
 * closure and semantic proof remain separate authorities. */
export function deriveEcmaSourceTransition(input: {
  base: { sourceKey: string; sources: EcmaBehaviorSource[] };
  fixed: { sourceKey: string; sources: EcmaBehaviorSource[] };
  changedPaths: string[]; patchSha256: string; key: Uint8Array;
}): { baseGraph: BehaviorGraph; fixedGraph: BehaviorGraph; receipt: EcmaSourceTransitionReceipt } {
  if (!hex(input.patchSha256) || !input.changedPaths.length) throw new Error("Source transition needs an exact nonempty patch footprint.");
  const base = inventory(input.base.sources), fixed = inventory(input.fixed.sources);
  const paths = [...new Set(input.changedPaths)].sort();
  const actual = [...new Set([...base.keys(), ...fixed.keys()])].filter(path => base.get(path)?.body !== fixed.get(path)?.body).sort();
  if (canonical(paths) !== canonical(actual)) throw new Error("Source transition must account for every changed source path, including additions and removals.");
  const files: EcmaSourceTransitionReceipt["files"] = [];
  for (const path of paths) {
    const old = base.get(path), next = fixed.get(path);
    const before = old ? declarationFootprint(old) : null, after = next ? declarationFootprint(next) : null;
    const mode = !before || !after || canonical(before.context) !== canonical(after.context) ? "module-context" as const : "symbol-delta" as const;
    const names = [...new Set([...(before?.symbols.keys() ?? []), ...(after?.symbols.keys() ?? [])])].sort();
    files.push({ path, baseSha256: old ? sha(old.body) : null, fixedSha256: next ? sha(next.body) : null, mode,
      changedSymbols: mode === "module-context" ? names : names.filter(name => before?.symbols.get(name) !== after?.symbols.get(name)) });
  }
  const baseGraph = buildEcmaBehaviorGraph(input.base), fixedGraph = buildEcmaBehaviorGraph(input.fixed);
  const coordinate = (graph: BehaviorGraph) => {
    const selected = new Set<string>();
    for (const file of files) for (const symbol of file.changedSymbols) {
      const matches = graph.entities.filter(item => item.kind === "symbol" && item.name === symbol && item.evidence.some(evidence => evidence.path === file.path));
      if (matches.length > 1) throw new Error(`Source transition has ambiguous callable '${file.path}#${symbol}'.`);
      for (const match of matches) selected.add(match.id);
    }
    return { sourceKey: graph.sourceKey, graphSha256: behaviorGraphDigest(graph), symbolIds: [...selected].sort() };
  };
  const unsigned = { schemaVersion: 1 as const, issuer: "resolve-ecma-source-transition@1" as const, patchSha256: input.patchSha256, files, base: coordinate(baseGraph), fixed: coordinate(fixedGraph) };
  if (!unsigned.base.symbolIds.length || !unsigned.fixed.symbolIds.length) throw new Error("Source transition has no represented changed callable on one side; use a module/context proof instead of inventing a symbol seed.");
  return { baseGraph, fixedGraph, receipt: { ...unsigned, hmacSha256: sign(unsigned, input.key) } };
}

export function sourceTransitionSeeds(graph: BehaviorGraph, phase: "base" | "fixed", receipt: EcmaSourceTransitionReceipt, key: Uint8Array): ImpactSeed[] {
  const { hmacSha256, ...unsigned } = receipt;
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-ecma-source-transition@1" || !hex(hmacSha256)
    || !timingSafeEqual(Buffer.from(hmacSha256, "hex"), Buffer.from(sign(unsigned, key), "hex"))) throw new Error("Source transition seed authority failed host authentication.");
  const raw: BehaviorGraph = { ...graph,
    entities: graph.entities.filter(item => item.kind !== "observable"),
    rules: graph.rules.filter(rule => !rule.evidence.some(item => item.analyzerId === BEHAVIOR_OBSERVABLE_ADAPTER_ID)),
  };
  const coordinate = receipt[phase];
  if (coordinate.sourceKey !== graph.sourceKey || coordinate.graphSha256 !== behaviorGraphDigest(raw)
    || !coordinate.symbolIds.length || new Set(coordinate.symbolIds).size !== coordinate.symbolIds.length
    || coordinate.symbolIds.some(id => !raw.entities.some(entity => entity.kind === "symbol" && entity.id === id))) throw new Error("Source transition seeds belong to another exact graph or phase.");
  return coordinate.symbolIds.map(ownerSymbolId => ({ source: { kind: "logic", ownerSymbolId }, dimensions: ["value", "shape", "presence", "cardinality", "identity", "error"], selectors: ["*"] }));
}

function inventory(sources: EcmaBehaviorSource[]): Map<string, EcmaBehaviorSource> {
  const result = new Map<string, EcmaBehaviorSource>();
  for (const source of sources) {
    if (!source.path || source.path.startsWith("/") || source.path.includes("\\") || source.path.split("/").some(part => !part || part === "." || part === "..") || result.has(source.path)) throw new Error("Source transition requires unique exact relative source paths.");
    result.set(source.path, source);
  }
  return result;
}

function declarationFootprint(input: EcmaBehaviorSource): { symbols: Map<string, string>; context: string[] } {
  const source = ts.createSourceFile(input.path, input.body, ts.ScriptTarget.Latest, true, /\.[cm]?js$/u.test(input.path) ? ts.ScriptKind.JS : ts.ScriptKind.TS);
  if ((source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics?.length) throw new Error(`Source transition cannot parse '${input.path}'.`);
  const symbols = new Map<string, string>(), context: string[] = [];
  const add = (name: string, body: string) => { if (symbols.has(name)) throw new Error(`Source transition has duplicate declaration '${name}'.`); symbols.set(name, body); };
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) add(statement.name.text, statement.getText(source));
    else if (ts.isVariableStatement(statement) && statement.declarationList.declarations.every(item => ts.isIdentifier(item.name) && item.initializer && (ts.isArrowFunction(item.initializer) || ts.isFunctionExpression(item.initializer)))) {
      const modifiers = ts.getModifiers(statement)?.map(item => item.getText(source)) ?? [];
      for (const item of statement.declarationList.declarations) add((item.name as ts.Identifier).text, canonical({ modifiers, flags: statement.declarationList.flags, declaration: item.getText(source) }));
    } else context.push(statement.getText(source));
  }
  return { symbols, context };
}
function hex(value: string): boolean { return /^[a-f0-9]{64}$/u.test(value); }
function sha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function sign(value: object, key: Uint8Array): string { if (key.byteLength < 32) throw new Error("Source transition requires a host proof key."); return createHmac("sha256", key).update("resolve:ecma-source-transition:v1\0").update(canonical(value)).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { return Array.isArray(value) ? value.map(stable) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])) : value; }

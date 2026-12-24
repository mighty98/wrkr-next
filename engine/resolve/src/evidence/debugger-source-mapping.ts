import { createHash } from "node:crypto";
import { SourceMap } from "node:module";
import ts from "typescript";
import type { NodeDebuggerObservation, DebuggerReturnObservation } from "../runtime/node-debugger-observer.js";
import { enclosingEcmaSymbol } from "../runtime/topology-packs.js";
import { debuggerCallSiteInventory } from "./debugger-call-site-inventory.js";

export interface DebuggerSourceInput {
  path: string;
  source: string;
  emitted: string;
  sourceMap?: ConstructorParameters<typeof SourceMap>[0];
}
export interface MappedDebuggerReturn {
  observationIndex: number;
  path: string;
  sourceSha256: string;
  emittedSha256: string;
  symbol: string;
  /** Distinguishes callbacks sharing one graph property; never match only symbol. */
  callable: { syntaxPath: number[]; startOffset: number; endOffset: number; startLine: number; startColumn: number; endLine: number };
  value: DebuggerReturnObservation["value"];
}

export interface MappedDebuggerCallable extends Omit<MappedDebuggerReturn, "observationIndex" | "value"> {
  scriptIndex: number;
  functionIndex: number;
  count: number;
}

/** Derive ownership from all frozen source callables, not only executed ones. */
export function sourceCallableOwner(input: DebuggerSourceInput, symbol: string): MappedDebuggerReturn["callable"] | undefined {
  const source=ts.createSourceFile(input.path,input.source,ts.ScriptTarget.Latest,true);
  const nodes=callables(source).filter(node=>enclosingEcmaSymbol(node)===symbol);
  const roots=nodes.filter(node=>nodes.every(other=>start(node,source)<=start(other,source)&&node.end>=other.end));
  return roots.length===1?describeCallable(roots[0]!,source):undefined;
}

/** No sibling or duplicate range is an unambiguous enclosing callable. */
export function enclosingMappedCallable(entries: readonly MappedDebuggerCallable[]): MappedDebuggerCallable | undefined {
  const roots = entries.filter(entry => entries.every(other => entry.path === other.path && entry.symbol === other.symbol
    && entry.sourceSha256 === other.sourceSha256 && entry.emittedSha256 === other.emittedSha256
    && entry.callable.startOffset <= other.callable.startOffset && entry.callable.endOffset >= other.callable.endOffset));
  return roots.length === 1 ? roots[0] : undefined;
}

/** A containing VM block count is not a call count: argument evaluation can
 * throw before dispatch. Zero can exclude this call site in this observation;
 * positive only establishes that its containing region ran. */
export function mapDebuggerCallRegions(observation: NodeDebuggerObservation, inputs: readonly DebuggerSourceInput[]) {
  const sites: Array<{ path: string; sourceSha256: string; startOffset: number; endOffset: number;
    generatedStartOffset: number; generatedEndOffset: number; regionCount: number; scriptIndex: number; functionIndex: number }> = [];
  const gaps: Array<{ path: string; generatedStartOffset: number; reason: string }> = [];
  for (const [scriptIndex, script] of observation.scripts.entries()) {
    const input = inputs.find(input => input.path === script.path);
    if (!input) { gaps.push({ path: script.path, generatedStartOffset: 0, reason: "Missing exact source/transform input for region translation." }); continue; }
    const generated = ts.createSourceFile(input.path + ".js", input.emitted, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const original = ts.createSourceFile(input.path, input.source, ts.ScriptTarget.Latest, true);
    const sourceSha256 = hash(input.source), sourceMap = input.sourceMap ? new SourceMap(input.sourceMap) : null;
    const validatedFunctions = new Set<number>();
    const originalCalls = new Map<number, ts.CallExpression>();
    const index = (node: ts.Node) => { if (ts.isCallExpression(node)) originalCalls.set(node.getStart(original), node); ts.forEachChild(node, index); };
    index(original);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const begin = node.getStart(generated);
        let owner: ts.Node | undefined = node.parent;
        while (owner && !ts.isFunctionDeclaration(owner) && !ts.isFunctionExpression(owner) && !ts.isArrowFunction(owner) && !ts.isMethodDeclaration(owner) && !ts.isGetAccessorDeclaration(owner) && !ts.isSetAccessorDeclaration(owner)) owner = owner.parent;
        const functionIndex = owner ? script.functions.findIndex(fn => fn.ranges[0]?.startOffset === start(owner!, generated) && fn.ranges[0]?.endOffset === owner!.end) : -1;
        const fn = script.functions[functionIndex];
        if (fn?.isBlockCoverage && fn.ranges[0] && fn.ranges[0].count > 0) try {
          // Reuse the strict frozen-byte and exact callable/map identity check.
          if (!validatedFunctions.has(functionIndex)) { mapCallable(input, script, fn.ranges[0]); validatedFunctions.add(functionIndex); }
          let sourceOffset = begin;
          if (sourceMap) {
            const position = generated.getLineAndCharacterOfPosition(begin);
            const mapped = sourceMap.findEntry(position.line, position.character);
            if (!("originalLine" in mapped) || !("originalColumn" in mapped) || mapped.generatedLine !== position.line || mapped.generatedColumn !== position.character) throw new Error("Call start has no exact original-source segment.");
            sourceOffset = offset(original, { lineNumber: mapped.originalLine, columnNumber: mapped.originalColumn });
          }
          const sourceCall = originalCalls.get(sourceOffset);
          if (!sourceCall) throw new Error("Mapped location is not an exact original call expression.");
          if (!sameCallCoordinateTarget(input,node,sourceCall,generated,original)) throw new Error("Compiler mapping does not preserve the exact call target syntax.");
          const containing = fn.ranges.filter(range => range.startOffset <= begin && range.endOffset >= node.end)
            .sort((left, right) => (left.endOffset - left.startOffset) - (right.endOffset - right.startOffset));
          const region = containing[0];
          if (!region || !Number.isSafeInteger(region.count) || region.count < 0
            || containing.some(other => other !== region && other.startOffset === region.startOffset && other.endOffset === region.endOffset && other.count !== region.count)) throw new Error("Call lacks an unambiguous enclosing VM coverage region.");
          sites.push({ path: input.path, sourceSha256, startOffset: sourceCall.getStart(original), endOffset: sourceCall.end,
            generatedStartOffset: begin, generatedEndOffset: node.end, regionCount: region.count, scriptIndex, functionIndex });
        } catch (error) { gaps.push({ path: script.path, generatedStartOffset: begin, reason: error instanceof Error ? error.message : String(error) }); }
      }
      ts.forEachChild(node, visit);
    };
    visit(generated);
  }
  return { claim: "enclosing-call-region-counts" as const, certifies: false as const, sites, gaps };
}

function staticCallTarget(node: ts.Expression): string[] | null {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) return staticCallTarget(node.expression);
  if (ts.isIdentifier(node)) return [node.text];
  if (node.kind === ts.SyntaxKind.ThisKeyword) return ["this"];
  if (ts.isPropertyAccessExpression(node)) { const parent = staticCallTarget(node.expression); return parent ? [...parent, node.name.text] : null; }
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) { const parent = staticCallTarget(node.expression); return parent ? [...parent, node.argumentExpression.text] : null; }
  return null;
}

function sameCallCoordinateTarget(input: DebuggerSourceInput, generatedCall: ts.CallExpression | ts.NewExpression,
  originalCall: ts.CallExpression | ts.NewExpression, generated: ts.SourceFile, original: ts.SourceFile): boolean {
  if (generatedCall.kind !== originalCall.kind) return false;
  const target = staticCallTarget(generatedCall.expression), sourceTarget = staticCallTarget(originalCall.expression);
  if (target && sourceTarget) return JSON.stringify(target) === JSON.stringify(sourceTarget);
  // A formatter/minifier can preserve an entire computed receiver expression
  // while changing whitespace and source offsets. Compare its parsed syntax,
  // not merely the method name. The caller still requires an exact source-map
  // anchor and entered owner. This identifies syntax, never runtime dispatch.
  // Parentheses, operators, literals, identifiers and nested calls must survive;
  // rewritten receivers remain unresolved rather than being guessed equivalent.
  const printer=ts.createPrinter({removeComments:true});
  return generatedCall.expression.kind===originalCall.expression.kind
    && printer.printNode(ts.EmitHint.Expression,generatedCall.expression,generated)
      ===printer.printNode(ts.EmitHint.Expression,originalCall.expression,original);
}

/** Exact breakpoint-to-source translation. A hit is not dispatch, completion,
 * a database commit, or a physical-resource identity. Never use nearest sites. */
function mapDebuggerCallLocation(observation: NodeDebuggerObservation, inputs: readonly DebuggerSourceInput[],
  item: { path: string; sourceSha256: string; location: { lineNumber: number; columnNumber: number } }) {
      if (observation.callObservation?.claim !== "call-site-breakpoint-hits-not-dispatch-attribution"
        || !observation.callObservation.scopePaths.includes(item.path)) throw new Error("Invalid call observation scope or sequence.");
      const candidates = inputs.filter(input => input.path === item.path);
      if (candidates.length !== 1) throw new Error("No unique frozen source/transform input.");
      const input = candidates[0]!;
      if (item.sourceSha256 !== hash(input.emitted)) throw new Error("Call frame does not match frozen emitted bytes.");
      const generated = ts.createSourceFile(input.path + ".js", input.emitted, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      const point = offset(generated, item.location);
      const callsAt = (source: ts.SourceFile, position: number, anchor: "call-start" | "method-name") => {
        const result: Array<ts.CallExpression | ts.NewExpression> = [];
        const visit = (node: ts.Node) => {
          if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
            const anchorOffset = anchor === "call-start" ? node.getStart(source)
              : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.getStart(source) : null;
            if (anchorOffset === position) result.push(node);
          }
          ts.forEachChild(node, visit);
        };
        visit(source); return result;
      };
      // V8 can stop on the method name in obj.method(...), not obj. Both
      // positions are exact syntax anchors. Never accept an arbitrary point
      // inside a call or choose the nearest containing call.
      const starts = callsAt(generated, point, "call-start");
      const methods = callsAt(generated, point, "method-name");
      if (starts.length + methods.length !== 1) throw new Error("Call breakpoint does not identify one exact emitted call anchor.");
      const anchor = starts.length ? "call-start" : "method-name";
      const calls = starts.length ? starts : methods;
      const scripts = observation.scripts.filter(script => script.path === item.path);
      if (scripts.length !== 1) throw new Error("Call frame has no unique observed script.");
      const script = scripts[0]!;
      const owners = callables(generated).filter(node => start(node, generated) <= point && node.end >= calls[0]!.end)
        .sort((a, b) => (a.end - start(a, generated)) - (b.end - start(b, generated)));
      const owner = owners[0];
      const ranges = script.functions.map(fn => fn.ranges[0]).filter(range => owner && range && range.count > 0
        && range.startOffset === start(owner, generated) && range.endOffset === owner.end);
      if (ranges.length !== 1) throw new Error("Call has no unique entered owning callable.");
      mapCallable(input, script, ranges[0]!);
      const original = ts.createSourceFile(input.path, input.source, ts.ScriptTarget.Latest, true);
      let originalPoint = point;
      if (input.sourceMap) {
        const entry = new SourceMap(input.sourceMap).findEntry(item.location.lineNumber, item.location.columnNumber);
        if (!("originalLine" in entry) || !("originalColumn" in entry)
          || entry.generatedLine !== item.location.lineNumber || entry.generatedColumn !== item.location.columnNumber) throw new Error("Call start has no exact original-source mapping.");
        originalPoint = offset(original, {lineNumber: entry.originalLine, columnNumber: entry.originalColumn});
      }
      const originals = callsAt(original, originalPoint, anchor);
      if (originals.length !== 1 || !sameCallCoordinateTarget(input,calls[0]!,originals[0]!,generated,original)) throw new Error("Call mapping does not preserve one exact target syntax and operation.");
      return { path: input.path, sourceSha256: hash(input.source),
        operation: ts.isNewExpression(calls[0]!) ? "construct" as const : "call" as const,
        startOffset: originals[0]!.getStart(original), endOffset: originals[0]!.end,
        generatedStartOffset: calls[0]!.getStart(generated), generatedEndOffset: calls[0]!.end };
}

export function mapDebuggerCallHits(observation: NodeDebuggerObservation, inputs: readonly DebuggerSourceInput[]) {
  const mapped: Array<ReturnType<typeof mapDebuggerCallLocation> & { observationIndex: number; sequence: number }> = [];
  const gaps: Array<{ observationIndex: number; reason: string }> = [];
  for (const [observationIndex, item] of (observation.callObservation?.records ?? []).entries()) {
    try {
      if (item.sequence !== observationIndex) throw new Error("Invalid call observation scope or sequence.");
      mapped.push({ observationIndex, sequence: item.sequence, ...mapDebuggerCallLocation(observation, inputs, item) });
    } catch (error) { gaps.push({ observationIndex, reason: error instanceof Error ? error.message : String(error) }); }
  }
  return { claim: "source-mapped-call-site-hits-not-dispatch-attribution" as const, certifies: false as const, mapped, gaps };
}

/** Translate monitored sites separately from hits. No fabricated event is
 * introduced for an unhit site. Unknown/unentered owning functions stay gaps;
 * this does not prove call completion, dispatch, or whole-program non-effect. */
export function mapDebuggerInstalledCallSites(observation: NodeDebuggerObservation, inputs: readonly DebuggerSourceInput[]) {
  const inventory = debuggerCallSiteInventory(observation);
  const mapped: Array<ReturnType<typeof mapDebuggerCallLocation> & { siteIndex: number; hitSequences: number[] }> = [];
  const gaps: Array<{ siteIndex: number | null; reason: string }> = inventory.gaps.map(reason => ({siteIndex: null, reason}));
  for (const [siteIndex, site] of inventory.sites.entries()) {
    try { mapped.push({siteIndex, hitSequences: [...site.hitSequences], ...mapDebuggerCallLocation(observation, inputs, site)}); }
    catch (error) { gaps.push({siteIndex, reason: error instanceof Error ? error.message : String(error)}); }
  }
  return { claim: "source-mapped-installed-call-sites-not-dispatch-attribution" as const, certifies: false as const, mapped, gaps };
}

/** Translate actual entered VM ranges, never merely a containing source file.
 * Every positive unmappable range stays an explicit gap. Unentered or omitted
 * V8 functions are not a whole-program non-effect proof. */
export function mapDebuggerCallables(observation: NodeDebuggerObservation, inputs: readonly DebuggerSourceInput[]): {
  mapped: MappedDebuggerCallable[]; gaps: Array<{ scriptIndex: number; functionIndex: number; reason: string }>;
} {
  const mapped: MappedDebuggerCallable[] = [], gaps: Array<{ scriptIndex: number; functionIndex: number; reason: string }> = [];
  for (const [scriptIndex, script] of observation.scripts.entries()) for (const [functionIndex, fn] of script.functions.entries()) {
    const range = fn.ranges[0];
    if (!range || range.count === 0) continue;
    try {
      const candidates = inputs.filter(input => input.path === script.path);
      if (candidates.length !== 1) throw new Error("No unique frozen source/transform input.");
      if (!Number.isSafeInteger(range.count) || range.count < 1) throw new Error("Invalid observed invocation count.");
      mapped.push({ scriptIndex, functionIndex, count: range.count, ...mapCallable(candidates[0]!, script, range) });
    } catch (error) { gaps.push({ scriptIndex, functionIndex, reason: error instanceof Error ? error.message : String(error) }); }
  }
  return { mapped, gaps };
}

/** Coordinate translation only, not authority or correctness. The caller must
 * authenticate the debugger observation and frozen compiler/source bundle.
 * A containing file, nearest symbol or guessed callback is never a match. */
/** Stable selectors are available only for a single observed return per symbol.
 * Repeated invocations need a sequence contract; never select a favorable value. */
export function uniqueSourceReturnTargets(returns: {mapped: MappedDebuggerReturn[]; gaps: unknown[]}, exactCallable = false): Record<string, MappedDebuggerReturn> {
  if (returns.gaps.length) return {};
  const groups = new Map<string, MappedDebuggerReturn[]>();
  for (const entry of returns.mapped) {
    const key = JSON.stringify(exactCallable ? [entry.path, entry.symbol, entry.callable.syntaxPath] : [entry.path, entry.symbol]);
    const group = groups.get(key) ?? [];
    group.push(entry);
    groups.set(key, group);
  }
  return Object.fromEntries([...groups].filter(([, entries]) => entries.length === 1).map(([key, entries]) => [key, entries[0]!]));
}

export function mapDebuggerReturns(observation: NodeDebuggerObservation, inputs: readonly DebuggerSourceInput[]): {
  mapped: MappedDebuggerReturn[]; gaps: Array<{ observationIndex: number; reason: string }>;
} {
  const mapped: MappedDebuggerReturn[] = [], gaps: Array<{ observationIndex: number; reason: string }> = [];
  for (const [observationIndex, item] of (observation.returnObservation?.records ?? []).entries()) {
    try {
      const candidates = inputs.filter(input => input.path === item.path);
      if (candidates.length !== 1) throw new Error("No unique frozen source/transform input.");
      const input = candidates[0]!, emittedSha256 = hash(input.emitted);
      const script = observation.scripts.find(script => script.path === item.path && script.sha256 === emittedSha256);
      if (!script || script.sourceLength !== input.emitted.length || item.sourceSha256 !== emittedSha256 || !item.functionLocation) throw new Error("Return frame does not match the observed emitted source.");
      const generated = ts.createSourceFile(item.path + ".js", input.emitted, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      const functionOffset = offset(generated, item.functionLocation), returnOffset = offset(generated, item.location);
      const runtime = script.functions.filter(fn => {
        const range = fn.ranges[0];
        return range && range.count > 0 && range.startOffset <= functionOffset && range.endOffset > functionOffset
          // V8 uses the exclusive end offset as a return break position for
          // expression-bodied arrows; the function location still lies inside.
          && range.startOffset <= returnOffset && range.endOffset >= returnOffset;
      }).sort((a, b) => (a.ranges[0]!.endOffset - a.ranges[0]!.startOffset) - (b.ranges[0]!.endOffset - b.ranges[0]!.startOffset));
      const range = runtime[0]?.ranges[0];
      if (!range || runtime.filter(fn => fn.ranges[0]!.startOffset === range.startOffset && fn.ranges[0]!.endOffset === range.endOffset).length !== 1) throw new Error("No unique entered runtime callable for the return frame.");
      mapped.push({ observationIndex, ...mapCallable(input, script, range), value: item.value });
    } catch (error) { gaps.push({ observationIndex, reason: error instanceof Error ? error.message : String(error) }); }
  }
  return { mapped, gaps };
}

function mapCallable(input: DebuggerSourceInput, script: NodeDebuggerObservation["scripts"][number], range: { startOffset: number; endOffset: number }): Omit<MappedDebuggerReturn, "observationIndex" | "value"> {
  const emittedSha256 = hash(input.emitted);
  if (script.sha256 !== emittedSha256 || script.sourceLength !== input.emitted.length) throw new Error("VM script does not match its exact emitted bytes.");
  const generated = ts.createSourceFile(input.path + ".js", input.emitted, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const emittedNodes = callables(generated).filter(node => start(node, generated) === range.startOffset && node.end === range.endOffset);
  if (emittedNodes.length !== 1) throw new Error("Runtime range is not one exact emitted callable.");
  const original = ts.createSourceFile(input.path, input.source, ts.ScriptTarget.Latest, true);
  let originalStart = range.startOffset;
  let syntaxAnchor = false;
  if (input.sourceMap) {
    const map = input.sourceMap;
    const sourceRoot = (map as typeof map & { sourceRoot?: unknown }).sourceRoot;
    // A compiler may execute router.mjs while mapping to the separately frozen
    // router.ts. Its basename mapping is valid only without an external root.
    const ownedBasename = (sourceRoot === undefined || sourceRoot === "") && map.sources[0] === input.path.split("/").at(-1);
    if (map.version !== 3 || map.sources.length !== 1 || typeof map.sources[0] !== "string"
      || sourceRoot !== undefined && typeof sourceRoot !== "string"
      || !ownedBasename && new URL(String(sourceRoot ?? "") + map.sources[0], script.url).href !== script.url) throw new Error("Source map is not a single-source owned compiler mapping.");
    let point = generated.getLineAndCharacterOfPosition(range.startOffset);
    let entry = new SourceMap(map).findEntry(point.line, point.character);
    const emittedNode = emittedNodes[0]!;
    if ((!("generatedLine" in entry) || !("generatedColumn" in entry) || entry.generatedLine !== point.line || entry.generatedColumn !== point.character)
      && ts.isFunctionDeclaration(emittedNode) && emittedNode.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      // V8 excludes export/default modifiers from its exact function range.
      // The compiler may anchor the declaration at export instead. This is
      // another exact AST anchor, never a nearest-segment approximation.
      point = generated.getLineAndCharacterOfPosition(emittedNode.getStart(generated));
      entry = new SourceMap(map).findEntry(point.line, point.character);
      syntaxAnchor = true;
    }
    if (!("originalLine" in entry) || !("originalColumn" in entry) || entry.generatedLine !== point.line || entry.generatedColumn !== point.character) throw new Error("Callable start has no exact original-source mapping; nearest segments are not entry evidence.");
    originalStart = offset(original, { lineNumber: entry.originalLine, columnNumber: entry.originalColumn });
  } else if (input.source !== input.emitted) throw new Error("Changed source bytes require a compiler mapping.");
  const originalNodes = callables(original).filter(node => (syntaxAnchor ? node.getStart(original) : start(node, original)) === originalStart && node.kind === emittedNodes[0]!.kind);
  if (originalNodes.length !== 1) throw new Error("Mapping does not identify one exact original callable start.");
  const node = originalNodes[0]!, symbol = enclosingEcmaSymbol(node);
  if (syntaxAnchor) {
    const emittedNode = emittedNodes[0]!;
    if (!ts.isFunctionDeclaration(node) || !ts.isFunctionDeclaration(emittedNode)
      || node.name?.text !== emittedNode.name?.text
      || JSON.stringify(node.modifiers?.map(modifier => modifier.kind)) !== JSON.stringify(emittedNode.modifiers?.map(modifier => modifier.kind))) throw new Error("Export anchor does not preserve callable identity and modifiers.");
  }
  if (!symbol) throw new Error("Original callable has no stable graph symbol.");
  return { path: input.path, sourceSha256: hash(input.source), emittedSha256, symbol,
    callable: describeCallable(node,original) };
}

function describeCallable(node:ts.Node,source:ts.SourceFile):MappedDebuggerReturn["callable"] {
  return {syntaxPath:syntaxPath(node),startOffset:start(node,source),endOffset:node.end,
    startLine:source.getLineAndCharacterOfPosition(node.getStart(source)).line+1,
    startColumn:source.getLineAndCharacterOfPosition(node.getStart(source)).character+1,
    endLine:source.getLineAndCharacterOfPosition(node.end).line+1};
}

function callables(source: ts.SourceFile): ts.Node[] {
  const result: ts.Node[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)
      || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) result.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source); return result;
}
function start(node: ts.Node, source: ts.SourceFile): number {
  return ts.isFunctionDeclaration(node) ? node.modifiers?.find(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)?.getStart(source)
    ?? node.getChildren(source).find(child => child.kind === ts.SyntaxKind.FunctionKeyword)?.getStart(source) ?? -1 : node.getStart(source);
}
function offset(source: ts.SourceFile, location: { lineNumber: number; columnNumber: number }): number {
  const starts = source.getLineStarts(), line = location.lineNumber, column = location.columnNumber;
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(column) || line < 0 || column < 0 || line >= starts.length
    || starts[line]! + column >= (starts[line + 1] ?? source.end + 1)) throw new Error("Source location is outside its exact line extent.");
  return starts[line]! + column;
}
function syntaxPath(node: ts.Node): number[] {
  const result: number[] = [];
  while (node.parent) {
    const children: ts.Node[] = [];
    ts.forEachChild(node.parent, child => { children.push(child); });
    const index = children.indexOf(node);
    if (index < 0) throw new Error("Callable syntax ownership is unavailable.");
    result.unshift(index); node = node.parent;
  }
  return result;
}
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }

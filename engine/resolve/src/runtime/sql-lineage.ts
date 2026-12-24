import { createHash } from "node:crypto";

export interface SqlLineageUnit {
  statementId: string;
  kind: "query" | "dml" | "ddl" | "view-definition" | "routine-definition" | "trigger-definition" | "control" | "unknown";
  rowReads: string[];
  rowWrites: string[];
  schemaReads: string[];
  schemaWrites: string[];
  routineCalls: string[];
  routineDefinitions: string[];
  dynamicReasons: string[];
  gaps: string[];
}

type TokenKind = "word" | "quoted" | "punct" | "dynamic" | "body" | "string";
interface Token { kind: TokenKind; text: string; }

const major = new Set(["select", "values", "insert", "update", "delete", "merge", "copy", "create", "alter", "drop", "truncate", "refresh", "call", "exec", "execute", "perform", "grant", "revoke", "comment", "explain", "begin", "end", "commit", "rollback", "savepoint", "release", "set", "reset", "use", "declare", "assert", "if", "elsif", "else", "return", "raise", "exception", "do"]);
// BigQuery ASSERT is an executable control guard: its predicate may still
// contain nested source reads, but it does not create a new relation target.
const control = new Set(["begin", "end", "commit", "rollback", "savepoint", "release", "set", "reset", "use", "declare", "assert", "if", "elsif", "else", "return", "raise", "exception"]);
const clauseEnd = new Set(["where", "group", "order", "having", "limit", "offset", "qualify", "window", "union", "intersect", "except", "returning", "for", "connect", "start"]);

export function extractSqlLineage(sql: string): SqlLineageUnit[] {
  const lexed = tokenize(sql), statements = splitStatements(lexed.tokens);
  // A tracked migration may intentionally contain only comments. It has no
  // executable SQL topology. Malformed comments and nonempty token streams
  // still remain explicit parser gaps.
  if (!statements.length && (lexed.tokens.length || lexed.gaps.length)) return [emptyUnit(sql, "unknown", [...lexed.gaps, "SQL text contained no parseable statement."])];
  let proceduralDeclareBlock = false;
  return statements.map((tokens) => {
    const first = lower(tokens[0]), declarationItem = proceduralDeclareBlock && first !== "begin";
    if (first === "declare") proceduralDeclareBlock = true;
    const unit = analyzeStatement(tokens, lexed.gaps, new Set(), 0, declarationItem);
    if (first === "begin") proceduralDeclareBlock = false;
    return unit;
  });
}

function analyzeStatement(inputTokens: Token[], inheritedGaps: string[], visibleCtes: ReadonlySet<string> = new Set(), depth = 0, proceduralDeclaration = false): SqlLineageUnit {
  const text = inputTokens.map(({ text }) => text).join(" ");
  if (depth > 64) return emptyUnit(text, "unknown", [...inheritedGaps, "SQL nested query analysis exceeded its supported depth."]);
  const scope = separateCteScope(inputTokens), ctes = new Set(visibleCtes), nestedUnits: SqlLineageUnit[] = [];
  if (scope.recursive) for (const definition of scope.definitions) ctes.add(definition.name);
  for (const definition of scope.definitions) {
    nestedUnits.push(analyzeStatement(definition.tokens, [], ctes, depth + 1));
    ctes.add(definition.name);
  }
  // Analyze nested query blocks in their own lexical scopes. Their effects
  // contribute to this statement, but their CTE aliases cannot hide its tables.
  const nestingGaps: string[] = [];
  const flatten = (input: Token[], nesting: number): Token[] => {
    if (nesting > 64) { nestingGaps.push("SQL parenthesis analysis exceeded its supported depth."); return []; }
    const output: Token[] = [];
    for (let index = 0; index < input.length; index += 1) {
      const token = input[index]!;
      if (token.kind !== "punct" || token.text !== "(") { output.push(token); continue; }
      const end = afterBalanced(input, index);
      if (end < 0) { nestingGaps.push("Unbalanced SQL query parentheses."); output.push(...input.slice(index)); break; }
      const child = input.slice(index + 1, end - 1);
      if (child[0]?.kind === "word" && ["select", "with", "insert", "update", "delete", "merge"].includes(lower(child[0]))) {
        nestedUnits.push(analyzeStatement(child, [], ctes, depth + 1));
        output.push(token, input[end - 1]!);
      }
      else output.push(token, ...flatten(child, nesting + 1), input[end - 1]!);
      index = end - 1;
    }
    return output;
  };
  const tokens = flatten(scope.tokens, 0), main = mainKeyword(tokens), localAssignment = main === "unknown" && (isPlainProceduralAssignment(tokens) || isTriggerRecordAssignment(tokens)), diagnostics = main === "unknown" && isGetDiagnosticsRowCount(tokens);
  const kind = proceduralDeclaration || localAssignment || diagnostics ? "control" as const : classify(tokens, main), rowReads = new Set<string>(), rowWrites = new Set<string>(), schemaReads = new Set<string>(), schemaWrites = new Set<string>();
  const routineCalls = new Set<string>(), routineDefinitions = new Set<string>(), dynamicReasons = new Set<string>(), gaps = new Set([...inheritedGaps, ...scope.gaps, ...nestingGaps]);
  const addRelation = (target: Set<string>, index: number, purpose: string): void => {
    const relation = readIdentifier(tokens, index);
    if (relation.dynamic) { dynamicReasons.add(`Dynamic SQL ${purpose} cannot be enumerated.`); return; }
    if (!relation.value || ctes.has(relation.value) || isTableFunction(tokens, relation.next)) return;
    target.add(relation.value);
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const word = lower(tokens[index]);
    // Advisory routines are synchronization effects even inside SELECT.
    // Parsing a parameter never establishes shared database/session identity.
    if (/^pg_(?:try_)?advisory_(?:xact_)?(?:lock|unlock)(?:_shared|_all)?$/u.test(word) && tokens[index + 1]?.text === "(") {
      routineCalls.add(word);
      dynamicReasons.add("SQL advisory lock identity and database/session authority require runtime evidence.");
    }
    if (word === "from" || word === "join" || word === "using") addRelation(rowReads, index + 1, "read relation");
    if (word === "references") addRelation(schemaReads, index + 1, "referenced relation");
    if ((word === "call" || word === "exec" || word === "execute" || word === "perform") && lower(tokens[index + 1]) !== "immediate") {
      const routine = readIdentifier(tokens, index + (["function", "procedure"].includes(lower(tokens[index + 1])) ? 2 : 1));
      if (routine.dynamic) dynamicReasons.add("Dynamic SQL routine call cannot be enumerated.");
      // `PERFORM expression FROM ...` is a row-reading form, not a routine
      // call. Admit only the direct literal callable spelling.
      else if (routine.value && (word !== "perform" || tokens[routine.next]?.text === "(")) routineCalls.add(routine.value);
    }
  }
  if (main === "insert") addAfter(tokens, ["insert", "into"], rowWrites, dynamicReasons, "write relation");
  else if (main === "update") addAfter(tokens, ["update"], rowWrites, dynamicReasons, "write relation");
  else if (main === "delete") addAfter(tokens, ["delete", "from"], rowWrites, dynamicReasons, "write relation");
  else if (main === "merge") addAfter(tokens, ["merge", "into"], rowWrites, dynamicReasons, "write relation");
  else if (main === "truncate") addAfter(tokens, ["truncate", "table"], rowWrites, dynamicReasons, "truncated relation", true);
  else if (main === "copy") addAfter(tokens, ["copy"], rowWrites, dynamicReasons, "copied relation");
  else if (main === "refresh") addAfter(tokens, ["refresh", "materialized", "view"], rowWrites, dynamicReasons, "materialized view");

  if (main === "create") analyzeCreate(tokens, rowReads, rowWrites, schemaReads, schemaWrites, routineDefinitions, routineCalls, dynamicReasons);
  else if (main === "alter" || main === "drop") addDdlTarget(tokens, main, schemaWrites, dynamicReasons);
  else if (main === "grant" || main === "revoke" || main === "comment") addAfter(tokens, ["on"], schemaWrites, dynamicReasons, "schema/security target");

  for (const relation of [...rowReads, ...rowWrites]) schemaReads.add(relation);
  if (main === "unknown" && !proceduralDeclaration && !localAssignment && !diagnostics) gaps.add("SQL statement kind is not supported by the lineage parser.");
  if (main === "execute" && lower(tokens[1]) === "immediate") dynamicReasons.add("Dynamic SQL execution cannot be enumerated.");
  for (const token of tokens.filter(({ kind }) => kind === "body")) {
    nestedUnits.push(...extractSqlLineage(token.text));
  }
  for (const nested of nestedUnits) {
      for (const value of nested.rowReads) rowReads.add(value); for (const value of nested.rowWrites) rowWrites.add(value);
      for (const value of nested.schemaReads) schemaReads.add(value); for (const value of nested.schemaWrites) schemaWrites.add(value);
      for (const value of nested.routineCalls) routineCalls.add(value); for (const value of nested.dynamicReasons) dynamicReasons.add(value);
      for (const value of nested.gaps) gaps.add(`Nested SQL: ${value}`);
  }
  return {
    statementId: `SQL-${createHash("sha256").update(text).digest("hex").slice(0, 16).toUpperCase()}`,
    kind,
    rowReads: sorted(rowReads), rowWrites: sorted(rowWrites), schemaReads: sorted(schemaReads), schemaWrites: sorted(schemaWrites),
    routineCalls: sorted(routineCalls), routineDefinitions: sorted(routineDefinitions), dynamicReasons: sorted(dynamicReasons), gaps: sorted(gaps),
  };
}

function analyzeCreate(tokens: Token[], rowReads: Set<string>, rowWrites: Set<string>, schemaReads: Set<string>, schemaWrites: Set<string>, routineDefinitions: Set<string>, routineCalls: Set<string>, dynamicReasons: Set<string>): void {
  let index = 1; if (lower(tokens[index]) === "or" && lower(tokens[index + 1]) === "replace") index += 2;
  if (lower(tokens[index]) === "materialized") index += 1;
  const object = lower(tokens[index]);
  if (["table", "view"].includes(object)) {
    const relation = readIdentifier(tokens, index + 1);
    if (relation.dynamic) dynamicReasons.add("Dynamic SQL DDL target cannot be enumerated."); else if (relation.value) { schemaWrites.add(relation.value); rowWrites.add(relation.value); }
  } else if (["function", "procedure"].includes(object)) {
    const routine = readIdentifier(tokens, index + 1);
    if (routine.dynamic) dynamicReasons.add("Dynamic SQL routine definition cannot be enumerated."); else if (routine.value) routineDefinitions.add(routine.value);
  } else if (object === "trigger") {
    const on = findSequence(tokens, ["on"], index + 1); if (on >= 0) addIdentifierAt(tokens, on + 1, rowReads, dynamicReasons, "trigger relation");
    const execute = findSequence(tokens, ["execute", "function"], index + 1); if (execute >= 0) addIdentifierAt(tokens, execute + 2, routineCalls, dynamicReasons, "trigger routine");
  } else if (object === "policy" || object === "index" || object === "unique") {
    const on = findSequence(tokens, ["on"], index + 1); if (on >= 0) addIdentifierAt(tokens, on + 1, schemaWrites, dynamicReasons, "schema/security target");
  }
  for (let i = 0; i < tokens.length; i += 1) if (lower(tokens[i]) === "references") addIdentifierAt(tokens, i + 1, schemaReads, dynamicReasons, "referenced relation");
}

function addDdlTarget(tokens: Token[], command: string, target: Set<string>, dynamic: Set<string>): void {
  let index = 1; if (lower(tokens[index]) === "materialized") index += 1;
  const object = lower(tokens[index]);
  if (["table", "view", "index", "policy"].includes(object)) addIdentifierAt(tokens, index + 1, target, dynamic, `${command} target`);
}
function addAfter(tokens: Token[], sequence: string[], target: Set<string>, dynamic: Set<string>, purpose: string, optionalLast = false): void {
  let index = findSequence(tokens, sequence);
  if (index < 0 && optionalLast) index = findSequence(tokens, sequence.slice(0, -1));
  if (index >= 0) addIdentifierAt(tokens, index + (index >= 0 && matchSequence(tokens, index, sequence) ? sequence.length : sequence.length - 1), target, dynamic, purpose);
}
function addIdentifierAt(tokens: Token[], index: number, target: Set<string>, dynamic: Set<string>, purpose: string): void {
  const value = readIdentifier(tokens, index);
  if (value.dynamic) dynamic.add(`Dynamic SQL ${purpose} cannot be enumerated.`); else if (value.value) target.add(value.value);
}

function classify(tokens: Token[], main: string): SqlLineageUnit["kind"] {
  if (control.has(main)) return "control";
  if (["select", "values", "explain"].includes(main)) return "query";
  if (["insert", "update", "delete", "merge", "copy", "truncate", "refresh"].includes(main)) return "dml";
  if (main === "create") {
    const words = tokens.slice(1, 5).map(lower); if (words.includes("trigger")) return "trigger-definition"; if (words.includes("function") || words.includes("procedure")) return "routine-definition"; if (words.includes("view")) return "view-definition"; return "ddl";
  }
  if (["alter", "drop", "grant", "revoke", "comment"].includes(main)) return "ddl";
  if (["call", "exec", "execute", "perform", "do"].includes(main)) return "dml";
  return "unknown";
}

function mainKeyword(tokens: Token[]): string {
  let depth = 0, first = "unknown";
  for (const token of tokens) {
    if (token.text === "(") depth += 1; else if (token.text === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && token.kind === "word" && major.has(token.text.toLowerCase()) && token.text.toLowerCase() !== "with") {
      const selected = token.text.toLowerCase();
      if (first === "unknown") { first = selected; if (selected !== "begin") return selected; }
      else if (first === "begin" && selected !== "begin") return selected;
    }
  }
  return first;
}

/** Plain local assignment is procedural state, not a relation target. Query
 * expressions on the right still contribute their source reads. Composite
 * assignments such as NEW.field and loop/cursor syntax stay unsupported. */
function isPlainProceduralAssignment(tokens: Token[]): boolean {
  return (tokens[0]?.kind === "word" || tokens[0]?.kind === "quoted") && tokens[1]?.text === ":" && tokens[2]?.text === "=";
}
function isTriggerRecordAssignment(tokens: Token[]): boolean {
  return ["new", "old"].includes(lower(tokens[0])) && tokens[1]?.text === "." && (tokens[2]?.kind === "word" || tokens[2]?.kind === "quoted") && tokens[3]?.text === ":" && tokens[4]?.text === "=";
}
function isGetDiagnosticsRowCount(tokens: Token[]): boolean {
  return lower(tokens[0]) === "get" && lower(tokens[1]) === "diagnostics" && (tokens[2]?.kind === "word" || tokens[2]?.kind === "quoted") && tokens[3]?.text === "=" && lower(tokens[4]) === "row_count";
}


/** WITH declarations establish a lexical namespace. Nonrecursive definitions
 * see preceding siblings, not themselves; recursive definitions see the group.
 * Keep their query bodies separate from the main DML target and nested scopes. */
function separateCteScope(tokens: Token[]): { tokens: Token[]; definitions: Array<{ name: string; tokens: Token[] }>; recursive: boolean; gaps: string[] } {
  const unchanged = { tokens, definitions: [], recursive: false, gaps: [] };
  let start = -1, nesting = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind === "punct" && token.text === "(") nesting += 1;
    else if (token.kind === "punct" && token.text === ")") nesting -= 1;
    else if (!nesting && token.kind === "word" && lower(token) === "with") { start = index; break; }
  }
  if (start < 0) return unchanged;
  // WITH also introduces storage options/table hints. Only a query prefix or
  // a CREATE ... AS query may establish this CTE namespace.
  if (start && !(lower(tokens[0]) === "create" && lower(tokens[start - 1]) === "as")) return unchanged;
  const definitions: Array<{ name: string; tokens: Token[] }> = [];
  let index = start + 1;
  const recursive = lower(tokens[index]) === "recursive";
  if (recursive) index += 1;
  const malformed = () => ({ ...unchanged, gaps: ["Malformed or unsupported SQL WITH declaration."] });
  while (index < tokens.length) {
    const name = readIdentifier(tokens, index); if (!name.value || name.value.includes(".")) return malformed(); index = name.next;
    if (tokens[index]?.text === "(") { index = afterBalanced(tokens, index); if (index < 0) return malformed(); }
    if (lower(tokens[index]) !== "as") return malformed(); index += 1;
    if (lower(tokens[index]) === "not") { index += 1; if (lower(tokens[index]) !== "materialized") return malformed(); }
    if (lower(tokens[index]) === "materialized") index += 1;
    if (tokens[index]?.text !== "(") return malformed();
    const end = afterBalanced(tokens, index); if (end < 0) return malformed();
    definitions.push({ name: name.value, tokens: tokens.slice(index + 1, end - 1) });
    index = end;
    if (tokens[index]?.text !== ",") break;
    index += 1;
  }
  if (!definitions.length || index >= tokens.length) return malformed();
  return { tokens: [...tokens.slice(0, start), ...tokens.slice(index)], definitions, recursive, gaps: [] };
}

function readIdentifier(tokens: Token[], start: number): { value: string | null; next: number; dynamic: boolean } {
  let index = start; while (["only", "lateral", "table", "if", "not", "exists"].includes(lower(tokens[index]))) index += 1;
  if (tokens[index]?.kind === "dynamic") return { value: null, next: index + 1, dynamic: true };
  if (!tokens[index] || !["word", "quoted"].includes(tokens[index]!.kind) || major.has(lower(tokens[index]))) return { value: null, next: index, dynamic: false };
  const parts = [tokens[index]!.text]; index += 1;
  while (tokens[index]?.text === "." && tokens[index + 1] && ["word", "quoted"].includes(tokens[index + 1]!.kind)) { parts.push(tokens[index + 1]!.text); index += 2; }
  return { value: parts.join(".").toLowerCase(), next: index, dynamic: false };
}
function isTableFunction(tokens: Token[], index: number): boolean { return tokens[index]?.text === "("; }
function findSequence(tokens: Token[], sequence: string[], start = 0): number { for (let index = start; index <= tokens.length - sequence.length; index += 1) if (matchSequence(tokens, index, sequence)) return index; return -1; }
function matchSequence(tokens: Token[], index: number, sequence: string[]): boolean { return sequence.every((value, offset) => lower(tokens[index + offset]) === value); }
function afterBalanced(tokens: Token[], start: number): number { let depth = 0; for (let index = start; index < tokens.length; index += 1) { if (tokens[index]!.kind !== "punct") continue; if (tokens[index]!.text === "(") depth += 1; else if (tokens[index]!.text === ")" && --depth === 0) return index + 1; } return -1; }
function lower(token: Token | undefined): string { return token?.text.toLowerCase() ?? ""; }
function sorted(values: Set<string>): string[] { return [...values].sort(); }
function emptyUnit(sql: string, kind: SqlLineageUnit["kind"], gaps: string[]): SqlLineageUnit { return { statementId: `SQL-${createHash("sha256").update(sql).digest("hex").slice(0, 16).toUpperCase()}`, kind, rowReads: [], rowWrites: [], schemaReads: [], schemaWrites: [], routineCalls: [], routineDefinitions: [], dynamicReasons: [], gaps }; }

function splitStatements(tokens: Token[]): Token[][] {
  const output: Token[][] = []; let current: Token[] = [], depth = 0;
  for (const token of tokens) {
    if (token.text === "(") depth += 1; else if (token.text === ")") depth = Math.max(0, depth - 1);
    if (token.text === ";" && depth === 0) { if (current.length) output.push(current); current = []; } else current.push(token);
  }
  if (current.length) output.push(current); return output;
}

function tokenize(sql: string): { tokens: Token[]; gaps: string[] } {
  const tokens: Token[] = [], gaps: string[] = []; let index = 0;
  while (index < sql.length) {
    const char = sql[index]!, next = sql[index + 1];
    if (/\s/u.test(char)) { index += 1; continue; }
    if (char === "-" && next === "-") { index = sql.indexOf("\n", index + 2); if (index < 0) break; continue; }
    if (char === "/" && next === "*") { const end = sql.indexOf("*/", index + 2); if (end < 0) { gaps.push("Unterminated SQL block comment."); break; } index = end + 2; continue; }
    if (char === "$" && next === "{") { const end = sql.indexOf("}", index + 2); tokens.push({ kind: "dynamic", text: end < 0 ? sql.slice(index) : sql.slice(index, end + 1) }); index = end < 0 ? sql.length : end + 1; continue; }
    if (char === "$" && /^\$[A-Za-z_\d]*\$/u.test(sql.slice(index))) {
      const tag = sql.slice(index).match(/^\$[A-Za-z_\d]*\$/u)![0], end = sql.indexOf(tag, index + tag.length);
      if (end < 0) { gaps.push("Unterminated SQL dollar-quoted body."); break; }
      tokens.push({ kind: "body", text: sql.slice(index + tag.length, end) }); index = end + tag.length; continue;
    }
    if (char === "'") { const end = quotedEnd(sql, index, "'"); if (end < 0) { gaps.push("Unterminated SQL string literal."); break; } tokens.push({ kind: "string", text: `<string:${createHash("sha256").update(sql.slice(index, end)).digest("hex").slice(0, 12)}>` }); index = end; continue; }
    if (char === "[") {
      // `[` also begins regex character classes in BigQuery (including raw
      // string literals). Only classify the strict, one-line SQL Server
      // identifier form; treating arbitrary bracket content as an identifier
      // can swallow subsequent quoted literals and fabricate parser gaps.
      const end = sql.indexOf("]", index + 1), value = end < 0 ? "" : sql.slice(index + 1, end);
      if (end >= 0 && /^[A-Za-z_][A-Za-z0-9_@$#]*$/u.test(value)) { tokens.push({ kind: "quoted", text: value }); index = end + 1; continue; }
    }
    if (char === '"' || char === "`") { const end = quotedEnd(sql, index, char); if (end < 0) { gaps.push("Unterminated quoted SQL identifier."); break; } tokens.push({ kind: "quoted", text: sql.slice(index + 1, end - 1).replaceAll(`${char}${char}`, char) }); index = end; continue; }
    if (char === "?") { tokens.push({ kind: "dynamic", text: char }); index += 1; continue; }
    if (/[A-Za-z_@:#]/u.test(char)) { const match = sql.slice(index).match(/^[A-Za-z_@:#][A-Za-z_\d$@:#-]*/u)![0]; tokens.push({ kind: "word", text: match }); index += match.length; continue; }
    tokens.push({ kind: "punct", text: char }); index += 1;
  }
  return { tokens, gaps };
}
function quotedEnd(value: string, start: number, quote: string): number {
  for (let index = start + 1; index < value.length; index += 1) if (value[index] === quote) { if (value[index + 1] === quote) index += 1; else return index + 1; }
  return -1;
}

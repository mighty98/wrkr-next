/**
 * Lexical discovery of the module bindings one Python file imports at module
 * level, and of every use of each bound name in that file.
 *
 * A binding is exact only when every use is a call through it: `name(...)` or
 * `name.a.b(...)` (an operation `$call` or `a.b`). Anything the guest could
 * not answer exactly, or that may rebind or leak the name, makes the binding
 * open with a finding: an assignment, a parameter or loop variable of the same
 * name, a write to or read of an attribute, a subscript, a decorator, a use as
 * a plain value, a use inside an f-string, or a file that rewrites its own
 * namespace. Comments and strings are never read as code.
 */

export const PYTHON_BINDING_FORMS = Object.freeze([
  {code: 'from-import', detail: 'A module-level `from module import name [as alias]`; uses of the alias are cut.'},
  {code: 'module-import', detail: 'A module-level `import module [as alias]` (dotted only with an alias); each `alias.name` read is cut as the binding `name` of that module.'},
]);
export const PYTHON_OPEN_FINDINGS = Object.freeze([
  {code: 'reassigned-binding', detail: 'The file binds the name again (assignment, def, class, for, with or except target, import, global, del).'},
  {code: 'shadowed-binding', detail: 'A parameter, lambda or comprehension variable has the same name, so some uses may not be the import.'},
  {code: 'receiver-attribute-write', detail: 'The file writes or deletes an attribute through the binding.'},
  {code: 'attribute-read', detail: 'The file reads an attribute through the binding without calling it; a control answers calls only.'},
  {code: 'binding-escapes', detail: 'The binding is used as a value (passed, returned, stored or compared), so calls may happen where they cannot be seen.'},
  {code: 'subscript-use', detail: 'The binding is subscripted.'},
  {code: 'decorator-use', detail: 'The binding decorates a definition; it would be called with a function, which no control can answer.'},
  {code: 'fstring-use', detail: 'The name appears inside an f-string expression, which discovery does not analyse.'},
  {code: 'operation-path-limit', detail: 'An operation path is longer than six names or a name is not portable.'},
  {code: 'star-import', detail: 'The file also imports `*`, which may rebind the name.'},
  {code: 'dynamic-namespace', detail: 'The file reads or rewrites its namespace dynamically (globals, locals, vars, exec, eval, sys.modules).'},
  {code: 'dotted-module-import', detail: 'A dotted `import a.b` without an alias binds the package `a`; its uses are not attributed to `a.b`.'},
]);

const KEYWORDS = new Set(['False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield']);
const ASSIGN = new Set(['=', '+=', '-=', '*=', '/=', '//=', '%=', '**=', '>>=', '<<=', '&=', '|=', '^=', '@=', ':=']);
const OPERATORS = ['**=', '//=', '>>=', '<<=', '...', '->', ':=', '**', '//', '>>', '<<', '<=', '>=', '==', '!=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '@='];
const SEGMENT = /^[A-Za-z_$][\w$]*$/u;
const DYNAMIC = new Set(['globals', 'locals', 'vars', 'exec', 'eval']);

/** Tokens of one Python source: {type: name|number|string|op|newline, value, line, depth, fstring?}. */
export function tokenizePython(text) {
  const tokens = [];
  let index = 0, line = 1, depth = 0;
  const push = (type, value, extra = {}) => tokens.push({type, value, line, depth, ...extra});
  while (index < text.length) {
    const char = text[index];
    if (char === '\n') { if (depth === 0) push('newline', '\n'); line += 1; index += 1; continue; }
    if (char === '\\' && text[index + 1] === '\n') { index += 2; line += 1; continue; }
    if (char === '\\' && text[index + 1] === '\r' && text[index + 2] === '\n') { index += 3; line += 1; continue; }
    if (char === ' ' || char === '\t' || char === '\r' || char === '\f') { index += 1; continue; }
    if (char === '#') { while (index < text.length && text[index] !== '\n') index += 1; continue; }
    const prefix = /^([rRbBuUfF]{0,2})(['"])/u.exec(text.slice(index, index + 4));
    if (prefix && (prefix[1] === '' || !/[\w]/u.test(text[index - 1] ?? ''))) {
      const start = line, quote = prefix[2], triple = text.startsWith(quote.repeat(3), index + prefix[1].length);
      const close = triple ? quote.repeat(3) : quote;
      let cursor = index + prefix[1].length + close.length;
      const raw = /r/iu.test(prefix[1]);
      while (cursor < text.length && !text.startsWith(close, cursor)) {
        if (text[cursor] === '\\' && !raw) cursor += 1;
        else if (text[cursor] === '\\' && raw) cursor += 1;
        if (text[cursor] === '\n') { if (!triple && text[cursor - 1] !== '\\') break; line += 1; }
        cursor += 1;
      }
      const body = text.slice(index + prefix[1].length + close.length, cursor);
      tokens.push({type: 'string', value: body, line: start, depth, fstring: /f/iu.test(prefix[1])});
      index = cursor + close.length;
      continue;
    }
    const name = /^[A-Za-z_\u0080-￿][\w\u0080-￿]*/u.exec(text.slice(index, index + 256));
    if (name) { push('name', name[0]); index += name[0].length; continue; }
    const number = /^(?:\d[\d_]*\.?[\d_]*(?:[eE][+-]?\d+)?[jJ]?|\.\d[\d_]*(?:[eE][+-]?\d+)?[jJ]?|0[xXoObB][\da-fA-F_]+)/u.exec(text.slice(index, index + 128));
    if (number) { push('number', number[0]); index += number[0].length; continue; }
    const operator = OPERATORS.find(item => text.startsWith(item, index)) ?? char;
    if ('([{'.includes(operator)) { push('op', operator); depth += 1; index += 1; continue; }
    if (')]}'.includes(operator)) { depth = Math.max(0, depth - 1); push('op', operator); index += 1; continue; }
    push('op', operator);
    index += operator.length;
  }
  push('newline', '\n');
  return tokens;
}

/** Splits tokens into logical statements, each with the indentation of its first line. */
function statements(text, tokens) {
  const indents = text.split('\n').map(item => /^[ \t]*/u.exec(item)[0].length);
  const result = [];
  let current = [];
  for (const token of tokens) {
    if ((token.type === 'newline' || (token.type === 'op' && token.value === ';' && token.depth === 0))) {
      if (current.length) result.push({tokens: current, indent: indents[current[0].line - 1], line: current[0].line, compoundTail: false});
      current = [];
      continue;
    }
    current.push(token);
  }
  return result;
}

function parseImport(statement) {
  const items = statement.tokens;
  const word = index => items[index]?.type === 'name' ? items[index].value : null;
  if (word(0) === 'import') {
    const bindings = [];
    let index = 1;
    while (index < items.length) {
      const parts = [];
      while (word(index) !== null) { parts.push(word(index)); index += 1; if (items[index]?.value === '.') index += 1; else break; }
      let alias = null;
      if (word(index) === 'as') { alias = word(index + 1); index += 2; }
      bindings.push({form: 'module-import', specifier: parts.join('.'), local: alias ?? parts[0], dotted: parts.length > 1 && alias === null});
      if (items[index]?.value === ',') index += 1; else break;
    }
    return {bindings, star: false};
  }
  if (word(0) === 'from') {
    let index = 1, specifier = '';
    while (items[index]?.value === '.' || items[index]?.value === '...') { specifier += items[index].value; index += 1; }
    while (word(index) !== null && word(index) !== 'import') { specifier += word(index); index += 1; if (items[index]?.value === '.') { specifier += '.'; index += 1; } }
    if (word(index) !== 'import') return null;
    index += 1;
    if (items[index]?.value === '*') return {bindings: [], star: true, specifier};
    const bindings = [];
    while (index < items.length) {
      if (items[index]?.value === '(' || items[index]?.value === ')' || items[index]?.value === ',') { index += 1; continue; }
      const name = word(index);
      if (name === null) break;
      index += 1;
      let alias = null;
      if (word(index) === 'as') { alias = word(index + 1); index += 2; }
      bindings.push({form: 'from-import', specifier, exportName: name, local: alias ?? name});
    }
    return {bindings, star: false};
  }
  return null;
}

/**
 * Analyses one file. Returns `{bindings, gaps, functions}` where each binding
 * is `{form, specifier, exportName, local, importLine, operations: Map(op → lines), findings: Map(code → lines)}`.
 */
export function analysePythonModule(text) {
  const tokens = tokenizePython(text);
  const list = statements(text, tokens);
  const functions = new Set();
  const gaps = [];
  const imports = [];
  let star = null, dynamic = null;
  for (const statement of list) {
    const first = statement.tokens[0];
    if (statement.indent === 0 && first?.type === 'name' && (first.value === 'def' || (first.value === 'async' && statement.tokens[1]?.value === 'def'))) {
      const name = statement.tokens[first.value === 'def' ? 1 : 2];
      if (name?.type === 'name') functions.add(name.value);
    }
    if (first?.type === 'name' && (first.value === 'import' || first.value === 'from')) {
      const parsed = parseImport(statement);
      if (!parsed) continue;
      if (parsed.star) { star ??= statement.line; gaps.push({code: 'star-import', detail: `\`from ${parsed.specifier} import *\` binds names discovery cannot list.`, lines: [statement.line]}); continue; }
      if (statement.indent !== 0) continue;
      for (const binding of parsed.bindings) imports.push({...binding, importLine: statement.line, statement});
    }
  }
  for (const [index, token] of tokens.entries()) {
    if (token.type === 'name' && token.value === 'modules' && tokens[index - 1]?.value === '.' && tokens[index - 2]?.value === 'sys') dynamic ??= token.line;
    if (token.type !== 'name' || tokens[index - 1]?.value === '.') continue;
    if (DYNAMIC.has(token.value) && tokens[index + 1]?.value === '(') dynamic ??= token.line;
    if ((token.value === '__import__' && tokens[index + 1]?.value === '(') || (token.value === 'importlib' && tokens[index + 1]?.value === '.' && tokens[index + 2]?.value === 'import_module'))
      gaps.push({code: 'dynamic-import', detail: 'A module imported by a computed name cannot be inventoried.', lines: [token.line]});
  }
  const bindings = [];
  const byLocal = new Map();
  for (const item of imports) {
    // The first module-level import of a name is the binding; a later one rebinds it.
    if (byLocal.has(item.local)) { add(byLocal.get(item.local).findings, 'reassigned-binding', item.importLine); continue; }
    const binding = {form: item.form, specifier: item.specifier, exportName: item.exportName ?? null, local: item.local, importLine: item.importLine, dotted: item.dotted === true,
      operations: new Map(), findings: new Map(), members: new Map(), statement: item.statement};
    byLocal.set(item.local, binding);
    bindings.push(binding);
  }
  for (const binding of bindings) {
    if (binding.dotted) add(binding.findings, 'dotted-module-import', binding.importLine);
    if (star !== null) add(binding.findings, 'star-import', star);
    if (dynamic !== null) add(binding.findings, 'dynamic-namespace', dynamic);
  }
  const scopes = parameterScopes(tokens);
  for (const [index, token] of tokens.entries()) {
    if (token.type === 'string' && token.fstring) {
      for (const binding of bindings) if (fstringMentions(token.value, binding.local)) add(binding.findings, 'fstring-use', token.line);
      continue;
    }
    if (token.type !== 'name' || !byLocal.has(token.value) || tokens[index - 1]?.value === '.') continue;
    const binding = byLocal.get(token.value);
    if (binding.statement.tokens.includes(token)) continue;
    classify(binding, tokens, index, scopes);
  }
  return {bindings, gaps, functions};
}

function add(map, key, line) { if (!map.has(key)) map.set(key, new Set()); map.get(key).add(line); }

function fstringMentions(body, name) {
  let depth = 0, expression = '';
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === '{' && body[index + 1] === '{' && depth === 0) { index += 1; continue; }
    if (char === '{') { depth += 1; continue; }
    if (char === '}' && depth > 0) { depth -= 1; if (depth === 0) { if (new RegExp(`(?<![\\w.])${name}(?![\\w])`, 'u').test(expression)) return true; expression = ''; } continue; }
    if (depth > 0) expression += char;
  }
  return false;
}

/** Token indexes that are parameter names of a def or lambda, and annotation positions. */
function parameterScopes(tokens) {
  const parameters = new Set(), annotations = new Set();
  for (const [index, token] of tokens.entries()) {
    if (token.type === 'name' && token.value === 'def' && tokens[index + 2]?.value === '(') {
      let depth = 0, cursor = index + 2, expectName = true, annotation = false;
      for (; cursor < tokens.length; cursor += 1) {
        const item = tokens[cursor];
        if (item.value === '(' || item.value === '[' || item.value === '{') { depth += 1; if (depth === 1) continue; }
        if (item.value === ')' || item.value === ']' || item.value === '}') { depth -= 1; if (depth === 0) break; }
        if (depth === 1 && item.value === ',') { expectName = true; annotation = false; continue; }
        if (depth === 1 && (item.value === '*' || item.value === '**' || item.value === '/')) continue;
        if (depth === 1 && item.value === ':') { annotation = true; continue; }
        if (depth === 1 && item.value === '=') { annotation = false; expectName = false; continue; }
        if (expectName && depth === 1 && item.type === 'name') { parameters.add(cursor); expectName = false; continue; }
        if (annotation) annotations.add(cursor);
      }
      // A return annotation `-> T` up to the header's colon.
      if (tokens[cursor + 1]?.value === '->') for (let next = cursor + 2; next < tokens.length && !(tokens[next].value === ':' && tokens[next].depth === token.depth); next += 1) annotations.add(next);
    }
    if (token.type === 'name' && token.value === 'lambda') {
      for (let cursor = index + 1, expectName = true; cursor < tokens.length && !(tokens[cursor].value === ':' && tokens[cursor].depth === token.depth); cursor += 1) {
        if (tokens[cursor].value === ',') { expectName = true; continue; }
        if (expectName && tokens[cursor].type === 'name') { parameters.add(cursor); expectName = false; }
      }
    }
  }
  return {parameters, annotations};
}

function classify(binding, tokens, index, scopes) {
  const token = tokens[index], previous = tokens[index - 1], next = tokens[index + 1];
  const line = token.line;
  if (scopes.parameters.has(index)) return add(binding.findings, 'shadowed-binding', line);
  if (scopes.annotations.has(index)) return;
  if (previous?.type === 'name' && ['def', 'class', 'global', 'nonlocal', 'del', 'as', 'import'].includes(previous.value)) return add(binding.findings, 'reassigned-binding', line);
  if (inTarget(tokens, index, 'for', 'in')) return add(binding.findings, token.depth > 0 ? 'shadowed-binding' : 'reassigned-binding', line);
  if (next?.value === '=' && token.depth > 0) return; // a keyword argument name, not a use
  if (next?.type === 'op' && ASSIGN.has(next.value)) return add(binding.findings, 'reassigned-binding', line);
  if (next?.value === ':' && token.depth === 0 && statementStart(tokens, index)) return add(binding.findings, 'reassigned-binding', line);
  if (tupleTarget(tokens, index)) return add(binding.findings, 'reassigned-binding', line);
  // The use itself: a chain of attribute names that must end in a call.
  const path = [];
  let cursor = index + 1;
  while (tokens[cursor]?.value === '.' && tokens[cursor + 1]?.type === 'name') { path.push(tokens[cursor + 1].value); cursor += 2; }
  const after = tokens[cursor];
  if (previous?.value === '@' && statementStart(tokens, index - 1)) {
    if (binding.form === 'module-import' && path.length) return add(member(binding, path[0]).findings, 'decorator-use', line);
    return add(binding.findings, 'decorator-use', line);
  }
  if (binding.form === 'module-import') {
    if (!path.length) return add(binding.findings, 'binding-escapes', line);
    const [name, ...rest] = path;
    const target = member(binding, name);
    if (!rest.length && statementKeyword(tokens, cursor) === 'del') return add(target.findings, 'receiver-attribute-write', line);
    if (!rest.length && after?.value !== '(' && after?.value !== '[' && !(after?.type === 'op' && ASSIGN.has(after.value))) return add(target.findings, 'attribute-read', line);
    return classifyCall(target, rest, after, tokens, cursor, line, true);
  }
  return classifyCall(binding, path, after, tokens, cursor, line);
}

function member(binding, name) {
  if (!binding.members.has(name)) binding.members.set(name, {operations: new Map(), findings: new Map()});
  return binding.members.get(name);
}

function classifyCall(target, path, after, tokens, cursor, line, member = false) {
  if (after?.value === '(') {
    if (path.length > 6 || path.some(part => !SEGMENT.test(part))) return add(target.findings, 'operation-path-limit', line);
    return add(target.operations, path.length ? path.join('.') : '$call', line);
  }
  if (after?.value === '[') return add(target.findings, 'subscript-use', line);
  if ((path.length || member) && after?.type === 'op' && ASSIGN.has(after.value) && after.value !== ':=') return add(target.findings, 'receiver-attribute-write', line);
  if (path.length && statementKeyword(tokens, cursor) === 'del') return add(target.findings, 'receiver-attribute-write', line);
  if (path.length) return add(target.findings, 'attribute-read', line);
  return add(target.findings, 'binding-escapes', line);
}

function statementStart(tokens, index) {
  const previous = tokens[index - 1];
  return !previous || previous.type === 'newline' || (previous.value === ';' && previous.depth === 0) || (previous.value === ':' && previous.depth === 0);
}
/** True when the name sits between `open` and `close` keywords of one statement, e.g. a `for` target. */
function inTarget(tokens, index, open, close) {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const item = tokens[cursor];
    if (item.type === 'newline' || (item.value === ';' && item.depth === 0)) return false;
    if (item.type === 'name' && item.value === close) return false;
    if (item.type === 'name' && item.value === open) return true;
    if (item.type === 'op' && !['(', ')', ',', '[', ']', '*'].includes(item.value)) return false;
    if (item.type !== 'op' && item.type !== 'name') return false;
  }
  return false;
}
/** `a, name = ...` or `(name, b) = ...` at statement level. */
function tupleTarget(tokens, index) {
  const depth = tokens[index].depth;
  for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
    const item = tokens[cursor];
    if (item.type === 'newline' || (item.value === ';' && item.depth === 0)) return false;
    if (item.value === '=' && item.depth === 0) return precededOnlyByTargets(tokens, index);
    if (item.depth < depth && item.value !== ')' && item.value !== ']') return false;
    if (!(item.value === ',' || item.value === ')' || item.value === ']' || item.value === '(' || item.value === '[' || item.value === '*' || item.type === 'name')) return false;
  }
  return false;
}
function precededOnlyByTargets(tokens, index) {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const item = tokens[cursor];
    if (item.type === 'newline' || (item.value === ';' && item.depth === 0)) return true;
    if (!(item.value === ',' || item.value === '(' || item.value === '[' || item.value === '*' || item.type === 'name')) return false;
    if (item.type === 'name' && KEYWORDS.has(item.value)) return false;
  }
  return true;
}
function statementKeyword(tokens, index) {
  let cursor = index - 1;
  while (cursor >= 0 && tokens[cursor].type !== 'newline' && !(tokens[cursor].value === ';' && tokens[cursor].depth === 0)) cursor -= 1;
  const first = tokens[cursor + 1];
  return first?.type === 'name' ? first.value : null;
}

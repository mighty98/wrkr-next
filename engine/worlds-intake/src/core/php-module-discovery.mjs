/**
 * Lexical discovery of the classes and functions one PHP file imports with
 * `use`, and of every use of each imported name in that file.
 *
 * A class import is exact only when every use is a static call
 * (`Mailer::send(...)`, the operation `send`) or a construction (`new
 * Mailer(...)`, the operation `$new`); a function import only when every use
 * is a call (`$call`). Anything else makes it open: a constant, static
 * property or `::class` read, a type use (parameter, return, instanceof,
 * catch, extends, implements), the alias used as a namespace prefix, a
 * first-class callable, the fully qualified name written elsewhere in the
 * file, or a file that aliases classes or evaluates code. Comments, strings
 * (outside `{$...}` interpolation), heredocs and inline HTML are never read
 * as code. Class and function names are case-insensitive, as in PHP.
 */

export const PHP_BINDING_FORMS = Object.freeze([
  {code: 'class-import', detail: 'A file-level `use Vendor\\Pkg\\Name [as Alias];` (grouped or not); static calls and `new` through the alias are cut.'},
  {code: 'function-import', detail: 'A file-level `use function Vendor\\Pkg\\name [as alias];`; calls through the alias are cut.'},
]);
export const PHP_OPEN_FINDINGS = Object.freeze([
  {code: 'class-constant-read', detail: 'The file reads a class constant or static property through the import.'},
  {code: 'binding-escapes', detail: 'The import is used as a value (`::class`, a first-class callable), so calls may happen where they cannot be seen.'},
  {code: 'type-use', detail: 'The import names a type (parameter, return, property, instanceof, catch, extends, implements); a stand-in is not that type.'},
  {code: 'namespace-prefix-use', detail: 'The alias is used as a namespace prefix (`Alias\\Sub`).'},
  {code: 'qualified-reference', detail: 'The file also names the class or function by its fully qualified name, which the cut does not rebind.'},
  {code: 'dynamic-namespace', detail: 'The file aliases classes or evaluates code (class_alias, eval, create_function).'},
  {code: 'interpolation-use', detail: 'The import appears inside string interpolation, which discovery does not analyse.'},
  {code: 'multiple-namespaces', detail: 'The file declares several namespaces, whose imports discovery does not separate.'},
]);

const CASTS = new Set(['int', 'float', 'string', 'bool', 'array', 'object', 'callable', 'iterable', 'mixed', 'void', 'never', 'null', 'false', 'true', 'self', 'static', 'parent']);

/** Tokens: {type: name|variable|string|number|op|html, value, line}; `name` may hold backslashes. */
export function tokenizePhp(text) {
  const tokens = [];
  let index = 0, line = 1, php = false;
  const push = (type, value, extra = {}) => tokens.push({type, value, line, ...extra});
  const advance = to => { line += (text.slice(index, to).match(/\n/gu) ?? []).length; index = to; };
  while (index < text.length) {
    if (!php) {
      const open = text.indexOf('<?', index);
      if (open < 0) { advance(text.length); break; }
      advance(open);
      if (text.startsWith('<?php', index)) advance(index + 5);
      else if (text.startsWith('<?=', index)) advance(index + 3);
      else advance(index + 2);
      php = true;
      continue;
    }
    const char = text[index];
    if (char === '\n') { line += 1; index += 1; continue; }
    if (/\s/u.test(char)) { index += 1; continue; }
    if (text.startsWith('?>', index)) { push('op', ';'); advance(index + 2); php = false; continue; }
    if (text.startsWith('#[', index)) {
      // An attribute: skip it as a balanced bracket group.
      let depth = 0, cursor = index + 1;
      for (; cursor < text.length; cursor += 1) { if (text[cursor] === '[') depth += 1; else if (text[cursor] === ']' && --depth === 0) break; }
      advance(cursor + 1); continue;
    }
    if (char === '#' || text.startsWith('//', index)) {
      let cursor = index;
      while (cursor < text.length && text[cursor] !== '\n' && !text.startsWith('?>', cursor)) cursor += 1;
      advance(cursor); continue;
    }
    if (text.startsWith('/*', index)) { const end = text.indexOf('*/', index + 2); advance(end < 0 ? text.length : end + 2); continue; }
    const heredoc = /^<<<[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1\r?\n/u.exec(text.slice(index, index + 256));
    if (heredoc) {
      const start = line;
      const bodyStart = index + heredoc[0].length;
      const closer = new RegExp(`^[ \\t]*${heredoc[2]}\\b`, 'mu');
      const rest = text.slice(bodyStart);
      const match = closer.exec(rest);
      const end = match ? bodyStart + match.index : text.length;
      const body = text.slice(bodyStart, end);
      tokens.push({type: 'string', value: body, line: start, interpolation: heredoc[1] === "'" ? [] : interpolations(body)});
      advance(match ? end + match[0].length : end); continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      const start = line;
      let cursor = index + 1;
      while (cursor < text.length && text[cursor] !== char) { if (text[cursor] === '\\') cursor += 1; cursor += 1; }
      const body = text.slice(index + 1, cursor);
      tokens.push({type: 'string', value: body, line: start, interpolation: char === "'" ? [] : interpolations(body)});
      advance(cursor + 1); continue;
    }
    const variable = /^\$[A-Za-z_\x80-￿][\w\x80-￿]*/u.exec(text.slice(index, index + 256));
    if (variable) { push('variable', variable[0]); index += variable[0].length; continue; }
    const name = /^\\?[A-Za-z_\x80-￿][\w\x80-￿]*(?:\\[A-Za-z_\x80-￿][\w\x80-￿]*)*/u.exec(text.slice(index, index + 1024));
    if (name) { push('name', name[0]); index += name[0].length; continue; }
    const number = /^(?:0[xXbBoO][\da-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?|\.\d+)/u.exec(text.slice(index, index + 64));
    if (number) { push('number', number[0]); index += number[0].length; continue; }
    const operator = ['<=>', '**=', '...', '??=', '?->', '===', '!==', '<<=', '>>=', '::', '->', '=>', '==', '!=', '<>', '<=', '>=', '&&', '||', '??', '++', '--', '+=', '-=', '*=', '/=', '.=', '%=', '&=', '|=', '^=', '<<', '>>', '**'].find(item => text.startsWith(item, index)) ?? char;
    push('op', operator);
    index += operator.length;
  }
  push('op', ';');
  return tokens;
}

/** The code inside `{$...}` and `${...}` of an interpolating string. */
function interpolations(body) {
  const found = [];
  for (const match of body.matchAll(/\{\$|\$\{/gu)) {
    let depth = 1, cursor = match.index + 2;
    while (cursor < body.length && depth) { if (body[cursor] === '{') depth += 1; else if (body[cursor] === '}') depth -= 1; cursor += 1; }
    found.push(body.slice(match.index + 1, cursor - 1));
  }
  return found;
}

/**
 * Analyses one file. Returns `{bindings, gaps, functions}`; each binding is
 * `{form, specifier, exportName, local, importLine, operations, findings, install}`.
 */
export function analysePhpModule(text) {
  const tokens = tokenizePhp(text);
  const functions = new Set();
  const gaps = [];
  const imports = [];
  let namespaces = 0, dynamic = null;
  let depth = 0;
  const classDepths = [], functionDepths = [];
  let pendingClass = false, pendingFunction = false;
  const lower = value => value.toLowerCase();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.value === '{') {
      depth += 1;
      if (pendingClass) { classDepths.push(depth); pendingClass = false; }
      else if (pendingFunction) { functionDepths.push(depth); pendingFunction = false; }
      continue;
    }
    if (token.value === '}') { if (classDepths.at(-1) === depth) classDepths.pop(); if (functionDepths.at(-1) === depth) functionDepths.pop(); depth -= 1; continue; }
    if (token.value === ';' && pendingFunction) pendingFunction = false;
    if (token.type !== 'name') continue;
    const word = lower(token.value);
    const previous = tokens[index - 1];
    if (['class', 'trait', 'interface', 'enum'].includes(word) && previous?.value !== '::' && previous?.value !== '->') { pendingClass = true; continue; }
    if (word === 'namespace' && tokens[index + 1]?.type === 'name' && previous?.value !== '\\') { namespaces += 1; continue; }
    if ((word === 'function' || word === 'fn') && previous?.value !== '->' && previous?.value !== '::') {
      if (word === 'function' && tokens[index + 1]?.type === 'name' && tokens[index + 2]?.value === '(' && !classDepths.length && !functionDepths.length) functions.add(lower(tokens[index + 1].value));
      if (word === 'function') pendingFunction = true;
    }
    if (['class_alias', 'eval', 'create_function'].includes(word) && tokens[index + 1]?.value === '(' && previous?.value !== '->' && previous?.value !== '::') dynamic ??= token.line;
    if (word === 'use' && !classDepths.length && previous?.value !== ')' && (index === 0 || [';', '{', '}'].includes(previous?.value))) {
      let cursor = index + 1, kind = 'class';
      if (lower(tokens[cursor]?.value ?? '') === 'function') { kind = 'function'; cursor += 1; }
      else if (lower(tokens[cursor]?.value ?? '') === 'const') { kind = 'const'; cursor += 1; }
      const clauses = [];
      let prefix = '';
      while (cursor < tokens.length && tokens[cursor].value !== ';') {
        const item = tokens[cursor];
        if (item.type === 'name' && tokens[cursor + 1]?.value === '\\' && tokens[cursor + 2]?.value === '{') { prefix = `${item.value.replace(/^\\/u, '')}\\`; cursor += 3; continue; }
        if (item.type === 'name' && /\\$/u.test(item.value)) { cursor += 1; continue; }
        if (item.type === 'name' && lower(item.value) !== 'as') {
          let alias = null;
          if (lower(tokens[cursor + 1]?.value ?? '') === 'as' && tokens[cursor + 2]?.type === 'name') { alias = tokens[cursor + 2].value; cursor += 2; }
          const qualified = `${prefix}${item.value.replace(/^\\/u, '')}`;
          clauses.push({qualified, alias, line: item.line});
        }
        if (item.value === '}') prefix = '';
        cursor += 1;
      }
      if (kind !== 'const') for (const clause of clauses) {
        const segments = clause.qualified.split('\\');
        const local = clause.alias ?? segments.at(-1);
        imports.push({form: kind === 'function' ? 'function-import' : 'class-import', qualified: clause.qualified, specifier: segments.length > 1 ? segments.slice(0, -1).join('\\') : '\\', exportName: segments.at(-1), local, importLine: clause.line, useIndex: index});
      }
      index = cursor;
    }
  }
  if (namespaces > 1) gaps.push({code: 'multiple-namespaces', detail: 'The file declares several namespaces.', lines: [1]});
  const bindings = [];
  const byLocal = new Map();
  for (const item of imports) {
    const key = `${item.form}\0${lower(item.local)}`;
    if (byLocal.has(key)) continue;
    const binding = {...item, operations: new Map(), findings: new Map(), install: {qualified: item.qualified}};
    delete binding.useIndex;
    byLocal.set(key, binding);
    bindings.push(binding);
  }
  for (const binding of bindings) {
    if (namespaces > 1) add(binding.findings, 'multiple-namespaces', binding.importLine);
    if (dynamic !== null) add(binding.findings, 'dynamic-namespace', dynamic);
  }
  const useLines = new Set(imports.map(item => item.importLine));
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type === 'string') {
      for (const binding of bindings) {
        if (token.value.replace(/^\\/u, '').toLowerCase() === binding.qualified.toLowerCase()) add(binding.findings, 'qualified-reference', token.line);
        for (const code of token.interpolation ?? []) if (new RegExp(`(?<![\\w$\\\\])${binding.local}\\s*(?:::|\\()`, 'iu').test(code)) add(binding.findings, 'interpolation-use', token.line);
      }
      continue;
    }
    if (token.type !== 'name') continue;
    const previous = tokens[index - 1], next = tokens[index + 1];
    if (previous?.value === '->' || previous?.value === '?->' || previous?.value === '::') continue;
    const value = token.value;
    for (const binding of bindings) {
      if (value.replace(/^\\/u, '').toLowerCase() === binding.qualified.toLowerCase() && value.includes('\\') && !useLines.has(token.line)) { add(binding.findings, 'qualified-reference', token.line); continue; }
      if (value.includes('\\')) {
        if (!value.startsWith('\\') && lower(value.split('\\')[0]) === lower(binding.local) && binding.form === 'class-import' && !useLines.has(token.line)) add(binding.findings, 'namespace-prefix-use', token.line);
        continue;
      }
      if (lower(value) !== lower(binding.local) || useLines.has(token.line) && isUseClause(tokens, index)) continue;
      classify(binding, tokens, index);
    }
  }
  return {bindings, gaps, functions};
}

function isUseClause(tokens, index) {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    if (tokens[cursor].value === ';' || tokens[cursor].value === '{' && tokens[cursor - 1]?.value !== '\\') return false;
    if (tokens[cursor].type === 'name' && tokens[cursor].value.toLowerCase() === 'use') return true;
  }
  return false;
}

function add(map, key, line) { if (!map.has(key)) map.set(key, new Set()); map.get(key).add(line); }

function classify(binding, tokens, index) {
  const token = tokens[index], previous = tokens[index - 1], next = tokens[index + 1];
  const line = token.line;
  const previousWord = previous?.type === 'name' ? previous.value.toLowerCase() : null;
  if (binding.form === 'function-import') {
    if (previousWord === 'function' || previousWord === 'const') return;
    if (next?.value === '(') {
      if (tokens[index + 2]?.value === '...' && tokens[index + 3]?.value === ')') return add(binding.findings, 'binding-escapes', line);
      return add(binding.operations, '$call', line);
    }
    return;
  }
  // A class import is used only where PHP reads a class name.
  if (previousWord === 'new') {
    if (next?.value === '(' && tokens[index + 2]?.value === '...' && tokens[index + 3]?.value === ')') return add(binding.findings, 'binding-escapes', line);
    return add(binding.operations, '$new', line);
  }
  if (next?.value === '::') {
    const member = tokens[index + 2];
    if (member?.type === 'variable') return add(binding.findings, 'class-constant-read', line);
    if (member?.type === 'name' && member.value.toLowerCase() === 'class') return add(binding.findings, 'binding-escapes', line);
    if (member?.type === 'name' && tokens[index + 3]?.value === '(') {
      if (tokens[index + 4]?.value === '...' && tokens[index + 5]?.value === ')') return add(binding.findings, 'binding-escapes', line);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(member.value)) return add(binding.findings, 'binding-escapes', line);
      return add(binding.operations, member.value, line);
    }
    return add(binding.findings, 'class-constant-read', line);
  }
  if (['instanceof', 'extends', 'implements', 'insteadof'].includes(previousWord)) return add(binding.findings, 'type-use', line);
  if (previousWord === 'function' || previousWord === 'fn' || previousWord === 'const' || previousWord === 'class' || previousWord === 'interface' || previousWord === 'trait' || previousWord === 'enum') return;
  // A type position: followed by a variable (a parameter or property), after `:` in a signature, in `catch (`, or in a union or nullable type.
  if (next?.type === 'variable' || next?.value === '|' || next?.value === '&' && tokens[index + 2]?.type === 'variable' || previous?.value === '?' && tokens[index - 2]?.value !== '?' || previous?.value === '|' || previous?.value === ':' && signatureColon(tokens, index - 1) || previous?.value === '(' && tokens[index - 2]?.type === 'name' && tokens[index - 2].value.toLowerCase() === 'catch')
    return add(binding.findings, 'type-use', line);
  if (CASTS.has(token.value.toLowerCase())) return;
  // Anything else names a constant or a function of the same name, which a class import does not bind.
}

/** True when the `:` at `index` starts a return type (`) : Type`). */
function signatureColon(tokens, index) { return tokens[index - 1]?.value === ')'; }

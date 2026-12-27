// What changed in a file, and which of it ran? What changed is the difference of the two trees that a grammar reads: a node
// that is there on one side only, or the smallest one around what is not alike. Two texts with the same tree differ in form
// alone. No answer says what ran: a call can answer the same because the changed code was never come to, or was left out
// (`a && b`), or because an error came before it. So the code that a guest loads has marks around each value in what changed,
// passed when the value is worked out, and before a statement where nothing in it is a value. A mark says its number.
// The marks go only into the text that is loaded, never into a file of the project; what is compared are the answers of the
// code without them (run-calls.js). Python needs none: it says of each of its instructions where it stands and when it runs.
//
// One reader for all languages: the grammars that the graph reads with. What differs from language to language is where
// statements and values stand and how a mark is written; that is the table below, in the grammars' own words.

import { spawn } from 'node:child_process';
import { grammar, hasError } from '../../../engine/graph/parse.mjs';
import { languageOf, openGraph } from '../../../engine/graph/index.mjs';

/**
 * lists   nodes whose parts are statements, one after another
 * functions, cases   nodes with a body that something else has to come to; a case (or what is done with an error) is in a function
 * lone    [node, field]: a statement that may stand there without brackets
 * values  `node.field` where a value stands that can be handed through a function on its way; `not(n, up, op)`: but for this one
 * skips   of those (or more), the ones that are left out when a decision goes the other way; with `when`, only for these operators
 * chain   the sign after which nothing more is read of a value that is not there
 * asIs    what cannot be handed through, or is another thing then (a function gets its name from where it is written)
 * whole   parts of a list that are no statement of their own; `first`: a statement nothing may come before
 * silent  what is gone when the code runs; `through`: a node that is only its first part then
 * rules   what says how all of the function around it is read
 * throws  how a statement begins that ends the call with an error
 * brings  what takes names from other files; `light`: and does nothing else
 * binds   [node, field or null for its first part]: what gives a name to a value or a class; `members`: what holds the ones of a class
 * mark, value(n): how a mark is written before a statement, and around a value; `there(n)`: around one, passed when it is there;
 * `group(n)`: around what is no value and may be left out
 */
const LANGUAGES = {
  ecma: {
    lists: ['statement_block', 'switch_case', 'switch_default'],
    functions: ['function_declaration', 'generator_function_declaration', 'function_expression', 'function', 'generator_function', 'arrow_function', 'method_definition'],
    cases: ['switch_case', 'switch_default', 'catch_clause'],
    lone: ['if_statement.consequence', 'else_clause.', 'for_statement.body', 'for_in_statement.body', 'while_statement.body', 'do_statement.body', 'with_statement.body'],
    values: ['arguments.', 'array.', 'arrow_function.body', 'assignment_expression.right', 'augmented_assignment_expression.right', 'assignment_pattern.right', 'object_assignment_pattern.right', 'required_parameter.value', 'field_definition.value', 'public_field_definition.value', 'await_expression.', 'binary_expression.left', 'binary_expression.right', 'computed_property_name.', 'for_in_statement.right', 'pair.value', 'parenthesized_expression.', 'return_statement.', 'sequence_expression.', 'sequence_expression.left', 'sequence_expression.right', 'spread_element.', 'subscript_expression.index', 'subscript_expression.object', 'member_expression.object', 'switch_case.value', 'template_substitution.', 'ternary_expression.condition', 'ternary_expression.consequence', 'ternary_expression.alternative', 'throw_statement.', 'unary_expression.argument', 'variable_declarator.value', 'yield_expression.', 'jsx_expression.'],
    not: (n, up) => {
      if (up.type === 'binary_expression' && n.type === 'private_property_identifier') return true;
      if (up.type === 'unary_expression') return ['typeof', 'delete'].includes(up.kids[0].text);
      if (up.type === 'parenthesized_expression') { let at = up; while (at.up?.type === 'parenthesized_expression') at = at.up; return at.field === 'function' || (at.up?.type === 'unary_expression' && ['typeof', 'delete'].includes(at.up.kids[0].text)); }
      // (What is left out of `a?.b.c` when there is no a would be asked for.)
      return n.field === 'object' && !!chainOf(n, '?.');
    },
    skips: ['binary_expression.right', 'augmented_assignment_expression.right', 'ternary_expression.consequence', 'ternary_expression.alternative', 'assignment_pattern.right', 'object_assignment_pattern.right', 'required_parameter.value'], when: ['&&', '||', '??', '&&=', '||=', '??='],
    chain: '?.', top: true,
    asIs: ['arrow_function', 'function_expression', 'function', 'generator_function', 'class', 'statement_block', 'spread_element', 'super', 'import'],
    whole: ['function_declaration', 'generator_function_declaration', 'function_signature', 'empty_statement'],
    silent: ['type_annotation', 'type_arguments', 'type_parameters', 'interface_declaration', 'type_alias_declaration', 'ambient_declaration', 'function_signature', 'abstract_method_signature', 'method_signature', 'implements_clause', 'type_predicate_annotation', 'asserts_annotation', 'override_modifier', 'optional_chain_type'],
    through: ['as_expression', 'satisfies_expression', 'non_null_expression'],
    throws: /^throw\b/, brings: ['import_statement'],
    binds: ['variable_declarator.name', 'field_definition.property', 'public_field_definition.name', 'class_declaration.name', 'class.name', 'enum_declaration.name'], members: ['class_declaration', 'class'],
    mark: (n) => `__wrkrRan(${n});`, value: (n) => [`__wrkrRan(${n},`, ')'], there: (n) => [`__wrkrRan.there(${n},`, ')'],
  },
  python: {
    functions: ['function_definition', 'lambda'], rules: ['global_statement', 'nonlocal_statement'],
    brings: ['import_statement', 'import_from_statement', 'future_import_statement'],
    binds: ['assignment.left', 'class_definition.name'], members: ['class_definition'],
  },
  go: {
    lists: ['block', 'expression_case', 'type_case', 'default_case', 'communication_case'],
    functions: ['function_declaration', 'method_declaration', 'func_literal'],
    cases: ['expression_case', 'type_case', 'default_case', 'communication_case'],
    lone: ['if_statement.alternative'],
    // (No other: a number that is written there takes its type from where it stands.)
    values: ['binary_expression.right'], not: (n, up, op) => !['&&', '||'].includes(op), skips: ['binary_expression.right'], when: ['&&', '||'],
    whole: ['empty_statement', 'fallthrough_statement'], throws: /^panic\(/, brings: ['package_clause', 'import_declaration'], light: true,
    binds: ['const_spec.name', 'var_spec.name', 'type_spec.name'], members: [],
    mark: (n) => `wrkrran.WrkrRan(${n});`, value: (n, op) => [op === '&&' ? `(wrkrran.WrkrRan(${n}) && (` : `(!wrkrran.WrkrRan(${n}) || (`, '))'],
    // (Where the marks are kept: guest-go.js puts it there.)
    needs: ['package_clause', '; import wrkrran "os"'],
  },
  java: {
    lists: ['block', 'constructor_body', 'switch_block_statement_group'],
    functions: ['method_declaration', 'constructor_declaration', 'compact_constructor_declaration', 'lambda_expression'],
    cases: ['switch_block_statement_group', 'switch_rule', 'catch_clause'],
    lone: ['if_statement.consequence', 'if_statement.alternative', 'for_statement.body', 'enhanced_for_statement.body', 'while_statement.body', 'do_statement.body'],
    values: ['argument_list.', 'array_access.index', 'array_initializer.', 'assignment_expression.right', 'binary_expression.left', 'binary_expression.right', 'cast_expression.value', 'condition.', 'enhanced_for_statement.value', 'parenthesized_expression.', 'return_statement.', 'ternary_expression.condition', 'ternary_expression.consequence', 'ternary_expression.alternative', 'throw_statement.', 'unary_expression.operand', 'variable_declarator.value', 'yield_statement.'],
    // (The names that a pattern gives are for what comes after it, and would be lost.)
    not: (n) => some(n, (x) => x.type === 'instanceof_expression' && x.kids.some((k) => ['name', 'pattern'].includes(k.field))),
    skips: ['binary_expression.right', 'ternary_expression.consequence', 'ternary_expression.alternative', 'lambda_expression.body'], when: ['&&', '||'],
    asIs: ['lambda_expression', 'method_reference', 'array_initializer', 'null_literal', 'block'],
    whole: ['class_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration'], first: ['explicit_constructor_invocation'],
    throws: /^throw\b/, brings: ['package_declaration', 'import_declaration'], light: true,
    binds: ['variable_declarator.name', 'class_declaration.name', 'enum_declaration.name', 'record_declaration.name', 'enum_constant.name'], members: ['class_declaration', 'enum_declaration', 'record_declaration', 'interface_declaration'],
    mark: (n) => `wrkr.Ran.at(${n});`, value: (n) => [`wrkr.Ran.at(${n}, `, ')'],
  },
  ruby: {
    lists: ['body_statement', 'block_body', 'then', 'else', 'do', 'begin', 'ensure', 'parenthesized_statements'],
    functions: ['method', 'singleton_method', 'block', 'do_block'],
    cases: ['when', 'in_clause', 'rescue'], lone: [],
    values: ['argument_list.', 'array.', 'assignment.right', 'method.body', 'singleton_method.body', 'binary.left', 'binary.right', 'conditional.condition', 'conditional.consequence', 'conditional.alternative', 'element_reference.', 'elsif.condition', 'if.condition', 'interpolation.', 'keyword_parameter.value', 'operator_assignment.right', 'optional_parameter.value', 'pair.value', 'rescue_modifier.handler', 'unary.operand', 'unless.condition', 'while.condition', 'until.condition', 'case.value', 'if_modifier.condition', 'unless_modifier.condition', 'while_modifier.condition', 'until_modifier.condition'],
    not: (n, up, op) => (up.type === 'binary' && op === '=~') || (up.type === 'unary' && op === 'defined?') || (up.type === 'element_reference' && n.field === 'object'),
    skips: ['binary.right', 'operator_assignment.right', 'conditional.consequence', 'conditional.alternative', 'if_modifier.body', 'unless_modifier.body', 'while_modifier.body', 'until_modifier.body', 'rescue_modifier.handler', 'elsif.condition', 'optional_parameter.value', 'keyword_parameter.value'], when: ['&&', '||', 'and', 'or', '&&=', '||='],
    chain: '&.', top: true,
    asIs: ['block_argument', 'splat_argument', 'hash_splat_argument', 'pair', 'right_assignment_list', 'lambda', 'body_statement', 'return', 'next', 'break', 'redo', 'retry'],
    whole: ['rescue', 'else', 'ensure', 'when', 'in_clause', 'empty_statement', 'heredoc_body'], throws: /^raise\b/, brings: ['call'], bringing: /^(?:require|require_relative|load|autoload)\b/,
    binds: ['assignment.left', 'class.name', 'module.name'], members: ['class', 'module'],
    mark: (n) => `::Wrkr.ran(${n});`, value: (n) => [` ::Wrkr.ran(${n}, (`, '))'], there: (n) => [` ::Wrkr.there(${n}, (`, '))'], group: (n) => [`(::Wrkr.ran(${n});`, ')'],
  },
  php: {
    lists: ['compound_statement', 'colon_block', 'case_statement', 'default_statement'],
    functions: ['function_definition', 'method_declaration', 'anonymous_function_creation_expression', 'arrow_function'],
    cases: ['case_statement', 'default_statement', 'catch_clause'],
    lone: ['if_statement.body', 'else_if_clause.body', 'else_clause.body', 'foreach_statement.body', 'for_statement.body', 'while_statement.body', 'do_statement.body'],
    values: ['argument.', 'array_element_initializer.', 'arrow_function.body', 'assignment_expression.right', 'augmented_assignment_expression.right', 'binary_expression.left', 'binary_expression.right', 'cast_expression.value', 'conditional_expression.condition', 'conditional_expression.body', 'conditional_expression.alternative', 'echo_statement.', 'match_condition_list.', 'match_conditional_expression.return_expression', 'match_default_expression.return_expression', 'parenthesized_expression.', 'return_statement.', 'throw_expression.', 'unary_op_expression.argument'],
    // (What is given to a function may be one it writes to, and what is asked for with `??` need not be there.)
    not: (n, up, op) => (up.type === 'argument' && /^(?:variable_name|dynamic_variable_name|(?:nullsafe_)?member_access_expression|scoped_property_access_expression|subscript_expression)$/.test(n.type)) || (up.type === 'binary_expression' && ((op === '??' && n.field === 'left') || (op === 'instanceof' && n.field === 'right'))),
    skips: ['binary_expression.right', 'augmented_assignment_expression.right', 'conditional_expression.body', 'conditional_expression.alternative', 'match_conditional_expression.return_expression', 'match_default_expression.return_expression', 'match_condition_list.', 'else_if_clause.condition', 'simple_parameter.default_value', 'property_promotion_parameter.default_value'], when: ['&&', '||', '??', 'and', 'or', '??='],
    chain: '?->',
    asIs: ['anonymous_function_creation_expression', 'arrow_function', 'throw_expression', 'by_ref', 'variadic_unpacking', 'variadic_placeholder', 'name', 'sequence_expression'],
    whole: ['function_definition', 'class_declaration', 'interface_declaration', 'trait_declaration', 'enum_declaration', 'empty_statement', 'text_interpolation'], throws: /^throw\b/, brings: ['namespace_definition', 'namespace_use_declaration', 'php_tag'], light: true,
    binds: ['const_element.', 'property_element.', 'class_declaration.name', 'trait_declaration.name', 'enum_declaration.name'], members: ['class_declaration', 'trait_declaration', 'enum_declaration', 'interface_declaration'],
    mark: (n) => `\\Wrkr\\ran(${n});`, value: (n) => [`\\Wrkr\\ran(${n}, `, ')'], there: (n) => [`\\Wrkr\\there(${n}, `, ')'],
  },
};
// What a case or a handler begins with before its first statement, by the names of the grammars' fields.
const HEAD = new Set(['value', 'type', 'communication', 'pattern', 'exceptions', 'variable', 'parameters', 'parameter', 'guard', 'name']);
const COMMENT = /comment$/;

const placeOf = (n) => `${n.up?.type}.${n.field}`;
const some = (n, is) => is(n) || n.kids.some((k) => some(k, is));
const leaves = (n) => (n.kids.length ? n.kids.flatMap(leaves) : [n]);
const above = (n, is) => { let at = n.up; while (at && !is(at)) at = at.up; return at ?? null; };
/** What stands before the last sign of a chain, on the way down from a node: `a` in `a?.b.c`. Null when there is none. */
function chainOf(n, sign) {
  for (let at = n; at; at = at.kids.find((k) => ['object', 'function', 'receiver'].includes(k.field))) if (at.kids.some((k) => k.text === sign || k.kids[0]?.text === sign)) return at;
  return null;
}
/** The operator of a node with two sides. */
const operatorOf = (up) => (up.kids.find((k) => k.field === 'operator') ?? up.kids.find((k) => !k.named))?.text;

// ---- the trees ----

/** The grammar for one file. (TypeScript has two: `<T>x` is a cast in one and an element in the other.) */
const readerOf = (lang, path) => grammar(lang !== 'ecma' ? lang : /\.[cm]?ts$/.test(path) ? 'typescript' : /\.tsx$/.test(path) ? 'tsx' : 'javascript');

/**
 * A tree of plain objects, without comments and what is gone when the code runs: { type, named, field, start, end, line, to,
 * column, text (of one without parts), kids, up, id }. Two with the same `id` say the same. `ids`: shared by what is compared.
 */
function treeOf(root, text, L, ids) {
  const idOf = (key) => ids.get(key) ?? ids.set(key, ids.size + 1).get(key), silent = new Set(L.silent), through = new Set(L.through);
  const build = (at, up) => {
    const c = at.currentNode, n = { type: c.type, named: typeof c.isNamed === 'function' ? c.isNamed() : c.isNamed, field: at.currentFieldName ?? '', start: c.startIndex, end: c.endIndex, line: c.startPosition.row + 1, to: c.endPosition.row + 1, column: c.startPosition.column, endColumn: c.endPosition.column, kids: [], up };
    if (n.type === 'optional_parameter') n.type = 'required_parameter';   // (whether a type lets it be left out is gone)
    let from = n.start, line = n.line;
    // (What stands between the parts and is none of them is a part too: nothing of a text goes missing.)
    const between = (to) => { const t = text.slice(from, to), said = t.replace(/\\\r?\n/g, ' ').trim(); if (said) n.kids.push({ type: '', named: false, field: '', start: from, end: to, line, to: line, column: 0, endColumn: 0, text: said, kids: [], up: n, id: idOf(said) }); line += t.split('\n').length - 1; };
    if (at.gotoFirstChild()) {
      do {
        const k = at.currentNode;
        between(k.startIndex);
        from = k.endIndex;
        line = k.endPosition.row + 1;
        if (COMMENT.test(k.type) || (silent.size && (silent.has(k.type) || (k.type === 'accessibility_modifier' && !/_parameter$/.test(n.type)) || (/^[?]$|^(?:readonly|declare|abstract)$/.test(k.type) && n.type !== 'ternary_expression') || (k.type === '!' && n.type !== 'unary_expression'))) || (k.endIndex > k.startIndex && !text.slice(k.startIndex, k.endIndex).trim() && !(typeof k.isNamed === 'function' ? k.isNamed() : k.isNamed))) continue;
        n.kids.push(build(at, n));
      } while (at.gotoNextSibling());
      at.gotoParent();
      between(n.end);
    }
    if (through.has(n.type) && n.kids.length) { const [is] = n.kids; Object.assign(is, { field: n.field, up }); return is; }
    if (!n.kids.length) n.text = text.slice(n.start, n.end);
    n.id = idOf(n.kids.length ? `${n.type}(${n.kids.map((k) => `${k.field}:${k.id}`).join(' ')})` : `${n.type} ${n.text}`);
    return n;
  };
  return build(root.walk(), null);
}

/** Both texts of a file as trees, or null when one cannot be read. */
async function read(path, L, texts) {
  const parse = await readerOf(languageOf(path), path), ids = new Map(), out = [];
  for (const text of texts) if (!parse(text, (root) => { if (hasError(root)) return false; out.push(treeOf(root, text, L, ids)); return true; })) return null;
  return out;
}

// (Of two longer lists, all that stands in them counts as changed.)
const MOST_PAIRS = 4_000_000;
/** The longest row of pairs, in order, of what is alike in two lists by `key`: [[i, j]]. */
function alike(a, b, key) {
  const x = a.map(key), y = b.map(key), long = Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1)), out = [];
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) long[i][j] = x[i] === y[j] ? long[i + 1][j + 1] + 1 : Math.max(long[i + 1][j], long[i][j + 1]);
  for (let i = 0, j = 0; i < x.length && j < y.length;) if (x[i] === y[j]) out.push([i++, j++]); else if (long[i + 1][j] >= long[i][j + 1]) i++; else j++;
  return out;
}
/** The lines of a node between which a part of its other version would stand: behind what is before it there. */
function gapOf(n, other) {
  const { kids } = n.up;
  for (let i = kids.indexOf(n) - 1; i >= 0; i--) { const at = other.kids.findLastIndex((k) => k.id === kids[i].id); if (at >= 0) return [other.kids[at].to, other.kids[at + 1]?.line ?? other.to]; }
  return [other.line, other.kids[0]?.line ?? other.line];
}
const nameIn = (n) => n.kids.find((k) => k.field === 'name')?.id ?? '';

/** What is not alike in two trees: [[node or null, node or null, [from, to] in lines where it would stand]], the smallest ones. */
function difference(a, b, L, out = []) {
  if (a.id === b.id) return out;
  if (a.type !== b.type || !a.kids.length || !b.kids.length) { out.push([a, b]); return out; }
  const from = out.length, rest = [a.kids, b.kids], left = [[], []];
  let first = 0, last = 0;
  while (first < Math.min(rest[0].length, rest[1].length) && rest[0][first].id === rest[1][first].id) first++;
  while (last < Math.min(rest[0].length, rest[1].length) - first && rest[0].at(-1 - last).id === rest[1].at(-1 - last).id) last++;
  const [p, q] = rest.map((l) => l.slice(first, l.length - last));
  if (p.length * q.length > MOST_PAIRS) { out.push([a, b]); return out; }
  /** What is left between two pairs that are alike: by what it is and its name, then by its place, then alone. */
  const gaps = (pairs, x, y, then) => { let i = 0, j = 0; for (const [m, n] of [...pairs, [x.length, y.length]]) { then(x.slice(i, m), y.slice(j, n)); [i, j] = [m + 1, n + 1]; } };
  let whole = false;
  const alone = (x, y) => {
    while (x.length && y.length && (x[0].named && y[0].named ? x[0].type === y[0].type || (x[0].field && x[0].field === y[0].field) : !x[0].named && !y[0].named)) {
      const [m, n] = [x.shift(), y.shift()];
      if (!m.named) whole = true; else difference(m, n, L, out);
    }
    left[0].push(...x);
    left[1].push(...y);
  };
  gaps(alike(p, q, (n) => n.id), p, q, (x, y) => {
    const same = alike(x, y, (n) => (n.named && n.kids.length ? `${n.type} ${nameIn(n)}` : n.id));
    gaps(same, x, y, alone);
    for (const [m, n] of same) difference(x[m], y[n], L, out);
  });
  for (const [i, side] of left.entries()) for (const n of side.filter((x) => x.named)) out.push(i ? [null, n, gapOf(n, a)] : [n, null, gapOf(n, b)]);
  // (A sign that comes or goes with a part, as a comma does, says nothing of its own; any other is the node around it.)
  const come = left.flat();
  if (whole || out.length === from || (come.length && !come.some((n) => n.named))) { out.length = from; out.push([a, b]); }
  // What says how the whole function is read changes all of it.
  for (const x of out.slice(from)) if (x.some((n) => n && ruling(n, L))) { out.length = from; const up = [a, b].map((n) => (L.functions.includes(n.type) ? n : above(n, (y) => L.functions.includes(y.type)) ?? n)); out.push(up); break; }
  return out;
}
/** Does it say how the code around it is read? (Of all the texts that stand alone, the language knows one.) */
const directive = (n) => n.type === 'expression_statement' && n.kids[0]?.type === 'string' && /^(['"])use strict\1$/.test(leaves(n.kids[0]).map((x) => x.text).join(''));
const ruling = (n, L) => !!L.rules?.includes(n.type) || directive(n) || (n.up && directive(n.up)) || (n.up?.up && directive(n.up.up));

/**
 * What changed in a file: { sides: [of base, of head] as `markSide` wants them, ranges: { base, head: a place for each change on
 * either side, [from, to] in lines, lines: { base, head: those where something stands } } }, or null when it cannot be read.
 */
export async function changesIn(path, texts) {
  const L = LANGUAGES[languageOf(path)], trees = L && await read(path, L, texts);
  if (!trees) return null;
  const pairs = trees[0].id === trees[1].id ? [] : difference(...trees, L), ranges = { base: [], head: [], lines: { base: [], head: [] } };
  for (const [a, b, where] of pairs) for (const [side, n] of [['base', a], ['head', b]]) {
    const range = n ? [n.line, n.to] : where;
    ranges[side].push(range);
    if (n) ranges.lines[side].push(range);
  }
  return { ranges, sides: trees.map((tree, i) => ({ path, text: texts[i], tree, changed: pairs.map((p) => p[i]).filter(Boolean) })) };
}

// ---- where it ran ----

/** Of the lines of one file, those whose code did not all run: [line]. (`ran`: the numbers that were said.) */
export const notRun = (lines, ran) => [...lines].filter(([, x]) => x.marks.some((n) => !ran.has(n))).map(([l]) => l).sort((a, b) => a - b);

/** Where a name of the file itself is read in its functions, as the graph reads them: Set of `line name`, and `line class.name` for what a class holds. */
async function readsIn(path, text) {
  const graph = await openGraph([{ path, text: text.replace(/\r\n/g, '\n') }]), mod = graph.resolver.file(path), out = new Set(), bare = (n) => String(n).replace(/^[$@]+/, '');
  const walk = (x, hidden, cls) => {
    for (const e of x.refs ?? []) {
      if (e.k === 'name' || e.k === 'const') { if (e.o) { out.add(`${e.line} ${bare(e.o.n)}.${bare(e.n)}`); } else if (!hidden.has(e.n)) { out.add(`${e.line} ${bare(e.n)}`); if (cls) out.add(`${e.line} ${cls}.${bare(e.n)}`); } }
      if (e.k === 'attr') { out.add(`${e.line} ${e.o?.k === 'name' && e.o.n !== x.params?.find((p) => p.self)?.n ? bare(e.o.n) : cls}.${bare(e.n)}`); if (e.o?.k === 'name' && !hidden.has(e.o.n)) out.add(`${e.line} ${bare(e.o.n)}`); }
    }
    for (const y of [...(x.fns ?? []), ...(x.lambdas ?? [])]) walk(y, new Set([...hidden, ...graph.resolver.table(y).keys()]), cls);
    for (const c of x.classes ?? []) walk(c, hidden, c.name);
  };
  if (mod) walk(mod, new Set(), null);
  return out;
}

/**
 * The marks of one side of a changed file, numbered from `from` on; `other`: names it brings that stand for something else now; `python`: the one that runs the project:
 * { text (with the marks in it), at (for Python: [number, line, column, line, column] of an instruction),
 * lines: Map(line -> { marks: [number], loads, names, blind }), reads: Map(name -> [number]), throws: [number], brought: [name], next }.
 * `loads`: something on it is outside every function, and is done when the file is loaded, `names`: what is worked out from it;
 * `blind`: something on it no mark can tell. Null when the file cannot be read with the marks.
 */
export async function markSide({ path, text, tree, changed }, { from = 1, other = [], python = 'python' } = {}) {
  const lang = languageOf(path), L = LANGUAGES[lang], lines = new Map(), reads = new Map(), throws = [], brought = new Set(), puts = [], units = new Map();
  let next = from;
  const bringing = (n) => !!L.brings?.includes(n.type) && (!L.bringing || L.bringing.test(text.slice(n.start, n.end)));
  const functionOf = (n) => above(n, (x) => L.functions.includes(x.type));
  const nameOf = (n) => (n.text ?? '').replace(/^[$@]+/, '');

  // ---- names: what is worked out outside the functions, and who reads it ----
  const bound = (n) => {   // (what gives a name to the value a node is in: { of: the class it is in, names }, or null)
    const at = above({ up: n }, (x) => L.binds.some((b) => b.startsWith(`${x.type}.`)));
    if (!at) return null;
    const [, field] = L.binds.find((b) => b.startsWith(`${at.type}.`)).split('.'), name = at.kids.find((k) => k.field === field && k.named), cls = above(at, (x) => L.members.includes(x.type));
    return { at, cls: cls && nameOf(leaves(cls.kids.find((k) => k.field === 'name') ?? cls).at(-1)), names: name ? leaves(name).filter((x) => /identifier|name|constant|variable/.test(x.type)).map(nameOf) : [] };
  };
  const full = ({ cls, names }) => names.map((n) => (cls ? `${cls}.${n}` : n));
  const outside = [], read = changed.length || other.length ? await readsIn(path, text) : new Set();
  const look = (n) => { if (L.functions.includes(n.type)) return; if (!n.kids.length && n.type) outside.push(n); n.kids.forEach(look); };
  /** These names, and those whose values are worked out from them. */
  const workedOut = (names) => {
    if (!outside.length) look(tree);
    const all = new Set(names);
    for (const name of all) for (const leaf of outside) { const b = nameOf(leaf) === name.split('.').pop() && bound(leaf); if (b && !leaf.up.kids.some((k) => k === leaf && leaf.up === b.at && k.field === 'name')) for (const x of full(b)) all.add(x); }
    return all;
  };

  // ---- units: what runs as one, and has a number once something that changed is in it ----
  const put = (place, what, far = Infinity, after = false) => puts.push({ place, what, far, after });   // (far: where what it opens closes, or what it closes opened)
  const pair = (n, [a, b]) => { put(n.start, a, n.end); put(n.end, b, n.start, true); };
  const unit = (kind, node, place) => {
    const key = `${kind} ${node.start} ${node.end}`;
    if (!units.has(key)) {
      units.set(key, next);
      place(next);
      for (let at = node; at && !L.functions.includes(at.type); at = at.up) if (L.throws.test(text.slice(at.start, at.start + 9))) { throws.push(next); break; }
      next++;
    }
    return units.get(key);
  };
  const before = (n) => unit('before', n, (k) => put(n.start, L.mark(k)));
  /** Where the statements of a node with a body begin: passed when it is come to. Null: no mark can stand there. */
  const entered = (node) => {
    const body = L.lists.includes(node.type) ? node : node.kids.find((k) => k.field === 'body') ?? node.kids.findLast((k) => L.lists.includes(k.type));
    if (body && !L.lists.includes(body.type)) return wraps(body) ? unit('around', body, (k) => pair(body, L.value(k))) : null;
    if (!body) { const end = node.kids.at(-1); return lang === 'ruby' && end?.type === 'end' ? unit('in', node, (k) => put(end.start, `;${L.mark(k)}nil;`)) : null; }
    const all = body.kids.filter((k) => k.named && !(body === node && HEAD.has(k.field)) && !/^(?:switch_label|pattern|exceptions|exception_variable)$/.test(k.type));
    // (What a file or a function says first of itself stays first: `use strict`, the call of the constructor above.)
    const first = all.find((k) => !L.first?.includes(k.type) && !(lang === 'ecma' && k.type === 'expression_statement' && k.kids[0]?.type === 'string'));
    if (first) return before(first);
    if (all.length) return unit('in', body, (k) => put(all.at(-1).end, `;${L.mark(k)}`));
    return text[body.start] === '{' ? unit('in', body, (k) => put(body.start + 1, L.mark(k))) : null;
  };
  const wraps = (n) => n.named && L.values.includes(placeOf(n)) && !L.asIs?.includes(n.type) && !L.not?.(n, n.up, operatorOf(n.up));
  const skipped = (n) => !!n.up && L.skips.includes(placeOf(n)) && (!/^(?:binary|augmented_assignment|operator_assignment)/.test(n.up.type) || L.when.includes(operatorOf(n.up)));
  const stands = (n) => L.lists.includes(n.up?.type) && n.named && !HEAD.has(n.field) && !L.whole.includes(n.type) && !L.first?.includes(n.type) && !L.lists.includes(n.type) && n.type !== 'switch_label' && !directive(n);
  /** The unit a node is in: the smallest value around it, else the statement. Null when no mark can tell; `top`: it is in no function. */
  const unitOf = (leaf, top) => {
    for (let n = leaf; n.up; n = n.up) {
      if (wraps(n)) return unit('around', n, (k) => pair(n, L.value(k, operatorOf(n.up))));
      // (What comes after `?.` is come to when there is something before it.)
      const chain = L.chain && !['object', 'function', 'receiver'].includes(n.field) && ['member_expression', 'subscript_expression', 'call_expression', 'call', 'nullsafe_member_access_expression', 'nullsafe_member_call_expression'].includes(n.up.type) && chainOf(n.up, L.chain);
      if (chain) { const of = chain.kids.find((k) => ['object', 'function', 'receiver'].includes(k.field)); return of.type === 'super' || (of.field === 'function' && /^(?:member|subscript)_/.test(of.type)) ? null : unit('there', of, (k) => pair(of, L.there(k))); }
      if (skipped(n)) return L.group ? unit('group', n, (k) => pair(n, L.group(k))) : null;
      if (top) continue;
      if (L.lone.includes(placeOf(n)) && n.named && !L.lists.includes(n.type)) return unit('before', n, (k) => pair(n, [`{${L.mark(k)}`, '}']));
      if (stands(n) && !L.functions.includes(n.type)) return before(n);
      if (L.functions.includes(n.type) || L.cases.includes(n.type)) return entered(n);
    }
    return top ? 0 : null;
  };

  // Python: its own instructions.
  const own = lang === 'python' && changed.length + other.length ? await instructionsOf(text, python) : null, at = [];
  if (lang === 'python' && !own && changed.length + other.length) return null;
  const bytes = own && text.replace(/\r\n/g, '\n').split('\n'), columnOf = (l, c) => Buffer.byteLength(bytes[l - 1].slice(0, c));
  const spanOf = (n) => (n.span ??= [n.line, columnOf(n.line, n.column), n.to, columnOf(n.to, n.endColumn)]);
  const later = (a, b, c, d) => a > c || (a === c && b >= d), holds = ([a, b, c, d], g) => later(g[0], g[1], a, b) && later(c, d, g[2], g[3]);
  const numberOf = (g) => { if (!units.has(g)) { units.set(g, next); at.push([next, ...g.slice(0, 4)]); if (/^\s*raise\b/.test(bytes[g[0] - 1])) throws.push(next); next++; } return units.get(g); };
  const entry = (f) => { const body = f.kids.find((k) => k.field === 'body'); return own.filter((g) => g[4] && holds(spanOf(body), g)).slice(0, 1); };
  /** The function that a node is no part of the body of, but of what is written around that: { of, at: which part }. */
  const signOf = (n) => {
    for (let at = n; at?.up; at = at.up) {
      if (at.type === 'decorator') { const of = at.up.kids.find((k) => k.field === 'definition'); if (L.functions.includes(of.type)) return { of, at }; }
      if (L.functions.includes(at.up.type)) return at.field === 'body' ? null : { of: at.up, at };
    }
    return null;
  };
  /** The instructions of a node, or of the smallest one around it that has some of its own: [[line, column, line, column, in a function?]]. */
  const within = (node) => {
    let l = own.filter((g) => holds(spanOf(node), g));
    for (let n = node; !l.length && n; n = n.up) {
      if (n !== node && L.functions.includes(n.type)) return entry(n);
      l = own.filter((g) => holds(spanOf(n), g) && !n.kids.some((k) => holds(spanOf(k), g)));
    }
    return l;
  };

  const lineAt = (l) => lines.get(l) ?? lines.set(l, { marks: new Set(), loads: false, blind: false, names: new Set() }).get(l);
  const used = (name) => { if (!outside.length) look(tree); return some(tree, (x) => !x.kids.length && nameOf(x) === name && /identifier|name|constant/.test(x.type) && !above(x, bringing)); };
  /** Something that is done when the file is loaded: what it is called, and what comes of that. (`first`: only its first line is meant.) */
  const loads = (leaf, first = false) => {
    const brings = bringing(leaf) ? leaf : above(leaf, bringing);
    let names;
    if (brings) {
      const words = leaves(brings).filter((n) => n.named && n.type !== 'php_tag').map((n) => n.text.replace(/["';]/g, '').split(/[/.\\]/).pop());
      for (const n of words) brought.add(n);
      const all = names = L.light ? words : leaves(brings).filter((x) => /identifier|name|constant/.test(x.type)).map(nameOf);
      // (A language that only gives a name here does nothing for one that nobody uses; TypeScript leaves the whole of it out.)
      if (all.length && (L.light || /\.[cm]?tsx?$/.test(path)) && !all.some(used)) return;
    } else names = full(bound(leaf) ?? { names: [] });
    for (let l = leaf.line; l <= (first || leaf.kids.length ? leaf.line : leaf.to); l++) { const x = lineAt(l); x.loads = true; for (const n of workedOut(names)) x.names.add(n); }
  };
  for (const node of changed) {
    if (own) {
      const note = (line, l) => { for (const g of l) lineAt(line).marks.add(numberOf(g)); }, sign = signOf(node);
      // (What is above a function is in every call of it. A default is worked out when the function is made: whether a call uses it, nothing says.)
      if (sign) { if (own.some((g) => holds(spanOf(node), g)) && sign.at.type !== 'decorator') lineAt(node.line).blind = true; else note(node.line, entry(sign.of)); continue; }
      const all = within(node);
      if (!all.length) loads(node);
      for (const g of all) {
        let n = node;
        for (let k = node; k; k = n.kids.find((x) => holds(spanOf(x), g))) n = k;
        const made = signOf(n);
        if (g[4] || !(made || L.functions.includes(n.type))) note(g[0], [g]);
        if (g[4]) continue;
        if (made) lineAt(g[0]).blind ||= made.at.type !== 'decorator'; else if (!L.functions.includes(n.type)) loads(n, true);
      }
      continue;
    }
    // (What has a name or a value, and the node as a whole: its signs do nothing that these do not.)
    for (const leaf of new Set([...leaves(node).filter((x) => x.named || !x.up?.kids.some((k) => k.named)), ...(node.up ? [node] : [])])) {
      const top = !functionOf({ up: leaf }) && !(lang === 'ecma' && ['field_definition.value', 'public_field_definition.value'].includes(placeOf(above({ up: leaf }, (x) => x.field === 'value' && /field_definition$/.test(x.up?.type) && !x.up.kids.some((k) => k.text === 'static')) ?? leaf)));
      const n = top && (!L.top || above(leaf, bringing) || bringing(leaf)) ? 0 : unitOf(leaf, top);
      if (top) loads(leaf);
      if (top && !lines.has(leaf.line)) continue;
      for (let l = leaf.line; l <= (leaf.kids.length ? leaf.line : leaf.to); l++) { const x = lineAt(l); if (n) x.marks.add(n); else if (n === null) x.blind = true; }
    }
  }
  // Where a function reads one of the names.
  const wanted = new Set([...lines.values()].flatMap((x) => [...x.names]));
  for (const n of workedOut(other)) wanted.add(n);
  if (wanted.size) for (const leaf of leaves(tree)) {
    if (!functionOf(leaf) || !leaf.text) continue;
    const name = nameOf(leaf), type = leaf.type === 'type_identifier';
    for (const w of wanted) {
      if (w.split('.').pop() !== name || !(type || read.has(`${leaf.line} ${w}`))) continue;
      const all = own ? within(leaf).filter((g) => g[4]).map(numberOf) : [unitOf(leaf, false)].filter(Boolean);
      for (const n of all) (reads.get(w) ?? reads.set(w, new Set()).get(w)).add(n);
    }
  }
  const said = { lines: new Map([...lines].map(([l, x]) => [l, { ...x, marks: [...x.marks], names: [...x.names] }])), reads: new Map([...reads].map(([k, x]) => [k, [...x]])), throws, brought: [...brought], next };
  if (own || !puts.length) return { text, at, ...said };
  if (L.needs) put(tree.kids.find((x) => x.type === L.needs[0]).end, L.needs[1]);
  // (At one place, what closes comes before what opens, and of two the one that keeps the brackets in order.)
  let out = '', done = 0;
  for (const p of puts.sort((x, y) => x.place - y.place || Number(y.after) - Number(x.after) || (x.far === y.far ? 0 : y.far - x.far))) { out += text.slice(done, p.place) + p.what; done = p.place; }
  out += text.slice(done);
  if (!(await readerOf(lang, path))(out, (root) => !hasError(root))) { if (process.env.WRKR_DEBUG) console.error(`marks: ${path} does not read with them:\n${out}`); return null; }
  return { text: out, at, ...said };
}

// Where each instruction of a Python text stands, and whether it is one of a function (3.12 and later say it when they run).
const INSTRUCTIONS = `import json, sys, types
out = set()
def walk(code):
    for l, e, c, d in code.co_positions():
        if l and None not in (e, c, d) and (l, c) != (e, d):
            out.add((l, c, e, d, bool(code.co_flags & 1)))
    for x in code.co_consts:
        if isinstance(x, types.CodeType):
            walk(x)
if hasattr(sys, 'monitoring'):
    walk(compile(sys.stdin.buffer.read(), 'a.py', 'exec', dont_inherit=True))
    print(json.dumps(sorted(out)))
`;
const instructionsOf = (text, python) => new Promise((done) => {
  const p = spawn(python, ['-W', 'ignore', '-c', INSTRUCTIONS], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  let out = '';
  p.stdout.on('data', (x) => { out += x; });
  p.on('error', () => done(null));
  p.on('close', () => { try { done(JSON.parse(out)); } catch { done(null); } });
  p.stdin.on('error', () => {});
  p.stdin.end(text);
});

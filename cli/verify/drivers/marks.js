// Which of the changed lines ran? No answer says that: a call can answer the same because the changed line was never
// come to. So the code that a guest loads has a mark wherever the running of a changed line begins: the first statement of
// a function, each statement, each side of a decision written in one line. A mark says its number when it is passed.
// The marks go only into the text that is loaded, never into a file of the project.
//
// One reader for all languages: the grammars that the graph reads with. What differs from language to language is where
// statements stand and how a mark is written; that is the table below, in the grammars' own words.

import { field, grammar, hasError, kids, named } from '../../../engine/graph/parse.mjs';
import { languageOf } from '../../../engine/graph/index.mjs';

/**
 * lists   nodes whose parts are statements, one after another
 * functions, cases   nodes with a body that something else has to come to; a case (or what is done with an error) is in a function
 * lone    [node, field]: a statement that may stand there without brackets
 * sides   [node, field]: a value that is worked out only when a decision goes its way
 * rights  nodes whose right side is worked out only after the left one, when their operator is one of `when`
 * whole   parts of a list that are no statement of their own; `first`: a statement nothing may come before
 * silent  what is gone when the code runs
 * throws  how a statement begins that ends the call with an error
 * brings  what takes names from other files (the names are in it), or null when that is said in another way
 * mark, side(n, operator): how a mark is written before a statement, and around a value
 */
const LANGUAGES = {
  ecma: {
    lists: ['statement_block', 'switch_case', 'switch_default'],
    functions: ['function_declaration', 'generator_function_declaration', 'function_expression', 'function', 'generator_function', 'arrow_function', 'method_definition'],
    cases: ['switch_case', 'switch_default', 'catch_clause'],
    lone: [['if_statement', 'consequence'], ['else_clause', null], ['for_statement', 'body'], ['for_in_statement', 'body'], ['while_statement', 'body'], ['do_statement', 'body'], ['with_statement', 'body']],
    sides: [['ternary_expression', 'consequence'], ['ternary_expression', 'alternative'], ['assignment_pattern', 'right'], ['object_assignment_pattern', 'right'], ['required_parameter', 'value'], ['optional_parameter', 'value'], ['field_definition', 'value'], ['public_field_definition', 'value']],
    rights: ['binary_expression', 'augmented_assignment_expression'], when: ['&&', '||', '??', '&&=', '||=', '??='],
    whole: ['function_declaration', 'generator_function_declaration', 'function_signature', 'empty_statement'],
    // (A function gets its name from where it is written: nothing goes around it.)
    asIs: ['arrow_function', 'function_expression', 'function', 'class'],
    silent: ['type_annotation', 'type_arguments', 'type_parameters', 'interface_declaration', 'type_alias_declaration', 'ambient_declaration', 'function_signature', 'abstract_method_signature', 'method_signature', 'implements_clause', 'accessibility_modifier', 'type_predicate_annotation', 'asserts_annotation', 'override_modifier'],
    throws: /^throw\b/, brings: null,
    mark: (n) => `__wrkrRan(${n});`, side: (n) => [`(__wrkrRan(${n}),`, ')'],
  },
  python: {
    lists: ['block'],
    functions: ['function_definition', 'lambda'],
    cases: ['except_clause', 'except_group_clause', 'case_clause'],
    sides: [['elif_clause', 'condition']], picks: 'conditional_expression',
    rights: ['boolean_operator'], when: ['and', 'or'],
    whole: [], throws: /^raise\b/, brings: ['import_statement', 'import_from_statement', 'future_import_statement'],
    // (What is written above a function is worked out when it is made, and is in every call of it.)
    above: ['decorated_definition', 'decorator'],
  },
  go: {
    lists: ['block', 'expression_case', 'type_case', 'default_case', 'communication_case'],
    functions: ['function_declaration', 'method_declaration', 'func_literal'],
    cases: ['expression_case', 'type_case', 'default_case', 'communication_case'],
    lone: [['if_statement', 'alternative']],
    rights: ['binary_expression'], when: ['&&', '||'],
    whole: ['empty_statement', 'fallthrough_statement'], throws: /^panic\(/, brings: ['package_clause', 'import_declaration'],
    mark: (n) => `wrkrran.WrkrRan(${n});`, side: (n, op) => [op === '&&' ? `(wrkrran.WrkrRan(${n}) && (` : `(!wrkrran.WrkrRan(${n}) || (`, '))'],
    // (Where the marks are kept: guest-go.js puts it there.)
    needs: ['package_clause', '; import wrkrran "os"'],
  },
  java: {
    lists: ['block', 'constructor_body', 'switch_block_statement_group'],
    functions: ['method_declaration', 'constructor_declaration', 'compact_constructor_declaration', 'lambda_expression'],
    cases: ['switch_block_statement_group', 'switch_rule', 'catch_clause'],
    lone: [['if_statement', 'consequence'], ['if_statement', 'alternative'], ['for_statement', 'body'], ['enhanced_for_statement', 'body'], ['while_statement', 'body'], ['do_statement', 'body']],
    sides: [['ternary_expression', 'consequence'], ['ternary_expression', 'alternative']],
    rights: ['binary_expression'], when: ['&&', '||'],
    whole: ['class_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration'], first: ['explicit_constructor_invocation'], throws: /^throw\b/, brings: ['package_declaration', 'import_declaration'],
    mark: (n) => `wrkr.Ran.at(${n});`, side: (n, op) => [op === '&&' ? `(wrkr.Ran.at(${n}) && (` : `(!wrkr.Ran.at(${n}) || (`, '))'],
    // (Its two values may be of two types, so the marks go around what decides between them.)
    either: (yes, no) => [`wrkr.Ran.either(${yes}, ${no}, `, ')'],
  },
  ruby: {
    lists: ['body_statement', 'block_body', 'then', 'else', 'do', 'begin', 'ensure', 'parenthesized_statements'],
    functions: ['method', 'singleton_method', 'block', 'do_block'],
    cases: ['when', 'in_clause', 'rescue'],
    sides: [['conditional', 'consequence'], ['conditional', 'alternative'], ['if_modifier', 'body'], ['unless_modifier', 'body'], ['while_modifier', 'body'], ['until_modifier', 'body'], ['rescue_modifier', 'handler'], ['elsif', 'condition'], ['optional_parameter', 'value'], ['keyword_parameter', 'value']],
    rights: ['binary', 'operator_assignment'], when: ['&&', '||', 'and', 'or', '&&=', '||='],
    whole: ['rescue', 'else', 'ensure', 'when', 'in_clause', 'empty_statement'], throws: /^raise\b/, brings: ['call'], bringing: /^(?:require|require_relative|load|autoload)\b/,
    mark: (n) => `::Wrkr.ran(${n});`, side: (n) => [`(::Wrkr.ran(${n});`, ')'],
  },
  php: {
    lists: ['compound_statement', 'colon_block', 'case_statement', 'default_statement'],
    functions: ['function_definition', 'method_declaration', 'anonymous_function_creation_expression', 'arrow_function'],
    cases: ['case_statement', 'default_statement', 'catch_clause'],
    lone: [['if_statement', 'body'], ['else_if_clause', 'body'], ['else_clause', 'body'], ['foreach_statement', 'body'], ['for_statement', 'body'], ['while_statement', 'body'], ['do_statement', 'body']],
    sides: [['conditional_expression', 'body'], ['conditional_expression', 'alternative'], ['match_conditional_expression', 'return_expression'], ['match_default_expression', 'return_expression'], ['else_if_clause', 'condition']],
    rights: ['binary_expression', 'augmented_assignment_expression'], when: ['&&', '||', '??', 'and', 'or', '??='],
    whole: ['function_definition', 'class_declaration', 'interface_declaration', 'trait_declaration', 'enum_declaration', 'empty_statement', 'text_interpolation'], throws: /^throw\b/, brings: ['namespace_definition', 'namespace_use_declaration', 'php_tag'],
    mark: (n) => `\\Wrkr\\ran(${n});`, side: (n) => [`(\\Wrkr\\ran(${n}) ? (`, ') : null)'],
  },
};
// What a case or a handler begins with before its first statement, by the names of the grammars' fields.
const HEAD = new Set(['value', 'type', 'communication', 'pattern', 'exceptions', 'variable', 'parameters', 'parameter', 'guard', 'name']);
const COMMENT = /comment$/, EMPTY = /^[\s()[\]{};,]*$/;   // (a line with nothing but brackets says nothing)

const partsOf = (n) => { const out = [], at = n.walk(); if (at.gotoFirstChild()) do out.push([at.currentFieldName, at.currentNode]); while (at.gotoNextSibling()); return out; };
/** Of the lines of one file, those whose code did not all run: [line]. (`ran`: the numbers that were said.) */
export const notRun = (lines, ran) => [...lines].filter(([, x]) => x.marks.some((n) => !ran.has(n))).map(([l]) => l).sort((a, b) => a - b);

/** The grammar for one file. (TypeScript has two: `<T>x` is a cast in one and an element in the other.) */
const readerOf = (lang, path) => grammar(lang !== 'ecma' ? lang : /\.[cm]?ts$/.test(path) ? 'typescript' : /\.tsx$/.test(path) ? 'tsx' : 'javascript');

/**
 * One file with marks for the lines in `ranges`, and for the places in its functions that read one of `names` (Map(name -> is it a
 * field, that stands after a dot?)), numbered from `from` on: { text (with the marks in it), at (the same as places, for the
 * guest that puts them in itself), lines: Map(line -> { marks: [number], loads, blind, brings }),
 * reads: Map(name -> [number]), throws: [number], brought: [name] }. Lines without code are not in it.
 * `loads`: something on it is outside every function, and is done when the file is loaded; `brings`: that takes names from other files. `blind`: something on it no mark can
 * tell. Null when the file cannot be read, with or without the marks.
 */
export async function markLines(path, text, ranges, { names: given = new Map(), from = 1 } = {}) {
  const lang = languageOf(path), L = LANGUAGES[lang], parse = L && await readerOf(lang, path);
  if (!parse) return null;
  const lines = new Map(), reads = new Map(), throws = [], brought = new Set(), names = new Map(given), puts = [], at = [], either = new Map(), changed = (a, b = a) => ranges.some(([c, d]) => a <= d && c <= b);
  let next = from;
  // (`far`: where what it opens closes, or what it closes opened.)
  const put = (place, what, far = Infinity, after = false) => puts.push({ place, what, far, after });
  const pair = (node, a, b) => { put(node.startIndex, a, node.endIndex); put(node.endIndex, b, node.startIndex, true); };
  const placeOf = (p) => { const line = text.slice(text.lastIndexOf('\n', p.index - 1) + 1, p.index); return [p.row + 1, Buffer.byteLength(line)]; };
  const says = (kind, n, node) => { if (L.mark) return; at.push([n, kind, ...placeOf({ row: node.startPosition.row, index: node.startIndex }), ...placeOf({ row: node.endPosition.row, index: node.endIndex })]); };
  const before = (node) => (n) => { put(node.startIndex, L.mark?.(n)); says('before', n, node); };
  const braced = (node) => (n) => pair(node, `{${L.mark(n)}`, '}');
  const around = (node, op) => (n) => { const x = !L.mark && node.type === 'parenthesized_expression' ? node.namedChildren[0] : node, [a, b] = L.side?.(n, op) ?? []; pair(node, a, b); says('around', n, x); };
  // (A unit: what runs as one. It has a number once a changed line has something of it.)
  const unit = (place, node) => ({ place, n: 0, throws: !!node && L.throws.test(node.text) });
  const numbered = (u) => { if (!u.n) { u.n = next++; u.place(u.n); if (u.throws) throws.push(u.n); } return u.n; };

  /** Where the statements of a node with a body begin: a unit that is passed when it is come to. */
  const entered = (node) => {
    const parts = partsOf(node), body = L.lists.includes(node.type) ? node : field(node, 'body') ?? parts.map(([, x]) => x).findLast((x) => named(x) && L.lists.includes(x.type)) ?? null;
    if (body && !L.lists.includes(body.type)) {
      return unit(L.either ? null : around(body));
    }
    if (!body) {
      const end = parts.at(-1)?.[1];
      return lang === 'ruby' && end?.type === 'end' ? unit((n) => put(end.startIndex, `;${L.mark(n)}nil;`)) : unit(null);
    }
    const all = partsOf(body).filter(([f, x]) => named(x) && !(body === node && HEAD.has(f)) && !/^(?:switch_label|pattern|exceptions|exception_variable)$/.test(x.type) && !COMMENT.test(x.type));
    // (What a file or a function says first of itself stays first: `use strict`, the call of the constructor above.)
    const first = all.find(([, x]) => !L.first?.includes(x.type) && !(lang === 'ecma' && x.type === 'expression_statement' && x.namedChildren[0]?.type === 'string'))?.[1];
    if (first) return unit(before(first), first);
    if (all.length) { const last = all.at(-1)[1]; return L.mark ? unit((n) => put(last.endIndex, `;${L.mark(n)}`)) : unit(before(last)); }
    return body.text[0] === '{' ? unit((n) => put(body.startIndex + 1, L.mark(n))) : unit(null);
  };

  const bringing = (n) => !!L.brings?.includes(n.type) && (!L.bringing || L.bringing.test(n.text));
  /** Does a name of one part read what a changed name stands for (and not a field of something else that is called so)? */
  const readAs = (node, above, name) => {
    const text = node.text.replace(/^[$@]+/, '');
    if (!names.has(text) || (!names.get(text) && /^(?:property|attribute|field|name|method)$/.test(name) && ['object', 'receiver', 'operand'].some((x) => field(above, x)))) return null;
    return text;
  };
  /** `u`: the unit a node is in, null outside every function; `field` is the name it has in `above`; `from`: is it in what brings names? */
  const walk = (node, u, above, name, from) => {
    if (COMMENT.test(node.type) || L.silent?.includes(node.type)) return;
    if (!names.size && !changed(node.startPosition.row + 1, node.endPosition.row + 1)) return;
    from ||= !u && bringing(node);
    const { type } = node, inside = above && above.type;
    if (named(node) && (L.functions.includes(type) || (u && L.cases.includes(type)))) u = entered(node);
    else if (L.above?.[0] === inside && type === L.above[1] && L.functions.includes(field(above, 'definition').type)) u = entered(field(above, 'definition'));
    else if (above && u) {
      const op = L.rights?.includes(inside) && name === 'right' && (field(above, 'operator') ?? above.children[1])?.type;
      if (op && L.when.includes(op)) u = unit(around(node, op));
      else if (L.either && L.sides.some(([t, f]) => t === inside && f === name)) {
        // (Names that a pattern gives in what decides are for its two sides, and would be lost.)
        const decides = field(above, 'condition');
        u = decides.descendantsOfType('instanceof_expression').some((x) => field(x, 'name') || field(x, 'pattern')) ? unit(null) : unit((n) => { const e = either.get(above.id) ?? either.set(above.id, { decides, consequence: 0, alternative: 0 }).get(above.id); e[name] = n; });
      } else if (L.sides?.some(([t, f]) => t === inside && f === name) && !L.asIs?.includes(type)) u = unit(around(node));
      else if (L.picks === inside && named(node) && node.id !== above.namedChildren[1].id) u = unit(around(node));
      else if (L.lone?.some(([t, f]) => t === inside && (f ? f === name : named(node))) && !L.lists.includes(type)) u = unit(braced(node), node);
      else if (L.lists.includes(inside) && named(node) && !HEAD.has(name) && !L.whole.includes(type) && !L.first?.includes(type) && !L.functions.includes(type) && !L.lists.includes(type) && type !== 'switch_label') u = unit(before(node), node);
    } else if (lang === 'ecma' && name === 'value' && /field_definition$/.test(inside) && !above.children.some((x) => x.type === 'static') && !L.asIs.includes(type)) u = unit(around(node));   // (done for every object that is made)
    if (!node.childCount) {
      if (EMPTY.test(node.text)) return;
      const read = u?.place && readAs(node, above, name);
      if (read) (reads.get(read) ?? reads.set(read, new Set()).get(read)).add(numbered(u));
      for (let l = node.startPosition.row + 1; l <= node.endPosition.row + 1; l++) {
        if (!changed(l)) continue;
        const line = lines.get(l) ?? lines.set(l, { marks: new Set(), loads: false, blind: false, brings: false }).get(l);
        if (from) line.brings = true; else if (!u) line.loads = true; else if (!u.place) line.blind = true; else line.marks.add(numbered(u));
      }
      return;
    }
    // (The type in `x as T` is gone when the code runs; it is the last part.)
    const parts = partsOf(node), kept = lang === 'ecma' && /^(?:as|satisfies)_expression$/.test(type) ? parts.slice(0, 1) : parts;
    for (const [f, x] of kept) walk(x, u, node, f, from);
  };
  const read = parse(text, (root) => {
    if (hasError(root)) return false;
    // (What is brought is read by its name: `a/b` as b.)
    const leaves = (n) => { const all = kids(n); if (all.length) all.forEach(leaves); else brought.add(n.text.replace(/["';]/g, '').split(/[/.\\]/).pop()); };
    for (const n of L.brings ? root.descendantsOfType(L.brings) : []) if (bringing(n) && changed(n.startPosition.row + 1, n.endPosition.row + 1)) leaves(n);
    for (const x of brought) if (!names.has(x)) names.set(x, false);
    walk(root, null, null, null, false);
    for (const { decides, consequence, alternative } of either.values()) pair(decides, ...L.either(consequence, alternative));
    if (L.needs && next > from) put(root.namedChildren.find((x) => x.type === L.needs[0]).endIndex, L.needs[1]);
    return true;
  });
  if (!read) return null;
  let out = text;
  if (L.mark) {
    // (At one place, what closes comes before what opens, and of two the one that keeps the brackets in order.)
    const order = puts.sort((x, y) => x.place - y.place || Number(y.after) - Number(x.after) || (x.far === y.far ? 0 : y.far - x.far));
    let from = 0;
    out = '';
    for (const p of order) { out += text.slice(from, p.place) + p.what; from = p.place; }
    out += text.slice(from);
    if (!parse(out, (root) => !hasError(root))) { if (process.env.WRKR_DEBUG) console.error(`marks: ${path} does not read with them:\n${out}`); return null; }
  }
  return { text: out, at, lines: new Map([...lines].map(([l, x]) => [l, { ...x, marks: [...x.marks] }])), reads: new Map([...reads].map(([k, x]) => [k, [...x]])), throws, brought: [...brought], next };
}

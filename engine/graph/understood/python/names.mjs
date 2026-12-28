// Python: what gives a name a value, and in which part of a file. Every place where the name is written is looked at, and each
// has to be one that is known (reference, 4.2 "Naming and binding").
import { stop } from '../files.mjs';

const COMPREHENSIONS = new Set(['list_comprehension', 'dictionary_comprehension', 'set_comprehension', 'generator_expression']);
const FUNCTIONS = new Set(['function_definition', 'lambda']);
const SCOPES = new Set(['module', 'class_definition', ...FUNCTIONS, ...COMPREHENSIONS]);
const PATTERNS = new Set(['pattern_list', 'tuple_pattern', 'list_pattern', 'list_splat_pattern']);
const words = (s) => new Set(s.split(/\s+/));

/** The part of the file around a node that has names of its own. A class or a function has them inside, not in its head. */
export function scopeOf(node) {
  let from = node;
  for (const u of node.around()) {
    if (COMPREHENSIONS.has(u.type) || u.type === 'module' || (u.type === 'lambda' && from.field === 'body') || ((u.type === 'function_definition' || u.type === 'class_definition') && from.field === 'body')) return u;
    from = u;
  }
  return node;
}
/** Where a name goes that is given a value here: `global` and `nonlocal` send it further out, and `:=` out of a comprehension. */
function goes(n, through = false) {
  let s = scopeOf(n);
  while (through && COMPREHENSIONS.has(s.type)) s = scopeOf(s);
  for (const x of s.type === 'function_definition' ? s.at('body').all() : []) if ((x.type === 'global_statement' || x.type === 'nonlocal_statement') && scopeOf(x) === s && x.parts.some((k) => k.text === n.text)) { let o = scopeOf(s); while (x.type === 'global_statement' ? o.type !== 'module' : !FUNCTIONS.has(o.type)) { if (o.type === 'module') break; o = scopeOf(o); } return o; }
  return s;
}

const parameter = (n) => { for (const u of n.around()) if (FUNCTIONS.has(u.type)) return { scope: u, node: n.up, how: 'parameter' }; return undefined; };
const given = (n, node, how = 'value') => ({ scope: goes(n), node, how });
/** Places that give a name a value, `x` the name or the whole pattern it is a part of: { scope, node, how }. 'use' for one that does not after all, null where it is no name of the file. */
const GIVES = {
  'function_definition.name': (n) => ({ scope: goes(n.up), node: n.up, how: 'function' }), 'class_definition.name': (n) => ({ scope: goes(n.up), node: n.up, how: 'class' }),
  'assignment.left': (n, x) => given(n, x.up), 'augmented_assignment.left': (n) => given(n, n.up), 'named_expression.name': (n) => ({ scope: goes(n, true), node: n.up, how: 'value' }), 'delete_statement.': (n, x) => given(n, x.up),
  'as_pattern_target.': (n, x) => given(n, x.up), 'as_pattern.': (n) => (n.up.up.type === 'case_pattern' && n !== n.up.parts[0] ? given(n, n.up) : 'use'), 'splat_pattern.': (n) => given(n, n.up), 'aliased_import.alias': (n) => given(n, n.up, 'import'),
  'parameters.': parameter, 'lambda_parameters.': parameter, 'default_parameter.name': parameter, 'typed_default_parameter.name': parameter, 'typed_parameter.': parameter, 'dictionary_splat_pattern.': parameter,
  'for_statement.left': (n, x) => given(n, x.up), 'for_in_clause.left': (n, x) => given(n, x.up),
  'dotted_name.': (n) => {
    const d = n.up, u = d.up;
    if (u.type === 'import_statement') return d.parts[0] === n ? given(n, d, 'import') : null;
    if (u.type === 'import_from_statement') return d.field === 'name' ? given(n, d, 'import') : null;
    if (u.type === 'case_pattern' || u.type === 'keyword_pattern') return d.parts.length === 1 ? given(n, d) : d.parts[0] === n ? 'use' : null;
    if (u.type === 'class_pattern') return d.parts[0] === n ? 'use' : null;
    return ['aliased_import', 'relative_import', 'future_import_statement'].includes(u.type) ? null : undefined;
  },
  'splat_type.': (n) => ofType(n, n.up.up) || 'use',
  'type.': (n) => ofType(n, n.up) || (n.up.up.type === 'constrained_type' && ofType(n, n.up.up.up)) || (n.up.up.type === 'type_alias_statement' && n.up.up.parts[0] === n.up ? given(n, n.up.up) : 'use'),
};
/** `def f[T, *Ts]`, `class A[T: int]`: a name for a type, which holds in the head and the body of what it stands in (reference, 8.10). `type` is the one entry that names it. */
function ofType(n, type) { const l = type.up, first = type.type === 'type' && l.type === 'type_parameter' && l.field === 'type_parameters'; let x = type; while (x && x !== n) x = x.parts[0]; return first && x === n ? { scope: l.up, node: type, how: 'type' } : null; }
const USES = words(`call.function argument_list. attribute.object binary_operator.left binary_operator.right boolean_operator.left boolean_operator.right comparison_operator. subscript.value subscript.subscript slice. return_statement. expression_statement. interpolation.expression format_expression.expression
  keyword_argument.value list. tuple. set. pair.key pair.value dictionary_splat. list_splat. lambda.body conditional_expression. not_operator.argument unary_operator.argument await. yield. assert_statement. raise_statement. raise_statement.cause if_statement.condition while_statement.condition elif_clause.condition
  if_clause. with_item.value decorator. default_parameter.value typed_default_parameter.value assignment.right augmented_assignment.right named_expression.value parenthesized_expression. expression_list. for_statement.right for_in_clause.right list_comprehension.body set_comprehension.body
  generator_expression.body match_statement.subject except_clause. generic_type. union_type. member_type.`);
const APART = words('keyword_argument.name attribute.attribute global_statement. nonlocal_statement. keyword_pattern.');

/** What a name is at the place where it is written: what gives it a value, 'use', or null when it is no name of the file. */
export function role(file, n) {
  let x = n;
  while (PATTERNS.has(x.up.type)) x = x.up;
  const key = `${x.up.type}.${x.field}`;
  if (x !== n && !/^(assignment|for_statement|for_in_clause)\.left$|^(parameters|lambda_parameters|typed_parameter|as_pattern_target|delete_statement)\.$/.test(key)) stop(file, n, `${n.text} is given a value in a way that is not worked out`);
  const d = GIVES[key];
  if (d) { const got = d(n, x); return got === undefined ? stop(file, n) : got; }
  if (APART.has(key)) return null;
  return USES.has(key) ? 'use' : stop(file, n, `${n.text} is written in a place that is not worked out (${n.up.type.replaceAll('_', ' ')})`);
}

/** Is `shop.pay` given a value here, alone or with others, or taken away? False where it is only used, a stop where that is not known. */
export function put(file, n) {
  let x = n;
  while (PATTERNS.has(x.up.type)) x = x.up;
  const key = `${x.up.type}.${x.field}`;
  if (/^(assignment|augmented_assignment|for_statement|for_in_clause)\.left$|^(as_pattern_target|delete_statement)\.$/.test(key)) return true;
  return USES.has(key) || key === 'as_pattern.' || key === 'type.' ? false : stop(file, n, `it is not known what is done with ${n.text} here (${x.up.type.replaceAll('_', ' ')})`);
}

/** Every place of a file that gives this name a value: [{ scope, node, how, at }]. */
export const givenIn = (file, name) => file.keep(`given ${name}`, () => file.written(name, new Set(['identifier'])).map((at) => ({ at, d: role(file, at) })).filter(({ d }) => d && d !== 'use').map(({ at, d }) => ({ ...d, at })));
/** What a name can be at a place: all that gives it a value in the nearest part of the file that does so; empty when none does. The names of a class are seen only right inside it. */
export function meaning(file, node, name) {
  const all = givenIn(file, name);
  const types = (u) => all.filter((d) => d.how === 'type' && d.scope === u);
  for (let s = scopeOf(node), from = node, first = true; ; from = s, s = scopeOf(s), first = false) {
    for (const u of from.around()) { if (u === s) break; if (types(u).length) return types(u); }   // (in the head of a function or a class)
    const l = s.type === 'class_definition' && !first ? [] : all.filter((d) => d.scope === s && d.how !== 'type');
    if (l.length || s.type === 'module') return l;
    if (types(s).length) return types(s);
  }
}
/** The names a file uses without giving them a value: those of the language, or none at all. */
export const others = (file) => file.keep('others', () => {
  const out = new Map();
  for (const n of file.root.all()) if (n.named && !n.kids.length && /^[\p{L}_][\p{L}\p{N}_]*$/u.test(n.text) && (n.type === 'identifier' || file.word(n)) && !out.has(n.text) && role(file, n) === 'use' && !givenIn(file, n.text).length) out.set(n.text, n);
  return out;
});

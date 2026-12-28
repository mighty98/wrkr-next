// Go: what a name that is written in a file stands for: something of the function, of the file, of the package, or of the
// language. Every place where the name is written is looked at, and each has to be one that is known.
import { stop } from '../files.mjs';

export const NAMES = new Set(['identifier', 'type_identifier', 'package_identifier']);
/** What the language gives to every file (specification, "Predeclared identifiers"). */
export const BASIC = new Set(['bool', 'string', 'int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr', 'byte', 'rune', 'float32', 'float64', 'complex64', 'complex128']);
const GIVEN = new Set([...BASIC, 'any', 'comparable', 'error', 'true', 'false', 'iota', 'nil', 'append', 'cap', 'clear', 'close', 'complex', 'copy', 'delete', 'imag', 'len', 'make', 'max', 'min', 'new', 'panic', 'print', 'println', 'real', 'recover']);
export const isGiven = (name) => GIVEN.has(name);
/** Parts of a function that have names of their own (specification, "Blocks"). */
const BLOCKS = new Set(['block', 'for_statement', 'if_statement', 'expression_switch_statement', 'type_switch_statement', 'expression_case', 'type_case', 'default_case', 'communication_case', 'source_file']);
const block = (n) => { for (const u of n.around()) if (BLOCKS.has(u.type)) return u; return null; };
const at = (scope, node, from) => ({ scope, node, from });

/** The name of a parameter, or of a parameter of a type; null where there is no body that it could be used in. */
function parameter(n) {
  const list = n.up.up, f = list.up;
  if (list.type === 'type_parameter_list') return at(f, n.up, 0);
  if (list.type !== 'parameter_list') return undefined;
  return f.at('body') ? at(f.at('body'), n.up, 0) : null;
}
/** A name in a list on the left of something. */
function listed(n) {
  const l = n.up, u = l.up;
  if (l.field === 'alias' && u.type === 'type_switch_statement') return at(u, u, u.at('value').end);
  if (l.field !== 'left' || u.type === 'assignment_statement') return 'use';
  if (u.type === 'short_var_declaration') return at(block(u), u, u.end);
  return u.type === 'range_clause' || u.type === 'receive_statement' ? (u.has(':=') ? at(u.up, u, u.end) : 'use') : undefined;
}
/** Places that declare a name: how far it goes, by what, and from where on. */
const DECLARES = {
  'type_spec.name': (n) => at(block(n), n.up, n.start), 'type_alias.name': (n) => at(block(n), n.up, n.start), 'function_declaration.name': (n) => at(block(n), n.up, 0),
  'const_spec.name': (n) => at(block(n), n.up, n.up.end), 'var_spec.name': (n) => at(block(n), n.up, n.up.end), 'import_spec.name': (n) => at(block(n), n.up, 0),
  'parameter_declaration.name': parameter, 'variadic_parameter_declaration.name': parameter, 'expression_list.': listed,
};
/** Places that use a name for what it is, by what is around it and which part it is. */
const USES = new Set(`selector_expression.operand call_expression.function argument_list. literal_element. composite_literal.type unary_expression.operand binary_expression.left binary_expression.right parenthesized_expression. index_expression.operand index_expression.index
  slice_expression.operand slice_expression.start slice_expression.end slice_expression.capacity type_assertion_expression.operand type_assertion_expression.type type_conversion_expression.type type_conversion_expression.operand variadic_argument.
  expression_statement. send_statement.channel send_statement.value inc_statement. dec_statement. if_statement.condition for_clause.condition for_statement. expression_switch_statement.value type_switch_statement.value type_case.type range_clause.right
  parameter_declaration.type variadic_parameter_declaration.type field_declaration.type type_spec.type type_alias.type var_spec.type const_spec.type function_declaration.result method_declaration.result func_literal.result function_type.result method_spec.result
  pointer_type. slice_type.element array_type.element array_type.length implicit_length_array_type.element map_type.key map_type.value channel_type.value generic_type.type type_arguments. parenthesized_type. constraint_elem. union_type. negated_type. qualified_type.package`.split(/\s+/));

/** The method in whose receiver this stands: `func (b *Box[T])` names the parameters of the type. */
function receiver(n) { let from = n; for (const u of n.around()) { if (u.type === 'method_declaration') return from.field === 'receiver' ? u : null; if (BLOCKS.has(u.type)) return null; from = u; } return null; }

/** What a name is at the place where it is written: where it is declared, 'use', or null when it is neither. */
export function role(file, n) {
  const key = `${n.up.type}.${n.field}`, d = DECLARES[key];
  if (d) { const got = d(n); return got === undefined ? stop(file, n, `${n.text} is declared in a way that is not worked out`) : got; }
  if (key === 'type_arguments.') { const m = receiver(n); if (m) return at(m, n, 0); }
  if (key === 'package_clause.' || key === 'qualified_type.name') return null;
  return USES.has(key) ? 'use' : stop(file, n, `${n.text} is written in a place that is not worked out (${n.up.type.replaceAll('_', ' ')})`);
}

const declared = (file, name) => file.keep(`declared ${name}`, () => file.written(name, NAMES).map((n) => ({ n, d: role(file, n) })).filter(({ d }) => d && d !== 'use').map(({ n, d }) => ({ ...d, name: n })));
/** What a name means at a place, inside the functions of the file: the declaration of the nearest block that has it by then; null when none has. (`:=` gives a new value to what the same block has already.) */
export function near(file, node, name) {
  const l = declared(file, name).filter((d) => d.scope.type !== 'source_file' && node.inside(d.scope) && d.from <= node.start);
  if (!l.length) return null;
  const scope = l.reduce((a, b) => (b.scope.end - b.scope.start < a.scope.end - a.scope.start ? b : a)).scope;
  return l.filter((d) => d.scope === scope).sort((a, b) => a.from - b.from || a.name.start - b.name.start)[0];
}
/** The text of an import path. */
export const pathOf = (spec) => spec.at('path').text.slice(1, -1);
export const importsOf = (file) => file.keep('imports', () => [...file.root.all()].filter((n) => n.type === 'import_spec'));

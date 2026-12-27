// Java: which variable a name means where it is written. Every place where the name is written is looked at, and each has to be
// one that is known. (What type a name means is asked of types.mjs.)
import { stop } from '../files.mjs';

const BLOCKS = new Set(['block', 'constructor_body', 'for_statement', 'switch_block_statement_group', 'switch_rule']);
const BODIES = new Set(['class_body', 'interface_body', 'enum_body', 'annotation_type_body']);
const nearest = (n, kinds) => { for (const u of n.around()) if (kinds.has(u.type)) return u; return null; };
const at = (scope, node, type, from = 0) => ({ scope, node, type, from });
/** A name that a pattern brings goes as far as the condition is true: how far that is is not worked out. */
const pattern = (n) => ({ ...at(nearest(n, new Set(['method_declaration', 'constructor_declaration', 'lambda_expression', 'block'])), n.up, null), loose: true });

/** Places that declare a variable: how far it goes, by what, and its type. 'member' for one of a class. */
const DECLARES = {
  'variable_declarator.name': (n) => {
    const v = n.up, d = v.up;
    if (d.type === 'field_declaration' || d.type === 'constant_declaration') return 'member';
    if (d.type === 'local_variable_declaration') return at(nearest(d, BLOCKS), v, v.at('dimensions') ? null : d.at('type'), n.start);
    return d.type === 'spread_parameter' ? at(d.up.up, v, null) : undefined;
  },
  'formal_parameter.name': (n) => (n.up.up.up.type === 'record_declaration' ? 'member' : at(n.up.up.up, n.up, n.up.at('dimensions') ? null : n.up.at('type'))),
  'enhanced_for_statement.name': (n) => at(n.up, n.up, n.up.at('type')), 'catch_formal_parameter.name': (n) => at(n.up.up, n.up, null), 'resource.name': (n) => at(nearest(n, new Set(['try_with_resources_statement'])), n.up, n.up.at('type')),
  'inferred_parameters.': (n) => at(n.up.up, n, null), 'lambda_expression.parameters': (n) => at(n.up, n, null), 'instanceof_expression.name': pattern, 'type_pattern.': pattern, 'record_pattern_component.': pattern,
  'enum_constant.name': () => 'member',
};
/** Places where the name is not that of a variable. */
const APART = new Set(`class_declaration.name interface_declaration.name enum_declaration.name record_declaration.name annotation_type_declaration.name method_declaration.name constructor_declaration.name compact_constructor_declaration.name annotation_type_element_declaration.name method_invocation.name field_access.field
  scoped_identifier.name scoped_identifier.scope package_declaration. import_declaration. annotation.name marker_annotation.name element_value_pair.key labeled_statement. break_statement. continue_statement. record_pattern. module_declaration.name`.split(/\s+/));
const USES = new Set(`method_invocation.object field_access.object argument_list. binary_expression.left binary_expression.right assignment_expression.left assignment_expression.right variable_declarator.value return_statement. unary_expression.operand update_expression. ternary_expression.condition ternary_expression.consequence
  ternary_expression.alternative array_access.array array_access.index cast_expression.value parenthesized_expression. expression_statement. lambda_expression.body instanceof_expression.left throw_statement. enhanced_for_statement.value switch_label. array_initializer. object_creation_expression. condition. method_reference.
  yield_statement. assert_statement. resource. element_value_array_initializer. element_value_pair.value annotation_argument_list. guard. dimensions_expr. for_statement.condition for_statement.update for_statement.init explicit_constructor_invocation.object annotation_type_element_declaration.value`.split(/\s+/));

function role(file, n) {
  const key = `${n.up.type}.${n.field}`, d = DECLARES[key];
  if (d) return d(n) ?? stop(file, n, `${n.text} is declared in a way that is not worked out`);
  return USES.has(key) || APART.has(key) ? null : stop(file, n, `${n.text} is written in a place that is not worked out (${n.up.type.replaceAll('_', ' ')})`);
}
const declared = (file, name) => file.keep(`declared ${name}`, () => file.written(name, new Set(['identifier'])).map((n) => role(file, n)).filter((d) => d && d !== 'member'));
/** The variable of a method that a name means at a place, or null: { scope, node, type }, `type` null where none is written that could be used. */
export function local(file, node, name) {
  const l = declared(file, name).filter((d) => node.inside(d.scope) && d.from <= node.start);
  if (!l.length) return null;
  const d = l.reduce((a, b) => (b.scope.end - b.scope.start < a.scope.end - a.scope.start ? b : a));
  return l.some((x) => x.loose) || l.filter((x) => x.scope === d.scope).length > 1 ? stop(file, l[0].node, `${name} is declared more than once`) : d;
}
/** The bodies of the classes around a place, inside out, as far as `end`. */
export function* bodies(node, end = null) { for (const u of node.around()) { if (u === end) return; if (BODIES.has(u.type)) yield u; } }

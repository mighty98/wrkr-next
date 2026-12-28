// TypeScript: what a name that is written in a file stands for. Every place where the name is written is looked at, and each has
// to be one that is known: either it declares the name, for a part of the file, or it only uses it. A place of another kind stops
// the answer, so what is not listed here never makes one.
import { languageOf } from '../../load.mjs';
import { Undecided, deny, stop } from '../files.mjs';
import { Runs } from './runs.mjs';
import { turned } from './turned.mjs';

const TYPED = /\.(ts|tsx|mts|cts)$/, PLAIN = /\.(js|jsx|mjs|cjs)$/;
export const NAMES = new Set(['identifier', 'type_identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern']);
/** What a function is written as: `var` and parameters hold as far as it goes. */
export const FUNCTIONS = new Set(['function_declaration', 'generator_function_declaration', 'function_expression', 'generator_function', 'arrow_function', 'method_definition']);
/** What only says how a function is called; its parameters are names there. */
const SIGNATURES = new Set(['function_signature', 'method_signature', 'abstract_method_signature', 'call_signature', 'construct_signature', 'function_type', 'constructor_type']);
const BLOCKS = new Set(['program', 'statement_block', 'switch_body', 'class_static_block', 'for_statement']);
const PATTERNS = new Set(['object_pattern', 'array_pattern', 'rest_pattern', 'pair_pattern', 'assignment_pattern', 'object_assignment_pattern']);

const nearest = (n, kinds) => { for (const u of n.around()) if (kinds.has(u.type)) return u; return null; };
const block = (n) => nearest(n, BLOCKS);
const whole = (n) => { for (const u of n.around()) if (FUNCTIONS.has(u.type) || u.type === 'program' || u.type === 'class_static_block' || (u.type === 'statement_block' && u.up.type === 'internal_module')) return u; return null; };

/** Places that declare a name: what it is, how far it goes, and whether it is a value, a type or both. */
const at = (scope, node, is) => ({ scope, node, is });
const DECLARES = {
  'class_declaration.name': (n) => at(block(n.up), n.up, 'both'), 'abstract_class_declaration.name': (n) => at(block(n.up), n.up, 'both'), 'class.name': (n) => at(n.up, n.up, 'both'),
  'interface_declaration.name': (n) => at(block(n.up), n.up, 'type'), 'type_alias_declaration.name': (n) => at(block(n.up), n.up, 'type'), 'enum_declaration.name': (n) => at(block(n.up), n.up, 'both'),
  'internal_module.name': (n) => at(block(n.up), n.up, 'value'), 'module.name': (n) => at(block(n.up), n.up, 'value'), 'import_alias.': (n) => (n.up.parts[0] === n ? at(block(n.up), n.up, 'both') : null),
  'function_declaration.name': (n) => at(block(n.up), n.up, 'value'), 'generator_function_declaration.name': (n) => at(block(n.up), n.up, 'value'), 'function_signature.name': (n) => at(block(n.up), n.up, 'value'),
  'function_expression.name': (n) => at(n.up, n.up, 'value'), 'generator_function.name': (n) => at(n.up, n.up, 'value'),
  'import_specifier.name': (n) => (n.up.at('alias') ? undefined : at(nearest(n, BLOCKS), n.up, 'both')), 'import_specifier.alias': (n) => at(block(n), n.up, 'both'),
  'import_clause.': (n) => at(block(n), n.up, 'both'), 'namespace_import.': (n) => at(block(n), n.up, 'both'), 'import_require_clause.': (n) => at(block(n), n.up, 'both'),
  'type_parameter.name': (n) => at(n.up.up.up, n.up, 'type'), 'mapped_type_clause.name': (n) => at(n.up.up.up, n.up, 'type'), 'infer_type.': (n) => at(nearest(n, new Set(['conditional_type'])), n.up, 'type'),
  'arrow_function.parameter': (n) => at(n.up, n, 'value'), 'catch_clause.parameter': (n) => at(n.up, n.up, 'value'),
};
/** What a pattern declares: the whole of it is a parameter, a variable, the name in a loop. `node` is the declaration; `part` says that the name is only a part of what is given. */
function declared(top, part) {
  const u = top.up, key = `${u.type}.${top.field}`;
  if (key === 'required_parameter.pattern' || key === 'optional_parameter.pattern') { const f = u.up.up; return FUNCTIONS.has(f.type) || SIGNATURES.has(f.type) ? { ...at(f, u, 'value'), part } : null; }
  if (key === 'variable_declarator.name') return { ...at(u.up.type === 'variable_declaration' ? whole(u) : block(u), u, 'value'), part };
  if (key === 'for_in_statement.left') return u.at('kind') ? { ...at(u.has('var') ? whole(u) : u, u, 'value'), part: true } : undefined;
  if (key === 'catch_clause.parameter') return { ...at(u, u, 'value'), part };
  if (key === 'arrow_function.parameter') return at(u, top, 'value');
  if (key === 'assignment_expression.left') return undefined;
  return null;
}

/** Places that use a name for what it is, by what is around it and which part it is. */
const USES = new Set(`member_expression.object subscript_expression.object subscript_expression.index call_expression.function new_expression.constructor arguments. spread_element. array. pair.value object.
  variable_declarator.value assignment_expression.left assignment_expression.right augmented_assignment_expression.left augmented_assignment_expression.right binary_expression.left binary_expression.right unary_expression.argument
  update_expression.argument ternary_expression.condition ternary_expression.consequence ternary_expression.alternative parenthesized_expression. sequence_expression. sequence_expression.left sequence_expression.right as_expression. satisfies_expression. type_assertion. non_null_expression.
  await_expression. yield_expression. arrow_function.body return_statement. throw_statement. expression_statement. template_substitution. for_in_statement.right for_in_statement.left for_statement.condition for_statement.increment switch_case.value
  required_parameter.value optional_parameter.value assignment_pattern.right object_assignment_pattern.right public_field_definition.value computed_property_name. decorator. extends_clause.value export_statement.value export_statement. export_specifier.name
  enum_assignment.value import_alias. nested_identifier.object nested_type_identifier.module type_query. type_predicate.name asserts. jsx_expression. jsx_opening_element.name jsx_closing_element.name jsx_self_closing_element.name jsx_namespace_name.
  type_annotation. generic_type.name type_arguments. union_type. intersection_type. array_type. tuple_type. parenthesized_type. optional_type. rest_type. readonly_type. index_type_query. lookup_type. constraint. default_type. conditional_type.left conditional_type.right conditional_type.consequence conditional_type.alternative
  function_type.return_type constructor_type.type type_alias_declaration.value implements_clause. extends_type_clause.type mapped_type_clause.type mapped_type_clause.alias template_type. type_predicate.type flow_maybe_type. existential_type. index_signature.index_type opting_type_annotation. omitting_type_annotation. adding_type_annotation. instantiation_expression. instantiation_expression.function`.split(/\s+/));
/** Places where the name is no name of the file: `{ a as b }` at an export or an import, a word that goes by itself. */
const APART = new Set(['export_specifier.alias', 'namespace_export.', 'nested_type_identifier.name', 'index_signature.name', 'jsx_attribute.', 'meta_property.', 'object_pattern.key']);

/** What a name is at the place where it is written: { scope, node, is } where it is declared, 'use', or null when it is neither. */
export function role(file, n) {
  const key = `${n.up.type}.${n.field}`;
  if (DECLARES[key]) { const d = DECLARES[key](n); if (d) return d; if (d === undefined) return null; return 'use'; }
  if (key === 'nested_identifier.object' && (n.up.up.type === 'internal_module' || n.up.up.type === 'module') && n.up.field === 'name') return at(block(n.up.up), n.up.up, 'value');
  if ((n.up.type === 'required_parameter' || n.up.type === 'optional_parameter') && n.field === 'name') return null;   // `[a: string]`, a part of a tuple
  if (n.type === 'shorthand_property_identifier') return n.up.type === 'object' ? 'use' : stop(file, n);
  if (n.type === 'shorthand_property_identifier_pattern' || PATTERNS.has(n.up.type) || ['required_parameter.pattern', 'optional_parameter.pattern', 'variable_declarator.name'].includes(key)) {
    let top = n;
    while (PATTERNS.has(top.up.type)) { if ((top.up.type === 'assignment_pattern' || top.up.type === 'object_assignment_pattern') && top.field === 'right') return 'use'; top = top.up; }
    const d = declared(top, top !== n);
    return d === undefined ? 'use' : d || stop(file, n, `${n.text} is declared in a way that is not worked out (${top.up.type.replaceAll('_', ' ')})`);
  }
  if (key === 'for_in_statement.left' && n.up.at('kind')) return declared(n, false);
  if (USES.has(key)) return 'use';
  return APART.has(key) ? null : stop(file, n, `${n.text} is written in a place that is not worked out (${n.up.type.replaceAll('_', ' ')})`);
}

const SAME = /^(parenthesized|as|satisfies|non_null)_expression$/;
/** The expression as a whole: with the brackets and the words for the compiler around it. */
export const outer = (n) => { let x = n; while (SAME.test(x.up.type)) x = x.up; return x; };
const PUTS = new Set(['assignment_expression.left', 'augmented_assignment_expression.left', 'for_in_statement.left', 'update_expression.argument']);
/** Is something put there: `x.pay = ...`, `[x.pay] = ...`, `for (x.pay of ...)`? False where it is only used, a stop where that is not known. */
export function put(file, n) {
  let x = n;
  while (SAME.test(x.up.type)) x = x.up;
  const key = `${x.up.type}.${x.field}`;
  if (key === 'assignment_pattern.right' || key === 'object_assignment_pattern.right') return false;
  return PUTS.has(key) || PATTERNS.has(x.up.type) || (USES.has(key) ? false : stop(file, n, `it is not known what is done with ${n.text.split('\n')[0]} here (${x.up.type.replaceAll('_', ' ')})`));
}

/** Every declaration of a name in a file: [{ scope, node, is, name }]. */
export const declarationsOf = (file, name) => file.keep(`declared ${name}`, () => file.written(name, NAMES).map((n) => ({ n, d: role(file, n) })).filter((x) => x.d && x.d !== 'use').map(({ n, d }) => ({ ...d, name: n.text, file })));
const fits = (d, space) => d.is === 'both' || d.is === space;
/** What a name means at a place of the file: the declarations of the nearest part of the file that has some; empty when the file has none. */
export function meaning(file, node, name, space) {
  const l = declarationsOf(file, name).filter((d) => fits(d, space) && node.inside(d.scope));
  if (!l.length) return [];
  const near = l.reduce((a, b) => (b.scope.end - b.scope.start < a.scope.end - a.scope.start ? b : a)).scope, here = l.filter((d) => d.scope === near);
  for (const u of node.around()) { if (u === near) break; if (u.type === 'internal_module' || u.type === 'module') stop(file, u, `${name} is used in a namespace, which can have more parts`); }
  if (near.type === 'program' && !isModule(file)) stop(file, here[0].node, `${name} is written in a script, whose names other scripts add to`);
  return here;
}
/** Only a file with an import or an export at its top keeps its names to itself; in JavaScript also one that takes in and gives out as Node's own modules do. */
export const isModule = (file) => file.keep('module', () => file.root.parts.some((n) => n.type === 'import_statement' || n.type === 'export_statement') || isCommon(file));
const isCommon = (file) => !TYPED.test(file.path) && ['module', 'exports', 'require'].some((w) => file.written(w, NAMES).some((n) => role(file, n) === 'use' && !declarationsOf(file, w).length));

const fragment = (n) => (n?.type === 'string' && n.parts.every((k) => k.type === 'string_fragment') ? n.parts.map((k) => k.text).join('') : null);
export { fragment };

/** What a file gives to others: { names: Map name -> [{ local } | { decl } | { from, name }], stars: [source], odd: [node] }. */
export const exportsOf = (file) => file.keep('exports', () => {
  const names = new Map(), stars = [], odd = [], put = (name, x) => names.set(name, [...names.get(name) || [], x]);
  if (!isModule(file)) odd.push(file.root);
  else if (isCommon(file)) common(file, put, odd);
  for (const s of file.root.parts) {
    if (s.type !== 'export_statement') continue;
    const source = s.at('source'), from = source && fragment(source), clause = s.parts.find((k) => k.type === 'export_clause' || k.type === 'namespace_export'), d = s.at('declaration'), value = s.at('value');
    if (source && from === null) odd.push(s);
    else if (clause?.type === 'export_clause') { for (const x of clause.parts) { const name = x.at('name'), as = (x.at('alias') || name).text; if (x.type !== 'export_specifier' || name.type === 'string') odd.push(x); else put(as, from === null ? { local: name.text, node: name } : { from, name: name.text, node: s }); } }
    else if (clause) { const n = clause.parts[0]; if (n?.type === 'identifier') put(n.text, { from, name: '*', node: s }); else odd.push(s); }
    else if (source) stars.push({ from, node: s });
    else if (d && s.has('default')) put('default', { decl: d, node: d });
    else if (d) for (const x of declaredBy(d)) if (x.name) put(x.name, { local: x.name, node: x.node }); else odd.push(x.node);
    else if (value && s.has('default')) put('default', value.type === 'identifier' ? { local: value.text, node: value } : { value, node: value });
    else odd.push(s);
  }
  return { names, stars, odd };
});
/** Node's own modules: `module.exports = { pay }` and `exports.pay = ...` at the top of the file. Every other place that names one of the two may give more. */
function common(file, put, odd) {
  // a function that is called on the object has it as its `this`; within a class that is an object of the class
  for (const n of file.root.all()) if (n.type === 'this' && ![...n.around()].some((u) => u.type === 'class_body')) odd.push(n);
  odd.push(...file.written('eval', NAMES));
  for (const w of ['module', 'exports']) for (const n of declarationsOf(file, w).length ? [] : file.written(w, NAMES)) {
    let all = n;
    if (w === 'module') { if (n.up.type !== 'member_expression' || n.field !== 'object' || n.up.at('property').text !== 'exports') { odd.push(n); continue; } all = n.up; }
    const one = all.up.type === 'member_expression' && all.field === 'object' && all.up.at('property').type === 'property_identifier' ? all.up : null, set = (one || all).up, value = set.type === 'assignment_expression' && (one || all).field === 'left' && set.up.type === 'expression_statement' && set.up.up.type === 'program' ? set.at('right') : null;
    if (!value) odd.push(n);
    else if (one) put(one.at('property').text, { value, node: value });
    else if (value.type !== 'object' || w === 'exports') odd.push(value);
    else for (const p of value.parts) {
      const key = p.type === 'pair' ? p.at('key') : p.type === 'method_definition' ? p.at('name') : p, name = p.type === 'shorthand_property_identifier' ? p.text : key.type === 'property_identifier' ? key.text : fragment(key);
      if (name === null || name === '__proto__') odd.push(p); else put(name, p === key ? { local: name, node: p } : { value: p, node: p });
    }
  }
}
/** The names a declaration that is given to others declares: [{ name, node }], without a name where that is not worked out. */
function declaredBy(d) {
  if (d.type === 'ambient_declaration') { const inner = d.parts; return inner.length === 1 ? declaredBy(inner[0]) : [{ node: d }]; }
  if (d.type === 'lexical_declaration' || d.type === 'variable_declaration') return d.parts.flatMap((v) => (v.type === 'variable_declarator' ? bound(v.at('name')) : [{ node: v }]));
  const name = d.at('name');
  return /^((abstract_)?class_declaration|interface_declaration|type_alias_declaration|enum_declaration|(generator_)?function_declaration|function_signature|internal_module)$/.test(d.type) && name && name.type !== 'nested_identifier' ? [{ name: name.text, node: d }] : [{ node: d }];
}
function bound(p) {
  if (p.type === 'identifier' || p.type === 'shorthand_property_identifier_pattern') return [{ name: p.text, node: p }];
  if (p.type === 'object_pattern' || p.type === 'array_pattern' || p.type === 'rest_pattern') return p.parts.flatMap(bound);
  if (p.type === 'pair_pattern') return bound(p.at('value'));
  if (p.type === 'assignment_pattern' || p.type === 'object_assignment_pattern') return bound(p.at('left'));
  return [{ node: p }];
}

const grammarOf = (path) => (/\.[mc]?ts$/.test(path) ? 'typescript' : 'tsx');
/** Can a file give this name to others? Not when all that it gives is worked out and the name is not among it. */
export function mayGive(files, path, name) {
  const all = files.keep(`gives ${path}`, () => {
    try { const { names, stars, odd } = exportsOf(files.of(path, grammarOf(path))); return stars.length || odd.length ? null : new Set(names.keys()); } catch (e) { if (!(e instanceof Undecided)) throw e; return null; }
  });
  return !all || all.has(name);
}

/** Thrown where the compiler has nothing to say. */
class Unchecked {}
/**
 * Names across files. There are two questions, and this is the one place that says which of them is asked:
 *
 * (a) `compiler`: does the TypeScript compiler accept what stands there? Only what it reads can turn that: declarations, its
 *     settings, package.json, a comment that tells it to say nothing. What a program does while it runs, and where a bundler sends
 *     an address, it never sees.
 * (b) What is there when the program runs? Then also what another file does to it counts (runs.mjs, turned.mjs, globals.mjs).
 *
 * A TypeScript file asks (a). JavaScript asks (b), and so does TypeScript as soon as JavaScript stands in the way, or a tool alone knows an address.
 */
export class Names {
  constructor(files) { this.files = files; this.runs = new Runs(this); this.compiler = false; }
  /** Answers a question about the file in which something is used: { path, listed } where the compiler rejects it (`listed`: a tsconfig of the project lists that file), true where it is so when the program runs. */
  asks(path, work) {
    this.runs.user = path; this.compiler = TYPED.test(path);
    try { return work(this.file(path)) && (this.compiler ? { path, listed: this.files.r.langs.ecma.listed(path, this.files) } : true); } catch (e) { if (!(e instanceof Unchecked)) throw e; }
    this.compiler = false;
    return work(this.file(path));
  }
  /** The compiler does not check this: the question is what is there when the program runs. */
  unchecked() { if (this.compiler) throw new Unchecked(); }
  /** What was worked out about a file once, for one of the two questions. */
  keep(file, key, work) { return file.keep(`${this.compiler} ${key}`, work); }
  file(path, from, node) { return TYPED.test(path) || PLAIN.test(path) ? this.files.of(path, grammarOf(path), from, node) : stop(from, node, `${path} is not read closely enough`); }
  /** The paths of the files of the project behind `from`. */
  modules(file, from) { return this.files.behind('ecma', { from, name: '*' }, file.path); }
  /** The one file of the project behind `from`, or a stop. */
  target(file, from, node, name = '*') {
    if (this.files.behind('ecma', { from, name }, file.path).found.tool) this.unchecked();
    const to = this.files.one('ecma', { from, name }, file, node);
    if (PLAIN.test(to)) this.unchecked();
    turned(this, file, from, node);
    return this.file(to, file, node);
  }
  /** The declarations behind a name at a place, followed through imports to where they are written. Empty: the file has none of that name. */
  behind(file, node, name, space, seen = new Set()) { return meaning(file, node, name, space).flatMap((d) => this.source(file, d, space, seen)); }
  /** How far the declaration goes that a name means here; null when the file has none. */
  scope(file, n) { return meaning(file, n, n.text, 'value')[0]?.scope || null; }
  /** A declaration by its node: a class, an interface. */
  declaration(file, node) { const n = node.at('name'); return n ? { ...role(file, n), name: n.text, file } : { scope: node, node, is: 'both', name: '', file }; }
  /** Where a declaration comes from, when it only takes the name in. A whole module is { module: file }. */
  source(file, d, space, seen) {
    const s = d.node.type;
    if (s !== 'import_specifier' && s !== 'import_clause' && s !== 'namespace_import' && s !== 'import_require_clause' && s !== 'import_alias') return [d];
    if (s === 'import_require_clause' || s === 'import_alias') stop(file, d.node);
    const statement = [...d.node.around()].find((u) => u.type === 'import_statement'), from = fragment(statement.at('source'));
    if (from === null) stop(file, statement);
    const name = s === 'namespace_import' ? '*' : s === 'import_clause' ? 'default' : d.node.at('name').text, to = this.target(file, from, d.node, name);
    if (s === 'namespace_import') return [{ module: to, node: d.node, file, is: 'both' }];
    const got = this.given(to, name, space, seen);
    return got.length ? got : stop(file, d.node, `${to.path} does not give ${d.name}`);
  }
  /** The declarations a file gives to others under a name; empty when it certainly gives none. */
  given(file, name, space, seen = new Set()) {
    const key = `${file.path} ${name} ${space}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const { names, stars, odd } = exportsOf(file), out = [];
    for (const x of names.get(name) || []) {
      if (x.decl) out.push(this.declaration(file, x.decl));
      else if (x.value) out.push({ node: x.value, scope: file.root, is: 'value', name: '', file });
      else if (x.local) out.push(...this.behind(file, x.node, x.local, space, seen));
      else { const to = this.target(file, x.from, x.node, x.name); out.push(...(x.name === '*' ? [{ module: to, node: x.node, file, is: 'both' }] : this.given(to, x.name, space, seen))); }
    }
    if (out.length || names.has(name)) return [...new Map(out.map((d) => [d.node, d])).values()];
    if (odd.length) stop(file, odd[0], `what ${file.path} gives to others is not all worked out`);
    for (const s of name === 'default' ? [] : stars) out.push(...this.given(this.target(file, s.from, s.node, name), name, space, seen));
    const one = [...new Map(out.map((d) => [d.node, d])).values()];
    if (new Set(one.map((d) => d.file)).size > 1) stop(file, stars[0].node, `${name} is given by more than one file`);
    return one;
  }
  /** Whom a file asks for what it takes in under this name, and by which name: [file, name]. A stop where it does not only take it in. */
  asked(file, d) {
    const statement = [...d.node.around()].find((u) => u.type === 'import_statement'), from = statement && fragment(statement.at('source')), kind = d.node.type;
    if (kind === 'variable_declarator') {
      // `const { pay } = require('./pay')`
      const v = d.node.at('value'), key = d.node.at('name').type === 'object_pattern' && d.node.at('name').parts.map((p) => (p.type === 'pair_pattern' ? [p.at('key'), p.at('value')] : [p, p])).find(([, x]) => x.text === d.name)?.[0], args = v?.type === 'call_expression' && v.at('function').text === 'require' && !meaning(file, v, 'require', 'value').length ? v.at('arguments').parts : [];
      if (!key || !/^(property_identifier|shorthand_property_identifier_pattern)$/.test(key.type) || args.length !== 1 || fragment(args[0]) === null) stop(file, d.node, `${d.name} is declared here`);
      return [this.target(file, fragment(args[0]), d.node, key.text), key.text];
    }
    if (!from || (kind !== 'import_specifier' && kind !== 'import_clause')) stop(file, d.node, `${d.name} is declared here`);
    const name = kind === 'import_clause' ? 'default' : d.node.at('name').text;
    return [this.target(file, from, d.node, name), name];
  }
  /** Does a file certainly not give this name? True, or a stop. */
  gone(file, name) {
    this.shared(file);
    // plain JavaScript can have its types in a file beside it
    if (PLAIN.test(file.path)) for (const end of ['.d.ts', '.d.mts', '.d.cts']) { const p = file.path.replace(PLAIN, end); if (this.files.paths.includes(p)) this.gone(this.file(p, file, file.root), name); }
    for (const space of ['value', 'type']) if (this.given(file, name, space).length || exportsOf(file).names.has(name)) deny(file, file.root, `${file.path} gives ${name}`);
    return true;
  }
  /** What one of Node's own modules gives is an object, and whoever has it can put more into it. Stops when a file that takes it in lets go of it (commonjs.mjs), or could not be looked at. */
  shared(file) {
    if (file.root.parts.some((n) => n.type === 'export_statement') || !isCommon(file)) return;
    const { r } = this.files, left = new Set(this.files.rest), takers = this.files.takers(file.path).filter((p) => languageOf(p) === 'ecma' && !left.has(p));
    // (of one that the graph leaves out it is not asked what it does with it)
    for (const [p, text] of this.files.texts(this.files.rest.filter((p) => languageOf(p) === 'ecma'))) for (const [, from] of text.matchAll(/['"`](\.{1,2}\/[^'"`\n]*)['"`]/g)) if (this.modules({ path: p }, from).includes(file.path)) stop({ path: p }, null, `it takes in ${file.path}, and is not read closely`);
    for (const p of takers) {
      const m = r.file(p) || stop(file, null, `${p} could not be opened`);
      if (p !== file.path && m.lets?.some((from) => this.files.behind('ecma', { from, name: '*' }, p).includes(file.path))) stop({ path: p }, null, `it can put more into what ${file.path} gives`);
    }
  }
}

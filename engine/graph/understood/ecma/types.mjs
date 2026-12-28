// TypeScript: what a value certainly is, and everything that a class or an interface has. Followed as the compiler does, from
// the syntax alone; whatever is met that is not worked out here stops the answer (files.mjs).
import { stop } from '../files.mjs';
import { FUNCTIONS, fragment, role } from './names.mjs';

const CLASS = new Set(['class_declaration', 'abstract_class_declaration', 'class']);
const isClass = (d) => !d.module && CLASS.has(d.node.type);
const isInterface = (d) => !d.module && d.node.type === 'interface_declaration';
const LOOPS = new Set(['for_statement', 'for_in_statement', 'while_statement', 'do_statement']);
const isNothing = (n) => n.type === 'null' || n.type === 'undefined' || (n.type === 'identifier' && n.text === 'undefined') || ((n.type === 'literal_type' || n.type === 'predefined_type') && /^(null|undefined)$/.test(n.text));

/** Only the types are closed: JavaScript lets a program add to anything while it runs. */
const closed = (d) => (/\.[mc]?tsx?$/.test(d.file.path) ? d : stop(d.file, d.node, 'JavaScript lets a program add to it while it runs'));

export class Types {
  constructor(names, added) { this.names = names; this.added = added; added.types = this; this.busy = new Set(); }

  // What a value is: { decl, static }. `decl` is the class or the interface it is an object of, or with `static` the class itself.

  value(file, n) {
    closed({ file, node: n });
    if (this.busy.has(n)) stop(file, n, `what ${n.text} is depends on itself`);
    this.busy.add(n);
    try { return this.worked(file, n); } finally { this.busy.delete(n); }
  }
  worked(file, n) {
    switch (n.type) {
      case 'parenthesized_expression': case 'non_null_expression': return n.parts.length === 1 ? this.value(file, n.parts[0]) : stop(file, n);
      case 'new_expression': return { ...this.classOf(file, n.at('constructor')), static: false };
      // (what a function says that it gives back)
      case 'call_expression': { const l = this.calls.ways(file, n), t = l.length === 1 && l[0].node?.at('return_type'); return t ? this.said(l[0].file, t) : stop(file, n); }
      case 'as_expression': case 'satisfies_expression': return n.type === 'as_expression' && n.parts.length === 2 ? this.type(file, n.parts[1]) : stop(file, n);
      case 'this': { const v = this.owner(file, n); this.steady(file, n, n); return v; }
      case 'identifier': { const v = this.variable(file, n); this.steady(file, n, n); return v; }
      case 'member_expression': { const v = this.held(file, n); this.steady(file, n, n); return v; }
      default: return stop(file, n);
    }
  }
  /** A name: a class, or what it was declared or made as. */
  variable(file, n) {
    const l = this.names.behind(file, n, n.text, 'value');
    if (!l.length) stop(file, n, `${n.text} is not declared in ${file.path}`);
    if (l.every(isClass) && l.length === 1) return { decl: l[0], static: true };
    if (l.length !== 1 || l[0].module || l[0].part) stop(file, n, `${n.text} is more than one thing, or a part of one`);
    const d = l[0], at = d.node, kind = at.type;
    if (kind === 'required_parameter' || kind === 'optional_parameter') return at.at('type') ? this.said(d.file, at.at('type')) : stop(d.file, at, `${n.text} has no type of its own`);
    if (kind === 'variable_declarator') return at.at('type') ? this.said(d.file, at.at('type')) : at.at('value') ? this.value(d.file, at.at('value')) : stop(d.file, at, `${n.text} has no type of its own`);
    return stop(d.file, at);
  }
  /** `shop.shelf`: the field as the class says it, or as it is made there. */
  held(file, n) {
    const p = n.at('property'), of = this.value(file, n.at('object')), l = p?.type === 'property_identifier' || p?.type === 'private_property_identifier' ? this.members(of).get(p.text) : null;
    if (l?.length !== 1) stop(file, n, `${n.text} is not worked out here`);
    const [{ file: at, node }] = l;
    if (node.type !== 'public_field_definition' && node.type !== 'property_signature' && node.type !== 'required_parameter' && node.type !== 'optional_parameter') stop(at, node);
    return node.at('type') ? this.said(at, node.at('type')) : node.at('value')?.type === 'new_expression' ? this.value(at, node.at('value')) : stop(at, node, `${p.text} has no type of its own`);
  }
  /** `this`: an object of the class whose method it stands in, unless the function says what `this` is. */
  owner(file, n) {
    const f = home(n), body = f?.up;
    if (!f || body?.type !== 'class_body') stop(file, n, 'what this stands for is not worked out here');
    if (f.at('parameters')?.parts.some((p) => p.at('pattern')?.type === 'this')) stop(file, f, 'the function says itself what this is');
    return { decl: this.names.declaration(file, body.up), static: f.has('static') };
  }
  /** The one class that a name in an expression stands for. */
  classOf(file, n) {
    let l;
    if (n.type === 'identifier') l = this.names.behind(file, n, n.text, 'value');
    else if (n.type === 'member_expression' && n.at('object').type === 'identifier' && n.at('property').type === 'property_identifier') l = this.within(file, n.at('object'), n.at('property').text, 'value');
    else stop(file, n, `${n.text} is not the plain name of a class`);
    return l.length === 1 && isClass(l[0]) ? { decl: l[0] } : stop(file, n, `${n.text} is not known to be one class`);
  }
  /** `ns.Shelf`, where ns is a file taken in as a whole. */
  within(file, ns, name, space) {
    const l = this.names.behind(file, ns, ns.text, 'value');
    return l.length === 1 && l[0].module ? this.names.given(l[0].module, name, space) : stop(file, ns, `${ns.text} is not a file taken in as a whole`);
  }

  // What a type stands for.

  said(file, annotation) { return annotation.type === 'type_annotation' && annotation.parts.length === 1 ? this.type(file, annotation.parts[0]) : stop(file, annotation); }
  type(file, n) {
    switch (n.type) {
      case 'type_identifier': return this.known(file, n, this.names.behind(file, n, n.text, 'type'));
      case 'generic_type': return this.type(file, n.at('name'));
      case 'nested_type_identifier': return n.at('module').type === 'identifier' ? this.known(file, n, this.within(file, n.at('module'), n.at('name').text, 'type')) : stop(file, n);
      case 'parenthesized_type': return n.parts.length === 1 ? this.type(file, n.parts[0]) : stop(file, n);
      // (a call on nothing is another mistake, and does not make a method be there)
      case 'union_type': { const l = n.parts.filter((x) => !isNothing(x)); return l.length === 1 ? this.type(file, l[0]) : stop(file, n); }
      default: return stop(file, n);
    }
  }
  known(file, n, l) {
    if (!l.length) stop(file, n, `${n.text} is not declared in ${file.path}`);
    if (l.length === 1 && l[0].node.type === 'type_alias_declaration' && !l[0].module) return this.type(l[0].file, l[0].node.at('value'));
    return l.every((d) => isClass(d) || isInterface(d)) ? { decl: l.find(isClass) || l[0], static: false } : stop(l[0].file, l[0].node, `${n.text} stands for something that is not worked out (${l.find((d) => !isClass(d) && !isInterface(d)).node.type.replaceAll('_', ' ')})`);
  }

  // What it has.

  /** Every declaration of a class or an interface: those of its name beside it, which the compiler puts together, and those another file adds. */
  parts(d) {
    closed(d);
    return this.names.runs.keep(d.file, d.node, () => {
      const beside = d.name && d.scope !== d.node ? this.names.behind(d.file, d.node, d.name, 'type') : [d];
      const same = beside.some((x) => x.node === d.node) ? beside : [d];
      for (const x of same) if (!isClass(x) && !isInterface(x)) stop(x.file, x.node);
      return [...same, ...this.added.to(d)];
    });
  }
  /** Map name -> [{ node, file }] of all that an object has, or with `static` of what the class itself has. A stop where a program can put in more, or something else. */
  members(v) {
    const l = this.declared(v);
    for (const x of l.classes) this.added.hidden(x);
    return l;
  }
  /** The same, of what is declared: a name in it is there, whatever a program puts in besides. `classes`: every class it comes from. */
  declared(v, above = []) {
    const { decl } = v;
    if (above.includes(decl.node)) stop(decl.file, decl.node, `${decl.name} is made of itself`);
    return this.names.runs.keep(decl.file, `${v.static ? 'class' : 'object'} ${decl.node.start}`, () => {
      const out = Object.assign(new Map(), { classes: [] }), put = (name, x) => { if (name !== null) out.set(name, [...out.get(name) || [], x]); }, parts = v.static ? [decl] : this.parts(decl);
      const more = (base) => { const had = new Set(out.keys()), its = this.declared(base, [...above, decl.node]); out.classes.push(...its.classes); for (const [n, l] of its) if (!had.has(n)) out.set(n, l); };
      if (v.static) for (const x of this.names.behind(decl.file, decl.node, decl.name || ' ', 'value')) if (x.node !== decl.node && !isInterface(x)) stop(x.file, x.node, `${decl.name} has another part`);
      if (v.static) this.parts(decl);
      out.classes.push(...parts.filter(isClass));
      for (const { file, node } of parts) {
        const body = node.at('body');
        if (!body) stop(file, node);
        if ([node, node.up].some((x) => (x === node || x.type === 'export_statement') && x.parts.some((y) => y.type === 'decorator'))) stop(file, node, `the decorator at ${decl.name} can add to it`);
        for (const m of body.parts) this.member(file, m, v.static, put);
      }
      for (const { file, node } of parts) for (const h of node.parts) {
        if (h.type === 'class_heritage') for (const x of h.parts) {
          if (x.type === 'extends_clause') { const [base, ...rest] = x.parts; if (rest.some((y) => y.type !== 'type_arguments')) stop(file, x); more({ ...this.classOf(file, base), static: v.static }); }
          else if (x.type !== 'implements_clause') stop(file, x);
        } else if (h.type === 'extends_type_clause') for (const t of h.parts) more(this.type(file, t));
        else if (!h.field) stop(file, h);
      }
      return out;
    });
  }
  /** One line of the body of a class or an interface. */
  member(file, m, fixed, put) {
    switch (m.type) {
      case 'method_definition': case 'method_signature': case 'abstract_method_signature': case 'public_field_definition': case 'property_signature': {
        const name = this.named(file, m.at('name')), back = m.at('return_type');
        if (back && /^(type_predicate_annotation|asserts_annotation)$/.test(back.type) && [...back.all()].some((x) => x.type === 'this')) stop(file, m, `${name} says more about the object it is called on`);
        if (m.has('static') === fixed) put(name, { file, node: m });
        if (!fixed && name === 'constructor' && m.type === 'method_definition') for (const p of m.at('parameters').parts) if (p.parts.some((x) => x.type === 'accessibility_modifier' || x.type === 'override_modifier') || p.has('readonly')) put(p.at('pattern').type === 'identifier' ? p.at('pattern').text : stop(file, p), { file, node: p });
        return;
      }
      case 'decorator': return;   // what stands at one member says something about that member
      default: stop(file, m);
    }
  }
  /** What a member is called; null for one that goes by a symbol. */
  named(file, n) {
    if (n.type === 'property_identifier' || n.type === 'private_property_identifier' || n.type === 'number') return n.text;
    if (n.type === 'string') return fragment(n) ?? stop(file, n);
    if (n.type !== 'computed_property_name' || n.parts.length !== 1) return stop(file, n);
    const e = n.parts[0];
    if (e.type === 'string') return fragment(e) ?? stop(file, e);
    if (e.type === 'member_expression' && e.at('object').text === 'Symbol' && !this.names.behind(file, e, 'Symbol', 'value').length) return null;
    if (e.type !== 'identifier') return stop(file, e, `the name [${e.text}] is worked out while the program runs`);
    const l = this.names.behind(file, e, e.text, 'value'), d = l[0]?.node, v = l.length === 1 && d.type === 'variable_declarator' && d.up.has('const') && !d.at('type') ? d.at('value') : null;
    return (v && fragment(v)) ?? stop(file, e, `the name [${e.text}] is not known`);
  }

  // Is a name still what it was declared as, at the place where it is used? A condition can say more about it.

  /** `at`: the value, `n` the place of the call. Every place that names it and that the program can have come through before is looked at. */
  steady(file, at, n) {
    const chain = [];
    let root = at;
    while (root.type !== 'identifier' && root.type !== 'this') { if (root.type === 'member_expression') { chain.unshift(root.at('property').text); root = root.at('object'); } else if (root.parts.length === 1) root = root.parts[0]; else stop(file, root); }
    const own = root.type === 'this' ? home(root) : null, scope = own || this.names.scope(file, root);
    if (!scope) stop(file, root);
    const inside = [...n.around()].filter((u) => FUNCTIONS.has(u.type)), loops = [...n.around()].filter((u) => LOOPS.has(u.type) && u.inside(scope));
    for (const m of file.keep(`named ${root.text}`, () => [...file.root.all()].filter((x) => (root.type === 'this' ? x.type === 'this' : (x.type === 'identifier' || x.type === 'shorthand_property_identifier') && x.text === root.text)))) {
      if (m === root || !m.inside(scope) || (own ? home(m) !== own : role(file, m) !== 'use' || this.names.scope(file, m) !== scope)) continue;
      if (m.start > n.end && !loops.some((l) => m.inside(l))) continue;                     // it comes after
      const f = [...m.around()].find((u) => FUNCTIONS.has(u.type));
      if (f && !inside.includes(f)) continue;                                               // it stands in another function
      let x = m, i = 0;
      for (;;) {
        this.plain(file, x);
        const u = x.up;
        if (i >= chain.length || x.field !== 'object') break;
        if (u.type === 'subscript_expression') stop(file, u, `${u.text} may be ${at.text}`);
        if (u.type !== 'member_expression' || u.at('property').text !== chain[i++]) break;
        x = u;
      }
    }
  }
  /** Is this a place where a value is only used, and nothing more is learned about it? */
  plain(file, n) {
    const u = n.up, key = `${u.type}.${n.field}`;
    if (PLAIN.has(key) || /(_type|_annotation|^type_arguments|^asserts|^type_predicate)$/.test(u.type)) return;   // (a type says nothing about a value)
    if (THROUGH.has(key)) return void this.plain(file, u);
    if (key === 'binary_expression.left' || key === 'binary_expression.right') {
      const op = u.at('operator').text, other = u.at(n.field === 'left' ? 'right' : 'left');
      if (SAME.has(op) ? isNothing(other) : ORDER.has(op) || (op === 'in' && n.field === 'left') || (op === 'instanceof' && n.field === 'right')) return;
    }
    if (key === 'unary_expression.argument' && u.at('operator').text !== 'typeof') return;
    if (key === 'arguments.' && u.up.type === 'new_expression') return;
    if (key === 'arguments.' && u.up.type === 'call_expression') return void this.asked(file, u.up);
    stop(file, u, `${u.text.split('\n')[0]} can say more about ${n.text}`);
  }
  /** A function that is given the value: it can answer what the value is, or refuse it. Then what is done with the answer counts. */
  asked(file, call) {
    let n = call;
    for (;;) {
      const u = n.up, key = `${u.type}.${n.field}`;
      if (key === 'parenthesized_expression.' || key === 'non_null_expression.') { n = u; continue; }
      if (ANSWER.has(key)) return;
      if (key === 'variable_declarator.value' && (u.at('type') || u.at('name').type !== 'identifier' || !u.up.has('const'))) return;
      return this.quiet(file, call);
    }
  }
  /** Does the function that is called say that it only gives a value? */
  quiet(file, call) {
    const f = call.at('function'), said = f.text.split('\n')[0];
    const l = f.type === 'identifier' ? this.names.behind(file, f, f.text, 'value') : f.type === 'member_expression' ? this.members(this.value(file, f.at('object'))).get(f.at('property').text) || [] : [];
    if (!l.length) stop(file, call, `what ${said} says about its argument is not known`);
    for (const { node, file: at } of l) {
      const fn = node?.type === 'variable_declarator' && !node.at('type') ? node.at('value') : node, back = fn?.at('return_type');
      if (!back || !/^(function_declaration|function_signature|arrow_function|function_expression|method_definition|method_signature)$/.test(fn.type) || back.type !== 'type_annotation') stop(at || file, node, `${said} does not say what it answers`);
    }
  }
}

/** The function whose `this` it is, or what stands in a class for one. */
function home(n) {
  let from = n;
  for (const u of n.around()) {
    if (u.type === 'method_definition' || u.type === 'public_field_definition') return from.field === 'body' || from.field === 'parameters' || from.field === 'value' ? u : null;
    if (u.type === 'class_static_block' || u.type === 'class_body' || u.type === 'program' || u.type === 'internal_module' || (FUNCTIONS.has(u.type) && u.type !== 'arrow_function')) return null;
    from = u;
  }
  return null;
}

const list = (s) => new Set(s.split(/\s+/));
const SAME = list('=== == !== !=');
const ORDER = list('&& || ?? + - * / % ** < > <= >= & | ^ << >> >>>');
/** The value goes through: what is learned about the whole is learned about it. */
const THROUGH = list('parenthesized_expression. non_null_expression. as_expression. satisfies_expression. type_assertion. sequence_expression. sequence_expression.left sequence_expression.right assignment_expression.left');
/** The value is taken, given on, or asked whether it is there at all. */
const PLAIN = list(`member_expression.object subscript_expression.object subscript_expression.index call_expression.function new_expression.constructor spread_element. array. pair.value object. variable_declarator.value assignment_expression.right
  augmented_assignment_expression.left augmented_assignment_expression.right update_expression.argument ternary_expression.condition ternary_expression.consequence ternary_expression.alternative await_expression. yield_expression. arrow_function.body return_statement.
  throw_statement. expression_statement. template_substitution. for_in_statement.left for_in_statement.right for_statement.condition for_statement.increment switch_case.value required_parameter.value optional_parameter.value assignment_pattern.right object_assignment_pattern.right
  public_field_definition.value computed_property_name. decorator. extends_clause.value export_statement.value export_specifier.name type_query. nested_identifier.object nested_type_identifier.module jsx_expression. jsx_opening_element.name jsx_closing_element.name jsx_self_closing_element.name
  if_statement.condition while_statement.condition do_statement.condition`);
/** The answer of a function is only a value there: it decides nothing. */
const ANSWER = list(`member_expression.object subscript_expression.object subscript_expression.index call_expression.function arguments. spread_element. array. pair.value assignment_expression.right await_expression. yield_expression. arrow_function.body return_statement. throw_statement.
  template_substitution. for_in_statement.right required_parameter.value optional_parameter.value assignment_pattern.right object_assignment_pattern.right public_field_definition.value computed_property_name. jsx_expression. export_statement.value`);

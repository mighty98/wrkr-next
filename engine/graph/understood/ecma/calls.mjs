// TypeScript: how many arguments a call has to have at least, from every way the function is declared.
import { deny, stop } from '../files.mjs';

const CODE = new Set(['arrow_function', 'function_expression', 'generator_function']);
/** Types that are never `void`, whatever is in them: a parameter that may be `void` can be left out. */
const SOLID = new Set(['literal_type', 'array_type', 'tuple_type', 'function_type', 'constructor_type', 'object_type', 'template_literal_type']);
const METHOD = /^(method_definition|method_signature|abstract_method_signature)$/;

export class Calls {
  constructor(names, types) { this.names = names; this.types = types; types.calls = this; }

  /** Does this call certainly give too few arguments, whichever way of the function is meant? True, or a stop. */
  short(file, call) {
    const args = call.at('arguments');
    if (args && args.type !== 'arguments') stop(file, args);
    const given = args?.parts || [], spread = given.find((a) => a.type === 'spread_element');
    if (spread) stop(file, spread, 'it is not known how many arguments this is');
    for (const f of this.ways(file, call)) {
      if (!f.node) deny(f.file, f.at, 'it asks for nothing');
      const list = f.node.at('parameters')?.parts.filter((p) => p.type !== 'decorator' && p.at('pattern')?.type !== 'this');
      if (!list) stop(f.file, f.node);
      if (!list.slice(given.length).some((p) => this.needed(f.file, p))) deny(f.file, f.node, 'the arguments are enough for it');
    }
    return true;
  }
  /** Has this parameter to be given? */
  needed(file, p) {
    if (p.type === 'optional_parameter') return false;
    if (p.type !== 'required_parameter') return stop(file, p);
    const pattern = p.at('pattern'), t = p.at('type');
    if (p.at('value') || pattern.type === 'rest_pattern') return false;
    if (!/^(identifier|object_pattern|array_pattern)$/.test(pattern.type)) stop(file, pattern);
    if (!t) return true;
    return t.type === 'type_annotation' && t.parts.length === 1 ? this.solid(file, t.parts[0]) : stop(file, t);
  }
  /** Is this type certainly not `void`? True, false for `void` itself, a stop where that is not known. */
  solid(file, n) {
    if (n.type === 'predefined_type') return n.text !== 'void';
    if (SOLID.has(n.type)) return true;
    if (n.type === 'union_type' || n.type === 'parenthesized_type') return n.parts.every((x) => this.solid(file, x));
    if (n.type === 'generic_type') return this.solid(file, n.at('name'));
    if (n.type !== 'type_identifier') return stop(file, n);
    const l = this.names.behind(file, n, n.text, 'type');
    // what the language itself has under this name and can be made with \`new\` is a class
    if (!l.length) return typeof globalThis[n.text] === 'function' || stop(file, n, `${n.text} is not declared in ${file.path}`);
    if (l.length === 1 && !l[0].module && l[0].node.type === 'type_alias_declaration') return this.solid(l[0].file, l[0].node.at('value'));
    return l.every((d) => !d.module && /^((abstract_)?class_declaration|interface_declaration|enum_declaration)$/.test(d.node.type)) || stop(l[0].file, l[0].node);
  }

  /** Every way in which the function behind a call is declared: [{ file, node }]; without a node it asks for nothing. */
  ways(file, call) {
    if (call.type === 'new_expression') return this.made(this.types.classOf(file, call.at('constructor')).decl);
    const f = call.at('function');
    if (f.type === 'identifier') return this.functions(file, f, this.names.behind(file, f, f.text, 'value'));
    if (f.type !== 'member_expression') return stop(file, f);
    const o = f.at('object'), name = f.at('property').text;
    if (o.type === 'identifier') { const l = this.names.behind(file, o, o.text, 'value'); if (l.length === 1 && l[0].module) return this.functions(file, f, this.names.given(l[0].module, name, 'value')); }
    const l = this.types.members(this.types.value(file, o)).get(name) || stop(file, f, `${name} is not there`);
    return l.map((x) => (METHOD.test(x.node.type) && !x.node.has('get') && !x.node.has('set') && !x.node.has('?') ? x : stop(x.file, x.node)));
  }
  functions(file, at, l) {
    if (!l.length) stop(file, at, `${at.text} is not declared in ${file.path}`);
    return l.map((d) => {
      if (d.module) return stop(file, at);
      if (this.types.added.to(d).length) stop(d.file, d.node, `more is declared for ${d.name}`);
      if (/^((generator_)?function_declaration|function_signature)$/.test(d.node.type)) return d;
      const v = l.length === 1 && d.node.type === 'variable_declarator' && !d.part && d.node.up.has('const') && !d.node.at('type') ? d.node.at('value') : null;
      return v && CODE.has(v.type) ? { file: d.file, node: v } : stop(d.file, d.node);
    });
  }
  /** What a class is made with: its constructors, or those of what it is made from. */
  made(decl) {
    this.types.members({ decl, static: true });
    const all = decl.node.at('body').parts.filter((m) => METHOD.test(m.type) && this.types.named(decl.file, m.at('name')) === 'constructor' && !m.has('static'));
    if (all.length) return all.map((node) => ({ file: decl.file, node }));
    const base = decl.node.parts.find((x) => x.type === 'class_heritage')?.parts.find((x) => x.type === 'extends_clause');
    return base ? this.made(this.types.classOf(decl.file, base.parts[0]).decl) : [{ file: decl.file, at: decl.node }];
  }
}

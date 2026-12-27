// Go: the type a value certainly has, and everything that can be asked of it. A type is fixed where the value is declared, so
// nothing on the way can change it. Whatever is met that is not worked out here stops the answer (files.mjs).
import { stop } from '../files.mjs';
import { BASIC } from './names.mjs';
import { folder, namesOf } from './package.mjs';

/** Types without a method and without a field, whatever they are made of. */
const PLAIN = new Set(['map_type', 'slice_type', 'array_type', 'function_type', 'channel_type']);
const isType = (d) => d.node.type === 'type_spec' || d.node.type === 'type_alias';
const only = (file, n) => (n.parts.length === 1 ? n.parts[0] : stop(file, n));

export class Types {
  constructor(packages) { this.packages = packages; this.busy = new Set(); }

  // A type here is one that has a name: { file, node }, the place where it is declared. A pointer to it has the same methods and fields.

  type(file, n) {
    switch (n.type) {
      case 'type_identifier': case 'identifier': {
        const { local, tops } = this.packages.meaning(file, n, n.text);
        return this.declared(file, n, local || (tops ? this.packages.one(file, tops, n) : stop(file, n, `${n.text} is not a type of the project`)));
      }
      case 'qualified_type': return this.other(file, n, n.at('package'), n.at('name').text);
      case 'selector_expression': return n.at('operand').type === 'identifier' ? this.other(file, n, n.at('operand'), n.at('field').text) : stop(file, n);
      case 'generic_type': return this.type(file, n.at('type'));
      case 'pointer_type': case 'parenthesized_type': case 'parenthesized_expression': return this.type(file, only(file, n));
      case 'unary_expression': return n.at('operator').text === '*' ? this.type(file, n.at('operand')) : stop(file, n);
      default: return stop(file, n);
    }
  }
  declared(file, n, d) {
    if (d.node.type === 'type_spec') return { file: d.file, node: d.node };
    return d.node.type === 'type_alias' && !d.node.at('type_parameters') ? this.type(d.file, d.node.at('type')) : stop(d.file, d.node, `${n.text} is not a type of its own`);
  }
  /** `shop.Shelf` */
  other(file, n, pack, name) {
    if (this.packages.meaning(file, pack, pack.text).local) stop(file, n);
    const l = this.packages.imported(file, pack.text, n)?.tops.get(name);
    return l ? this.declared(file, n, this.packages.one(file, l, n)) : stop(file, n, `${n.text} is not a type of the project`);
  }

  value(file, n) {
    if (this.busy.has(n)) stop(file, n, `what ${n.text} is depends on itself`);
    this.busy.add(n);
    try { return this.worked(file, n); } finally { this.busy.delete(n); }
  }
  worked(file, n) {
    switch (n.type) {
      case 'parenthesized_expression': return this.value(file, only(file, n));
      case 'unary_expression': return /^[&*]$/.test(n.at('operator').text) ? this.value(file, n.at('operand')) : stop(file, n);
      case 'composite_literal': case 'type_assertion_expression': case 'type_conversion_expression': return this.type(file, n.at('type'));
      case 'identifier': return this.variable(file, n);
      case 'call_expression': return this.result(file, n, 0, 1);
      case 'selector_expression': return this.field(file, n);
      default: return stop(file, n);
    }
  }
  variable(file, n) {
    const { local, tops } = this.packages.meaning(file, n, n.text), d = local || (tops ? this.packages.one(file, tops, n) : stop(file, n, `${n.text} is not declared in the project`)), at = d.node;
    switch (at.type) {
      case 'parameter_declaration': return this.type(d.file, at.at('type'));
      case 'var_spec': return at.at('type') ? this.type(d.file, at.at('type')) : this.given(d.file, namesOf(at), at.at('value') || stop(d.file, at), n.text);
      case 'short_var_declaration': return this.given(d.file, at.at('left').parts, at.at('right'), n.text);
      case 'type_switch_statement': {
        const types = [...n.around()].find((u) => u.type === 'type_case' && u.up === at)?.kids.filter((k) => k.field === 'type' && k.named) || [];
        return types.length === 1 ? this.type(d.file, types[0]) : stop(file, n, `${n.text} can be more than one thing here`);
      }
      default: return stop(d.file, at);
    }
  }
  /** `a, b := f(), g()` and `a, b := f()`: what the name on the left is given. */
  given(file, names, values, name) {
    const i = names.findIndex((x) => x.text === name), l = values.parts;
    if (l.length === names.length) return this.value(file, l[i]);
    if (l.length === 1 && l[0].type === 'type_assertion_expression' && i === 0) return this.value(file, l[0]);   // `s, ok := a.(*Shelf)`
    return l.length === 1 && l[0].type === 'call_expression' ? this.result(file, l[0], i, names.length) : stop(file, values, `what ${name} is given is not worked out`);
  }
  /** One of the `of` results of a call. */
  result(file, call, i, of) {
    const f = call.at('function');
    if (f.type === 'identifier' && f.text === 'new') { const { local, tops } = this.packages.meaning(file, f, 'new'); if (!local && !tops) return this.type(file, call.at('arguments').parts[0]); }
    const l = this.called(file, f);
    if (l.type) return l.type;   // `Shelf(x)`: another type for the same value
    const types = l.map(({ file: at, node }) => {
      const r = node.at('result') || stop(at, node, 'it gives nothing'), all = r.type === 'parameter_list' ? r.parts.flatMap((p) => Array(namesOf(p).length || 1).fill(p.at('type'))) : [r];
      return all.length === of ? this.type(at, all[i]) : stop(at, r);
    });
    return types.every((t) => t.node === types[0].node) ? types[0] : stop(file, call, 'it can give more than one thing');
  }
  /** The functions behind what is called: [{ file, node, first }], `first`: the object is handed over as the first argument; or { type } where a type is called. */
  called(file, f) {
    if (f.type === 'parenthesized_expression') return this.called(file, only(file, f));
    if (f.type === 'identifier') {
      const { local, tops } = this.packages.meaning(file, f, f.text);
      return this.functions(file, f, local ? [local] : tops || stop(file, f, `${f.text} is not declared in the project`));
    }
    if (f.type !== 'selector_expression') return stop(file, f);
    const o = f.at('operand'), name = f.at('field').text, pack = this.pack(file, o);
    if (pack) return this.functions(file, f, pack.tops.get(name) || stop(file, f, `${f.text} is not there`));
    const by = this.asType(file, o), l = this.select(by || this.value(file, o), name) || stop(file, f, `${name} is not there`);
    return l.map((x) => (x.node.type === 'method_declaration' || x.node.type === 'method_spec' ? { ...x, first: !!by } : stop(x.file, x.node)));
  }
  functions(file, n, l) {
    if (l.every((d) => d.node.type === 'function_declaration')) return l;
    return l.every(isType) ? { type: this.declared(file, n, this.packages.one(file, l, n)) } : stop(l[0].file, l[0].node);
  }
  /** The package a name stands for; null when it stands for a value or a type. */
  pack(file, n) {
    if (n.type !== 'identifier') return null;
    const { local, tops } = this.packages.meaning(file, n, n.text);
    return local || tops ? null : this.packages.imported(file, n.text, n) || stop(file, n, `${n.text} is not of the project`);
  }
  /** `Shelf.Far`, `(*Shelf).Far`, `shop.Shelf.Far`: the type, where a method is taken from the type itself; null for a value. */
  asType(file, n) {
    let x = n;
    while (x.type === 'parenthesized_expression' || (x.type === 'unary_expression' && x.at('operator').text === '*')) x = x.type === 'unary_expression' ? x.at('operand') : only(file, x);
    let l = null;
    if (x.type === 'identifier') { const { local, tops } = this.packages.meaning(file, x, x.text); l = local ? [local] : tops; }
    else if (x.type === 'selector_expression') { const pack = this.pack(file, x.at('operand')); l = pack?.tops.get(x.at('field').text); }
    return l?.length && l.every(isType) ? this.type(file, x) : null;
  }
  field(file, n) {
    const o = n.at('operand'), name = n.at('field').text, pack = this.pack(file, o);
    if (pack) { const d = this.packages.one(file, pack.tops.get(name) || stop(file, n), n); return d.node.type === 'var_spec' && d.node.at('type') ? this.type(d.file, d.node.at('type')) : stop(d.file, d.node); }
    const l = this.asType(file, o) ? null : this.select(this.value(file, o), name);
    return l?.length === 1 && l[0].node.type === 'field_declaration' ? this.type(l[0].file, l[0].node.at('type')) : stop(file, n, `what ${n.text} is is not worked out`);
  }

  // What a type has.

  /** What goes by this name on a value of the type: the nearest, as the language looks for it (specification, "Selectors"); null when there is none at any depth. */
  select(type, name) {
    const seen = new Set();
    for (let level = [type]; level.length;) {
      const hit = [], next = [];
      for (const t of level) { if (seen.has(t.node)) continue; seen.add(t.node); const own = this.own(t); hit.push(...own.names.get(name) || []); next.push(...own.inner); }
      if (hit.length) return hit;
      for (const t of level) this.packages.written(folder(t.file.path));
      level = next.map((x) => x());   // (one that is not of the project is only asked for when nothing nearer has the name)
    }
    return null;
  }
  /** What stands in the type itself: { names: Map name -> [{ file, node }], inner: [() => type] }, `inner` what it takes in. */
  own(type) {
    return type.file.keep(`own ${type.node.start}`, () => {
      const names = new Map(), inner = [], put = (n, x) => names.set(n, [...names.get(n) || [], x]);
      this.under(type.file, type.node.at('type'), put, inner);
      for (const m of this.methods(type)) put(m.node.at('name').text, m);
      return { names, inner };
    });
  }
  /** What a type has by what it is made of. */
  under(file, n, put, inner) {
    if (PLAIN.has(n.type)) return undefined;
    switch (n.type) {
      case 'parenthesized_type': return this.under(file, only(file, n), put, inner);
      case 'struct_type':
        for (const f of n.parts.flatMap((l) => (l.type === 'field_declaration_list' ? l.parts : stop(file, l)))) {
          const own = f.type === 'field_declaration' ? namesOf(f) : stop(file, f), t = f.at('type');
          for (const x of own) put(x.text, { file, node: f });
          if (!own.length) { put(last(file, t), { file, node: f }); inner.push(() => this.type(file, t)); }
        }
        return undefined;
      case 'interface_type':
        for (const m of n.parts) {
          if (m.type === 'method_spec') put(m.at('name').text, { file, node: m });
          else if (m.type === 'constraint_elem' && m.parts.length === 1) this.face(file, m.parts[0], inner);
          else stop(file, m);
        }
        return undefined;
      case 'type_identifier': if (this.isLanguage(file, n)) return BASIC.has(n.text) || n.text === 'any' ? undefined : stop(file, n, `${n.text} is not a type of the project`);
      // falls through
      case 'qualified_type': case 'generic_type': { const t = this.type(file, n); return this.under(t.file, t.node.at('type'), put, inner); }   // `type Box Shelf`: what Shelf is made of, without its methods
      default: return stop(file, n);
    }
  }
  /** Is this name one of the language, for nothing in the project has it? */
  isLanguage(file, n) { const { local, tops } = this.packages.meaning(file, n, n.text); return !local && !tops; }
  /** An interface that takes in another. */
  face(file, n, inner) {
    if (!/^(type_identifier|qualified_type|generic_type)$/.test(n.type)) stop(file, n);
    if (!(n.type === 'type_identifier' && /^(any|comparable)$/.test(n.text) && this.isLanguage(file, n))) inner.push(() => this.type(file, n));
  }
  /** The methods written for a type, wherever in its package, under each name it goes by. */
  methods(type) {
    if (type.node.up.up?.type !== 'source_file') return [];   // a type inside a function has none
    const pack = this.packages.of(type.file), twins = (pack.tops.get(type.node.at('name').text) || []).filter((d) => d.node.type === 'type_spec');
    return pack.methods.filter(({ file, node }) => {
      // a file that has a type of this name itself is for another build
      if (twins.some((d) => d.file === file && d.node !== type.node)) return false;
      const p = node.at('receiver').parts;
      if (p.length !== 1 || p[0].type !== 'parameter_declaration') stop(file, node);
      const n = base(file, p[0].at('type')), l = pack.tops.get(n.text) || stop(file, node, `${n.text} is not declared in the package`), own = l.filter((d) => d.file === file);
      return (own.length ? own : l).some((d) => this.declared(d.file, n, d).node === type.node);
    });
  }
}
/** The name a type is written with. */
function base(file, n) { return n.type === 'type_identifier' ? n : n.type === 'generic_type' ? base(file, n.at('type')) : n.type === 'pointer_type' || n.type === 'parenthesized_type' ? base(file, only(file, n)) : stop(file, n); }
/** The name of the field in which a type is taken in: `*shop.Shelf` is `Shelf`. */
const last = (file, n) => (n.type === 'qualified_type' ? n.at('name').text : n.type === 'pointer_type' ? last(file, only(file, n)) : n.type === 'generic_type' ? last(file, n.at('type')) : base(file, n).text);

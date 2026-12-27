// Java: which class a name means, what a value certainly is, and everything that a class has. Followed as the language says it
// (specification, 6.4 and 6.5); whatever is met that is not worked out here stops the answer (files.mjs).
import { Builds } from '../../which/builds.mjs';
import { stop } from '../files.mjs';
import { bodies, local } from './names.mjs';

const TYPES = new Set(['class_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration', 'annotation_type_declaration']);
/** Methods that every object has (specification, 4.3.2), and every enum (8.9.3, java.lang.Enum). understood.test.mjs compares them with Java itself. */
export const OBJECT = new Set(['clone', 'equals', 'finalize', 'getClass', 'hashCode', 'notify', 'notifyAll', 'toString', 'wait']);
export const ENUM = new Set(['values', 'valueOf', 'name', 'ordinal', 'compareTo', 'getDeclaringClass', 'describeConstable']);
/**
 * Marks that write nothing into a class: those of the language, and those of the standards, which are only read. Any other mark
 * may belong to a tool that does.
 */
const LANGUAGE = new Set(['Override', 'Deprecated', 'SuppressWarnings', 'SafeVarargs', 'FunctionalInterface']);
const STANDARDS = /^(java|javax|jakarta)\./;
const SOURCE = { ends: ['.java'], not: /^$/ };
const words = (n) => n.text.replace(/\s+/g, '');
const packageOf = (file) => { const p = file.root.parts.find((n) => n.type === 'package_declaration'); return p ? words(p.parts.at(-1)) : ''; };
/** `import a.b.C` as { name, all, fixed, node }: `all` for `.*`, `fixed` for `static`. */
const importsOf = (file) => file.keep('imports', () => file.root.parts.filter((n) => n.type === 'import_declaration').map((n) => ({ name: words(n.parts[0]), all: n.parts.some((x) => x.type === 'asterisk'), fixed: n.has('static'), node: n })));
const only = (file, n) => (n.parts.length === 1 ? n.parts[0] : stop(file, n));

/** The name of a part of a record: `int a`, `int... b`. */
const partOf = (file, p) => (p.type === 'formal_parameter' ? p.at('name') : p.type === 'spread_parameter' ? p.parts.find((x) => x.type === 'variable_declarator')?.at('name') : null)?.text || stop(file, p);

export class Types {
  constructor(files) { this.files = files; this.busy = new Set(); }
  file(path, from, node) { return this.files.of(path, 'java', from, node); }
  /** Runs `work` unless it is running already: an answer that depends on itself is none. */
  once(file, n, what, work) {
    const key = `${file.path} ${n.start} ${n.end} ${n.type} ${what}`;
    if (this.busy.has(key)) stop(file, n, `${what} depends on itself`);
    this.busy.add(key);
    try { return work(); } finally { this.busy.delete(key); }
  }

  // Which class a name means. A class is { file, node }: its declaration, or the place where one without a name is made.

  /** The class of a package by its name; null when the project has none. */
  top(pack, name, from, node) {
    const out = [], all = this.declared().get(`${pack} ${name}`) || [];
    for (const p of all) if (!p.endsWith('.java')) stop(from, node, `${name} is not written in Java`);
    for (const p of all) { const file = this.file(p, from, node); if (packageOf(file) === pack) for (const d of file.root.parts) if (TYPES.has(d.type) && d.at('name').text === name) out.push({ file, node: d }); }
    if (out.length > 1) stop(from, node, `${name} is written more than once`);
    const { files } = this, why = out.length ? files.keep('builds', () => new Builds(files.paths)).doubt({ path: from.path, pack: packageOf(from) }, { path: out[0].file.path, pack }) : null;
    return why ? files.hold(why, from, node) : out[0] || null;
  }
  /** Which files write a class of a name, by package: every file is read once for it, since asking the project for each name takes as long. */
  declared() {
    return this.classes ||= this.files.each((p) => /\.(java|kt|scala|groovy)$/.test(p), (path, text, all) => {
      const pack = /^\s*package\s+([\w.]+)/m.exec(text)?.[1] || '';
      for (const [, name] of text.matchAll(/\b(?:class|interface|enum|record|object|trait)\s+([\w$]+)/g)) { const key = `${pack} ${name}`, l = all.get(key); if (!l) all.set(key, [path]); else if (l.at(-1) !== path) l.push(path); }
    });
  }
  /** Is this package one of the project's own? */
  hasPackage(pack) {
    this.packages ||= new Set(this.files.paths.filter((p) => p.endsWith('.java')).flatMap((p) => { const l = p.split('/').slice(0, -1); return ['', ...l.map((_, i) => l.slice(i).join('.'))]; }));
    return this.packages.has(pack) || this.files.r.pkgs?.has(pack);
  }

  /** The class that a simple name means at a place; null when nothing of the project goes by it. `stars`: also by `import a.*`, which never comes before a name of the language (6.4.1). */
  named(file, node, name, stars = true) {
    let from = node;
    for (const u of node.around()) {
      if (u.at('type_parameters')?.parts.some((p) => (p.type === 'type_parameter' ? p.parts.find((x) => /identifier$/.test(x.type)).text === name : stop(file, p)))) stop(file, u, `${name} stands for any type here`);
      if (u.type === 'block' || u.type === 'constructor_body' || u.type === 'switch_block_statement_group') { const d = u.parts.find((x) => TYPES.has(x.type) && x.at('name').text === name); if (d) return { file, node: d }; }
      if (TYPES.has(u.type) || (u.type === 'object_creation_expression' && from.type === 'class_body')) {
        if (TYPES.has(u.type) && u.at('name').text === name) return { file, node: u };
        if (from.type.endsWith('_body')) { const d = this.inner({ file, node: u }, name); if (d) return d; }
      }
      if (u.type === 'enum_constant' && from.type === 'class_body') stop(file, u);
      from = u;
    }
    const imports = importsOf(file);
    for (const i of imports) if (!i.all && i.name.endsWith(`.${name}`)) return this.full(file, i.node, i.name) || (i.fixed ? this.fixed(file, i, name) : stop(file, i.node, `${i.name} is outside of the project`));
    const beside = file.root.parts.find((d) => TYPES.has(d.type) && d.at('name').text === name);
    if (beside) return { file, node: beside };
    const near = this.top(packageOf(file), name, file, node);
    if (near) return near;
    this.files.unseen(file, node, [`${file.path.slice(0, file.path.lastIndexOf('/') + 1)}${name}.java`], SOURCE);
    for (const i of stars ? imports : []) if (i.all) {
      if (!i.fixed && this.hasPackage(i.name)) { const d = this.top(i.name, name, file, i.node); if (d) return d; continue; }
      const c = this.full(file, i.node, i.name), d = c ? this.inner(c, name) : stop(file, i.node, `${name} can be one of ${i.name}`);
      if (d) return d;
    }
    return null;
  }
  /** A class written inside another, or inside what that one is made of. */
  inner(c, name) {
    return this.once(c.file, c.node, name, () => {
      const node = this.body(c).find((d) => TYPES.has(d.type) && d.at('name').text === name);
      return node ? { file: c.file, node } : this.bases(c).map((b) => this.inner(b, name)).find(Boolean) || null;
    });
  }
  /** `a.b.Shelf.Inner` from its first package on; null when the project has none of that name. */
  full(file, node, name) {
    const l = name.split('.');
    for (let i = 0; i < l.length; i++) {
      const pack = l.slice(0, i).join('.');
      if (!this.hasPackage(pack)) continue;
      let c = this.top(pack, l[i], file, node);
      for (const n of l.slice(i + 1)) c &&= this.inner(c, n);
      if (c) return c;
    }
    return null;
  }
  /** `import static a.b.Shelf.far`: the class it is taken from has to be seen to know that this is no class. */
  fixed(file, i, name) { const c = this.full(file, i.node, i.name.slice(0, i.name.lastIndexOf('.'))) || stop(file, i.node, `${i.name} is outside of the project`); return this.inner(c, name); }

  type(file, n) {
    switch (n.type) {
      case 'type_identifier': case 'identifier': return this.named(file, n, n.text) || stop(file, n, `${n.text} is outside of the project`);
      case 'generic_type': return this.type(file, n.parts[0]);
      case 'scoped_type_identifier': case 'field_access': case 'scoped_identifier': {
        const [first, ...rest] = words(n).split('.');
        let c = this.named(file, n, first);
        if (!c) return this.full(file, n, words(n)) || stop(file, n, `${words(n)} is outside of the project`);
        for (const x of rest) c = this.inner(c, x) || stop(file, n, `${words(n)} is not known`);
        return c;
      }
      default: return stop(file, n);
    }
  }

  // What a class is made of, and what stands in it.

  body(c) {
    const b = c.node.at('body') || c.node.parts.find((x) => x.type === 'class_body');
    if (!b) stop(c.file, c.node);
    return b.parts.flatMap((x) => (x.type === 'enum_body_declarations' ? x.parts : [x]));
  }
  /** The classes and interfaces that a class names in its head. */
  bases({ file, node }) {
    if (node.type === 'object_creation_expression') return [this.type(file, node.at('type'))];
    const out = [];
    for (const p of node.parts) {
      if (p.type === 'superclass') out.push(this.type(file, only(file, p)));
      else if (p.type === 'super_interfaces' || p.type === 'extends_interfaces') out.push(...only(file, p).parts.map((t) => this.type(file, t)));
      else if (!/^(modifiers|identifier|type_parameters|formal_parameters|permits|(class|interface|enum|annotation_type)_body)$/.test(p.type)) stop(file, p);
    }
    return out;
  }
  /** Stops where a mark in the file of the class may write something into it. */
  marks({ file, node }) {
    let top = node;
    for (const u of node.around()) if (TYPES.has(u.type)) top = u;
    file.keep(`marks ${top.start}`, () => { this.marked(file, top); return true; });
  }
  /** Stops at a mark in this part of a file that is not one of the language: a tool that is run for it can write into any class, or let a call mean another method. */
  marked(file, part) {
    for (const { up: a } of part ? [...part.all()].filter((x) => x.type === '@') : []) {
      if (a.type !== 'annotation' && a.type !== 'marker_annotation') stop(file, a);
      const said = words(a.at('name')), full = said.includes('.') ? said : importsOf(file).find((i) => !i.all && i.name.endsWith(`.${said}`))?.name;
      if (full ? STANDARDS.test(full) && !this.processed(full, file, a) : LANGUAGE.has(said) && !this.named(file, a, said, false)) continue;
      stop(file, a, `what a tool does for @${said} is not worked out here`);
    }
  }
  /** Can a tool give this name to what is called here? By a mark on a class around the call, or on a method of the project that goes by the name and is handed such an object (Lombok and Manifold do it). */
  lent(file, n, name, { node }) {
    const around = (at) => [...at.around()].filter((u) => TYPES.has(u.type)).map((u) => u.parts.find((x) => x.type === 'modifiers')), called = node.at('name')?.text;
    for (const m of around(n)) this.marked(file, m);
    // (only a file that declares a method of the name is opened: a word or a bracket stands before it, and no dot)
    const made = new RegExp(`[\\w$>\\]/]\\s+${name.replaceAll('$', '\\$')}\\s*\\(`);
    for (const [p] of [...this.files.texts(this.files.having(name).filter((p) => p.endsWith('.java')))].filter(([p, t]) => made.test(t) || this.files.shut.has(p))) {
      const other = this.file(p, file, n);
      for (const m of other.root.all()) if (m.type === 'method_declaration' && m.at('name').text === name && [...m.at('parameters').all()].some((x) => x.type === 'type_identifier' && x.text === called)) for (const x of [m.parts.find((y) => y.type === 'modifiers'), m.at('parameters'), ...around(m)]) this.marked(other, x);
    }
  }
  /** Does the project have a tool of its own that is run for this mark (javax.annotation.processing)? It names the mark, or all of its package, or `*`. */
  processed(mark, file, node) {
    this.tools ||= [...this.files.texts(this.files.having('processing').filter((p) => p.endsWith('.java')))].filter(([, t]) => t.includes('javax.annotation.processing'));
    const at = this.tools.find(([, t]) => ['*', mark, `${mark.slice(0, mark.lastIndexOf('.'))}.*`].some((x) => t.includes(`"${x}"`)));
    return at ? stop(file, node, `${at[0]} is run for @${mark}`) : false;
  }
  /** Everything of this name in a class and in all it is made of: [{ file, node, of }], `of` the class. `kind`: 'method' or 'field'. */
  all(c, name, kind) {
    return this.once(c.file, c.node, `${kind} ${name}`, () => {
      this.marks(c);
      const other = this.files.having(name).find((p) => p.endsWith('.aj'));   // (AspectJ: `public int Shelf.far()` in a file of its own)
      if (other) stop({ path: other }, null, `it writes ${name}, and can give it to a class`);
      const { file, node } = c, out = [], put = (x) => out.push({ file, node: x, of: c });
      if (kind === 'method' && node.type === 'enum_declaration' && ENUM.has(name)) stop(file, node, `every enum has ${name}`);
      if (node.type === 'record_declaration') for (const p of node.at('parameters').parts) if (partOf(file, p) === name) put(p);
      for (const m of this.body(c)) switch (m.type) {
        case 'field_declaration': case 'constant_declaration': if (kind === 'field') for (const v of m.parts) if (v.type === 'variable_declarator' && v.at('name').text === name) put(v); break;
        case 'enum_constant': if (kind === 'field' && m.at('name').text === name) put(m); break;
        case 'method_declaration': if (kind === 'method' && m.at('name').text === name) put(m); break;
        case 'constructor_declaration': case 'compact_constructor_declaration': case 'static_initializer': case 'block': break;
        default: if (!TYPES.has(m.type)) stop(file, m);
      }
      return [...out, ...this.bases(c).flatMap((b) => this.all(b, name, kind))];
    });
  }

  // What a value is: { of, fixed }, an object of a class, or with `fixed` the class itself.

  value(file, n) { return this.once(file, n, n.text.split('\n')[0], () => this.worked(file, n)); }
  worked(file, n) {
    switch (n.type) {
      case 'parenthesized_expression': return this.value(file, only(file, n));
      case 'cast_expression': return { of: this.type(file, n.at('type')) };
      case 'object_creation_expression': return n.kids[0].type === 'new' ? { of: n.parts.some((x) => x.type === 'class_body') ? { file, node: n } : this.type(file, n.at('type')) } : stop(file, n);
      case 'this': return { of: this.around(file, n) };
      case 'identifier': return this.variable(file, n);
      case 'field_access': return this.field(file, n);
      case 'method_invocation': return this.result(file, n);
      default: return stop(file, n);
    }
  }
  /** The class whose code a place is. */
  around(file, n) { for (const b of bodies(n)) return { file, node: b.up.type === 'enum_constant' ? stop(file, b.up) : b.up }; return stop(file, n); }
  variable(file, n) {
    const d = local(file, n, n.text), member = this.member(file, n, n.text, 'field', d?.scope);
    if (member) return this.typed(member);
    if (d) return d.type ? this.said(file, d.type, d.node) : stop(file, d.node, `${n.text} has no type of its own`);
    for (const i of importsOf(file)) if (i.fixed && (i.all || i.name.endsWith(`.${n.text}`))) stop(file, i.node, `${n.text} can be one of ${i.name}`);
    return { of: this.type(file, n), fixed: true };
  }
  /** What goes by this name in the nearest class around a place that has one, as far as `end`; null when none has. */
  member(file, n, name, kind, end = null) { for (const b of bodies(n, end)) { const l = this.all({ file, node: b.up.type === 'enum_constant' ? stop(file, b.up) : b.up }, name, kind); if (l.length) return l; } return null; }
  /** The type of a field: of the nearest of its name. */
  typed([f]) {
    if (f.node.type === 'enum_constant') return f.node.at('body') ? stop(f.file, f.node) : { of: f.of };
    if (f.node.type === 'spread_parameter') stop(f.file, f.node, 'it is a list');
    if (f.node.type !== 'variable_declarator') return this.said(f.file, f.node.at('type'), f.node);
    return f.node.at('dimensions') ? stop(f.file, f.node) : this.said(f.file, f.node.up.at('type'), f.node);
  }
  /** The type that is written, or with `var` the type of what is given. */
  said(file, t, d) {
    if (t.type === 'type_identifier' && t.text === 'var') return d.type === 'variable_declarator' && d.at('value') ? this.value(file, d.at('value')) : stop(file, d);
    return { of: this.type(file, t) };
  }
  field(file, n) {
    const o = n.at('object'), f = n.at('field');
    if (f.type === 'this') return { of: this.type(file, o) };
    if (/^(identifier|field_access)$/.test(o.type) && !this.isValue(file, o)) { const c = this.path(file, n); if (c) return { of: c, fixed: true }; }
    const l = this.all(this.value(file, o).of, f.text, 'field');
    return l.length ? this.typed(l) : stop(file, n, `${f.text} is not known`);
  }
  /** Does a name with dots begin with a variable? */
  isValue(file, n) { let x = n; while (x.type === 'field_access') x = x.at('object'); return x.type !== 'identifier' || !!local(file, x, x.text) || !!this.member(file, x, x.text, 'field'); }
  /** `a.b.Shelf` as a class, or null. */
  path(file, n) {
    const [first, ...rest] = words(n).split('.'), top = this.named(file, n, first);
    return top ? rest.reduce((c, name) => c && this.inner(c, name), top) || null : this.full(file, n, words(n));
  }
  result(file, n) {
    const l = this.methods(file, n), types = l.map((m) => (m.node.type === 'method_declaration' ? this.type(m.file, m.node.at('type')) : stop(m.file, m.node)));
    return types.every((t) => t.node === types[0].node) ? { of: types[0] } : stop(file, n, 'it can give more than one thing');
  }
  /** Every method of the name that a call can mean. */
  methods(file, call) {
    const o = call.at('object'), name = call.at('name').text;
    if (OBJECT.has(name)) stop(file, call, `every object has ${name}`);
    const l = o ? this.all(o.type === 'super' ? stop(file, o) : this.value(file, o).of, name, 'method') : this.member(file, call, name, 'method') || this.taken(file, call, name);
    return l.length ? l : stop(file, call, `${name} is not there`);
  }
  /** `import static a.b.Shelf.far` */
  taken(file, node, name) {
    const out = [];
    for (const i of importsOf(file)) if (i.fixed && (i.all || i.name.endsWith(`.${name}`))) out.push(...this.all(this.full(file, i.node, i.all ? i.name : i.name.slice(0, i.name.lastIndexOf('.'))) || stop(file, i.node, `${name} can be one of ${i.name}`), name, 'method'));
    return out;
  }
}

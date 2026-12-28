// Python: which function a call means, and whether it takes what it is given.
import { languageOf } from '../../load.mjs';
import { Undecided, deny, stop } from '../files.mjs';
import { meaning, put, role, scopeOf } from './names.mjs';
import { folder } from './modules.mjs';
import { literal, source } from './touches.mjs';

/** What a call goes by and what a program can write into a function that stands there (reference, "Special writable attributes"; the others are its names and its texts). */
const CALLED = ['__defaults__', '__kwdefaults__', '__code__'];
/** Asked for every call: the places are looked for once. */
const OFTEN = new Set([...CALLED, '__class__', '__bases__', '__init__', '__new__']);
const onlyRead = (file, n) => { try { return !put(file, n); } catch (e) { if (e instanceof Undecided) return false; throw e; } };
const only = (file, n) => (n.parts.length === 1 ? n.parts[0] : stop(file, n));

export class Calls {
  constructor(modules) { this.kept = new Map(); this.modules = modules; modules.calls = this; this.busy = new Set(); this.circles = 0; this.known = new Map(); this.values = new WeakMap(); }

  /** What was worked out once, also that it could not be: `by` a Map. Not where something on the way depended on what is being worked out at the moment. */
  once(key, work, by = this.known) {
    const had = by.get(key), { circles } = this, keep = (x) => { if (circles === this.circles) by.set(key, x); return x; };
    if (had) { if (had.stop) throw had.stop; return had.value; }
    try { return keep({ value: work() }).value; } catch (stop) { keep({ stop }); throw stop; }
  }

  /** The one thing a name holds at a place, followed through imports: { file, node, how }. */
  behind(file, node, name) {
    const l = meaning(file, node, name);
    if (l.length !== 1) stop(file, l[0]?.at || node, l.length ? `${name} is given more than one value` : `${name} is not the file's own`);
    if (l[0].how !== 'import') { if (l[0].scope.type === 'module') { this.modules.still(file); this.modules.reached(file, name); } return { ...l[0], file }; }
    return this.taken(file, l[0], name);
  }
  taken(file, d) {
    const statement = [...d.node.around()].find((u) => u.type === 'import_statement' || u.type === 'import_from_statement'), own = d.node.type === 'aliased_import' ? d.node.at('name') : d.node;
    // (`import a.b` gives the name a)
    if (statement.type === 'import_statement') return { module: this.modules.target(file, { from: d.node.type === 'aliased_import' ? own.text : own.parts[0].text, name: '*' }, d.at), file };
    const from = statement.at('module_name').text.replace(/\s+/g, '');
    return this.from(this.modules.target(file, { from, name: own.text }, d.at), own.text, file, d.at);
  }
  /** What a file gives under a name. */
  from(to, name, file, node) {
    const l = this.modules.given(to, name);
    if (l.length !== 1) stop(file, node, l.length ? `${name} is given more than one value in ${to.path}` : `${name} is not in ${to.path}`);
    this.modules.still(to); this.modules.reached(to, name);
    if (l[0].how === 'module') return { module: this.modules.file(l[0].path.endsWith('.py') && !l[0].path.slice(0, -3).endsWith(`/${name}`) ? `${folder(to.path)}${name}/__init__.py` : l[0].path, file, node), file };
    return l[0].how === 'import' ? this.taken(l[0].file, l[0], name) : l[0];
  }

  /** What a value is: { of } an object of a class, { cls } a class, { module }, { fn } a function. */
  value(file, n) {
    if (this.busy.has(n)) { this.circles++; stop(file, n, `what ${n.text} is depends on itself`); }
    return this.once(n, () => { this.busy.add(n); try { return this.worked(file, n); } finally { this.busy.delete(n); } }, this.values);
  }
  worked(file, n) {
    if (n.type === 'parenthesized_expression') return this.value(file, only(file, n));
    if (n.type === 'call') { const c = this.value(file, n.at('function')); return c.cls ? { of: c.cls } : stop(file, n); }
    if (n.type === 'attribute') { const o = this.value(file, n.at('object')); return o.module ? this.thing(this.from(o.module, n.at('attribute').text, file, n)) : stop(file, n); }
    if (n.type !== 'identifier') return stop(file, n);
    const d = this.behind(file, n, n.text);
    if (d.how === 'parameter') return this.own(file, n, d);
    if (d.node?.type === 'assignment' && d.node.at('left') === d.at) return this.value(d.file, d.node.at('right') || stop(d.file, d.node));
    return this.thing(d);
  }
  thing(d) { return d.module ? { module: d.module } : d.how === 'function' ? { fn: d } : d.how === 'class' ? { cls: d } : stop(d.file, d.node); }
  /** The first parameter of a method: an object of the class, or the class. */
  own(file, n, d) {
    const f = d.scope, kind = f.type === 'function_definition' ? this.mark(file, f) : null, c = f.type === 'function_definition' ? scopeOf(f) : null;
    if (c?.type !== 'class_definition' || f.at('parameters').parts[0] !== d.at || kind === 'staticmethod') stop(file, d.at, `what ${n.text} is is not written down`);
    const cls = { file, node: c, how: 'class' };
    return { ...(kind === 'classmethod' ? { cls } : { of: cls }), below: true };
  }
  /** `staticmethod`, `classmethod` or '' for what stands above a function; any other mark can make something else of it. */
  mark(file, f) {
    if (f.up.type !== 'decorated_definition') return '';
    const l = f.up.parts.filter((x) => x.type === 'decorator').map((x) => only(file, x));
    if (l.length !== 1 || l[0].type !== 'identifier' || !/^(static|class)method$/.test(l[0].text) || meaning(file, l[0], l[0].text).length) stop(file, l[0], `what @${l[0].text} makes of it is not known`);
    return l[0].text;
  }
  /** A method by its name, of a class or else of what it is made of: [{ file, node, cls }], one of each parent that has it. */
  methods(cls, name) {
    const { file, node } = cls, out = [];
    // (`@dataclass` writes methods of the language into the class, not one of these two, and none of another name: library, "dataclasses")
    if (node.up.type === 'decorated_definition' && !(/^(?!__)|^__getattr(ibute)?__$/.test(name) && node.up.parts.every((d) => d.type !== 'decorator' || source(file, d.parts[0].type === 'call' ? d.parts[0].at('function') : d.parts[0]) === 'dataclasses.dataclass'))) stop(file, node, `what stands above ${node.at('name').text} can change it`);
    const own = meaningIn(file, node, name);
    if (own.length > 1 || (own.length && own[0].how !== 'function')) stop(file, own[0].at, `${name} is given more than one value, or no function`);
    if (own.length) return [{ file, node: own[0].node, cls }];
    for (const b of this.parents(cls)) out.push(...this.methods(b(), name));
    return out;
  }
  /** Stops where an object of this class (`v`) can have the name after all, or where the program asks whether it has. */
  lacks(file, n, v, name) {
    const { files } = this.modules, cls = v.of || v.cls || stop(file, n);
    for (const u of n.around()) if (u.type === 'try_statement') stop(file, u, 'the program can go on without it');
    for (const p of files.having(name)) if (languageOf(p) === 'python') { const from = this.modules.file(p, file, n); for (const x of from.root.all()) if (x.type === 'string' && literal(x) === name) stop(from, x, `${name} is written as a text, and what is done with it is not known`); }
    // (`self` can be an object of any class that is made from this one, and that one can have the name from another parent)
    for (const c of [cls, ...(v.below ? this.heirs(cls) : [])]) {
      for (const [w, what] of [[name, 'is there'], ['__getattr__', 'answers to every name'], ['__getattribute__', 'answers to every name']]) for (const m of this.methods(c, w)) if (w === name) deny(m.file, m.node, `${name} ${what}`); else stop(m.file, m.node, `it ${what}`);
      for (const k of this.line(c)) for (const x of k.node.at('body').all()) if (x.type === 'identifier' && /^(exec|locals|vars)$/.test(x.text) && scopeOf(x) === k.node) stop(k.file, x, `${x.text} can put names into the class`);
      this.replaced(c, name);
    }
  }
  /** A class and all that it is made of. */
  line(cls) { return [cls, ...this.parents(cls).flatMap((b) => this.line(b()))]; }
  /** Every class of the project that is made from this one. (Each has to write its name, or that of one between them.) */
  heirs(cls) {
    const out = [cls], { files } = this.modules;
    for (const c of out) for (const p of files.having(c.node.at('name').text)) if (languageOf(p) === 'python') {
      const file = this.modules.file(p, cls.file, cls.node);
      for (const node of file.root.all()) if (node.type === 'class_definition' && node.at('superclasses') && !out.some((x) => x.node === node) && this.leads({ file, node }, cls)) out.push({ file, node, how: 'class' });
    }
    return out.slice(1);
  }
  /** What stands in the head of a class, each as a function that gives the class it is. */
  parents({ file, node }) {
    return (node.at('superclasses')?.parts || []).filter((b) => b.type !== 'identifier' || b.text !== 'object' || meaning(file, b, 'object').length)
      .map((b) => () => (b.type === 'identifier' || b.type === 'attribute' ? this.value(file, b).cls : null) || stop(file, b));
  }
  /** Is this class made from `cls`? What is outside of the project is not. */
  leads(c, cls) { return this.parents(c).some((b) => { let p; try { p = b(); } catch (e) { if (e instanceof Undecided && e.outside) return false; throw e; } return p.node === cls.node || this.leads(p, cls); }); }
  /** The methods of that name in classes made from this one: `self` can be an object of any of them. */
  below(cls, name) {
    const out = [], { files } = this.modules;
    for (const p of files.having(name)) if (languageOf(p) === 'python') {
      const file = this.modules.file(p, cls.file, cls.node);
      for (const node of file.root.all()) if (node.type === 'class_definition' && node !== cls.node && node.at('superclasses') && meaningIn(file, node, name).length && this.leads({ file, node }, cls)) out.push(...this.methods({ file, node, how: 'class' }, name));
    }
    return out;
  }

  /** The functions that a call can mean, as they are written: [{ file, node, drop }], `drop`: the object is handed over by itself. A stop where a line of the project changes one. */
  ways(file, call) {
    const l = this.meant(file, call);
    for (const word of CALLED) for (const { from, node, v } of this.puts(word, file)) if (l.some((m) => m.node === v.fn?.node)) stop(from, node, `it changes what ${l[0].node.at('name').text} takes`);
    for (const { from, node, v } of this.puzzles(file)) if (l.some((m) => m.node === v.fn?.node)) stop(from, node, `it can change what ${l[0].node.at('name').text} takes`);
    return l;
  }
  meant(file, call) {
    const f = call.at('function');
    if (f.type === 'attribute') {
      const o = f.at('object'), name = f.at('attribute').text, v = this.value(file, o);
      if (v.module) return this.made(this.thing(this.from(v.module, name, file, f)));
      const cls = v.of || v.cls || stop(file, f), l = [...this.methods(cls, name), ...(v.below ? this.below(cls, name) : [])];
      if (!l.length) stop(file, f, `${name} is not there`);
      if (v.of && this.methods(cls, '__getattribute__').length) stop(cls.file, cls.node, 'it answers to every name itself');
      this.replaced(cls, name);
      return l.map((m) => { const kind = this.mark(m.file, m.node); return { ...m, drop: kind === 'classmethod' || (!!v.of && kind !== 'staticmethod') }; });
    }
    return this.made(f.type === 'identifier' ? this.value(file, f) : stop(file, f));
  }
  made(v) {
    if (v.fn) { if (this.mark(v.fn.file, v.fn.node)) stop(v.fn.file, v.fn.node); return [{ ...v.fn, drop: false }]; }
    const l = v.cls ? this.methods(v.cls, '__init__') : stop(v.of?.file, v.of?.node, 'it is called like a function');
    if (this.methods(v.cls, '__new__').length) stop(v.cls.file, v.cls.node, 'it makes its objects itself');
    for (const name of ['__init__', '__new__']) this.replaced(v.cls, name);
    return l.length ? l.map((m) => ({ ...m, drop: true })) : stop(v.cls.file, v.cls.node, 'nothing says what it takes');
  }
  /** Every place of the project that puts something under this name: `shop.pay = ...`, `setattr(Shop, "pay", ...)`, as { from, node, v }, `v` what it is put on. A stop where that is not known. */
  * puts(name, file) {
    const all = OFTEN.has(name) ? this.often(name, [name], file) : this.modules.files.having(name).filter((p) => languageOf(p) === 'python').values().flatMap((p) => this.written(this.modules.file(p, file, file.root), name));
    for (const { from, node, on } of all) if (node.type === 'call' || put(from, node)) yield { from, node, v: this.held(from, on) };
  }
  /** The same for one of OFTEN, or (with `null`) for a name that is only known when the program runs: all places at once, kept. */
  often(name, words, file) {
    const { files } = this.modules, l = [...new Set(words.flatMap((w) => files.having(w)))].filter((p) => languageOf(p) === 'python'), put = new RegExp(`${name}(?!\\s*[(.])`);
    // (a file is only read as a tree when the word stands there as something else than what is called or asked: `super().__init__(`)
    if (!this.kept.has(name)) this.kept.set(name, (name ? [...files.texts(l)].filter(([, t]) => put.test(t)).map(([p]) => p) : l).flatMap((p) => this.written(this.modules.file(p, file, file.root), name)));
    return this.kept.get(name);
  }
  /** Where a name that is worked out while the program runs is put on something that is known: { from, node, v }. (On what is not known it can be anything; that is a limit, docs/HEURISTICS.md.) */
  puzzles(file) {
    if (this.all) return this.all;
    // (what it is put on is read as if no other such place could change that: else each would ask for all the others)
    this.all = [];
    const busy = this.busy, values = this.values, known = this.known, all = [];
    Object.assign(this, { busy: new Set(), values: new WeakMap(), known: new Map() });
    try {
      for (const { from, node, on } of this.often(null, ['setattr', '__setattr__', '__dict__', 'vars'], file)) try { all.push({ from, node, v: this.value(from, on) }); } catch (e) { if (!(e instanceof Undecided)) throw e; }
    } finally { Object.assign(this, { busy, values, known, all: null }); }
    return this.all = all;
  }
  /** The places of one file in which something is put under this name, or where that is not known: { from, node, on }. */
  written(from, name) {
    const out = []; let at;
    for (const node of from.root.all()) {
      const f = node.type === 'call' && /(^|\.)(setattr|__setattr__)$/.test(node.at('function').text) ? node.at('function') : null;
      if (f) {
        // (`x.__setattr__(name, value)` is `setattr(x, name, value)`)
        const l = node.at('arguments').parts, [on, called] = f.type === 'attribute' && l.length === 2 ? [f.at('object'), l[0]] : l;
        if (on && (called?.type === 'string' && called.parts.every((x) => /^string_(start|content|end)$/.test(x.type)) ? called.parts.filter((x) => x.type === 'string_content').map((x) => x.text).join('') : null) === name) out.push({ from, node, on });
      }
      // (what is put among the names that an object has: `x.__dict__.update(more)`, `vars(x)[name] = 1`)
      else if (name === null && !!(at = node.type === 'attribute' && node.at('attribute').text === '__dict__' ? node.at('object') : node.type === 'call' && node.at('function').text === 'vars' ? node.at('arguments').parts[0] : null)) { if (!this.modules.looked(from, node)) out.push({ from, node, on: at }); }
      else if (node.type === 'attribute' && node.at('attribute').text === name && !onlyRead(from, node)) out.push({ from, node, on: node.at('object') });
    }
    return out;
  }
  /** The same as `value`, or nothing for what is certainly not of the project. (What a call to something outside gives back can be a file of the project: `import_module("shop")`.) */
  held(file, n) { try { return this.value(file, n); } catch (e) { if (e instanceof Undecided && e.outside && !this.given(file, n)) return {}; throw e; } }
  /** Is this what a call gives back, here or where the name is given its value? */
  given(file, n) {
    if (n.type === 'attribute') return this.given(file, n.at('object'));
    if (n.type === 'identifier') { const l = meaning(file, n, n.text); return l.length === 1 && l[0].node?.type === 'assignment' && !!l[0].node.at('right') && this.given(file, l[0].node.at('right')); }
    return n.type === 'call';
  }
  /** Is the code of what is called, or stands above a class, in the project, or a word of the language? */
  read(file, n) {
    let f = n.type === 'call' ? n.at('function') : n;
    while (f.type === 'attribute') f = f.at('object');
    const l = f.type === 'identifier' ? meaning(file, f, f.text) : [null], from = l[0]?.how === 'import' && source(file, f);
    return !l.length || (l.length === 1 && (/^(function|class)$/.test(l[0]?.how) || (!!from && (from[0] === '.' || this.modules.ours(from.split('.')[0], file.path)))));
  }
  /** Stops where something else is put under this name into the class, or into an object of it; or where another class, or another parent, is given to it. */
  replaced(cls, name) {
    const same = (v) => { const c = v.of || v.cls; return c && (c.node === cls.node || this.leads(c, cls) || this.leads(cls, c)); };
    for (const what of [name, '__class__', '__bases__']) for (const { from, node, v } of this.puts(what, cls.file)) if (same(v)) stop(from, node, `${what} is given another value here`);
    for (const { from, node, v } of this.puzzles(cls.file)) if (same(v)) stop(from, node, `${name} can be given another value here`);
    this.away(cls, name);
  }

  /** Stops where the class is handed to code that is not in the project, or put somewhere where that can find it: it can be given something there. */
  away(cls, name) {
    const own = cls.node.at('name').text;
    for (const p of this.modules.files.having(own)) if (languageOf(p) === 'python') {
      const from = this.modules.file(p, cls.file, cls.node);
      for (const n of from.written(own, new Set(['identifier']))) {
        const x = n.up.type === 'attribute' && n.field === 'attribute' ? n.up : n, u = x.up, key = `${u.type}.${x.field}`;
        if (x === n && role(from, n) !== 'use') continue;
        if (/^(call\.function|attribute\.object|class_definition\.superclasses|comparison_operator\.|except_clause\.|type\.)$/.test(key) || (u.type === 'argument_list' && (u.up.type === 'class_definition' || (this.read(from, u.up) && !(u.up.at('function').text === 'setattr' && u.parts.indexOf(x) === 2))))) continue;
        let v = null;
        try { v = this.value(from, x); } catch (e) { if (!(e instanceof Undecided)) throw e; if (e.outside) continue; }
        if (!v || v.cls?.node === cls.node) stop(from, x, `${own} is handed on here, and can be given another ${name}`);
      }
    }
  }

  /** Can this function be called with what stands there? (Reference, 6.3.4 "Calls".) */
  takes({ file, node, drop }, args) {
    const place = [], only = [], need = new Set(), by = new Set();
    let many = false, any = false, apart = false, rest = null;
    for (const p of node.at('parameters').parts) {
      const name = p.type === 'identifier' ? p : p.at('name') || p.parts[0];
      if (p.type === 'list_splat_pattern' || (p.type === 'typed_parameter' && name.type === 'list_splat_pattern')) { many = apart = true; continue; }
      if (p.type === 'dictionary_splat_pattern' || (p.type === 'typed_parameter' && name.type === 'dictionary_splat_pattern')) { any = true; continue; }
      if (p.type === 'keyword_separator') { apart = true; continue; }
      if (p.type === 'positional_separator') { rest = place.length; continue; }
      if (!/^(identifier|default_parameter|typed_default_parameter|typed_parameter)$/.test(p.type) || name.type !== 'identifier') stop(file, p);
      (apart ? only : place).push(name.text);
      if (p.type === 'identifier' || p.type === 'typed_parameter') need.add(name.text);
    }
    if (drop) { const first = place.shift(); need.delete(first); if (!first && !many) stop(file, node); if (rest) rest--; }
    if (args.place > place.length && !many) return false;
    for (const n of place.slice(0, args.place)) by.add(n);
    for (const n of args.names) { if (by.has(n) && !(rest && place.indexOf(n) < rest)) return false; if ([...place.slice(rest || 0), ...only].includes(n)) by.add(n); else if (!any) return false; }
    return [...need].every((n) => by.has(n));
  }
  /** What a call gives: { place, names }. */
  args(file, call) {
    const a = call.at('arguments'), out = { place: 0, names: [] };
    if (a.type === 'generator_expression') return { place: 1, names: [] };
    for (const x of a.parts) {
      if (x.type === 'list_splat' || x.type === 'dictionary_splat') stop(file, x, 'it is not known how many arguments this is');
      if (x.type === 'keyword_argument') out.names.push(x.at('name').text); else out.place++;
    }
    return out;
  }
}
/** What gives a name a value right inside a class. */
function meaningIn(file, cls, name) { const body = cls.at('body'); return meaning(file, body.parts[0] || body, name).filter((d) => d.scope === cls); }

// Python: which names a file certainly has. A program can put a name into a file while it runs, its own or another one; so every
// way in which this file, or one that takes it in, could do that has to be ruled out.
import { EVERYBODY } from '../../everybody.mjs';
import { languageOf } from '../../load.mjs';
import { inOrder, which } from '../../which/python.mjs';
import { Undecided, deny, stop } from '../files.mjs';
import { Imports } from './imports.mjs';
import { ASKS, HARMLESS, Touches, source } from './touches.mjs';
import { givenIn, meaning, others, put, role, scopeOf } from './names.mjs';

const NAME = new Set(['identifier']);
/** What leads from a function, a class or a frame to all names of a file, or to those that every file has (reference, "The standard type hierarchy"). */
const SPACES = ['__globals__', '__builtins__', 'f_globals', 'f_builtins', 'f_locals'];
/** The one mark of Python's own library that puts names into the file it stands in (library, "enum"; it was looked through for others). What one of another library does is not seen. */
const SPREADS = 'enum.global_enum';
/** `shop` and `pay`: `shop.pay`; `.` and `pay`: `.pay`. */
const joined = (address, name) => (address.endsWith('.') ? `${address}${name}` : `${address}.${name}`);
export const folder = (p) => p.slice(0, p.lastIndexOf('/') + 1);

export class Modules {
  constructor(files) { this.files = files; this.touches = new Touches(this); this.imports = new Imports(files, (path) => this.touches.addresses(path)); }
  file(path, from, node) { return this.files.of(path, 'python', from, node); }
  /** The one file of the project behind an import, or a stop. */
  target(file, i, node) {
    return this.file(this.files.one('python', i, file, node), file, node);
  }
  /** What stands behind `from a import *`: [file], for each at the top of a file. */
  stars(file) {
    return [...file.root.all()].filter((n) => n.type === 'import_from_statement').flatMap((s) => s.parts.filter((n) => !n.field && (n.type === 'wildcard_import' || stop(file, n)))).map((n) => this.target(file, { from: n.up.at('module_name').text.replace(/\s+/g, ''), name: '*' }, n));
  }

  /** Can a program put a name into this file while it runs, from the file itself? Stops when it can. */
  still(file) {
    file.keep('still', () => {
      // (a name that not even the language has ends the program where it is used)
      for (const name of others(file).keys()) if (EVERYBODY.python.has(name) && !HARMLESS.has(name)) for (const n of file.written(name, NAME)) if (!this.asks(file, n)) stop(file, n, `${name} can put names into the file`);
      for (const n of file.root.all()) if (n.type === 'decorator' && source(file, n.parts[0]) === SPREADS) stop(file, n, 'it gives the file every name of the class');
      return true;
    });
  }
  /** Does a word of the language only look at the names of the file here, or at those of something else? */
  asks(file, n) {
    const call = n.up.type === 'call' && n.field === 'function' ? n.up : null;
    return !!call && ((n.text === 'vars' && call.at('arguments').parts.length > 0) || (/^(vars|locals)$/.test(n.text) && scopeOf(n).type !== 'module') || (/^(globals|vars|locals)$/.test(n.text) && this.looked(file, call)));
  }
  /** Is what holds the names of a file only looked at here: `f.f_globals['x']`, `f.f_globals.get('x')`, or the same by a name that it is given? */
  looked(file, n) {
    const u = n.up;
    if (u.type === 'subscript' && u.at('value') === n) return !put(file, u);
    if (u.type === 'argument_list') return this.touches.reads(file, u.up);
    if (u.type === 'assignment' && n.field === 'right' && u.at('left').type === 'identifier') { const { text } = u.at('left'); return file.written(text, NAME).every((x) => role(file, x) !== 'use' || !meaning(file, x, text).some((d) => d.node === u) || x.inside(u) || this.looked(file, x)); }
    return u.type === 'comparison_operator' || (u.type === 'attribute' && n.field === 'object' && ASKS.has(u.at('attribute').text));
  }
  /** Is the first part of an address certainly one of the project, for the file that has it? */
  ours(top, path) { const l = this.files.r.dotted.get(top); return !!l && !which(l, top, path, this.files.r).unsure; }
  /** Can another file of the project put this name into it? Each that gets hold of the file as a whole, or of a class of it, is looked at, and each that puts something under this name anywhere. */
  reached(file, name) { this.calls.once(`reached ${file.path} ${name}`, () => this.#reached(file, name)); }
  #reached(file, name) {
    this.touches.none(file.path, name);
    // (through what a function or a frame knows of the file it is in)
    this.calls.once('spaces', () => { for (const w of SPACES) for (const from of this.touches.trees([w])) for (const n of from.written(w, NAME)) { const node = n.up.type === 'attribute' && n.field === 'attribute' ? n.up : n; if (!this.looked(from, node)) stop(from, node, `${node.text} can put a name into any file`); } });
    for (const { from, node, v } of this.calls.puts(name, file)) if (v.module === file) stop(from, node, `${name} is given another value here`);
    for (const { from, node, v } of this.calls.puzzles(file)) if (v.module === file) stop(from, node, `${name} can be given a value here`);
    this.calls.once(`holders ${file.path}`, () => this.holders(file));
  }
  /**
   * Stops where the file as a whole gets away: something else is done with it than to ask it for a name. The same for whatever
   * leads to it: a package it is in, and each file that has one of these under a name of its own.
   */
  holders(file) {
    const { files } = this, address = this.touches.addresses(file.path), ways = new Set(address.flatMap((a) => a.split('.').map((_, i, l) => l.slice(0, i + 1).join('.'))));
    // under which names a file has something that leads there
    const held = new Map([[file.path, new Set()]]), todo = [file.path], seen = new Set(), hold = (path, name) => { if (!held.has(path)) held.set(path, new Set()); if (!held.get(path).has(name)) { held.get(path).add(name); todo.push(path); } };
    for (let d = folder(file.path); files.known.has(`${d}__init__.py`); d = folder(d.slice(0, -1))) hold(`${d}__init__.py`, file.path.slice(d.length).split('/')[0].replace(/\.py$/, ''));
    while (todo.length) {
      const path = todo.pop();
      for (const p of this.imports.of(path, held.get(path), path === file.path ? ways : [])) if (p !== file.path && !seen.has(`${p} ${path} ${held.get(path).size}`)) {
        seen.add(`${p} ${path} ${held.get(path).size}`);
        for (const as of this.handed({ path: p }, file, ways, held)) hold(p, as);
      }
    }
  }
  /** What an address means for the files of a folder: { at, to, after }, `to` the files behind it, `after` the same for what follows it. */
  address(at, path) { return this.files.keep(`address ${folder(path)} ${at}`, () => ({ at, to: this.files.behind('python', { from: at, name: '*' }, path), after: new Map() })); }
  after(a, name, path) { if (!a.after.has(name)) a.after.set(name, this.address(joined(a.at, name), path)); return a.after.get(name); }
  // Of a file that takes something in only this is kept, and not its tree: many ask for it.
  /** What it takes in: [{ source, all, to, names: [{ own, as, leads }] }], `all` for `import *`, `to` the files behind the source, `leads` the addresses that such a name stands for. */
  taken({ path }, asker) {
    return this.files.keep(`taken ${path}`, () => [...this.file(path, asker, null).root.all()].filter((s) => /^import_(from_)?statement$/.test(s.type)).map((s) => {
      const end = (at) => this.address(at, path), text = (n) => n.text.replace(/\s+/g, ''), source = s.at('module_name') ? text(s.at('module_name')) : undefined, aka = (n) => n.type === 'aliased_import';
      const leads = (own, as) => (source ? [end(joined(source, own))] : as ? [end(own)] : own.split('.').map((_, i, l) => end(l.slice(0, i + 1).join('.'))));
      return { source, to: source ? end(source).to : [], all: !!source && s.parts.some((k) => k.type === 'wildcard_import'), names: s.kids.filter((k) => k.field === 'name').map((n) => ({ own: text(aka(n) ? n.at('name') : n), as: aka(n) ? n.at('alias').text : null })).map((x) => ({ ...x, leads: leads(x.own, x.as) })) };
    }));
  }
  /** Every use of a name there: [{ asked, end }], `asked` what it is asked for one after the other ([{ word, line, puts }], `puts`: a name of the language's own is given a value), `end` where that stands. `why` where it is not worked out. */
  used({ path }, name, asker) {
    const or = (work) => { try { return work(); } catch (why) { if (!(why instanceof Undecided)) throw why; return { why }; } };
    return this.files.keep(`used ${path} ${name}`, () => {
      const from = this.file(path, asker, null), use = (at) => {
        if (role(from, at) !== 'use') return [];
        const asked = [];
        let x = at;
        for (; x.up.type === 'attribute' && x.field === 'object'; x = x.up) { const u = x.up, word = u.at('attribute').text; asked.push({ word, line: u.line, ...or(() => ({ puts: /^__\w+__$/.test(word) && put(from, u) })) }); }
        return { asked, end: { line: x.up.line } };
      };
      return from.written(name, NAME).flatMap((at) => or(() => use(at)));
    });
  }
  /** The names under which `from` has something that leads to `file`. Stops where it lets go of it. */
  handed(from, file, ways, held) {
    const out = [], leads = (a) => ways.has(a.at) || a.to.some((p) => held.has(p));
    /** Is the address `a`, or the name `name` that the file there has, something that leads there? */
    const has = (a, name) => leads(this.after(a, name, from.path)) || a.to.some((p) => held.get(p)?.has(name));
    for (const { source, to: behind, all, names } of this.taken(from, file)) {
      const there = behind.filter((p) => held.has(p));
      for (const { own, as, leads: l } of all ? [...names, ...there.flatMap((p) => [...held.get(p)].map((x) => ({ own: x, as: null, leads: [] })))] : names) {
        if (!there.some((p) => held.get(p).has(own)) && !l.some(leads)) continue;
        const name = as || own.split('.')[0];
        out.push(name);
        for (const { why, asked, end } of this.used(from, name, file)) {
          if (why) throw why;
          // (as far as what is asked for leads there too: `shop.pay` of `shop.pay.go`)
          let k = 0, a = l[0] || this.address(joined(source, own), from.path);
          while (k < asked.length && !a.to.includes(file.path) && has(a, asked[k].word)) a = this.after(a, asked[k++].word, from.path);
          const u = asked[k];
          if (u?.why) throw u.why;
          if (!u || u.word === '__dict__' || u.puts) stop(from, u || end, `it can put something into ${file.path}`);
        }
      }
    }
    return out;
  }

  /** What gives this name in a file, to whoever takes it from there: [{ file, node, how }]; empty when it certainly does not have it. `star`: to `import *`. */
  given(file, name, star = false, seen = []) {
    if (seen.includes(file)) return [];
    if (/^__\w+__$/.test(name)) stop(file, null, `every file has ${name}`);
    if (star) {
      const all = givenIn(file, '__all__');
      if (all.length > 1 || (all.length && all[0].node.type !== 'assignment')) stop(file, all[0].at);
      if (all.length) { const l = all[0].node.at('right'); if (!/^(list|tuple)$/.test(l?.type) || l.parts.some((s) => s.type !== 'string' || s.parts.some((k) => !/^string_(start|content|end)$/.test(k.type)))) stop(file, all[0].at); if (!l.parts.some((s) => s.parts.filter((k) => k.type === 'string_content').map((k) => k.text).join('') === name)) return []; }
      else if (name.startsWith('_')) return [];
    }
    const own = givenIn(file, name).filter((d) => d.scope.type === 'module').map((d) => ({ ...d, file }));
    if (own.length) return own;
    const hook = givenIn(file, '__getattr__').find((d) => d.scope.type === 'module');
    if (hook) stop(file, hook.at, `${file.path} answers to every name`);
    if (/(^|\/)__init__\.py$/.test(file.path)) { const at = `${folder(file.path)}${name}`, beside = this.files.beside(at); if (beside) return [{ file, how: 'module', path: beside }]; this.files.unseen(file, null, inOrder(at)); }
    this.still(file);
    return this.stars(file).flatMap((f) => this.given(f, name, true, [...seen, file]));
  }
  /** Does a file certainly not have this name? True, or a stop. */
  gone(file, name) {
    if (this.given(file, name).length) deny(file, file.root, `${name} is there`);
    // (`pay.pyx` beside pay.py is built to what comes before it: reference, importlib.machinery.EXTENSION_SUFFIXES)
    const at = file.path.replace(/py$/, ''), built = this.files.begins(at).find((p) => !/\.pyi?$/.test(p) && (/\.(so|pyd)$/.test(p) || this.files.having(name).includes(p)));
    if (built) stop(file, file.root, `${built} can be what is taken`);
    this.reached(file, name);
    return true;
  }
}

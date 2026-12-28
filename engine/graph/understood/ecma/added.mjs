// TypeScript: what other files declare for a class or an interface of this one, `declare module './shelf' { interface Shelf { far(): void } }`.
// The compiler puts it together with what stands there.
import { EVERYONE, declarations } from '../../declared.mjs';
import { languageOf } from '../../load.mjs';
import { Undecided, stop } from '../files.mjs';
import { bare, fragment, isModule, meaning, outer, put } from './names.mjs';

/** Lines of such a block that declare nothing for a class: what it takes in, and its own values. */
const BESIDE = new Set(['import_statement', 'lexical_declaration', 'variable_declaration', 'export_statement']);

/** The endings that the compiler tries before those of plain JavaScript. */
const FIRST = ['.ts', '.tsx', '.d.ts', '.mts', '.cts'];

/** What the language's own functions only read of what they are handed, by the place it is handed at (ECMAScript, "The Object Constructor", "The Reflect Object"). What gives back the prototype behind it is not among them: that can be written to. */
const READ = { getOwnPropertyDescriptor: [0], getOwnPropertyDescriptors: [0], getOwnPropertyNames: [0], getOwnPropertySymbols: [0], ownKeys: [0], keys: [0], values: [0], entries: [0], hasOwn: [0], has: [0], is: [0, 1], isExtensible: [0], isFrozen: [0], isSealed: [0], create: [0], setPrototypeOf: [1] };
/** Methods that every object has and that only look at it; `__defineGetter__` does not. */
const LOOKS = new Set(['hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', 'toString', 'valueOf', '__lookupGetter__', '__lookupSetter__']);
/** The object that all files have, by its names. */
const GLOBAL = new Set(['globalThis', 'window', 'self', 'global']);
const free = (file, n) => n.type === 'identifier' && !meaning(file, n, n.text, 'value').length;

/** Is what stands behind `Shelf.prototype` only read here? Reading puts nothing in. */
function reads(file, n) {
  const x = outer(n), u = x.up, key = `${u.type}.${x.field}`;
  if (key === 'member_expression.object' || key === 'subscript_expression.object') {
    const y = outer(u);
    if (put(file, u)) return false;
    // (a method that is called on it can write into `this`)
    return !(y.up.type === 'call_expression' && y.field === 'function') || (u.type === 'member_expression' && LOOKS.has(u.at('property').text));
  }
  if (key === 'binary_expression.left' || key === 'binary_expression.right') return /^([!=]==?|instanceof|in)$/.test(u.at('operator').text);
  if (u.type !== 'arguments' || u.up.type !== 'call_expression') return false;
  const f = u.up.at('function');
  return f.type === 'member_expression' && /^(Object|Reflect)$/.test(f.at('object').text) && free(file, f.at('object')) && Object.hasOwn(READ, f.at('property').text) && READ[f.at('property').text].includes(u.parts.indexOf(x));
}

export class Added {
  constructor(names, globals) { Object.assign(this, { names, globals }); this.blocks = new Map(); }

  /** What stands in the blocks of one file that declare something for the module `name`: [{ path, node, name, as, block }]; `as` is the name the module gives it by. */
  within(path, name) {
    const key = `${path} ${name}`;
    if (!this.blocks.has(key)) {
      const file = this.names.file(path), out = [], blocks = [...file.root.all()].filter((m) => m.type === 'module' && m.at('name') && fragment(m.at('name')) === name);
      if (!blocks.length) stop(file, file.root, `what it declares for '${name}' is not found`);
      for (const m of blocks) for (const s of m.at('body')?.parts || []) {
        let d = s, first = false;
        while ((d.type === 'export_statement' && d.at('declaration')) || (d.type === 'ambient_declaration' && d.parts.length === 1)) { first ||= d.type === 'export_statement' && d.has('default'); d = d.at('declaration') || d.parts[0]; }
        const name = d.at('name')?.text ?? null;
        out.push({ path, node: d, name, as: first ? 'default' : name, block: m });
      }
      this.blocks.set(key, out);
    }
    return this.blocks.get(key);
  }
  declared() {
    const { files } = this.names, shut = [...files.changed].filter((p) => /\.[mc]?tsx?$/.test(p) && files.known.has(p) && !files.r.mods.has(p));
    // (of a file that changed and is not open, what was kept is from before: it is asked itself)
    return [...declarations(files.r, (p) => files.known.has(p) && !shut.includes(p)), ...shut.flatMap((p) => files.keep(`declares ${p}`, () => this.says(p)))];
  }
  says(path) {
    if (!/\b(module|interface)\b/.test(this.names.files.text(path))) return [];
    const all = [...this.names.file(path).root.all()];
    return [...all.filter((n) => n.type === 'module' && n.at('name')?.type === 'string').map((n) => [fragment(n.at('name')), path]), ...(all.some((n) => n.type === 'interface_declaration' && /^(Object|Function)$/.test(n.at('name').text)) ? [[EVERYONE, path]] : [])];
  }
  /** Files that could not be read, and that may declare something for another one. */
  unread() {
    const { files } = this.names, one = files.keep('unread', () => files.unread(/\.[mc]?tsx?$/).find(([, text]) => (/\bdeclare\b/.test(text) && /\b(module|global)\b/.test(text)) || (/\binterface\b/.test(text) && /\b(Object|Function)\b/.test(text)))?.[0]);
    if (one) stop({ path: one }, null, 'it can declare more, and could not be read');
  }
  /** Is this name declared elsewhere as one that the file gives? */
  given(target, name) {
    const { files } = this.names, at = target.path.replace(/(\.d)?\.[^./]+$/, '');
    // (the address names the file: one that stands there under another ending can be taken before it)
    files.unseen(target, null, FIRST.map((e) => at + e));
    this.unread();
    for (const [said, path] of this.declared()) {
      if (said === EVERYONE) continue;
      const file = this.names.file(path), x = this.within(path, said).find((y) => y.as === name || y.as === null);
      if (x && this.names.modules(file, said).includes(target.path)) stop(file, x.node);
    }
  }
  /** What a file declares for every object: more of the language's own `Object`. */
  everybodys(file) {
    const all = [...file.root.all()].filter((n) => n.type === 'interface_declaration' && /^(Object|Function)$/.test(n.at('name').text));
    if (!all.length) stop(file, file.root, 'what it declares for every object is not found');
    return all.filter((n) => (!isModule(file) || [...n.around()].some((u) => u.type === 'ambient_declaration' && u.has('global'))))
      .map((node) => (node.at('name').text === 'Object' ? { file, node, name: 'Object', scope: node.up, is: 'type' } : stop(file, node, 'more is declared for every class')));
  }
  /** Stops where a file of the program puts something into its prototype or hands that on, or (`word`) puts something under this name into the class itself: that is hidden from the compiler. */
  hidden(d, word = 'prototype') {
    if (d) return;   // (trial)
    // (every file of the program that writes the word: one that is handed the class does not have to name it)
    const { files } = this.names;
    for (const p of files.having(word)) if (languageOf(p) === 'ecma') this.names.runs.look(p, () => {
      const file = this.names.file(p, d.file, d.node);
      for (const n of file.root.all()) {
        const by = n.type === 'member_expression' ? n.at('property').text : n.type === 'subscript_expression' ? fragment(n.at('index')) : null;
        if (by !== word || (word === 'prototype' ? reads(file, n) : !put(file, n))) continue;
        const of = bare(n.at('object')), name = this.global(file, of);
        if (word === 'prototype' && /^(Object|Function)$/.test(name)) stop(file, n, `it can put more into every ${name === 'Object' ? 'object' : 'class'}`);
        if (name !== null) this.theirs(file, n, name); else if (this.may(file, of, d)) stop(file, n, `it can put more into ${d.name}`);
      }
    });
  }
  /** The name by which something is taken from the object that all files have: `HTMLElement`, `window.HTMLElement`; null for anything else. */
  global(file, n) {
    if (free(file, n)) return n.text;
    const of = n.type === 'member_expression' ? bare(n.at('object')) : null;
    return of && free(file, of) && GLOBAL.has(of.text) ? n.at('property').text : null;
  }
  /** Stops where a file of the program can put something there under this name. Else it is what the browser or Node has. */
  theirs(file, n, name) {
    const { files } = this.names, each = (word, does) => { for (const p of files.having(word)) if (languageOf(p) === 'ecma') this.names.runs.look(p, () => does(this.names.file(p, file, n))); };
    each(name, (f) => this.globals.gives(f, name, true));
    for (const word of GLOBAL) each(word, (f) => this.globals.computed(f, word));
  }
  /** Can this value be the class itself? Only not when it is worked out that it is something else. */
  may(file, n, d) {
    try {
      const l = n.type === 'identifier' ? this.names.behind(file, n, n.text, 'value') : null;
      if (l && !l.length) return false;   // (one of the language or of the page)
      if (l?.some((x) => x.node === d.node)) return true;
      const v = this.types.value(file, n);
      return v.static && v.decl.node === d.node;
    } catch (e) { if (e instanceof Undecided) return !e.outside; throw e; }
  }
  /** What is declared elsewhere for this declaration: more of an interface, as parts of it; anything else stops. */
  to(d) {
    const out = [];
    this.unread();
    for (const [name, path] of this.declared()) {
      const file = this.names.file(path);
      if (name === EVERYONE) { out.push(...this.everybodys(file)); continue; }
      const all = this.within(path, name);
      if (!all.length) continue;
      const to = this.names.modules(file, name);
      // a library: what is declared for it is not ours, unless it goes by this very name
      if (!to.length) { const same = all.find((x) => x.name === d.name); if (same) stop(file, same.node, `${d.name} is declared for '${name}', which is not in the project`); continue; }
      for (const p of to) for (const x of all) {
        if (x.name === null) { if (BESIDE.has(x.node.type)) continue; stop(file, x.node); }
        const target = this.names.file(p, file, x.block);
        if (![...this.names.given(target, x.as, 'type'), ...this.names.given(target, x.as, 'value')].some((y) => y.node === d.node || (y.scope === d.scope && y.name === d.name))) continue;
        if (x.node.type !== 'interface_declaration') stop(file, x.node, `${x.name} is declared again`);
        out.push({ file: this.names.file(x.path), node: x.node, name: x.name, scope: x.block, is: 'type' });
      }
    }
    return out;
  }
}

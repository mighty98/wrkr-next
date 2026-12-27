// TypeScript: what other files declare for a class or an interface of this one, `declare module './shelf' { interface Shelf { far(): void } }`.
// The compiler puts it together with what stands there.
import { EVERYONE, declarations } from '../../declared.mjs';
import { languageOf } from '../../load.mjs';
import { Undecided, stop } from '../files.mjs';
import { bare, fragment, isModule, put } from './names.mjs';

/** Lines of such a block that declare nothing for a class: what it takes in, and its own values. */
const BESIDE = new Set(['import_statement', 'lexical_declaration', 'variable_declaration', 'export_statement']);

/** What the compiler takes by itself: no file whose name begins with a dot (manual of tsconfig, "include"). */
export const SOURCE = { ends: ['.ts', '.tsx', '.mts', '.cts'], not: /^\./ };
const folder = (p) => p.slice(0, p.lastIndexOf('/') + 1);

export class Added {
  constructor(names) { this.names = names; this.blocks = new Map(); }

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
  /** Files that could not be read, and that may declare something for another one. */
  unread() {
    for (const [path, text] of this.names.files.unread(/\.[mc]?tsx?$/)) if ((/\bdeclare\b/.test(text) && /\b(module|global)\b/.test(text)) || (/\binterface\b/.test(text) && /\b(Object|Function)\b/.test(text))) stop({ path }, null, 'it can declare more, and could not be read');
  }
  /** Is this name declared elsewhere as one that the file gives? */
  given(target, name) {
    this.names.files.hidden(target, null, folder(target.path), SOURCE);
    this.unread();
    for (const [said, path] of declarations(this.names.files.r)) {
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
  /** Stops where a file that uses this class takes hold of its prototype, or (`word`) puts something under this name into the class itself: that is hidden from the compiler. */
  hidden(d, word = 'prototype') {
    const { files } = this.names, { r } = files, own = r.file(d.file.path), c = [...r.owners.of.get(own) || []].find((x) => x.name === d.name && r.owners.get(x).kind === 'class' && x.start <= d.node.line && d.node.line <= x.end);
    if (!c) stop(d.file, d.node);
    const users = r.around?.files?.size ? new Set([own.path, ...r.around.referring(r.around.numbers(own.path, c.q)), ...files.rest.filter((p) => languageOf(p) === 'ecma')]) : new Set(files.paths.filter((p) => languageOf(p) === 'ecma'));
    for (const [p, text] of files.texts([...users])) if (text.includes(word)) {
      const file = this.names.file(p, d.file, d.node);
      for (const n of file.root.all()) {
        const by = n.type === 'member_expression' ? n.at('property').text : n.type === 'subscript_expression' ? fragment(n.at('index')) : null;
        if (by === word && (word === 'prototype' || put(file, n)) && this.may(file, bare(n.at('object')), d)) stop(file, n, `it can put more into ${d.name}`);
      }
    }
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
    this.names.files.hidden(d.file, d.node, folder(d.file.path), SOURCE);
    this.unread();
    for (const [name, path] of declarations(this.names.files.r)) {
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

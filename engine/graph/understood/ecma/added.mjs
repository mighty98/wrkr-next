// TypeScript: what other files declare for a class or an interface of this one, `declare module './shelf' { interface Shelf { far(): void } }`.
// The compiler puts it together with what stands there.
import { EVERYONE, declarations } from '../../declared.mjs';
import { stop } from '../files.mjs';
import { fragment, isModule } from './names.mjs';

/** Lines of such a block that declare nothing for a class: what it takes in, and its own values. */
const BESIDE = new Set(['import_statement', 'lexical_declaration', 'variable_declaration', 'export_statement']);

/** The endings that the compiler tries before those of plain JavaScript. */
const FIRST = ['.ts', '.tsx', '.d.ts', '.mts', '.cts'];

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
  /** Everything that is declared for others: [{ said, path, to }], `to` the files of the project that the name means there. Worked out once for the files that are open. */
  declared() { const { files } = this.names; return files.keep(`declared ${files.r.mods.size}`, () => this.said().map(([said, path]) => ({ said, path, to: said === EVERYONE ? [] : this.names.modules({ path }, said) }))); }
  said() {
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
    for (const { said, path, to } of this.declared()) if (to.includes(target.path)) { const x = this.within(path, said).find((y) => y.as === name || y.as === null); if (x) stop({ path }, x.node); }
  }
  /** What a file declares for every object: more of the language's own `Object`. */
  everybodys(file) {
    const all = [...file.root.all()].filter((n) => n.type === 'interface_declaration' && /^(Object|Function)$/.test(n.at('name').text));
    if (!all.length) stop(file, file.root, 'what it declares for every object is not found');
    return all.filter((n) => (!isModule(file) || [...n.around()].some((u) => u.type === 'ambient_declaration' && u.has('global'))))
      .map((node) => (node.at('name').text === 'Object' ? { file, node, name: 'Object', scope: node.up, is: 'type' } : stop(file, node, 'more is declared for every class')));
  }
  /** What is declared elsewhere for this declaration: more of an interface, as parts of it; anything else stops. */
  to(d) { return this.names.keep(d.file, `added ${d.node.start}`, () => this.more(d)); }
  more(d) {
    const out = [];
    this.unread();
    for (const { said: name, path, to } of this.declared()) {
      const file = { path };
      if (name === EVERYONE) { out.push(...this.everybodys(this.names.file(path))); continue; }
      const all = this.within(path, name);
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

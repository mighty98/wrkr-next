// Go: a package, all of its files together. A folder can hold more than one, and a type can be written once for each platform.
import { posix } from 'node:path';
import { Undecided, stop } from '../files.mjs';
import { importsOf, near, pathOf } from './names.mjs';

const SPECS = new Set(['type_spec', 'type_alias', 'const_spec', 'var_spec']);
export const folder = (p) => p.slice(0, p.lastIndexOf('/') + 1);
const clauseOf = (file) => file.root.kids.find((n) => n.type === 'package_clause').parts[0].text;
/** The names of a declaration: `var a, b int` has two. */
export const namesOf = (n) => n.kids.filter((k) => k.field === 'name' && k.named);
/** What a package of the language itself is called: the last part of its path that is no version. The path of any other has a dot in its first part. */
const standard = (path) => (path.split('/')[0].includes('.') ? null : path.split('/').filter((x) => !/^v\d+$/.test(x)).at(-1));

export class Packages {
  constructor(files) { this.files = files; this.kept = new Map(); this.age = 0; }
  file(path, from, node) { return this.files.of(path, 'go', from, node); }

  /** The package a file belongs to. */
  of(file) { return this.read(folder(file.path), clauseOf(file), file); }
  /** A package by its folder and name: { at, name, tops: Map name -> [{ file, node }], methods: [{ file, node }] }. Every file of the folder is opened, for each can hold a part of it. */
  read(at, name, from, node) {
    const key = `${at} ${name}`;
    if (this.age !== this.files.age) this.kept.clear();   // (trees that were let go are not held here)
    if (!this.kept.has(key)) {
      const out = { at, name, tops: new Map(), methods: [] };
      for (const p of this.files.paths) if (p.endsWith('.go') && folder(p) === at) this.add(out, this.file(p, from, node));
      this.kept.set(key, out); this.age = this.files.age;
    }
    return this.kept.get(key);
  }
  /**
   * For what is not found: stops where a program writes code into this folder (what is found is declared once, or it does not compile): `//go:generate` in a file of it, or one that names the folder, or a file in
   * it, from elsewhere. Not where the line names a file that is there and says itself that a program wrote it, by its path or as one in a folder that is named too (`--output ./tests --filename mocks.go`): that is read.
   */
  written(at) {
    this.generates ||= [...this.files.texts(this.files.having('go:generate').filter((p) => p.endsWith('.go')))].flatMap(([path, text]) => text.split('\n').flatMap((l, i) => {
      if (!/^\/\/go:generate\s/.test(l)) return [];
      const words = l.split(/[\s=,:"'`]+/).slice(2), code = words.filter((w) => w.endsWith('.go')), others = words.filter((w) => !w.endsWith('.go')).map((w) => posix.join(folder(path), w, '/')), named = code.flatMap((w) => [folder(path), ...others].map((at) => posix.join(at, w)));
      return this.made(named.filter((p) => this.files.known.has(p))) ? [] : [{ path, line: i + 1, into: new Set([folder(path), ...others, ...code.map((w) => folder(posix.join(folder(path), w)))]) }];
    }));
    for (const g of this.generates) if (g.into.has(at)) stop({ path: g.path }, g, 'a program writes a part of this folder');
  }
  /** Does one of these files say that a program wrote it? The line is the language's own (go help generate). */
  made(paths) { return [...this.files.texts(paths).values()].some((t) => /^\/\/ Code generated .* DO NOT EDIT\.$/m.test(t)); }
  add(out, file) {
    if (clauseOf(file) !== out.name) return;
    const put = (n, node) => out.tops.set(n.text, [...out.tops.get(n.text) || [], { file, node }]);
    for (const n of file.root.parts) switch (n.type) {
      case 'package_clause': case 'import_declaration': break;
      case 'function_declaration': put(n.at('name'), n); break;
      case 'method_declaration': out.methods.push({ file, node: n }); break;
      case 'const_declaration': case 'type_declaration': case 'var_declaration':
        for (const s of n.parts) { if (!SPECS.has(s.type)) stop(file, s); for (const x of namesOf(s)) put(x, s); }
        break;
      default: stop(file, n);
    }
  }
  /** The package of the project that this name is given to by an import of the file; null when none has it. */
  imported(file, name, node) {
    let unsure = null, copy = null;
    for (const i of importsOf(file)) {
      const as = i.at('name');
      if (as && as.text !== name) { if (as.type === 'dot') unsure ||= i; continue; }
      let p;
      try { p = this.behind(file, i, node); } catch (e) { if (as || !(e instanceof Undecided)) throw e; copy ||= e; continue; }   // (another import can be the one that is meant)
      const called = p ? p.name : standard(pathOf(i));
      if (as || called === name) return p || stop(file, i, `${pathOf(i)} is outside of the project`);
      if (!called) unsure ||= i;
    }
    if (copy) throw copy;
    return unsure ? stop(file, unsure, `${pathOf(unsure)} can be what goes by ${name}`) : null;
  }
  /** The package behind an import; null when it is not of the project. A stop where the build may take it from elsewhere. */
  behind(file, spec, node) {
    this.folders ||= Map.groupBy(this.files.paths.filter((p) => p.endsWith('.go') && !p.endsWith('_test.go')), (p) => folder(p).slice(0, -1));
    const [to] = this.files.r.goModules.of(pathOf(spec), file.path, (at) => this.folders.has(at));
    if (!to) return null;
    if (to.unsure) this.files.hold(to.unsure, file, spec);
    const names = new Set(this.folders.get(to.at).map((p) => clauseOf(this.file(p, file, node))));
    if (names.size > 1) names.delete('main');   // (a program beside a package is not what is taken in)
    return names.size === 1 ? this.read(to.at && `${to.at}/`, [...names][0], file, node) : stop(file, spec, `${to.at} has more than one package`);
  }

  /** What a bare name stands for: { local } a declaration in the function, { tops } those of the package, {} when it is neither. */
  meaning(file, node, name) {
    const local = near(file, node, name);
    if (local) return { local: { ...local, file } };
    const tops = this.of(file).tops.get(name);
    if (tops) return { tops };
    for (const i of importsOf(file)) if (i.at('name')?.type === 'dot' && (this.behind(file, i)?.tops.has(name) ?? true)) stop(file, i, `${name} can be one of ${pathOf(i)}`);
    return {};
  }
  /** Of several of one name, each for its own platform: the one beside the place that asks. One file is only ever part of one build. */
  one(file, l, node) { const own = l.filter((d) => d.file === file); return own.length === 1 ? own[0] : l.length === 1 ? l[0] : stop(l[0].file, l[0].node, `${node.text} is written more than once, for more than one build`); }
}

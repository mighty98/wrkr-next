// Where a file has its names from, as the code graph reads it. An edit that writes `$t(...)` into a component that uses no texts yet
// needs the import as well, and which one that is the other files of the project show. Nothing is known here of any library.
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { READERS, isConfig, languageOf } from '../../engine/graph/load.mjs';
import { openGraph } from '../../engine/graph/index.mjs';
import { codeOf, isMarkup } from '../../engine/graph/markup.mjs';
import { HTML } from '../../engine/graph/html.mjs';
import { grammar } from '../../engine/graph/parse.mjs';
import { filesOf } from '../copy.js';

const ecma = (rel) => languageOf(rel) === 'ecma' && !HTML.test(rel);
/** In Svelte `$t` is the value of the store `t`: what a file has to have is `t`. */
export const bare = (rel, name) => (rel.endsWith('.svelte') ? name.replace(/^\$/, '') : name);
const targets = (to) => (typeof to === 'string' ? [to] : Array.isArray(to) ? to.flatMap(targets) : to?.to ? targets(to.to) : []);
/** The line an expression stands on, as far as its facts say. */
const lineIn = (e, seen = new Set()) => { if (!e || typeof e !== 'object' || seen.has(e)) return null; seen.add(e); if (e.line) return e.line; for (const v of Object.values(e)) { const l = lineIn(v, seen); if (l) return l; } return null; };

/** Every name a file uses, with where it has it from: [{ name, line, def }]. def: { i } an import, { line, own } something bound there by an expression, { own: true } anything else of the file's own, null when nothing in the file gives it. */
function uses(mod) {
  const out = [], walk = (s, up) => {
    const here = new Map(), put = (n, d) => { if (n && !here.has(n)) here.set(n, d); };
    for (const i of s.imports ?? []) put(i.as, { i });
    for (const p of s.params ?? []) for (const n of targets(p.n)) put(n, { own: true });
    for (const b of s.binds ?? []) for (const n of targets(b.to)) put(n, b.v?.k === 'expr' && lineIn(b.v.e) ? { line: lineIn(b.v.e) } : { own: true });
    for (const x of [...s.fns ?? [], ...s.classes ?? []]) put(x.name, { own: true });
    const chain = [here, ...up];
    for (const e of s.refs ?? []) if (e.k === 'name') out.push({ name: e.n, line: e.line, def: chain.find((m) => m.has(e.n))?.get(e.n) ?? null });
    for (const x of [...s.fns ?? [], ...s.classes ?? [], ...s.lambdas ?? []]) walk(x, chain);
  };
  walk(mod, []);
  return out;
}
/** `import { t } from './texts'`, as it has to be written in the file `to`. */
function statement(i, rel, to) {
  let from = i.from;
  if (from.startsWith('.')) { from = posix.relative(posix.dirname(to), posix.join(posix.dirname(rel), from)); if (!from.startsWith('.')) from = `./${from}`; }
  return `import ${i.name === 'default' ? i.as : i.name === '*' ? `* as ${i.as}` : `{ ${i.name}${i.as === i.name ? '' : ` as ${i.as}`} }`} from '${from}'`;
}
/** A line of code, whoever wrote its spaces and its end. */
export const asLine = (l) => l.trim().replace(/;$/, '').replace(/"/g, "'").replace(/\s+/g, ' ');

/** The lines of a file that take names from other files, first to last, or where the first one would go: { from, to, none }; null where it has no script. */
export async function importsAt(rel, text) {
  const part = isMarkup(rel) ? codeOf(rel, text) : null, parse = await grammar(!part && /\.[mc]?ts$/.test(rel) ? 'typescript' : 'tsx');
  const l = parse(part ? part.text : text, (root) => root.namedChildren.filter((n) => n.type === 'import_statement').map((n) => [n.startPosition.row + 1, n.endPosition.row + 1]));
  if (l.length) return { from: l[0][0], to: l.at(-1)[1], none: false };
  if (!part) return { from: 1, to: 1, none: true };
  const tag = text.split('\n').findIndex((x) => /<script\b[^>]*>/.test(x)) + 1;
  return tag ? { from: tag, to: tag, none: true } : null;
}

export class Taken {
  /** All files of the project that are read as code, once. */
  static async of(root) {
    const files = [];
    for (const path of filesOf(root).files) if (ecma(path) || isConfig(path)) try { files.push({ path, text: readFileSync(join(root, path), 'utf8') }); } catch { /* it is gone: nobody takes a name there */ }
    const t = new Taken();
    t.graph = await openGraph(files);
    t.text = new Map(files.map((f) => [f.path, f.text]));
    t.known = new Map();
    for (const path of t.graph.paths()) for (const u of uses(t.graph.resolver.mods.get(path))) t.known.set(u.name, [...t.known.get(u.name) ?? [], { ...u, path }]);
    const pkg = t.text.get('package.json');
    t.packages = pkg ? (({ dependencies = {}, devDependencies = {} }) => Object.keys({ ...dependencies, ...devDependencies }))(JSON.parse(pkg)) : [];
    return t;
  }

  /**
   * How the project has a name where it uses it: { files, without, ways: [{ lines, needs, files }] }. lines: the statement each of `files`
   * files has it by, needs: the imports that statement needs itself; without: files that use it and say nothing of where it is from.
   */
  how(name, to) {
    const n = bare(to, name), all = this.known.get(n) ?? [], ways = new Map(), without = new Set(), files = new Set();
    for (const u of all) {
      if (u.path === to || u.def?.own) continue;
      files.add(u.path);
      if (!u.def) { without.add(u.path); continue; }
      const line = u.def.i ? statement(u.def.i, u.path, to) : this.text.get(u.path).split('\n')[u.def.line - 1].trim();
      const needs = u.def.i ? [] : (this.names(u.path)).filter((x) => x.line === u.def.line && x.def?.i).map((x) => statement(x.def.i, u.path, to));
      const w = ways.get(asLine(line)) ?? { line, needs: [...new Set(needs)], bound: !u.def.i, from: u.def.i?.from ?? null, files: new Set() };
      w.files.add(u.path); ways.set(asLine(line), w);
    }
    return { name: n, files: files.size, without: without.size, ways: [...ways.values()].map((w) => ({ ...w, at: [...w.files][0], files: w.files.size })).sort((a, b) => b.files - a.files) };
  }
  /** Is a file one whose names are known: code, or a page part with code in it? */
  code(rel) { return this.graph.resolver.mods.has(rel); }
  names(path) { return uses(this.graph.resolver.mods.get(path)); }

  /** Which packages a name comes from: the one it is imported from, or the one that the file of the project it is imported from makes it with. */
  library(name, to = 'x.tsx') {
    const pack = (from) => this.packages.find((p) => from === p || from.startsWith(`${p}/`)), out = new Set();
    for (const w of this.how(name, to).ways) for (const u of this.names(w.at).filter((x) => x.def?.i && (w.bound ? w.needs.includes(statement(x.def.i, w.at, to)) : x.name === bare(to, name)))) {
      const own = pack(u.def.i.from), r = this.graph.resolver;
      if (own) { out.add(own); continue; }
      for (const m of r.langs.ecma.module(r, u.def.i, r.mods.get(w.at)) ?? []) {
        const named = m.exports.get(u.def.i.name) ?? u.def.i.name, lines = (m.binds ?? []).filter((b) => targets(b.to).includes(named)).map((b) => lineIn(b.v?.e));
        for (const i of [...(m.imports ?? []).filter((x) => x.as === named), ...uses(m).filter((x) => x.def?.i && lines.includes(x.line)).map((x) => x.def.i)]) if (pack(i.from)) out.add(pack(i.from));
      }
    }
    return [...out];
  }

  /** Is this name there at a line of a file? */
  has(rel, line, name) {
    const mod = this.graph.resolver.mods.get(rel), n = bare(rel, name);
    if (!mod) return false;
    const own = (s) => (s.imports ?? []).some((i) => i.as === n) || (s.binds ?? []).some((b) => targets(b.to).includes(n)) || (s.params ?? []).some((p) => targets(p.n).includes(n)) || [...s.fns ?? [], ...s.classes ?? []].some((x) => x.name === n);
    const at = (s) => own(s) || [...s.fns ?? [], ...s.classes ?? [], ...s.lambdas ?? []].some((x) => x.start <= line && x.end >= line && at(x));
    return at(mod);
  }
  /** The outermost function around a line, from its first line to the first that uses something: where a hook is called. */
  head(rel, line) {
    const mod = this.graph.resolver.mods.get(rel), f = [...mod?.fns ?? [], ...mod?.lambdas ?? []].find((x) => x.start <= line && x.end >= line), first = f && uses({ ...f, params: [], imports: [] }).map((u) => u.line).filter((l) => l > f.start && l <= line);
    return f ? { from: f.start, to: first.length ? Math.min(...first) : line } : null;
  }

  /** What a changed file uses and has from nowhere, where every other file of the project that uses it says where it is from: [{ name, line, ...how }]. */
  async missing(rel, was, now) {
    if (!ecma(rel)) return [];
    const none = async (text) => new Map(uses(await READERS.ecma.read(rel, text)).filter((u) => !u.def).map((u) => [u.name, u]));
    const [a, b] = [await none(was), await none(now)];
    return [...b.values()].filter((u) => !a.has(u.name)).map((u) => ({ ...this.how(u.name, rel), line: u.line })).filter((x) => x.ways.length && !x.without);
  }
}

/** The same in words, for a file that does not have the name yet. */
export function told(name, h, other = ' other') {
  if (!h.files) return `\`${name}\`: no other file of the project uses it.`;
  const by = h.ways.map((w) => `${[...w.needs, w.line].map((l) => `\`${l}\``).join(' and, in the component, ')} (${w.files})`);
  return `\`${name}\`: ${h.files}${other} file${h.files === 1 ? '' : 's'} use${h.files === 1 ? 's' : ''} it.${by.length ? ` They have it by ${by.join('; or by ')}.` : ''}${h.without ? ` ${h.without} of them say${h.without === 1 ? 's' : ''} nothing of where it is from: there it is given to every file.` : ''}`;
}

/** Does an edit of the lines that take names change nothing else? was, now: the whole file without and with it; lines: statements the project itself takes names by. */
export async function onlyTakes(rel, was, now, lines = []) {
  const mine = new Set(lines.map(asLine)), rest = (t) => t.replace(/\bimport\s+(?:type\s+)?(?:[\w$*{][^'"`;]*?\sfrom\s*)?(['"])[^'"\n]+\1[ \t]*;?/g, '').split('\n').filter((l) => !mine.has(asLine(l))).join('').replace(/\s+/g, '');
  if (rest(was) !== rest(now)) return 'it changes something else than where names are taken from';
  const had = async (t) => (await READERS.ecma.read(rel, t)).imports.map((i) => `${i.as} ${i.name} ${i.from}`), a = await had(was), b = new Set(await had(now)), lost = a.find((x) => !b.has(x));
  return lost ? `it takes away the import of \`${lost.split(' ')[0]}\`` : null;
}

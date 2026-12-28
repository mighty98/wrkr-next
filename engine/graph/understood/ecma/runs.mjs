// JavaScript: whom a line can reach that changes something while the program runs (`Shelf.prototype.far = ...`, `jest.mock('./pay')`).
// It does so in the run its file is loaded in, and that is one that begins at a file which nothing takes in. So a line in a test
// reaches the test and what it loads, and no other file. Where a run begins, and what it loads, is asked of the imports; a file that
// something names in another way, or that gives something and is taken in by nobody, is loaded by a program that is not here: it
// can be part of every run.
//
// Not seen: a file that gives nothing, that nothing names, and that a tool loads together with others by where it stands.
import { posix } from 'node:path';
import { isPage, languageOf } from '../../load.mjs';
import { isMarkup } from '../../markup.mjs';
import { under } from '../../which/settings.mjs';
import { Undecided } from '../files.mjs';
import { exportsOf } from './names.mjs';

/** An address that is taken in, also where that is only written in a comment: `from './a'`, `import './a'`, `import('./a')`, `require('./a')`. */
const TAKES = /\b(?:from|import|require)\s*\(?\s*(['"`])([^'"`\n]+)\1/g;
/** What only speaks of types is not there any more when the program runs: `import type { A } from './a'`, and a whole file of declarations. */
const TYPES = /\b(?:import|export)\s+type\s+(?:[\w$]+|\*(?:\s+as\s+[\w$]+)?|\{[^{}]*\})\s*from\s*(['"])[^'"\n]+\1/g, runs = (path, text) => (/\.d\.[mc]?ts$/.test(path) ? '' : (text || '').replace(TYPES, ''));

/** `src="main.js"`: from the folder of the page, also without a dot. */
const NAMED = /\bsrc\s*=\s*(["'])([^"']+)\1/g;

export class Runs {
  /** `user`: the file that is asked about at the moment. */
  constructor(names) { this.names = names; this.files = names.files; this.user = null; this.of = new Map(); this.to = new Map(); }

  /** Does `work`, which looks at what `path` does to others. What stops it counts only where that file can be loaded in one run with the one that is asked about. */
  look(path, work) { try { work(); } catch (e) { if (!(e instanceof Undecided) || this.meets(path)) throw e; } }
  meets(path) { const run = this.run(path); return path === this.user || !run || run.has(this.user); }

  /** Every file that can be loaded in one run with this one, or null when that can be any. */
  run(path) {
    if (!this.of.has(path)) this.of.set(path, null);   // (while it is asked)
    else return this.of.get(path);
    const starts = [], up = new Set([path]);
    for (const p of up) {
      const by = this.takers(p);
      if (!by || (!by.length && this.gives(p))) return null;
      if (by.length) for (const x of by) up.add(x); else starts.push(p);
    }
    const all = new Set(starts);
    for (let next = starts; next.length;) { this.files.fetch(next); next = [...new Set(next.flatMap((p) => this.takes(p)))].filter((p) => !all.has(p)); for (const p of next) all.add(p); }
    if (starts.length) this.of.set(path, all);
    return this.of.get(path);
  }
  /** The files of the project that a file takes in; a page takes in what it names. */
  takes(path) {
    if (!this.to.has(path)) this.to.set(path, languageOf(path) !== 'ecma' && !isPage(path) ? [] : [...new Set([...[...runs(path, this.files.text(path)).matchAll(TAKES)].map((m) => m[2]), ...(isPage(path) ? [...(this.files.text(path) || '').matchAll(NAMED)].map((m) => (/^[./]/.test(m[2]) ? m[2] : `./${m[2]}`)) : [])])].flatMap((from) => this.files.behind('ecma', { from, name: '*' }, path)).filter((p) => this.files.known.has(p)));
    return this.to.get(path);
  }
  /** Whether it has something for others. (A script gives nothing by an import, and one that cannot be read is taken for one that does.) */
  gives(path) {
    if (isPage(path)) return false;
    try { const file = this.names.file(path), { names, stars, odd } = exportsOf(file); return names.size > 0 || stars.length > 0 || odd.some((n) => n !== file.root); } catch (e) { if (!(e instanceof Undecided)) throw e; return true; }
  }
  /** The files that take this one in, or null when something speaks of it in another way: settings, a page, a text. */
  takers(path) {
    const name = posix.basename(path), own = isPage(path) ? name : name.replace(/\.[^.]+$/, ''), out = [];
    // (a folder is an address too, and means its index file)
    if (own === 'index') return null;
    const said = new RegExp(`(?<![\\w.-])${own.replace(/[^\w]/g, '\\$&')}(?:(\\.\\w+)?(?=["'\`?])|\\.[cm]?[jt]sx?(?![\\w-]))`);
    for (const [p, text] of this.files.texts(this.files.having(own).filter((p) => p !== path))) {
      if (isMarkup(p) && !isPage(p)) return null;
      if (this.takes(p).includes(path)) out.push(p); else if (isPage(path) || said.test(runs(p, text))) return null;
    }
    return this.folders().some(({ from, dir, is }) => dir === null || (from !== path && under(dir, path) && is(`./${posix.relative(dir, path)}`))) ? null : out;
  }
  /** The folders whose files are taken in all at once (Vite's `import.meta.glob`, webpack's `require.context`), `dir` null where that is worked out while the program runs; `is`: which of them, by their address from there. */
  folders() {
    return this.files.keep('folders', () => [...this.files.texts([...new Set(['glob', 'globEager', 'context'].flatMap((w) => this.files.having(w)))].filter((p) => languageOf(p) === 'ecma'))].flatMap(([p, text]) => [...(text || '').matchAll(/\b(?:import\.meta\.glob(?:Eager)?|require\.context)\s*(?:<[^(]*>)?\(\s*\[?\s*(?:(['"`])([^'"`*]*)(?:\1\s*,\s*(true|false)\s*(?:,\s*\/((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+)\/([a-z]*)\s*[,)])?)?)?/g)]
      .map(([, , at, deep, filter, flags]) => ({ from: p, is: (x) => (deep !== 'false' || !x.includes('/', 2)) && (!filter || new RegExp(filter, flags.replace('g', '')).test(x)), dir: at === undefined || !/^\.\.?(\/|$)/.test(at) ? null : posix.join(posix.dirname(p), /\/$|^\.\.?$/.test(at) ? at : posix.dirname(at)).replace(/(.)\/$/, '$1') }))));
  }
}
/** Calls by which a tool that runs tests puts another file in the place of one, for the run of the test only (the manuals of Jest and Vitest). */
const MOCKS = /^(jest|vi|vitest)\.(mock|doMock|unmock|doUnmock|dontMock|setMock|unstable_mockModule|requireActual|requireMock|importActual|importMock|createMockFromModule|genMockFromModule)$/;
export const mocks = (n) => n.up.type === 'arguments' && n.up.up.type === 'call_expression' && MOCKS.test(n.up.up.at('function').text);

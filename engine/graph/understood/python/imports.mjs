// Python: which files have something to do with an address, by what their imports say: { address or path, name } to files; and
// which write one as a text (`"shop.pay"`). It is read from the text, once for the whole project, and may name a file too many (a line in a comment), never one too few.
import { languageOf } from '../../load.mjs';

const WORD = '[\\p{L}\\p{N}_]+', DOTTED = `${WORD}(?:\\s*\\.\\s*${WORD})*`;
/** `from a.b import c, d`, with or without brackets around the names, and `import a.b, c`. */
const SAYS = new RegExp(`\\bfrom\\b\\s*((?:\\.\\s*)*(?:${DOTTED})?)\\s*\\bimport\\b\\s*(?:\\(((?:#[^\\n]*|[^)#])*)|([^\\n;]*))|\\bimport\\s+([^\\n;]*)`, 'gu');
const TEXTS = new RegExp(`["'](${WORD}(?:[.:]${WORD})*)`, 'gu');
const words = (text, what) => text.match(new RegExp(what, 'gu')) || [];
/** The path a file goes by without its ending; a package goes by its folder. */
const stem = (path) => path.replace(/\.pyi?$/, '').replace(/\/?__init__$/, '');

export class Imports {
  /** `addresses`: (path) => every address that a file can go by. */
  constructor(files, addresses) { this.files = files; this.addresses = addresses; }
  /** `by`: address, or path without its ending => the files that take it in; a text that begins with an address of the project stands under that address behind a quote. `lost`: files without a text, which can take in anything. */
  get all() {
    return this.files.keep('imports', () => { const python = (p) => languageOf(p) === 'python', had = new Set(), ours = new Set(this.files.paths.filter(python).flatMap(this.addresses)), by = this.files.each(python, (path, text, all) => {
      had.add(path);
      const put = (key) => { const l = all.get(key); if (l) l.add(path); else all.set(key, new Set([path])); };
      for (const [, t] of text.matchAll(TEXTS)) t.split(/[.:]/).forEach((_, i, l) => { const a = l.slice(0, i + 1).join('.'); if (ours.has(a)) put(`"${a}`); });
      for (const [, from, inside, line, plain] of text.replace(/\\\r?\n/g, ' ').matchAll(SAYS)) {
        if (plain !== undefined) { for (const a of words(plain, DOTTED)) a.replace(/\s+/g, '').split('.').forEach((_, i, l) => put(l.slice(0, i + 1).join('.'))); continue; }
        const [, dots, rest] = /^(\.*)(.*)$/.exec(from.replace(/\s+/g, '')), up = path.split('/').slice(0, -Math.max(dots.length, 1)), names = inside ?? line;
        for (const n of [...words(names, WORD), ...(names.includes('*') ? ['*'] : [])]) put(dots ? [...up, ...(rest ? rest.split('.') : []), n].join('/') : `${rest}.${n}`);
      }
    }); return { by, ours, lost: this.files.paths.filter((p) => python(p) && !had.has(p)) }; });
  }
  /** Those that write a text which begins with one of these addresses. Of a file that is not there any more, all that have its name. */
  saying(addresses) { const { by, ours } = this.all; return new Set(addresses.flatMap((a) => (ours.has(a) ? [...by.get(`"${a}`) || []] : this.files.having(a.split('.').at(-1)).filter((p) => languageOf(p) === 'python')))); }
  /** Those that take in the file itself or one of `names` from it; `ways`: addresses besides its own. */
  of(path, names, ways = []) {
    const { by, lost } = this.all, at = stem(path), l = at.split('/'), of = ['*', ...names];
    return new Set([...lost, ...[at, ...of.map((n) => `${at}/${n}`), ...l.flatMap((_, i) => { const a = l.slice(i).join('.'); return [a, ...of.map((n) => `${a}.${n}`)]; }), ...ways].flatMap((k) => [...by.get(k) || []])]);
  }
}

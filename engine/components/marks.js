// Which source made this element of the running page?
//
// Asked of the page itself. In a copy of the project every element the source writes gets a mark, an attribute whose name
// is its number, and the copy is built and opened as usual: what a framework, a library or a loop makes of an element, the
// mark goes with it. A name each, so none replaces another: a button drawn by <SaveButton> carries the mark of the <button>
// in that component and, where it hands on what it is given, that of <SaveButton> where it is used.
//
// Which line of a stylesheet gives it its colour is asked the same way: behind each `color: ...` a number of its own is
// written, `--wrkr-color: 7`. It wins and loses with the declaration it stands behind, and is inherited as that is, so the
// browser says which one it was, whatever a preprocessor, a module or a bundler made of the file (`declared`).
//
// The copy is only for asking. Nothing is measured, proven or handed over with marks in it (`data-wrkr...` is left out of
// what a scan writes down, so the same element reads the same with and without them).
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { elementsOf, writesElements } from '../graph/elements.mjs';

const NAME = 'data-wrkr-s';
/** What no element comes of: these take what they are given as something else, or not at all. */
const NOT_DRAWN = /^(template|slot|ng-[\w-]+|svelte:(?!element|component)[\w-]+)$/;

/**
 * Mark the files of a copy, in place. Returns Marks; `unread` are the files that could not be read.
 * @param styles [{ rel, prop, end, important }] declarations to mark, `end` where each ends in its file; its number is its place in the list
 */
export async function mark(dir, files, styles = []) {
  const places = [], unread = [], behind = new Map();
  for (const [n, d] of styles.entries()) { const l = behind.get(d.rel) ?? []; l.push([d.end, `;--wrkr-${d.prop}: ${n}${d.important ? ' !important' : ''}`]); behind.set(d.rel, l); }
  for (const path of new Set([...files.filter(writesElements), ...behind.keys()])) {
    let text, els;
    try { text = readFileSync(join(dir, path), 'utf8'); els = writesElements(path) ? await elementsOf(path, text) : []; } catch (e) { unread.push({ path, why: e.message.split('\n')[0] }); continue; }
    // (Svelte allows no attribute on the title of the page.)
    els = els.filter((e) => !NOT_DRAWN.test(e.tag) && !(e.tag === 'title' && path.endsWith('.svelte')));
    const put = behind.get(path) ?? [];
    if (!els.length && !put.length) continue;
    const rows = [0];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) rows.push(i + 1);
    const first = places.length;
    for (const e of [...els].sort((a, b) => a.start - b.start)) {
      let row = rows.findIndex((r) => r > e.start);
      if (row < 0) row = rows.length;
      places.push({ path, tag: e.tag, start: e.start, line: row, col: e.start - rows[row - 1] + 1, name: e.name });
    }
    for (const [id, p] of [...places.entries()].slice(first)) put.push([p.name, ` ${NAME}${id}`]);
    let out = '', from = 0;
    for (const [at, what] of put.sort((x, y) => x[0] - y[0])) { out += text.slice(from, at) + what; from = at; }
    writeFileSync(join(dir, path), out + text.slice(from));
  }
  return new Marks(places, unread);
}

/** In page: the marks an element carries, in their order, for `Marks.of`. */
export const marksOn = (el) => el.getAttributeNames().filter((n) => /^data-wrkr-s\d+$/.test(n)).map((n) => Number(n.slice(11)));

/** In page: the number of the declaration an element has this property from, or null: nobody of the project gave it one. */
export const declared = (el, prop) => { const n = getComputedStyle(el).getPropertyValue(`--wrkr-${prop}`).trim(); return /^\d+$/.test(n) ? Number(n) : null; };

export class Marks {
  constructor(places, unread = []) { this.places = places; this.unread = unread; }

  /**
   * Where an element of the page is written: { own, through }. own: the element itself in the source, [place], one unless a
   * library made one of two; none when a library drew it. through: the parts of the project or of a library it was drawn by, as
   * they are used, from the inside out: a mark stands right behind the name, so before whatever is handed on with `{...rest}`
   * or by the framework, and an element gets its attributes in that order.
   * A place is { path, tag, start, line, col }, `start` the offset of its `<`.
   */
  of(marks, tag) {
    const all = marks.map((id) => this.places[id]).filter(Boolean), own = all.filter((p) => p.tag === tag || (/\.html?$/i.test(p.path) && p.tag.toLowerCase() === tag));
    return { own, through: all.filter((p) => !own.includes(p)) };
  }
}

// Where each finding is written: the project once more with marks in it (engine/components/marks.js), its pages opened, and
// every finding's element asked for the marks it carries and for the line that gives it its colour. The scan's own
// measurement is of a copy without them; an element counts as the same one when it stands in the same place of the page and
// reads the same there.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { launchOptions } from '../engine/browser.js';
import { declared, mark, marksOn } from '../engine/components/marks.js';
import { HTML } from '../engine/graph/html.mjs';
import { writesElements } from '../engine/graph/elements.mjs';
import { colorsIn } from './color.js';
import { named } from './source.js';
import { copyRepo } from './copy.js';
import { PARTS } from './agent/parts.js';
import { buildCopy, openKey, serve, serveDir } from './prove.js';

/** The declarations of a colour, and those of a colour under a name (`--brand: #345`), as `mark` takes them. */
const coloursOf = (sheets) => sheets.flatMap((sh) => sh.rules.flatMap((rule) => rule.decls
  .filter((d) => d.prop === 'color' || d.prop.startsWith('--')).map((d) => ({ rel: sh.rel, prop: d.prop === 'color' ? 'color' : `is${d.prop}`, end: d.end, important: /!important/.test(d.value), sheet: sh, rule, decl: d }))));

/**
 * { of: Map fingerprint -> { places: [place], outer: [place], colour, why }, pages: Map page -> what it holds and where that is written (agent/parts.js),
 * only of pages with a finding about their structure (`whole`), unread, failed }. places: the element itself in the source, one unless pages that
 * read alike are written twice; when a library draws it, where the library's part is used. outer: the parts around it. colour: { decl, sheet, rule,
 * token }, the declaration it has its colour from; { inline } when it stands in a style of the element or around it.
 * `room`: of each finding so many pages in explored states are asked, and every page as it loads.
 */
export async function placesOf(report, root, dir, { sheets, build, serveSubdir, states = null, room = 2, whole = () => false, log = () => {} }) {
  const of = new Map(), pages = new Map();
  let marks, server, styles, blind;
  try {
    const { files } = copyRepo(root, dir);
    styles = coloursOf(sheets).filter((d) => existsSync(join(dir, d.rel)));
    marks = await mark(dir, files, styles);
    // What an element without a mark may come from: said with it, for nobody saw which it is.
    const kinds = Map.groupBy(files.filter((p) => !writesElements(p) && (HTML.test(p) || /\.(astro|pug|php|cshtml|razor|slim|haml)$/i.test(p))), (p) => p.slice(p.lastIndexOf('.')));
    const pug = files.filter((p) => p.endsWith('.vue') && /<template[^>]*\blang\s*=\s*["']?pug/.test(readFileSync(join(dir, p), 'utf8')));
    blind = ['a library or a script made it', ...[...kinds].map(([k, l]) => `it is written in one of the ${l.length} ${k} files, which get no marks`), ...(pug.length ? [`it is written in Pug (${named(pug, 3)}), which gets no marks`] : []), ...(marks.unread.length ? [`it is written in a file that could not be read (${named(marks.unread.map((x) => x.path), 3)})`] : []), 'it is written in a kind of file we do not know'].join(', or ');
    if (marks.unread.length) log(`  not read for marks: ${marks.unread.slice(0, 5).map((x) => `${x.path} (${x.why})`).join(', ')}${marks.unread.length > 5 ? ` and ${marks.unread.length - 5} more` : ''}`);
    buildCopy(dir, { build, serveSubdir, log });
    server = await serve(serveDir(dir, serveSubdir));
  } catch (e) {
    const failed = `the copy with marks could not be opened: ${e.message.split('\n')[0]}`;
    for (const f of report.findings) of.set(f.fingerprint, { places: [], outer: [], why: failed });
    return { of, pages, unread: marks?.unread ?? [], failed };
  }
  const uses = Object.fromEntries(styles.flatMap((d, n) => { const l = [...d.decl.value.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]); return l.length ? [[n, l]] : []; }));
  // The project's named colours: whether a name holds at an element, and what it is there, only the page can say (one given under
  // `.dark` is nothing elsewhere).
  const names = [...new Set(styles.filter((d) => d.decl.prop.startsWith('--') && (colorsIn(d.decl.value).length || /var\(/.test(d.decl.value))).map((d) => d.decl.prop))];
  const wanted = new Map(); // page -> [{ f, path }]
  for (const f of report.findings) {
    let left = room;
    for (const o of f.occurrences) { if (o.page.includes(' @') && left-- <= 0) continue; const l = wanted.get(o.page) ?? []; l.push({ f, path: o.path }); wanted.set(o.page, l); }
  }
  const browser = await chromium.launch(launchOptions());
  try {
    for (const [key, list] of wanted) {
      let opened;
      try {
        opened = await openKey(browser, server.url, key, { viewport: report.run.viewport, states });
        const seen = await opened.page.evaluate(`(${ASK})(${JSON.stringify([list.map(({ f, path }) => ({ path, excerpt: f.evidence.excerpt, tag: f.tag, colour: /contrast/.test(f.rule) })), uses, names])}, ${marksOn}, ${declared})`);
        for (const [i, x] of seen.entries()) note(of, list[i].f, x, marks, styles, blind);
        if (list.some(({ f }) => whole(f))) {
          const is = await opened.page.evaluate(`(${PARTS})(${marksOn})`);
          for (const p of [...is.within, ...is.parts, ...is.headings]) { const { own, through } = marks.of(p.marks, p.tag); p.at = [...own, ...through]; }
          pages.set(key, is);
        }
      } catch (e) { for (const { f } of list) note(of, f, { why: `${key.split(' @')[0]} with marks did not open: ${e.message.split('\n')[0]}` }, marks, styles); } finally { await opened?.close(); }
    }
  } finally { await browser.close(); server.close(); }
  return { of, pages, unread: marks.unread };
}

/** In page: of each finding { els: [marks of each element it can be], why, colour }. */
const ASK = ([list, uses, all], on, from) => {
  const clean = (html) => html.replace(/\s(data-wrkr[\w-]*)(="[^"]*")?/g, '').replace(/\s+/g, ' ').trim(), open = (html) => html.slice(0, html.indexOf('>') + 1);
  const words = (html) => html.slice(html.indexOf('>') + 1).replace(/<[^>]*>/g, ' ').replace(/…[\s\S]*/, '').replace(/\s+/g, ' ').trim();
  return list.map(({ path, excerpt, tag, colour }) => {
    // at the same place of the page, and the same to read: its tag as it was, or its words (names of classes made from the text of a style are other ones with marks)
    let el = document.documentElement;
    for (const i of path ?? []) el = el?.children[i];
    const want = open(excerpt), said = words(excerpt), alike = (e) => e.localName === tag && open(clean(e.outerHTML)) === want;
    const same = path && el?.localName === tag && (tag === 'html' || alike(el) || (said && clean(el.textContent ?? '').startsWith(said)) || (!said && !el.textContent.trim()));
    const els = same ? [el] : [...document.getElementsByTagName(tag)].filter(alike);
    if (!els.length) return { why: 'it was not on the page when that was opened again' };
    // (Of one without a mark: the nearest element around it that has one.)
    const around = (e) => { while (e && !on(e).length) e = e.parentElement; return e && { marks: on(e), tag: e.localName }; };
    const out = { els: els.map(on), inside: els.map((e) => (on(e).length ? null : around(e.parentElement))) };
    if (colour) {
      const el = els[0], decl = from(el, 'color'), names = {}, todo = [...uses[decl] ?? []];
      while (todo.length) { const n = todo.pop(); if (n in names) continue; names[n] = from(el, `is${n}`); todo.push(...uses[names[n]] ?? []); }
      const cs = getComputedStyle(el);
      out.colour = { value: cs.color, decl, names, here: Object.fromEntries(all.map((n) => [n, cs.getPropertyValue(n).trim()]).filter(([, v]) => v)) };
      // a colour written on the element itself, or on one around it, unless a stylesheet gives a nearer one its own
      for (let e = el; e; e = e.parentElement) {
        if (e.style?.color || e.getAttribute('color')) { out.colour.inline = { marks: on(e), tag: e.localName, own: e === el }; break; }
        if (e.parentElement && from(e, 'color') !== from(e.parentElement, 'color')) break;
      }
    }
    return out;
  });
};

function note(of, f, x, marks, styles, blind) {
  const had = of.get(f.fingerprint) ?? { places: [], outer: [], why: null };
  of.set(f.fingerprint, had);
  if (x.why) { had.why ??= x.why; return; }
  const key = (p) => `${p.path}:${p.start}`, add = (l, p) => { if (!l.some((q) => key(q) === key(p))) l.push(p); };
  for (const [i, m] of x.els.entries()) {
    const { own, through } = marks.of(m, f.tag);
    if (!own.length && !through.length) {
      had.why ??= `no mark was found on it: ${blind}`;
      const box = x.inside[i] && marks.of(x.inside[i].marks, x.inside[i].tag), at = box && (box.own[0] ?? box.through[0]);
      if (at) had.inside ??= at;
    }
    for (const p of own.length ? own : through.slice(0, 1)) add(had.places, p);
    for (const p of own.length ? through : through.slice(1)) add(had.outer, p);
    had.drawn ||= !own.length;
  }
  if (x.colour && had.colour === undefined) {
    const { value, decl, inline, names, here } = x.colour, d = decl === null ? null : styles[decl];
    had.colour = { value, here, ...(d && { sheet: d.sheet, rule: d.rule, decl: d.decl }), ...(inline && { inline: { ...marks.of(inline.marks, inline.tag), itself: inline.own } }),
      tokens: Object.fromEntries(Object.entries(names).filter(([, n]) => n !== null).map(([k, n]) => [k, styles[n]])) };
  }
}

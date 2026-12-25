// The page as it is written: which part of the project an element is, what becomes of a function that is given to one, and who
// shows a part. Ways (ways.mjs) is this and what is done with functions elsewhere.
import { CONTEXTS, EVENTS, FETCHED, PAGES as FILES, SENDS, SHOWS, WRAPS } from './tables.mjs';
import { nameOf, placeOf } from './names.mjs';

const PAGES = /\.(vue|svelte)$/;

export class Page {
  /** The part of the project an element is: { f } a function, { page } a file, or null for an element of the browser or of a library. */
  partOf(sheet, el) {
    if (el.part !== undefined) return el.part;
    el.part = null;
    const [head, ...rest] = el.tag.split('.'), name = sheet.made && !/^[A-Z]/.test(head) && head.includes('-') ? head.replace(/(^|-)([a-z])/g, (_, d, c) => c.toUpperCase()) : head;
    if (/^[a-z]/.test(name) && !rest.length) return null;
    const e = rest.reduce((o, n) => ({ k: 'attr', o, n }), { k: 'name', n: name }), m = this.r.mods.get(sheet.path), i = (m?.imports || []).find((x) => x.as === name);
    if (i) for (const x of this.r.langs[m.lang].module(this.r, i, m)) if (PAGES.test(x.path || '')) return (el.part = { page: x.path });
    for (const x of this.unwrapped(this.ends(sheet, el.fn ?? 0, e))) { if (x.k === 'module') return (el.part = { page: x.m.path }); if (x.k === 'function') return (el.part = { f: x.f }); if (x.k === 'object' && x.v.c) return (el.part = { c: x.v.c }); }
    return null;
  }
  /** The part itself that a library made another of: `styled(Row)`, `memo(Row)`, `lazy(() => import('./Row'))`. */
  unwrapped(ends) {
    return ends.flatMap((x) => {
      const c = x.k === 'outside' && x.path.find((p) => p.call), of = c ? this.trace.ends(c.call.a?.[0], c.frame) : [];
      if (c && FETCHED[x.from] === nameOf(x)) return this.unwrapped(of.flatMap((y) => (y.k === 'function' ? (y.f.returns || []).flatMap((e) => this.trace.ends(e, this.trace.home(y.f))) : [])).flatMap((y) => (y.k === 'module' && PAGES.test(y.m.path) ? [y] : this.trace.member(y, 'default'))));
      return c && WRAPS[x.from]?.test(nameOf(x)) ? this.unwrapped(of) : [x];
    });
  }

  element(sheet, to, names, on) {
    const el = sheet.els[to.el], part = this.partOf(sheet, el), [name, ...how] = to.name.split(/[.|]/);
    if (!part) {
      const m = to.in === 'on' ? name : /^on([A-Z]\w*)$/.exec(name)?.[1];
      if (!m) {
        const below = this.below(sheet, el, name, names, on);
        if (below) return below;
        // a part of the page, or what makes one, that is given to a library's: that shows it
        const shows = /^[A-Z]|\./.test(el.tag) && !names.length, over = SHOWS[this.libraryOf(sheet, el)?.from]?.[el.tag];
        return shows ? [{ sheet, fn: el.fn, at: el.at, by: 'shown', el, ...(over?.list && el.is[over.list] ? { list: el.is[over.list] } : {}) }] : names.length || name === 'children' ? [] : [{ unseen: `<${el.tag}> is given ${name}`, path: sheet.path, line: to.line, col: to.col }];
      }
      const event = m.replace(/Capture$/, '').toLowerCase().replace(/^doubleclick$/, 'dblclick'), keys = how.filter((h) => !/^(prevent|stop|once|self|capture|passive|preventDefault|stopPropagation|stopImmediatePropagation|trusted|nonpassive)$/.test(h));
      if (to.spread && !EVENTS.has(event)) return [];   // all it is given goes to the element, which knows nothing of this one
      const { tag, attrs, text, path, line, col } = el, whole = /^svelte:(window|document|body)$/.exec(tag)?.[1];
      return [this.event(sheet, { event, on: whole ? { code: whole } : { tag, attrs, ...(text ? { text } : {}), path, line, col }, fn: el.fn, at: el.at, line: to.line, col: to.col, el, keys: keys.length ? keys : undefined, spread: to.spread })];
    }
    if (part.page) { const s = this.sheetOf(part.page), pin = { sheet: s, fn: 0, back: { sheet, fn: el.fn, at: el.at, by: 'shown', el } }; return this.toPage(part.page, name, to, on).map((x) => (x.unseen ? x : { ...x, pins: [...x.pins || [], pin] })); }
    if (part.c) return this.toClass(sheet, el, part.c, to, name, names, on);
    const g = part.f, s = g && this.sheetOf(this.r.owners.get(g).mod.path), f = s?.fns.find((x) => x.id && s.fact(x) === g);
    if (!f || on.includes(`${s.path} ${f.id} ${name}`)) return [];
    const p = g.params[0], seen = [...on, `${s.path} ${f.id} ${name}`];
    const out = p ? this.partsOf(p.n, [name, ...names]).flatMap(([n, rest]) => this.named(s, n, f.id, seen, rest)) : [];
    const pin = { sheet: s, fn: f.id, back: { sheet, fn: el.fn, at: el.at, by: 'shown', el } };
    return (out.length ? out : [{ unseen: `nobody is seen who calls ${name} of <${el.tag}>`, path: sheet.path, line: to.line, col: to.col }]).map((x) => {
      if (x.unseen) return x;
      const y = { ...x, pins: [...x.pins || [], pin] };
      // an element that takes all its part is given: whoever gives it says where that is listened for, and what is on it
      if (x.spread && x.start) Object.assign(y, { spread: to.spread, around: [...x.around, { sheet, el }], start: { ...x.start, line: to.line, col: to.col, path: sheet.path, on: { ...x.start.on, attrs: { ...x.start.on.attrs, ...el.attrs }, ...(el.text ? { text: el.text } : {}) } } });
      return y;
    });
  }
  /** The same for a part that is a class: what it is given is `this.props` in its methods. */
  toClass(sheet, el, c, to, name, names, on) {
    const s = this.sheetOf(this.r.owners.get(c).mod.path), key = `${s?.path} ${c.name} ${name}`;
    if (!s || on.includes(key)) return [];
    const out = this.named(s, 'this.props', c, [...on, key], [name, ...names]), pin = { sheet: s, cls: c, back: { sheet, fn: el.fn, at: el.at, by: 'shown', el } };
    return out.length ? out.map((x) => (x.unseen ? x : { ...x, pins: [...x.pins || [], pin] })) : [{ unseen: `nobody is seen who calls ${name} of <${el.tag}>`, path: sheet.path, line: to.line, col: to.col }];
  }
  /** The library an element is of: what it is there, or null. */
  libraryOf(sheet, el) { const [head, ...rest] = el.tag.split('.'); return this.ends(sheet, el.fn ?? 0, rest.reduce((o, n) => ({ k: 'attr', o, n }), (el.head ||= { k: 'name', n: head }))).find((x) => x.k === 'outside' && x.from !== null) || null; }
  /** What is given to every part of the page below, and by what it is taken there; null when this element gives nothing so. */
  below(sheet, el, name, names, on) {
    const x = name === 'value' && /^[A-Z]/.test(el.tag) ? this.libraryOf(sheet, el) : null, made = x?.path.find((p) => p.call), takes = made ? Object.entries(CONTEXTS[x.from] || {}).filter(([, make]) => make === x.name).map(([n]) => n) : [];
    if (!takes.length) return null;
    const s = this.sheetOf(made.frame.env.mod.path), w = s?.writes.find((z) => z.op === 'is' && !z.fn && z.value?.line === made.call.line);
    return (w ? this.aliases(s, w.names[0].name, 0) : []).flatMap((a) => a.sheet.calls.filter((c) => takes.includes(c.name) && c.args[0]?.code === a.name && !on.includes(`${a.sheet.path} ${c.at}`)).flatMap((c) => this.result(a.sheet, c, names, [...on, `${a.sheet.path} ${c.at}`])));
  }
  /** A page file that is given something: a name it takes, or an event it sends itself. */
  toPage(path, name, to, on) {
    const s = this.sheetOf(path), out = [], key = `${path} ${name}`;
    if (!s || on.includes(key)) return [];
    const plain = name.replace(/^on([A-Z])/, (_, c) => c.toLowerCase()), words = new Set([name, plain, plain.replace(/-([a-z])/g, (_, c) => c.toUpperCase()), plain.replace(/([A-Z])/g, (c) => `-${c.toLowerCase()}`)]);
    for (const c of s.calls) if (this.sends(s, c) && words.has(c.args[0]?.code.replace(/^['"`]|['"`]$/g, ''))) out.push({ sheet: s, fn: c.fn, at: c.at, call: c, by: 'emit' });
    for (const el of s.els) if (el.given?.includes(plain)) out.push(this.event(s, { event: plain, on: { tag: el.tag, attrs: el.attrs, path, line: el.line, col: el.col }, fn: el.fn, at: el.at, line: el.line, col: el.col, el }));
    out.push(...this.named(s, name, 0, [...on, key]), ...this.named(s, 'props', 0, [...on, key], [name]));
    // Vue: an event a part does not say it sends is one of its outermost element
    if (!out.length && path.endsWith('.vue') && s.els[0]) out.push(...this.element(s, { in: 'on', el: 0, name: plain, line: s.els[0].line, col: s.els[0].col, names: [] }, [], [...on, key]));
    return out.length ? out : [{ unseen: `nobody is seen who sends ${name} in ${path.split('/').pop()}`, path, line: 1, col: 1 }];
  }

  /** Does this call tell whoever shows this part of the page something? By what is called, whatever it goes by here. */
  sends(sheet, call) {
    const vue = sheet.path.endsWith('.vue');
    return this.ends(sheet, call.fn, call.e?.f).some((x) => {
      if (x.k === 'outside') return !!SENDS[x.from ?? 'language']?.includes(nameOf(x));
      // Vue: `setup(props, { emit })`
      return vue && x.k === 'param' && x.i === 1 && x.path.at(-1) === 'emit' && x.fn.name === 'setup';
    }) || (vue && call.e?.f?.k === 'attr' && call.e.f.n === '$emit' && call.e.f.o?.k === 'this');
  }

  /** What somebody types into an element that writes to a name by itself. */
  typed({ sheet, el }) { return this.event(sheet, { event: 'input', on: { tag: el.tag, attrs: el.attrs, path: sheet.path, line: el.line, col: el.col }, fn: el.fn, at: el.at, line: el.line, col: el.col, el }); }

  /** What a file gives out by default, where a framework shows it by the place and the name of the file, or another file hands it on to such a place. */
  byFile(path, on = new Set()) {
    if (on.has(path)) return [];
    on.add(path);
    const home = (this.r.homes || []).filter((h) => h.dir === '.' || path.startsWith(`${h.dir}/`)).sort((a, b) => b.dir.length - a.dir.length)[0], m = this.r.file(path);
    if (home && Object.entries(FILES).some(([name, at]) => home.needs.has(name) && at.test(path))) return [{ start: { event: 'load', on: null, path, line: 1, col: 1 }, sheet: this.sheetOf(path), fn: -1, at: 0 }];
    return this.takers(path).flatMap((p) => {
      const t = this.r.file(p), s = t && this.sheetOf(p);
      // fetched when it is needed, by whoever shows it then
      if (s?.calls.some((c) => c.e?.from && this.r.langs[t.lang].module(this.r, { from: c.e.from, name: '*' }, t).includes(m))) return [{ start: { event: 'load', on: null, path, line: 1, col: 1 }, sheet: this.sheetOf(path), fn: -1, at: 0 }];
      const given = t?.exports.get('default'), i = given && t.imports.find((x) => x.as === given && x.name === 'default'); return i && this.r.langs[t.lang].module(this.r, i, t).includes(m) ? this.byFile(p, on) : []; });
  }
  /** The top of a file runs when it is taken in; that of a page file whenever that part of the page is put up. */
  loaded(sheet) {
    const load = { start: { event: 'load', on: null, path: sheet.path, line: 1, col: 1 }, sheet, fn: -1, at: 0 };
    if (!sheet.made) return [load];
    const out = [];
    for (const p of this.takers(sheet.path)) {
      const s = this.sheetOf(p);
      for (const el of s?.els || []) if (el.at !== undefined && this.partOf(s, el)?.page === sheet.path) out.push({ sheet: s, fn: el.fn, at: el.at, by: 'shown', el });
    }
    return out.length ? out : [load];
  }
}

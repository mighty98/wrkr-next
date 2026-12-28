// The ways through a product: what somebody can start, a button, a field, a page, an address, something that runs by itself,
// and everything that runs from there. A way read forward is the way `reaches` reads backward: each function is asked once
// who makes it run, and the answers are turned round. So nothing here knows of its own what an event is, or who calls whom.
//
//   ways.list = [{ id, kind, on, says, path, line, col, endLine, row, parts, code }]
//     kind   'act' (an element), 'link' (one that only leads elsewhere: `to` says where), 'key' (the window or the document listens; one for each key that is asked for), 'page', 'address', 'job',
//            'command' (typed into a terminal)
//     says   the words on it: what is written there, its title or label, as in the code
//     row    the entry of a list that is written out, for an element that is shown once for each: { path, line, fields }
//     parts  the elements that belong to it: the fields of a form
//     code   the functions it runs, the nearest first: [{ path, name, line, endLine, far }]
//     reads  what those read that is written at the top of a file, a list of models, a price: [{ path, name, line, endLine }]
//     pages  the pages it stands on: ids of ways; `heads` the headings beside it there
//     asks   the addresses of the project it sends a request to: ids of ways; what runs there is not in `code`
//   ways.unread = [{ path, why }], files that were not followed
//   ways.touched(lines) = the ways that run, show or read something on these lines: Map path -> Set of line numbers
import { isTest } from '../kinds.mjs';
import { languageOf } from '../load.mjs';
import { openProject, oursOf, readMany, treeOf } from '../project.mjs';
import { openReaches } from '../reaches/index.mjs';
import { placeOf } from '../reaches/names.mjs';
import { elementsOf, pagesOf } from './pages.mjs';
import { fits, piecesOf } from '../ports/address.mjs';
import { COMMANDS, COMMAND_FILES, JOBS, LINKS, PUT_IN, SCREENS } from './tables.mjs';

/** What somebody can act on by itself, as the HTML standard has it. */
const ACTS = new Set(['a', 'button', 'input', 'select', 'textarea', 'form', 'summary', 'area']);
const acts = (tag, attrs) => (ACTS.has(tag) && !(tag === 'input' && attrs.type === 'hidden') && !((tag === 'a' || tag === 'area') && attrs.href === undefined)) || attrs.contenteditable !== undefined;
/** What says what a part of a page is about. */
const HEADS = new Set(['h1', 'h2', 'h3', 'legend', 'title']);
/** The events by which a value is put in, one field of a form being asked. */
const PUTS = new Set(['input', 'change', 'keyup', 'keydown', 'keypress', 'focus', 'blur', 'paste', 'beforeinput', 'invalid', 'compositionend']);
/** The address a framework gives a file by its place: `pages/orders/[id].tsx` is /orders/[id]. A frame around several pages has none. */
function addressOfFile(path) {
  const at = /(?:^|\/)(?:pages|routes|app)\/(.*)$/.exec(path)?.[1].replace(/\.\w+$/, '');
  if (at === undefined || /(^|\/)(_app|_document|\+?layout|template)$/.test(at)) return null;
  return `/${at.split('/').filter((p) => p && !/^\(.*\)$/.test(p) && !/^(index|\+?page)$/.test(p)).join('/')}`;
}
/** What says where an element of a library leads. */
const LINK_TO = ['to', 'href'];
/** Libraries that hold a page together and put nothing of their own into an element. */
const RUNS_ALL = /^(react|react-dom|react-dom\/client|vue|svelte|solid-js|solid-js\/web|preact|preact\/hooks)$/;
const HOPS = 4000;
const LONGEST = 5000;   // letters in a line

/** @param pages [{ path, text }] the pages a server fills in; @param links as openReaches takes them */
export async function openWays(graph, { pages = [], links = null } = {}) {
  // every file is looked at: their texts are read in one go, and let go of afterwards
  const { texts } = graph, all = texts(graph.paths());
  graph.texts = (paths) => new Map(paths.filter((p) => all.has(p)).map((p) => [p, all.get(p)]));
  try { const { list, touched, unread } = new Everything(graph, await openReaches(graph, links), pages).read(); return { list, touched, unread }; } finally { graph.texts = texts; }
}

/** The same of a version of a project. */
export async function waysOf(root, ref, options = {}) {
  const graph = options.graph || await openProject(root, ref), ours = oursOf(root, ref), rest = treeOf(root, ref).map((f) => f.path).filter((p) => !languageOf(p) && !ours.not(p) && !isTest(p));
  return openWays(graph, { ...options, pages: pagesOf(readMany(root, ref, rest), (paths) => readMany(root, ref, paths), graph.paths()) });
}

class Everything {
  constructor(graph, reach, pages) { Object.assign(this, { graph, reach, ways: reach.ways, r: graph.resolver, pages, found: new Map(), shows: new Map(), loads: new Map() }); }

  read() {
    this.sheets = this.graph.paths().filter((p) => this.r.file(p)?.lang === 'ecma' && !isTest(p)).map((p) => this.ways.sheetOf(p)).filter(Boolean);
    // (one line with a whole library on it: following it takes minutes, and nobody of the project wrote it so)
    this.unread = this.sheets.filter((s) => s.rows.some((l) => l.length > LONGEST)).map((s) => ({ path: s.path, why: `it has a line of more than ${LONGEST.toLocaleString('en')} letters` }));
    this.sheets = this.sheets.filter((s) => !this.unread.some((u) => u.path === s.path));
    this.served = this.pages.map((p) => ({ ...p, els: elementsOf(p.text) })).filter((p) => p.els.length);
    this.addresses();
    for (const s of this.sheets) for (const f of s.fns) this.back(s, f);
    for (const s of this.sheets) this.standing(s);
    this.screens();
    this.names();
    for (const p of this.served) this.page(p);
    this.commands();
    this.opened();
    this.filled();
    this.leads();
    for (const w of [...this.found.values()]) if (w.split) this.found.delete(w.key);
    this.across();
    this.forms();
    this.around();
    this.stands();
    this.list = [...this.found.values()].map((w) => this.out(w)).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line || (a.row?.line || 0) - (b.row?.line || 0)));
    const list = this.list, by = new Map(list.map((w) => [w.id, w]));
    /** What runs, or is read, at the top of a file belongs to whoever reads it. */
    this.touched = (lines) => {
      const hit = new Set(), at = (p, a, b) => { const l = lines.get(p); return !!l && [...l].some((n) => a <= n && n <= b); }, read = new Map();
      for (const [path, set] of lines) for (const n of set) for (const r of this.sheets.some((s) => s.path === path) ? this.reach.readers(path, n) : []) read.set(`${r.path} ${r.line} ${r.name}`, r);
      // the top of a page file, and what it shows, runs whenever that part of the page is put up
      const tops = new Set(this.sheets.filter((s) => s.made && lines.has(s.path) && [...lines.get(s.path)].some((n) => !s.fns.some((f) => f.id && f.line <= n && n <= f.endLine))).map((s) => s.path));
      const mine = (w) => at(w.path, w.line, w.endLine) || (w.row && at(w.row.path, w.row.line, w.row.endLine)) || w.parts.some((p) => at(p.path, p.line, p.line)) || w.code.some((c) => (c.top ? tops.has(c.path) : at(c.path, c.line, c.endLine))) || [...read.values()].some((r) => w.code.some((c) => c.path === r.path && c.line <= r.line && r.line <= c.endLine && (!c.top || !r.name)));
      for (const w of list) if (mine(w)) hit.add(w.id);
      // a way goes on at the address it asks
      for (const w of list) if (w.asks.some((id) => hit.has(id) && by.get(id)?.kind === 'address')) hit.add(w.id);
      return list.filter((w) => hit.has(w.id));
    };
    return this;
  }

  // ---- what a function is run by
  back(sheet, f) {
    const seen = new Set(), me = `${sheet.path} ${f.id}`;
    let now = [{ sheet, fn: f.id, pins: [], how: null }], left = HOPS;
    const put = (w, far) => { const had = w.code.get(me); if (!had || had[2] > far) w.code.set(me, [sheet, f, far]); };
    for (let far = 0; now.length && left > 0; far++) {
      const next = [];
      for (const h of now) {
        const own = this.handlers.get(`${h.sheet.path}:${h.sheet.fns[h.fn].line}`);
        if (own && h.fn) { for (const w of own) put(w, far); continue; }
        for (const x of this.reach.runs(h)) {
        if (x.unseen || --left < 0) continue;
        if (x.start) { for (const w of this.begun(x, h)) put(w, far); continue; }
        // a part of the page is put up: that belongs to the page, not to what somebody does there
        if (x.by === 'shown') { this.shown(x, h.sheet, h.sheet.fns[h.fn]); if (h.fn !== f.id || h.sheet !== sheet) this.shown(h, sheet, f); continue; }
        const key = `${x.sheet.path} ${x.fn} ${x.at} ${(x.pins || []).map((p) => `${p.sheet.path} ${p.fn ?? p.cls?.name} ${p.back?.at}`).join('|')}`;
        if (!seen.has(key)) { seen.add(key); next.push({ sheet: x.sheet, fn: x.fn, pins: x.pins || [], at: x.at }); }
        }
      }
      now = next;
    }
  }
  shown(x, sheet, f) { const k = `${x.sheet.path} ${x.fn}`; if (!this.shows.has(k)) this.shows.set(k, new Map()); this.shows.get(k).set(`${sheet.path} ${f.id}`, [sheet, f]); }

  /**
   * What is started there. A part of the page that has no words of its own, or that is shown at several places, only hands on
   * what it was given: then it is the element that gave it.
   */
  begun(x, h) {
    const { start } = x;
    if (start.event === 'load') return [this.load(start.path)];
    return this.begins(x, h).flatMap((w) => (/^key/.test(start.event) ? this.byKey(w, x, h) : [w]));
  }
  begins(x, h) {
    const { start } = x;
    const meant = x.el || !start.on?.looked ? [] : this.lookedFor(start.on.looked);
    if (meant.length) return meant.map(([path, el]) => this.there(path, el, start));
    if (!x.el) return [this.put(`${start.path}:${start.line}:${start.col} ${start.event}`, { kind: start.on?.code && /^(window|document|globalThis|self|body)$/.test(start.on.code) ? 'key' : 'act', on: { code: start.on?.code ?? null, tag: null, attrs: start.on?.attrs || {} }, says: '', path: start.path, line: start.line, col: start.col, sheet: x.sheet, fn: x.fn, at: x.at }, start)];
    let { sheet, el } = x;
    for (const pins = [...x.pins || [], ...h.pins]; ;) { const i = pins.findIndex((p) => p.back?.el && p.sheet === sheet && this.within(sheet, el.fn, p.fn)); if (i < 0) break; if ((el.says || el.attrs['aria-label'] || el.attrs.title) && this.places(sheet, pins[i].fn) < 2) break; el.lent = true; [{ back: { sheet, el } }] = pins.splice(i, 1); }
    return this.element(sheet, el, start);
  }
  /** One thing for each key a listener asks for: `if (event.key === 'Escape') close()`. What comes from no such place is of all of them. */
  byKey(w, x, h) {
    const { sheet, fn } = h, all = [];
    for (const g of sheet.guards) if (g.fn === fn && g.is) for (const k of this.keysOf(g.test, { sheet, fn, via: null })) all.push([k, g]);
    if (!all.length) return [w];
    const mine = h.at === undefined ? all : all.filter(([, g]) => g.from <= h.at && h.at < g.to);
    return (mine.length ? mine : all).map(([k, g]) => { const got = this.put(`${w.key} ${k}`, { ...w, says: w.says || '', on: { ...w.on, key: k }, path: sheet.path, line: g.test.line, col: g.test.col, end: Math.floor(g.to / 1e6) + 1, el: null, split: false, partOf: w.key }, x.start); w.split = true; return got; });
  }
  /** The texts a test compares the key with. */
  keysOf(v, cx, deep = 0) {
    if (!v?.of || deep > 4) return [];
    if (v.op === '||') return v.of.flatMap((y) => this.keysOf(y, cx, deep + 1));
    if (v.op === '&&') return v.of.map((y) => this.keysOf(y, cx, deep + 1)).find((l) => l.length) || [];
    if (!/^={2,3}$/.test(v.op)) return [];
    const said = v.of.find((y) => y.e?.k === 'lit' && typeof y.e.v === 'string'), other = v.of.find((y) => y !== said);
    return said && other && this.reach.origins.from(other, cx).some((o) => o.kind === 'key') ? [said.e.v] : [];
  }
  places(sheet, fn) { return fn === undefined ? 0 : new Set(this.ways.runs(sheet, fn).filter((x) => x.by === 'shown' && x.el).map((x) => `${x.sheet.path} ${x.at}`)).size; }
  within(sheet, fn, f) { if (f === undefined) return false; for (let g = sheet.fns[fn]; g; g = sheet.fns[g.up]) if (g.id === f) return true; return false; }
  load(path) { if (!this.loads.has(path)) this.loads.set(path, { kind: 'page', key: `page ${path}`, path, line: 1, col: 1, on: null, says: '', code: new Map(), events: new Set(['load']) }); return this.loads.get(path); }

  put(key, w, start) {
    if (!this.found.has(key)) this.found.set(key, { ...w, key, code: new Map(), events: new Set(), keys: new Set(), parts: [] });
    const got = this.found.get(key);
    if (start) { got.events.add(start.event); for (const k of start.keys || []) got.keys.add(k); }
    return got;
  }
  /** An element, once for each entry of a list that is written out when it is shown for each. What a part of the page has for its entry is one thing with it. */
  element(sheet, el, start) {
    const base = this.base(sheet, el), key = `${sheet.path}:${el.line}:${el.col}`, { rows, by } = this.rowsOf(sheet, el);
    if (!rows.length) return [this.put(key, base, start)];
    return rows.map((row) => { const w = this.put(`${by ? `${by.sheet.path}:${by.el.line}:${by.el.col}` : key} ${row.path}:${row.line}:${row.col}`, by ? { ...base, ...this.base(by.sheet, by.el), row } : { ...base, row }, start); if (by && !w.parts.some((p) => p.key === key)) w.parts.push({ ...base, key }); return w; });
  }
  base(sheet, el) { return { kind: 'act', on: { tag: el.tag, attrs: el.attrs }, says: el.says, path: el.path || sheet.path, line: el.line, col: el.col, sheet, el, fn: el.fn, at: el.at }; }
  /** The entries an element is shown for, `by` the element whose part of the page it is in, when that one is shown for each. */
  rowsOf(sheet, el, deep = 0) {
    if (el.rows) return el.rows;
    el.rows = { rows: [], by: null };
    const own = el.col ? this.fixed(this.reach.rows(sheet.path, el.line, el.col).at(-1)) : [];
    if (own.length || deep > 6) return (el.rows = { rows: own, by: null });
    // shown for each by whoever shows the part it is in: it is then one thing with the other controls there
    const seen = new Map(), up = [[sheet, el.fn]], been = new Set();
    let by = null;
    for (const [s, fn] of up) {
      if (been.has(`${s.path} ${fn}`) || been.size > 40) continue;
      been.add(`${s.path} ${fn}`);
      for (const x of this.ways.runs(s, fn)) if (x.by === 'shown' && x.el) { const got = this.rowsOf(x.sheet, x.el, deep + 1); if (got.rows.length) by ||= got.by || { sheet: x.sheet, el: x.el }; for (const r of got.rows) seen.set(`${r.path}:${r.line}:${r.col}`, r); } else if (!x.start && !x.unseen && x.sheet && x.by !== 'effect') up.push([x.sheet, x.fn]);
    }
    return (el.rows = { rows: [...seen.values()], by });
  }
  /** The entries of a list that nobody can add to while the program runs. Of any other list one entry is as good as the next. */
  fixed(list) { return list && (list.open || '').split('; ').every((why) => !why || / leaves some out$/.test(why)) && list.rows.every((r) => this.written(r)) ? list.rows : []; }
  written({ path, line, col }) {
    const s = this.ways.sheetOf(path), known = (this.puts ||= new Map());
    for (let f = s?.fnAt(s.posAt(line, col)); f?.id; f = s.fns[f.up]) { const k = `${path} ${f.id}`; if (!known.has(k)) known.set(k, this.ways.runs(s, f.id).some((x) => x.start && x.start.event !== 'load')); if (known.get(k) || /^[a-z]/.test(f.name || 'x')) return false; }
    return !!s;
  }

  /** What stands there to be acted on, also when nobody is seen who listens: links, fields, buttons of a form. */
  standing(sheet) {
    const bound = new Set(sheet.writes.filter((w) => w.op === 'bind' && PUT_IN.has(w.reads)).map((w) => w.el));
    const given = new Set([...sheet.fns.map((f) => f.given), ...sheet.gives.map((g) => g.to)].filter((to) => to && (to.in === 'on' || (to.in === 'is' && /^on[A-Z]/.test(to.name)))).map((to) => to.el));
    const held = this.held(sheet);
    sheet.els.forEach((el, i) => { if (el.at === undefined || el.line === undefined || el.lent) return; if (acts(el.tag, { ...el.attrs, ...Object.fromEntries(Object.keys(el.is).map((k) => [k, ''])) }) || (bound.has(i) && /^[a-z][\w-]*$/.test(el.tag) && !this.ways.partOf(sheet, el)) || (given.has(i) && !this.ways.partOf(sheet, el)) || held.has(i) || this.link(sheet, el)) { const l = this.element(sheet, el, null); if (held.has(i)) for (const w of l) w.on = { ...w.on, library: held.get(i) }; } });
  }

  link(sheet, el) { const names = /^[A-Z]/.test(el.tag) && !this.ways.partOf(sheet, el) ? LINKS[this.ways.libraryOf(sheet, el)?.from] : null; return !!names?.includes(el.tag.split('.').pop()); }
  /** Elements that a library gets to put something of its own into, an editor or a map: Map number -> library. */
  held(sheet) {
    const out = new Map(), by = new Map();
    sheet.els.forEach((el, i) => { const ref = el.attrs.ref ?? el.is.ref?.code; if (ref) by.set(ref, i); if (el.attrs.id) by.set(`#${el.attrs.id}`, i); });
    for (const w of sheet.writes) if (w.op === 'bind' && w.reads === 'this') by.set(w.to.code, w.el);
    if (by.size) for (const c of sheet.calls) for (const a of c.args) {
      const name = a?.e?.k === 'lit' ? a.e.v : a?.code?.replace(/\.(value|current)!?$/, ''), i = by.get(name);
      const x = i === undefined || !/^[a-z]/.test(sheet.els[i].tag) ? null : this.ways.ends(sheet, c.fn, c.e?.f).find((y) => y.k === 'outside' && y.from && !RUNS_ALL.test(y.from));
      if (x) out.set(i, x.from);
    }
    return out;
  }

  // ---- pages and addresses
  /** What a library shows for an address: elements that say one, and tables of them. */
  screens() {
    for (const s of this.sheets) {
      for (const el of s.els) {
        const how = el.at === undefined ? null : this.tableOf(s, el.fn, el);
        if (how?.map) { this.map(el.is[how.map], { sheet: s, fn: el.fn, via: null }); continue; }
        const path = how && (el.attrs[how.path] ?? el.is[how.path]?.code);
        if (how && (path !== undefined || how.shows.some((n) => el.is[n]))) this.put(`screen ${s.path}:${el.line}:${el.col}`, { kind: 'page', on: { address: path ?? '' }, says: '', path: s.path, line: el.line, col: el.col, sheet: s, el, fn: el.fn, at: el.at });
      }
      for (const c of s.calls) for (const x of c.e?.f ? this.ways.ends(s, c.fn, c.e.f) : []) {
        const how = x.k === 'outside' && SCREENS[x.from]?.calls?.[x.name];
        if (how && c.args[how.at ?? 0]) this.table(how, how.in ? c.args[how.at ?? 0].fields?.[how.in] : c.args[how.at ?? 0], { sheet: s, fn: c.fn, via: null }, '');
      }
    }
    // a file a framework shows by its place: what is loaded and shown there
    for (const [path, w] of this.loads) if (this.ways.byFile(path).some((x) => x.start.path === path) && this.ways.takers(path).length === 0) this.found.set(w.key, { ...w, on: { address: addressOfFile(path) }, keys: new Set(), parts: [], sheet: this.ways.sheetOf(path), end: this.ways.sheetOf(path).rows.length, roots: this.byDefault(path) });
  }
  /** What runs because a page is opened: the parts it shows, those they show, and what each does when it is there. */
  opened() {
    const all = [...this.found.values()].filter((w) => w.kind === 'page' && w.sheet), others = new Set();
    const partsAt = (w) => (w.shows ? w.shows.flatMap((v) => this.ways.unwrapped(this.ways.ends(w.sheet, w.fn ?? 0, v.e))).flatMap((x) => (x.k === 'module' ? [[this.ways.sheetOf(x.m.path), 0]] : x.k === 'function' ? this.fnOf(x.f) : [])) : w.el ? w.sheet.els.filter((e) => e !== w.el && e.at !== undefined && w.el.span[0] <= e.span[0] && e.span[1] <= w.el.span[1] && !all.some((o) => o !== w && o.el && o.sheet === w.sheet && w.el.span[0] <= o.el.span[0] && o.el.span[1] <= w.el.span[1] && o.el.span[0] <= e.span[0] && e.span[1] <= o.el.span[1])).flatMap((e) => this.partAt(w.sheet, e)) : [[w.sheet, 0]]).filter(([s]) => s);
    for (const w of all) { w.roots ||= partsAt(w); for (const [s, f] of w.roots) others.add(`${s.path} ${f}`); }
    // what is there on every page: from the files nobody takes in
    const loaded = this.scripts();
    for (const s of this.sheets) if (!this.found.has(`page ${s.path}`) && !this.ways.takers(s.path).length && (loaded.size ? loaded.has(s.path) : this.shows.has(`${s.path} 0`))) { const shell = loaded.get(s.path); if (shell) { shell.sheet = s; shell.roots = [[s, 0], ...this.mounted(s)]; all.push(shell); continue; } all.push(this.put(`page ${s.path}`, { kind: 'page', on: { address: null }, says: '', path: s.path, line: 1, col: 1, end: s.rows.length, sheet: s, roots: [[s, 0], ...this.mounted(s)] })); }
    for (const w of all) {
      const now = w.roots.map(([s, f]) => [s, s.fns[f]]), mine = new Set(w.roots.map(([s, f]) => `${s.path} ${f}`));
      let far = 0;
      for (const [s, f] of now) { w.code.set(`${s.path} ${f.id}`, [s, f, far++]); for (const [k, x] of this.shows.get(`${s.path} ${f.id}`) || []) if (!w.code.has(k) && !mine.has(k) && !others.has(k)) { mine.add(k); now.push(x); } }
    }
  }
  /** Page files that a script puts up itself: `new App({ target })`, `mount(App)`, `createApp(App)`. */
  mounted(s) { return s.calls.flatMap((c) => [c.made ? c.e?.f : null, c.args[0]?.e].filter(Boolean).flatMap((e) => this.ways.ends(s, c.fn, e)).filter((x) => x.k === 'module' && /\.(vue|svelte)$/.test(x.m.path)).map((x) => [this.ways.sheetOf(x.m.path), 0])).filter(([t]) => t); }
  /** The files of the project that its pages take in as they are. */
  scripts() {
    const out = new Map(), all = this.sheets.map((s) => s.path);
    for (const p of this.served) for (const el of p.els) if (el.tag === 'script' && el.attrs.src) { const name = el.attrs.src.replace(/^[./]+|[?#].*$/g, ''); for (const x of all) if (x === name || x.endsWith(`/${name}`)) out.set(x, this.found.get(`page ${p.path}`)); }
    return out;
  }
  /** What a file gives out by default. */
  byDefault(path) { const s = this.ways.sheetOf(path), l = s.fns.filter((f) => f.id && this.ways.runs(s, f.id).some((x) => x.start?.event === 'load')); return l.length ? l.map((f) => [s, f.id]) : [[s, 0]]; }
  fnOf(fact) { const m = this.r.owners.get(fact)?.mod, s = m && this.ways.sheetOf(m.path), f = s?.fns.find((x) => x.id && s.fact(x) === fact); return f ? [[s, f.id]] : []; }
  partAt(sheet, el) { const p = /^[a-z]/.test(el.tag) ? null : this.ways.partOf(sheet, el); return !p ? [] : p.page ? [[this.ways.sheetOf(p.page), 0]] : p.f ? this.fnOf(p.f) : []; }
  /** What has other things in it that somebody can start is called by its own words, not by theirs, and ends where they begin. */
  around() {
    const byPath = new Map();
    for (const w of this.found.values()) if (w.el?.span) byPath.set(w.path, [...byPath.get(w.path) || [], w]);
    for (const l of byPath.values()) for (const w of l) if (w.on.tag !== 'form') { const first = Math.min(...l.filter((x) => x !== w && w.el.span[0] < x.el.span[0] && x.el.span[1] <= w.el.span[1]).map((x) => x.el.span[0])); if (first < Infinity) { w.says = w.el.text || ''; w.ends = Math.max(w.line, Math.floor(first / 1e6) - 1); } }
  }
  /** On which pages each thing stands, and under which headings. */
  stands() {
    const pages = [...this.found.values()].filter((w) => w.kind === 'page'), heads = new Map();
    for (const { path, els } of this.served) heads.set(path, els.filter((e) => HEADS.has(e.tag) && e.says).map((e) => [e.line, e.says]));
    for (const s of this.sheets) heads.set(s.path, s.els.filter((e) => HEADS.has(e.tag) && e.says && e.line).map((e) => [e.line, e.says]));
    const has = new Map();
    for (const p of pages) for (const k of p.code?.keys() || []) has.set(k, [...has.get(k) || [], p]);
    for (const w of this.found.values()) {
      if (w.kind === 'page' || w.kind === 'address' || w.kind === 'command') continue;
      const l = w.served ? pages.filter((p) => p.path === w.path) : [];
      // the innermost function that a page puts up
      for (let f = w.sheet?.fns[Math.max(w.fn ?? 0, 0)]; f && !l.length; f = w.sheet.fns[f.up]) l.push(...has.get(`${w.sheet.path} ${f.id}`) || []);
      // with one page there is nowhere else
      w.pages = [...new Set(l.length || pages.length > 1 ? l : pages)].map((p) => p.key);
      w.heads = (heads.get(w.path) || []).filter(([line]) => line <= w.line).slice(-3).map(([, says]) => says);
    }
    for (const p of pages) p.heads = (heads.get(p.path) || []).slice(0, 3).map(([, says]) => says);
  }

  // ---- pages a server fills in, and what they lead to
  /** What an address is called in the project: by its handler, or by a name it is given where it is told. */
  names() {
    this.called = new Map();
    const put = (n, w) => { if (n) this.called.set(n, [...this.called.get(n) || [], w]); }, rows = new Map();
    for (const w of [...this.found.values()]) if (w.kind === 'address') {
      put(w.handler?.name?.split('.').pop(), w);
      if (!rows.has(w.path)) rows.set(w.path, (this.graph.texts([w.path]).get(w.path) || '').split('\n'));
      for (const [, , n] of (rows.get(w.path)[w.line - 1] || '').matchAll(/\b(name|as|endpoint)\b["']?\s*(?:=>|[=:(])\s*["']([\w.:-]+)["']/g)) put(n, w);
    }
  }
  /** Which addresses of the project a link or a form in a page leads to: by its path, or by the name in the mark that writes it. */
  addressOf(to) {
    const mark = /\{[%{]|<[%?]/.test(to), all = [...this.found.values()].filter((w) => w.kind === 'address');
    if (!mark) { const path = to.replace(/[?#].*$/, ''); return path.startsWith('/') ? all.filter((w) => fits(path.split('/').filter(Boolean).map((p) => [p]), piecesOf(w.on.address.replace(/^\S+ /, ''))) === 'same') : []; }
    for (const [, n] of to.matchAll(/["']([\w.:-]+)["']/g)) { const l = this.called.get(n) || this.called.get(n.split(/[:.]/).pop()); if (l) return l; }
    return all.filter((w) => { const p = to.replace(/[?#].*$/, '').split('/').filter(Boolean).map((x) => (/\{[%{]|<[%?]/.test(x) ? [null] : [x])), r = piecesOf(w.on.address.replace(/^\S+ /, '')); return to.startsWith('/') && p.length === r.length && r.some((x) => x !== null) && r.every((x, i) => p[i][0] === x || (x === null && p[i][0] === null)); });
  }
  leads() {
    for (const w of [...this.found.values()]) {
      if (!w.el && !w.page) continue;
      const { attrs = {}, tag } = w.on || {}, to = tag === 'form' ? attrs.action : attrs.href ?? w.el?.is?.href?.code ?? (w.on.tag && LINK_TO.map((n) => attrs[n] ?? w.el?.is?.[n]?.code).find(Boolean));
      if (!w.events.size && !w.code.size && (to === '#' || to === '') && tag !== 'form') { this.found.delete(w.key); continue; }   // it leads nowhere
      if (w.kind === 'act' && !w.events.size && to !== undefined && tag !== 'form' && tag !== 'button' && tag !== 'input') { w.kind = 'link'; w.to = to; }
      const asks = to !== undefined && w.served ? this.addressOf(to) : tag === 'form' && w.served ? this.pageAt.get(w.path) || [] : [];
      w.leads = new Set(asks.filter((a) => tag !== 'form' || !/^(GET|HEAD) /.test(a.on.address) || !/post/i.test(attrs.method || '')).map((a) => a.key));
    }
  }
  /** Which address fills in a page: its handler names the file. */
  filled() {
    this.pageAt = new Map();
    const pages = [...this.found.values()].filter((w) => w.kind === 'page' && w.served), texts = new Map(), ends = new Map();
    for (const w of pages) { const l = w.path.split('/'); l.forEach((_, i) => { const s = l.slice(i).join('/'); for (const n of [s, s.replace(/(\.\w+)+$/, '')]) ends.set(n, [...ends.get(n) || [], w]); }); }
    for (const a of pages.length ? this.found.values() : []) if (a.kind === 'address') for (const [s, f] of a.code.values()) {
      if (!texts.has(s.path)) texts.set(s.path, (this.graph.texts([s.path]).get(s.path) || '').split('\n'));
      for (const row of texts.get(s.path).slice(f.line - 1, f.endLine)) for (const [, n] of row.matchAll(/["'`]([\w@~./-]+)["'`]/g)) for (const w of ends.get(n.replace(/^\.\//, '')) || []) {
        if (!w.shownBy) w.shownBy = new Set();
        w.shownBy.add(a.key); this.pageAt.set(w.path, [...new Set([...this.pageAt.get(w.path) || [], a])]);
      }
    }
  }
  tableOf(sheet, fn, el) { if (!/^[A-Z]|\./.test(el.tag)) return null; const x = this.ways.libraryOf(sheet, el); return (x && SCREENS[x.from]?.parts?.[el.tag.split('.').pop()]) || null; }
  /** `{ '/': Home, '/chat/:id': Chat }` */
  map(v, cx) { for (const o of v ? this.reach.origins.from(v, cx, []) : []) for (const [address, x] of Object.entries(o.row?.fields || {})) if (x) this.put(`screen ${x.path}:${x.line}:${x.col}`, { kind: 'page', on: { address }, says: '', path: x.path, line: x.line, col: x.col, sheet: this.ways.sheetOf(x.path), shows: [x.op === 'call' && x.name === 'wrap' ? x.of.find((y) => y.fields)?.fields.component ?? x : x] }); }
  table(how, list, cx, above, deep = 0) {
    if (!list || deep > 8) return;
    for (const o of this.reach.origins.from(list, cx, ['[]'])) {
      const f = o.row?.fields;
      if (!f) continue;
      const said = f[how.path], here = said?.e?.k === 'lit' ? String(said.e.v) : said?.code ?? '', address = here.startsWith('/') || !above ? here : `${above.replace(/\/$/, '')}/${here}`;
      if (how.shows.some((n) => n in f)) this.put(`screen ${o.path}:${o.line}:${o.col}`, { kind: 'page', on: { address }, says: '', path: o.path, line: o.line, col: o.col, sheet: this.ways.sheetOf(o.path), shows: how.shows.map((n) => f[n]).filter(Boolean) });
      if (f.children) this.table(how, f.children, { sheet: this.ways.sheetOf(o.path), fn: 0, via: null }, address, deep + 1);
    }
  }
  /** A page a server fills in. */
  page({ path, els, named = true }) {
    this.put(`page ${path}`, { kind: 'page', named, served: true, on: { address: null }, says: els.find((e) => e.tag === 'title')?.says || els.find((e) => e.tag === 'h1')?.says || '', path, line: 1, col: 1, end: Math.floor(Math.max(...els.map((e) => e.span[1])) / 1e6) });
    for (const el of els) if (acts(el.tag, el.attrs) || Object.keys(el.attrs).some((n) => /^on[a-z]+$/.test(n))) this.there(path, el, null);
  }
  there(path, el, start) { return this.put(`${path}:${el.line}:${el.col}`, { kind: 'act', on: { tag: el.tag, attrs: el.attrs }, says: el.says, path, line: el.line, col: el.col, el: { ...el, is: {} }, served: true }, start); }
  /** The elements of the pages that a script looks for by this text. */
  lookedFor({ by, text }) {
    const [, tag, mark, name] = by === 'getElementById' ? [, '', '#', text] : by === 'getElementsByClassName' ? [, '', '.', text] : by === 'getElementsByName' ? [, '', '@', text] : /^([a-z][\w-]*)?(?:([#.])([\w-]+))?$/i.exec(text) || [];
    const has = (el) => (!tag || el.tag === tag) && (!mark || (mark === '#' ? el.attrs.id === name : mark === '@' ? el.attrs.name === name : (el.attrs.class || '').split(/\s+/).includes(name)));
    return tag || mark ? this.served.flatMap((p) => p.els.filter(has).map((el) => [p.path, el])) : [];
  }
  addresses() {
    this.handlers = new Map();
    for (const r of this.graph.routes()) {
      const h = r.handler, w = this.put(`address ${r.title} ${r.at.path}:${r.at.line}`, { kind: 'address', on: { address: r.title }, says: '', path: r.at.path, line: r.at.line, col: 1, handler: h });
      if (!h) continue;
      const k = `${h.path}:${h.start}`;
      this.handlers.set(k, [...this.handlers.get(k) || [], w]);
      if (this.r.file(h.path)?.lang !== 'ecma') this.ahead(w, h);
    }
    for (const s of this.sheets) for (const c of s.calls) for (const x of c.e?.f ? this.ways.ends(s, c.fn, c.e.f) : []) if (x.k === 'outside' && JOBS.ecma[x.from]?.includes([x.name, ...x.path.filter((p) => typeof p === 'string')].join('.'))) this.put(`job ${s.path}:${c.line}`, { kind: 'job', on: { code: c.args[0]?.code ?? null }, says: '', path: s.path, line: c.line, col: c.col, sheet: s, fn: c.fn, at: c.at });
  }

  /** Where no sheets are read, what a handler runs is what the graph refers to from there. */
  ahead(w, from) {
    const next = [from];
    for (const x of next) {
      const k = `${x.path}:${x.start}`;
      if (w.code.has(k)) continue;
      w.code.set(k, [{ path: x.path }, { name: x.name, line: x.start, endLine: x.end, place: null }, w.code.size]);
      const l = this.refs(x.path);
      for (const r of l) if (r.line >= x.start && r.line <= x.end && r.to?.path) next.push(r.to);
    }
  }
  refs(path) { this.known ||= new Map(); if (!this.known.has(path)) { const l = this.graph.inFile(path); this.known.set(path, [...l.refs, ...l.uses]); } return this.known.get(path); }
  /** Requests: a way goes on at the address it asks. */
  across() {
    const by = new Map();
    for (const w of this.found.values()) if (w.kind === 'address') { const k = `${w.path}:${w.line}`; by.set(k, [...by.get(k) || [], w]); }
    const sent = new Map();
    for (const p of this.graph.ports()) if (p.side === 'takes') for (const c of this.graph.connections(p)) for (const w of by.get(`${c.port.at.path}:${c.port.at.line}`) || []) { if (c.port.title && w.on.address !== c.port.title && by.get(`${w.path}:${w.line}`).some((o) => o.on.address === c.port.title)) continue; sent.set(p.at.path, [...sent.get(p.at.path) || [], [p.at.line, w.key]]); }
    for (const w of this.found.values()) { w.asks = new Set(); for (const [s, f] of w.code.values()) for (const [line, to] of sent.get(s.path) || []) if (this.innermost(s, f, line)) w.asks.add(to); }
  }
  innermost(s, f, line) { const end = f.id === 0 ? Infinity : f.endLine; if (line < f.line || line > end) return false; return !s.fns || f.id !== 0 || !s.fns.some((g) => g.id && g.line <= line && line <= g.endLine); }

  /** What is typed into a terminal: a command is told to a library by its name, and what it runs with it. */
  commands() {
    for (const m of this.r.modules()) {
      if (isTest(m.path)) continue;
      const names = COMMANDS[m.lang];
      for (const { x } of names ? this.r.sitesOf(m.path) : []) for (const [i, e] of this.told(x, names).entries()) {
        const said = e.args[0].v, next = this.told(x, names)[i + 1]?.line ?? Infinity;
        const w = this.put(`command ${said.split(/\s/)[0]} ${m.path}:${e.line}`, { kind: 'command', on: { command: said }, says: said, path: m.path, line: e.line, col: 1 });
        // what is said of it until the next one is told: the function is among that
        for (const r of this.refs(m.path)) if (r.line >= e.line && r.line < next && r.line <= (x.end ?? Infinity) && r.to?.path && r.to.start !== x.start) this.ahead(w, r.to);
      }
      // a framework that takes the command from the name of the file: what the file defines for it is run
      const by = Object.entries(COMMAND_FILES).find(([, how]) => how.at.test(m.path) && (m.imports || []).some((i) => i.from?.startsWith(how.from)));
      if (by) for (const d of this.graph.defsIn(m.path)) if (d.name.split('.').pop() === by[1].runs) { const name = by[1].at.exec(m.path)[1]; this.ahead(this.put(`command ${name} ${m.path}`, { kind: 'command', on: { command: name }, says: name, path: m.path, line: d.start, col: 1, end: d.end }), d); }
    }
  }

  told(x, names) { return (x.refs || []).filter((e) => e.call && names.includes(e.n) && typeof e.args?.[0]?.v === 'string').sort((a, b) => a.line - b.line); }

  // ---- what belongs together
  /** A form is one thing somebody does: its fields and the button that sends it are parts of it. A button with an event of its own is another. */
  forms() {
    const byPath = new Map();
    for (const w of this.found.values()) if (w.el?.span) byPath.set(w.path, [...byPath.get(w.path) || [], w]);
    for (const l of byPath.values()) for (const f of l.filter((w) => w.on.tag === 'form')) for (const w of l) {
      if (w === f || w.form || w.kind === 'link' || !(f.el.span[0] <= w.el.span[0] && w.el.span[1] <= f.el.span[1]) ) continue;
      if ([...w.events].some((e) => !PUTS.has(e))) continue;
      if (w.on.tag === 'button' && w.on.attrs.type === 'button') continue;
      w.form = f; f.parts.push(w);
    }
    // what stands in a link or a button and does nothing by itself is that link or button
    for (const l of byPath.values()) for (const w of l) if (!w.form && !w.events.size && w.on.tag !== 'form' && !w.on.library) { const o = l.find((x) => x !== w && !x.form && x.el.span[0] < w.el.span[0] && w.el.span[1] <= x.el.span[1] && x.on.tag !== 'form' && (x.kind === 'link' || x.on.tag === 'button' || x.on.tag === 'summary')); if (o) w.form = o; }
    for (const w of [...this.found.values()]) if (w.form) { for (const [k, v] of w.code) w.form.code.set(k, v); for (const a of w.asks) w.form.asks.add(a); this.found.delete(w.key); }
  }

  /** What the functions of a way read that is written at the top of a file. */
  readBy(w) {
    const out = new Map();
    for (const [s, f] of w.code?.values() || []) {
      const from = f.id === 0 ? 1 : f.line, to = f.id === 0 ? (s.rows?.length || 1) : f.endLine;
      for (const r of this.refs(s.path)) if (r.line >= from && r.line <= to && r.to?.path && !r.call && r.to.name && !(r.to.path === s.path && r.to.start >= from && r.to.end <= to && f.id !== 0) && !this.runsAt(r.to)) out.set(`${r.to.path}:${r.to.start}`, { path: r.to.path, name: r.to.name, line: r.to.start, endLine: r.to.end });
    }
    return [...out.values()];
  }
  /** Is this a function? Those are in the code of a way when they run. */
  runsAt(d) { const x = this.graph.facts.get(d); return x ? !!x.params : false; }

  out(w) {
    const { attrs = {}, tag } = w.on || {}, says = w.says || attrs['aria-label'] || attrs.title || attrs.placeholder || attrs.alt || (tag === 'input' ? attrs.value : '') || attrs.name || '';
    return { id: w.key, kind: w.kind, ...(w.named === false ? { named: false } : {}), on: { ...w.on, ...(w.events?.size ? { events: [...w.events] } : {}), ...(w.keys?.size ? { keys: [...w.keys] } : {}) }, says, path: w.path, line: w.line, col: w.col, endLine: w.ends ?? (w.el?.span ? Math.floor(w.el.span[1] / 1e6) : w.end || w.line),
      row: w.row ? { path: w.row.path, line: w.row.line, endLine: w.row.endLine, fields: w.row.fields } : null, parts: (w.parts || []).map((p) => ({ tag: p.on.tag, says: this.out(p).says, path: p.path, line: p.line, row: p.row ? { path: p.row.path, line: p.row.line } : null })), reads: this.readBy(w), pages: w.pages || [], heads: w.heads || [], code: [...(w.code?.values() || [])].sort((a, b) => (a[2] ?? 0) - (b[2] ?? 0)).map(([s, f, far = 0]) => ({ far, path: s.path, name: f.name, ...(f.place ? placeOf(f.place) : f.id === 0 ? { line: 1, endLine: s.rows?.length || 1, top: true } : { line: f.line, endLine: f.endLine }) })), asks: [...new Set([...w.asks || [], ...w.leads || []])], ...(w.to !== undefined ? { to: w.to } : {}), ...(w.shownBy ? { shownBy: [...w.shownBy] } : {}) };
  }
}

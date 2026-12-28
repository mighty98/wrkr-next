// What has to happen for the changed code to run, worked out instead of tried.
//
// The code graph goes back from the changed lines: what calls them, what sets the values they read, what calls that
// (engine/graph/feeds.mjs). The browser knows which element listens for what, and where in the source the function it
// calls is written. Where the two meet is what a person has to do: press this, type there.
//
// Nothing here knows a framework. A listener is added to an element (the DOM keeps the list), or a library keeps the
// function on the element under the name of an event, and calls it from one listener of its own (React, Vue, Solid,
// Svelte, jQuery and Angular all do one or the other). Where the function found is a library's, the ones it closes over
// are looked at: the library wrapped yours.
import { originalPositionFor } from '@jridgewell/trace-mapping';
import { languageOf } from '../../engine/graph/index.mjs';
import { feeds, leads } from '../../engine/graph/feeds.mjs';
import { Change } from '../../engine/graph/change.mjs';
import { numbered } from './held.js';
import { WORKTREE, readMany, readNow, treeOf } from '../../engine/graph/project.mjs';

// Written by the project and read by no language of the graph: what it says is still the project's own words.
const PAGES = /\.(html?|astro|hbs|ejs|njk|liquid|erb|twig)$/i;

const rowsOf = (text, lines) => (text ?? '').split('\n').filter((_, i) => lines.has(i + 1)).join('\n');
const STRINGS = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"/g;
const stringsIn = (code) => [...code.matchAll(STRINGS)].map((m) => m[1] ?? m[2]);
/** The numbers and texts written in some code. */
const wordsIn = (code) => ({ numbers: [...new Set([...code.replace(STRINGS, '').matchAll(/(?<![\w$.])\d+(?:\.\d+)?(?![\w$])/g)].map((m) => Number(m[0])))], texts: [...new Set(stringsIn(code))].filter((t) => t.trim()) });

// The names of keys, and the numbers older code knows them by, from the UI Events specification (key values, legacy keyCode).
const NAMED = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape', 'Tab', 'Backspace', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'Insert', ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`)]);
const OLD = { Up: 'ArrowUp', Down: 'ArrowDown', Left: 'ArrowLeft', Right: 'ArrowRight', Esc: 'Escape', Del: 'Delete', Spacebar: 'Space', ' ': 'Space' };
const CODES = { 8: 'Backspace', 9: 'Tab', 13: 'Enter', 27: 'Escape', 32: 'Space', 33: 'PageUp', 34: 'PageDown', 35: 'End', 36: 'Home', 37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown', 45: 'Insert', 46: 'Delete' };
for (let i = 48; i <= 57; i++) CODES[i] = String(i - 48);
for (let i = 65; i <= 90; i++) CODES[i] = String.fromCharCode(i).toLowerCase();
for (let i = 112; i <= 123; i++) CODES[i] = `F${i - 111}`;

/** The keys some code asks about; with Control where it asks about that too. */
export function keysIn(code) {
  const out = new Set(), by = /\b(keyCode|which|charCode)\b/.test(code);
  for (const t of stringsIn(code)) { const k = OLD[t] ?? t; if (NAMED.has(k) || k === 'Space' || /^[\x21-\x7e]$/.test(k)) out.add(k); else if (/^(Key[A-Z]|Digit\d)$/.test(k)) out.add(k.replace(/^Key|^Digit/, '').toLowerCase()); }
  for (const m of code.matchAll(/(?<![\w$.])(ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Enter|Escape)\s*:/g)) out.add(m[1]);
  if (by) for (const n of wordsIn(code).numbers) if (CODES[n]) out.add(CODES[n]);
  const held = /\b(ctrlKey|metaKey)\b/.test(code) ? 'Control' : null, shift = /\bshiftKey\b/.test(code);
  return [...out].flatMap((k) => (held ? [k, `Control+${k}`, ...(shift ? [`Control+Shift+${k}`] : [])] : [k]));
}

const WRAPS = 2;   // how many wrappers of a library around a function of the project are looked through

/** In page, before the app: what is added as a listener, and to what; and what is given an `on...` of these events. */
const LISTENED = ['click', 'dblclick', 'contextmenu', 'mousedown', 'mouseup', 'mouseover', 'mouseenter', 'pointerdown', 'pointerup', 'pointerover', 'pointerenter', 'touchstart', 'touchend', 'keydown', 'keyup', 'keypress', 'input', 'change', 'beforeinput', 'blur', 'focusout', 'submit'];
export const EARS_SCRIPT = `(() => {
  const ears = window.__wrkrEars = new WeakMap(), P = EventTarget.prototype, add = P.addEventListener, remove = P.removeEventListener;
  P.addEventListener = function (type, f, ...rest) {
    const on = this ?? window;
    if (f && (on === window || on instanceof Node)) { let l = ears.get(on); if (!l) ears.set(on, l = new Map()); if (!l.has(type)) l.set(type, new Set()); l.get(type).add(f); }
    return add.call(on, type, f, ...rest);
  };
  P.removeEventListener = function (type, f, ...rest) { const on = this ?? window; ears.get(on)?.get(type)?.delete(f); return remove.call(on, type, f, ...rest); };
  const given = window.__wrkrGiven = new WeakSet([document, window]);
  for (const o of [HTMLElement.prototype, window.SVGElement?.prototype]) for (const t of ${JSON.stringify(LISTENED)}) {
    const d = o && Object.getOwnPropertyDescriptor(o, 'on' + t);
    if (d?.set) Object.defineProperty(o, 'on' + t, { ...d, set(f) { given.add(this); return d.set.call(this, f); } });
  }
})();`;

/**
 * In page: every function the app has for an event of an element: added as a listener, put into its `on...`, or kept on it
 * by a library under the name of the event. Each gets a key: its text and where its element stands, whichever row of a
 * list that is. The same key is the same place in the source, on this page and on the next, so only functions with a key
 * not in `had` are given back; the keys go into __wrkrKeys, and what is where into __wrkrHung. An element that is as it
 * was at the last look is not looked into again.
 */
const HUNG = (had, EVENTS) => {
  const known = new Set(had), fns = [], keys = [], hung = window.__wrkrHung = [], M = window.__wrkrMemory ??= { of: new WeakMap(), hash: new WeakMap() };
  const hash = (t) => { let a = 0xdeadbeef, b = 0x41c6ce57; for (let i = 0; i < t.length; i++) { const c = t.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); } return (a >>> 0).toString(36) + (b >>> 0).toString(36); };
  const textOf = (f) => { if (!M.hash.has(f)) M.hash.set(f, hash(Function.prototype.toString.call(f))); return M.hash.get(f); };
  const shapes = new Map(), shape = (el) => { if (!el?.localName) return ''; if (!shapes.has(el)) shapes.set(el, hash(`${shape(window.__wrkrParts.over(el))}>${el.localName}${el.id ? `#${el.id}` : ''}`)); return shapes.get(el); };
  const event = (key, el) => {
    const n = String(typeof key === 'symbol' ? key.description ?? '' : key).toLowerCase().replace(/^[^a-z]+/, '').replace(/^on/, '').replace(/capture$/, '');
    return n && `on${n}` in el ? n : null;
  };
  const owned = new Map(), own = (o) => { let l = owned.get(o); if (!l) owned.set(o, l = parts(o)); return l; };
  const parts = (o) => Reflect.ownKeys(o).flatMap((k) => { const d = Object.getOwnPropertyDescriptor(o, k); return d && 'value' in d && d.value && (typeof d.value === 'object' || typeof d.value === 'function') ? [[k, d.value]] : []; });
  // The functions in something an element keeps, by event name. A library keeps the same things on many elements (Vue its
  // whole component): within one look nothing changes, so each is gone through once for each depth it is met at.
  const met = new Map(), under = [];
  const within = (v, name, deep, el) => {
    if (v instanceof Node || v === window || under.includes(v)) return [];
    if (typeof v === 'function') return name ? [[name, v], ...own(v).flatMap(([, w]) => (typeof w === 'function' ? [[name, w]] : []))] : [];
    // (what an element can be told of is the same for all, but for those of a drawing)
    const at = `${name ?? ''} ${deep} ${el instanceof HTMLElement}`;
    let of = met.get(v);
    if (!of) met.set(v, of = new Map()); else if (of.has(at)) return of.get(at);
    const inside = own(v), out = [];
    // a library's own tree of the page leads everywhere: what holds elements is not a list of listeners
    if (deep <= 3 && !inside.some(([, w]) => w instanceof Node || w === window)) {
      under.push(v);
      for (const [k, w] of inside) out.push(...within(w, event(k, el) ?? name, deep + 1, el));
      under.pop();
    }
    of.set(at, out);
    return out;
  };
  const kept = (el, mine) => { const seen = new Set(); return mine.flatMap(([k, v]) => within(v, event(k, el), 0, el)).filter(([, f]) => !seen.has(f) && seen.add(f)); };
  const written = new Set(window.__wrkrParts.all(EVENTS.map((t) => `[on${t}]`).join()));
  const added = (on) => { const l = window.__wrkrEars?.get(on), out = []; if (l) for (const [type, set] of l) for (const f of set) { const g = typeof f === 'function' ? f : f.handleEvent; if (typeof g === 'function') out.push([type, g]); if (g !== f) for (const [, w] of own(f)) if (typeof w === 'function') out.push([type, w]); } if (window.__wrkrGiven?.has(on) || written.has(on)) for (const t of EVENTS) { const g = on[`on${t}`]; if (typeof g === 'function') out.push([t, g]); } return out; };
  const by = new Map(), all = [];
  for (const el of window.__wrkrParts.all('*')) {
    const mine = own(el), was = M.of.get(el);
    let list = was && was.mine.length === mine.length && mine.every(([, v], i) => v === was.mine[i]) ? was.list : null;
    if (!list) M.of.set(el, { mine: mine.map(([, v]) => v), list: list = kept(el, mine) });
    // a library may keep what is inside an element on the element too: a function belongs to the innermost one that has it
    for (const [name, f] of list) { if (!by.has(f)) by.set(f, new Set()); by.get(f).add(el); all.push([el, name, f, true]); }
    for (const on of el.shadowRoot ? [el, el.shadowRoot] : [el]) for (const [name, f] of added(on)) all.push([el, name, f, false]);   // (what listens on its own tree hears what goes on in the element)
  }
  for (const els of by.values()) if (els.size > 1) for (const e of [...els]) for (let up = window.__wrkrParts.up(e); up; up = window.__wrkrParts.up(up)) els.delete(up);
  for (const on of [document, window]) for (const [name, f] of added(on)) all.push([null, name, f, false]);
  for (const [el, name, f, shared] of all) {
    if (shared && !by.get(f).has(el)) continue;
    const on = el === document.body || el === document.documentElement ? null : el, key = `${name} ${textOf(f)} ${shape(on)}`;
    hung.push([on, name, key]);
    if (!known.has(key)) { known.add(key); keys.push(key); fns.push(f); }
  }
  window.__wrkrKeys = keys;
  return fns;
};
/** In page: from what is known of each key, what CANDIDATES asks (__wrkrHeard), and the keys heard on the page as a whole. */
const HEARD = (places) => {
  const heard = window.__wrkrHeard = new Map(), whole = new Set();
  for (const [el, event, key] of window.__wrkrHung) { const p = places[key]; if (!p) continue; if (!el) whole.add(key); else { let l = heard.get(el); if (!l) heard.set(el, l = []); l.push({ event, ...p }); } }
  return [...whole];
};

const LOT = 1000;   // files read at once

/**
 * The project's own files as text. All of them are gone through once, for whether something is written in them; only what
 * is asked for is kept as text, the rest as bytes: the code of a large project is no small part of the memory there is.
 */
class Texts {
  constructor(root, rev, paths) {
    this.root = root; this.rev = rev; this.kept = new Map(); this.paths = []; this.pages = []; this.bytes = [];
    for (let i = 0; i < paths.length; i += LOT) {
      const got = readMany(root, rev, paths.slice(i, i + LOT));
      this.paths.push(...got.keys());
      for (const [path, text] of got) if (PAGES.test(path)) { this.pages.push({ path, text }); this.kept.set(path, text); }
      this.bytes.push(Buffer.from([...got.values()].join('\0')));
    }
  }
  /** Reads these in one go. */
  warm(paths) { const own = new Set(this.paths); for (const [p, t] of readMany(this.root, this.rev, [...new Set(paths)].filter((p) => own.has(p) && !this.kept.has(p)))) this.kept.set(p, t); }
  get(path) { if (!this.kept.has(path)) this.warm([path]); return this.kept.get(path); }
  /** Is this written in any of them? */
  has(text) { return this.bytes.some((b) => b.includes(text)); }
}

const plainly = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

export class Aim {
  /** lines: Map path -> Set, the changed lines as they are in `rev`. now: the same lines as the change has them, as text; fresh: as places. `next` is the same for the changed version. */
  static async at(root, rev, lines, { now = '', fresh = new Map(), log = () => {} } = {}) {
    const t0 = Date.now(), change = new Change(root, rev, WORKTREE, { say: (s) => log(`  ${s}`) }), graph = await change.graph('base'), { users } = await change.links('base');
    const text = new Texts(root, rev, treeOf(root, rev).map((f) => f.path).filter((p) => languageOf(p) || PAGES.test(p)));
    const near = leads(graph, lines, { users }), aim = new Aim(near, text, graph);
    if (near.left) log(`  so much leads to this change that not all of it was followed: ${near.left} lines were left, and what only they lead from is not aimed at`);
    // (what could not be read is known only when it was asked for)
    if (change.unseen) log(`  ${change.alone ? 'only the changed files were read, not everything that leads to them' : 'not everything that leads to the changed lines was read'}: ${change.unseen}`);
    const shut = [...lines.keys()].filter((p) => change.out.has(p));
    if (shut.length) log(`  no memory was left to open ${shut.slice(0, 5).join(', ')}${shut.length > 5 ? ` and ${shut.length - 5} more` : ''}: what leads to the lines changed there is not known`);
    aim.change = change;
    // Of the changed version only where its functions stand is asked, and what it writes there.
    const texts = new Map(), read = readNow(root);
    aim.next = new Aim(new Map([...fresh].map(([p, l]) => [p, new Map([...l].map((n) => [n, 0]))])), { get: (p) => { if (!texts.has(p)) texts.set(p, read([p]).get(p)); return texts.get(p); } }, await change.graph('head'));
    text.warm([...aim.near.keys(), ...lines.keys()]);
    aim.said = wordsIn([...lines].map(([p, set]) => rowsOf(aim.text.get(p), set)).join('\n') + `\n${now}`);
    const changed = [...lines].map(([p, set]) => rowsOf(aim.text.get(p), set)).join('\n') + `\n${now}`;
    // the names the change looks something up in: by a key that is not written there, or by asking whether it is in there
    aim.tables = new Set([...changed.matchAll(/([A-Za-z_$][\w$]*)\s*(?:\?\.)?(?:\[(?!\s*['"\d\]])|\.(?:includes|has|indexOf|get)\()/g)].map((m) => m[1]));
    // for telling kinds of values apart (held.js): the numbers of the change beside none, one and many, and the words of the code
    // around it. A text is a value of its own when the code says it twice, where it is given and where it is asked for; said
    // once it is an entry in a list, like any that somebody types in.
    aim.cuts = [...new Set([0, 1, ...aim.said.numbers])].sort((a, b) => a - b);
    const around = [...new Set([...aim.near.keys(), ...lines.keys()])].map((p) => aim.text.get(p) ?? '').join('\n') + `\n${now}`;
    const says = new Map();
    for (const t of [...stringsIn(around), ...text.pages.filter((f) => !aim.near.has(f.path)).flatMap((f) => stringsIn(f.text))]) says.set(t, (says.get(t) ?? 0) + 1);
    aim.words = [...new Set(around.match(/[A-Za-z_$][\w$]*/g) ?? [])];
    aim.values = new Set([...aim.said.texts, ...[...says].filter(([, n]) => n > 1).map(([t]) => t)]);
    log(`  leads back from the change: ${[...aim.near.values()].reduce((n, m) => n + m.size, 0)} lines in ${aim.near.size} file${aim.near.size === 1 ? '' : 's'} (${Date.now() - t0} ms)`);
    return aim;
  }

  constructor(near, text, graph) { this.near = near; this.graph = graph; this.text = text; this.said = { numbers: [], texts: [] }; this.places = new Map(); this.hung = new Map(); this.next = null; this.own = new Map(); this.cuts = [0, 1]; this.words = []; this.values = new Set(); this.tables = new Set(); }

  /** What has to be true for a line of one version ('base' or 'head') to run, from what makes it run on (engine/graph/reaches). */
  reaches(which) { return this.change.reaches(which); }

  /** Is this text written in the project's own code? What is not is data: the name of an item, say. */
  written(text) {
    if (!text) return false;
    if (!this.own.has(text)) this.own.set(text, this.text.has(text));
    return this.own.get(text);
  }

  /** An address by the kinds of its parts, as values are told apart (held.js): a number by those the change names, a word the project says as itself, any other as data. */
  placeOf(path) {
    this.number ??= numbered(this.cuts);
    return path.split(/([/?#&=])/).map((x, i) => { if (i % 2 || !x) return x; const t = plainly(x); return t.trim() && !Number.isNaN(Number(t)) ? this.number(Number(t)) : this.written(t) || this.text.paths.some((p) => p.split('/').some((s) => s === t || s.startsWith(`${t}.`))) ? x : '*'; }).join('');
  }

  /** How far these source lines are from the change: 0 is the change itself, null is no way known. */
  far(path, from, to) {
    let best = null;
    for (const [l, n] of this.near.get(path) ?? []) if (l >= from && l <= to && (best === null || n < best)) best = n;
    return best;
  }

  /**
   * The keys a listener asks about, as its code writes them, and that of the values it reads: a map from key codes, say.
   * And those named by the change and by what leads to it: a listener may hand the key on to code that asks.
   */
  keys({ place }) {
    const at = new Set(Array.from({ length: place.to - place.from + 1 }, (_, i) => place.from + i));
    for (const l of feeds(this.graph.resolver, place.path, at)) at.add(l);
    this.asked ??= [...this.near].flatMap(([p, l]) => keysIn(rowsOf(this.text.get(p), new Set(l.keys()))));
    return [...new Set([...keysIn(rowsOf(this.text.get(place.path), at)), ...this.asked])];
  }

  /**
   * What the project's own code listens for on this page: left in the page for CANDIDATES (discover.js), element by element;
   * given back is what the page as a whole listens for, [{ event, far, at, place }]. How far it is from the change: null
   * when no way is known. scripts, owner: what ran.js knows of the scripts of this page.
   */
  async listeners(page, { cdp, scripts, owner }) {
    const group = 'wrkr-aim';
    const call = (m, p) => cdp.send(m, p).catch(() => null);
    const where = async (scriptId, line, column, text) => {
      const meta = scripts.get(scriptId);
      if (!meta?.url) return null;
      if (/node_modules/.test(meta.url)) return { library: true };
      const key = `${meta.url} ${meta.hash}:${line}:${column}`;
      if (this.places.has(key)) return this.places.get(key);
      const rows = text.split('\n'), last = [line + rows.length - 1, rows.length > 1 ? rows.at(-1).length - 1 : column + text.length - Math.max(0, text.indexOf('(')) - 1];
      const { map, of, path: own } = await owner(meta);
      let place;
      if (map) {
        const a = originalPositionFor(map, { line: line + 1, column }), b = originalPositionFor(map, { line: last[0] + 1, column: last[1] });
        const path = of.get(a.source);
        place = path ? { path, from: a.line, col: a.column, to: b.source === a.source && b.line >= a.line ? b.line : a.line } : { library: true };
      } else place = own ? { path: own, from: line + 1, col: column, to: last[0] + 1 } : { library: true };
      this.places.set(key, place);
      return place;
    };
    // A function's own place; or, when a library made it, that of the functions it was made with: the one bound into it,
    // and those of its innermost closure that it names. Each function is looked at once, however many elements it serves.
    const known = new Map();
    const meet = async (objectId) => {
      const t = (await call('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function () { const m = (window.__wrkrIds ??= { n: 0, of: new WeakMap() }); if (!m.of.has(this)) m.of.set(this, ++m.n); return [m.of.get(this), Function.prototype.toString.call(this)]; }', returnByValue: true }))?.result?.value;
      if (!t) return null;
      if (!known.has(t[0])) known.set(t[0], look(objectId, t[1]));
      return t[0];
    };
    const look = async (objectId, text) => {
      const p = await call('Runtime.getProperties', { objectId, ownProperties: true });
      const inner = new Map((p?.internalProperties ?? []).map((x) => [x.name, x.value])), loc = inner.get('[[FunctionLocation]]')?.value;
      const place = loc && await where(loc.scriptId, loc.lineNumber, loc.columnNumber, text);
      if (place?.path) return { place, holds: async () => [] };
      // code without an address was put into the page by us or by the browser
      if (loc && !scripts.get(loc.scriptId)?.url) return { place: null, holds: async () => [] };
      let held;
      return { place: null, holds: () => (held ??= (async () => {
        const next = [inner.get('[[TargetFunction]]')?.objectId], scopes = inner.get('[[Scopes]]'), words = new Set(text.match(/[\w$]+/g));
        if (scopes?.objectId) {
          const s = (await call('Runtime.getProperties', { objectId: scopes.objectId, ownProperties: true }))?.result?.find((x) => x.name === '0');
          if (/^Closure/.test(s?.value?.description ?? '')) for (const h of (await call('Runtime.getProperties', { objectId: s.value.objectId, ownProperties: true }))?.result ?? []) if (h.value?.type === 'function' && words.has(h.name)) next.push(h.value.objectId);
        }
        return (await Promise.all(next.filter(Boolean).map(meet))).filter((x) => x !== null);
      })()) };
    };
    const placesOf = async (objectId) => {
      const seen = new Set(), out = [];
      let now = [await meet(objectId)].filter((x) => x !== null);
      for (let deep = 0; now.length && deep <= WRAPS && !out.length; deep++) {
        const next = [];
        for (const id of now) { if (seen.has(id)) continue; seen.add(id); const f = await known.get(id); if (f.place) out.push(f.place); else if (deep < WRAPS) next.push(...await f.holds()); }
        now = next;
      }
      return out;
    };
    // functions of the project only; `far` is null for one no way is known from
    const nearest = (places) => places.reduce((b, p) => { const far = this.far(p.path, p.from, p.to); return !b || (far ?? Infinity) < (b.far ?? Infinity) ? { far, at: `${p.path}:${p.from}:${p.col}`, place: p } : b; }, null);
    try {
      const hung = await call('Runtime.evaluate', { expression: `(${HUNG})(${JSON.stringify([...this.hung.keys()])}, ${JSON.stringify(LISTENED)})`, objectGroup: group });
      const list = hung?.result?.objectId ? ((await call('Runtime.getProperties', { objectId: hung.result.objectId, ownProperties: true }))?.result ?? []).filter((x) => /^\d+$/.test(x.name) && x.value?.objectId) : [];
      const keys = list.length ? await page.evaluate(() => window.__wrkrKeys) : [];
      await Promise.all(list.map(async (x) => { this.hung.set(keys[Number(x.name)], nearest(await placesOf(x.value.objectId))); }));
      const whole = await page.evaluate(HEARD, Object.fromEntries([...this.hung].filter(([, n]) => n).map(([k, { far, at, place }]) => [k, { far, at, to: place.to }])));
      return whole.map((k) => ({ event: k.split(' ')[0], ...this.hung.get(k) })).sort((a, b) => (a.far ?? Infinity) - (b.far ?? Infinity));
    } finally { await call('Runtime.releaseObjectGroup', { objectGroup: group }); }
  }
}

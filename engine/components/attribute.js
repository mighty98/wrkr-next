// Which component rendered each element of a page.
//
// With source (React): an element's fiber, walked up through .return, gives
// the component functions that rendered it, innermost first. A function's
// text is found in the served bundle; the bundle's source map gives the file
// it was written in. The owner is the innermost function written in the app's
// own source (not node_modules, not a library package the bundle also maps).
// Elements are marked in the page (data-wrkr-cmp, data-wrkr-inst) so the
// checker's findings and the taint hits can be attributed by DOM element.
//
// Without source: sibling subtrees of one markup shape whose accessibility
// structure (reveal.js shapeOf on the subtree's aria snapshot) is also the
// same are instances of one component (data-wrkr-item).
import { createHash } from 'node:crypto';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';
import { shapeOf } from '../flows/reveal.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const LIBRARY = /node_modules|\/vite\/|webpack\/runtime|\(webpack\)|^\0|__vite/;
// Run-time budgets: function text sent from the page; structural samples per group.
const FN_TEXT = 20000;
const SAMPLES = 3;

// In page: the component functions above every element; marks owners when
// given their keys. phase 'types' -> [{ name, text }]; phase 'mark' (keys:
// [key|null] per type, libs: [name] per type) -> { owners, instances }.
export function FIBERS([phase, keys, libs, FN_TEXT]) {
  // Run-time budget: fibers walked up from an element (deep component trees nest the app component far above a cell).
  const FIBER_DEPTH = 400;
  const S = (window.__wrkrCmp ??= { types: [], ids: new Map(), inst: new WeakMap(), keys: [], keyIdx: new Map(), n: 0 });
  const fiberOf = (el) => { const k = Object.keys(el).find((x) => x.startsWith('__reactFiber$') || x.startsWith('__reactInternalInstance$')); return k ? el[k] : null; };
  const fnOf = (f) => {
    const t = f.type;
    if (typeof t === 'function') return t;
    if (t && typeof t === 'object') return typeof t.render === 'function' ? t.render : typeof t.type === 'function' ? t.type : null;
    return null;
  };
  const chain = (el) => {
    const out = [];
    for (let f = fiberOf(el)?.return, i = 0; f && i < FIBER_DEPTH; f = f.return, i++) {
      const fn = fnOf(f);
      if (!fn) continue;
      let id = S.ids.get(fn);
      if (id === undefined) { id = S.types.length; S.ids.set(fn, id); S.types.push(fn); }
      out.push([id, f]);
    }
    return out;
  };
  const els = [...document.body.querySelectorAll('*')];
  if (phase === 'types') {
    for (const el of els) chain(el);
    return S.types.map((fn) => ({ name: fn.displayName || fn.name || '', text: String(fn).slice(0, FN_TEXT) }));
  }
  // phase 'mark'
  const instOf = (f) => {
    let n = S.inst.get(f) ?? (f.alternate ? S.inst.get(f.alternate) : undefined);
    if (n === undefined) { n = ++S.n; S.inst.set(f, n); }
    return n;
  };
  const keyIdx = (k) => { let i = S.keyIdx.get(k); if (i === undefined) { i = S.keys.length; S.keyIdx.set(k, i); S.keys.push(k); } return i; };
  S.typeKeys = keys; S.typeLibs = libs;
  const instances = {};
  for (const el of els) {
    const c = chain(el);
    const own = c.find(([id]) => keys[id]);
    let key, n;
    if (own) { key = keys[own[0]]; n = instOf(own[1]); } else {
      const lib = c.find(([id]) => libs[id]);
      key = lib ? `lib:${libs[lib[0]]}` : 'unattributed';
      n = lib ? instOf(lib[1]) : 0;
    }
    el.setAttribute('data-wrkr-cmp', String(keyIdx(key)));
    el.setAttribute('data-wrkr-inst', String(n));
    (instances[key] ??= new Set()).add(n);
  }
  return { keys: S.keys, instances: Object.fromEntries(Object.entries(instances).map(([k, s]) => [k, s.size])) };
}

// In page: the component of an element (by DOM path or element), from the marks.
export const OWNER_FN = `(el) => {
  const S = window.__wrkrCmp;
  if (el === document.documentElement || el === document.body) return { cmp: 'page', inst: 0, item: null };
  for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
    const c = e.getAttribute('data-wrkr-cmp');
    if (c !== null) {
      const item = e.closest('[data-wrkr-item]')?.getAttribute('data-wrkr-item') ?? null;
      return { cmp: S?.keys[Number(c)] ?? 'unattributed', inst: Number(e.getAttribute('data-wrkr-inst')), item };
    }
  }
  return { cmp: 'unattributed', inst: 0, item: null };
}`;

// In page, before a check: each finding gets its element's owner when it is
// made (the app re-renders while it is checked: rows resized away are gone by
// the time findings are collected), with its site (site.js SITE_FN). From the
// marks, else from the fibers of an element rendered after marking. Read back with OWNERS_OF_FINDINGS.
export function RECORD_OWNERS([OWNER, SITE]) {
  const FIBER_DEPTH = 400;
  const byMark = eval(OWNER);
  const site = eval(SITE);
  const S = window.__wrkrCmp;
  const fiberOf = (el) => { const k = Object.keys(el).find((x) => x.startsWith('__reactFiber$')); return k ? el[k] : null; };
  const byFiber = (el) => {
    for (let f = fiberOf(el)?.return, i = 0; f && i < FIBER_DEPTH; f = f.return, i++) {
      const t = f.type, fn = typeof t === 'function' ? t : t && typeof t === 'object' ? (t.render ?? t.type) : null;
      const id = fn ? S.ids.get(fn) : undefined;
      if (id !== undefined && S.typeKeys[id]) return { cmp: S.typeKeys[id], inst: 0, item: null };
    }
    return null;
  };
  const ownerOf = (el) => (el.hasAttribute('data-wrkr-cmp') ? byMark(el) : byFiber(el) ?? byMark(el));
  const d = Object.getOwnPropertyDescriptor(window, '__wrkr');
  Object.defineProperty(window, '__wrkr', {
    configurable: true,
    get: d?.get ?? (() => undefined),
    set: (v) => {
      d?.set?.(v);
      const push = v.findings.push.bind(v.findings);
      v.findings.push = (...fs) => {
        for (const f of fs) if (f?.el?.nodeType === 1) { try { f.__owner = { ...ownerOf(f.el), site: site(f.el) }; } catch {} }
        return push(...fs);
      };
    },
  });
}

// In page, after collect: the owner of each collected element, in collect's
// numbering (first finding of an element numbers it).
export function OWNERS_OF_FINDINGS() {
  const index = new Map(), out = [];
  for (const f of window.__wrkr?.findings ?? []) {
    if (!f.el || f.el.nodeType !== 1 || index.has(f.el)) continue;
    index.set(f.el, out.length);
    out.push(f.__owner ?? null);
  }
  return out;
}

// In page: repeated sibling subtrees of one markup shape, marked data-wrkr-item="g<id>:<i>".
export function GROUPS([BUDGET]) {
  const shape = (el, b) => {
    if (b.n-- <= 0) return '…';
    const role = el.getAttribute('role') ?? '';
    return `${el.tagName.toLowerCase()}${role ? `[${role}]` : ''}(${[...el.children].map((c) => shape(c, b)).join(',')})`;
  };
  const meaningful = (el) => (el.innerText ?? '').trim().length > 0 || !!el.querySelector('img,svg[role=img],a[href],button,input,select,textarea,[role=button],[role=link]') || el.matches('img,a[href],button');
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const groups = [];
  for (const p of document.body.querySelectorAll('*')) {
    if (p.children.length < 2) continue;
    const by = new Map();
    for (const c of p.children) {
      if (['SCRIPT', 'STYLE', 'TEMPLATE', 'LINK', 'META'].includes(c.tagName)) continue;
      const k = shape(c, { n: BUDGET });
      (by.get(k) ?? by.set(k, []).get(k)).push(c);
    }
    for (const members of by.values()) {
      if (members.length < 2 || !members.every(meaningful) || !members.some(visible)) continue;
      // (A one-element shape is a list of words or icons, not a component.)
      if (!members[0].children.length && !members[0].matches('img,a[href],button,input,select')) continue;
      const id = groups.length;
      members.forEach((m, i) => m.setAttribute('data-wrkr-item', `g${id}:${i}`));
      groups.push({ id, n: members.length, tag: members[0].tagName.toLowerCase(), cmp: members[0].getAttribute('data-wrkr-cmp') });
    }
  }
  // Nesting: the group whose member contains this group's first member.
  for (const g of groups) {
    const m = document.querySelector(`[data-wrkr-item="g${g.id}:0"]`);
    g.parent = m?.parentElement?.closest('[data-wrkr-item]')?.getAttribute('data-wrkr-item')?.split(':')[0] ?? null;
  }
  return groups;
}

// Confirm structural groups by accessibility structure; -> [{ id, key, n, parent, shape }] (only confirmed groups).
export async function structuralComponents(page, { budget = 200 } = {}) {
  const groups = await page.evaluate(GROUPS, [budget]);
  const out = [];
  for (const g of groups) {
    const shapes = [];
    for (let i = 0; i < Math.min(SAMPLES, g.n); i++) {
      const tree = await page.locator(`[data-wrkr-item="g${g.id}:${i}"]`).first().ariaSnapshot({ timeout: 3000 }).catch(() => '');
      shapes.push(shapeOf(tree));
    }
    if (!shapes[0].trim() || shapes.some((s) => s !== shapes[0])) {
      await page.evaluate((id) => document.querySelectorAll(`[data-wrkr-item^="g${id}:"]`).forEach((e) => e.removeAttribute('data-wrkr-item')), g.id).catch(() => {});
      continue;
    }
    out.push({ id: `g${g.id}`, key: `struct:${sha(shapes[0]).slice(0, 10)}`, n: g.n, tag: g.tag, parent: g.parent, cmp: g.cmp, shape: shapes[0] });
  }
  return out;
}

// Node side: function text -> where it was written.
export class SourceResolver {
  constructor({ load = (u) => fetch(u).then((r) => (r.ok ? r.text() : null)).catch(() => null), log = () => {} } = {}) {
    this.load = load; this.log = log;
    this.scripts = new Map(); // url -> { text, trace, lineStarts }
    this.cache = new Map();   // fn text -> resolution
    this.minUps = Infinity;
  }

  async addScripts(urls) {
    for (const url of urls) {
      if (this.scripts.has(url)) continue;
      this.scripts.set(url, null);
      const text = await this.load(url);
      if (!text) continue;
      const ref = text.match(/\/\/[#@] sourceMappingURL=(\S+)\s*$/)?.[1];
      let trace = null;
      try {
        if (ref?.startsWith('data:')) trace = new TraceMap(JSON.parse(Buffer.from(ref.split(',')[1], 'base64').toString()), url);
        else { const m = await this.load(ref ? new URL(ref, url).href : `${url}.map`); if (m) trace = new TraceMap(JSON.parse(m), url); }
      } catch { trace = null; }
      if (!trace) this.log(`  no source map for ${url}`);
      const lineStarts = [0];
      for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
      this.scripts.set(url, { text, trace, lineStarts });
      // The app's own sources are the ones nearest the build (fewest ../): a
      // monorepo's library packages map further up.
      for (const s of trace?.sources ?? []) if (s && !LIBRARY.test(s)) this.minUps = Math.min(this.minUps, ups(s));
    }
  }

  // The app's source files, with their text (from sourcesContent).
  appSources() {
    const out = new Map();
    for (const s of this.scripts.values()) {
      if (!s?.trace) continue;
      s.trace.sources.forEach((src, i) => { if (src && this.isApp(src) && !/\.(svg|css)$/.test(src) && s.trace.sourcesContent?.[i]) out.set(clean(src), s.trace.sourcesContent[i]); });
    }
    return out;
  }

  isApp(source) { return !!source && !LIBRARY.test(source) && ups(source) <= this.minUps; }

  resolve({ name, text }) {
    if (this.cache.has(text)) return this.cache.get(text);
    let r = { app: false, lib: name || null, key: null };
    for (const [url, s] of this.scripts) {
      if (!s) continue;
      const at = s.text.indexOf(text);
      if (at < 0) continue;
      if (!s.trace) { r = { app: true, key: `${url.split('/').pop()}#${name || `@${at}`}`, file: null, lib: null }; break; }
      let lo = 0, hi = s.lineStarts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (s.lineStarts[mid] <= at) lo = mid; else hi = mid - 1; }
      const pos = originalPositionFor(s.trace, { line: lo + 1, column: at - s.lineStarts[lo] });
      if (!pos.source) break;
      // (Positions come back resolved against the map's URL; app or library is told by the source as written.)
      const idx = s.trace.resolvedSources.indexOf(pos.source);
      const source = s.trace.sources[idx] ?? pos.source;
      if (!this.isApp(source)) { r = { app: false, lib: name || pos.name || null, libName: nameAt(s.trace.sourcesContent?.[idx], pos.line), key: null, file: clean(source) }; break; }
      const file = clean(source);
      const comp = nameAt(s.trace.sourcesContent?.[idx], pos.line) || name || pos.name || `L${pos.line}`;
      r = { app: true, key: `${file}#${comp}`, file, line: pos.line, name: comp, lib: null };
      break;
    }
    this.cache.set(text, r);
    return r;
  }
}

const ups = (s) => (s.match(/\.\.\//g) ?? []).length;
const clean = (s) => s.replace(/^(\.\.\/)+/, '').replace(/^webpack:\/\/\/?[^/]*\//, '').replace(/^\/@fs\//, '');
// The component a source line declares (or the nearest declaration above it).
function nameAt(text, line) {
  if (!text) return null;
  const lines = text.split('\n');
  for (let i = line - 1; i >= Math.max(0, line - 4); i--) {
    const m = /(?:function\s+([A-Z]\w*)|(?:const|let|var)\s+([A-Z]\w*)\s*[:=]|class\s+([A-Z]\w*))/.exec(lines[i] ?? '');
    if (m) return m[1] ?? m[2] ?? m[3];
  }
  return null;
}

// Mark every element's owner. -> { keys, instances, resolved: [{ key, file, line }] }
export async function markOwners(page, resolver) {
  const scripts = await page.evaluate(() => [...new Set([...document.scripts].map((s) => s.src).filter(Boolean).concat(performance.getEntriesByType('resource').filter((e) => e.initiatorType === 'script' || /\.m?js(\?|$)/.test(e.name)).map((e) => e.name)))]);
  await resolver.addScripts(scripts);
  const types = await page.evaluate(FIBERS, ['types', null, null, FN_TEXT]);
  const res = types.map((t) => resolver.resolve(t));
  const keys = res.map((r) => (r.app ? r.key : null));
  const libs = res.map((r, i) => (r.app ? null : (types[i].name && !/^[a-z]{1,2}$|^\w{1,2}\$?\d*$/.test(types[i].name) ? types[i].name : null)));
  const marked = await page.evaluate(FIBERS, ['mark', keys, libs, FN_TEXT]);
  const files = Object.fromEntries(res.filter((r) => r.app).map((r) => [r.key, { file: r.file ?? null, line: r.line ?? null }]));
  return { ...marked, react: types.length > 0, files };
}

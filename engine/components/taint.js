// Field -> component: taint every field the page shows, render, and find
// where each marker landed and how it is used there.
import { OWNER_FN } from './attribute.js';

// A reference (id, foreign key) or a list of codes: tainting it would change
// what the page looks up, not what it shows.
const REFERENCE = /(^|\.)(id|_id|\w+_id|\w+Id|\w+_ids|\w+Ids)$/;
const isUrl = (v) => /^(https?:)?\/\/|^\/[\w.-]+\/|\.(jpe?g|png|gif|svg|webp|avif)(\?|$)/i.test(v);
const isDate = (v) => /^\d{4}-\d\d-\d\d/.test(v);

// -> { taint: { [endpoint]: { [path]: { k, kind } } }, fields: [{ endpoint, path, kind, k }], small: [{ endpoint, path, max }], skipped }
export function taintPlan(rec) {
  const taint = {}, fields = [], small = [], skipped = [];
  const next = { text: 0, url: 0, date: 0, num: 0 };
  for (const [endpoint, r] of Object.entries(rec)) {
    for (const [path, l] of Object.entries(r.leaves)) {
      const why = REFERENCE.test(path.replace(/\[\]/g, '')) ? 'reference'
        : path.endsWith('[]') ? 'list of codes'
        : l.type === 'boolean' || l.type === 'null' ? l.type
        : l.type === 'string' && l.n >= 5 && l.samples.length <= 3 && l.samples.every((v) => /^[\w-]{1,24}$/.test(v)) ? 'code (few distinct values)' : null;
      if (why) { skipped.push({ endpoint, path, why }); continue; }
      let kind;
      if (l.type === 'number') {
        if (l.samples.every((v) => Number.isInteger(v) && v >= 0 && v <= 10)) { small.push({ endpoint, path, max: Math.max(...l.samples) }); continue; }
        kind = 'num';
      } else if (l.type === 'string') kind = l.samples.every(isDate) ? 'date' : l.samples.every(isUrl) ? 'url' : 'text';
      else { skipped.push({ endpoint, path, why: l.type }); continue; }
      // (Distinct years and numbers are a small space: past it, the field is not tainted.)
      if (kind === 'date' && next.date >= 98) { skipped.push({ endpoint, path, why: 'taint budget (dates)' }); continue; }
      if (kind === 'num' && next.num >= 998) { skipped.push({ endpoint, path, why: 'taint budget (numbers)' }); continue; }
      const k = next[kind === 'url' ? 'text' : kind]++;
      (taint[endpoint] ??= {})[path] = { k, kind };
      fields.push({ endpoint, path, kind, k });
    }
  }
  return { taint, fields, small, skipped };
}

// In page: every marker in text and attributes, with its use and owner.
export function HITS([OWNER]) {
  const owner = eval(OWNER);
  const CONTROL = 'a[href],button,[role=button],[role=link],[role=menuitem],[role=tab],[role=option],[role=checkbox],[role=switch]';
  const textUse = (el) => (el.closest(CONTROL) ? 'name' : el.closest('h1,h2,h3,h4,h5,h6,[role=heading]') ? 'heading' : el.closest('label,legend,th,[role=columnheader]') ? 'label' : 'text');
  const ATTR = { alt: 'alt', src: 'img-src', srcset: 'img-src', href: 'href', id: 'id', for: 'id', headers: 'id', 'aria-labelledby': 'id', 'aria-describedby': 'id', 'aria-controls': 'id', value: 'value', placeholder: 'value' };
  const out = [];
  const push = (el, kind, k, use) => { const o = owner(el); out.push({ kind, k, use, cmp: o.cmp, inst: o.inst, repeated: !!o.item }); };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const el = n.parentElement;
    if (!el || el.closest('script,style')) continue;
    const t = n.nodeValue;
    for (const m of t.matchAll(/zq(\d+)q/g)) push(el, 'text', Number(m[1]), textUse(el));
    for (const m of t.matchAll(/\b(19\d\d)\b/g)) push(el, 'date', Number(m[1]) - 1901, textUse(el));
    for (const m of t.replace(/(\d),(\d)/g, '$1$2').matchAll(/(?<![\d.])(7\d{3})(?![\d])/g)) push(el, 'num', Number(m[1]) - 7001, textUse(el));
  }
  for (const el of document.body.querySelectorAll('*')) {
    for (const a of el.attributes) {
      if (a.name.startsWith('data-wrkr')) continue;
      for (const m of a.value.matchAll(/zq(\d+)q/g)) {
        let use = ATTR[a.name] ?? (a.name === 'style' && /url\(/.test(a.value) ? 'img-src' : null);
        if (a.name === 'aria-label' || a.name === 'title') use = el.matches(CONTROL) ? 'name' : 'text';
        if (use === 'img-src' && !el.matches('img,source,image') && a.name !== 'style') use = 'attr';
        push(el, 'text', Number(m[1]), use ?? 'attr');
      }
    }
  }
  return out;
}

// Hits -> uses: [{ endpoint, path, cmp, use, repeated, n }]
export function usesOf(hits, plan) {
  const byKind = new Map(plan.fields.map((f) => [`${f.kind === 'url' ? 'text' : f.kind}:${f.k}`, f]));
  const uses = new Map();
  for (const h of hits) {
    const f = byKind.get(`${h.kind}:${h.k}`);
    if (!f) continue;
    const key = `${f.endpoint}|${f.path}|${h.cmp}|${h.use}`;
    const u = uses.get(key) ?? uses.set(key, { endpoint: f.endpoint, path: f.path, kind: f.kind, cmp: h.cmp, use: h.use, repeated: false, n: 0, insts: new Set() }).get(key);
    u.n++;
    u.insts.add(h.inst);
    u.repeated ||= h.repeated;
  }
  return [...uses.values()].map(({ insts, ...u }) => ({ ...u, instances: insts.size }));
}

export const hitsIn = (page) => page.evaluate(HITS, [OWNER_FN]);

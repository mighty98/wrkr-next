// What a look says about a state, held against the state. A link that is switched off is pale, a button gets darker under the
// pointer, the chosen tab has another colour: a repair can make the text easy to read and take just that away, and no contrast
// says so. So the two builds are opened side by side. What looked different in another state before the repair has to look
// different after it.
//
// The states are those CSS and HTML have, and the classes the project's own code switches on the repaired element. Which of
// two looks is the better one nobody is asked here; only that there were two, and now there is one.
import { inPage, MISSING } from '../cli/find.js';
import { parseColor, ratio, stepLost, toHex } from './color.js';

const UNDER = [['under the pointer', ['hover']], ['with the keyboard on it', ['focus', 'focus-visible', 'focus-within']], ['while it is pressed', ['hover', 'active']]];
/** The attributes HTML and ARIA have for the state of a control. */
const STATES = ['disabled', 'aria-disabled', 'aria-current', 'aria-selected', 'aria-pressed', 'aria-checked', 'aria-expanded', 'aria-invalid'];

/** In page: marks the elements to look at, and says which they are. repaired: [[place, how]]. */
const MARK = (here, repaired) => {
  const list = repaired.map(([place, how]) => here(place, how)), own = list.length;
  for (const e of document.querySelectorAll('a[href], button, input, select, textarea, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=switch], [role=checkbox], [role=radio], [role=option]')) if (!list.includes(e)) list.push(e);
  const path = (e) => { const l = []; for (let x = e; x !== document.documentElement; x = x.parentElement) l.unshift([...x.parentElement.children].indexOf(x)); return l.join(); };
  window.__wrkrLook = list;
  for (const e of list) for (let x = e; x; x = x.parentElement) x.setAttribute('data-wrkr-touch', '');
  const tags = new Map(), which = (e) => { const t = e.localName; if (!tags.has(t)) tags.set(t, [...document.getElementsByTagName(t)]); const l = tags.get(t); return `${t} ${l.indexOf(e)} of ${l.length}`; };
  return list.map((e, i) => (e ? { own: i < own, at: `${e.localName} ${path(e)}`, nth: which(e), name: (e.getAttribute('aria-label') || e.innerText || e.value || '').replace(/\s+/g, ' ').trim().slice(0, 60), shown: e.checkVisibility?.({ visibilityProperty: true }) !== false } : null));
};

/** In page: how each of them is painted, itself and all in it: [{ `where what`: value }]. without: [class or attribute] by element, taken off while it is looked at. */
const PAINT = (without) => window.__wrkrLook.map((el, i) => {
  if (!el) return null;
  const off = without?.[i];
  if (without && !off) return null;
  const had = off && (off.cls ? el.classList.contains(off.cls) : el.hasAttribute(off.attr)), kept = off?.attr && el.getAttribute(off.attr), cls = el.getAttribute('class');
  if (off && !had) return null;
  if (off) { if (off.cls) el.classList.remove(off.cls); else el.removeAttribute(off.attr); }
  const out = {}, clear = (c) => /^(transparent|rgba\(.*, 0\))$/.test(c);
  try {
    for (const [n, e] of [el, ...el.querySelectorAll('*')].entries()) for (const part of ['', '::before', '::after']) {
      const cs = getComputedStyle(e, part || null), at = `${n}${part}`, put = (k, v) => { out[`${at} ${k}`] = v; };
      if (part && ['none', 'normal'].includes(cs.content)) continue;
      if (part) put('content', cs.content);
      if (part || e instanceof SVGElement || e.matches('input, select, textarea') || [...e.childNodes].some((x) => x.nodeType === 3 && x.data.trim())) put('color', cs.color);
      if (e instanceof SVGElement) { put('fill', cs.fill); put('stroke', cs.stroke); }
      put('background', clear(cs.backgroundColor) ? 'none' : cs.backgroundColor);
      if (cs.backgroundImage !== 'none') put('picture behind', cs.backgroundImage);
      for (const s of ['Top', 'Right', 'Bottom', 'Left']) if (parseFloat(cs[`border${s}Width`]) && cs[`border${s}Style`] !== 'none' && !clear(cs[`border${s}Color`])) put(`border ${s.toLowerCase()}`, cs[`border${s}Color`]), put(`border ${s.toLowerCase()} width`, `${cs[`border${s}Style`]} ${cs[`border${s}Width`]}`);
      if (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) && !clear(cs.outlineColor)) put('outline', `${cs.outlineStyle} ${cs.outlineWidth} ${cs.outlineColor}`);
      for (const [k, v, plain] of [['shadow', cs.boxShadow, 'none'], ['line', cs.textDecorationLine, 'none'], ['opacity', cs.opacity, '1'], ['shape', cs.transform, 'none'], ['filter', cs.filter, 'none']]) if (v !== plain) put(k, v);
      put('letters', `${cs.fontWeight} ${cs.fontStyle}`);
    }
  } finally { if (off?.cls) el.setAttribute('class', cls); else if (off) el.setAttribute(off.attr, kept); }
  return out;
});

const solid = (v) => { const c = parseColor(v); return c && (c.a ?? 1) === 1 ? c : null; }, say = (v) => (v === undefined ? 'none' : solid(v) ? toHex(solid(v)) : v);
const differ = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]);
/**
 * Two looks before a repair (at rest, in a state) and the two after it: null when they can still be told apart, or never could;
 * else what told them apart: [{ what, was: [a, b], is: [a, b] }].
 */
export function toldNoMore([a, b], [c, d]) {
  const told = differ(a, b);
  if (!told.length) return null;
  const lost = (k) => { const l = [a, b, c, d].map((x) => solid(x[k])); return l.every(Boolean) && stepLost([l[0], l[1]], [l[2], l[3]]); };
  if (differ(c, d).some((k) => !lost(k))) return null;
  return told.map((k) => ({ what: k.replace(/^\d+(::\w+)? /, ''), was: [say(a[k]), say(b[k])], is: [say(c[k]), say(d[k])] }));
}
/** The same thing said once: a border has four sides. */
const words = (l) => [...new Set(l.map((x) => { const [a, b] = x.was, [c, d] = x.is, n = [solid(a), solid(b), solid(c), solid(d)]; return `${x.what.replace(/ (top|right|bottom|left)( width)?$/, '$2')} ${a} became ${b}, now ${c === d ? `both are ${c}` : `${c} becomes ${d}`}${c !== d && n.every(Boolean) ? ` (${ratio(n[0], n[1]).toFixed(2)}:1 apart, now ${ratio(n[2], n[3]).toFixed(2)}:1 and the other way round)` : ''}`; }))].slice(0, 3).join('; ');

/**
 * wanted: [{ id, page, place, but, switched }] repaired elements (find.js; switched: the classes the code puts on it under a
 * condition). pages: where all controls are looked at too. open: (url, page) -> { page, close }. before, after: the addresses of the
 * two builds. -> { lost: [{ id | null, page, name, why, colours: [as they are after] }], unseen: Map page -> why }.
 */
export async function looksLost(wanted, { before, after, open, pages, end = Infinity }) {
  const lost = [], unseen = new Map();
  for (const key of pages) {
    if (Date.now() > end) { unseen.set(key, 'the time of the whole run was over'); continue; }
    const mine = wanted.filter((w) => w.page === key), sides = [];
    try {
      for (const [url, built] of [[before, false], [after, true]]) {
        const { page, close } = await open(url, key);
        try {
          await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation:none!important}' });
          const list = await inPage(page, MARK, mine.map((w) => [w.place, { built, but: w.but ?? [] }])), looks = { list, rest: await page.evaluate(PAINT, null), in: new Map() };
          for (const cls of new Set(mine.flatMap((w) => w.switched ?? []))) looks.in.set(`\`${cls}\``, await page.evaluate(PAINT, list.map((_, i) => (mine[i]?.switched?.includes(cls) ? { cls } : null))));
          for (const attr of STATES) looks.in.set(attr, await page.evaluate(PAINT, list.map(() => ({ attr }))));
          const cdp = await page.context().newCDPSession(page);
          await cdp.send('DOM.enable'); await cdp.send('CSS.enable');
          const { root } = await cdp.send('DOM.getDocument', { depth: 0 }), { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '[data-wrkr-touch]' });
          for (const [when, forcedPseudoClasses] of UNDER) { for (const nodeId of nodeIds) await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses }); looks.in.set(when, await page.evaluate(PAINT, null)); }
          sides.push(looks);
        } finally { await close(); }
      }
    } catch (e) { unseen.set(key, String(e.message ?? e).split('\n')[0]); continue; }
    const [was, is] = sides;
    for (const [i, w] of mine.entries()) if (!was.list[i] || !is.list[i]) unseen.set(`${w.id} ${key}`, MISSING);
    // (A control nobody repaired is the same one of all with its tag, while there are as many as there were; else the one that stands in the same place.)
    const there = new Map(is.list.flatMap((x, j) => (x && !x.own ? [[x.nth, j], [x.at, j]] : [])));
    for (const [i, x] of was.list.entries()) {
      const j = i < mine.length ? i : there.get(x?.nth) ?? there.get(x?.at);
      if (!x || !x.shown || !is.list[j]) continue;
      for (const [when, l] of was.in) {
        const a = was.rest[i], b = l[i], c = is.rest[j], d = is.in.get(when)?.[j];
        if (!b || !d) continue;
        // (Of a class or an attribute that is on it, the look without it is the other state.)
        const off = !UNDER.some(([t]) => t === when), no = off ? toldNoMore([b, a], [d, c]) : toldNoMore([a, b], [c, d]);
        if (!no) continue;
        lost.push({ id: mine[i]?.id ?? null, page: key, name: x.name, colours: [...new Set(no.flatMap((y) => y.is))],
          why: off ? `the state ${when} cannot be seen any more: ${words(no)}` : `${when} it cannot be told from how it is at rest any more, or only the wrong way round: ${words(no)}` });
        break;
      }
    }
  }
  return { lost, unseen };
}

/** The classes on an element that its tag in the source names, but not as always there: `class:is-off={...}`, `[class.off]`, `open ? 'is-open' : ''`. */
export function switchedOn(tag, excerpt) {
  const always = new Set([...tag.matchAll(/(?<![\w:.[\]-])class(?:Name)?\s*=\s*(["'])([^]*?)\1/g)].flatMap((m) => m[2].replace(/\{[^{}]*\}/g, ' ').split(/\s+/)));
  const on = /^<[^>]*?\sclass="([^"]*)"/.exec(excerpt ?? '')?.[1].split(/\s+/).filter(Boolean) ?? [];
  return on.filter((c) => !always.has(c) && tag.split(/[^\w-]+/).includes(c));
}

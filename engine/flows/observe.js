// In-page observer for flows, installed as an init script (before any page
// script runs), so everything from page start is seen.
//
// It records, with performance.now() timestamps:
//   inputs   every trusted user input event (key, pointer, wheel, touch)
//   submits  every `submit` event (form path, whether a script cancelled it)
//   shown    text-bearing elements that became visible, and when
//   hidden   text-bearing elements that stopped being visible or were removed,
//            when, and in what kind of task: inside a timer / animation-frame
//            callback ('timer'), or anything else ('other': event handlers,
//            promise continuations, parser)
//
// "Text-bearing" = an element with a non-blank text node child: the unit a
// reader sees appear and disappear. Visibility = Element.checkVisibility with
// opacity and visibility, and a non-empty box.
//
// Timer attribution: setTimeout, setInterval and requestAnimationFrame
// callbacks are wrapped; pending mutation records are taken before the
// callback runs (they belong to whatever ran earlier) and right after it (they
// are the callback's own), with MutationObserver.takeRecords, so attribution
// is exact for synchronous DOM changes. Changes that happen later without a
// mutation (a CSS transition fading an element out) are not seen.
//
// Paths are the same CSS paths engine/sr's agent reports for Orca's caret and
// focus (tag:nth-of-type chain, stopping at an id), so a step of any persona
// can be tied to the same element.

export const PATH_FN = `(el) => {
  const parts = [];
  for (let e = el; e && e.nodeType === 1 && parts.length < 12; e = e.parentElement) {
    let s = e.localName;
    // (getAttribute: a form's .id can be a control named "id".)
    const id = e.getAttribute('id');
    if (id) { parts.unshift(s + '#' + CSS.escape(id)); break; }
    const sib = e.parentElement ? [...e.parentElement.children].filter((c) => c.localName === e.localName) : [];
    if (sib.length > 1) s += ':nth-of-type(' + (sib.indexOf(e) + 1) + ')';
    parts.unshift(s);
  }
  return parts.join(' > ');
}`;

const VISIBLE_FN = `(el) => {
    if (!el.isConnected || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }`;

// The same paths, where many are asked for at once and the page stands still meanwhile: the numbers of an element's
// children are counted once, not once for each child. Kept for one turn of the page only.
const PATHS_FN = `(() => {
  let known = null;
  const numbers = (parent) => {
    let m = known.get(parent);
    if (!m) { const n = {}; m = new Map(); for (const c of parent.children) { const t = c.localName; m.set(c, n[t] = (n[t] ?? 0) + 1); } m.n = n; known.set(parent, m); }
    return m;
  };
  return (el) => {
    if (!known) { known = new Map(); queueMicrotask(() => { known = null; }); }
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && parts.length < 12; e = e.parentElement) {
      const id = e.getAttribute('id');
      if (id) { parts.unshift(e.localName + '#' + CSS.escape(id)); break; }
      const m = e.parentElement && numbers(e.parentElement);
      parts.unshift(m && m.n[e.localName] > 1 ? e.localName + ':nth-of-type(' + m.get(e) + ')' : e.localName);
    }
    return parts.join(' > ');
  };
})()`;

/** Only what an element is called and whether it can be seen, for who does not need the record of what came and went. */
export const EYES_SCRIPT = `window.__flows ??= { pathOf: ${PATHS_FN}, isVisible: ${VISIBLE_FN} };`;

export const OBSERVER_SCRIPT = `(() => {
  if (window.__flows) return;
  const pathOf = ${PATH_FN};
  const now = () => performance.now();
  const F = window.__flows = { inputs: [], submits: [], shown: [], hidden: [], ctx: null, pathOf, listeners: window.__flowsListeners };
  for (const type of ['keydown', 'pointerdown', 'mousedown', 'touchstart', 'wheel']) {
    addEventListener(type, (e) => { if (e.isTrusted) F.inputs.push({ t: now(), type, key: e.key }); }, true);
  }
  // A submit event's cancellation is known after dispatch: read it in a microtask.
  addEventListener('submit', (e) => {
    const rec = { t: now(), form: pathOf(e.target), trusted: e.isTrusted, prevented: false, url: location.href };
    F.submits.push(rec);
    queueMicrotask(() => { rec.prevented = e.defaultPrevented; });
  }, true);

  const ownText = (el) => {
    let s = '';
    for (const n of el.childNodes) if (n.nodeType === 3) s += n.data;
    return s.replace(/\\s+/g, ' ').trim();
  };
  const isVisible = ${VISIBLE_FN};
  F.isVisible = isVisible;
  F.ownText = ownText;
  // element -> { since, text, path }
  const live = new Map();
  const textEls = (root) => {
    const out = [];
    if (root.nodeType !== 1) return out;
    if (ownText(root)) out.push(root);
    for (const el of root.querySelectorAll('*')) if (ownText(el)) out.push(el);
    return out;
  };
  // Visually hidden text (a 1 px clipped box, for screen readers) is not on screen.
  const onScreen = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
  const show = (el, t) => { if (!live.has(el) && isVisible(el)) { const rec = { since: t, text: ownText(el).slice(0, 200), path: pathOf(el), onScreen: onScreen(el) }; live.set(el, rec); F.shown.push({ t, text: rec.text, path: rec.path }); } };
  const hide = (el, t, how, ctx) => {
    const rec = live.get(el);
    if (!rec) return;
    live.delete(el);
    F.hidden.push({ t, since: rec.since, text: rec.text, path: rec.path, how, ctx: ctx ?? 'other', onScreen: rec.onScreen });
  };
  const process = (records, ctx) => {
    if (!records.length) return;
    const t = now();
    const touched = new Set();
    let removed = false;
    for (const r of records) {
      if (r.type === 'childList') {
        if (r.removedNodes.length) removed = true;
        for (const n of r.removedNodes) if (n.nodeType === 3 && r.target.nodeType === 1) touched.add(r.target);
        for (const n of r.addedNodes) {
          if (n.nodeType === 1) touched.add(n);
          else if (n.nodeType === 3 && r.target.nodeType === 1) touched.add(r.target);
        }
      } else if (r.type === 'characterData') {
        if (r.target.parentElement) touched.add(r.target.parentElement);
      } else if (r.target.nodeType === 1) touched.add(r.target);
    }
    if (removed) for (const [e] of [...live]) if (!e.isConnected) hide(e, t, 'removed', ctx);
    for (const root of touched) {
      if (!root.isConnected) continue;
      for (const el of textEls(root)) {
        if (isVisible(el)) show(el, t);
        else hide(el, t, 'hidden', ctx);
      }
    }
  };
  const mo = new MutationObserver((records) => process(records, 'other'));
  const flush = (ctx) => process(mo.takeRecords(), ctx);
  F.flush = () => flush('other');
  const start = () => {
    mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    const t = now();
    if (document.body) for (const el of textEls(document.body)) show(el, t);
  };
  if (document.documentElement) start(); else addEventListener('DOMContentLoaded', start, { once: true });
  // Elements present at parse time become visible as styles load.
  addEventListener('load', () => { F.loadAt = now(); flush('other'); const t = now(); for (const el of textEls(document.body)) show(el, t); }, { once: true });

  const wrapTimer = (orig) => function (cb, ...rest) {
    if (typeof cb !== 'function') return orig.call(this, cb, ...rest);
    const w = function (...a) {
      flush('other');
      const prev = F.ctx; F.ctx = 'timer';
      try { return cb.apply(this, a); } finally { flush('timer'); F.ctx = prev; }
    };
    return orig.call(this, w, ...rest);
  };
  // Link activations that will navigate (the page did not cancel them). With
  // F.hold set (screen-reader runs, where the harness reads goals from this
  // document), such navigations and submissions are held: recorded, then
  // cancelled, so the page stays to be read.
  F.navigations = [];
  F.hold = false;
  addEventListener('click', (e) => {
    const a = e.target.closest?.('a[href]');
    if (!a || e.defaultPrevented) return;
    F.navigations.push(a.href);
    if (F.hold && a.href.split('#')[0] !== location.href.split('#')[0]) e.preventDefault();
  });
  addEventListener('submit', (e) => { if (F.hold && !e.defaultPrevented) e.preventDefault(); });
  // Windows the page opens (window.open), for goals seen without Playwright.
  F.opened = [];
  const open = window.open;
  window.open = function (url, ...rest) { try { F.opened.push(new URL(url, location.href).href); } catch {} return open.call(this, url, ...rest); };
  window.setTimeout = wrapTimer(window.setTimeout);
  window.setInterval = wrapTimer(window.setInterval);
  window.requestAnimationFrame = wrapTimer(window.requestAnimationFrame);

  // Effects since a mark: what a persona's action did to the page. Shown and
  // hidden come from comparing the visible text-bearing elements before and
  // after (style-only changes such as :hover rules cause no mutation).
  const visibleNow = () => { const out = new Map(); if (document.body) for (const el of textEls(document.body)) if (isVisible(el)) out.set(el, ownText(el).slice(0, 200)); return out; };
  F.visibleNow = visibleNow;
  let marks = 0;
  const marked = new Map();
  F.mark = () => {
    flush('other');
    const id = ++marks;
    marked.set(id, visibleNow());
    return { id, t: now(), url: location.href, opened: F.opened.length, navs: F.navigations.length, focus: document.activeElement && document.activeElement !== document.body ? pathOf(document.activeElement) : null, submits: F.submits.length };
  };
  F.effects = (m) => {
    flush('other');
    const before = marked.get(m.id) ?? new Map();
    const after = visibleNow();
    // fresh: the text itself was not on screen before (not a re-render of the same words).
    const beforeTexts = new Set(before.values());
    const shown = [...after].filter(([el]) => !before.has(el)).map(([el, text]) => ({ path: pathOf(el), text, fresh: !beforeTexts.has(text) }));
    const hidden = [...before].filter(([el]) => !after.has(el)).map(([el, text]) => ({ path: el.isConnected ? pathOf(el) : null, text }));
    return {
      url: location.href !== m.url ? location.href : null,
      shown, hidden,
      opened: F.opened.slice(m.opened ?? 0),
      submits: F.submits.slice(m.submits).map(({ form, prevented, trusted }) => ({ form, prevented, trusted })),
      focus: document.activeElement && document.activeElement !== document.body ? pathOf(document.activeElement) : null,
    };
  };
})();`;

// Listener registry: which elements have click / hover listeners of their own.
export const LISTENERS_SCRIPT = `(() => {
  if (window.__flowsListeners) return;
  const reg = window.__flowsListeners = { click: new WeakSet(), hover: new WeakSet() };
  const CLICK = new Set(['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup']);
  const HOVER = new Set(['mouseover', 'mouseenter', 'pointerover', 'pointerenter']);
  const add = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, ...rest) {
    if (this instanceof Element) { if (CLICK.has(type)) reg.click.add(this); if (HOVER.has(type)) reg.hover.add(this); }
    return add.call(this, type, ...rest);
  };
})();`;

/** Install the observer in a context (applies to pages opened afterwards). */
export async function observe(context) {
  await context.addInitScript({ content: LISTENERS_SCRIPT });
  await context.addInitScript({ content: OBSERVER_SCRIPT });
}

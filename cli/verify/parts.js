// What a page is made of: the document, and the trees of their own that web components keep in it (shadow DOM). A person
// sees one page and presses whatever is in it, so everything here that looks for an element, reads words or presses goes
// through this. A place in such a tree is written `host >> place in it`, which Playwright understands as well.
//
// What cannot be read from here is named (`unread`): two versions that differ only there look the same.

/** In page, before the app: window.__wrkrParts. */
const PARTS = () => {
  const IN = ' >> ', shut = new WeakSet(), attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (how) { const root = attach.apply(this, arguments); if (how?.mode === 'closed') shut.add(this); return root; };
  let known = null;   // for one turn of the page: it stands still meanwhile
  const short = (t) => { try { const u = new URL(t, document.baseURI); return t && u.host ? u.host + u.pathname : ''; } catch { return ''; } };
  const boxed = (e) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const words = (e) => {
    if (e.nodeType === 3) return e.data.trim() ? [e.data] : [];
    if (e.nodeType !== 1) return [];
    const { display } = getComputedStyle(e);
    return display === 'none' ? [] : display === 'contents' ? [...e.childNodes].flatMap(words) : e.checkVisibility() ? [e.innerText ?? ''] : [];
  };
  const P = window.__wrkrParts = {
    /** The document and every tree in it that is open, the outer ones first. */
    roots() {
      if (known) return known;
      const out = [document];
      for (const r of out) for (const e of r.querySelectorAll('*')) if (e.shadowRoot) out.push(e.shadowRoot);
      queueMicrotask(() => { known = null; });
      return (known = out);
    },
    all: (what) => P.roots().flatMap((r) => [...r.querySelectorAll(what)]),
    /** What an element is written in; and what it is shown in, which is where its events go too: a component may put it into a slot of its own. */
    over: (e) => e.parentElement ?? e.getRootNode().host ?? null,
    up: (e) => e.assignedSlot ?? P.over(e),
    /** Is it that element, or shown in it? */
    holds(e, inner) { for (let x = inner; x; x = P.up(x)) if (x === e) return true; return false; },
    /** What lies on top at a point of the screen, in whatever tree. */
    met(x, y) { let e = document.elementFromPoint(x, y); while (e?.shadowRoot) { const inner = e.shadowRoot.elementFromPoint(x, y); if (!inner || inner === e || inner.getRootNode() !== e.shadowRoot) break; e = inner; } return e; },
    /** The element at a place, or null. */
    find(place) { let e = null; for (const p of place.split(IN)) { e = (e ? e.shadowRoot : document)?.querySelector(p); if (!e) return null; } return e; },
    /** The words a person sees, a line for each row. (innerText has only the document's own.) */
    text: () => [document.body?.innerText ?? '', ...P.roots().slice(1).flatMap((r) => [...r.childNodes].flatMap(words))].join('\n'),
    /** The same words one by one, each with the element it is written in. */
    texts: () => P.roots().flatMap((r) => { const out = [], w = document.createTreeWalker(r, NodeFilter.SHOW_TEXT); while (w.nextNode()) { const { data, parentElement } = w.currentNode, e = parentElement ?? r.host; if (data.trim() && e?.checkVisibility({ visibilityProperty: true })) out.push([data, e]); } return out; }),
    /** Gives of an element where it stands, counted from the nearest one with an id. For all of a page: the elements beside each other are counted once. */
    places() {
      const nth = new Map(), known = new Map(), at = (e) => {
        if (!nth.has(e)) { const n = new Map(); for (const x of e.parentNode?.children ?? [e]) { n.set(x.localName, (n.get(x.localName) ?? 0) + 1); nth.set(x, n.get(x.localName)); } }
        if (!known.has(e)) { const up = P.over(e); known.set(e, e.id ? `#${e.id}` : `${up ? `${at(up)}${e.parentElement ? ' > ' : IN}` : ''}${e.localName}:${nth.get(e)}`); }
        return known.get(e);
      };
      return at;
    },
    /**
     * Gives of an element how it looks, as a word that is the same for all that look the same: everything the style of the
     * page says of it and of what is drawn around it alone. The browser is asked once for all that no selector of the page
     * tells apart. (Computed, not used values: how wide it came out is not how it looks.)
     */
    looks() {
      const own = window.__wrkrOwn ?? ((t) => t), said = [], names = new Set(['class', 'style']), states = new Set(), known = new Map(), kinds = new Map(), words = new Map();
      let hidden = false;   // a style from elsewhere, which nobody may read: then every attribute may count
      const read = (rules) => { for (const r of rules) { if (r.selectorText) said.push(r.selectorText); if (r.cssRules) read(r.cssRules); } };
      for (const root of P.roots()) for (const s of [...root.styleSheets, ...root.adoptedStyleSheets ?? []]) try { read(s.cssRules); } catch { hidden = true; }
      const all = said.join('\n');
      for (const [, n] of all.matchAll(/\[\s*([\w-]+)/g)) names.add(n);
      if (/#[\w-]/.test(all)) names.add('id');
      for (const [p] of all.matchAll(/(?<!:):[\w-]+(?:\([^()]*\))?/g)) states.add(p);
      const is = (e, p) => { try { return e.matches(p); } catch { return false; } };
      const kind = (e) => {
        if (!known.has(e)) { const up = P.over(e), k = JSON.stringify([up && kind(up), e.localName, e.disabled, [...e.attributes].filter((a) => hidden || names.has(a.name)).map((a) => [a.name, a.value]), [...states].filter((p) => is(e, p))]); if (!kinds.has(k)) kinds.set(k, kinds.size); known.set(e, kinds.get(k)); }
        return known.get(e);
      };
      const drawn = (e) => {
        const k = kind(e);
        // (Of what a style puts before and behind it only used values can be had: those counted in pixels are left out.)
        if (!words.has(k)) words.set(k, own([...[...e.computedStyleMap()].filter(([n]) => !n.startsWith('--')).map(([n, v]) => `${n}:${v.join()}`), ...['::before', '::after'].flatMap((p) => { const s = getComputedStyle(e, p); return s.content === 'none' || s.content === 'normal' ? [] : [...s].map((n) => `${p} ${n}:${s.getPropertyValue(n)}`).filter((x) => !/--|\dpx/.test(x)); })].join(';')));
        return words.get(k);
      };
      return (e) => {
        const l = [drawn(e)];
        for (let x = e, up; (up = x.parentElement) && up !== document.body && up.childElementCount === 1 && up.textContent.trim() === x.textContent.trim(); x = up) l.push(drawn(up));
        let h = 0; for (const c of l.join('|')) h = (h * 31 + c.charCodeAt(0)) | 0;
        return (h >>> 0).toString(36);
      };
    },
    /** What is there to be seen and is not read: [{ what, name }]. */
    unread() {
      const what = { iframe: 'a frame', frame: 'a frame', canvas: 'a drawing', video: 'a film', object: 'an embedded file', embed: 'an embedded file' }, own = window.__wrkrOwn ?? ((t) => t), out = [];
      for (const e of P.all('*')) {
        const is = what[e.localName] ?? (shut.has(e) ? 'a closed component' : e.localName === 'img' && e.currentSrc.startsWith('blob:') ? 'a picture made by the page' : null);
        if (is && boxed(e)) out.push({ what: is, name: own(e.getAttribute('aria-label') || e.getAttribute('title') || e.getAttribute('alt') || e.id || (shut.has(e) ? `<${e.localName}>` : short(e.src || e.data))) });
      }
      return out;
    },
  };
  const F = window.__flows, inner = F.pathOf;
  F.pathOf = (e) => { const { host } = e.getRootNode(); return host ? `${F.pathOf(host)}${IN}${inner(e)}` : inner(e); };
};
export const PARTS_SCRIPT = `(${PARTS})();`;

/** What was not read, each once, with the places it was seen at: what stood there when the changed code had run comes first, for what that code does may only show in there. list: [{ what, name, at, ran }]. */
export function unreadOf(list) {
  const by = new Map();
  for (const { what, name, at, ran } of list) { const k = `${what} ${name}`, x = by.get(k) ?? by.set(k, { what, name, at: [], ran: false }).get(k); if (!x.at.includes(at)) x.at.push(at); x.ran ||= ran; }
  return [...by.values()].sort((a, b) => b.ran - a.ran);
}
/** The same in words, or null: so many are named, and how many more there are. */
export const unreadText = (list, most = list.length) => (list.length ? `${list.slice(0, most).map((x) => `${x.what}${x.name ? ` (${x.name})` : ''} on ${x.at[0]}${x.at.length > 1 ? ` and ${x.at.length - 1} more page${x.at.length > 2 ? 's' : ''}` : ''}`).join(', ')}${list.length > most ? ` and ${list.length - most} more` : ''} ${list.length === 1 ? 'was' : 'were'} not looked into` : null);

// What a person can get at. A click where something else lies on top goes to what lies on top: a tutorial, a question
// about cookies, a menu that is open. So a thing that is covered is not offered and not clicked, and what covers it is
// the thing to deal with first; it is on the page like anything else. What only a machine can press would also bring
// out differences nobody can see.

/** In page, before the app: window.__wrkrTouch. */
const TOUCH = () => {
  const root = (el) => { const r = el.getRootNode(); return r.elementFromPoint ? r : document; };
  /** Does what is met at a point answer for this element? What is in it, and a label of it, does. */
  const answers = (hit, el) => !!hit && (hit === el || el.contains(hit) || [...(el.labels ?? [])].some((l) => l.contains(hit)));
  const on = (x, y) => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight;
  // the middle first, as anybody would; then somewhere else on it, when only a part shows
  const SPOTS = [[0.5, 0.5], [0.5, 0.25], [0.5, 0.75], [0.25, 0.5], [0.75, 0.5], [0.1, 0.1], [0.9, 0.1], [0.1, 0.9], [0.9, 0.9]];
  /** Everywhere one can press is the same layer: what does that cover, whatever is farther down the page? */
  const layer = () => {
    const hits = SPOTS.map(([a, b]) => document.elementFromPoint(innerWidth * a, innerHeight * b));
    let top = null;
    for (let e = hits[0]; e; e = e.parentElement) if (getComputedStyle(e).position === 'fixed' || e.matches('dialog:modal')) top = e;
    return top && hits.every((h) => h && top.contains(h)) ? top : null;
  };
  window.__wrkrTouch = {
    /**
     * Where to press an element: { x, y }; or { by }: what lies on it; or null: nothing of it is here to be pressed. A bar
     * that stays where it is while the page moves lies on whatever is under it just now: a person moves the page. So what is
     * covered is asked again in the middle of the screen, and the page is put back. here: it stands there already.
     */
    spot(el, here = false) {
      const at = this.at(el);
      if (here || (at && !at.by)) return at;
      const were = [];
      for (let e = el.parentNode; e; e = e.parentNode ?? e.host) if (e.scrollTo && (e.scrollHeight > e.clientHeight || e.scrollWidth > e.clientWidth)) were.push([e, e.scrollLeft, e.scrollTop]);
      if (!were.length) return at;
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const then = this.at(el);
      for (const [e, left, top] of were) e.scrollTo({ left, top, behavior: 'instant' });
      return then && !then.by ? { x: NaN, y: NaN } : at;
    },
    at(el) {
      let by = null, seen = false;
      for (const [a, b] of SPOTS) for (const r of el.getClientRects()) {
        const x = r.x + r.width * a, y = r.y + r.height * b;
        if (!r.width || !r.height || !on(x, y)) continue;
        seen = true;
        const hit = root(el).elementFromPoint(x, y);
        if (answers(hit, el)) return { x, y };
        by ??= hit;
      }
      if (seen) return by ? { by } : null;
      const top = layer();   // not on the screen: nobody scrolls to it under something that fills the screen
      return top && !top.contains(el) ? { by: top } : { x: NaN, y: NaN };
    },
    /** Of these paths, those that are covered, and those that lie in what covers: { covered, over, by: what covers, as text }. */
    sort(paths) {
      const covered = [], by = new Set(), els = new Map();
      for (const p of paths) { let el = null; try { el = document.querySelector(p); } catch { /* no element's path: a key */ } if (el) els.set(p, el); }
      for (const [p, el] of els) { const s = this.spot(el); if (!s || s.by) { covered.push(p); if (s?.by) by.add(s.by); } }
      // what covers is the whole of it: up to where it no longer holds something that is covered
      const under = covered.map((p) => els.get(p)), whole = [...by].map((e) => { let t = e; while (t.parentElement && t.parentElement !== document.body && !under.some((u) => t.parentElement.contains(u))) t = t.parentElement; return t; });
      const gone = new Set(covered);
      const says = (e) => `<${e.localName}${e.id ? ` id="${e.id}"` : ''}>${(e.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)}`;
      return { covered, by: [...new Set(whole)].map(says), over: [...els].filter(([p, el]) => !gone.has(p) && whole.some((w) => w.contains(el))).map(([p]) => p) };
    },
  };
};
export const TOUCH_SCRIPT = `(${TOUCH})();`;

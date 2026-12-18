// In-page collector: what a sighted user sees, read from the rendered page only.
// Serialized into the page by page.evaluate, so it must be self-contained.
//
// Returns text runs (one per visible text node: its line fragments in page
// coordinates and its computed text style), visible images (img, svg, canvas,
// video, CSS background images on elements without text), and the block
// containers they sit in. Every element referred to is tagged with
// data-vs="<index>" so the accessibility tree can be joined to it later
// (engine/visual/ax.js); cleanup() removes the tags.
export function collect() {
  const ATTR = 'data-vs';
  const els = [];
  const elIndex = new Map();
  const tag = (el) => {
    let i = elIndex.get(el);
    if (i === undefined) {
      i = els.length;
      elIndex.set(el, i);
      els.push(el);
      el.setAttribute(ATTR, String(i));
    }
    return i;
  };
  const sx = window.scrollX, sy = window.scrollY;
  const docW = Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0);
  const docH = Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0);
  const cs = (el) => getComputedStyle(el);
  const parentOf = (el) => el.parentElement ?? el.getRootNode()?.host ?? null;

  // Visible area of an element after clipping by ancestors (overflow, clip,
  // clip-path), in page coordinates. Fixed-position ancestors stop the walk
  // (their content is positioned against the viewport).
  const clipCache = new Map();
  const clipOf = (el) => {
    if (!el || el === document.documentElement || el === document.body) return { x0: 0, y0: 0, x1: docW, y1: docH };
    if (clipCache.has(el)) return clipCache.get(el);
    const s = cs(el);
    let c = s.position === 'fixed' ? { x0: -Infinity, y0: -Infinity, x1: Infinity, y1: Infinity } : clipOf(parentOf(el));
    const clips = s.overflowX !== 'visible' || s.overflowY !== 'visible' || (s.clip && s.clip !== 'auto') || (s.clipPath && s.clipPath !== 'none');
    if (clips) {
      const r = el.getBoundingClientRect();
      c = { x0: Math.max(c.x0, r.left + sx), y0: Math.max(c.y0, r.top + sy), x1: Math.min(c.x1, r.right + sx), y1: Math.min(c.y1, r.bottom + sy) };
      if (s.clip && s.clip !== 'auto' && /rect\(\s*0(px)?[ ,]+0(px)?[ ,]+0(px)?[ ,]+0(px)?\s*\)/.test(s.clip)) c = { x0: 0, y0: 0, x1: 0, y1: 0 };
    }
    clipCache.set(el, c);
    return c;
  };
  // Fraction of a rect that is visible inside the clip.
  const visibleRect = (r, clip) => {
    const x0 = Math.max(r.left + sx, clip.x0), y0 = Math.max(r.top + sy, clip.y0);
    const x1 = Math.min(r.right + sx, clip.x1), y1 = Math.min(r.bottom + sy, clip.y1);
    if (x1 <= x0 || y1 <= y0) return null;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, full: (x1 - x0) * (y1 - y0) >= 0.5 * r.width * r.height };
  };

  // Nearest block container (display other than inline*/contents).
  const blockCache = new Map();
  const blockOf = (el) => {
    if (blockCache.has(el)) return blockCache.get(el);
    let b = el;
    while (b && b !== document.body) {
      const d = cs(b).display;
      if (!d.startsWith('inline') && d !== 'contents' && d !== 'none') break;
      b = parentOf(b);
    }
    const out = b ?? document.body;
    blockCache.set(el, out);
    return out;
  };
  // Positioned against the viewport (moves with scrolling): fixed, or sticky.
  const floatingCache = new Map();
  const floating = (el) => {
    if (!el || el === document.body || el === document.documentElement) return false;
    if (floatingCache.has(el)) return floatingCache.get(el);
    const p = cs(el).position;
    const v = p === 'fixed' || p === 'sticky' || floating(parentOf(el));
    floatingCache.set(el, v);
    return v;
  };

  const styles = [];
  const styleIndex = new Map();
  const styleOf = (el) => {
    const s = cs(el);
    const st = {
      size: parseFloat(s.fontSize), weight: Number(s.fontWeight) || (s.fontWeight === 'bold' ? 700 : 400),
      italic: s.fontStyle !== 'normal', family: s.fontFamily.split(',')[0].replace(/["']/g, '').trim().toLowerCase(),
      color: s.color, upper: s.textTransform === 'uppercase', deco: s.textDecorationLine !== 'none' ? s.textDecorationLine : '',
      lh: s.lineHeight === 'normal' ? null : parseFloat(s.lineHeight),
    };
    const key = JSON.stringify(st);
    let i = styleIndex.get(key);
    if (i === undefined) { i = styles.length; styleIndex.set(key, i); styles.push(st); }
    return i;
  };

  const blocks = new Map(); // block el -> info
  const blockInfo = (b) => {
    let info = blocks.get(b);
    if (!info) {
      const s = cs(b);
      const before = getComputedStyle(b, '::before');
      let pseudo = null;
      const m = before.content?.match(/^"(.*)"$/s);
      if (m && m[1].trim() && before.display !== 'none' && before.visibility !== 'hidden') pseudo = m[1].trim();
      info = {
        el: tag(b), tag: b.tagName.toLowerCase(), display: s.display, floating: floating(b),
        listStyle: s.display === 'list-item' && s.listStyleType !== 'none' ? s.listStyleType : null,
        pseudo, dir: s.direction,
      };
      blocks.set(b, info);
    }
    return info;
  };

  const runs = [];
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'svg', 'SVG', 'IFRAME', 'OBJECT', 'TEXTAREA', 'SELECT', 'OPTION']);
  const range = document.createRange();
  const walk = (node) => {
    for (const c of node.childNodes) {
      if (c.nodeType === 3) handleText(c);
      else if (c.nodeType === 1 && !SKIP.has(c.tagName)) {
        if (c.shadowRoot) walk(c.shadowRoot);
        walk(c);
      }
    }
  };
  const handleText = (t) => {
    if (!t.data.trim()) return;
    const p = t.parentElement;
    if (!p || SKIP.has(p.tagName) || p.closest('svg')) return;
    if (!p.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
    range.selectNodeContents(t);
    const clip = clipOf(p);
    const rects = [];
    for (const r of range.getClientRects()) {
      if (r.width < 1 || r.height < 1) continue;
      const v = visibleRect(r, clip);
      if (v && v.full) rects.push([r.left + sx, r.top + sy, r.width, r.height].map((x) => Math.round(x * 100) / 100));
    }
    if (!rects.length) return;
    // Ordinal among the parent's non-whitespace text nodes (CDP's DOM omits whitespace-only text).
    let ord = 0;
    for (const c of p.childNodes) { if (c === t) break; if (c.nodeType === 3 && c.data.trim()) ord++; }
    const b = blockOf(p);
    runs.push({ i: runs.length, el: tag(p), ord, text: t.data.replace(/\s+/g, ' '), rects, s: styleOf(p), blk: blockInfo(b).el });
  };
  walk(document.body);

  // Visible images: replaced elements and CSS background images on elements with no text.
  const images = [];
  const imgSel = 'img, svg, canvas, video, input[type=image], picture, [role=img]';
  const seen = new Set();
  const addImage = (el, key) => {
    if (seen.has(el)) return;
    seen.add(el);
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return;
    const v = visibleRect(r, clipOf(parentOf(el)));
    if (!v || !v.full) return;
    const b = blockOf(parentOf(el) ?? el);
    images.push({ el: tag(el), key, x: r.left + sx, y: r.top + sy, w: r.width, h: r.height, blk: blockInfo(b).el });
  };
  const allEls = [];
  const gather = (root) => { for (const e of root.querySelectorAll('*')) { allEls.push(e); if (e.shadowRoot) gather(e.shadowRoot); } };
  gather(document.body);
  for (const el of allEls) {
    if (el.matches('input:not([type=hidden]):not([type=image]), select, textarea')) { addImage(el, 'ctl:' + (el.type || el.tagName.toLowerCase())); continue; }
    if (el.matches(imgSel)) {
      if (el.closest('svg') && el.tagName.toLowerCase() !== 'svg') continue;
      if (el.tagName.toLowerCase() === 'svg' && el.parentElement?.closest('svg')) continue;
      if (el.tagName === 'PICTURE') continue;
      const key = el.tagName === 'IMG' ? 'img:' + (el.currentSrc || el.src) : el.tagName.toLowerCase() === 'svg'
        ? 'svg:' + (el.querySelector('use')?.getAttribute('href') ?? el.querySelector('use')?.getAttribute('xlink:href') ?? el.innerHTML.length) : el.tagName.toLowerCase();
      addImage(el, key);
    } else if (!SKIP.has(el.tagName)) {
      const bg = cs(el).backgroundImage;
      if (bg && bg.startsWith('url(') && !el.textContent.trim()) addImage(el, 'bg:' + bg);
    }
  }

  // Element facts used to judge findings (not used to detect them).
  const facts = els.map((el) => {
    const s = cs(el);
    return { tag: el.tagName.toLowerCase(), id: el.id || null, cls: typeof el.className === 'string' ? el.className.slice(0, 80) : null,
      position: s.position, float: s.cssFloat, order: s.order, flexDir: s.display.includes('flex') ? s.flexDirection : null };
  });
  window.__wrkrVisual = els;
  return {
    url: location.href, viewport: { w: innerWidth, h: innerHeight }, doc: { w: docW, h: docH }, dpr: devicePixelRatio,
    styles, runs, images, blocks: [...blocks.values()], facts,
  };
}

export function cleanup() {
  const all = [];
  const gather = (root) => { for (const e of root.querySelectorAll('[data-vs]')) all.push(e); for (const e of root.querySelectorAll('*')) if (e.shadowRoot) gather(e.shadowRoot); };
  gather(document);
  for (const e of all) e.removeAttribute('data-vs');
}

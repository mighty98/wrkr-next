// wrkr DOM checks. Runs inside the page (serialized by page.evaluate), so it
// must stay self-contained. Pushes findings onto window.__wrkr.findings.
export function domChecks() {
  const out = window.__wrkr.findings;
  // WCAG applies to content users can perceive: elements not rendered, hidden
  // from assistive technology (aria-hidden) or inert are out of scope.
  const inScope = (el) => el.checkVisibility?.({ checkVisibilityCSS: true }) !== false
    && !el.closest('[aria-hidden="true"], [inert]');
  // measure: what the check read off the page and holds against the standard: { what, is, needs }. One without it asks somebody.
  const add = (rule, kind, sc, el, { anyway = false, detail, measure } = {}) => {
    if (anyway || inScope(el)) out.push({ rule: `wrkr/${rule}`, kind, sc, el, ...(detail ? { detail } : {}), ...(measure ? { measure } : {}) });
  };
  const norm = (s) => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

  const NATIVE_FOCUSABLE = 'a[href], button, input:not([type=hidden]), select, textarea, summary, iframe, audio[controls], video[controls], [contenteditable=""], [contenteditable="true"]';
  const isFocusable = (el) => el.matches(NATIVE_FOCUSABLE) || (el.hasAttribute('tabindex') && el.tabIndex >= 0);
  const INTERACTIVE_ROLES = ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'textbox', 'combobox', 'slider', 'spinbutton', 'searchbox', 'treeitem'];

  // Accessible name, following accname 1.2: hidden descendants (display:none,
  // visibility:hidden, aria-hidden) don't contribute.
  const shownText = (node) => {
    if (node.nodeType === 3) return node.textContent;
    if (node.nodeType !== 1) return '';
    if (node.getAttribute('aria-hidden') === 'true' || node.checkVisibility?.({ visibilityProperty: true }) === false) return '';
    if (node.nodeName === 'IMG') return node.getAttribute('alt') ?? '';
    // (What a field holds is no text of the page: it can be somebody's own.)
    if (node.nodeName === 'SELECT' || node.nodeName === 'TEXTAREA') return '';
    return [...node.childNodes].map(shownText).join(' ');
  };
  const plain = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
  const idsText = (el, attr) => plain((el.getAttribute(attr) ?? '').split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)?.textContent ?? '').join(' '));
  const nameOf = (el) => plain(el.getAttribute('aria-label')) || idsText(el, 'aria-labelledby') || plain([...el.childNodes].map(shownText).join(' ')) || plain(el.getAttribute('title'));
  const accName = (el) => norm(nameOf(el));
  // The block a piece of inline content belongs to (by computed display).
  const blockOf = (el) => { let e = el.parentElement; while (e && e !== document.body && getComputedStyle(e).display.startsWith('inline')) e = e.parentElement; return e ?? document.body; };
  const textBefore = (el) => {
    const r = document.createRange();
    r.setStart(document.body, 0);
    r.setEndBefore(el);
    return norm(r.toString()).length;
  };
  // How a table cell's text looks: the style of its first text outside links (link styling
  // marks links, not headers; link text only when the cell has nothing else), plus its fill.
  const cellLook = (cell) => {
    const texts = [];
    const tw = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    for (let n = tw.nextNode(); n; n = tw.nextNode()) if (n.textContent.trim()) texts.push(n);
    const n = texts.find((x) => !x.parentElement.closest('a')) ?? texts[0];
    const s = getComputedStyle(n?.parentElement ?? cell);
    const bg = getComputedStyle(cell).backgroundColor;
    return [Number(s.fontWeight) >= 600, s.fontStyle, s.textTransform, /rgba\(0, 0, 0, 0\)|transparent/.test(bg) ? '' : bg].join('|');
  };
  // Does the first row or the first column look like headers: all its cells share a look that
  // no other cell has, and each holds a word (two letters or more)?
  const visualHeaders = (t) => {
    const grid = [...t.rows].map((r) => [...r.cells]);
    // The first column: the cell that starts each row, unless a cell above spans down into it.
    const firstCol = [];
    let covered = 0;
    for (const r of grid) {
      if (covered > 0) { covered--; continue; }
      if (r[0]) { firstCol.push(r[0]); covered = (r[0].rowSpan || 1) - 1; }
    }
    // Compared with the body: the cells in neither the first row nor the first column.
    const edge = new Set([...grid[0], ...firstCol]);
    const body = grid.flat().filter((c) => !edge.has(c) && c.textContent.trim());
    const looks = new Set(body.map(cellLook));
    const header = (cells) => cells.length > 0 && body.length > 0 && cells.every((c) => /\p{L}{2,}/u.test(c.textContent))
      && new Set(cells.map(cellLook)).size === 1 && !looks.has(cellLook(cells[0]));
    // A first row put in <thead> is a header row by the author's own markup.
    if (t.tHead?.rows.length && grid[0]?.every((c) => /\p{L}{2,}/u.test(c.textContent))) return true;
    return header(grid[0]) || header(firstCol);
  };
  // The element holding the nearest words beside el within its block (not in another link).
  const nearText = (el) => {
    const block = blockOf(el);
    for (let e = el; e && e !== block; e = e.parentElement) {
      for (const dir of ['previousSibling', 'nextSibling']) {
        for (let s = e[dir]; s; s = s[dir]) {
          if (s.nodeType === 3 && /\p{L}{2,}/u.test(s.textContent)) return s.parentElement;
          if (s.nodeType !== 1 || s.matches('a, button, script, style')) continue;
          const tw = document.createTreeWalker(s, NodeFilter.SHOW_TEXT);
          for (let n = tw.nextNode(); n; n = tw.nextNode()) if (/\p{L}{2,}/u.test(n.textContent) && !n.parentElement.closest('a')) return n.parentElement;
        }
      }
    }
    return null;
  };
  const ancestors = (el) => { const out = []; for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) out.push(e); return out; };
  // The first visible text node after el (outside it), in document order, that
  // starts below it: text beside it (a second column) is not what it heads.
  const nextTextAfter = (el) => {
    const bottom = el.getBoundingClientRect().bottom;
    const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    tw.currentNode = el;
    const r = document.createRange();
    for (let n = tw.nextNode(); n; n = tw.nextNode()) {
      const p = n.parentElement;
      if (el.contains(n) || !n.textContent.trim() || !p || p.closest('script, style, noscript, template') || p.checkVisibility?.() === false) continue;
      r.selectNodeContents(n);
      if (r.getBoundingClientRect().top < bottom - 2) continue;
      return n;
    }
    return null;
  };

  // What needs understanding is not decided here: the judge is asked (engine/decide/judge.js), with what a person has at that
  // place. rule: the finding this file made of the same element, to which the answer is written.
  // open: why it cannot be asked after all; it is counted as not judged.
  const ask = (q, el, facts, rule, open) => window.__wrkr.toJudge.push({ q, el, facts, ...(rule ? { rule: `wrkr/${rule}` } : {}), ...(open ? { open } : {}) });
  /** Of a text around something: enough to understand it, not a whole page. */
  const ENOUGH = 300;
  const short = (s) => { const t = plain(s); return t.length > ENOUGH ? `${t.slice(0, ENOUGH)}…` : t; };
  /** What stands beside el inside box, nearest first: in its line only (up to the next block or line break), or in all of box. */
  const sides = (el, box, line) => {
    const side = (dir) => {
      let text = '';
      for (let e = el; e && e !== box; e = e.parentElement) for (let s = e[dir]; s; s = s[dir]) {
        const block = s.nodeType === 1 && (s.tagName === 'BR' || !/^(?:inline|contents|none)/.test(getComputedStyle(s).display));
        if (block && line) return text;
        // (Another list inside the item is about other items.)
        const t = s.nodeType === 1 && s.matches('ul, ol, menu') ? '' : block ? ` ${shownText(s)} ` : shownText(s);
        text = dir === 'nextSibling' ? text + t : t + text;
        if (text.length > ENOUGH) return dir === 'nextSibling' ? `${text.slice(0, ENOUGH)}…` : `…${text.slice(-ENOUGH)}`;
      }
      return text;
    };
    return [side('previousSibling'), side('nextSibling')];
  };
  const beside = (el, box, line) => { const [before, after] = sides(el, box, line); return plain(before + after) ? plain(`${before}${shownText(el)}${after}`) : ''; };
  /** The line of text something stands in. Empty when it stands alone. */
  const lineOf = (el) => beside(el, blockOf(el), true);
  /** Where a link goes, without the values in its address: they can be somebody's own. */
  const leadsTo = (a) => {
    let u; try { u = new URL(a.href, document.baseURI); } catch { return a.getAttribute('href'); }
    if (!/^https?:$/.test(u.protocol)) return u.protocol;
    if (u.hash && u.href.split('#')[0] === location.href.split('#')[0]) return `this page, at ${u.hash}`;
    const asks = [...new Set(u.searchParams.keys())];
    return `${u.origin === location.origin ? '' : u.host}${u.pathname}${asks.length ? `?${asks.join('&')}` : ''}`;
  };

  // Headings: skipped levels and a main heading that isn't where it should be.
  const headings = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role=heading]')].map((el) => ({
    el, level: el.getAttribute('role') === 'heading' ? Number(el.getAttribute('aria-level') ?? 2) : Number(el.tagName[1]),
  }));
  /**
   * The heading el stands under: the last one before it whose section el is in. A section ends where the page's own structure
   * says so: with the landmark, the sectioning element or the sectioning root (HTML: a cell, a dialog, a figure and so on) the
   * heading stands in, and so does that of an item of a list. The footer of the page belongs to the page, not to the last heading before it.
   */
  const SECTION = 'article, aside, nav, section, main, dialog, details, fieldset, figure, blockquote, td, th, li, dd, [role=listitem], [role=article], [role=complementary], [role=navigation], [role=region], [role=main], [role=dialog], [role=alertdialog], [role=cell], [role=gridcell]';
  const under = headings.filter((h) => inScope(h.el) && nameOf(h.el)).map((h) => ({ el: h.el, section: h.el.parentElement?.closest(SECTION) }));
  const pageFooter = (el) => { const f = el.closest('footer, [role=contentinfo]'); return f && (f.getAttribute('role') === 'contentinfo' || !f.parentElement.closest('article, aside, main, nav, section')) ? f : null; };
  const headingOver = (el) => {
    let lo = 0, hi = under.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (under[m].el.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) lo = m + 1; else hi = m; }
    const footer = pageFooter(el);
    for (let i = lo - 1; i >= 0; i--) { const { el: h, section } = under[i]; if (!h.contains(el) && (!section || section.contains(el)) && (!footer || footer.contains(h))) return h; }
    return null;
  };
  /** What a person has around el besides its line: heading, item of a list, cell of a table with its headers, landmark. */
  const placeOf = (el) => {
    const li = el.parentElement?.closest('li, dd, dt, [role=listitem]'), over = li?.parentElement?.closest('li');
    const cell = el.parentElement?.closest('td, th'), table = cell?.closest('table'), title = headingOver(el);
    const own = (x) => [...x.childNodes].filter((n) => !(n.nodeType === 1 && n.matches('ul, ol, menu'))).map(shownText).join(' ');
    const heads = cell ? (cell.headers ? idsText(cell, 'headers')
      : [...table.querySelectorAll('th')].filter((th) => th !== cell && th.closest('table') === table && (th.cellIndex === cell.cellIndex || th.parentElement === cell.parentElement)).map(shownText).join(', ')) : '';
    const region = el.parentElement?.closest('nav, main, aside, section[aria-label], section[aria-labelledby], form[aria-label], form[aria-labelledby], [role=navigation], [role=region], [role=dialog]');
    return {
      'item of a list': li ? beside(el, li) : '', 'item above it': over ? short(own(over)) : '',
      'cell of a table': cell ? beside(el, cell) : '', 'headers of that cell': short(heads),
      'rest of its row': cell ? short([...cell.parentElement.cells].filter((c) => c !== cell).map((c) => plain(shownText(c))).filter(Boolean).join(' | ')) : '', 'heading above it': title ? short(nameOf(title)) : '',
      'part of the page': region ? plain(region.getAttribute('aria-label')) || idsText(region, 'aria-labelledby') : '',
    };
  };
  // Neither 1.3.1 nor 2.4.6 requires sequential heading levels (no ACT rule;
  // axe calls it best practice), so these are review items, not WCAG failures.
  let prev = 0;
  for (const h of headings) {
    if (h.level > prev + 1) add('heading-level-skipped', 'review', ['1.3.1', '2.4.6'], h.el);
    prev = h.level;
  }
  const h1 = headings.find((h) => h.level === 1);
  if (h1) {
    const total = norm(document.body.textContent).length || 1;
    if (headings[0] !== h1 || textBefore(h1.el) / total > 0.5) add('main-heading-misplaced', 'review', ['2.4.6', '1.3.1'], h1.el);
  }

  // The page's body text size: the font size most of its visible text has.
  const sizes = new Map();
  const tw = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
  for (let n = tw.nextNode(); n; n = tw.nextNode()) {
    const t = n.textContent.trim().length;
    const p = n.parentElement;
    if (!t || !p || p.closest('script, style, noscript') || p.checkVisibility?.() === false) continue;
    const fs = parseFloat(getComputedStyle(p).fontSize);
    sizes.set(fs, (sizes.get(fs) ?? 0) + t);
  }
  const bodySize = [...sizes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 16;
  // A block whose content is all inline (text, inline elements, <br>): one
  // paragraph-like run of content.
  const INLINE_ONLY = (el) => [...el.querySelectorAll('*')].every((d) => getComputedStyle(d).display.startsWith('inline') || d.tagName === 'BR');
  const blocks = [...document.querySelectorAll('body *')].filter((el) => !el.closest('script, style, noscript, svg, template')
    && /^(block|table-cell|list-item|flow-root)$/.test(getComputedStyle(el).display) && el.checkVisibility?.() !== false && INLINE_ONLY(el));

  // 1.3.1 text styled as a heading but not marked up as one (H42, F2): a
  // short block of text, clearly larger than the body text (1.5x, or 1.2x and
  // bold), not a heading, with more content after it. Whether it heads that
  // content is a judgement: review.
  const NOT_HEADING_CONTEXT = 'h1, h2, h3, h4, h5, h6, [role=heading], a, button, label, legend, caption, th, summary, li, dt, nav, [role=navigation], select, option';
  for (const el of blocks) {
    if (el.closest(NOT_HEADING_CONTEXT) || el.querySelector('a, button, input, select, textarea, img')) continue;
    const text = norm(shownText(el));
    if (!text || text.length > 80 || text.split(' ').length > 12 || /[.,;:]$/.test(text)) continue;
    const cs = getComputedStyle(el);
    const fs = parseFloat(cs.fontSize), bold = Number(cs.fontWeight) >= 600;
    if (!(fs >= 1.5 * bodySize || (fs >= 1.2 * bodySize && bold))) continue;
    // A heading titles something in words: not a price or figure ("Price $ 197.00",
    // "-"), not a caption that runs on from a figure ("acceleration in reporting").
    const words = text.split(' ').filter((w) => /\p{L}{2,}/u.test(w) && !/^(?:price|from|was|now|only|kr|usd|eur|gbp)$/i.test(w.replace(/[^\p{L}]/gu, '')));
    if (!words.length || /^\p{Ll}/u.test(shownText(el).trim())) continue;
    // Seen by sighted users: not visually hidden (sr-only clip, 1px box, transparent).
    const box = el.getBoundingClientRect();
    if (box.width < 4 || box.height < 4 || el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) continue;
    if ([el, ...ancestors(el)].some((x) => { const s = getComputedStyle(x); return (s.clip && s.clip !== 'auto') || /inset\(50%|circle\(0/.test(s.clipPath); })) continue;
    // It titles the content that follows: the next visible text is smaller (a tag such
    // as "Undergraduate" above a larger card title is a label; a page title above a
    // smaller <h2> is a heading).
    const next = nextTextAfter(el);
    if (!next || norm(shownText(blockOf(next))).length < 10 || parseFloat(getComputedStyle(next.parentElement).fontSize) >= fs) continue;
    add('text-styled-as-heading', 'review', ['1.3.1'], el, { detail: `${Math.round(fs)}px${bold ? ' bold' : ''} text on a page whose body text is ${Math.round(bodySize)}px` });
  }

  // 1.3.1 a list written as lines of text (F2-like; H48): two or more
  // consecutive lines of one block (split by <br>), or consecutive sibling
  // blocks, that start with a bullet character, an item number or a small
  // image used as a bullet. Review: the lines may not be a list.
  // Bullets may touch the text; numbers and letters need a space after them ("3.5 m" is not an item).
  const MARKER = /^(?:[•·▪▫◦‣⁃∙○●■□*\-–—>»]\s*|\(?(?:\d{1,2}|[a-h])[.)]\s+)\S/i;
  const BULLET_ALT = /^(bullet|\*|•|-|dot|arrow|list ?bullet)?$/i;
  const smallImg = (n) => n.nodeType === 1 && n.tagName === 'IMG' && n.width <= 24 && n.height <= 24 && BULLET_ALT.test(norm(n.getAttribute('alt')));
  const linesOf = (el) => {
    const lines = [[]];
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 1 && c.tagName === 'BR') lines.push([]);
        else if (c.nodeType === 3) { if (c.textContent.trim()) lines.at(-1).push(c.textContent); }
        else if (smallImg(c)) lines.at(-1).push('• ');
        else if (c.nodeType === 1 && c.checkVisibility?.() !== false) walk(c);
      }
    };
    walk(el);
    return lines.map((l) => l.join('').replace(/\s+/g, ' ').trim()).filter(Boolean);
  };
  const run = (items) => { let best = 0, cur = 0; for (const t of items) { cur = MARKER.test(t) ? cur + 1 : 0; best = Math.max(best, cur); } return best; };
  const NOT_LIST_CONTEXT = 'ul, ol, li, dl, menu, pre, code, [role=list], [role=listitem], select, textarea';
  const listed = new Set();
  const blockSet = new Set(blocks);
  for (const el of blocks) {
    if (el.closest(NOT_LIST_CONTEXT)) continue;
    if (run(linesOf(el)) >= 2) { listed.add(el); add('list-not-marked-up', 'review', ['1.3.1'], el, { detail: 'lines start with a bullet or a number but are not a list' }); }
  }
  for (const parent of new Set(blocks.map((b) => b.parentElement))) {
    if (!parent || parent.closest(NOT_LIST_CONTEXT)) continue;
    // Items must be adjacent: any other shown child (a real list, a table) between two
    // blocks breaks the run, and numbered headings ("1. Overview") are headings, not items.
    const kids = [...parent.children].filter((c) => !c.matches('script, style, template') && c.checkVisibility?.() !== false)
      .map((c) => (blockSet.has(c) && !listed.has(c) && !c.matches('h1, h2, h3, h4, h5, h6, [role=heading]') ? norm(shownText(c)) : ''));
    if (kids.length >= 2 && run(kids) >= 2) add('list-not-marked-up', 'review', ['1.3.1'], parent, { detail: 'consecutive blocks start with a bullet or a number but are not a list' });
  }

  // 2.4.4 link purpose: whether a name says where a link goes, together with what stands around it, is a matter of
  // understanding, in every language. Every link is asked about, also one with a name that looks fine. One without a name
  // is a failure of its own (axe/link-name). role=button makes it a button: 2.4.4 doesn't apply.
  const links = [...document.querySelectorAll('a[href]')].filter((a) => !['button', 'menuitem', 'tab'].includes(a.getAttribute('role')));
  const areas = [...document.querySelectorAll('map[name] area[href]')].filter((a) => [...document.querySelectorAll('img[usemap]')].some((i) => i.useMap === `#${a.closest('map').name}` && inScope(i)));
  const linkName = (a) => (a.tagName === 'AREA' ? plain(a.getAttribute('aria-label')) || plain(a.alt) : nameOf(a));
  // Where the links of one name lead that stand under the same heading, or under none.
  const sameName = new Map(), titles = new Map();
  for (const a of [...links, ...areas]) {
    const n = norm(linkName(a)), h = headingOver(a), l = sameName.get(n) ?? sameName.set(n, new Map()).get(n);
    titles.set(a, h); (l.get(h) ?? l.set(h, new Set()).get(h)).add(a.href.replace(/#.*$/, ''));
  }
  for (const a of [...links.filter(inScope), ...areas]) {
    const name = linkName(a);
    if (!name) continue;
    const same = sameName.get(norm(name)), others = new Set([...same.values()].flatMap((l) => [...l])).size - 1, near = same.get(titles.get(a)).size - 1, line = lineOf(a), title = plain(a.getAttribute('title'));
    // Measured, and not yet a failure: what stands around the link can say where it goes.
    const bare = !/[\p{L}\p{N}]/u.test(name);
    if (bare) add('link-name-not-text', 'review', ['2.4.4', '4.1.2'], a, { detail: `link text "${name}"${others ? `; links with this name lead to ${others} other ${others > 1 ? 'places' : 'place'} on the page` : ''}` });
    ask('link-purpose', a, {
      'name of the link': name, 'text it stands in': line, ...placeOf(a), 'description it refers to': short(`${idsText(a, 'aria-describedby')} ${title !== name ? title : ''}`),
      'leads to': leadsTo(a), 'other links with this name': near ? `lead to ${near} other ${near > 1 ? 'places' : 'place'}${titles.get(a) ? ' under the same heading' : ''}` : '',
      'what was measured': bare ? 'the name has no letter and no digit' : '',
    }, bare ? 'link-name-not-text' : null);
  }

  // 2.2.2 pause, stop, hide (F16): a <marquee> scrolls its content and has no control of its
  // own to pause it. Fail when it moves (scrollamount not 0), repeats without end (no finite
  // loop) and nothing on the page calls its stop(); a finite loop may end within 5 s, and a
  // page control may stop it: review.
  for (const m of document.querySelectorAll('marquee')) {
    if (!norm(m.textContent) && !m.querySelector('img, svg')) continue;
    if (Number(m.getAttribute('scrollamount') ?? 6) === 0) continue;
    const loop = Number(m.getAttribute('loop') ?? -1);
    const handlers = [...document.querySelectorAll('*')].flatMap((e) => [...e.attributes].filter((x) => x.name.startsWith('on')).map((x) => x.value));
    const stoppable = [...handlers, ...[...document.scripts].filter((s) => !s.src).map((s) => s.textContent)].some((t) => /\.stop\s*\(\s*\)/.test(t));
    const endless = !(loop > 0);
    add('moving-content-no-pause', endless && !stoppable ? 'fail' : 'review', ['2.2.2'], m, { detail: `<marquee> scrolls ${endless ? 'without end' : `${loop} times`}${stoppable ? '; a script on the page may stop it' : ' and nothing on the page can pause or stop it'}` });
  }

  // 1.3.1 a list item outside any list (HTML: <li>'s parent is <ul>, <ol> or <menu>; ARIA:
  // listitem needs a list). Shown with a list marker, it presents list structure the
  // browser can't expose (no list, no count): fail. Without a marker, or under a custom
  // element that may slot it into a list, whether structure is lost is a judgement: review.
  for (const li of document.querySelectorAll('li')) {
    if (li.hasAttribute('role')) continue;
    const p = li.parentElement;
    if (!p || p.matches('ul, ol, menu') || ['list', 'directory'].includes(p.getAttribute('role'))) continue;
    if (li.assignedSlot?.closest('ul, ol, menu, [role=list]')) continue;
    const cs = getComputedStyle(li);
    const marker = cs.display === 'list-item' && (cs.listStyleType !== 'none' || cs.listStyleImage !== 'none');
    const custom = p.tagName.includes('-') || !!p.shadowRoot;
    add('list-item-outside-list', marker && !custom ? 'fail' : 'review', ['1.3.1'], li, { detail: `<li> inside <${p.tagName.toLowerCase()}>, not a list${marker ? ', shown with a list marker' : ''}` });
  }

  // Keyboard reachability of pointer listeners is judged by observation
  // (render-checks pointerOnlyControls). Interactive roles the keyboard can't reach:
  for (const el of document.querySelectorAll('[role]')) {
    if (INTERACTIVE_ROLES.includes(el.getAttribute('role')) && !isFocusable(el)) add('role-not-focusable', 'fail', ['2.1.1'], el);
  }
  for (const el of document.querySelectorAll('[tabindex]')) {
    // F44 fails 2.4.3 only when the resulting order doesn't preserve meaning: a judgement.
    if (el.tabIndex > 0) add('positive-tabindex', 'review', ['2.4.3'], el, { measure: { what: 'tabindex', is: el.tabIndex, needs: '0 or none' } });
  }
  // 1.3.5 identify input purpose: fields collecting the user's own data need a
  // valid autocomplete token. Whether a field is about the user ("your email"
  // vs "friend's email") is a judgement, so this is only ever a review item:
  // the keyword match below just nominates candidates for the decision layer.
  // Disabled fields are out of scope.
  const PURPOSES = [
    [/\b(e-?mail)\b/, 'email'], [/\b(phone|tel|mobile)\b/, 'tel'],
    [/\b(full ?name|your name|^name$)\b/, 'name'], [/\b(first ?name|given ?name|forename)\b/, 'given-name'],
    [/\b(last ?name|surname|family ?name)\b/, 'family-name'], [/\b(street|address ?line|address)\b/, 'street-address'],
    [/\b(city|town)\b/, 'address-level2'], [/\b(zip|postal ?code|postcode)\b/, 'postal-code'], [/\bcountry\b/, 'country-name'],
    [/\b(user ?name|login)\b/, 'username'], [/\b(birthday|date of birth|dob)\b/, 'bday'], [/\b(organi[sz]ation|company)\b/, 'organization'],
  ];
  const TOKENS = new Set(['name', 'honorific-prefix', 'given-name', 'additional-name', 'family-name', 'honorific-suffix', 'nickname', 'username', 'new-password', 'current-password', 'one-time-code', 'organization-title', 'organization', 'street-address', 'address-line1', 'address-line2', 'address-line3', 'address-level4', 'address-level3', 'address-level2', 'address-level1', 'country', 'country-name', 'postal-code', 'cc-name', 'cc-given-name', 'cc-additional-name', 'cc-family-name', 'cc-number', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-csc', 'cc-type', 'transaction-currency', 'transaction-amount', 'language', 'bday', 'bday-day', 'bday-month', 'bday-year', 'sex', 'url', 'photo', 'tel', 'tel-country-code', 'tel-national', 'tel-area-code', 'tel-local', 'tel-extension', 'email', 'impp']);
  for (const el of document.querySelectorAll('input:not([type]), input[type=text], input[type=email], input[type=tel], input[type=url], input[type=date], textarea')) {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
    const label = norm([...(el.labels ?? [])].map((l) => l.textContent).join(' ') || el.getAttribute('aria-label') || el.placeholder);
    const hint = `${el.type === 'email' ? 'email' : ''} ${el.type === 'tel' ? 'phone' : ''} ${label}`;
    const purpose = PURPOSES.find(([re]) => re.test(hint))?.[1];
    if (!purpose || /\b(search|coupon|promo)\b/.test(`${label} ${el.name}`)) continue;
    const tokens = norm(el.getAttribute('autocomplete')).split(' ');
    if (!tokens.some((t) => TOKENS.has(t))) add('autocomplete-missing', 'review', ['1.3.5'], el);
  }

  // 2.4.2 page titled: present but says nothing about the page.
  const GENERIC_TITLES = new Set(['untitled', 'untitled document', 'untitled page', 'document', 'page', 'new page', 'index', 'home page', 'title', 'page title', 'title here', 'insert title here', 'enter title here', 'my page', 'react app', 'vite app', 'next.js app', 'welcome']);
  const titleEl = document.querySelector('title');
  if (titleEl && GENERIC_TITLES.has(norm(document.title))) add('page-title-not-descriptive', 'review', ['2.4.2'], titleEl, { anyway: true }); // keyword candidate (HEURISTICS.md H3)

  // 1.3.3 sensory characteristics: instructions that rely on colour, shape or position.
  const SENSORY = /\b(click|press|tap|select|use|choose)\b[^.]{0,30}\b(red|green|blue|yellow|orange|purple|grey|gray|round|square|circular|big|large|small)\b|\b(on|to) the (right|left)\b|\b(above|below)\b[^.]{0,20}\b(button|link|field|box|icon)\b/i;
  for (const el of document.querySelectorAll('p, li, label, span, div, td')) {
    const own = [...el.childNodes].filter((t) => t.nodeType === 3).map((t) => t.textContent).join(' ');
    if (SENSORY.test(own)) add('instructions-rely-on-senses', 'review', ['1.3.3'], el);
  }

  // 1.4.1 colour as the only cue: sibling items (list items, rows, cells) that fall into
  // groups told apart only by text colour (no other style, marker or word differs), next to
  // text that gives the colours a meaning ("the red ones ..."). Whether the colour carries
  // that meaning is a judgement: review.
  const COLOUR_WORD = /\b(red|green|blue|yellow|orange|purple|pink|grey|gray|black|white|brown)\b/i;
  const LOOK = ['fontWeight', 'fontStyle', 'textDecorationLine', 'backgroundColor', 'textTransform', 'listStyleType', 'listStyleImage', 'borderTopStyle', 'fontSize'];
  for (const parent of document.querySelectorAll('ul, ol, tbody, tr, dl')) {
    const items = [...parent.children].filter((c) => c.checkVisibility?.() !== false && norm(c.textContent));
    if (items.length < 3) continue;
    const styles = items.map((c) => getComputedStyle(c));
    const colours = new Set(styles.map((s) => s.color));
    if (colours.size < 2 || colours.size > 3) continue;
    if (LOOK.some((p) => new Set(styles.map((s) => s[p])).size > 1)) continue;
    if (items.some((c) => ['::before', '::after'].some((pe) => !/^(none|normal|"")$/.test(getComputedStyle(c, pe).content)))) continue;
    const before = norm(parent.closest('table, ul, ol, dl')?.previousElementSibling?.textContent ?? '');
    if (!COLOUR_WORD.test(before)) continue;
    add('colour-only-groups', 'review', ['1.4.1'], parent, { detail: `${items.length} items in ${colours.size} groups that differ only in text colour, after text that names colours` });
  }

  // 4.1.2 frame title: a same-origin frame whose title shares no word with the framed
  // document's own title or main heading may not describe it. Review: titles may paraphrase.
  const titleWords = (s) => new Set(norm(s).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3));
  for (const f of document.querySelectorAll('iframe[title], frame[title]')) {
    let doc = null;
    try { doc = f.contentDocument; } catch {}
    if (!doc?.body) continue;
    const mine = titleWords(f.getAttribute('title'));
    const theirs = titleWords(`${doc.title} ${doc.querySelector('h1')?.textContent ?? ''}`);
    if (!mine.size || !theirs.size || [...mine].some((w) => theirs.has(w))) continue;
    add('frame-title-unrelated', 'review', ['4.1.2', '2.4.1'], f, { detail: `title "${f.getAttribute('title')}"; the framed page is "${norm(doc.title)}"` });
  }

  // 1.4.11 field boundaries: render-checks fieldBoundary (needs pixels).

  // Placeholder as the only label: it disappears on input and is often low contrast.
  for (const el of document.querySelectorAll('input[placeholder], textarea[placeholder]')) {
    if (['hidden', 'submit', 'button', 'image', 'reset'].includes(el.type)) continue;
    if (!el.labels?.length && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby') && !el.title) {
      add('placeholder-only-label', 'fail', ['3.3.2', '1.3.1'], el);
    }
  }

  // WCAG 2.5.8 target size: under 24x24 px fails unless a 24px circle centred on
  // it clears every other target (and the circles of other small targets).
  // Exceptions: inline links in text, and unstyled native controls (user agent size).
  // Targets: controls, and elements whose click was observed to do something
  // (data-wrkr-acts, set by the pointer check); a listener alone is not a target.
  const TARGETS = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem], [data-wrkr-acts]';
  // Only targets a pointer user can see and hit count, as targets and as
  // neighbours (CHECKER_ISSUES.md #3: collapsed menu items and 1 px skip links
  // were counted). In scope: rendered (checkVisibility, opacity and
  // visibility included), not clipped away by its own clip / clip-path or an
  // ancestor's overflow, and hit-testable: scrolled into view, hit-testing at
  // a point of its visible box returns it or something inside it.
  const sx = scrollX, sy = scrollY;
  const visibleBox = (el) => {
    let r = el.getBoundingClientRect();
    let box = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    const cs = getComputedStyle(el);
    if (/rect\(\s*0(px)?[ ,]+0(px)?[ ,]+0(px)?[ ,]+0(px)?\s*\)/.test(cs.clip) || /inset\(\s*50%/.test(cs.clipPath)) return null;
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const as = getComputedStyle(a);
      if (as.overflowX === 'visible' && as.overflowY === 'visible') continue;
      const q = a.getBoundingClientRect();
      if (as.overflowX !== 'visible') { box.left = Math.max(box.left, q.left); box.right = Math.min(box.right, q.right); }
      if (as.overflowY !== 'visible') { box.top = Math.max(box.top, q.top); box.bottom = Math.min(box.bottom, q.bottom); }
    }
    return box.right - box.left >= 1 && box.bottom - box.top >= 1 ? box : null;
  };
  const targets = [...document.querySelectorAll(TARGETS)]
    .filter((el) => el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) && !el.closest('[inert]') && visibleBox(el))
    // Boxes in document coordinates, so scrolling doesn't move them.
    .map((el) => { const q = el.getBoundingClientRect(); return { el, r: { left: q.left + scrollX, right: q.right + scrollX, top: q.top + scrollY, bottom: q.bottom + scrollY, width: q.width, height: q.height } }; })
    .filter(({ r }) => r.width > 0 && r.height > 0);
  // Hit-testing, with the small target scrolled to the middle of the view:
  // the element at a point is the target or inside it.
  const hits = (el, x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === el || el.contains(h)); };
  const view = (r) => window.scrollTo({ left: r.left + r.width / 2 - innerWidth / 2, top: r.top + r.height / 2 - innerHeight / 2, behavior: 'instant' }); // pages may set scroll-behavior: smooth
  window.scrollTo({ left: sx, top: sy, behavior: 'instant' });
  const small = (r) => r.width < 24 || r.height < 24;
  const centre = (r) => [r.left + r.width / 2, r.top + r.height / 2];
  const circleHitsRect = ([cx, cy], r) => Math.hypot(Math.max(r.left - cx, 0, cx - r.right), Math.max(r.top - cy, 0, cy - r.bottom)) < 12;
  // Inline exception: a link inside a sentence, i.e. its block has words other
  // than link text. A row of links separated by spaces is not a sentence.
  const inlineInText = (el) => {
    if (el.tagName !== 'A' || !getComputedStyle(el).display.startsWith('inline')) return false;
    const block = blockOf(el);
    const linkText = [...block.querySelectorAll('a')].map((a) => shownText(a)).join(' ');
    let rest = norm(shownText(block));
    for (const w of norm(linkText).split(' ').filter(Boolean)) rest = rest.replace(w, '');
    return /[a-z0-9]{2,}/i.test(rest);
  };
  // User-agent exception: the target's size is set by the browser, not the
  // author. Compare size-related styles with the same element in a blank
  // document (pure browser defaults).
  const SIZE_PROPS = ['display', 'padding-top', 'padding-bottom', 'padding-left', 'padding-right', 'height', 'min-height', 'width', 'min-width', 'line-height', 'border-top-width', 'border-bottom-width', 'appearance'];
  let blank = null;
  const uaSized = (el) => {
    if (!blank) {
      const frame = document.createElement('iframe');
      frame.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden';
      document.body.append(frame);
      blank = frame;
    }
    const probe = blank.contentDocument.createElement(el.tagName);
    if (el.getAttribute('type')) probe.setAttribute('type', el.getAttribute('type'));
    if (el.tagName === 'A') probe.setAttribute('href', '#');
    blank.contentDocument.body.append(probe);
    const ua = blank.contentWindow.getComputedStyle(probe);
    const mine = getComputedStyle(el);
    const same = SIZE_PROPS.every((p) => (p === 'height' || p === 'width') ? true : mine.getPropertyValue(p) === ua.getPropertyValue(p));
    probe.remove();
    return same && !el.getAttribute('style');
  };
  // A neighbour counts where it can be hit inside the 24 px circle: at the
  // point of its box nearest the target's centre, or at points on the circle
  // (16 directions, the sampling resolution), outside the target itself
  // (CHECKER_ISSUES.md #3: collapsed menus and covered links counted).
  const RING = Array.from({ length: 16 }, (_, k) => [Math.cos((k * Math.PI) / 8), Math.sin((k * Math.PI) / 8)]);
  const sized = ({ r }) => ({ measure: { what: 'size in px', is: `${Math.round(r.width)} x ${Math.round(r.height)}`, needs: 24 } });
  for (const t of targets) {
    if (!small(t.r) || inlineInText(t.el)) continue;
    const c = centre(t.r);
    const near = targets.filter((o) => o !== t && !o.el.contains(t.el) && !t.el.contains(o.el)
      && (circleHitsRect(c, o.r) || (small(o.r) && Math.hypot(c[0] - centre(o.r)[0], c[1] - centre(o.r)[1]) < 24)));
    if (!near.length) continue;
    view(t.r);
    const dx = scrollX, dy = scrollY, vc = [c[0] - dx, c[1] - dy];
    // A page that can't be scrolled to the target (scrolling locked by an
    // open consent dialog, say) can't be hit-tested there: decide by
    // geometry, among rendered, unclipped targets, as before.
    const reachable = vc[0] >= 0 && vc[1] >= 0 && vc[0] < innerWidth && vc[1] < innerHeight;
    if (!reachable) { add('target-too-small', uaSized(t.el) || t.el.labels?.length ? 'review' : 'fail', ['2.5.8'], t.el, sized(t)); continue; }
    if (!hits(t.el, vc[0], vc[1])) continue; // not hit-testable at its centre: not a pointer target here
    const inT = (x, y) => x >= t.r.left - dx && x <= t.r.right - dx && y >= t.r.top - dy && y <= t.r.bottom - dy;
    const crowded = near.some((o) => {
      const v = { left: o.r.left - dx, right: o.r.right - dx, top: o.r.top - dy, bottom: o.r.bottom - dy };
      const inO = (x, y) => x >= v.left && x <= v.right && y >= v.top && y <= v.bottom;
      if (circleHitsRect(c, o.r)) {
        const px = Math.min(Math.max(vc[0], v.left + 0.5), v.right - 0.5), py = Math.min(Math.max(vc[1], v.top + 0.5), v.bottom - 0.5);
        const pts = [[px, py], ...RING.map(([ux, uy]) => [vc[0] + ux * 11.5, vc[1] + uy * 11.5])];
        if (pts.some(([x, y]) => inO(x, y) && !inT(x, y) && hits(o.el, x, y))) return true;
      }
      if (small(o.r) && Math.hypot(c[0] - centre(o.r)[0], c[1] - centre(o.r)[1]) < 24) {
        const oc = centre(o.r);
        if (hits(o.el, oc[0] - dx, oc[1] - dy)) return true;
      }
      return false;
    });
    // Size left at the browser default, or a control whose <label> also
    // activates it (HTML label activation enlarges the real click area; whether
    // 2.5.8 counts it is debated): review rather than fail.
    if (crowded) add('target-too-small', uaSized(t.el) || t.el.labels?.length ? 'review' : 'fail', ['2.5.8'], t.el, sized(t));
  }
  window.scrollTo({ left: sx, top: sy, behavior: 'instant' });

  // ARIA references pointing at nothing.
  for (const attr of ['aria-labelledby', 'aria-describedby']) {
    for (const el of document.querySelectorAll(`[${attr}]`)) {
      const ids = el.getAttribute(attr).split(/\s+/).filter(Boolean);
      if (ids.length && ids.every((id) => !document.getElementById(id))) {
        add(`${attr}-missing-target`, 'fail', attr === 'aria-labelledby' ? ['4.1.2', '1.3.1'] : ['1.3.1'], el);
      }
    }
  }

  // Labels pointing at nothing.
  for (const l of document.querySelectorAll('label[for]')) {
    if (!document.getElementById(l.htmlFor)) add('label-for-missing-control', 'fail', ['1.3.1'], l);
  }

  // Tables exposed as data tables with no header cells.
  for (const t of document.querySelectorAll('table')) {
    if (['presentation', 'none'].includes(t.getAttribute('role'))) continue;
    if (t.getAttribute('role') && t.getAttribute('role') !== 'table') continue;
    // Header markup: th, scope, header roles, or cells associated by headers="".
    if (t.querySelector('th, [scope], [role=columnheader], [role=rowheader], td[headers]')) continue;
    // Exposed to assistive technology as a data table (browser accessibility
    // tree), with rows and columns, and no headers: fail. Exposed as a layout
    // table: whether it really holds data is a judgement (browsers sometimes
    // call real data tables "layout"), so review.
    const rows = t.rows.length;
    const cols = Math.max(0, ...[...t.rows].map((r) => r.cells.length));
    const exposed = t.getAttribute('data-wrkr-axrole');
    const asData = exposed ? !/layout/i.test(exposed) : true;
    // F91 is about header cells shown visually but not marked up: fail only when the first
    // row or the first column looks like headers (bold, a fill, italics or capitals that the
    // other cells don't share) and its cells are words, not "Q:"/"A:" labels. A plain
    // label/value list or a Q&A laid out in a table may still be data: review.
    add('table-without-headers', asData && rows >= 2 && cols >= 2 && visualHeaders(t) ? 'fail' : 'review', ['1.3.1'], t);
  }

  // Duplicate ids: 4.1.1 is obsolete in WCAG 2.2 (always satisfied for HTML).
  // A duplicate matters only when a reference (label for, ARIA references)
  // resolves to the wrong element: DOM getElementById returns the first copy,
  // so a reference is broken only when the copies differ in what it gets
  // (CHECKER_ISSUES.md #4: identical copies and id="" were 0 of 13 true).
  //   - text references (aria-labelledby, -describedby, -errormessage,
  //     -details): the name/description comes from the first copy's text; the
  //     copies must differ in that text;
  //   - label for: the label labels only the first copy; broken when another
  //     rendered copy is a labelable control left with no label (HTML
  //     el.labels, the browser's own resolution);
  //   - element references (aria-controls, -owns, -activedescendant,
  //     -flowto): broken when the first copy is not rendered and another is.
  // An empty id is not an id (HTML: ids have at least one character). One
  // finding per id, on the first copy, with the other copies as instances.
  const ids = new Map();
  for (const el of document.querySelectorAll('[id]')) if (el.id) ids.set(el.id, [...(ids.get(el.id) ?? []), el]);
  const TEXT_REFS = ['aria-labelledby', 'aria-describedby', 'aria-errormessage', 'aria-details'];
  const ELEMENT_REFS = ['aria-controls', 'aria-owns', 'aria-activedescendant', 'aria-flowto'];
  const refsTo = (attrs) => { const set = new Set(); for (const a of attrs) for (const el of document.querySelectorAll(`[${a}]`)) el.getAttribute(a).split(/\s+/).filter(Boolean).forEach((id) => set.add(id)); return set; };
  const textRefs = refsTo(TEXT_REFS), elementRefs = refsTo(ELEMENT_REFS);
  const labelRefs = new Set([...document.querySelectorAll('label[for]')].map((l) => l.htmlFor).filter(Boolean));
  const rendered = (el) => el.checkVisibility?.() !== false;
  for (const [id, group] of ids) {
    if (group.length < 2) continue;
    const why = [];
    if (textRefs.has(id) && new Set(group.map((e) => norm(e.textContent))).size > 1) why.push('referenced for a name or description, and the copies differ in text');
    if (labelRefs.has(id) && group.slice(1).some((e) => rendered(e) && 'labels' in e && e.labels?.length === 0 && !e.getAttribute('aria-label') && !e.getAttribute('aria-labelledby'))) why.push('a label for= labels only the first copy; a rendered copy is left unlabelled');
    if (elementRefs.has(id) && !rendered(group[0]) && group.slice(1).some(rendered)) why.push('referenced by an ARIA relationship that resolves to a copy that is not rendered');
    if (why.length) out.push({ rule: 'wrkr/duplicate-id-referenced', kind: 'fail', sc: ['1.3.1', '4.1.2'], el: group[0], detail: `id "${id}" x${group.length}: ${why.join('; ')}`, instances: group.slice(1) });
  }

  // 1.1.1 pictures: whether a text says the same as the picture is seen by looking at both. Every picture with a text is asked
  // about. One without a text is a failure of its own (axe/image-alt).
  for (const p of document.querySelectorAll('img, input[type=image], svg, [role=img]')) {
    if (['presentation', 'none'].includes(p.getAttribute('role')) || p.parentElement?.closest('svg, [role=img]') || !inScope(p)) continue;
    const box = p.getBoundingClientRect();
    const text = plain(p.getAttribute('aria-label')) || idsText(p, 'aria-labelledby') || plain(p.getAttribute('alt')) || plain([...p.children].find((c) => c.localName === 'title' && p.localName === 'svg')?.textContent);
    if (!text || box.width < 1 || box.height < 1) continue;
    let file = ''; try { const u = new URL(p.currentSrc || p.src || 'data:'); if (u.protocol !== 'data:') file = decodeURIComponent(u.pathname.split('/').pop()); } catch { /* no address: no file name */ }
    // F30, measured, and not yet a failure: on a page that is about the files themselves it is the right text.
    const isFile = !!file && norm(text) === norm(file);
    if (isFile) add('alt-is-filename', 'review', ['1.1.1'], p, { detail: `alt "${text}" is the name of its file` });
    const part = p.parentElement?.closest('a[href], button, [role=button], [role=link]');
    ask('image-alt', p, {
      'text of the picture': text, file, 'shown at': `${Math.round(box.width)} x ${Math.round(box.height)} px`,
      'part of': part ? `a ${part.matches('a, [role=link]') ? `link${part.href ? ` to ${leadsTo(part)}` : ''}` : 'button'}, read out as "${nameOf(part)}"` : p.localName === 'input' ? 'a button by itself' : '',
      'text it stands in': lineOf(p), caption: short(p.closest('figure')?.querySelector('figcaption')?.textContent), ...placeOf(p), 'title of the page': document.title,
      'what was measured': isFile ? 'the text is the name of the picture\'s file' : '',
    }, isFile ? 'alt-is-filename' : null);
  }

  for (const m of document.querySelectorAll('video')) {
    if (!m.querySelector('track[kind=captions], track[kind=subtitles]')) add('video-without-captions', 'review', ['1.2.2'], m);
  }
  // 1.2.1 prerecorded audio needs a transcript (or other alternative), which
  // only a person can confirm is there and equivalent: review every player.
  for (const m of document.querySelectorAll('audio[controls]')) {
    if (m.src || m.querySelector('source[src]')) add('audio-needs-transcript', 'review', ['1.2.1'], m);
  }

  // 2.4.6 labels describe purpose: two fields of one form with the same
  // label can't both describe theirs (unless context tells them apart: review).
  const byLabel = new Map();
  for (const el of document.querySelectorAll('input:not([type=hidden]):not([type=radio]):not([type=checkbox]):not([type=submit]):not([type=button]):not([type=image]):not([type=reset]), select, textarea')) {
    const label = norm([...(el.labels ?? [])].map((l) => shownText(l)).join(' ') || el.getAttribute('aria-label'));
    if (!label || !inScope(el)) continue;
    const key = `${label}|${el.form ? [...document.forms].indexOf(el.form) : 'page'}|${el.closest('fieldset') ? [...document.querySelectorAll('fieldset')].indexOf(el.closest('fieldset')) : ''}`;
    byLabel.set(key, [...(byLabel.get(key) ?? []), el]);
  }
  for (const [key, els] of byLabel) {
    if (els.length > 1) out.push({ rule: 'wrkr/field-labels-not-unique', kind: 'review', sc: ['2.4.6'], el: els[0], instances: els.slice(1), detail: `${els.length} fields labelled "${key.split('|')[0]}"` });
  }

  // 1.4.1 use of colour: a link inside running text must be distinguishable by
  // something other than colour (underline, border, weight, background, icon),
  // or differ from the surrounding text by at least 3:1 (technique G183;
  // failure F73).
  const rgbOf = (c) => (c.match(/[\d.]+/g) ?? []).map(Number);
  const relLum = ([r, g, b]) => [r, g, b].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
  const contrastOf = (a, b) => { const [x, y] = [relLum(a), relLum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  for (const a of links) {
    if (!inlineInText(a)) continue;
    // Compared with the text around it: the nearest words beside the link in its block
    // ("in" before a category link), else the block itself.
    const ls = getComputedStyle(a), ps = getComputedStyle(nearText(a) ?? blockOf(a));
    // A flex or grid link is a laid-out control (a button-styled link), not a link in running text.
    if (/flex|grid/.test(ls.display)) continue;
    const underlined = ls.textDecorationLine.includes('underline') || ls.textDecorationLine.includes('overline');
    const bordered = ['Bottom', 'Top'].some((s) => parseFloat(ls[`border${s}Width`]) > 0 && ls[`border${s}Style`] !== 'none');
    const heavier = Number(ls.fontWeight) - Number(ps.fontWeight) >= 300;
    // A fill on the link or on an element inside it (a pill drawn by an inner span).
    const fillOf = (s) => rgbOf(s.backgroundColor)[3] !== 0 && s.backgroundColor !== ps.backgroundColor && s.backgroundColor !== 'rgba(0, 0, 0, 0)';
    const filled = fillOf(ls) || [...a.querySelectorAll('*')].some((d) => fillOf(getComputedStyle(d)));
    const styled = ls.fontStyle !== ps.fontStyle || ls.fontFamily !== ps.fontFamily;
    const icon = a.querySelector('img, svg');
    if (underlined || bordered || heavier || filled || styled || icon) continue;
    if (contrastOf(rgbOf(ls.color), rgbOf(ps.color)) < 3) add('link-distinguished-by-colour-only', 'fail', ['1.4.1'], a);
    // 3:1 against the text is only half of G183: the link must also get a
    // cue other than colour on hover. render-checks linkHoverCue hovers it.
    else if (inScope(a)) a.setAttribute('data-wrkr-colour-link', '');
  }

  // Images marked decorative (alt="") that carry a title: the author seems to
  // think they convey something, which screen readers won't announce.
  for (const img of document.querySelectorAll('img[alt=""][title]')) {
    if (norm(img.title)) add('decorative-image-with-title', 'review', ['1.1.1'], img);
  }

  // A control with more than one label: only one may be announced.
  for (const el of document.querySelectorAll('input, select, textarea')) {
    if ((el.labels?.length ?? 0) > 1) add('control-has-several-labels', 'review', ['1.3.1'], el);
  }

  // Text inserted by CSS (::before / ::after) is not in the DOM: if it carries
  // meaning (F87), some users miss it. Icon fonts and decorative glyphs are
  // common, so this is a review item.
  for (const el of document.querySelectorAll('body *')) {
    for (const pseudo of ['::before', '::after']) {
      const content = getComputedStyle(el, pseudo).content;
      if (content && content !== 'none' && content !== 'normal' && /"[^"]*[A-Za-z]{2,}[^"]*"/.test(content)) add('css-generated-text', 'review', ['1.3.1'], el);
    }
  }

  // 3.3.1 and 1.4.1, forms that show an error: whether a form says that something is wrong, of which field, and what, is
  // read in its words, in every language. Every form is written down as a person meets it, its fields in brackets with what
  // is set on them, and asked about.
  {
    const FIELD = 'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]), select, textarea';
    /** A longer one is not given in part, because what is missing could be the answer: it is counted as not judged. */
    const WHOLE = 6000;
    const COLOURS = { 'text colour': 'color', background: 'backgroundColor', 'top border colour': 'borderTopColor', 'left border colour': 'borderLeftColor', 'bottom border colour': 'borderBottomColor', 'outline colour': 'outlineColor', shadow: 'boxShadow' };
    const SHAPES = { 'top border': ['borderTopWidth', 'borderTopStyle'], 'left border': ['borderLeftWidth', 'borderLeftStyle'], 'bottom border': ['borderBottomWidth', 'borderBottomStyle'], outline: ['outlineWidth', 'outlineStyle'], icon: ['backgroundImage'], weight: ['fontWeight'], slant: ['fontStyle'] };
    // Fields are compared as they look unfocused: an earlier check (the keyboard traversal) may have left focus on one.
    const focused = document.activeElement?.matches?.(FIELD) ? document.activeElement : null;
    focused?.blur();
    const all = [...document.querySelectorAll(FIELD)].filter(inScope);
    // Fields without a form belong to what holds them all.
    const holds = (fields) => { let b = fields[0].parentElement; while (b && !fields.every((f) => b.contains(f))) b = b.parentElement; return b; };
    const free = all.filter((f) => !f.form), forms = [...new Set(all.filter((f) => f.form).map((f) => f.form))].map((form) => ({ form, fields: all.filter((f) => f.form === form) }));
    if (free.length) forms.push({ form: holds(free), fields: free });
    const announced = [...document.querySelectorAll('[role=alert], [role=status], [aria-live]:not([aria-live=off]), output')].filter(inScope);
    for (const { form, fields } of forms) {
      // How fields of one kind differ in their looks, where they do.
      const looks = new Map();
      for (const same of Map.groupBy(fields, (f) => `${f.localName} ${f.type}`).values()) {
        // (The colour of a line that is not drawn is none.)
        const css = same.map((f) => { const s = getComputedStyle(f), l = {}; for (const p of [...Object.values(COLOURS), ...Object.values(SHAPES).flat()]) { const line = /^(border\w+|outline)Color$/.exec(p)?.[1]; l[p] = line && !parseFloat(s[`${line}Width`]) ? 'none' : s[p]; } return l; });
        const differ = (props) => new Set(css.map((s) => props.map((p) => s[p]).join(' '))).size > 1;
        const says = [...Object.entries(COLOURS).map(([k, p]) => [k, [p]]), ...Object.entries(SHAPES)].filter(([, props]) => differ(props));
        same.forEach((f, i) => { if (says.length) looks.set(f, { text: says.map(([k, props]) => `${k} ${props.map((p) => css[i][p]).join(' ')}`).join(', '), colour: says.some(([k]) => k in COLOURS) }); });
      }
      // (A message that is there for screen readers alone is one nobody sees.)
      const refersTo = (e, attr, as) => { const l = (e.getAttribute(attr) ?? '').split(/\s+/).map((id) => document.getElementById(id)).filter((x) => x && plain(x.textContent)); return l.length ? `${as} ${l.map((x) => `"${plain(x.textContent)}"${x.checkVisibility?.({ visibilityProperty: true }) === false ? ' (not to be seen on the page)' : ''}`).join(' ')}` : ''; };
      const field = (f) => `[${[
        `${f.localName === 'input' ? f.type : f.localName} "${plain([...(f.labels ?? [])].map(shownText).join(' ')) || nameOf(f) || plain(f.placeholder)}"`,
        /^(?:checkbox|radio)$/.test(f.type) ? (f.checked ? 'chosen' : 'not chosen') : f.value ? 'filled in' : 'empty',
        f.required || f.getAttribute('aria-required') === 'true' ? 'required' : '', f.disabled ? 'disabled' : '', f.readOnly ? 'read only' : '', f.getAttribute('aria-invalid') && f.getAttribute('aria-invalid') !== 'false' ? 'set as invalid for screen readers (aria-invalid)' : '',
        refersTo(f, 'aria-describedby', 'described by'), refersTo(f, 'aria-errormessage', 'error message'),
        looks.has(f) ? `looks: ${looks.get(f).text}` : '',
      ].filter(Boolean).join('; ')}]`;
      const written = (n) => {
        if (n.nodeType === 3) return n.textContent;
        if (n.nodeType !== 1 || n.checkVisibility?.({ visibilityProperty: true }) === false) return '';
        if (n.getAttribute('aria-hidden') === 'true') return plain(n.textContent) ? ` (seen but not read out: "${plain(n.textContent)}") ` : '';
        if (fields.includes(n)) return ` ${field(n)} `;
        if (n.matches(FIELD)) return '';
        const said = refersTo(n, 'aria-describedby', 'described by'), t = n.localName === 'img' ? n.alt : n.localName === 'input' ? `[button "${nameOf(n) || n.value || n.alt}"${said ? `; ${said}` : ''}]` : [...n.childNodes].map(written).join('');
        const to = n.localName === 'a' && n.hash && fields.find((f) => f.id && `#${f.id}` === n.hash);
        const more = `${to ? ' (a link to that field)' : ''}${said && n.localName !== 'input' ? ` (${said})` : ''}`;
        return /^(?:inline|contents)/.test(getComputedStyle(n).display) ? `${t}${more}` : ` / ${t}${more} / `;
      };
      const elsewhere = fields.filter((f) => !form.contains(f));
      const whole = plain(`${written(form)}${elsewhere.length ? ` / elsewhere on the page: ${elsewhere.map(field).join(' ')}` : ''}`).replace(/(?:\/ ?){2,}/g, '/ '), [before, after] = sides(form, document.body);
      const facts = {
        'the form, its fields in brackets': whole, 'text before the form': short(before), 'text after the form': short(after),
        'messages announced to screen readers elsewhere on the page': short(announced.filter((a) => !form.contains(a)).map(shownText).join(' / ')), 'title of the page': document.title,
      };
      const open = whole.length > WHOLE ? 'the form is too long to be given whole' : null;
      ask('form-errors', form, facts, null, open);
      if (fields.some((f) => looks.get(f)?.colour)) ask('error-by-colour', form, facts, null, open);
    }
    focused?.focus({ preventScroll: true });
  }

  blank?.remove();
}

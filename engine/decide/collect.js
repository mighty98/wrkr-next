// Builds decision inputs from a live page (Playwright). Two entry points:
//   targets(page, type, { scope })  every element a question applies to (gold extraction)
//   fields(page, type, selector)    inputs for given elements (production: the
//                                   checker marks its review findings and asks here)
// Roles, names and "in the accessibility tree" come from the browser's own
// accessibility tree (CDP), not from a re-implementation of accname.
const MARK = 'data-decide-id';

// Tag every DOM element that has an accessibility node with its role, name and
// whether the browser excludes it from the tree.
async function axSnapshot(page) {
  // Mark every element, read the marks back with backend node ids from one
  // DOM snapshot, then join the accessibility tree on backend node id.
  await page.evaluate((MARK) => {
    let n = 0;
    for (const el of document.querySelectorAll('*')) if (!el.hasAttribute(MARK)) el.setAttribute(MARK, `a${n++}`);
  }, MARK);
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1 });
    const markOf = new Map();
    const walk = (node) => {
      const a = node.attributes ?? [];
      for (let i = 0; i < a.length; i += 2) if (a[i] === MARK) markOf.set(node.backendNodeId, a[i + 1]);
      for (const c of node.children ?? []) walk(c);
    };
    walk(root);
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    const info = [];
    for (const n of nodes) {
      const id = markOf.get(n.backendDOMNodeId);
      if (id) info.push({ id, role: n.role?.value ?? '', name: n.name?.value ?? '', ignored: !!n.ignored });
    }
    return info;
  } finally {
    await cdp.detach();
  }
}

// Runs in the page: facts about element `el` for question `type`. `ax` maps
// mark id -> { role, name, ignored } from the browser's accessibility tree.
function pageFields([type, ids, ax, MARK]) {
  const norm = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
  const shown = (el) => el.checkVisibility?.({ checkVisibilityCSS: true }) !== false;
  const onScreen = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth + scrollX && r.top < document.documentElement.scrollHeight; };
  const axOf = (el) => ax[el?.getAttribute?.(MARK)] ?? null;
  const nameOf = (el) => axOf(el)?.name ?? norm(el?.textContent);
  const text = (el) => norm(el && (shown(el) ? el.innerText ?? el.textContent : el.textContent));
  const isInline = (el) => getComputedStyle(el).display.startsWith('inline') || getComputedStyle(el).display === 'contents';
  const blockOf = (el) => { let e = el.parentElement; while (e && e !== document.body && isInline(e)) e = e.parentElement; return e ?? document.body; };
  const headingLevel = (el) => (el.getAttribute('role') === 'heading' ? Number(el.getAttribute('aria-level') ?? 2) : /^H[1-6]$/.test(el.tagName) ? Number(el.tagName[1]) : 0);
  const isHeading = (el) => el.nodeType === 1 && headingLevel(el) > 0;
  const headings = () => [...document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role=heading]')].filter((h) => !axOf(h)?.ignored).map((h) => nameOf(h)).filter(Boolean);
  const precedingHeading = (el) => {
    const all = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role=heading]')];
    const before = all.filter((h) => h !== el && !h.contains(el) && (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
    const h = before.at(-1);
    return h ? `${nameOf(h)}${shown(h) && onScreen(h) ? '' : ' (not visible)'}` : '';
  };
  const file = (el) => { const src = el.getAttribute('src') ?? el.querySelector?.('image')?.getAttribute('href') ?? ''; return src ? decodeURIComponent(src.split(/[?#]/)[0].split('/').pop()) : ''; };
  const idText = (attr, el) => norm((el.getAttribute(attr) ?? '').split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' '));
  const destination = (a) => {
    const href = a.getAttribute('href') ?? a.getAttribute('xlink:href') ?? '';
    const onclick = a.getAttribute('onclick') ?? '';
    const frag = (href.startsWith('#') ? href : (onclick.match(/#([\w-]+)/)?.[0] ?? '')).slice(1);
    const target = frag && document.getElementById(frag);
    return { destination: href || (onclick ? '(script)' : ''), destinationText: target ? text(target) : '' };
  };
  // Text of the section a heading introduces: everything after it up to the
  // next heading of the same or a higher level.
  const sectionText = (h) => {
    const level = headingLevel(h);
    const out = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    walker.currentNode = h;
    let n = walker.nextNode();
    while (n && h.contains(n)) n = walker.nextNode();
    for (; n; n = walker.nextNode()) {
      if (n.nodeType === 1 && isHeading(n) && headingLevel(n) <= level) break;
      if (n.nodeType === 3 && !n.parentElement.closest('script, style, template')) out.push(n.textContent);
      if (n.nodeType === 1 && n.tagName === 'IMG' && n.getAttribute('alt')) out.push(n.getAttribute('alt'));
    }
    return norm(out.join(' '));
  };
  // Text whose language is set by `el` (no closer lang attribute), rendered text and alt text.
  const langText = (el) => {
    const out = [];
    if (el === document.documentElement && document.title) out.push(document.title);
    const walker = document.createTreeWalker(el === document.documentElement ? document.body ?? el : el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let n = walker.currentNode; n; n = walker.nextNode()) {
      const host = n.nodeType === 3 ? n.parentElement : n;
      if (!host || host.closest('script, style, template, title') || host.closest('[lang]') !== el) continue;
      if (n.nodeType === 3 && shown(host)) out.push(n.textContent);
      if (n.nodeType === 1 && n.tagName === 'IMG' && !axOf(n)?.ignored) out.push(nameOf(n));
    }
    return norm(out.join(' '));
  };
  const langName = (code) => { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(code); } catch { return ''; } };

  const one = (el) => {
    const a = axOf(el) ?? {};
    switch (type) {
      case 'page-title-descriptive':
        return { title: norm(document.title), headings: headings(), text: norm(document.body?.innerText) };
      case 'heading-descriptive':
        return { heading: a.name || text(el), level: headingLevel(el), hidden: shown(el) && onScreen(el) ? '' : 'not visible on screen', section: sectionText(el) };
      case 'link-descriptive':
        return { link: a.name, role: a.role, ...destination(el) };
      case 'link-in-context-descriptive': {
        const li = el.closest('li');
        const parentLi = li?.parentElement?.closest('li');
        const cell = el.closest('td, th, [role=cell], [role=gridcell]');
        let tableHeaders = '';
        if (cell) {
          const table = cell.closest('table');
          const col = cell.cellIndex;
          const hdrs = table ? [...table.querySelectorAll('th')].filter((th) => th !== cell && (th.closest('tr') === cell.closest('tr') || th.cellIndex === col || th.colSpan > 1)) : [];
          tableHeaders = norm([table?.caption?.textContent, ...hdrs.map((th) => th.textContent), cell.closest('tr') ? [...cell.closest('tr').cells].filter((c) => c !== cell && c.tagName === 'TD').map((c) => c.textContent).join(' ') : ''].filter(Boolean).join(' | '));
        }
        const ctxEl = cell ?? li ?? blockOf(el);
        return {
          link: a.name, role: a.role, description: idText('aria-describedby', el),
          context: ctxEl === document.body ? '' : text(ctxEl),
          listParent: parentLi ? norm([...parentLi.childNodes].filter((c) => c.nodeType === 3 || !/^(UL|OL)$/.test(c.tagName)).map((c) => c.textContent).join(' ')) : '',
          tableHeaders, heading: precedingHeading(el), ...destination(el),
        };
      }
      case 'field-label-descriptive': {
        const labels = [...(el.labels ?? [])].map((l) => `${text(l)}${shown(l) ? '' : ' (not visible)'}`);
        const by = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean).map((l) => `${norm(l.textContent)}${shown(l) ? '' : ' (not visible)'}`);
        const fs = el.closest('fieldset');
        const legend = fs?.querySelector('legend');
        return {
          label: [...labels, ...by].join(' | '), name: a.name,
          field: `${el.tagName.toLowerCase()}${el.type ? ` type=${el.type}` : ''}`, autocomplete: el.getAttribute('autocomplete') ?? '',
          group: legend ? `${norm(legend.textContent)}${shown(legend) ? '' : ' (not visible)'}` : '', heading: precedingHeading(el),
        };
      }
      case 'image-name-descriptive':
        return { name: a.name, element: `${el.tagName.toLowerCase()}${el.getAttribute('role') ? ` role=${el.getAttribute('role')}` : ''}`, file: file(el), inLink: el.closest('a') ? nameOf(el.closest('a')) : '', context: blockOf(el) === document.body ? '' : text(blockOf(el)) };
      case 'image-decorative': {
        const hiddenBy = [el.getAttribute('alt') === '' && 'alt=""', ['none', 'presentation'].includes(el.getAttribute('role')) && `role=${el.getAttribute('role')}`, el.closest('[aria-hidden=true]') && 'aria-hidden'].filter(Boolean).join(', ') || 'no text alternative';
        return { element: el.tagName.toLowerCase(), altAttribute: el.hasAttribute('alt') ? `"${el.getAttribute('alt')}"` : '', hiddenBy, file: file(el), context: norm(document.body?.innerText) };
      }
      case 'visual-reference-has-alternative': {
        const landmarks = [...document.querySelectorAll('nav, main, aside, header, footer, [role=navigation], [role=main], [role=complementary], [role=search], [role=region]')].filter((l) => !axOf(l)?.ignored).map((l) => `${axOf(l)?.role ?? l.tagName.toLowerCase()}${axOf(l)?.name ? ` "${axOf(l).name}"` : ''}`);
        const controls = [...document.querySelectorAll('a[href], button, input, select, textarea, [role=button], [role=link]')].filter((c) => !axOf(c)?.ignored && axOf(c)?.name).map((c) => `${axOf(c).role} "${axOf(c).name}"`);
        return { text: norm(el.textContent), hidden: a.ignored ? 'hidden from assistive technology' : shown(el) && onScreen(el) ? '' : 'not visible on screen', headings: headings(), landmarks, controls, frames: [...document.querySelectorAll('iframe')].map((f) => f.title || '(untitled frame)') };
      }
      case 'text-in-declared-language': {
        const code = el.getAttribute('lang');
        return { declared: `${code}${langName(code) ? ` (${langName(code)})` : ''}`, text: langText(el) };
      }
      default: throw new Error(`unknown question type ${type}`);
    }
  };
  return ids.map((id) => ({ id, fields: one(document.querySelector(`[${MARK}="${id}"]`) ?? document.documentElement) }));
}

// Runs in the page: mark ids of the elements question `type` applies to,
// following the applicability of the ACT rule(s) behind it.
function pageApplicable([type, scope, ax, MARK]) {
  const root = (scope && document.querySelector(scope)) || document;
  const marked = (sel) => [...root.querySelectorAll(sel)].filter((el) => el.hasAttribute(MARK));
  const axOf = (el) => ax[el.getAttribute(MARK)] ?? {};
  const shown = (el) => el.checkVisibility?.({ checkVisibilityCSS: true }) !== false;
  const visibleBox = (el) => { const r = el.getBoundingClientRect(); return shown(el) && r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0; };
  const ids = (els) => els.map((el) => el.getAttribute(MARK));
  const FIELDS = ['textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'Date', 'InputTime', 'DateTime'];
  switch (type) {
    case 'page-title-descriptive': {
      const t = document.querySelector('title');
      return t && document.title.trim() ? [t.getAttribute(MARK)] : [];
    }
    case 'heading-descriptive': return ids(marked('*').filter((el) => axOf(el).role === 'heading' && !axOf(el).ignored));
    case 'link-descriptive':
    case 'link-in-context-descriptive': return ids(marked('*').filter((el) => axOf(el).role === 'link' && !axOf(el).ignored && (visibleBox(el) || el.closest('svg'))));
    case 'field-label-descriptive': return ids(marked('input, select, textarea, [role]').filter((el) => FIELDS.includes(axOf(el).role) && !axOf(el).ignored && !el.disabled && ((el.labels?.length ?? 0) > 0 || el.hasAttribute('aria-labelledby'))));
    case 'image-name-descriptive': return ids(marked('img, svg, canvas, input[type=image], [role=img]').filter((el) => !axOf(el).ignored && axOf(el).name && visibleBox(el) && !(el.tagName === 'IMG' && !(el.complete && el.naturalWidth))));
    case 'image-decorative': return ids(marked('img, svg, canvas').filter((el) => (axOf(el).ignored || ['none', 'presentation'].includes(axOf(el).role) || !axOf(el).role) && visibleBox(el) && !el.closest('a[href], button') && !(el.tagName === 'IMG' && !(el.complete && el.naturalWidth))));
    case 'visual-reference-has-alternative': return ids(marked('body *').filter((el) => !el.closest('a, button, label, option, select, textarea, script, style, svg, title')
      && !getComputedStyle(el).display.startsWith('inline') && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())));
    case 'text-in-declared-language': {
      if (scope === 'html') return document.documentElement.hasAttribute('lang') ? [document.documentElement.getAttribute(MARK)] : [];
      return ids(marked('body [lang]').filter((el) => (el.getAttribute('lang') ?? '').trim()));
    }
    default: throw new Error(`unknown question type ${type}`);
  }
}

const axMap = (info) => Object.fromEntries(info.map((n) => [n.id, n]));

// Every target of `type` on the page with its fields. `scope`: a CSS selector
// limiting where targets are looked for; for text-in-declared-language, 'html'
// means the page language (3.1.1) instead of parts (3.1.2).
export async function targets(page, type, { scope } = {}) {
  const ax = axMap(await axSnapshot(page));
  const ids = await page.evaluate(pageApplicable, [type, scope ?? null, ax, MARK]);
  return ids.length ? page.evaluate(pageFields, [type, ids, ax, MARK]) : [];
}

// Inputs for the elements matching `selector` (e.g. the checker's own marker).
export async function fields(page, type, selector) {
  const ax = axMap(await axSnapshot(page));
  const ids = await page.evaluate(([sel, MARK]) => [...document.querySelectorAll(sel)].map((el, i) => {
    if (!el.hasAttribute(MARK)) el.setAttribute(MARK, `x${i}`);
    return el.getAttribute(MARK);
  }), [selector, MARK]);
  return page.evaluate(pageFields, [type, ids, ax, MARK]);
}

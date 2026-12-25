// Evidence for the findings check() left on window.__wrkr: per element the
// browser's own role and accessible name (from Chrome's accessibility tree,
// not recomputed), the role path of its semantic ancestors, a markup shape
// for component grouping, an outerHTML excerpt, the computed styles that
// matter to the rule, and a screenshot with the element outlined in context.
import { ALL_STYLE_PROPS } from '../report/rules.js';
import { inPage } from './find.js';

const ELEMENT_MARK = 'data-wrkr-e';
// Display limits for evidence (presentation, not detection): how much markup
// to excerpt, how much surrounding page to show around an element, and the
// largest screenshot kept per element.
const EXCERPT_CHARS = 600;
const CONTEXT_PX = 48;
const MAX_SHOT = { width: 960, height: 540 };
const SHOT_QUALITY = 70;
const OP_BUDGET_MS = 5000;
// Run-time budget for the markup shape of one element (nodes visited).
const SHAPE_NODES = 400;

// Roles that carry no semantics: skipped in role paths (WAI-ARIA "generic",
// "none"/"presentation"; Chrome's text leaf and root roles).
const NON_SEMANTIC = new Set(['generic', 'none', 'presentation', 'StaticText', 'InlineTextBox', 'LineBreak', 'RootWebArea', 'WebArea', 'Iframe', 'IframePresentational', 'LayoutTable', 'LayoutTableRow', 'LayoutTableCell', 'Section', '']);

// Before check(): remember where each finding's element was in the DOM when
// the finding was made (child indices from <html>). Apps re-render or unmount
// during the checks, and a detached element can then be found again on a
// fresh load of the same page by this path.
export function installPathRecorder(page) {
  return page.evaluate(() => {
    const pathOf = (el) => {
      const p = [];
      for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
        if (!e.parentElement) return null; // already detached
        p.unshift([...e.parentElement.children].indexOf(e));
      }
      return p;
    };
    let store;
    Object.defineProperty(window, '__wrkr', {
      configurable: true,
      get: () => store,
      set: (v) => {
        store = v;
        const push = v.findings.push.bind(v.findings);
        v.findings.push = (...fs) => {
          for (const f of fs) if (f?.el?.nodeType === 1 && f.el.isConnected) f.__path = pathOf(f.el);
          return push(...fs);
        };
      },
    });
  });
}

// In the page: mark each distinct finding element and describe it. With
// `targets` ([{ e, path }]), describe the elements found at those paths
// instead (re-collection on a fresh load).
function describeInPage([MARK, PROPS, EXCERPT, SHAPE_NODES, targets]) {
  const findings = window.__wrkr?.findings;
  if (!findings && !targets) return null;
  const els = [];
  const index = new Map();
  const out = [];
  // engine/check.js installs its own push on the findings list, which replaces
  // the recorder above; it keeps the element's path as `at.path`
  // ("html > body:nth-child(2) > …"). As child indices:
  const pathOfAt = (at) => {
    if (!at?.path) return null;
    const steps = at.path.split(' > ').slice(1).map((s) => Number(s.match(/:nth-child\((\d+)\)$/)?.[1]) - 1);
    return steps.every((i) => i >= 0) ? steps : null;
  };
  const shape = (el, budget) => {
    // Markup shape: tags, role/type attributes and attribute names (values,
    // classes, ids and text excluded), so repeated instances of one component
    // share it while text and class churn do not change it.
    if (budget.n-- <= 0) return '…';
    const attrs = [...el.attributes].map((a) => a.name).filter((n) => !n.startsWith('data-wrkr') && n !== 'id' && n !== 'style').sort();
    const keep = ['role', 'type'].map((a) => el.getAttribute(a)).filter(Boolean);
    const kids = [...el.children].map((c) => shape(c, budget)).join(',');
    return `${el.tagName.toLowerCase()}${keep.length ? `[${keep.join('|')}]` : ''}{${attrs.join(' ')}}(${kids})`;
  };
  const ancestry = (el) => { const t = []; for (let e = el.parentElement; e; e = e.parentElement) t.push(e.tagName.toLowerCase()); return t.reverse().join('>'); };
  const clean = (html) => html.replace(/\s(data-wrkr[\w-]*)(="[^"]*")?/g, '').replace(/\s+/g, ' ').trim();
  const excerpt = (el) => {
    const html = clean(el.outerHTML);
    if (html.length <= EXCERPT) return html;
    const open = html.slice(0, html.indexOf('>') + 1);
    const text = (el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim();
    const close = `</${el.tagName.toLowerCase()}>`;
    return `${open.slice(0, EXCERPT)}${open.length > EXCERPT ? '…' : ''}${text ? ` ${text.slice(0, EXCERPT / 4)}${text.length > EXCERPT / 4 ? '…' : ''} ` : ' … '}${close}`;
  };
  // Identity an element carries by HTML semantics rather than by text or
  // styling: the resource it shows, the destination it links to, the form
  // field it submits. Used in locators of elements without an accessible name.
  const KEY = { IMG: 'src', IFRAME: 'src', VIDEO: 'src', AUDIO: 'src', EMBED: 'src', OBJECT: 'data', A: 'href', AREA: 'href', INPUT: 'name', SELECT: 'name', TEXTAREA: 'name', BUTTON: 'name' };
  const keyAttr = (el) => {
    const a = el.tagName === 'INPUT' && el.type === 'image' ? 'src' : KEY[el.tagName];
    const v = a && el.getAttribute(a);
    if (!v) return null;
    if (a === 'src' || a === 'href' || a === 'data') {
      try { const u = new URL(v, document.baseURI); return { attr: a, value: u.origin === location.origin ? u.pathname + u.search : u.href }; } catch { return { attr: a, value: v }; }
    }
    return { attr: a, value: v };
  };
  // The heading of the section the element is in (the last heading before it
  // in document order): how people navigating by headings find it.
  const headings = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role=heading]')];
  const headingBefore = (el) => {
    let h = null;
    for (const x of headings) {
      if (x === el || x.contains(el)) break;
      if (x.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) h = x; else break;
    }
    return h ? (h.textContent ?? '').replace(/\s+/g, ' ').trim() : null;
  };
  // (Which of all with its tag it is, and of how many: cli/find.js finds it by that when a repair moved it.)
  const tags = new Map(), nth = (el) => { const t = el.localName; if (!tags.has(t)) tags.set(t, [...document.getElementsByTagName(t)]); const l = tags.get(t), i = l.indexOf(el); return i < 0 ? null : [i, l.length]; };
  const describe = (el, e, path) => {
      const cs = el.isConnected ? getComputedStyle(el) : null;
      const r = el.getBoundingClientRect();
      if (el.isConnected) el.setAttribute(MARK, String(e));
      return {
        path, nth: nth(el),
        tag: el.tagName.toLowerCase(),
        connected: el.isConnected,
        excerpt: excerpt(el),
        shape: `${ancestry(el)}|${shape(el, { n: SHAPE_NODES })}`,
        rect: el.isConnected && r.width > 0 && r.height > 0 ? { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height } : null,
        styles: cs ? Object.fromEntries(PROPS.map((p) => [p, cs.getPropertyValue(p)])) : {},
        // Fallbacks when the element has no accessibility node.
        // (Author-provided labels only: text content churns.)
        attrName: (el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim(),
        attrRole: el.getAttribute('role'),
        key: keyAttr(el),
        heading: headingBefore(el),
      };
  };
  if (targets) {
    const found = {};
    for (const { e, path } of targets) {
      let el = document.documentElement;
      for (const i of path) el = el?.children[i];
      if (el) found[e] = describe(el, e, path);
    }
    return found;
  }
  for (const f of findings) {
    const el = f.el;
    if (!el || el.nodeType !== 1) continue;
    let e = index.get(el);
    if (e === undefined) {
      e = els.length;
      index.set(el, e);
      els.push(describe(el, e, f.__path ?? pathOfAt(f.at) ?? null));
    }
    out.push({ rule: f.rule, kind: f.kind, sc: f.sc ?? [], detail: f.detail ?? null, ...(f.measure ? { measure: f.measure } : {}), e });
  }
  // The checks leave the focus on some element, and its colours are then those of the focus, not those the finding was measured
  // with. The styles are read once more without it; all else stays as it was, since what opens with the focus may be gone now.
  document.activeElement?.blur?.();
  for (const a of document.getAnimations()) if (a instanceof CSSTransition) a.finish();
  for (const [el, e] of index) if (el.isConnected) { const cs = getComputedStyle(el); els[e].styles = Object.fromEntries(PROPS.map((p) => [p, cs.getPropertyValue(p)])); }
  // Document order, for numbering instances that share a locator: by the DOM
  // path recorded when the finding was made (valid for detached elements too).
  const cmp = (a, b) => {
    const p = a.path ?? [], q = b.path ?? [];
    for (let i = 0; i < Math.min(p.length, q.length); i++) if (p[i] !== q[i]) return p[i] - q[i];
    return p.length - q.length;
  };
  els.map((x, i) => [x, i]).sort(([a], [b]) => cmp(a, b)).forEach(([x], i) => { x.order = i; });
  const axeMeta = { ...(window.axe ? Object.fromEntries(window.axe.getRules().map((r) => [r.ruleId, { help: r.help, description: r.description, helpUrl: r.helpUrl }])) : {}), ...(window.__wrkr.ibmMeta ?? {}) };
  return { findings: out, elements: els, checkErrors: window.__wrkr.checkErrors ?? [], tried: window.__wrkr.tried ?? [], axeMeta, axeVersion: window.axe?.version ?? null, title: document.title };
}

// Role, name and semantic ancestors of every marked element, from Chrome's
// accessibility tree.
async function axInfo(page, count) {
  const info = Array.from({ length: count }, () => null);
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('DOM.enable');
    await cdp.send('Accessibility.enable');
    const { root } = await cdp.send('DOM.getDocument', { depth: -1 });
    const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: `[${ELEMENT_MARK}]` });
    for (const nodeId of nodeIds) {
      const { attributes } = await cdp.send('DOM.getAttributes', { nodeId });
      const e = Number(attributes[attributes.indexOf(ELEMENT_MARK) + 1]);
      const { node } = await cdp.send('DOM.describeNode', { nodeId });
      const { nodes } = await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: true }).catch(() => ({ nodes: [] }));
      const byId = new Map(nodes.map((n) => [n.nodeId, n]));
      let self = nodes.find((n) => n.backendDOMNodeId === node.backendNodeId);
      const ancestry = (start, map) => {
        const path = [];
        for (let p = start; p; p = map.get(p.parentId)) {
          const role = p.role?.value ?? '';
          if (p.ignored || NON_SEMANTIC.has(role)) continue;
          const name = p.name?.value?.trim();
          path.unshift({ role, name: name || null });
        }
        return path;
      };
      if (self) {
        info[e] = { role: self.role?.value ?? null, name: (self.name?.value ?? '').trim(), ignored: !!self.ignored, path: ancestry(byId.get(self.parentId), byId) };
        continue;
      }
      // No accessibility node of its own (text-level elements such as <b>):
      // the path is that of the nearest ancestor that has one.
      for (let parentId = node.parentId; parentId; ) {
        const { node: pn } = await cdp.send('DOM.describeNode', { nodeId: parentId }).catch(() => ({ node: null }));
        if (!pn) break;
        const r = await cdp.send('Accessibility.getPartialAXTree', { nodeId: parentId, fetchRelatives: true }).catch(() => ({ nodes: [] }));
        const map = new Map(r.nodes.map((n) => [n.nodeId, n]));
        const anc = r.nodes.find((n) => n.backendDOMNodeId === pn.backendNodeId);
        if (anc) { info[e] = { role: null, name: '', ignored: true, path: ancestry(anc, map) }; break; }
        parentId = pn.parentId;
      }
    }
  } finally {
    await cdp.detach().catch(() => {});
  }
  return info;
}

// The element outlined, with surrounding page for context.
async function screenshot(page, rect) {
  const doc = await page.evaluate(() => ({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight }));
  const x = Math.max(0, rect.x - CONTEXT_PX), y = Math.max(0, rect.y - CONTEXT_PX);
  const width = Math.min(doc.w - x, rect.width + 2 * CONTEXT_PX, MAX_SHOT.width);
  const height = Math.min(doc.h - y, rect.height + 2 * CONTEXT_PX, MAX_SHOT.height);
  if (width <= 0 || height <= 0) return null;
  await page.evaluate((r) => {
    const o = document.createElement('div');
    o.id = 'wrkr-highlight';
    o.style.cssText = `position:absolute;left:${r.x - 3}px;top:${r.y - 3}px;width:${r.width + 6}px;height:${r.height + 6}px;outline:3px solid #d0021b;box-shadow:0 0 0 6px rgba(255,255,255,.85);z-index:2147483647;pointer-events:none`;
    document.body.append(o);
  }, rect);
  try {
    return await page.screenshot({ fullPage: true, clip: { x, y, width, height }, type: 'jpeg', quality: SHOT_QUALITY, animations: 'disabled', caret: 'hide', timeout: OP_BUDGET_MS });
  } catch {
    return null;
  } finally {
    await page.evaluate(() => document.getElementById('wrkr-highlight')?.remove()).catch(() => {});
  }
}

async function evidence(page, elements, screenshots) {
  const ax = await axInfo(page, Math.max(...Object.keys(elements).map(Number), -1) + 1).catch(() => []);
  for (const [i, el] of Object.entries(elements)) el.ax = ax[i] ?? null;
  if (!screenshots) return;
  await page.evaluate(() => { document.activeElement?.blur?.(); });
  for (const el of Object.values(elements)) {
    // Whole-document elements (html, head, title) have no useful crop.
    if (!el.rect || ['html', 'head', 'title', 'body', 'meta'].includes(el.tag)) continue;
    el.shot = await screenshot(page, el.rect);
  }
}

// Collect everything for the page in its current state. Elements the page
// removed during the check are looked up again on a fresh load (`reopen`
// opens the same page/state in a new context) by the DOM path recorded when
// their finding was made; their evidence is then marked `freshLoad`.
export async function collect(page, { screenshots = true, reopen } = {}) {
  const raw = await page.evaluate(describeInPage, [ELEMENT_MARK, ALL_STYLE_PROPS, EXCERPT_CHARS, SHAPE_NODES]);
  if (!raw) return null;
  await evidence(page, Object.fromEntries(raw.elements.map((el, i) => [i, el])), screenshots);
  const lost = raw.elements.map((el, e) => ({ e, path: el.path, el })).filter((x) => !x.el.connected && x.path);
  if (lost.length && reopen) {
    let fresh;
    try {
      fresh = await reopen();
      // (Only where what stands there is the same element: another one's looks and picture would be told as this one's.)
      const there = await inPage(fresh.page, (here, l) => l.map((p) => !!here(p)), lost.map(({ el }) => ({ path: el.path, tag: el.tag, excerpt: el.excerpt })));
      const found = await fresh.page.evaluate(describeInPage, [ELEMENT_MARK, ALL_STYLE_PROPS, EXCERPT_CHARS, SHAPE_NODES, lost.filter((_, i) => there[i]).map(({ e, path }) => ({ e, path }))]);
      await evidence(fresh.page, found, screenshots);
      for (const [e, d] of Object.entries(found)) {
        raw.elements[e] = { ...d, order: raw.elements[e].order, freshLoad: true };
      }
    } catch {
      // Evidence stays as recorded from the detached element.
    } finally {
      await fresh?.close?.().catch(() => {});
    }
  }
  return raw;
}

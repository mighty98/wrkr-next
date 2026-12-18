// Semantic structure: Chromium's accessibility tree (CDP), joined to the
// visual runs collected by collect.js through the data-vs element tags.
//
// For every text run: its position in the order assistive technology reads
// the page (depth-first over the accessibility tree, which is the order a
// screen reader's say-all and browse mode follow) and the chain of roles
// above it (heading + level, list/listitem, table/row/cell, link, landmark).

// Roles that convey a structural relationship for the text inside them.
export const HEADING_ROLES = new Set(['heading']);
export const LIST_ROLES = new Set(['list', 'listitem', 'ListMarker', 'directory', 'DescriptionList', 'DescriptionListTerm', 'DescriptionListDetail', 'term', 'definition', 'listbox', 'option', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tablist', 'tab', 'tree', 'treeitem', 'radiogroup', 'feed']);
export const TABLE_ROLES = new Set(['table', 'grid', 'treegrid', 'row', 'cell', 'gridcell', 'columnheader', 'rowheader', 'rowgroup']);
export const INTERACTIVE = new Set(['link', 'button', 'checkbox', 'radio', 'switch', 'textbox', 'searchbox', 'combobox', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab', 'slider', 'spinbutton', 'treeitem', 'PopUpButton', 'ToggleButton']);
export const LANDMARKS = new Set(['banner', 'navigation', 'main', 'complementary', 'contentinfo', 'region', 'search', 'form']);
// Roles whose own name labels the content: text that names one of these is
// conveyed to AT as that container's label.
const LABELLED_CONTAINERS = new Set(['group', 'region', 'dialog', 'alertdialog', 'list', 'table', 'grid', 'figure', 'navigation', 'complementary', 'form', 'radiogroup', 'tabpanel', 'section', 'article', 'listbox', 'menu', 'tree']);

export async function axJoin(page, vis) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    // backendNodeId -> { el: data-vs index of the element, or of a text node's parent; ord for text }
    const byBackend = new Map();
    const elOfBackend = new Map(); // element backendNodeId -> data-vs index (tagged elements only)
    const visit = (n, parentVs) => {
      let vs = parentVs;
      if (n.nodeType === 1) {
        const a = n.attributes ?? [];
        const i = a.indexOf('data-vs');
        vs = i >= 0 && i % 2 === 0 ? Number(a[i + 1]) : null;
        if (vs !== null) elOfBackend.set(n.backendNodeId, vs);
        let ord = 0;
        for (const c of n.children ?? []) {
          if (c.nodeType === 3) {
            if (c.nodeValue.trim()) { if (vs !== null) byBackend.set(c.backendNodeId, { el: vs, ord }); ord++; }
          } else visit(c, vs);
        }
        for (const s of n.shadowRoots ?? []) visit(s, null);
        if (n.contentDocument) { /* iframes: not collected */ }
      } else {
        for (const c of n.children ?? []) visit(c, null);
        for (const s of n.shadowRoots ?? []) visit(s, null);
      }
    };
    visit(root, null);

    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    const runByKey = new Map(vis.runs.map((r) => [`${r.el}:${r.ord}`, r]));
    const rootNode = nodes.find((n) => !n.parentId) ?? nodes[0];
    let order = 0;
    const imageByEl = new Map(vis.images.map((im) => [im.el, im]));
    const elAx = new Map(); // data-vs element index -> { role, name, level, ignored, chain }
    const prop = (n, name) => n.properties?.find((p) => p.name === name)?.value?.value;
    // Iterative DFS keeping the chain of non-ignored ancestors.
    const stack = [[rootNode, []]];
    const names = []; // accessible names of labelled containers, for "text names a container"
    while (stack.length) {
      const [n, chain] = stack.pop();
      if (!n) continue;
      const role = n.role?.value;
      const me = n.ignored ? null : { role, name: n.name?.value ?? '', level: prop(n, 'level') ?? null, id: n.nodeId };
      const vsEl = n.backendDOMNodeId !== undefined ? elOfBackend.get(n.backendDOMNodeId) : undefined;
      if (vsEl !== undefined && !elAx.has(vsEl)) {
        elAx.set(vsEl, { role: n.ignored ? null : role, ignored: !!n.ignored, name: n.name?.value ?? '', chain });
        // Images are read in sequence with text: they take a reading position too.
        const im = !n.ignored && imageByEl.get(vsEl);
        if (im && im.at === undefined) im.at = order++;
      }
      if (me && LABELLED_CONTAINERS.has(role) && me.name) names.push(me.name.replace(/\s+/g, ' ').trim());
      if (!n.ignored && (role === 'StaticText' || role === 'text') && n.backendDOMNodeId !== undefined) {
        const t = byBackend.get(n.backendDOMNodeId);
        const run = t && runByKey.get(`${t.el}:${t.ord}`);
        if (run && run.at === undefined) { run.at = order++; run.chain = chain; }
      }
      const next = me ? [...chain, me] : chain;
      const kids = (n.childIds ?? []).map((id) => byId.get(id));
      for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i], next]);
    }
    for (const r of vis.runs) if (r.at === undefined) { r.at = -1; r.chain = r.chain ?? null; }
    for (const im of vis.images) {
      const a = elAx.get(im.el);
      im.ax = a ? { role: a.role, ignored: a.ignored, name: a.name } : null;
      im.chain = a?.chain ?? null;
      if (im.at === undefined) im.at = -1;
    }
    vis.labelNames = names;
    vis.elAx = Object.fromEntries([...elAx].map(([k, v]) => [k, { role: v.role, ignored: v.ignored, name: v.name.slice(0, 200) }]));
    vis.axNodes = nodes.length;
    return vis;
  } finally {
    await cdp.detach().catch(() => {});
  }
}

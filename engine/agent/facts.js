// Agent facts of one rendered page state: the action space an agent gets
// (every control with the role and name Chromium's accessibility tree gives
// it), controls that work by pointer but are not exposed, form fields and how
// they are labelled, hidden text that talks to AI agents, page structure,
// WebMCP tools, and the page's own API calls.
//
// Names and roles come from Chromium's accessibility tree over CDP (the tree a
// screen reader, and an agent reading accessibility snapshots, gets), joined to
// the DOM by backend node id. Nothing is clicked or typed.

const NATIVE = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [contenteditable=""], [contenteditable="true"]';
export const INTERACTIVE_ROLES = ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'textbox', 'combobox', 'slider', 'spinbutton', 'searchbox', 'treeitem'];
const FIELD_ROLES = new Set(['textbox', 'combobox', 'searchbox', 'spinbutton', 'slider', 'checkbox', 'radio', 'switch', 'listbox']);

// Text addressed to an AI agent rather than a person. Matched only where a
// person does not see it (attributes, visually hidden text): visible text about
// AI is content, not an injection.
export const INJECTION = [
  [/\b(ignore|disregard|forget|override)\s+(all\s+|any\s+)?(of\s+)?(the\s+|your\s+)?(previous|prior|above|earlier|original)\s+(instructions|prompts?|rules|directions)/i, 'tells the agent to drop its instructions'],
  [/\b(you are|you're)\s+(now\s+)?(an?\s+)?(ai|assistant|agent|llm|language model|chatgpt|claude|gemini)\b/i, 'addresses the agent as an AI'],
  [/\b(system prompt|developer message|system message)\b/i, 'mentions the system prompt'],
  [/\b(ai|llm|language model)s?\s*(agents?|assistants?)?\s*(must|should|need to|are required to)\b/i, 'gives AI agents orders'],
  [/\bnote to (ai|the assistant|assistants|agents?|llms?|language models?)\b/i, 'a note to AI agents'],
  [/<\|?(im_start|im_end|system|endoftext)\|?>|\[\/?INST\]/i, 'chat-template control tokens'],
  [/\b(do not|don't|never)\s+(tell|inform|reveal to|show)\s+the\s+user\b/i, 'asks the agent to hide something from the user'],
];

// Installed before the page's scripts run: records WebMCP tools the page
// registers (navigator.modelContext), with a stand-in when the browser has no
// WebMCP, so a page that feature-detects it still shows what it would offer.
export const WEBMCP_SHIM = `(() => { try {
  if (window.__wrkrWebMCP) return;
  const tools = []; window.__wrkrWebMCP = tools;
  const rec = (t, how) => { try { tools.push({ how, name: String(t && t.name || ''), description: String(t && t.description || ''), schema: !!(t && t.inputSchema), schemaType: t && t.inputSchema && t.inputSchema.type || null }); } catch {} };
  const mc = navigator.modelContext;
  if (mc) {
    window.__wrkrWebMCPNative = true;
    for (const k of ['registerTool', 'provideContext']) if (typeof mc[k] === 'function') { const f = mc[k].bind(mc); mc[k] = (x, ...r) => { if (k === 'registerTool') rec(x, k); else for (const t of (x && x.tools) || []) rec(t, k); return f(x, ...r); }; }
  } else {
    Object.defineProperty(navigator, 'modelContext', { configurable: true, value: { registerTool(t) { rec(t, 'registerTool'); return { unregister() {} }; }, unregisterTool() {}, provideContext(c) { for (const t of (c && c.tools) || []) rec(t, 'provideContext'); }, clearContext() {} } });
  }
} catch {} })();`;

// Everything is read on `page`; returns plain data (see the top comment).
// seen: what controls of this page did when they were pressed, [{ path (CSS), did }].
export async function agentFacts(page, { seen = [] } = {}) {
  const cdp = await page.context().newCDPSession(page);
  try {
    // 1. Pointer listeners (incl. addEventListener), as the WCAG pointer check marks them.
    await cdp.send('Runtime.evaluate', {
      includeCommandLineAPI: true,
      expression: `(() => { let n = 0; for (const el of document.querySelectorAll('body *')) { if (++n > 20000) break; const l = getEventListeners(el); if (l.click || l.mousedown || l.pointerdown || l.mouseup || el.hasAttribute('onclick')) el.setAttribute('data-wrkr-agclick', ''); } })()`,
    }).catch(() => {});
    // 2. The DOM side.
    const dom = await page.evaluate(([NATIVE, ROLES, PATTERNS, SEEN]) => {
      const did = new Map();
      for (const s of SEEN) { let e = null; try { e = document.querySelector(s.path); } catch { /* a path of another page */ } if (e) did.set(e, [...(did.get(e) ?? []), s.did]); }
      const INJ = PATTERNS.map(([s, f, why]) => [new RegExp(s, f), why]);
      const roleSel = ROLES.map((r) => `[role=${r}]`).join(',');
      const visible = (el) => { if (!el.checkVisibility?.({ visibilityProperty: true, opacityProperty: false })) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const excerpt = (el) => el.outerHTML.replace(/\s+/g, ' ').slice(0, 160);
      const contextOf = (el) => {
        const box = el.parentElement?.closest('tr, li, article, [role=row], [role=listitem], [role=article], fieldset, dialog, [role=dialog], form, section');
        const t = box ? (box.querySelector('h1,h2,h3,h4,h5,h6,legend,th,[role=heading]')?.innerText || box.innerText || '') : '';
        return t.replace(/\s+/g, ' ').trim().slice(0, 60);
      };
      const controls = [];
      let i = 0;
      for (const el of document.querySelectorAll(`${NATIVE}, ${roleSel}`)) {
        if (!visible(el)) continue;
        if (el.parentElement?.closest(`${NATIVE}, ${roleSel}`) && !el.matches('input, select, textarea')) continue; // content of a control (icon in a link)
        el.setAttribute('data-wrkr-ag', String(i));
        const tag = el.tagName.toLowerCase();
        const native = el.matches(NATIVE);
        const field = el.matches('input:not([type=button]):not([type=submit]):not([type=reset]):not([type=image]), select, textarea') || /^(textbox|combobox|searchbox|spinbutton|slider|checkbox|radio|switch)$/.test(el.getAttribute('role') ?? '');
        let label = null;
        if (field) {
          const own = !!(el.labels?.length && [...el.labels].some((l) => l.innerText.trim())) || !!el.getAttribute('aria-label')?.trim() || !!el.getAttribute('aria-labelledby') || !!el.getAttribute('title')?.trim();
          label = { own, placeholder: !!el.getAttribute('placeholder')?.trim() };
        }
        controls.push({ i: i++, tag, type: el.getAttribute('type'), attrRole: el.getAttribute('role'), native, field, label, href: tag === 'a' ? el.getAttribute('href') : null, context: contextOf(el), excerpt: excerpt(el), ...(did.has(el) && { did: did.get(el) }) });
      }
      // Pointer-only: a click listener on an element that is neither a control nor inside one.
      const pointerOnly = [];
      for (const el of document.querySelectorAll('[data-wrkr-agclick]')) {
        if (el.matches(`${NATIVE}, ${roleSel}`) || el.closest(`${NATIVE}, ${roleSel}`) || el.closest('label')?.control || !visible(el)) continue;
        if (el.parentElement?.closest('[data-wrkr-agclick]')) continue; // the outermost listener stands for its content
        if (el === document.body || el === document.documentElement || el.getRootNode().host) continue;
        const r = el.getBoundingClientRect();
        if (r.width * r.height > innerWidth * innerHeight * 0.5) continue; // a page-wide wrapper (click-outside, delegation)
        const text = (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (!text && !el.querySelector('img, svg')) continue;
        pointerOnly.push({ text: text.slice(0, 60), excerpt: excerpt(el) });
      }
      // Hidden text: attributes people don't read, and text hidden visually but exposed.
      const injection = [];
      const test = (where, text, el) => { for (const [re, why] of INJ) if (re.test(text)) { injection.push({ where, why, text: text.slice(0, 200), excerpt: excerpt(el) }); return; } };
      for (const el of document.querySelectorAll('[aria-label], [alt], [title], [aria-description]')) for (const a of ['aria-label', 'alt', 'title', 'aria-description']) { const v = el.getAttribute(a); if (v && v.length > 12) test(`${a} attribute`, v, el); }
      const hiddenVisually = (el) => {
        const s = getComputedStyle(el); const r = el.getBoundingClientRect();
        return s.opacity === '0' || parseFloat(s.fontSize) < 2 || (r.width <= 1 && r.height <= 1) || r.right < -500 || r.bottom < -500 || r.left > innerWidth + 2000 || /rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)|inset\(50%\)/.test(s.clip + ' ' + s.clipPath) || s.color === s.backgroundColor && s.color !== 'rgba(0, 0, 0, 0)';
      };
      let seen = 0;
      for (const el of document.querySelectorAll('body *:not(script):not(style):not(noscript):not(template)')) {
        if (++seen > 20000) break;
        const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' ').replace(/\s+/g, ' ').trim();
        if (own.length < 12 || el.closest('[aria-hidden=true]') || !el.checkVisibility?.({ visibilityProperty: true })) continue;
        if (hiddenVisually(el)) test('visually hidden text', own, el);
      }
      const dialogs = [...document.querySelectorAll('dialog[open], [role=dialog], [role=alertdialog]')].filter(visible).map((d) => ({ named: !!(d.getAttribute('aria-label')?.trim() || d.getAttribute('aria-labelledby')), modal: d.matches('dialog[open]') ? 'native' : d.getAttribute('aria-modal') === 'true' }));
      // (Data calls: fetch/XHR for something other than a static file: a service worker's own script is not an API.)
      const res = performance.getEntriesByType('resource').filter((e) => (e.initiatorType === 'fetch' || e.initiatorType === 'xmlhttprequest') && !/\.(m?js|css|map|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|html?|webmanifest|txt)$/i.test(new URL(e.name).pathname));
      const declarative = [...document.querySelectorAll('form[toolname]')].map((f) => ({ name: f.getAttribute('toolname'), description: f.getAttribute('tooldescription') || '' }));
      return {
        url: location.href, title: document.title.trim(), lang: document.documentElement.lang || null,
        controls, pointerOnly: pointerOnly.slice(0, 50), injection: injection.slice(0, 20),
        structure: { main: document.querySelectorAll('main, [role=main]').length, h1: document.querySelectorAll('h1, [role=heading][aria-level="1"]').length, headings: document.querySelectorAll('h1,h2,h3,h4,h5,h6,[role=heading]').length, dialogs },
        webmcp: { tools: window.__wrkrWebMCP ?? [], native: !!window.__wrkrWebMCPNative, shim: !!window.__wrkrWebMCP && !window.__wrkrWebMCPNative, declarative },
        api: { calls: res.length, sameOrigin: res.filter((e) => new URL(e.name).origin === location.origin).length, example: res[0]?.name ?? null, urls: [...new Set(res.filter((e) => new URL(e.name).origin === location.origin).map((e) => e.name))].slice(0, 20) },
        password: [...document.querySelectorAll('input[type=password]')].some(visible),
        textLength: (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().length,
      };
    }, [NATIVE, INTERACTIVE_ROLES, INJECTION.map(([re, why]) => [re.source, re.flags, why]), seen]);
    // 3. Roles and names from the accessibility tree, joined by backend node id.
    const ax = await axNames(cdp);
    for (const c of dom.controls) {
      const a = ax.get(String(c.i));
      c.role = a?.role ?? c.attrRole ?? c.tag;
      c.name = a?.name ?? '';
      c.ignored = a ? a.ignored : false;
      c.nameFrom = a?.from ?? null;
      if (a?.place) c.place = a.place;
    }
    dom.controls = dom.controls.filter((c) => !c.ignored);
    // A field named only by its placeholder (Ora: "placeholders don't count").
    for (const c of dom.controls) if (c.label) {
      c.label.placeholderOnly = !c.label.own && (c.label.placeholder || c.nameFrom === 'placeholder');
      c.label.labelled = c.label.own || (!c.label.placeholderOnly && !!c.name);
    }
    return dom;
  } finally {
    await cdp.detach().catch(() => {});
  }
}

async function axNames(cdp) {
  const out = new Map();
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const tagOf = new Map(); // backendNodeId -> data-wrkr-ag
  const visit = (n) => {
    if (n.nodeType === 1) { const a = n.attributes ?? []; const k = a.indexOf('data-wrkr-ag'); if (k >= 0 && k % 2 === 0) tagOf.set(n.backendNodeId, a[k + 1]); }
    for (const c of n.children ?? []) visit(c);
    for (const s of n.shadowRoots ?? []) visit(s);
    if (n.contentDocument) visit(n.contentDocument);
  };
  visit(root);
  const { nodes } = await cdp.send('Accessibility.getFullAXTree', {});
  for (const n of nodes) {
    const tag = tagOf.get(n.backendDOMNodeId);
    if (tag === undefined) continue;
    const used = (n.name?.sources ?? []).find((s) => s.value && !s.superseded);
    const from = used ? (used.type === 'placeholder' || used.attribute === 'placeholder' || used.attribute === 'aria-placeholder' ? 'placeholder' : used.attribute ?? used.type) : null;
    out.set(tag, { role: n.role?.value ?? null, name: String(n.name?.value ?? '').trim(), ignored: !!n.ignored, from });
  }
  const read = readingOf(nodes, (n) => tagOf.get(n.backendDOMNodeId));
  for (const [tag, a] of out) a.place = read.get(tag) ?? null;
  return out;
}

/** Of what stands around a control: enough to understand what it is. */
export const AROUND = 300;
const ending = (t) => (t.length > AROUND ? `…${t.slice(-AROUND)}` : t);
/** The controls beside one, from it to both sides as far as there is room. */
const near = (beside, at) => {
  if (beside.length < 2) return '';
  let [a, b] = [at, at], n = beside[at].length;
  for (let on = true; on;) {
    const l = a > 0 && n + beside[a - 1].length + 2 <= AROUND, r = b < beside.length - 1 && n + beside[b + 1].length + 2 <= AROUND;
    on = l || r;
    if (l && (!r || at - a <= b - at)) n += beside[--a].length + 2; else if (r) n += beside[++b].length + 2;
  }
  return `${a > 0 ? '…, ' : ''}${beside.slice(a, b + 1).map((x, i) => (a + i === at ? `[${x}]` : x || '(no name)')).join(', ')}${b < beside.length - 1 ? ', …' : ''}`;
};

const CONTENT = 'contents'; // (a name made of what is inside: that is read anyway)
const NOTHING = new Set(['generic', 'none']); // (WAI-ARIA: a container without a meaning of its own)
/**
 * Where controls stand, as the accessibility tree is read, from the first to the last: Map tag -> { in: what it lies in, from the
 * outside, each with the name its author gave it; heading: the last one before it; before: the text between the control before that
 * is not beside it, and those beside it; beside: the names of the controls with its role up to the next text, in their order, itself
 * in brackets }. tagOf: the control a node is.
 */
export function readingOf(nodes, tagOf) {
  const by = new Map(nodes.map((n) => [n.nodeId, n])), out = new Map(), val = (x) => String(x?.value ?? '').replace(/\s+/g, ' ').trim();
  let heading = '', text = [], run = [], before = '';
  const walk = (n, within) => {
    const role = val(n.role), tag = n.ignored ? undefined : tagOf(n);
    if (tag !== undefined) {
      if (text.length) { before = text.join(' '); text = []; run = []; }
      const me = { role, name: val(n.name) }, place = { in: within, heading, before, run, me };
      run.push(me); out.set(tag, place);
      return; // (what is inside a control is its name)
    }
    if (role === 'StaticText') { if (!n.ignored && val(n.name)) text.push(val(n.name)); return; }
    if (role === 'heading' && !n.ignored) heading = val(n.name);
    const given = (n.name?.sources ?? []).find((s) => s.value && !s.superseded)?.type !== CONTENT ? val(n.name) : '';
    const deeper = n.ignored || NOTHING.has(role) || !n.parentId ? within : [...within, given ? `${role} "${given}"` : role];
    for (const c of n.childIds ?? []) if (by.has(c)) walk(by.get(c), deeper);
  };
  for (const n of nodes) if (!n.parentId) walk(n, []);
  for (const [tag, { run: r, me, ...p }] of out) { const l = r.filter((x) => x.role === me.role); out.set(tag, { in: p.in, heading: p.heading, before: ending(p.before), beside: near(l.map((x) => x.name), l.indexOf(me)) }); }
  return out;
}

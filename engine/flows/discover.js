// Task discovery: what a page lets a sighted pointer user do, found from
// structure and from what the pointer's actions observably do. No keyword
// lists: a task's goal is an effect seen in the DOM or URL.
//
// A task is a list of stages; each stage acts on one target and has a goal:
//   { action: 'click' | 'hover' | 'form', target: { path, text, ... }, goal }
//   goal: { url } | { shown: [{ path, text }] } | { hidden: [...] } | { submit: { form } }
// Sources:
//   forms        every <form> with a visible field; goal: its submit event
//   navigation   links inside navigation landmarks; goal: the link's URL
//   controls     every element a pointer user can see as clickable (native
//                and ARIA controls, own click listeners, the pointer cursor);
//                clicked by the baseline on a fresh page: a URL change, newly
//                shown or hidden text becomes the goal
//   hover        elements with hover listeners or :hover style rules; goal:
//                the text that hovering shows
//   inside       controls and links that appear in content a stage showed
//                (dialogs, menus, disclosures): a second stage after it,
//                up to BUDGET.depth stages
import { BUDGET, NATIVE, fresh, act, observed } from './page.js';

// In-page: the candidates. `scope` limits to descendants of the given paths
// (content a previous stage showed).
// With "usable", what the app listens for is known (cli/verify/aim.js left it in
// the page: element -> [{ event, far, at }], from what was added as a listener and
// the functions a library keeps on its elements): that decides what can be used, not the listener
// registry and the pointer cursor, and each candidate says by which function it
// is answered (at) and how far that is from what is looked for (far; null: no
// way known). What shows only under the pointer is there too (shown: false).
const EVENTS = {
  click: ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend'],
  typing: ['input', 'change', 'beforeinput', 'blur', 'focusout', 'keydown', 'keyup', 'keypress'],
  hover: ['mouseover', 'mouseenter', 'pointerover', 'pointerenter'],
};
/**
 * The arguments of CANDIDATES for what the app is heard to listen for. most: of elements that are alike and answered by
 * the same function (the cells of a grid, the rows of a list) so many are told, the first ones and the last.
 */
export const usable = (most) => [NATIVE, null, { EVENTS, most }];
export const CANDIDATES = ([NATIVE, scope, app = null]) => {
  const F = window.__flows;
  const pathOf = F.pathOf;
  const roots = scope ? scope.map((p) => { try { return document.querySelector(p); } catch { return null; } }).filter(Boolean) : [document.body];
  const inScope = (el) => !!parts || roots.some((r) => r === el || r.contains(el));
  const ears = (app && window.__wrkrHeard) || new Map(), parts = app && window.__wrkrParts;   // (parts.js: what the page is made of, web components too)
  // An element's place without its number among its like.
  const places = new Map(), place = (el) => { if (!el?.localName) return ''; if (!places.has(el)) places.set(el, `${place(parts ? parts.over(el) : el.parentElement)} > ${el.localName}${el.id ? `#${el.id}` : ''}`); return places.get(el); };
  // Those that can be seen; where many are alike, no more are looked at than are told, and how many that leaves out is said.
  let more = 0;
  const few = (els, answer) => {
    if (!app) return els.filter(visible);
    const by = new Map(), out = new Set();
    for (const el of els) { const k = `${answer(el)?.at} ${place(el)}`; (by.get(k) ?? by.set(k, []).get(k)).push(el); }
    for (const l of by.values()) {
      let n = 0, i = 0;
      for (; i < l.length && n < app.most - 1; i++) if (visible(l[i])) { out.add(l[i]); n++; }
      for (let k = l.length - 1; k >= i; k--) if (visible(l[k])) { out.add(l[k]); more += k - i; break; }
    }
    return els.filter((el) => out.has(el));
  };
  const nearer = (a, b) => (a.far ?? Infinity) - (b.far ?? Infinity);
  const ownEar = (el, events) => (ears.get(el) ?? []).filter((h) => events.includes(h.event)).sort(nearer)[0];
  // The function that answers for an element: its own, else that of what it stands in. ears: all of that one's, { event, at, to }.
  const way = (el, ...kinds) => {
    if (!app) return {};
    const events = kinds.flatMap((k) => app.EVENTS[k] ?? [k]);
    for (let x = el; x; x = parts.up(x)) { const h = ownEar(x, events); if (h) return { far: h.far, at: h.at, ears: ears.get(x).filter((e) => events.includes(e.event)), shown: F.isVisible(el) }; }
    return { far: null, at: null, ears: [], shown: F.isVisible(el) };
  };
  const boxed = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && el.checkVisibility({ checkVisibilityCSS: true }) && !el.matches(':disabled, [aria-disabled=true]'); };
  const visible = (el) => (app ? boxed(el) : F.isVisible(el));
  const text = (el) => (el.innerText ?? el.value ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const all = parts ? [document.body, ...parts.roots().flatMap((r) => [...(r === document ? r.body : r).querySelectorAll('*')])] : [...new Set(roots.flatMap((r) => [r, ...r.querySelectorAll('*')]))];

  // Forms: fields a user fills, and the control that submits.
  const FIELD = 'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=image]):not([type=reset]), select, textarea';
  const labelOf = (f) => {
    const own = [...(f.labels ?? [])].map((l) => { const c = l.cloneNode(true); c.querySelectorAll('input, select, textarea, button').forEach((x) => x.remove()); return c.textContent; }).join(' ');
    return own.replace(/\s+/g, ' ').trim();
  };
  const forms = (parts ? parts.all('form') : [...document.forms]).filter(inScope).map((form) => {
    const fields = [...form.elements].filter((f) => f.matches(FIELD) && visible(f) && !f.disabled).map((f) => ({
      path: pathOf(f), tag: f.localName, type: f.localName === 'input' ? (f.type || 'text') : f.localName, name: f.name || null, ...(app ? { id: f.id } : {}),
      required: f.required, pattern: f.getAttribute('pattern'), min: f.getAttribute('min'), max: f.getAttribute('max'), step: f.getAttribute('step'),
      minlength: f.minLength >= 0 ? f.minLength : null, maxlength: f.maxLength >= 0 ? f.maxLength : null,
      label: labelOf(f), placeholder: f.getAttribute('placeholder'),
      options: f.localName === 'select' ? [...f.options].map((o) => ({ value: o.value, text: o.text.trim(), disabled: o.disabled })) : null,
      group: f.type === 'radio' ? f.name : null, ...(app ? { value: f.value, checked: !!f.checked, ears: way(f, 'typing', 'click').ears } : {}),
    }));
    // HTML: the form's default button is the first submit button in tree order.
    const submit = [...form.elements].find((e) => (e.localName === 'button' && (e.type === 'submit')) || (e.localName === 'input' && ['submit', 'image'].includes(e.type)));
    return {
      path: pathOf(form), novalidate: form.noValidate, method: form.method, action: form.getAttribute('action'), actionUrl: form.action, fields,
      submit: submit && visible(submit) ? { path: pathOf(submit), text: text(submit) || submit.value || submit.getAttribute('aria-label') || '' } : null,
      ...(app ? { ...[way(form, 'submit'), ...(submit ? [way(submit, 'click')] : []), ...[...form.elements].map((x) => way(x, 'typing'))].sort(nearer).find((w) => w.at) ?? { far: null, at: null }, ears: [way(form, 'submit'), ...(submit ? [way(submit, 'click')] : [])].flatMap((w) => w.ears) } : {}),
    };
  }).filter((f) => f.fields.length);
  const inForm = new Set(forms.flatMap((f) => [...f.fields.map((x) => x.path), f.submit?.path]).filter(Boolean));

  // Navigation landmarks' links.
  const navLinks = [];
  const seenHref = new Set();
  for (const a of all) {
    if (!a.matches('a[href]') || !a.closest('nav, [role=navigation]') || !visible(a) || a.target === '_blank') continue;
    const href = a.href;
    if (!/^https?:/.test(href) || seenHref.has(href)) continue;
    seenHref.add(href);
    navLinks.push({ path: pathOf(a), text: text(a), href, ...way(a, 'click') });
  }

  // Controls a pointer user sees as clickable. The pointer cursor counts
  // where it starts (its parent shows another cursor): what is under it is
  // one control.
  const pointer = (el) => getComputedStyle(el).cursor === 'pointer' && (!el.parentElement || getComputedStyle(el.parentElement).cursor !== 'pointer');
  // The widget a control is an item of (a menu, list box, grid, tab list,
  // toolbar or list) and its template (tag, role, classes without numbers, the
  // tags of its children): sibling items of one template answer keys alike
  // (reveal.js actionsOf).
  const WIDGET = '[role=menu], [role=menubar], [role=listbox], [role=grid], [role=treegrid], [role=tree], [role=tablist], [role=radiogroup], [role=toolbar], [role=list], ul, ol, tbody';
  const widgetOf = (el) => { const w = el.parentElement?.closest(WIDGET); return w ? pathOf(w) : null; };
  const templateOf = (el) => [el.localName, el.getAttribute('role') ?? '', [...el.classList].map((c) => c.replace(/\d+/g, '')).sort().join('.'), [...el.children].map((c) => c.localName).join(',')].join('|');
  // Where a target is in a layout region (a header, navigation, footer, aside or
  // toolbar): the smallest group in it holding the target (a toolbar, menu, button
  // group, list or form), else the target itself. A group with the same structure
  // acted on from an earlier page state is not acted on again (reveal.js covered);
  // the whole region is not compared, so a header showing each page's title still
  // counts as the same header. `shell`: in the app's shell (header, navigation,
  // footer), acted on after the page's own content.
  const REGION = 'header, nav, footer, aside, [role=banner], [role=navigation], [role=contentinfo], [role=complementary], [role=toolbar]';
  const SHELL = 'header, nav, footer, [role=banner], [role=navigation], [role=contentinfo]';
  const GROUP = '[role=toolbar], [role=menubar], [role=menu], [role=group], [role=tablist], [role=radiogroup], [role=listbox], [role=navigation], nav, ul, ol, form';
  const placeOf = (el) => {
    const r = el.closest(REGION);
    if (!r) return { region: null, shell: false };
    const g = el.parentElement?.closest(GROUP);
    return { region: pathOf(g && r.contains(g) ? g : el), shell: !!el.closest(SHELL) };
  };
  const controls = [], clickable = [];
  for (const el of all) {
    // Links to another document are routes, and so are hash routes (#/orders);
    // links within this document (fragment, script) act like buttons and are probed.
    const sameDoc = el.matches('a[href]') && ((el.href.split('#')[0] === location.href.split('#')[0] && !el.hash.startsWith('#/')) || el.protocol === 'javascript:');
    if ((!app && !visible(el)) || el.matches(FIELD) || (el.matches('a[href]') && !sameDoc) || el === document.body) continue;
    if (inForm.size && inForm.has(pathOf(el))) continue;
    const heard = app && ownEar(el, app.EVENTS.click);
    const own = app ? heard : F.listeners?.click?.has(el) || el.onclick || el.onmousedown || el.onmouseup || el.onpointerdown;
    // Content inside a native control activates that control.
    if (!heard && el.parentElement?.closest('a[href], button, summary, [role=button], [role=link]')) continue;
    // (A listener around things that can be used themselves hears those: it is their way, not a button of its own.)
    if (app ? el.matches('a[href], button, summary, input') || (heard && (heard.far !== null || !el.querySelector('a[href], button, input, select, textarea, summary'))) : el.matches(NATIVE) && !el.matches('iframe, [tabindex="-1"]') || own || pointer(el)) {
      clickable.push(el);
    }
  }
  for (const el of few(clickable, (el) => way(el, 'click'))) controls.push({ path: pathOf(el), text: text(el), name: el.getAttribute('aria-label'), tag: el.localName, role: el.getAttribute('role'), expanded: el.getAttribute('aria-expanded'), popup: el.getAttribute('aria-haspopup'), controls: el.getAttribute('aria-controls'), native: el.matches(NATIVE), focusable: el.tabIndex >= 0 && !el.matches('[disabled]'), activator: el.matches('button, a[href], summary, input[type=button], input[type=submit], input[type=reset], input[type=image]'), widget: widgetOf(el), template: templateOf(el), ...placeOf(el), ...way(el, 'click') });

  // Option-driven fields, in or out of forms: each option of a native select,
  // each checkbox and radio (by its own box, or its label when the box is
  // styled away), and the text fields keys act on.
  const nameOfField = (f) => labelOf(f) || f.getAttribute('aria-label') || f.getAttribute('placeholder') || f.name || '';
  const fieldEls = all.filter((f) => f.matches(FIELD) && !f.disabled);
  const selects = fieldEls.filter((f) => f.localName === 'select' && visible(f)).map((f) => ({
    path: pathOf(f), text: nameOfField(f), tag: 'select', multiple: f.multiple, ...placeOf(f), ...way(f, 'typing'), ...(app ? { inForm: !!f.form, heard: ears.has(f) } : {}),
    options: [...f.options].filter((o) => !o.disabled).map((o) => ({ value: o.value, text: o.text.replace(/\s+/g, ' ').trim(), selected: o.selected })),
  }));
  const toggles = fieldEls.filter((f) => f.localName === 'input' && ['checkbox', 'radio'].includes(f.type)).map((f) => {
    const label = [...(f.labels ?? [])].find(visible);
    return (visible(f) || label) ? { path: pathOf(f), text: nameOfField(f), tag: 'input', type: f.type, checked: f.checked, label: label ? pathOf(label) : null, native: true, focusable: true, ...placeOf(f), ...way(f, 'click', 'change', 'input'), ...(app ? { inForm: !!f.form, heard: ears.has(f), name: f.name, value: f.value } : {}) } : null;
  }).filter(Boolean);
  const asked = (f) => ({ type: f.localName === 'input' ? f.type : f.localName, min: f.getAttribute('min'), max: f.getAttribute('max'), step: f.getAttribute('step'), pattern: f.getAttribute('pattern'), minlength: f.minLength >= 0 ? f.minLength : null, maxlength: f.maxLength >= 0 ? f.maxLength : null });
  const editable = app ? all.filter((e) => e.matches('[contenteditable=""], [contenteditable=true]')) : [];
  const fields = [...fieldEls.filter((f) => visible(f) && f.localName !== 'select' && !['checkbox', 'radio', ...(app ? ['color', 'file'] : ['range', 'color', 'file'])].includes(f.type) && !(app && f.readOnly)), ...editable.filter(visible)].map((f) => ({ path: pathOf(f), text: nameOfField(f), tag: f.localName, role: f.getAttribute('role'), field: true, inForm: !!f.form, native: true, focusable: true, ...placeOf(f), ...(app ? { ...way(f, 'typing'), heard: ears.has(f), meta: asked(f), filled: !!(f.value ?? f.textContent), value: f.value ?? f.textContent, name: f.name || f.id } : {}) }));
  // Links outside navigation landmarks are tasks only inside shown content.
  const inNav = new Set(navLinks.map((n) => n.path));
  const contentLinks = scope || app ? few(all.filter((a) => a.matches('a[href]') && a.target !== '_blank' && !inNav.has(pathOf(a))), (a) => way(a, 'click')).map((a) => ({ path: pathOf(a), text: text(a), href: a.href, ...way(a, 'click') })) : [];
  // Double and right clicks, only known where the app is heard to listen for them.
  const twice = [...ears.keys()].filter((el) => inScope(el) && ['dblclick', 'contextmenu'].some((e) => ownEar(el, [e]))).flatMap((el) => [['dblclick', 'dblclick'], ['contextmenu', 'rightclick']].flatMap(([event, kind]) => (ownEar(el, [event]) ? [[kind, event, el]] : [])));

  // Hover: own hover listeners, and elements a :hover style rule matches
  // with something after the :hover compound (it styles other content).
  const hover = new Set();
  for (const el of all) if (app ? ownEar(el, app.EVENTS.hover) : F.listeners?.hover?.has(el) || el.onmouseover || el.onmouseenter) hover.add(el);
  const rules = [];
  const walk = (list, root) => { for (const r of list) { if (r.cssRules && !r.selectorText) walk(r.cssRules, root); else if (r.selectorText) rules.push([r.selectorText, root]); } };
  for (const root of parts ? parts.roots() : [document]) for (const s of [...root.styleSheets, ...(parts ? root.adoptedStyleSheets : [])]) { try { walk(s.cssRules, root); } catch {} }
  for (const [sel, root] of rules) for (const part of sel.split(',')) {
    const m = /^(.*?:hover)(?=[\s>+~])(.*)$/.exec(part.trim());
    if (!m || !m[2].trim()) continue;
    const host = m[1].replace(/:hover/g, '');
    try { for (const el of root.querySelectorAll(host || '*')) if (inScope(el) && visible(el)) hover.add(el); } catch {}
  }
  const others = ['dblclick', 'rightclick'].flatMap((k) => few(twice.filter(([kind]) => kind === k).map(([, , el]) => el), (el) => way(el, k === 'dblclick' ? k : 'contextmenu')).map((el) => ({ kind: k, path: pathOf(el), text: text(el), ...way(el, k === 'dblclick' ? k : 'contextmenu') })));
  const hovers = few([...hover], (el) => way(el, 'hover')).map((el) => ({ path: pathOf(el), text: text(el), tag: el.localName, ...placeOf(el), ...way(el, 'hover') }));
  return { forms, navLinks, controls, contentLinks, hovers, selects, toggles, fields, url: location.href, ...(app ? { others, more } : {}) };
};

const goalOf = (e) => {
  if (e.popup) return { popup: e.popup };
  if (e.navigation && !e.navigation.startsWith('chrome-error:')) return { url: e.navigation };
  if (e.url && !e.url.startsWith('chrome-error:')) return { url: e.url };
  if (e.shown.length) return { shown: e.shown };
  if (e.hidden.length) return { hidden: e.hidden };
  return null;
};

// Where a pointer user aims: the centre of the first of the element's boxes
// (a link wrapped over two lines has two) where hit-testing returns the
// element or something inside it; else the centre of its bounding box.
export async function center(page, path) {
  const loc = page.locator(path).first();
  await loc.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
  const aim = await page.evaluate((path) => {
    let el = null;
    try { el = document.querySelector(path); } catch {}
    if (!el) return null;
    for (const r of el.getClientRects()) {
      if (!r.width || !r.height) continue;
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      if (hit && (hit === el || el.contains(hit))) return { x, y };
    }
    return null;
  }, path).catch(() => null);
  if (aim) return aim;
  const box = await loc.boundingBox().catch(() => null);
  return box && { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
export async function pointer(page, action, path) {
  const c = await center(page, path);
  if (!c) return null;
  return observed(page, () => (action === 'hover' ? page.mouse.move(c.x, c.y) : page.mouse.click(c.x, c.y)));
}
const click = async (page, path) => !!(await pointer(page, 'click', path));
const hover = async (page, path) => !!(await pointer(page, 'hover', path));

/** Perform stages the baseline way (pointer). Returns false if a stage's target is gone. */
export async function replayStages(page, stages) {
  for (const s of stages) {
    const ok = s.action === 'hover' ? await hover(page, s.target.path) : await click(page, s.target.path);
    if (!ok) return false;
  }
  return true;
}

/**
 * Discover the tasks of one page state.
 * @param {() => Promise<{page}>} open  opens a fresh page in the state (with the observer installed)
 */
export async function discover(open, { log = () => {} } = {}) {
  const tasks = [];
  const notes = { probed: 0, noEffect: [], budget: [] };
  const page = await fresh(open);
  const top = await page.evaluate(CANDIDATES, [NATIVE, null]);
  const start = top.url;
  await page.close();

  for (const f of top.forms) tasks.push({ id: `form ${f.path}`, kind: 'form', start, stages: [{ action: 'form', target: { path: f.path, text: f.submit?.text ?? '' }, form: f, goal: { submit: { form: f.path, action: f.actionUrl } } }] });
  for (const l of top.navLinks.slice(0, BUDGET.routeLinks)) tasks.push({ id: `route ${l.href}`, kind: 'route', start, stages: [{ action: 'click', target: l, goal: { url: l.href } }] });
  if (top.navLinks.length > BUDGET.routeLinks) notes.budget.push(`navigation links: ${top.navLinks.length}, first ${BUDGET.routeLinks} used`);

  // Probe controls and hovers; content they show is explored one level down.
  // Hovers first: a click also hovers, so content a hover alone shows is a hover task.
  const queue = [
    ...top.hovers.slice(0, BUDGET.hovers).map((c) => ({ prelude: [], action: 'hover', target: c })),
    ...top.controls.slice(0, BUDGET.probes).map((c) => ({ prelude: [], action: 'click', target: c })),
  ];
  if (top.controls.length > BUDGET.probes) notes.budget.push(`controls: ${top.controls.length}, first ${BUDGET.probes} probed`);
  if (top.hovers.length > BUDGET.hovers) notes.budget.push(`hover targets: ${top.hovers.length}, first ${BUDGET.hovers} probed`);
  const seenGoal = new Set(tasks.map((t) => JSON.stringify(t.stages.at(-1).goal)));
  while (queue.length) {
    const q = queue.shift();
    notes.probed++;
    const p = await fresh(open);
    try {
      if (!(await replayStages(p, q.prelude))) continue;
      const r = await pointer(p, q.action, q.target.path);
      if (!r) continue;
      const e = r.effects;
      const goal = goalOf(e);
      if (!goal) { notes.noEffect.push({ action: q.action, target: q.target.path }); continue; }
      const stages = [...q.prelude, { action: q.action, target: q.target, goal }];
      const key = JSON.stringify(goal);
      if (!seenGoal.has(key)) {
        seenGoal.add(key);
        tasks.push({ id: `${q.action} ${q.target.path}${q.prelude.length ? ` after ${q.prelude.map((s) => s.target.path).join(', ')}` : ''}`, kind: goal.url ? 'route' : goal.popup ? 'window' : q.action === 'hover' ? 'hover' : goal.shown ? 'show' : 'hide', start, stages });
      }
      // What the stage showed: controls and links inside it, as next stages.
      if (goal.shown && stages.length < BUDGET.depth && !e.newDocument) {
        const inner = await p.evaluate(CANDIDATES, [NATIVE, goal.shown.map((s) => s.path)]);
        for (const c of inner.controls) queue.push({ prelude: stages, action: 'click', target: c });
        for (const l of [...inner.navLinks, ...inner.contentLinks]) {
          const g = { url: l.href };
          if (seenGoal.has(JSON.stringify(g))) continue;
          seenGoal.add(JSON.stringify(g));
          tasks.push({ id: `route ${l.href} after ${stages.map((s) => s.target.path).join(', ')}`, kind: 'route', start, stages: [...stages, { action: 'click', target: l, goal: g }] });
        }
        for (const f of inner.forms) tasks.push({ id: `form ${f.path} after ${stages.map((s) => s.target.path).join(', ')}`, kind: 'form', start, stages: [...stages, { action: 'form', target: { path: f.path, text: f.submit?.text ?? '' }, form: f, goal: { submit: { form: f.path } } }] });
      }
    } catch (err) {
      log(`  probe ${q.target.path}: ${err.message}`);
    } finally {
      await p.close().catch(() => {});
    }
  }
  return { url: start, tasks, notes };
}

// Revealed states: what a user can open on a page state by acting on it
// (dialogs, menus, dropdowns, tabs, disclosures, popovers, hover cards, the
// fields an option or a checkbox shows, what a key opens, form validation
// errors, the page a form submission leads to), as states the checker can
// open again and check like any other.
//
//   const r = await reveal(open, { seen, submit: 'world' });
//   r.states: [{ id, stages, via, what, signature }]  (replay with replayRecipe)
//   r.controls: every control found, with what acting on it did
//
// A state is a recipe: the page state it starts from, then stages
//   { action: 'click' | 'hover', target: { path, text } }
//   { action: 'toggle', target: { path, text, label } }   a checkbox or radio (by its label when the box is styled away)
//   { action: 'choose', target: { path, text }, arg: value, option }   one option of a native select
//   { action: 'key', target: { path, text }, arg: key }   focus the control, press the key
//   { action: 'form', target: { path, text }, mode: 'empty' | 'valid', fields, values, submit }
// performed the user's way (discover.js pointer; the keyboard on the focused
// control; forms.js fillBaseline).
//
// Distinct = a new accessibility structure (signatureOf: the aria snapshot
// without names, words and field values): twenty "Edit" buttons opening the
// same dialog are one state.
// `seen` is shared across page states, so a menu in a shared header is
// checked once per run.
//
// Order: actions are grouped by kind (KINDS: clickables with no role and no
// focus, where acting is the only way to know what they open; controls that
// declare they open something; hovers; other controls; select options;
// checkboxes and radios; each key; form submissions) and the kinds take
// turns, one action each, so no kind waits behind another. Coverage stop, per
// kind: after REVEAL.stale actions of a kind in a row that reveal no new
// structure, the remaining actions of that kind on that page state are not
// acted on (each is listed with that reason). Twenty labelled buttons opening
// the same menu do not use up the turn of the one div that opens a dialog.
//
// Breadth-first, up to REVEAL.depth stages: controls and forms inside content
// a stage showed are acted on after it (open the dialog, then submit its form
// empty and filled). A stage that leads to another document (a form's result
// page) is a state and is not explored further: its links are the crawler's.
import { createHash } from 'node:crypto';
import { plantedPath } from '../state/render.js';
import { CANDIDATES, pointer } from './discover.js';
import { NATIVE, fresh, observed } from './page.js';
import { valueFor, fillBaseline } from './forms.js';

// Run-time budgets per page state. Only the depth and the coverage stop bound
// a run by default: on react-admin's orders page the old caps (80 actions, 20
// states) kept 20 of the 228 structures acting on everything reveals, and a
// stop of 30 keeps 226 of them (RESULTS-reach.md). The caps stay settable.
export const REVEAL = {
  probes: Infinity, // actions (clicks, hovers, choices, keys, submissions)
  hovers: Infinity, // hover targets
  states: Infinity, // revealed states kept
  depth: 3,         // stages in a recipe
  stale: 30,        // actions of a kind in a row revealing nothing new before the coverage stop
  // minutes: N     // optional time ceiling on one page state (benchmarks)
};

// The state's structure: the aria snapshot without names, words and field
// values, but with whether an element shows text (an error message filling an
// empty paragraph is a new state; the same dialog for another row is not), and
// where it is (the route).
const FIELD_LINE = /^\s*- (textbox|searchbox|combobox|spinbutton|slider)\b/;
// An aria snapshot's structure (also used per subtree: engine/components).
export const shapeOf = (tree) => tree.split('\n').filter((l) => !/^\s*- \/url:/.test(l)).map((l) => {
  const x = l.replace(/"[^"]*"/g, '""');
  return FIELD_LINE.test(x) ? x.replace(/: .*$/, '') : x.replace(/: .+$/, ': _');
}).join('\n');
// (route: false leaves out where the page is: two pages of one template then share it.)
export async function signatureOf(page, { route = true } = {}) {
  const tree = await page.locator('body').ariaSnapshot({ timeout: 5000 }).catch(() => '');
  let at = '';
  if (route) try { const u = new URL(page.url()); at = plantedPath(u.pathname) + (u.hash.startsWith('#/') ? plantedPath(u.hash) : ''); } catch {}
  return createHash('sha256').update(`${at}\n${shapeOf(tree)}`).digest('hex');
}

// In-page: the containers of what a stage showed (the lowest common ancestor
// of the shown text, or each text's nearest dialog / menu / panel), and what
// kind of content that is.
const CONTAINERS = (paths) => {
  const F = window.__flows;
  const els = paths.map((p) => { try { return document.querySelector(p); } catch { return null; } }).filter(Boolean);
  if (!els.length) return { roots: [], what: null };
  const ROLE = '[role=dialog], [role=alertdialog], [role=menu], [role=menubar], [role=listbox], [role=tabpanel], [role=tooltip], [role=tree], [role=grid], [role=region], [role=alert], [role=status], dialog, details, form, [popover]';
  const ancestors = (e) => { const a = []; for (let x = e; x; x = x.parentElement) a.push(x); return a; };
  let lca = ancestors(els[0]).find((a) => els.every((e) => a.contains(e)));
  // An overlay (dialog, popover) is the container even when a form or panel is nearer.
  const OVERLAY = 'dialog, [role=dialog], [role=alertdialog], [popover]';
  const near = (e) => e.closest(OVERLAY) ?? e.closest(ROLE);
  let roots;
  if (!lca || lca === document.body || lca === document.documentElement) roots = [...new Set(els.map((e) => near(e) ?? e))];
  else roots = [near(lca) ?? lca];
  const kind = (r) => {
    const role = r.getAttribute('role') ?? { dialog: 'dialog', details: 'disclosure', form: 'form' }[r.localName] ?? (r.hasAttribute('popover') ? 'popover' : null);
    return { dialog: 'dialog', alertdialog: 'dialog', menu: 'menu', menubar: 'menu', listbox: 'list box', tabpanel: 'tab panel', tooltip: 'tooltip', tree: 'tree', grid: 'grid', region: 'region', alert: 'alert', status: 'status message', disclosure: 'disclosure', form: 'form', popover: 'popover' }[role] ?? null;
  };
  return { roots: roots.map((r) => F.pathOf(r)), what: roots.map(kind).find(Boolean) ?? null };
};

// In-page: did a submission leave fields marked invalid or new text near them?
const INVALID = (paths) => paths.some((p) => {
  let el = null;
  try { el = document.querySelector(p); } catch {}
  return el && (el.getAttribute('aria-invalid') === 'true' || (el.validity && !el.validity.valid));
});

const quoted = (t) => `"${t.length > 40 ? `${t.slice(0, 40)}…` : t}"`;
const nameOf = (target) => target.text || target.name || target.path.split(' > ').at(-1);
const KEY_VERB = (k) => `press ${k === ' ' ? 'Space' : k}`;
const verb = (s) => {
  if (s.action === 'form') return `submit ${quoted(s.target.text || 'form')} ${s.mode === 'empty' ? 'empty' : 'filled'}`;
  if (s.action === 'choose') return `choose ${quoted(s.option ?? s.arg)} in ${quoted(nameOf(s.target))}`;
  if (s.action === 'key') return `${KEY_VERB(s.arg)} on ${quoted(nameOf(s.target))}`;
  return `${s.action} ${quoted(nameOf(s.target))}`;
};
export const viaOf = (stages, whats) => stages.map((s, i) => `${verb(s)}${whats[i] ? ` › ${whats[i]}` : ''}`).join(' › ');

const formStage = (f, mode) => ({
  action: 'form', mode, target: { path: f.path, text: f.submit?.text ?? '' }, submit: f.submit?.path ?? null,
  fields: f.fields.map((x) => ({ path: x.path, tag: x.tag })),
  values: Object.fromEntries(f.fields.map((x) => [x.path, mode === 'empty' ? undefined : valueFor(x).value])),
});

// One stage, the user's way. -> observed effects, or null when its target
// could not be acted on (gone, nothing of it under the pointer, not focusable).
async function perform(page, s) {
  if (s.action === 'click' || s.action === 'hover') return pointer(page, s.action, s.target.path);
  if (s.action === 'toggle') return (await pointer(page, 'click', s.target.path)) ?? (s.target.label ? pointer(page, 'click', s.target.label) : null);
  const exists = await page.locator(s.target.path).count().catch(() => 0);
  if (!exists) return null;
  if (s.action === 'choose') {
    let ok = true;
    const r = await observed(page, () => page.selectOption(s.target.path, s.arg, { timeout: 2000 }).catch(() => { ok = false; }));
    return ok ? r : null;
  }
  if (s.action === 'key') {
    await page.locator(s.target.path).first().focus({ timeout: 2000 }).catch(() => {});
    const on = await page.evaluate((p) => { try { return document.activeElement === document.querySelector(p); } catch { return false; } }, s.target.path).catch(() => false);
    if (!on) return null;
    return observed(page, () => page.keyboard.press(s.arg));
  }
  await fillBaseline(page, s, s.values);
  if (s.submit) return pointer(page, 'click', s.submit);
  // No submit button: implicit submission (HTML: Enter in a text field).
  const first = s.fields.find((f) => f.tag === 'input')?.path;
  if (!first) return null;
  return observed(page, async () => { await page.focus(first); await page.keyboard.press('Enter'); });
}

/**
 * Keep a page's form submissions from reaching a server: a navigation that is
 * not a GET (a classic form post) is aborted. Data requests are left to the
 * context (an explored state's world answers them).
 */
const blocked = new WeakMap();
export async function guardPosts(page) {
  blocked.set(page, 0);
  await page.route('**/*', (r) => {
    if (!r.request().isNavigationRequest() || r.request().method() === 'GET') return r.fallback();
    blocked.set(page, blocked.get(page) + 1);
    return r.abort();
  });
}
export const postsBlocked = (page) => blocked.get(page) ?? 0;

/** Perform a recipe's stages. -> { ok, stage } (stage: the first that could not be performed). */
export async function replayRecipe(page, stages) {
  for (const [i, s] of stages.entries()) {
    if (!(await perform(page, s))) return { ok: false, stage: i };
  }
  return { ok: true };
}

// Keys pressed on a focused control, and on a focused text field (where
// Space and the side arrows only type and move the caret). Enter and Space on
// a native button, link or summary are, by HTML, the click already done;
// Enter in a form's text field is its submission (the form's own turn).
const KEYS = { control: ['Enter', ' ', 'ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Escape', 'Tab'], field: ['ArrowDown', 'Enter', 'Escape', 'Tab'] };
const declares = (c) => (c.expanded !== null && c.expanded !== undefined) || c.popup || c.controls || ['tab', 'combobox'].includes(c.role) || c.tag === 'summary';
// Action kinds, in turn order; the keys share one turn (KEY_KINDS take turns within it).
const KEY_KINDS = KEYS.control.map(KEY_VERB);
export const KINDS = ['unmarked', 'declared', 'hover', 'click', 'choose', 'toggle', 'form', ...KEY_KINDS];
export const kindOf = (s) => (s.action === 'click' ? (declares(s.target) ? 'declared' : s.target.native === false ? 'unmarked' : 'click')
  : s.action === 'key' ? KEY_VERB(s.arg) : s.action === 'form' ? 'form' : s.action);

// The keys pressed on one focused control or field.
const keysOf = (x) => (x.field ? KEYS.field : KEYS.control).filter((k) => !(x.activator && (k === 'Enter' || k === ' ')) && !(x.inForm && k === 'Enter')).map((k) => ({ action: 'key', target: x, arg: k }));

// Every action a page state's candidates (CANDIDATES) offer, the kinds taking turns.
// Keys answer per widget, not per item: in a menu, list box, grid or list, the
// keys are pressed on the first item of each template (discover.js widgetOf,
// templateOf); its siblings of that template are clicked only, and are marked
// (keysOn: the item the keys were pressed on). A sibling whose click reveals a
// new state has its keys pressed too (reveal below).
function actionsOf(c, { forms, hovers = [] }) {
  const keyed = new Map();
  const keys = [...c.controls.filter((x) => x.focusable), ...c.fields].flatMap((x) => {
    const group = !x.field && x.widget ? `${x.widget}|${x.template}` : null;
    if (group && keyed.has(group)) { x.keysOn = keyed.get(group); return []; }
    if (group) keyed.set(group, x.path);
    return keysOf(x);
  });
  const all = [
    ...hovers.map((h) => ({ action: 'hover', target: h })),
    ...c.controls.map((x) => ({ action: 'click', target: x })),
    ...c.selects.flatMap((x) => (x.multiple ? x.options : x.options.filter((o) => !o.selected)).map((o) => ({ action: 'choose', target: { path: x.path, text: x.text, tag: x.tag, region: x.region, shell: x.shell }, arg: o.value, option: o.text }))),
    ...c.toggles.map((x) => ({ action: 'toggle', target: x })),
    ...keys,
    ...forms,
  ];
  const turns = (lists) => {
    const out = [];
    for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]);
    return out;
  };
  // Within a kind, the page's own targets before the app's shell (discover.js placeOf).
  const of = (k) => { const l = all.filter((s) => kindOf(s) === k); return [...l.filter((s) => !s.target.shell), ...l.filter((s) => s.target.shell)]; };
  return turns([...KINDS.filter((k) => !KEY_KINDS.includes(k)).map(of), turns(KEY_KINDS.map(of))]);
}

/**
 * Reveal the states reachable by interaction from one page state.
 * @param {() => Promise<{page, replay?}>} open  opens the page state in a fresh context with the flows observer installed
 * @param {{ seen?: Set<string>, submit?: 'all' | 'world' | 'empty', budget?: object, log?: Function }} o
 *   submit  'all': forms are submitted empty and filled with valid values;
 *           'world': the same, but a classic form post (a non-GET navigation) is not
 *           sent (guardPosts): only data requests, which an explored state's world answers;
 *           'empty': forms are only submitted empty, posts not sent either
 */
// Opens of a page state that is a replay mismatch before it is refused (the scan's OPEN_ATTEMPTS).
const OPEN_ATTEMPTS = 3;

//   covered  layout regions acted on, shared across page states like `seen`: a target
//            in a group of a layout region (discover.js placeOf: the toolbar, menu or
//            list holding it, else the target) with the same structure as one acted on
//            from an earlier page state is not acted on again ('covered', with where).
export async function reveal(open, { seen = new Set(), covered = new Map(), submit = 'world', budget = REVEAL, log = () => {} } = {}) {
  // Where a reveal's time goes (seconds): opening the page state (load and idle), waiting
  // for the replay to settle (cli/states.js), replaying a recipe's earlier stages, acting
  // and reading what the action did.
  const time = { opens: 0, open: 0, settle: 0, prelude: 0, act: 0 };
  const opened = open;
  open = async () => {
    for (let i = 1; ; i++) {
      const t = Date.now();
      const r = await opened();
      time.opens++;
      time.open += (Date.now() - t) / 1000;
      time.settle += (r.replay?.settleMs ?? 0) / 1000;
      // An explored state's replay that did not settle to it (cli/states.js) is another screen: opened again, then refused.
      if (r.replay?.mismatch) {
        await (r.page ?? r).close().catch(() => {});
        if (i < OPEN_ATTEMPTS) continue;
        throw new Error(`replay mismatch: ${r.replay.why}`);
      }
      if (submit !== 'all') await guardPosts(r.page ?? r);
      return r;
    }
  };
  const t0 = Date.now();
  const states = [];
  const controls = [];
  let page = await fresh(open);
  const start = { url: page.url(), signature: await signatureOf(page) };
  const where = (() => { try { const u = new URL(start.url); return u.pathname + u.search + (u.hash.startsWith('#/') ? u.hash : ''); } catch { return start.url; } })();
  seen.add(start.signature);
  const top = await page.evaluate(CANDIDATES, [NATIVE, null]);
  // The structure of each group in a layout region (discover.js placeOf), for `covered`.
  const regions = new Map();
  for (const r of new Set([...top.controls, ...top.selects, ...top.toggles, ...top.fields, ...top.hovers].map((x) => x.region).filter(Boolean))) {
    const tree = await page.locator(r).first().ariaSnapshot({ timeout: 5000 }).catch(() => null);
    if (tree) regions.set(r, createHash('sha256').update(shapeOf(tree)).digest('hex').slice(0, 16));
  }
  const coverKey = (stage) => (stage.target.region && regions.has(stage.target.region) ? `${stage.target.region}#${regions.get(stage.target.region)} ${stage.action} ${stage.arg ?? stage.mode ?? ''} ${stage.target.path}` : null);
  await page.close().catch(() => {});
  page = null;

  // Queue items: { prelude, whats, stage, control, known } (control: the record
  // in `controls`; known: the targets its start state already had).
  const queue = [];
  // Items whose keys were pressed on a sibling of their widget and template (actionsOf).
  const sharedKeys = new Map();
  // What each top click revealed (by via and path): a sibling revealing the same kind keeps its keys on the first item.
  const clickWhat = new Map();
  const enqueue = (prelude, whats, list, known) => {
    for (const stage of list) {
      if (stage.action === 'click' && stage.target.keysOn) sharedKeys.set(`${viaOf(prelude, whats)} ${stage.target.path}`, stage.target.keysOn);
      const action = stage.action === 'form' ? `submit ${stage.mode}` : stage.action === 'key' ? KEY_VERB(stage.arg) : stage.action === 'choose' ? `choose ${quoted(stage.option ?? stage.arg)}` : stage.action;
      const control = { via: viaOf(prelude, whats), kind: kindOf(stage), action, path: stage.target.path, text: stage.action === 'form' ? stage.target.text : nameOf(stage.target), depth: prelude.length + 1, result: null };
      controls.push(control);
      queue.push({ prelude, whats, stage, control, known });
    }
  };
  const formsOf = (forms) => forms.flatMap((f) => (submit === 'empty' ? ['empty'] : ['empty', 'valid']).map((m) => formStage(f, m)));
  const topActions = actionsOf(top, { forms: formsOf(top.forms), hovers: top.hovers.slice(0, budget.hovers) });
  // A top-level target of a layout region acted on from an earlier page state: covered there.
  const fresh0 = [];
  for (const stage of topActions) {
    const k = coverKey(stage);
    if (k && covered.has(k)) {
      const action = stage.action === 'key' ? KEY_VERB(stage.arg) : stage.action === 'choose' ? `choose ${quoted(stage.option ?? stage.arg)}` : stage.action;
      controls.push({ via: '', kind: kindOf(stage), action, path: stage.target.path, text: nameOf(stage.target), depth: 1, result: 'covered', reason: `covered on ${covered.get(k)}` });
    } else fresh0.push(stage);
  }
  enqueue([], [], fresh0, new Set(topActions.map((s) => s.target.path)));
  for (const c of top.hovers.slice(budget.hovers)) controls.push({ via: '', kind: 'hover', action: 'hover', path: c.path, text: nameOf(c), depth: 1, result: 'not acted', reason: `hover budget (${budget.hovers})` });

  // The page as the last action left it, and the recipe that led there.
  let at = null; // { key, signature }
  let acted = 0;
  const stale = Object.fromEntries(KINDS.map((k) => [k, 0]));
  const keyOf = (stages) => JSON.stringify(stages.map((s) => [s.action, s.target.path, s.mode ?? null, s.arg ?? null]));
  try {
    while (queue.length) {
      const q = queue.shift();
      const c = q.control;
      if (states.length >= budget.states) { c.result = 'not acted'; c.reason = `state budget (${budget.states} revealed states)`; continue; }
      if (acted >= budget.probes) { c.result = 'not acted'; c.reason = `action budget (${budget.probes})`; continue; }
      if (Date.now() - t0 >= (budget.minutes ?? Infinity) * 60000) { c.result = 'not acted'; c.reason = `time ceiling (${budget.minutes} min)`; continue; }
      if (stale[c.kind] >= budget.stale) { c.result = 'not acted'; c.reason = `coverage stop: the last ${budget.stale} ${c.kind} actions revealed no new structure`; continue; }
      // The page in the stage's start state: reused if the last action left it there.
      const key = keyOf(q.prelude);
      if (!page || at?.key !== key) {
        await page?.close().catch(() => {});
        try { page = await fresh(open); } catch (e) { page = null; at = null; c.result = 'not acted'; c.reason = `its start state did not open (${String(e.message ?? e).split('\n')[0].slice(0, 120)})`; continue; }
        const tp = Date.now();
        const r = await replayRecipe(page, q.prelude);
        time.prelude += (Date.now() - tp) / 1000;
        if (!r.ok) { c.result = 'not acted'; c.reason = `its start state did not replay (stage ${r.stage + 1} target gone)`; at = null; continue; }
        at = { key, signature: q.prelude.length ? await signatureOf(page) : start.signature };
      }
      const before = page.url();
      const held = postsBlocked(page);
      const ta = Date.now();
      const acting = () => { time.act += (Date.now() - ta) / 1000; };
      let r;
      try { r = await perform(page, q.stage); } catch (e) { r = null; log(`  reveal ${q.stage.target.path}: ${e.message}`); }
      if (!r) { acting(); c.result = 'not acted'; c.reason = q.stage.action === 'key' ? 'could not be focused' : q.stage.action === 'choose' ? 'the option could not be chosen' : 'not under the pointer (no visible box to click or hover)'; continue; }
      acted++;
      if (!q.prelude.length) { const k = coverKey(q.stage); if (k && !covered.has(k)) covered.set(k, where); }
      const e = r.effects;
      // A key left focus in a text field: the next action would blur it (and show
      // what blurring shows) without that being in its recipe; it starts afresh.
      const focusLeft = q.stage.action === 'key' && q.stage.target.field;
      const left = e.popup ? 'opens a new window'
        : postsBlocked(page) > held ? 'a form post to the server (not sent; --submit-forms sends it)'
        : page.url().startsWith('chrome-error:') ? 'the page it loads failed'
        : /^https?:/.test(page.url()) && new URL(page.url()).origin !== new URL(start.url).origin ? 'leaves the site' : null;
      acting();
      if (left) { c.result = 'acted'; c.reason = left; stale[c.kind]++; at = null; continue; }
      const signature = await signatureOf(page);
      if (signature === at.signature) { c.result = 'acted'; c.reason = 'no change to the accessibility structure or to where text shows'; stale[c.kind]++; if (focusLeft) at = null; continue; }
      const stages = [...q.prelude, q.stage];
      at = { key: keyOf(stages), signature };
      if (seen.has(signature)) { c.result = 'acted'; c.reason = 'same structure as a state already checked'; stale[c.kind]++; if (focusLeft) at = null; continue; }
      seen.add(signature);
      stale[c.kind] = 0;
      // What it revealed: a dialog, a menu, a result page, validation errors…
      const newDoc = !!e.newDocument || new URL(page.url()).pathname !== new URL(before).pathname;
      const box = !newDoc && e.shown.length ? await page.evaluate(CONTAINERS, e.shown.map((s) => s.path)).catch(() => ({ roots: [], what: null })) : { roots: [], what: null };
      let what = box.what;
      if (newDoc || (e.url && !e.shown.length)) what = q.stage.action === 'form' ? 'result page' : 'page';
      else if (q.stage.action === 'form') what = (await page.evaluate(INVALID, q.stage.fields.map((f) => f.path)).catch(() => false)) ? 'validation errors' : 'after submitting';
      else if (!what) what = q.stage.action === 'hover' ? 'hover content' : e.shown.length || !e.hidden.length ? 'revealed content' : 'content hidden';
      const whats = [...q.whats, what];
      const id = `i${states.length + 1}`;
      states.push({ id, stages, whats, via: viaOf(stages, whats), what, signature, url: page.url() });
      c.result = 'revealed';
      c.state = id;
      log(`  revealed ${viaOf(stages, whats)}`);
      // An item clicked only (its keys pressed on a sibling) that reveals a state of
      // another kind than the sibling's click did (a dialog where it shows filtered
      // content): its keys too. Filter items each filtering a list stay clicked only.
      if (q.stage.action === 'click') clickWhat.set(`${viaOf(q.prelude, q.whats)} ${q.stage.target.path}`, what);
      if (q.stage.action === 'click' && q.stage.target.keysOn && q.stage.target.focusable
        && clickWhat.get(`${viaOf(q.prelude, q.whats)} ${q.stage.target.keysOn}`) !== what) {
        sharedKeys.delete(`${viaOf(q.prelude, q.whats)} ${q.stage.target.path}`);
        enqueue(q.prelude, q.whats, keysOf(q.stage.target), q.known);
      }
      // Act inside what was revealed, one level down.
      if (!newDoc && box.roots.length && stages.length < budget.depth) {
        const inner = await page.evaluate(CANDIDATES, [NATIVE, box.roots]).catch(() => null);
        // Only what the stage brought: a control its start state already had was
        // acted on there (a form is submitted again: its new fields change it).
        if (inner) {
          const list = actionsOf(inner, { forms: formsOf(inner.forms) });
          enqueue(stages, whats, list.filter((s) => s.action === 'form' || !q.known.has(s.target.path)), new Set([...q.known, ...list.map((s) => s.target.path)]));
        }
      }
    }
  } finally {
    await page?.close().catch(() => {});
  }
  const count = (f) => controls.filter(f).length;
  const kinds = {};
  for (const x of controls) {
    const k = (kinds[x.kind] ??= { found: 0, acted: 0, revealing: 0 });
    k.found++;
    if (x.result !== 'not acted' && x.result !== 'covered') k.acted++;
    if (x.result === 'revealed') k.revealing++;
  }
  return {
    url: start.url, signature: start.signature, states, controls,
    reach: { found: controls.length, acted: count((x) => x.result !== 'not acted' && x.result !== 'covered'), covered: count((x) => x.result === 'covered'), revealing: count((x) => x.result === 'revealed'), states: states.length, links: top.navLinks.length, kinds, keysOnSibling: sharedKeys.size },
    // Items clicked only: their widget's keys were pressed on a sibling of the same template.
    keysOnSibling: [...sharedKeys].map(([k, on]) => ({ item: k, keysOn: on })),
    seconds: (Date.now() - t0) / 1000,
    // (open includes settle; the rest of `seconds` is reading targets and what a state revealed.)
    time: Object.fromEntries(Object.entries(time).map(([k, v]) => [k, Math.round(v * 10) / 10])),
  };
}

// Screen-reader persona: Orca (engine/sr) in its container. The persona
// navigates with Orca's commands and decides using only what Orca said.
//
// What it is told: what a sighted person would say. "Activate 'Open
// lightbox'", "fill in 'Email' and 'Password', then press 'Sign in'": the
// target's visible text, a field's visible label (its <label> text, else its
// placeholder), the submit button's visible text.
//
// Policy (deterministic):
//   activate  Tab through the page from the top; when Orca says the target's
//             visible text, press Enter (then Space if Enter did nothing).
//             Not heard in a full Tab cycle: for a closing goal, Escape; then
//             read the page line by line from the top (Down arrow, browse
//             mode) and press Enter where the text is said.
//   form      Tab from the top; at an editable control whose announcement
//             contains a field's visible label, type that field's value
//             (a field with no visible label: the first such field is filled
//             at the first editable control that matches no label: by order).
//             At a button whose announcement contains the submit text, Enter.
// The harness (not the persona) reads DOM paths of Orca's caret and focus to
// say where it broke: the target was reached but announced without a name
// (4.1.2) or without its visible label (2.5.3), or never reached.
import { readText, spokenControlRoles, residual, says, norm } from '../sr/speech.js';
import { OBSERVER_SCRIPT } from './observe.js';
import { goalExpr } from './page.js';
import { valueFor } from './forms.js';

// Run-time budgets (steps).
const TAB_STEPS = 150;
const READ_STEPS = 250;

const EDITABLE = new Set(['entry', 'password text', 'editable combo box', 'spin button', 'check box', 'radio button', 'combo box', 'list box', 'switch']);

const KEYSYM = { '@': 'at', '.': 'period', '-': 'minus', '_': 'underscore', ':': 'colon', '/': 'slash', ' ': 'space', '!': 'exclam', '+': 'plus', ',': 'comma', '#': 'numbersign', '?': 'question', '=': 'equal', '&': 'ampersand' };
const keysFor = (text) => [...String(text)].map((c) => KEYSYM[c] ?? c).join(' ');

async function install(sr) {
  await sr.eval(`${OBSERVER_SCRIPT}; window.__flows.hold = true; true`);
  // engine/sr's offline file server answers CSS as application/octet-stream,
  // which Chromium refuses as a stylesheet: apply each refused stylesheet
  // from its text, so the page looks (and hides) as its author meant.
  const applied = await sr.eval(`(async () => {
    let n = 0;
    for (const l of document.querySelectorAll('link[rel~=stylesheet]')) {
      // (A refused stylesheet still has a sheet object, with no rules.)
      try { if (l.sheet && l.sheet.cssRules.length) continue; } catch { continue; }
      try { const s = document.createElement('style'); s.textContent = await (await fetch(l.href)).text(); l.after(s); n++; } catch {}
    }
    return n;
  })()`);
  await sr.listen();
  return applied;
}

// The container serves the page under another origin/path: goals that name
// URLs are moved along with it (same path relative to the page's directory).
function rebase(task, from, to) {
  const dir = (u) => u.slice(0, u.lastIndexOf('/') + 1);
  const move = (u) => (u && u.startsWith(dir(from)) ? dir(to) + u.slice(dir(from).length) : u);
  if (dir(from) === dir(to)) return task;
  return { ...task, stages: task.stages.map((s) => ({ ...s, goal: { ...s.goal, ...(s.goal.url ? { url: move(s.goal.url) } : {}), ...(s.goal.popup ? { popup: move(s.goal.popup) } : {}) } })) };
}

// Browse mode, nothing focused (engine/sr/passes.js does the same before a pass).
async function reset(sr) {
  await sr.press('escape');
  await sr.eval('(document.activeElement && document.activeElement !== document.body && document.activeElement.blur(), true)');
  for (let i = 0; i < 2 && sr.mode === 'focus'; i++) await sr.press('toggleBrowseMode');
}

const contains = (sr, outer, inner) => sr.eval(`(() => { try { const o = document.querySelector(${JSON.stringify(outer)}), i = document.querySelector(${JSON.stringify(inner)}); return !!o && !!i && (o === i || o.contains(i) || i.contains(o)); } catch { return false; } })()`);

function recorder() {
  const steps = [];
  return {
    steps,
    add(command, s, extra = {}) {
      const r = { i: steps.length, command, keys: s.keys ?? null, heard: readText([...(s.speech ?? [])]), focus: s.where?.focus?.path ?? null, caret: s.where?.caret?.path ?? null, ...extra };
      steps.push(r);
      return r;
    },
  };
}

// Two Tabs in a row that focused nothing and said nothing: nothing to Tab to.
const silentTabs = (rec) => { const [a, b] = rec.steps.slice(-2); return !!a && !!b && a.command === 'tab' && b.command === 'tab' && !a.focus && !b.focus && !a.heard && !b.heard; };

// Tab; if focus moved and Orca said nothing (speech can be lost on a busy
// machine), ask Orca where focus is (KP_Enter), as a user who heard nothing would.
async function tabStep(sr, rec) {
  const r = rec.add('tab', await sr.press('tab'));
  if (r.heard || !r.focus) return r;
  // Orca always speaks when focus moves: silence here means speech was lost.
  r.speechLost = true;
  const w = rec.add('whereAmI', await sr.press('whereAmI'), { policy: 'silent Tab stop: where am I' });
  r.heard = w.heard;
  return r;
}

async function check(sr, goal, m) {
  try { return !!(await sr.eval(goalExpr(goal, m))); } catch { return false; }
}

async function activateStage(sr, stage, rec) {
  const label = stage.target.text;
  if (!norm(label)) return { met: false, reason: 'not-describable', note: `the target's visible text ("${label ?? ''}") has no letters or digits to name it by` };
  let m = await sr.eval('window.__flows.mark()');
  let seenTarget = null;
  const tryHere = async (heard) => {
    for (const cmd of ['activate', 'space']) {
      const s = await sr.press(cmd);
      const r = rec.add(cmd, s);
      if (await check(sr, stage.goal, m)) return { met: true, heard, key: cmd, effectsHeard: r.heard };
      m = await sr.eval('window.__flows?.mark() ?? null');
      if (!m) return { met: await check(sr, stage.goal, null) };
    }
    return { met: false, reason: 'no-effect', heard };
  };
  // 1. Tab cycle.
  let first = null;
  for (let i = 0; i < TAB_STEPS; i++) {
    const r = await tabStep(sr, rec);
    if (r.focus && !seenTarget && (await contains(sr, stage.target.path, r.focus))) seenTarget = r;
    if (says(r.heard, label)) return tryHere(r.heard);
    if (silentTabs(rec)) break;
    if (!r.focus) continue;
    if (first === null) first = r.focus;
    else if (r.focus === first) break;
  }
  // 2. Dismissing: Escape.
  if (stage.goal.hidden) {
    const s = await sr.press('escape');
    rec.add('escape', s, { policy: 'not heard by Tab: Escape to dismiss' });
    if (await check(sr, stage.goal, m)) return { met: true, alternative: 'Escape' };
  }
  // 3. Read line by line from the top.
  await reset(sr);
  rec.add('top', await sr.press('top'));
  const read = new Set();
  for (let i = 0; i < READ_STEPS; i++) {
    const s = await sr.press('nextItem');
    const r = rec.add('nextItem', s);
    if (r.caret && !seenTarget && (await contains(sr, stage.target.path, r.caret))) seenTarget = r;
    if (says(r.heard, label)) return tryHere(r.heard);
    // The end of the page, or reading going round in circles: the caret is
    // somewhere it already was, saying what it already said.
    const key = `${r.caret}|${r.heard}`;
    if (read.has(key)) break;
    read.add(key);
  }
  return notFound(seenTarget, label, stage.target.path);
}

// The persona never heard the label; what did Orca say when it was on the target?
function notFound(seen, label, path) {
  if (!seen || !seen.heard) return { met: false, reason: 'not-heard', label, element: path, ...(seen ? { note: 'Orca said nothing at the target' } : {}) };
  if (!residual(seen.heard)) return { met: false, reason: 'unnamed', heard: seen.heard, label, element: path, step: seen.i };
  return { met: false, reason: 'name-lacks-label', heard: seen.heard, label, element: path, step: seen.i };
}

async function formStage(sr, stage, values, rec) {
  const form = stage.form;
  const m = await sr.eval('window.__flows.mark()');
  const label = (f) => (f.label || f.placeholder || '').trim();
  const todo = form.fields.filter((f) => values[f.path] !== undefined && values[f.path] !== null);
  const filled = new Set();
  const unnamed = [];
  const visits = new Map(); // field path -> what Orca said there (harness side)
  let submitSeen = null;
  let first = null;
  for (let i = 0; i < TAB_STEPS; i++) {
    const r = await tabStep(sr, rec);
    for (const f of form.fields) if (r.focus && !visits.has(f.path) && (await contains(sr, f.path, r.focus))) visits.set(f.path, r);
    if (form.submit && r.focus && !submitSeen && (await contains(sr, form.submit.path, r.focus))) submitSeen = r;
    const roles = spokenControlRoles(r.heard);
    if (roles.some((x) => EDITABLE.has(x))) {
      let f = todo.find((x) => !filled.has(x.path) && label(x) && says(r.heard, label(x)));
      let policy = null;
      if (!f && !roles.includes('button')) { f = todo.find((x) => !filled.has(x.path) && !label(x)); if (f) policy = 'field with no visible label: filled by order'; }
      if (f) {
        filled.add(f.path);
        // Orca said only role/state words here: the user cannot know what the field is.
        if (!residual(r.heard)) unnamed.push({ field: f.path, heard: r.heard, focus: r.focus, step: r.i });
        const v = values[f.path];
        if (v === true) rec.add('space', await sr.press('space'), { field: f.path, policy });
        else if (f.tag !== 'select') rec.add('type', await sr.press(keysFor(v)), { field: f.path, text: String(v), policy });
        // No submit button: implicit submission, Enter in the field (as the baseline does).
        if (!form.submit && todo.every((x) => filled.has(x.path))) {
          const a = await sr.press('activate');
          const ar = rec.add('activate', a, { policy: 'no submit button: Enter in the field' });
          const after = readText([...(a.speech ?? []), ...(await sr.listen())]);
          return { met: await check(sr, stage.goal, m), unnamed, heardAfterSubmit: after, reason: 'not-submitted', missed: [], visits: Object.fromEntries([...visits].map(([k, v2]) => [k, v2.heard])), activateStep: ar.i };
        }
      }
    }
    if (form.submit && roles.includes('button') && says(r.heard, form.submit.text)) {
      const a = await sr.press('activate');
      const ar = rec.add('activate', a);
      const more = await sr.listen();
      const after = readText([...(a.speech ?? []), ...more]);
      return { met: await check(sr, stage.goal, m), unnamed, heardAfterSubmit: after, reason: 'not-submitted', missed: todo.filter((x) => !filled.has(x.path)).map((x) => x.path), visits: Object.fromEntries([...visits].map(([k, v]) => [k, v.heard])), activateStep: ar.i };
    }
    if (silentTabs(rec)) break;
    if (!r.focus) continue;
    if (first === null) first = r.focus;
    else if (r.focus === first) break;
  }
  // Never heard the submit button (or the form has none).
  const missed = todo.filter((x) => !filled.has(x.path));
  const field = missed[0];
  if (field) {
    const seen = visits.get(field.path);
    const nf = notFound(seen ?? null, label(field), field.path);
    return { ...nf, field: field.path };
  }
  return { ...notFound(submitSeen, form.submit?.text ?? '', form.submit?.path ?? form.path), submit: true };
}

/** Run one task as the screen-reader persona. */
export async function runSrTask(sr, url, task, { values = null, log = () => {} } = {}) {
  const t0 = Date.now();
  const rec = recorder();
  const out = { persona: 'screenReader', task: task.id, success: false, stages: [], steps: rec.steps };
  await sr.open(url);
  out.stylesheetsApplied = await install(sr);
  task = rebase(task, task.start ?? url, await sr.eval('location.href'));
  await reset(sr);
  rec.add('top', await sr.press('top'));
  for (const [i, stage] of task.stages.entries()) {
    let r;
    if (stage.action === 'form') r = await formStage(sr, stage, values ?? Object.fromEntries(stage.form.fields.map((f) => [f.path, valueFor(f).value])), rec);
    else r = await activateStage(sr, stage, rec);
    out.stages.push({ i, ...r });
    if (!r.met) { out.broke = { stage: i, ...r, step: rec.steps.length - 1 }; break; }
  }
  // A field Orca announced with only role/state words counts as nameless only
  // if Chromium's accessible name is empty too (as engine/sr's noName check):
  // Orca's vocabulary also holds words that can be a name ("Search").
  const unnamed = out.stages.flatMap((s) => s.unnamed ?? []);
  if (unnamed.length) {
    const facts = await sr.facts(['textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'spinbutton', 'slider', 'listbox']).catch(() => []);
    for (const s of out.stages) if (s.unnamed) s.unnamed = s.unnamed.filter((u) => { const f = facts.find((x) => x.path === u.field); u.treeName = f?.name ?? null; return f && !norm(f.name); });
  }
  out.success = !out.broke;
  // Orca said nothing at all after the first step (speech lost on a busy
  // machine): no evidence either way.
  // A break in a run where Orca lost speech (it said nothing at all, or a
  // Tab stop that moved focus was silent) is not evidence.
  if (out.broke && out.broke.reason !== 'not-describable' && ((rec.steps.length > 1 && rec.steps.slice(1).every((s) => !s.heard)) || rec.steps.some((s) => s.speechLost))) { out.error = 'Orca lost speech during the task; not evidence'; out.silent = true; delete out.broke; }
  out.ms = Date.now() - t0;
  out.keys = rec.steps.length;
  out.actions = rec.steps.length;
  log(`  sr ${task.id}: ${out.success ? 'ok' : out.broke?.reason ?? out.error} (${rec.steps.length} steps, ${Math.round(out.ms / 1000)} s)`);
  return out;
}

/** Submit a form scenario with Orca and record what it said about the errors. */
export async function srErrorFlow(sr, url, task, scenario, flow, opts = {}) {
  const r = await runSrTask(sr, url, { ...task, id: `${task.id} ${scenario.id}`, stages: task.stages.map((s, i) => (i === task.stages.length - 1 ? { ...s, goal: { submit: { form: s.form.path } } } : s)) }, { ...opts, values: scenario.values });
  const last = r.stages.at(-1) ?? {};
  const speech = last.heardAfterSubmit ?? '';
  return {
    reachedSubmit: last.heardAfterSubmit !== undefined,
    speech,
    heardNewText: (flow.newText ?? []).filter((t) => says(speech, t)),
    heardInvalid: /\binvalid entry\b/i.test(speech),
    steps: r.steps.length,
    broke: r.broke ?? null,
  };
}

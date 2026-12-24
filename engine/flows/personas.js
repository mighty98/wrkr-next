// Personas driven through Playwright, each restricted to its channel.
//
//   baseline   pointer + sight: clicks / hovers the centre of what it sees,
//              types with the keyboard into the field it clicked. The reference.
//   keyboard   Tab, Shift+Tab, Enter, Space, arrows, Escape and typing; sees the
//              screen (knows where focus is). Never clicks.
//   lowVision  the page at 400% zoom: a 320 x 256 CSS px viewport (1280 x 1024
//              at 400%, WCAG 1.4.10's 320 px). Scrolls to what it needs, uses
//              the pointer on what is on screen and not covered, else the
//              keyboard.
//
// Every decision is deterministic. Where a choice needs judgement it takes the
// simplest policy and the step says so (`policy`).
import { BUDGET, observed, goalMet, focusPath, shot, info } from './page.js';
import { pointer } from './discover.js';
import { valueFor } from './forms.js';
import { TIMING_FN } from './timing.js';

const summary = (e) => e && ({ url: e.url, popup: e.popup, navigation: e.navigation, shown: e.shown.length, hidden: e.hidden.length, submits: e.submits.length, focus: e.focus, sent: e.sent });

const sameUrl = (a, b) => { try { const x = new URL(a), y = new URL(b); return x.origin === y.origin && x.pathname.replace(/[/]$/, '') === y.pathname.replace(/[/]$/, '') && x.search === y.search && x.hash === y.hash; } catch { return a === b; } };
// A submission that navigates loses its submit event with the old document:
// the navigation it started to the form's action is the submission.
const noQuery = (u) => { try { const x = new URL(u); return x.origin + x.pathname; } catch { return u; } };
const met = async (page, goal, r) => !!r && ((goal.popup && r.effects.popup === goal.popup)
  || (goal.url && r.effects.navigation && sameUrl(r.effects.navigation, goal.url))
  || (goal.submit?.action && r.effects.navigation && noQuery(r.effects.navigation) === noQuery(goal.submit.action))
  || (await goalMet(page, goal, r.mark)));

// Is focus on the target, or inside it? (Not on an ancestor: a focusable
// container, e.g. a consent banner, holding the target is not the target.)
const focusOn = (page, path) => page.evaluate((path) => {
  let t = null;
  try { t = document.querySelector(path); } catch {}
  const a = document.activeElement;
  if (!t || !a || a === document.body) return false;
  return t === a || t.contains(a);
}, path).catch(() => false);

/**
 * Tab forward until focus is on `path`. Stops when focus comes back to where
 * the cycle started (every Tab stop seen) or Tab no longer moves focus.
 * Returns { reached, trapped, stops: [paths] }.
 */
export async function tabTo(page, path, rec, { record = true } = {}) {
  const stops = [];
  if (await focusOn(page, path)) return { reached: true, stops };
  let first = null;
  let prev = await focusPath(page);
  for (let i = 0; i < BUDGET.tabCycle; i++) {
    await page.keyboard.press('Tab');
    let f = await focusPath(page);
    if (f && f === prev) {
      // Focus didn't move: is it trapped? Try the other standard keys.
      const tries = [];
      for (const k of ['Tab', 'Shift+Tab', 'Escape']) {
        await page.keyboard.press(k);
        tries.push(k);
        f = await focusPath(page);
        if (f !== prev) break;
      }
      if (f === prev) {
        if (record) rec.step({ keys: ['Tab', ...tries], focus: f, note: 'focus did not move' });
        return { reached: false, trapped: true, stops };
      }
    }
    stops.push(f);
    if (record) rec.step({ keys: ['Tab'], focus: f });
    if (await focusOn(page, path)) return { reached: true, stops };
    if (f && first === null) first = f;
    else if (f && f === first) return { reached: false, stops };
    // Nothing focusable at all: Tab keeps leaving focus nowhere.
    if (first === null && stops.length >= 2 && stops.every((x) => x === null)) return { reached: false, stops: [] };
    prev = f;
  }
  return { reached: false, budget: true, stops };
}

// Recorder: steps with evidence.
export function recorder(persona) {
  const steps = [];
  return {
    persona,
    steps,
    step(s) { steps.push({ i: steps.length, ...s }); },
  };
}

// ---------------------------------------------------------------------------
// Fields. One "operate" per persona: get to the field, then set its value the
// way that persona can.

async function typeInto(page, field, value) {
  // Clear what is there first (select all + delete), then type.
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  if (value) await page.keyboard.type(value);
}

async function setWithKeys(page, field, value, rec) {
  if (field.type === 'checkbox') {
    const checked = await page.evaluate((p) => document.querySelector(p)?.checked, field.path);
    if (!!checked !== !!value) { await page.keyboard.press('Space'); rec.step({ keys: ['Space'], target: field.path }); }
    return;
  }
  if (field.type === 'radio') {
    // Space selects the focused radio; the policy picks the one focus lands on.
    await page.keyboard.press('Space');
    rec.step({ keys: ['Space'], target: field.path, policy: 'radio group: the radio Tab lands on' });
    return;
  }
  if (field.tag === 'select') {
    // Arrow down until the select holds the wanted value (option count bounds it).
    const n = (field.options ?? []).length;
    for (let i = 0; i < n && (await page.evaluate((p) => document.querySelector(p)?.value, field.path)) !== value; i++) {
      await page.keyboard.press('ArrowDown');
      rec.step({ keys: ['ArrowDown'], target: field.path });
    }
    return;
  }
  await typeInto(page, field, value);
  rec.step({ keys: ['type'], text: value, target: field.path });
}

const OPERATE = {
  async baseline(page, field, value, rec) {
    if (field.tag === 'select') {
      await pointer(page, 'click', field.path);
      await page.selectOption(field.path, value).catch(() => {});
      await page.keyboard.press('Escape').catch(() => {});
      rec.step({ action: 'click+choose', target: field.path, value });
      return true;
    }
    if (field.type === 'checkbox' || field.type === 'radio') {
      const checked = await page.evaluate((p) => document.querySelector(p)?.checked, field.path);
      if (!!checked !== !!value) await pointer(page, 'click', field.path);
      rec.step({ action: 'click', target: field.path });
      return true;
    }
    const r = await pointer(page, 'click', field.path);
    if (!r) return false;
    await typeInto(page, field, value);
    rec.step({ action: 'click+type', target: field.path, text: value });
    return true;
  },
  async keyboard(page, field, value, rec) {
    const t = await tabTo(page, field.path, rec);
    if (!t.reached) return false;
    await setWithKeys(page, field, value, rec);
    return true;
  },
  async lowVision(page, field, value, rec) {
    const how = await lowVisionAim(page, field.path);
    if (how.pointer) return OPERATE.baseline(page, field, value, rec);
    rec.step({ note: `field not usable by pointer at 320 px (${how.why}); keyboard instead`, target: field.path });
    return OPERATE.keyboard(page, field, value, rec);
  },
};

/** Fill a form's fields with `values` (path -> value, or undefined to leave as is) and submit it. */
export async function fillAndSubmit(page, persona, form, values, rec) {
  for (const f of form.fields) {
    if (!(f.path in values)) continue;
    const v = values[f.path];
    if (v === undefined) continue;
    if (f.type === 'radio' && !v) continue;
    const ok = await OPERATE[persona](page, f, v, rec);
    if (!ok) return { reason: 'field-not-reached', field: f.path };
  }
  // Submit: the form's default button, else implicit submission (Enter in a field).
  if (form.submit) {
    if (persona === 'keyboard' || (persona === 'lowVision' && !(await lowVisionAim(page, form.submit.path)).pointer)) {
      const t = await tabTo(page, form.submit.path, rec);
      if (!t.reached) return { reason: 'submit-not-reached', trapped: t.trapped };
      const r = await observed(page, () => page.keyboard.press('Enter'));
      rec.step({ keys: ['Enter'], target: form.submit.path, effects: summary(r.effects) });
      return { r };
    }
    const r = await pointer(page, 'click', form.submit.path);
    if (!r) return { reason: 'submit-not-visible' };
    rec.step({ action: 'click', target: form.submit.path, effects: summary(r.effects) });
    return { r };
  }
  const text = form.fields.find((f) => !['checkbox', 'radio', 'select'].includes(f.type) && f.tag !== 'select');
  if (!text) return { reason: 'no-submit' };
  if (persona === 'keyboard') { const t = await tabTo(page, text.path, rec); if (!t.reached) return { reason: 'field-not-reached', field: text.path }; }
  else await pointer(page, 'click', text.path);
  const r = await observed(page, () => page.keyboard.press('Enter'));
  rec.step({ keys: ['Enter'], target: text.path, policy: 'no submit button: implicit submission (Enter in a field)', effects: summary(r.effects) });
  return { r };
}

// ---------------------------------------------------------------------------
// Low vision: can the pointer be used on the target at 320 px?
async function lowVisionAim(page, path) {
  await page.locator(path).first().scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
  return page.evaluate((path) => {
    let el = null;
    try { el = document.querySelector(path); } catch {}
    if (!el) return { pointer: false, why: 'not in the page' };
    if (!window.__flows.isVisible(el)) return { pointer: false, why: 'not shown' };
    // Any of its boxes on screen where hit-testing reaches it.
    let offscreen = false, covered = null;
    for (const r of el.getClientRects()) {
      if (!r.width || !r.height) continue;
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      if (x < 0 || x > innerWidth || y < 0 || y > innerHeight) { offscreen = true; continue; }
      const hit = document.elementFromPoint(x, y);
      if (hit && (hit === el || el.contains(hit))) return { pointer: true, needsHorizontalScroll: document.documentElement.scrollWidth > innerWidth };
      covered = hit;
    }
    if (covered) return { pointer: false, why: `covered by ${window.__flows.pathOf(covered)}` };
    return { pointer: false, why: 'off screen after scrolling into view', twoD: offscreen };
  }, path).catch(() => ({ pointer: false, why: 'not in the page' }));
}

// ---------------------------------------------------------------------------
// Stages: act on a target until its goal holds, the persona's way.

async function baselineStage(page, stage, rec) {
  const r = await pointer(page, stage.action, stage.target.path);
  rec.step({ action: stage.action, target: stage.target.path, effects: summary(r?.effects) });
  if (!r) return { met: false, reason: 'target-not-visible' };
  const ok = await met(page, stage.goal, r);
  const out = { met: ok, effects: r.effects, reason: ok ? null : 'goal-not-met' };
  // WCAG 1.4.13 (hoverable): the pointer can move over content a hover shows.
  if (ok && stage.action === 'hover' && stage.goal.shown?.length) out.hoverable = await hoverable(page, stage.goal.shown);
  return out;
}

async function hoverable(page, shown) {
  const box = await page.evaluate((shown) => {
    for (const s of shown) {
      let el = null;
      try { el = document.querySelector(s.path); } catch {}
      if (el && window.__flows.isVisible(el)) { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, path: s.path }; }
    }
    return null;
  }, shown);
  if (!box) return null;
  await page.mouse.move(box.x, box.y, { steps: 10 });
  await page.waitForTimeout(100);
  const still = await page.evaluate((p) => { const el = document.querySelector(p); return !!el && window.__flows.isVisible(el); }, box.path).catch(() => false);
  return { moved: box.path, stillShown: still };
}

async function keyboardStage(page, stage, rec, ctx) {
  const before = await focusPath(page);
  let t = await tabTo(page, stage.target.path, rec);
  let alt = null;
  if (!t.reached && !t.trapped && stage.goal.url) {
    // Another link to the same place does the same job.
    const other = await page.evaluate(([url, stops]) => stops.find((p) => { try { const a = document.querySelector(p); return a && a.href === url; } catch { return false; } }) ?? null, [stage.goal.url, t.stops]);
    if (other) { alt = { target: other, why: 'another link to the same URL' }; t = await tabTo(page, other, rec); }
  }
  if (!t.reached) {
    if (stage.goal.hidden) {
      // Closing: Escape is the keyboard's standard way to dismiss.
      const r = await observed(page, () => page.keyboard.press('Escape'));
      rec.step({ keys: ['Escape'], effects: summary(r.effects), policy: 'target not reachable by Tab: Escape to dismiss' });
      if (await met(page, stage.goal, r)) return { met: true, alternative: 'Escape' };
    }
    return { met: false, reason: t.trapped ? 'trapped' : 'not-reachable', stops: t.stops.length, from: before };
  }
  // Tab stops between where focus was and the target that lie outside content
  // the previous stage showed (focus order after opening something).
  // Only when the target is inside that content.
  const outside = ctx.prevShown ? await page.evaluate(([stops, shown, target]) => {
    const roots = shown.map((s) => { try { return document.querySelector(s.path); } catch { return null; } }).filter(Boolean);
    let container = roots[0];
    for (const r of roots) while (container && !container.contains(r)) container = container.parentElement;
    const t = document.querySelector(target);
    if (!container || !t || !container.contains(t) || container === document.body) return null;
    return stops.filter((p) => { try { const e = document.querySelector(p); return e && container && !container.contains(e); } catch { return true; } }).length;
  }, [t.stops.slice(0, -1), ctx.prevShown, stage.target.path]) : null;
  if (stage.action === 'hover') {
    const ok = await goalMet(page, stage.goal, null);
    rec.step({ note: 'focus on the hover target', target: stage.target.path, met: ok });
    return { met: ok, reason: ok ? null : 'focus-does-not-show', outside, alternative: alt };
  }
  let changed = false;
  for (const key of ['Enter', 'Space']) {
    const r = await observed(page, () => page.keyboard.press(key));
    rec.step({ keys: [key], target: stage.target.path, effects: summary(r.effects) });
    if (await met(page, stage.goal, r)) return { met: true, key, outside, alternative: alt, effects: r.effects };
    const e = r.effects;
    if (e.url || e.navigation || e.popup || e.shown.length || e.hidden.length || e.submits.length) changed = true;
    if (e.url || e.newDocument) break;
  }
  // Nothing happened at all, or something other than what the click did
  // (which may be presentation only: judgement).
  return { met: false, reason: changed ? 'different-effect' : 'no-effect', outside, alternative: alt };
}

async function lowVisionStage(page, stage, rec, ctx) {
  let path = stage.target.path;
  let how = await lowVisionAim(page, path);
  let alt = null;
  if (!how.pointer && how.why === 'not shown') {
    // Look for the same thing elsewhere on the small screen: a link to the
    // same URL, or a control with the same visible text; then inside each
    // collapsed disclosure in turn.
    const find = () => page.evaluate(([goalUrl, text, NATIVE]) => {
      const F = window.__flows;
      for (const el of document.querySelectorAll('a[href], button, [role=button], [role=link], summary, [tabindex]')) {
        if (!F.isVisible(el)) continue;
        if (goalUrl && el.href === goalUrl) return F.pathOf(el);
        if (text && (el.innerText ?? '').replace(/\s+/g, ' ').trim() === text) return F.pathOf(el);
      }
      return null;
    }, [stage.goal.url ?? null, stage.target.text || null]);
    let other = await find();
    if (!other) {
      const toggles = await page.evaluate(() => [...document.querySelectorAll('[aria-expanded=false]')].filter((e) => window.__flows.isVisible(e)).map((e) => window.__flows.pathOf(e)));
      for (const tg of toggles) {
        const r = await pointer(page, 'click', tg);
        rec.step({ action: 'click', target: tg, policy: 'target not shown at 320 px: open each collapsed disclosure (aria-expanded=false) in turn', effects: summary(r?.effects) });
        const self = await info(page, path);
        if (self?.visible) { other = path; break; }
        other = await find();
        if (other) break;
      }
    }
    if (other) { alt = { target: other, why: other === path ? 'shown after opening a disclosure' : 'same URL or same visible text' }; path = other; how = await lowVisionAim(page, path); }
  }
  if (how.pointer) {
    const r = await pointer(page, stage.action, path);
    rec.step({ action: stage.action, target: path, effects: summary(r?.effects), horizontalScroll: how.needsHorizontalScroll || undefined });
    if (await met(page, stage.goal, r)) return { met: true, alternative: alt, needsHorizontalScroll: how.needsHorizontalScroll };
    return { met: false, reason: 'no-effect', alternative: alt };
  }
  if (how.why === 'not shown' || how.why === 'not in the page') return { met: false, reason: 'not-shown-at-320', alternative: alt };
  rec.step({ note: `pointer not usable (${how.why}); keyboard instead`, target: path });
  const k = await keyboardStage(page, { ...stage, target: { ...stage.target, path } }, rec, ctx);
  return { ...k, pointerBlocked: how.why, twoD: how.twoD };
}

const STAGE = { baseline: baselineStage, keyboard: keyboardStage, lowVision: lowVisionStage };

/**
 * Run a task as a persona on a fresh page.
 * @param {object} env  { open(persona) -> Promise<page> }
 * @param {object} values  form values per stage index: { [stageIndex]: { path: value } }
 */
export async function runTask(persona, task, env, { values = {} } = {}) {
  const rec = recorder(persona);
  const t0 = Date.now();
  const out = { persona, task: task.id, success: false, stages: [], steps: rec.steps };
  let page;
  try { page = await env.open(persona); } catch (e) { out.error = `page did not open: ${String(e.message ?? e).split('\n')[0]}`; out.ms = Date.now() - t0; return out; }
  try {
    let ctx = {};
    for (const [i, stage] of task.stages.entries()) {
      let r;
      if (stage.action === 'form') {
        const v = values[i] ?? Object.fromEntries(stage.form.fields.map((f) => [f.path, valueFor(f).value]));
        const s = await fillAndSubmit(page, persona, stage.form, v, rec);
        r = s.r ? { met: await met(page, stage.goal, s.r), effects: s.r.effects } : { met: false, reason: s.reason, field: s.field, trapped: s.trapped };
        if (s.r && !r.met) r.reason = 'not-submitted';
      } else {
        r = await STAGE[persona](page, stage, rec, ctx);
      }
      out.stages.push({ i, ...r, effects: summary(r.effects) });
      if (!r.met) {
        out.broke = { stage: i, reason: r.reason, step: rec.steps.length - 1, focus: await focusPath(page) };
        out.screenshot = await shot(page);
        break;
      }
      ctx = { prevShown: r.effects?.shown?.length ? r.effects.shown : null };
    }
    out.success = !out.broke;
    if (out.success) out.screenshot = await shot(page);
    out.timing = await page.evaluate(TIMING_FN).catch(() => []);
    out.url = page.url();
  } catch (e) {
    out.error = String(e.message ?? e).split('\n')[0];
  } finally {
    await page.close().catch(() => {});
  }
  out.ms = Date.now() - t0;
  out.keys = rec.steps.reduce((n, s) => n + (s.keys?.length ?? 0), 0);
  out.actions = rec.steps.length;
  return out;
}

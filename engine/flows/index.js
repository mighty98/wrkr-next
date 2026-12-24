// Personas and flows: can people who use a keyboard, a screen reader or
// 400% zoom do what a sighted pointer user can do on this page?
//
//   import { runFlows } from './engine/flows/index.js';
//   const report = await runFlows(browser, { url, open }, { sr, log });
//
// `open(context)` opens the page state in a fresh browser context and returns
// { page } (cli/states.js providers have exactly this shape; for a plain URL,
// navigate). Tasks are discovered (discover.js), every persona runs every
// task (personas.js; sr.js for the screen reader), parity is computed against
// the baseline, forms are submitted empty and with type-invalid values
// (forms.js), and timer-driven disappearing content is measured (timing.js).
//
// Findings: { rule, sc, claim, kind, element, message, evidence, persona, task }.
// `claim` is what the measurement says ('fail' only where the criterion's
// definition decides); `kind` is what may be reported: engine/policy.json
// decides like it does for the checker, so a rule with no precision
// measurement yet (every flows rule, for now) reports review.
import { readFileSync } from 'node:fs';
import { observe } from './observe.js';
import { discover, replayStages, pointer } from './discover.js';
import { runTask } from './personas.js';
import { scenarios, errorFlow, judgeErrors, peerDifferences, valueFor, fillBaseline } from './forms.js';
import { TIMING_FN, WATCH_MS, timingFindings } from './timing.js';
import { fresh, focusPath, BUDGET } from './page.js';
import { REJECTED } from './states.js';
import { runSrTask, srErrorFlow } from './sr.js';

const POLICY = JSON.parse(readFileSync(new URL('../policy.json', import.meta.url), 'utf8'));
const gate = (f) => ({ ...f, kind: f.claim === 'fail' && POLICY.rules[f.rule]?.fail !== true ? 'review' : f.claim });

export const PERSONAS = ['baseline', 'keyboard', 'lowVision'];
// 400% zoom of a 1280 x 1024 window: WCAG 1.4.10's 320 CSS px.
export const VIEWPORTS = { baseline: { width: 1280, height: 1024 }, keyboard: { width: 1280, height: 1024 }, lowVision: { width: 320, height: 256 } };
// Run-time budget: invalid-value scenarios per form.
const MAX_SCENARIOS = 6;

const strip = (r) => { const { screenshot, ...rest } = r; return { ...rest, screenshot: screenshot ? true : false }; };

/**
 * @param {import('playwright').Browser} browser
 * @param {{ url: string, id?: string, open: (context) => Promise<{page}> }} state
 * @param {{ sr?: object, srUrl?: string, personas?: string[], log?: Function, shots?: (name, buf) => string }} o
 */
export async function runFlows(browser, state, { sr = null, srUrl = null, personas = PERSONAS, log = () => {}, shots = null } = {}) {
  const t0 = Date.now();
  const openIn = (st, persona) => async () => {
    const context = await browser.newContext({ viewport: VIEWPORTS[persona] ?? VIEWPORTS.baseline });
    await observe(context);
    const { page } = await st.open(context);
    page.once('close', () => context.close().catch(() => {}));
    return { page };
  };
  const openAs = (persona) => openIn(state, persona);
  const env = { open: (persona) => fresh(openAs(persona)) };
  const where = state.id ?? state.url;

  log(`flows ${where}: discover`);
  const found = await discover(openAs('baseline'), { log });
  log(`  ${found.tasks.length} tasks (${found.notes.probed} probes) at ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  const findings = [];
  const runs = [];
  const timing = [];
  const keep = (r, task) => {
    if (r.screenshot && shots) r.screenshot = shots(`${task.id}-${r.persona}`, r.screenshot);
    for (const t of r.timing ?? []) timing.push({ ...t, run: `${r.persona}: ${task.id}` });
    runs.push(shots ? r : strip(r));
    return r;
  };
  const parity = [];
  for (const task of found.tasks) {
    const row = { task: task.id, kind: task.kind, stages: task.stages.length, target: task.stages.at(-1).target.text, personas: {} };
    const base = keep(await runTask('baseline', task, env), task);
    row.personas.baseline = cell(base);
    if (!base.success) { row.note = `baseline did not reach the goal (${base.broke?.reason ?? base.error})`; parity.push(row); continue; }
    for (const s of base.stages) if (s.hoverable && !s.hoverable.stillShown) {
      findings.push({ rule: 'flows/hover-content-not-hoverable', sc: ['1.4.13'], claim: 'fail', element: s.hoverable.moved, task: task.id, persona: 'baseline',
        message: `Content shown by hovering disappears when the pointer moves onto it (${s.hoverable.moved}).`, evidence: { stage: s } });
    }
    for (const persona of personas.filter((p) => p !== 'baseline')) {
      let r = keep(await runTask(persona, task, env), task);
      // A break is believed only if it happens again on a fresh page (pages
      // that change by themselves, e.g. a consent banner taking focus later).
      if (r.broke) {
        const again = keep(await runTask(persona, task, env), task);
        if (!again.broke || again.broke.reason !== r.broke.reason) r = { ...again, notReproduced: r.broke };
        else r.confirmed = true;
      }
      row.personas[persona] = { ...cell(r), ...(r.notReproduced ? { notReproduced: r.notReproduced.reason } : {}) };
      findings.push(...breakFindings(persona, task, r));
    }
    if (sr) {
      const attempt = () => runSrTask(sr, srUrl ?? state.url, task, { log }).catch((e) => ({ persona: 'screenReader', success: false, error: String(e.message ?? e) }));
      let r = await attempt();
      if (r.silent) r = await attempt(); // once more when Orca's speech was lost
      runs.push(r);
      row.personas.screenReader = r.broke?.reason === 'not-describable' ? { ...cell(r), na: r.broke.note } : cell(r);
      findings.push(...breakFindings('screenReader', task, r));
    }
    parity.push(row);
  }

  // Forms: error presentation (baseline), with the screen reader's ears if available.
  const formFlows = [];
  let tour = null;
  for (const task of found.tasks.filter((t) => t.kind === 'form')) {
    const stage = task.stages.at(-1);
    const form = stage.form;
    const prelude = task.stages.slice(0, -1);
    try {
      const page = await env.open('baseline');
      if (await replayStages(page, prelude)) for (const f of await peerDifferences(page, form)) findings.push({ ...f, task: task.id, persona: 'baseline' });
      await page.close();
    } catch (e) { log(`  peer comparison ${task.id}: ${e.message}`); }
    // Scenarios: empty, type-invalid values; and, for an explored state, the
    // server rejecting what a valid submission sent.
    const list = scenarios(form).slice(0, MAX_SCENARIOS).map((sc) => ({ sc, st: state }));
    const sent = runs.find((r) => r.persona === 'baseline' && r.task === task.id)?.stages?.at(-1)?.effects?.sent ?? [];
    if (state.withResponse) for (const endpoint of [...new Set(sent)]) {
      const valid = Object.fromEntries(form.fields.map((f) => [f.path, valueFor(f).value]));
      list.push({ sc: { id: `rejected ${REJECTED} ${endpoint}`, values: valid, invalid: null, rejected: { endpoint, status: REJECTED } }, st: state.withResponse(endpoint, REJECTED) });
    }
    const done = new Set();
    for (const { sc, st } of list) {
      // Candidates for the same field and flag: the first the browser accepts as invalid is enough.
      const key = sc.invalid && `${sc.invalid.path}|${sc.invalid.flag}`;
      if (key && done.has(key)) continue;
      let page, flow;
      try { page = await fresh(openIn(st, 'baseline')); } catch (e) { formFlows.push({ task: task.id, scenario: sc.id, flow: { error: `page did not open: ${e.message}` } }); continue; }
      try {
        if (!(await replayStages(page, prelude))) { flow = { skipped: 'prelude target gone' }; continue; }
        flow = await errorFlow(page, form, sc, () => fillBaseline(page, form, sc.values));
        timing.push(...(await page.evaluate(TIMING_FN).catch(() => [])).map((t) => ({ ...t, run: `form ${sc.id}` })));
      } catch (e) {
        flow = { error: String(e.message ?? e).split('\n')[0] };
      } finally {
        await page.close().catch(() => {});
      }
      if (flow?.screenshot && shots) flow.screenshot = shots(`${task.id}-${sc.id}`, flow.screenshot);
      else if (flow) flow.screenshot = !!flow.screenshot;
      let heard = null;
      if (sr && !sc.rejected && flow && !flow.skipped && !flow.error && (flow.newText?.length || flow.fields?.length)) {
        heard = await srErrorFlow(sr, srUrl ?? state.url, task, sc, flow, { log }).catch((e) => ({ error: String(e.message ?? e) }));
      }
      const judged = judgeErrors(flow, form, sc).map((f) => ({ ...f, task: task.id, persona: 'baseline' }));
      // Orca's transcript settles 4.1.3 either way when it ran: heard -> no finding.
      for (const f of judged) {
        if (f.rule === 'flows/status-not-announced' && heard && !heard.error) {
          f.evidence.screenReader = heard;
          if (heard.heardNewText?.length) continue;
        }
        findings.push(f);
      }
      if (key && flow && !flow.skipped) done.add(key);
      formFlows.push({ task: task.id, scenario: sc.id, invalid: sc.invalid, rejected: sc.rejected ?? null, values: sc.values, flow, screenReader: heard });
    }
  }

  log(`  tasks + forms done at ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  // A keyboard tour: one Tab cycle through the page (what a keyboard user
  // does first). After a Tab that shows new text, no key is pressed until
  // that text goes or WATCH_MS passes, so content that appears on focus and
  // times out is measured without input in between. A Tab that cannot move
  // focus (nor Shift+Tab, Escape) is a trap.
  try {
    const page = await env.open('keyboard');
    tour = await keyboardTour(page);
    timing.push(...(await page.evaluate(TIMING_FN).catch(() => [])).map((x) => ({ ...x, run: 'keyboard tour' })));
    if (tour.trapped) findings.push({ rule: 'flows/keyboard-trap', sc: ['2.1.2'], claim: 'fail', persona: 'keyboard', task: 'keyboard tour', element: tour.trapped,
      message: `Keyboard focus is stuck at ${tour.trapped}: Tab, Shift+Tab and Escape do not move it.`, evidence: { stops: tour.stops } });
    await page.close();
  } catch (e) { log(`  keyboard tour: ${e.message}`); }
  log(`  tour done at ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  // Watch the page with no input at all.
  try {
    const page = await env.open('baseline');
    await page.waitForTimeout(WATCH_MS);
    timing.push(...(await page.evaluate(TIMING_FN).catch(() => [])).map((t) => ({ ...t, run: `watch ${WATCH_MS} ms` })));
    await page.close();
  } catch (e) { log(`  watch: ${e.message}`); }
  findings.push(...timingFindings(timing, where));

  return {
    where, url: state.url, seconds: (Date.now() - t0) / 1000,
    tasks: found.tasks.map((t) => ({ id: t.id, kind: t.kind, stages: t.stages.map((s) => ({ action: s.action, target: s.target, goal: s.goal, fields: s.form?.fields.map((f) => ({ path: f.path, type: f.type, label: f.label, required: f.required, value: valueFor(f) })) })) })),
    discovery: found.notes, parity, runs, formFlows, timing, tabOrder: tour?.stops ?? null,
    findings: dedupe(findings).map((f) => gate({ where, ...f })),
  };
}

async function keyboardTour(page) {
  const stops = [];
  let first = null;
  for (let i = 0; i < BUDGET.tabCycle; i++) {
    const before = await page.evaluate(() => window.__flows?.shown.length ?? 0);
    const prev = await focusPath(page);
    await page.keyboard.press('Tab');
    let f = await focusPath(page);
    if (f && f === prev) {
      for (const k of ['Tab', 'Shift+Tab', 'Escape']) { await page.keyboard.press(k); f = await focusPath(page); if (f !== prev) break; }
      if (f === prev) return { stops, trapped: f };
    }
    stops.push(f);
    // New text on screen: wait (no input) until it is gone, or the budget.
    const shownNow = await page.evaluate((n) => window.__flows?.shown.slice(n).map((s) => s.path) ?? [], before);
    if (shownNow.length) {
      await page.waitForFunction((paths) => paths.every((p) => { try { const e = document.querySelector(p); return !e || !window.__flows.isVisible(e); } catch { return true; } }), shownNow, { timeout: WATCH_MS, polling: 50 }).catch(() => {});
    }
    if (f && first === null) first = f;
    else if (f && f === first) break;
    if (first === null && stops.length >= 2 && stops.every((x) => x === null)) break;
  }
  return { stops };
}

// One finding per rule, element and persona; the tasks it broke are listed.
function dedupe(findings) {
  const by = new Map();
  for (const f of findings) {
    const k = `${f.rule}|${f.element}|${f.persona}`;
    if (!by.has(k)) by.set(k, { ...f, tasks: [f.task] });
    else by.get(k).tasks.push(f.task);
  }
  return [...by.values()];
}

const cell = (r) => ({ success: !!r.success, actions: r.actions ?? null, keys: r.keys ?? null, broke: r.broke ?? null, error: r.error ?? null, ms: r.ms ?? null });

// A persona failing where the baseline succeeded.
function breakFindings(persona, task, r) {
  const out = [];
  const stage = r.broke ? task.stages[r.broke.stage] : null;
  const target = stage?.target.path;
  const base = { task: task.id, persona, element: target, evidence: { broke: r.broke, steps: r.steps?.slice(-12), stages: r.stages } };
  const what = stage && (stage.action === 'form' ? `the form ${stage.target.path}` : `"${stage.target.text || stage.target.path}" (${stage.action})`);
  if (r.error && !r.broke) return out;
  for (const s of r.stages ?? []) {
    if (s.met && s.outside > 0) {
      out.push({ rule: 'flows/focus-order-after-open', sc: ['2.4.3'], claim: 'review', task: task.id, persona, element: task.stages[s.i].target.path,
        message: `After the previous step showed new content, ${s.outside} Tab stop(s) outside that content came before reaching "${task.stages[s.i].target.text || task.stages[s.i].target.path}".`, evidence: { stage: s } });
    }
  }
  if (persona === 'lowVision') {
    for (const s of r.stages ?? []) if (s.met && s.pointerBlocked) {
      out.push({ rule: 'flows/reflow-pointer-blocked', sc: ['1.4.10'], claim: 'review', task: task.id, persona, element: task.stages[s.i].target.path,
        message: `At 320 CSS px the pointer cannot use "${task.stages[s.i].target.text || task.stages[s.i].target.path}" (${s.pointerBlocked}); the keyboard got there instead.`, evidence: { stage: s } });
    }
  }
  if (persona === 'screenReader') out.push(...srFindings(task, r, base, what));
  if (r.success || !r.broke) return out;
  const reason = r.broke.reason;
  // (Low vision falls back to the keyboard on a different layout; keyboard
  // findings come from the keyboard persona only.)
  if (persona === 'keyboard') {
    if (reason === 'different-effect') out.push({ ...base, rule: 'flows/keyboard-different-effect', sc: ['2.1.1'], claim: 'review', message: `With the keyboard ${what} is focused and Enter/Space change the page, but not the way a click does (the click's goal was not reached): is the same function available?` });
    if (reason === 'trapped') out.push({ ...base, rule: 'flows/keyboard-trap', sc: ['2.1.2'], claim: 'fail', message: `Keyboard focus is stuck at ${r.broke.focus}: Tab, Shift+Tab and Escape do not move it (while doing ${what}).` });
    else if (['not-reachable', 'no-effect', 'focus-does-not-show', 'field-not-reached', 'submit-not-reached'].includes(reason)) {
      const how = { 'not-reachable': 'is not reachable with Tab (a full Tab cycle never focuses it)', 'no-effect': 'is focused but Enter and Space do not do what a click does', 'focus-does-not-show': 'shows its content on hover, not on keyboard focus', 'field-not-reached': `has a field (${r.stages?.at(-1)?.field}) that Tab never reaches`, 'submit-not-reached': 'has a submit button that Tab never reaches' }[reason];
      out.push({ ...base, rule: 'flows/keyboard-cannot', sc: ['2.1.1'], claim: 'fail', message: `With a pointer the goal is reached; with the keyboard ${what} ${how}.` });
    }
  }
  if (persona === 'lowVision' && reason === 'not-shown-at-320') {
    out.push({ ...base, rule: 'flows/reflow-loss', sc: ['1.4.10'], claim: 'fail', message: `At 320 CSS px (400% zoom) ${what} is not shown, and no link to the same place or control with the same text is, even after opening every collapsed disclosure.` });
  }
  return out;
}

function srFindings(task, r, base, what) {
  const out = [];
  for (const s of r.stages ?? []) for (const u of s.unnamed ?? []) {
    out.push({ rule: 'flows/sr-unnamed', sc: ['4.1.2'], claim: 'fail', task: task.id, persona: 'screenReader', element: u.field,
      message: `Orca announced the field ${u.field} as "${u.heard}" and Chromium's accessible name is empty: the user cannot know what to enter (the persona filled it by position).`, evidence: { utterance: u } });
  }
  const b = r.broke;
  if (!b) return out;
  if (b.reason === 'unnamed') out.push({ ...base, rule: 'flows/sr-unnamed', sc: ['4.1.2'], claim: 'fail', message: `Orca announced ${b.element ?? 'the target'} as "${b.heard}": no name, so the user cannot tell it is ${what}.` });
  else if (b.reason === 'name-lacks-label') out.push({ ...base, rule: 'flows/sr-name-lacks-label', sc: ['2.5.3'], claim: 'fail', message: `Orca reached ${b.element} and said "${b.heard}", which does not contain its visible label "${b.label}".` });
  else if (b.reason === 'not-heard') out.push({ ...base, rule: 'flows/sr-not-found', sc: ['4.1.2'], claim: 'review', message: `Navigating with Tab and then reading line by line, Orca never said "${b.label}" (${what}).` });
  else if (b.reason === 'no-effect') out.push({ ...base, rule: 'flows/sr-no-effect', sc: ['2.1.1', '4.1.2'], claim: 'review', message: `Orca announced "${b.heard}" and Enter on it did not do what a click does (${what}).` });
  else if (b.reason === 'trapped') out.push({ ...base, rule: 'flows/keyboard-trap', sc: ['2.1.2'], claim: 'fail', message: `With Orca, focus is stuck at ${b.element}.` });
  return out;
}

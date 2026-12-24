// Agent tasks: drive a reached state toward a goal through its action space
// (the controls of the accessibility tree, by role and name) and judge the run
// by what changed on the page. Optional; deterministic by default.
//
// A tasks file (JSON):
//   { "tasks": [ { "id": "add-todo", "goal": "add a todo 'milk'", "state": "/" ,
//                  "steps": [ { "type": { "field": "New todo", "text": "milk" } }, { "press": "Enter" } ],
//                  "expect": { "text": "milk", "control": { "role": "checkbox", "name": "Toggle milk" } } } ] }
// state: a route, a state id, or "*" (every state); default: the first state.
// expect: text (appears), gone (text disappears), url (regex), control
// ({ role, name }: is in the action space afterwards), changed: true.
//
// Backends:
//   script  the task's own steps, each control found by its accessible name
//           (no model; the test that an agent addressing controls by name can
//           do the task at all: an unnamed or ambiguous control fails it);
//   jev     Jev (TypeSafe System One) through jev-dom, when installed
//           (npm i github:eralabs-ai/jev-dom#e211e2a; TYPESAFE_API_KEY or JEV_API_KEY);
//   claude  a bare tool loop with Claude over the same control table
//           (ANTHROPIC_API_KEY, BYOK; WRKR_AGENT_MODEL).
// Safety: a task never types into a password field, and runs only on mocked
// states (explored worlds) or a local address unless --allow-live is given.
import { sending } from '../secrets/index.js';
import { agentFacts } from './facts.js';

export const MAX_STEPS = 12;

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

// `in`: text of the row or section the control sits in ("the Options button in the jobs row").
export function findControl(controls, { role, name, field, in: within }) {
  const want = norm(name ?? field);
  const pool = controls.filter((c) => (!role || c.role === role) && (!field || c.label || /textbox|combobox|searchbox|spinbutton/.test(c.role)) && (!within || norm(c.context).includes(norm(within))));
  const exact = pool.filter((c) => norm(c.name) === want);
  const hits = exact.length ? exact : pool.filter((c) => norm(c.name).includes(want));
  if (!hits.length) return { error: `no control named "${name ?? field}"${role ? ` with role ${role}` : ''} (named controls: ${pool.filter((c) => c.name).slice(0, 8).map((c) => `${c.role} "${c.name}"`).join(', ')})` };
  if (hits.length > 1 && new Set(hits.map((c) => `${c.role}|${c.href ?? c.i}`)).size > 1) return { error: `ambiguous: ${hits.length} controls named "${name ?? field}" (${hits.slice(0, 4).map((c) => `${c.role}${c.context ? ` in "${c.context}"` : ''}`).join('; ')})`, ambiguous: true };
  return { control: hits[0] };
}

// What a person or agent sees changed: address, title, text lines, controls.
export async function snapshot(page) {
  const facts = await agentFacts(page);
  const text = await page.evaluate(() => (document.body?.innerText ?? '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean)).catch(() => []);
  return { url: page.url(), title: facts.title, text, controls: facts.controls };
}

export function changeOf(before, after) {
  const bt = new Set(before.text), at = new Set(after.text);
  const key = (c) => `${c.role} "${c.name}"`;
  const bc = new Set(before.controls.map(key)), ac = new Set(after.controls.map(key));
  return {
    url: before.url !== after.url ? { from: before.url, to: after.url } : null,
    title: before.title !== after.title ? { from: before.title, to: after.title } : null,
    textAdded: after.text.filter((l) => !bt.has(l)).slice(0, 10),
    textRemoved: before.text.filter((l) => !at.has(l)).slice(0, 10),
    controlsAdded: [...ac].filter((k) => !bc.has(k)).slice(0, 10),
    controlsRemoved: [...bc].filter((k) => !ac.has(k)).slice(0, 10),
  };
}

export function judge(expect, before, after, change) {
  if (!expect) return { verdict: 'not_gradable', why: 'the task states no expected outcome' };
  const fails = [];
  const all = after.text.join('\n').toLowerCase();
  if (expect.text && !all.includes(expect.text.toLowerCase())) fails.push(`text "${expect.text}" not on the page`);
  if (expect.gone && all.includes(expect.gone.toLowerCase())) fails.push(`text "${expect.gone}" still on the page`);
  if (expect.url && !new RegExp(expect.url).test(after.url)) fails.push(`address ${after.url} does not match ${expect.url}`);
  if (expect.control && !findControl(after.controls, expect.control).control) fails.push(`no ${expect.control.role ?? 'control'} "${expect.control.name}" afterwards`);
  const moved = change.url || change.title || change.textAdded.length || change.textRemoved.length || change.controlsAdded.length || change.controlsRemoved.length;
  if (expect.changed && !moved) fails.push('nothing changed on the page');
  return fails.length ? { verdict: 'unsatisfied', why: fails.join('; ') } : { verdict: 'satisfied', why: 'every expectation holds on the page afterwards' };
}

const locate = (page, c) => page.locator(`[data-wrkr-ag="${c.i}"]`).first();

// A click as a pointer makes it; a control that is hidden or covered where it is drawn (a
// styled checkbox's own input) is clicked in the DOM instead, as an agent reading the
// accessibility tree would, and the step says so.
async function clickControl(page, c) {
  try { await locate(page, c).click({ timeout: 3000 }); return ''; } catch (e) {
    if (!/Timeout/.test(e.message)) throw e;
    await locate(page, c).dispatchEvent('click', {}, { timeout: 2000 });
    return ' (by a DOM click: hidden or covered where it is drawn)';
  }
}

async function act(page, controls, step) {
  if (step.click) {
    const q = typeof step.click === 'string' ? { name: step.click } : step.click;
    const f = findControl(controls, q);
    if (f.error) return f;
    const how = await clickControl(page, f.control);
    return { did: `click ${f.control.role} "${f.control.name}"${how}` };
  }
  if (step.type) {
    const f = findControl(controls, { field: step.type.field, role: step.type.role });
    if (f.error) return f;
    if (/type="password"/i.test(f.control.excerpt)) return { error: 'refused: a task never types into a password field (no real sign-in)' };
    await locate(page, f.control).fill(String(step.type.text), { timeout: 5000 });
    return { did: `type "${step.type.text}" into ${f.control.role} "${f.control.name}"` };
  }
  if (step.select) {
    const f = findControl(controls, { field: step.select.field, role: step.select.role });
    if (f.error) return f;
    await locate(page, f.control).selectOption({ label: step.select.option }, { timeout: 5000 });
    return { did: `select "${step.select.option}" in "${f.control.name}"` };
  }
  if (step.press) { await page.keyboard.press(step.press); return { did: `press ${step.press}` }; }
  // (A page still loading: wait, at most 10 s.)
  if (step.wait) { const ms = Math.min(Number(step.wait) || 2000, 10000); await page.waitForTimeout(ms); return { did: `wait ${ms} ms` }; }
  return { error: `unknown step ${JSON.stringify(step)}` };
}

const settle = (page) => page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {}).then(() => page.waitForTimeout(150));

async function runScript(page, task) {
  const steps = [];
  for (const step of task.steps ?? []) {
    const { controls } = await snapshot(page);
    let r;
    try { r = await act(page, controls, step); } catch (e) { r = { error: String(e.message).split('\n')[0] }; }
    steps.push(r.error ? { step, error: r.error } : { step, did: r.did });
    if (r.error) return { status: r.ambiguous ? 'blocked' : 'stuck', steps };
    await settle(page);
  }
  return { status: 'done', steps };
}

async function runJev(page, task, { mocked }) {
  const key = process.env.TYPESAFE_API_KEY || process.env.JEV_API_KEY;
  if (!key) return { status: 'skipped', why: 'no TYPESAFE_API_KEY / JEV_API_KEY in .env' };
  let mods;
  try { mods = await Promise.all([import('jev-dom/agent'), import('jev-dom/jev'), import('jev-dom/page/playwright')]); } catch {
    return { status: 'skipped', why: 'jev-dom is not installed: npm i github:eralabs-ai/jev-dom#e211e2a' };
  }
  const [{ runRequest }, { createJev, PRICE_PER_INPUT_TOKEN }, { playwrightPage }] = mods;
  const driver = playwrightPage(page);
  await driver.settle?.();
  const steps = [];
  const run = await runRequest({
    page: driver, ask: createJev({ apiKey: key }), request: task.goal, maxSteps: task.maxSteps ?? MAX_STEPS,
    // A consequential step (Jev asks first) is allowed only on a mocked world.
    confirm: async () => mocked,
    onStep: (s) => steps.push({ did: `${s.op}${s.target ? ` ${s.target.role} "${s.target.name}"` : ''}`, confidence: s.confidence }),
  });
  return { status: run.status, steps, cost: run.inputTokens * PRICE_PER_INPUT_TOKEN, model: 'jev' };
}

const TOOLS = [
  { name: 'click', description: 'Click the control with this ref.', input_schema: { type: 'object', properties: { ref: { type: 'integer' } }, required: ['ref'] } },
  { name: 'type', description: 'Fill the field with this ref with text.', input_schema: { type: 'object', properties: { ref: { type: 'integer' }, text: { type: 'string' } }, required: ['ref', 'text'] } },
  { name: 'select', description: 'Choose an option (by its label) in the select with this ref.', input_schema: { type: 'object', properties: { ref: { type: 'integer' }, option: { type: 'string' } }, required: ['ref', 'option'] } },
  { name: 'press', description: 'Press a key (Enter, Escape, Tab).', input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } },
  { name: 'wait', description: 'Wait for the page to finish loading (seconds, at most 10).', input_schema: { type: 'object', properties: { seconds: { type: 'number' } }, required: ['seconds'] } },
  { name: 'finish', description: 'Stop: the goal is done, or cannot be done here.', input_schema: { type: 'object', properties: { done: { type: 'boolean' }, why: { type: 'string' } }, required: ['done'] } },
];

const table = (snap) => [`Address: ${snap.url}`, `Title: ${snap.title}`, 'Controls (ref | role | name | context):', ...snap.controls.map((c) => `${c.i} | ${c.role} | ${c.name || '(no name)'} | ${c.context}`), 'Page text:', snap.text.slice(0, 80).join('\n')].join('\n');

async function runClaude(page, task) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return { status: 'skipped', why: 'no ANTHROPIC_API_KEY in .env (BYOK)' };
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey: key, fetch: sending });
  const model = process.env.WRKR_AGENT_MODEL || 'claude-haiku-5-5';
  const steps = [];
  const messages = [];
  const usage = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, calls: 0 };
  let pending = null; // the previous action's tool_result, sent with the next page view
  let nudged = false;
  // (Current models refuse a forced tool_choice (any/tool): auto, one call per turn, and a
  // nudge when the answer is text. The history is cached: each turn pays for its new view.)
  const ask = async () => {
    const r = await client.messages.create({ model, max_tokens: 4096, output_config: { effort: process.env.WRKR_AGENT_EFFORT || 'medium' }, cache_control: { type: 'ephemeral' }, system: 'You operate a web page only through its controls, by ref. Take one action per turn; call finish when the goal is done or cannot be done. Never type passwords.', tools: TOOLS, tool_choice: { type: 'auto', disable_parallel_tool_use: true }, messages });
    usage.calls++; usage.input += r.usage?.input_tokens ?? 0; usage.output += r.usage?.output_tokens ?? 0;
    usage.cacheWrite += r.usage?.cache_creation_input_tokens ?? 0; usage.cacheRead += r.usage?.cache_read_input_tokens ?? 0;
    messages.push({ role: 'assistant', content: r.content });
    return r;
  };
  for (let n = 0; n < (task.maxSteps ?? MAX_STEPS); n++) {
    const snap = await snapshot(page);
    const view = { type: 'text', text: n === 0 ? `Goal: ${task.goal}\n\n${table(snap)}` : `The page now:\n${table(snap)}` };
    messages.push({ role: 'user', content: pending ? [pending, view] : [view] });
    let r = await ask();
    let call = r.content.find((b) => b.type === 'tool_use');
    if (!call && !nudged && r.stop_reason !== 'refusal') { nudged = true; messages.push({ role: 'user', content: 'Act through one of the tools (click, type, select, press), or call finish.' }); r = await ask(); call = r.content.find((b) => b.type === 'tool_use'); }
    if (!call) { steps.push({ error: `no action: ${r.stop_reason}${r.content.find((b) => b.type === 'text')?.text ? `: ${r.content.find((b) => b.type === 'text').text.slice(0, 200)}` : ''}` }); return { status: 'stuck', steps, model, usage }; }
    if (call.name === 'finish') { steps.push({ did: `finish (${call.input.done ? 'done' : 'gave up'}): ${call.input.why ?? ''}` }); return { status: call.input.done ? 'done' : 'incomplete', steps, model, usage }; }
    const c = snap.controls.find((x) => x.i === call.input.ref);
    let res;
    try {
      if (call.name === 'press') res = await act(page, snap.controls, { press: call.input.key });
      else if (call.name === 'wait') res = await act(page, snap.controls, { wait: (call.input.seconds ?? 2) * 1000 });
      else if (!c) res = { error: `no control with ref ${call.input.ref}` };
      else if (call.name === 'click') { const how = await clickControl(page, c); res = { did: `click ${c.role} "${c.name}"${how}` }; }
      else if (call.name === 'type') res = /type="password"/i.test(c.excerpt) ? { error: 'refused: password field' } : (await locate(page, c).fill(String(call.input.text), { timeout: 5000 }), { did: `type "${call.input.text}" into ${c.role} "${c.name}"` });
      else if (call.name === 'select') { await locate(page, c).selectOption({ label: call.input.option }, { timeout: 5000 }); res = { did: `select "${call.input.option}" in "${c.name}"` }; }
      else res = { error: `unknown tool ${call.name}` };
    } catch (e) { res = { error: String(e.message).split('\n')[0] }; }
    steps.push(res.error ? { error: res.error } : { did: res.did });
    pending = { type: 'tool_result', tool_use_id: call.id, content: res.error ?? 'ok', ...(res.error && { is_error: true }) };
    await settle(page);
  }
  return { status: 'budget', steps, model, usage };
}

// Run one task on an opened page. `mocked`: the state is a synthesized world.
// `force`: run on `backend` even when the task has script steps (a task run by both).
export async function runTask(page, task, { backend = 'script', mocked = false, force = false } = {}) {
  const t0 = Date.now();
  const before = await snapshot(page);
  const use = force ? backend : task.backend ?? (task.steps ? 'script' : backend);
  let run;
  try {
    run = use === 'script' ? await runScript(page, task) : use === 'jev' ? await runJev(page, task, { mocked }) : use === 'claude' ? await runClaude(page, task) : { status: 'skipped', why: `unknown backend ${use}` };
  } catch (e) { run = { status: 'error', why: String(e.message).split('\n')[0], steps: [] }; }
  if (run.status === 'skipped') return { id: task.id, goal: task.goal, backend: use, verdict: 'not_run', why: run.why, ms: Date.now() - t0 };
  await settle(page);
  const after = await snapshot(page);
  const change = changeOf(before, after);
  const j = run.status === 'blocked' ? { verdict: 'blocked', why: run.steps.at(-1)?.error } : judge(task.expect, before, after, change);
  return { id: task.id, goal: task.goal, backend: use, status: run.status, ...j, steps: run.steps, change, ms: Date.now() - t0, ...(run.cost !== undefined && { cost: run.cost }), ...(run.usage && { usage: run.usage, model: run.model }) };
}

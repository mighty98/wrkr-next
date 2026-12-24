// The fix agent: model-written fixes for findings the deterministic fixers
// leave as suggestions, every one proven by the same measurement
// (fix/prove.js) before it is delivered.
//
//   0. deterministic fixers (fix/fixers.js) run first; the agent only sees what they did not fix
//   1. group: one task per (source line x rule)
//   2. fix memory: a template proven earlier fixes the task at no model cost (measured rules only:
//      words written for one button are not right for another because their markup is alike)
//   3. context pack (context.js) behind a cached stable prefix (prompts.js)
//   4. triage + plan: cheap model, structured output (easy / hard / needs-human, line ranges, risk)
//   5. change: minimal line-range edit, validated (validate.js): parses, inside the plan
//   6. proof happens in fix/index.js; a failed proof gets one retry with the
//      failure fed back, on the escalation model; then it is a suggestion. Where the check does
//      not measure the thing itself (fixers.js `measured`), a second reader has to come to the same without
//      being told: names.js, colours.js, fields.js. Else the edit is a suggestion even when the finding is gone
//   7. proven fixes become templates (memory.js)
import { restore } from '../../engine/secrets/index.js';
import { conventions } from './conventions.js';
import { groupTasks, probeTasks, contextPack } from './context.js';
import { systemPrompt, triageUser, changeUser, TRIAGE_SCHEMA, CHANGE_SCHEMA, MODELS } from './prompts.js';
import { readFileSync } from 'node:fs';
import { newColour, validateChange, colourProblemOf, blockProblemOf, plannedProblem, dropRepeatedTokens } from './validate.js';
import { listSources } from '../source.js';
import { measured, setAttr, visibleText } from '../fixers.js';
import { NAMELESS } from '../press.js';
import { nameRequest, pickRequest } from './names.js';
import { answer, fieldRequests, written } from './fields.js';
import { partsRequest } from './parts.js';
import { PICTURE, pictureRequests } from './pictures.js';
import { belongsRequest, choices, drawChoices } from './colours.js';
import { chromium } from 'playwright';
import { launchOptions } from '../../engine/browser.js';
import { parseColor } from '../color.js';
import { tokensOf, imageTokens } from './providers.js';
import { costOf, usd } from './pricing.js';
import { CapReached } from './ledger.js';
import { verdictKey } from './memory.js';

const MAX = { triage: 2000, change: 6000 };
const EFFORT = { triage: 'low', change: 'medium', escalate: 'high' };
// Expected output tokens (thinking included), for the pre-run estimate.
const EXPECT = { triage: 450, change: 900, escalate: 1600 };

/** The lines around a task's element, as its context pack shows them. */
const sourceOf = (t) => { const w = t.pack.windows[0]; return t.m.text.split('\n').slice(w.from - 1, w.to).map((l, i) => `${w.from + i}| ${l}`).join('\n'); };

const MAIN = 'axe/landmark-one-main';

export class Agent {
  constructor({ provider, ledger, memory, models = MODELS, batch = false, estimateOnly = false, log = () => {} }) {
    Object.assign(this, { provider, ledger, memory, models, batch, estimateOnly, log });
    this.tasks = [];
  }

  // Before the proof. Returns the fix list with agent and memory fixes in
  // place of the deterministic suggestions they replace.
  async propose({ report, ctx, fixes, serverUrl, reportDir, states = null, pages = new Map() }) {
    this.ctx = ctx;
    this.at = { viewport: report.run.viewport, states };
    this.conv = conventions(ctx.root, ctx);
    this.system = systemPrompt(this.conv);
    const { tasks, skipped } = groupTasks(report, fixes, ctx);
    this.tasks = tasks;
    this.skipped = skipped;
    this.log(`agent: ${tasks.length} tasks (source line x rule) for ${tasks.reduce((n, t) => n + t.findings.length, 0)} findings, ${tasks.reduce((n, t) => n + t.instances, 0)} instances; ${skipped.length} findings not eligible`);
    for (const [why, k] of Object.entries(Object.groupBy(skipped, (x) => x.why.replace(/:.*$/, '')))) this.log(`  not eligible: ${k.length} x ${why}`);

    for (const t of tasks) {
      const hit = t.findings.every(measured) && this.memory?.match(t, ctx, (edits) => !edits.some(blockProblemOf) && (t.family !== 'contrast' || !edits.some(colourProblemOf)));
      if (hit) Object.assign(t, { source: 'memory', template: hit.template.id, edits: hit.edits, explanation: `fix memory template ${hit.template.id} (proven ${hit.template.proven}x, from ${hit.template.origin?.model ?? 'a model'} on ${hit.template.created})`, status: 'planned' }) && this.look(t);
    }
    for (const t of tasks) {
      const v = !t.source && this.memory?.verdict(verdictKey(t, this.system));
      if (v) Object.assign(t, { source: 'memory', status: v.status, why: `${v.why} (judged by ${v.model} on ${v.date}; unchanged since)` });
    }
    // A task on an element that a memory fix already changes would only be deferred after its call: defer it now.
    const memEl = new Map(tasks.filter((t) => t.edits).map((t) => [`${t.m.rel}:${t.m.tag.start}`, t.id]));
    for (const t of tasks) {
      const other = !t.source && memEl.get(`${t.m.rel}:${t.m.tag.start}`);
      if (other) Object.assign(t, { source: 'agent', status: 'failed', why: `the fix for ${other} changes the same element; run again after applying that one` });
    }
    const fresh = tasks.filter((t) => !t.source);
    this.log(`agent: ${tasks.filter((t) => t.edits).length} fixed from fix memory and ${tasks.filter((t) => t.source === 'memory' && !t.edits).length} remembered as needs-human (no model call), ${fresh.length} need the model`);
    if (fresh.length) {
      await probeTasks(fresh, serverUrl, report.run.viewport, reportDir, states);
      // (Never told of a picture it does not get.)
      if (this.provider.pictures === false) for (const t of fresh) if (t.live) { t.live.image = null; t.live.picture = null; }
      for (const t of fresh) { t.pack = contextPack(t, ctx, this.conv); t.source = 'agent'; }
      this.estimate = this.estimateCost(fresh);
      this.log(`agent: estimate ${usd(this.estimate.cost)} (${this.estimate.tokensPerTask} input tokens per task on average, prefix ${this.estimate.prefixTokens} cached)`);
      if (this.estimateOnly) return fixes;
      // Names come from what the controls were seen to do. (Where texts go through a translation the edit is more than one attribute: written like any other, and to be read.)
      const seen = this.conv.i18n ? [] : fresh.filter((t) => NAMELESS.has(t.rule) && ctx.pressed(t.findings[0])?.effect?.length), shown = fresh.filter((t) => t.det[0].drop), rest = fresh.filter((t) => !seen.includes(t) && !shown.includes(t));
      await this.names(seen, pages);
      await this.shown(shown, pages);
      await this.triage(rest);
      await this.change(rest.filter((t) => t.plan && t.plan.difficulty !== 'needs-human' && t.status !== 'failed'));
    }
    await this.belongs(tasks, serverUrl);
    await this.fields(tasks);
    return this.merge(fixes);
  }

  estimateCost(tasks) {
    const prefix = tokensOf(this.system);
    const per = tasks.map((t) => tokensOf(t.pack.text) + t.pack.images.reduce((n, im) => n + imageTokens(im), 0));
    const cost = (model, inTok, out, first) => costOf(model, { input: inTok, cacheWrite: first ? prefix : 0, cacheRead: first ? 0 : prefix, output: out }, { batch: this.batch });
    let total = 0;
    per.forEach((n, i) => {
      total += cost(this.models.triage, n + 120, EXPECT.triage, i === 0);
      total += cost(this.models.change, n + 250, EXPECT.change, i === 0);
      if (tasks[i].family === 'contrast') total += costOf(this.models.triage, { input: n, cacheWrite: 0, cacheRead: 0, output: EXPECT.triage }, { batch: this.batch }); // (the second reader)
    });
    // One retry on the escalation model for an assumed 25% of tasks.
    const retries = Math.ceil(tasks.length * 0.25);
    for (let i = 0; i < retries; i++) total += cost(this.models.escalate, per[i % per.length] + 600, EXPECT.escalate, i === 0);
    return { cost: total, tasks: tasks.length, prefixTokens: prefix, tokensPerTask: Math.round(per.reduce((a, b) => a + b, 0) / Math.max(1, per.length)), assumedRetries: retries };
  }

  // Requests that fit under the spend cap (worst case: input uncached, max output), in order.
  async calls(step, items, toReq) {
    const reqs = [], fit = [];
    let reserved = 0;
    for (const it of items) {
      const req = toReq(it);
      const worst = costOf(req.model, { input: tokensOf(req.system) + tokensOf(req.user) + (req.images ?? []).reduce((n, im) => n + imageTokens(im), 0), output: req.maxTokens }) ?? 0;
      try { this.ledger.reserve(reserved + worst); } catch (e) {
        if (!(e instanceof CapReached)) throw e;
        it.status = 'failed'; it.why = e.message; continue;
      }
      reserved += worst;
      reqs.push(req); fit.push(it);
    }
    if (!reqs.length) return [];
    const res = await this.provider.callMany(reqs, { batch: this.batch });
    return res.map((r, i) => {
      if (!r.error) this.ledger.record({ task: fit[i].id, step, result: r });
      return [fit[i], r];
    });
  }

  req(t, model, user, schema, maxTokens, effort) {
    return { model, system: this.system, user, images: t.pack.images, schema, maxTokens, effort };
  }

  // A name for each control from what it does, then the test: somebody who gets the names only finds what each control does
  // among all that the controls of the page do. A name that fails goes back once, with what it was taken for.
  async names(tasks, pages) {
    const groups = [...Map.groupBy(tasks, (t) => this.ctx.pressed(t.findings[0]).page)].map(([route, all]) => ({ id: `names of ${route}`, page: pages.get(route), todo: all }));
    for (const t of tasks) Object.assign(t, { did: this.ctx.pressed(t.findings[0]), status: 'needs-human', why: 'no name: what was seen of it does not say what it does' });
    for (let round = 0; round < 2; round++) {
      const open = groups.filter((g) => g.todo.length);
      if (!open.length) return;
      for (const [g, r] of await this.calls(round ? 'name again' : 'name', open, (g) => ({ model: this.models.change, ...nameRequest({ page: g.page, others: g.page.names, failed: round ? g.todo.map((t) => t.picked) : null,
        controls: g.todo.map((t) => ({ effect: t.did.effect, tag: t.findings[0].tag, picture: t.pack.images[0], source: sourceOf(t) })) }) }))) {
        for (const [i, t] of g.todo.entries()) { const a = r.data?.names?.find((x) => x.control === i + 1); t.name = r.error || !a?.name?.trim() ? null : a.name.trim(); if (r.error) t.why = `name: ${r.error.message}`; else Object.assign(t, { model: r.model, provider: r.provider }); }
        g.todo = g.todo.filter((t) => t.name && (t.edit = setAttr(t.m, 'aria-label', t.name.replace(/["{}<>]/g, ''))));
      }
      const asked = open.filter((g) => g.todo.length && !g.todo.some((t) => !t.name)), picks = new Map(asked.map((g) => [g, pickRequest({ page: g.page, all: g.page.all, names: g.todo.map((t) => ({ name: t.name, effect: t.did.effect })) })]));
      for (const [g, r] of await this.calls('pick', asked, (g) => ({ model: this.models.triage, ...picks.get(g).request }))) {
        const got = r.error ? null : picks.get(g).right(r.data);
        for (const [i, t] of g.todo.entries()) {
          t.picked = { name: t.name, ...got?.[i] };
          const ok = got?.[i].ok, said = `aria-label="${t.name}": pressed twice in a copy of the app, both times it ${t.did.effect.join('; ')}.`;
          Object.assign(t, { edits: [{ ...t.edit, line: t.line }], status: ok ? 'planned' : 'review', review: !ok, why: null, judged: ok ? `a second AI, given only the name, found what the control does among ${got[i].of} things` : null,
            explanation: ok ? `${said} A reader who got only the name found that among ${got[i].of} things the controls of this page do.` : `${said} A reader who got only the name ${!got ? `was not asked (${r.error.message})` : got[i].of < 2 ? 'had nothing to take it for instead: it is the only control of the page that was seen to do something' : got[i].instead ? `expected something else: ${got[i].instead}` : 'did not find that among what the controls of this page do'}.` });
        }
        g.todo = got ? g.todo.filter((t, i) => !got[i].ok) : [];
      }
    }
  }

  // A name that is not what the control shows: does what it shows say enough by itself? The same test, with nothing written:
  // when a reader finds what every one of these controls does from its text alone, the other name can go.
  async shown(tasks, pages) {
    const asks = new Map();
    for (const t of tasks) {
      Object.assign(t, { model: null, status: 'needs-human', why: 'Whether the text alone says enough was not tested: what it does was not seen.' });
      t.items = t.findings.map((f) => ({ t, name: visibleText(f.evidence?.excerpt).slice(0, 200), did: this.ctx.pressed(f) }));
      if (t.items.every((x) => x.name && x.did?.effect?.length)) for (const x of t.items) asks.set(x.did.page, [...asks.get(x.did.page) ?? [], { ...x, effect: x.did.effect }]);
    }
    const open = [...asks].map(([route, names]) => ({ id: `texts of ${route}`, names, q: pickRequest({ page: pages.get(route), names, all: pages.get(route).all, seed: 'shown' }) }));
    for (const [g, r] of await this.calls('pick', open, (g) => ({ model: this.models.triage, ...g.q.request }))) {
      if (r.error) continue;
      for (const [i, p] of g.q.right(r.data).entries()) (g.names[i].t.found ??= []).push({ ...p, name: g.names[i].name });
    }
    for (const t of tasks) {
      if (t.found?.length !== t.items.length) { if (t.found) t.why = 'Whether the text alone says enough was not tested on every page.'; continue; }
      const no = t.found.find((x) => !x.ok);
      if (no) t.why = `A reader who got only the text "${no.name.slice(0, 60)}" ${no.of < 2 ? 'had nothing to take it for instead' : no.instead ? `expected something else: ${no.instead}` : 'could not say what it does'}.`;
      else Object.assign(t, { edits: [t.det[0].drop], status: 'planned', why: null, judged: 'a second AI, given only the text shown, found what each control does', explanation: `Without it the name is what the control shows. A reader who got only that found what each of the ${t.items.length} does, among what the controls of the page were seen to do. Places on pages that were not visited were not tested.` });
    }
  }

  async triage(tasks) {
    for (const [t, r] of await this.calls('triage', tasks, (t) => this.req(t, this.models.triage, triageUser(t.pack), TRIAGE_SCHEMA, MAX.triage, EFFORT.triage))) {
      if (r.error) { t.status = 'failed'; t.why = `triage: ${r.error.message}`; continue; }
      t.plan = r.data;
      t.plan.sites = (t.plan.sites ?? []).slice(0, 3);
      // New text in an i18n repo may need a key: the locale window shown is always in the plan.
      const loc = t.pack.windows.find((w) => w.rel === this.conv.i18n?.localeFiles?.[0]);
      if (loc && !t.plan.sites.some((s) => s.file === loc.rel)) t.plan.sites.push({ file: loc.rel, startLine: loc.from, endLine: loc.to, change: 'a key for new text, if needed' });
      if (t.plan.difficulty === 'needs-human') { t.status = 'needs-human'; t.why = t.plan.reason; this.memory?.remember(verdictKey(t, this.system), { status: 'needs-human', why: t.why, model: r.model }); }
      else if (!t.plan.sites.length) { t.status = 'failed'; t.why = 'the plan names no lines'; }
    }
  }

  // Change, validate; an edit that fails validation gets its one retry here
  // (same model, the reason fed back).
  async change(tasks, { model = this.models.change, effort = EFFORT.change, failure = null, step = 'change' } = {}) {
    const todo = [];
    for (const [t, r] of await this.calls(step, tasks, (t) => this.req(t, model, changeUser(t.pack, t.plan, failure?.(t)), CHANGE_SCHEMA, MAX.change, effort))) {
      const ok = await this.accept(t, r, model);
      if (!ok && !t.retried && t.status === 'invalid') todo.push(t);
    }
    if (!todo.length) return;
    for (const t of todo) t.retried = 'validation';
    for (const [t, r] of await this.calls(`${step}-retry`, todo, (t) => this.req(t, model, changeUser(t.pack, t.plan, { edit: t.lastEdit, why: t.why }), CHANGE_SCHEMA, MAX.change, effort))) await this.accept(t, r, model);
  }

  async accept(t, r, model) {
    if (r.error) { t.status = 'failed'; t.why = `change: ${r.error.message}`; return false; }
    const a = r.data;
    t.model = r.model ?? model;
    t.provider = r.provider;
    if (a.outcome === 'needs-human') { t.status = 'needs-human'; t.why = a.explanation; this.memory?.remember(verdictKey(t, this.system), { status: 'needs-human', why: t.why, model: t.model }); return false; }
    t.lastEdit = a.edits.map((e) => `${e.file} ${e.startLine}-${e.endLine}:\n${e.replacement}`).join('\n').slice(0, 1500);
    const v = await validateChange(restore(a.edits), t.plan.sites, t.pack.windows, { family: t.family, conv: this.conv });
    if (!v.ok) { t.status = 'invalid'; t.why = `edit rejected before the build: ${v.why}`; return false; }
    // What the check cannot measure is handed over to be read, however sure the model is.
    const review = !t.findings.every(measured);
    Object.assign(t, { edits: v.edits, explanation: a.explanation, second: null, judged: null, altConfidence: a.altConfidence, review, status: review ? 'review' : 'planned' });
    this.look(t);
    return true;
  }

  // Contrast measures how readable a colour is, not whether it is the right one: until a second reader chose the same it is
  // handed over to be seen (belongs).
  look(t) {
    if (t.family !== 'contrast') return;
    t.now = newColour(t.edits, t.findings[0].evidence?.styles?.color, this.knownTokens());
    t.promise = t.now.now && parseColor(t.now.now);
    Object.assign(t, { review: true, status: 'review', second: null });
  }

  // The second reader, for what a model wrote about fields, the language and pictures: see fields.js and pictures.js.
  async fields(tasks) {
    const asks = [];
    for (const t of tasks.filter((x) => (['label', 'autocomplete', 'lang'].includes(x.family) || PICTURE.has(x.rule) || x.rule === MAIN) && x.source === 'agent' && x.edits && x.status === 'review' && !x.second)) {
      if (t.rule === MAIN) {
        const qs = t.pages.map((k) => partsRequest(k, this.ctx.page(k), answer)), none = qs.find((q) => typeof q === 'string');
        if (none) t.second = `no second reader was asked: ${none}`; else asks.push(...qs.map((q) => ({ id: t.id, task: t, q })));
        continue;
      }
      const pic = PICTURE.has(t.rule), wrote = pic ? written(t.edits, ['alt', 'aria-label', 'aria-hidden', 'title']) : written(t.edits);
      const qs = !wrote ? 'the edit does more than write one plain value' : !pic ? fieldRequests(wrote, t.live?.fields, t.id) : this.provider.pictures === false ? `${this.provider.name} is not sent pictures` : pictureRequests(wrote, t.live?.picture, answer);
      if (typeof qs === 'string') t.second = `no second reader was asked: ${qs}`;
      else { t.wrote = wrote; asks.push(...qs.map((q) => ({ id: t.id, task: t, q }))); }
    }
    const said = new Map(asks.map((a) => [a, null]));
    for (const [a, r] of await this.calls('second', asks, (a) => ({ model: this.models.triage, ...a.q.request }))) said.set(a, r.error ? { ok: false, none: r.error.message } : a.q.right(r.data));
    for (const [t, l] of Map.groupBy(asks, (a) => a.task)) {
      const no = l.map((a) => [a, said.get(a) ?? { ok: false, none: 'the spend cap was reached' }]).find(([, x]) => !x.ok);
      if (!no && t.rule === MAIN) Object.assign(t, { review: false, status: 'planned', main: l.map((a) => said.get(a).main), judged: 'a second AI, not told which part was written as the main one, picked the same from what the parts of the page say' });
      else if (!no) Object.assign(t, { review: false, status: 'planned', judged: !PICTURE.has(t.rule) ? 'a second AI, not told what was written, said the same from what is on the page' : l.length > 1 ? `a second AI found the picture by this text among ${l[1].q.of}` : 'a second AI, shown the page with and without the picture, missed nothing', explanation: `${t.explanation} ${l.length > 1 && PICTURE.has(t.rule) ? `One reader misses something on the page without the picture, and another, who got only the text, found the picture by it among ${l[1].q.of}.` : PICTURE.has(t.rule) ? 'A second reader, who saw the page with and without the picture, misses nothing.' : 'A second reader, who was asked from what is on the page and not told what was written, said the same.'}` });
      else t.second = no[1].none ? `no second reader answered: ${no[1].none}` : no[0].q.no(no[1]);
    }
  }

  // The second reader, for every colour somebody wrote: see colours.js.
  async belongs(tasks, serverUrl) {
    const asks = [], open = tasks.filter((t) => t.family === 'contrast' && t.edits && t.status === 'review' && !t.second);
    for (const t of open) {
      const options = t.promise ? choices(t.findings[0], this.ctx, t.promise) : [];
      if (!t.promise) t.second = 'the edit does not say plainly which colour it gives';
      else if (options.length < 2) t.second = 'there was no other colour to choose from';
      else if (this.provider.pictures === false) t.second = `no second reader looked at it: ${this.provider.name} is not sent pictures`;
      else asks.push({ id: t.id, task: t, options, list: belongsRequest({ task: t, options, now: t.promise }).list });
    }
    if (!asks.length) return;
    const browser = await chromium.launch(launchOptions());
    try { await drawChoices(asks, { browser, serverUrl, ...this.at }); } finally { await browser.close(); }
    for (const a of asks) if (!a.picture) a.task.second = `no second reader looked at it: ${a.none}`;
    const ready = asks.filter((a) => a.picture), qs = new Map(ready.map((a) => [a, belongsRequest({ ...a, now: a.task.promise })]));
    for (const a of ready) a.task.second = 'no second reader looked at it: the spend cap was reached';
    for (const [a, r] of await this.calls('belongs', ready, (a) => ({ model: this.models.triage, ...qs.get(a).request }))) {
      const t = a.task, got = r.error ? null : qs.get(a).right(r.data);
      if (got?.ok) Object.assign(t, { review: false, status: 'planned', second: null, judged: `a second AI, not told which one was written, chose the same colour among ${got.of}`, explanation: `${t.explanation} A second reader, who saw the place in ${got.of} colours and was not told which one was written, chose the same.` });
      else t.second = !got ? `no second reader looked at it: ${r.error.message}` : got.chose ? `a second reader, who saw the place in ${got.of} colours, chose ${got.chose}: ${got.why}` : `a second reader, who saw the place in ${got.of} colours, chose none: ${got.why}`;
    }
  }

  // Custom properties defined anywhere in the sources (name -> value), for plannedProblem.
  knownTokens() {
    if (this.known) return this.known;
    this.known = new Map();
    const { templates, styles } = this.ctx?.root ? listSources(this.ctx.root) : { templates: [], styles: [] };
    for (const f of [...styles, ...templates]) { let t; try { t = readFileSync(f, 'utf8'); } catch { continue; } for (const m of t.matchAll(/(--[\w-]+)\s*:\s*([^;}\n]+)/g)) if (!this.known.has(m[1])) this.known.set(m[1], m[2].trim()); }
    return this.known;
  }

  // Replace the deterministic results of task findings by agent/memory fixes.
  merge(fixes) {
    let id = Math.max(0, ...fixes.flatMap((f) => (f.mode === 'auto' ? f.edits.map((e) => e.id ?? 0) : [])));
    const taken = fixes.filter((f) => f.mode === 'auto').flatMap((f) => f.edits);
    const owner = new Map(taken.map((e) => [e, 'a rule-based fix']));
    // (Touching counts: an edit ending where another starts changes the same
    // word: "light" -> "muted-strong" and "-strong" inserted after "light" made
    // var(--text-muted-strong-strong), vue3 slot 71.)
    const overlap = (e) => taken.find((x) => x.rel === e.rel && e.start <= x.end && x.start <= e.end);
    // Two tasks on one element (button-name and autocomplete on the same
    // <input>) would each add attributes to the same tag: the later one waits.
    const elements = new Map();
    const out = new Map(fixes.map((f) => [f.fingerprint, f]));
    for (const t of this.tasks) {
      if (!['planned', 'review'].includes(t.status)) {
        for (const f of t.findings) { const d = out.get(f.fingerprint); out.set(f.fingerprint, { ...d, ...(d.drop && t.why && { advice: d.advice.replace('Nobody judged whether it does.', t.why) }), agent: { task: t.id, status: t.status ?? 'not-run', why: t.why ?? null } }); }
        continue;
      }
      const tokens = dropRepeatedTokens(t.edits, taken);
      if (tokens.conflict) {
        t.status = 'failed'; t.why = tokens.conflict;
        for (const f of t.findings) { const d = out.get(f.fingerprint); out.set(f.fingerprint, { ...d, agent: { task: t.id, status: 'failed', why: t.why } }); }
        continue;
      }
      // The fix keeps the first definition's edit with it, so they are proved and delivered together.
      const edits = tokens.edits;
      const el = `${t.m.rel}:${t.m.tag.start}`;
      const inTag = edits.some((e) => e.rel === t.m.rel && e.start >= t.m.tag.start && e.end <= t.m.tag.end);
      const hit = edits.map(overlap).find(Boolean);
      const planned = hit || (inTag && elements.has(el)) ? null : plannedProblem([...taken, ...edits], edits, { known: this.knownTokens(), links: t.family === 'contrast' ? t.live?.links : null });
      const why = hit ? `its edit overlaps ${owner.get(hit)}` : inTag && elements.has(el) ? `${elements.get(el)} changes the same element` : planned ? `planned set: ${planned}` : null;
      if (why) {
        t.status = 'failed'; t.why = `${why}; run again after applying that one`;
        for (const f of t.findings) { const d = out.get(f.fingerprint); out.set(f.fingerprint, { ...d, agent: { task: t.id, status: 'deferred', why: t.why } }); }
        continue;
      }
      if (inTag) elements.set(el, `the fix for ${t.id}`);
      for (const e of edits) { e.id = ++id; e.fixes = t.findings.map((f) => f.fingerprint); owner.set(e, `the fix for ${t.id}`); }
      taken.push(...edits);
      for (const f of t.findings) {
        const d = out.get(f.fingerprint);
        const change = edits.map((e) => e.text.trim() || '(removed)').join(' ; ').slice(0, 300);
        out.set(f.fingerprint, {
          // A review fix is measured like any other but delivered as a suggestion (fix/index.js).
          ...d, mode: 'auto', review: !!t.review, ...(t.promise && { promise: t.promise }), ...(t.main && { main: t.main }), source: t.source, task: t.id, edits: [...edits, ...tokens.uses], at: { rel: t.rel, line: t.line, col: t.m.col },
          change, basis: t.explanation, ...(t.judged && !t.review && { judged: t.judged }),
          advice: t.picked && t.review ? `${t.explanation} Look whether the name says what it does.` : t.second && t.family === 'contrast' ? `The text can be read with it: ${t.now.was} became ${t.now.now ?? 'a colour the edit does not say plainly'}. Whether it is the right colour is open: ${t.second}` : t.second ? `Written by ${t.model}: ${Object.entries(t.wrote ?? {}).map(([k, v]) => `${k}="${v}"`).join(', ') || 'see the edit'}. The finding is gone with it; whether it is right is open: ${t.second}` : t.review ? `Written by ${t.model}${t.altConfidence === 'low' ? ', which was not sure,' : ''} from the code around it${t.pack?.images?.length ? ' and a picture of it' : ''}. The finding is gone with it; whether it says what is true here, nobody checked.` : d.advice,
          detAdvice: d.advice,
        });
      }
    }
    return [...out.values()];
  }

  // After a failed proof: one retry, escalated, with what the measurement saw.
  async retry(failures, serverUrl) {
    const tasks = [];
    for (const [taskId, why] of failures) {
      const t = this.tasks.find((x) => x.id === taskId);
      // One retry per task in all: a task whose edit was already retried after validation is not retried again.
      // (Taking a name away is one edit: when it fails there is no other to try.)
      if (!t || t.source !== 'agent' || t.retried || t.det?.[0]?.drop) continue;
      t.retried = 'proof';
      t.firstFailure = why;
      t.prevEdits = t.edits;
      tasks.push(t);
    }
    if (!tasks.length) return [];
    this.log(`agent: retrying ${tasks.length} task(s) on ${this.models.escalate} with the measured failure`);
    const was = new Map(tasks.map((t) => [t, t.lastEdit]));
    await this.change(tasks, { model: this.models.escalate, effort: EFFORT.escalate, step: 'escalate', failure: (t) => ({ edit: was.get(t), why: t.firstFailure }) });
    await this.belongs(tasks, serverUrl);
    await this.fields(tasks);
    return tasks.filter((t) => ['planned', 'review'].includes(t.status) && t.edits !== t.prevEdits);
  }

  // After the final proof: learn templates from proven model fixes, score memory ones.
  learn(proven) {
    for (const t of this.tasks) {
      if (!t.edits || !['planned', 'review'].includes(t.status)) continue;
      const ok = t.findings.some((f) => proven.has(f.fingerprint));
      t.gone = ok;
      t.proven = ok && !t.review;
      if (t.source === 'memory') this.memory?.outcome(t.template, ok);
      else if (ok && this.memory && t.findings.every(measured) && !t.review) {
        const tpl = this.memory.learn(t, t.edits, { model: t.model, provider: t.provider, task: t.id, cost: this.ledger.byTask().get(t.id)?.cost ?? null });
        if (tpl) t.learned = tpl.id;
      }
    }
    this.memory?.save();
  }

  summary(statusOf) {
    const byTask = this.ledger.byTask();
    const tasks = this.tasks.map((t) => {
      const fixed = t.findings.filter((f) => statusOf(f.fingerprint) === 'proven').length;
      return {
        id: t.id, rule: t.rule, source: t.source ?? null, findings: t.findings.length, instances: t.instances,
        difficulty: t.plan?.difficulty ?? null, risk: t.plan?.risk ?? null, status: t.proven ? 'proven' : t.gone ? 'finding-gone' : t.status ?? 'not-run', why: t.proven ? null : t.why ?? null,
        model: t.model ?? null, retried: t.retried ?? null, firstFailure: t.firstFailure ?? null, review: !!t.review, altConfidence: t.altConfidence ?? null,
        template: t.template ?? t.learned ?? null, fixed, cost: byTask.get(t.id)?.cost ?? 0, tokens: byTask.get(t.id) ?? null,
        change: t.edits?.map((e) => `${e.rel}:${e.line}: ${e.text.trim().slice(0, 160)}`) ?? null, explanation: t.explanation ?? null,
      };
    });
    return { tasks, skipped: this.skipped, estimate: this.estimate ?? null, ledger: this.ledger.summary(), memory: this.memory ? { file: this.memory.file, templates: this.memory.templates.length, added: this.memory.added, hits: this.tasks.filter((t) => t.source === 'memory' && t.edits).length, verdicts: this.tasks.filter((t) => t.source === 'memory' && !t.edits).length } : null, conventions: { libraries: this.conv?.libraries, i18n: this.conv?.i18n?.name ?? null } };
  }
}

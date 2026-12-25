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
import { Taken, importsAt, told } from './taken.js';
import { groupTasks, probeTasks, contextPack, STYLE_FAMILIES, TEXT_FAMILIES } from './context.js';
import { systemPrompt, triageUser, changeUser, TRIAGE_SCHEMA, CHANGE_SCHEMA, MODELS } from './prompts.js';
import { readFileSync } from 'node:fs';
import { newColour, validateChange, blockProblemOf, plannedProblem, dropRepeatedTokens } from './validate.js';
import { listSources } from '../source.js';
import { measured, setAttr, visibleText } from '../fixers.js';
import { NAMELESS, kindOf } from '../press.js';
import { nameRequest, pickRequest } from './names.js';
import { answer, fieldRequests, written } from './fields.js';
import { partsRequest } from './parts.js';
import { PICTURE, pictureRequests } from './pictures.js';
import { linesOf, sharedEdits, sharedRequest } from './shared.js';
import { belongsRequest, choices, drawChoices, signRequest } from './colours.js';
import { misquoted, offList, oncemore, unshown } from './facts.js';
import { chromium } from 'playwright';
import { launchOptions } from '../../engine/browser.js';
import { luminance, parseColor, toHex } from '../color.js';
import { tokensOf, imageTokens } from './providers.js';
import { costOf, usd } from './pricing.js';
import { CapReached } from './ledger.js';
import { verdictKey } from './memory.js';

const MAX = { triage: 2000, change: 6000 };
const EFFORT = { triage: 'low', change: 'medium', escalate: 'high' };
// Expected output tokens (thinking included), for the pre-run estimate.
const EXPECT = { triage: 450, change: 900, escalate: 1600 };

/** One question for every place an edit writes to, each only once: the questions, or a text, why nobody can be asked about one of them. */
function everywhere(places, ask) {
  if (!places?.length) return 'the field could not be found again on the page';
  const out = new Map();
  for (const x of places) {
    const qs = ask(x.seen);
    if (typeof qs === 'string') return places.length > 1 ? `${qs} (${x.page})` : qs;
    for (const q of qs) out.set(`${q.request.system}\n${q.request.user}`, q);
  }
  return [...out.values()];
}

/** The lines around a task's element, as its context pack shows them. */
const sourceOf = (t) => { const w = t.pack.windows[0]; return t.m.text.split('\n').slice(w.from - 1, w.to).map((l, i) => `${w.from + i === t.line ? '>' : ' '} ${w.from + i}| ${l}`).join('\n'); };

const MAIN = 'axe/landmark-one-main', FIELD = new Set(['label', 'autocomplete', 'lang']);
/** A new name of colours decided together has a value for every theme, so it is defined more than once on purpose: only somebody else's definition is in its way. */
const sameName = (edits, taken) => {
  const names = (l) => l.flatMap((e) => [...e.text.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1])), theirs = new Set(names(taken)), clash = names(edits).find((n) => theirs.has(n));
  return clash ? { conflict: `it defines ${clash}, and so does another fix` } : { edits, uses: [] };
};
/** A fall of our own code, told as what it is. */
const fault = (e) => `the fixer itself failed here: ${String(e?.message ?? e).split('\n')[0]}`;
/** The tasks behind one question: of a task, of a page's controls or all lines with a colour, of what was written. */
const behind = (it) => (it.task ? [it.task] : it.todo ?? it.names?.map((n) => n.t) ?? [it]);

/** An answer that was taken back keeps its place in the report: what it was, and what refused it. */
const refused = (t, why) => { (t.tried ??= []).push({ edit: t.lastEdit ?? '', why }); };

export class Agent {
  constructor({ provider, ledger, memory, models = MODELS, batch = false, estimateOnly = false, log = () => {} }) {
    Object.assign(this, { provider, ledger, memory, models, batch, estimateOnly, log });
    this.tasks = []; this.skipped = [];
  }

  // Our own code fell over a task. The others go on; what this one had written stays, for a person to read.
  fell(t, e) {
    this.log(`agent: ${t.id}: ${fault(e)}`);
    Object.assign(t, t.edits && ['planned', 'review'].includes(t.status) ? { status: 'review', review: true, judged: null, kept: null, second: fault(e) } : { status: 'failed', why: fault(e) });
  }
  /** what(), and when it falls over: said of these tasks (a list, or a function that gives it then), and nobody else's is lost. */
  async guard(tasks, what) {
    try { return await what(); } catch (e) { for (const t of typeof tasks === 'function' ? tasks() : tasks) this.fell(t, e); return null; }
  }

  // Before the proof. Returns the fix list with agent and memory fixes in
  // place of the deterministic suggestions they replace.
  async propose(given) {
    try { return await this.work(given); } catch (e) {
      if (this.estimateOnly) throw e;
      this.failed = fault(e);
      for (const t of this.tasks) if (!t.status) this.fell(t, e);
      return this.merge(given.fixes);
    }
  }

  async work({ report, ctx, fixes, serverUrl, reportDir, states = null, pages = new Map() }) {
    this.ctx = ctx;
    this.at = { viewport: report.run.viewport, states };
    this.taken = await Taken.of(ctx.root);
    this.conv = await conventions(ctx.root, ctx, this.taken);
    this.system = systemPrompt(this.conv);
    const { tasks, skipped } = groupTasks(report, fixes, ctx);
    this.tasks = tasks;
    this.skipped = skipped;
    this.log(`agent: ${tasks.length} tasks (source line x rule) for ${tasks.reduce((n, t) => n + t.findings.length, 0)} findings, ${tasks.reduce((n, t) => n + t.instances, 0)} instances; ${skipped.length} findings not eligible`);
    for (const [why, k] of Object.entries(Object.groupBy(skipped, (x) => x.why.replace(/:.*$/, '')))) this.log(`  not eligible: ${k.length} x ${why}`);

    for (const t of tasks) await this.guard([t], () => {
      const hit = t.findings.every(measured) && this.memory?.match(t, ctx, (edits) => !edits.some(blockProblemOf));
      if (hit) Object.assign(t, { source: 'memory', template: hit.template.id, edits: hit.edits, explanation: `fix memory template ${hit.template.id} (proven ${hit.template.proven}x, from ${hit.template.origin?.model ?? 'a model'} on ${hit.template.created})`, status: 'planned' }) && this.look(t);
    });
    for (const t of tasks) {
      const v = !t.source && !t.status && this.memory?.verdict(verdictKey(t, this.system));
      if (v) Object.assign(t, { source: 'memory', status: v.status, why: `${v.why} (judged by ${v.model} on ${v.date}; unchanged since)` });
    }
    // A task on an element that a memory fix already changes would only be deferred after its call: defer it now.
    const memEl = new Map(tasks.filter((t) => t.edits).map((t) => [`${t.m.rel}:${t.m.tag.start}`, t.id]));
    for (const t of tasks) {
      const other = !t.source && !t.status && memEl.get(`${t.m.rel}:${t.m.tag.start}`);
      if (other) Object.assign(t, { source: 'agent', status: 'failed', why: `the fix for ${other} changes the same element; run again after applying that one` });
    }
    const fresh = tasks.filter((t) => !t.source && !t.status);
    this.log(`agent: ${tasks.filter((t) => t.edits).length} fixed from fix memory and ${tasks.filter((t) => t.source === 'memory' && !t.edits).length} remembered as needs-human (no model call), ${fresh.length} need the model`);
    if (fresh.length) {
      await probeTasks(fresh, serverUrl, report.run.viewport, reportDir, states);
      // (Never told of a picture it does not get.)
      if (this.provider.pictures === false) for (const t of fresh) if (t.live) { t.live.image = null; t.live.picture = null; }
      for (const t of fresh) await this.guard([t], () => { t.source = 'agent'; t.pack = contextPack(t, ctx, this.conv); });
      for (const t of fresh) await this.guard([t], () => this.namesOf(t));
      let able = fresh.filter((t) => t.pack);
      this.estimate = this.estimateCost(able, linesOf(able, ctx));
      this.log(`agent: estimate ${usd(this.estimate.cost)} (${this.estimate.tokensPerTask} input tokens per task on average, prefix ${this.estimate.prefixTokens} cached)`);
      if (this.estimateOnly) return fixes;
      // Names come from what the controls were seen to do. (Where texts go through a translation the edit is more than one attribute: written like any other, and to be read.)
      const signs = fresh.filter((t) => t.sign && t.pack);
      await this.guard(() => signs.filter((t) => !t.status && !t.tells), () => this.signs(signs));
      able = able.filter((t) => !t.status);
      const seen = this.conv.i18n ? [] : able.filter((t) => NAMELESS.has(t.rule) && this.places(t).some((x) => x.effect?.length && pages.has(x.page))), shown = able.filter((t) => t.det[0].drop), rest = able.filter((t) => !seen.includes(t) && !shown.includes(t)), lines = linesOf(rest, ctx);
      const open = (l) => () => l.filter((t) => !t.edits && t.status !== 'failed');
      await this.guard(open(seen), () => this.names(seen, pages));
      await this.guard(open(shown), () => this.shown(shown, pages));
      await this.guard(open(lines.flatMap((l) => l.tasks)), () => this.together(lines));
      const alone = rest.filter((t) => !t.together);
      await this.guard(open(alone), () => this.triage(alone));
      const todo = alone.filter((t) => t.plan && t.plan.difficulty !== 'needs-human' && t.status !== 'failed');
      await this.guard(open(todo), () => this.change(todo));
    }
    await this.readAgain(tasks, serverUrl);
    return this.merge(fixes);
  }

  // The second readers, for everything a model wrote that the scan cannot measure.
  async readAgain(tasks, serverUrl) {
    await this.guard(() => tasks.filter((t) => this.coloured(t)), () => this.belongs(tasks, serverUrl));
    await this.guard(() => tasks.filter((t) => this.worded(t)), () => this.fields(tasks));
  }
  coloured(t) { return t.family === 'contrast' && t.edits && t.status === 'review' && !t.second; }
  worded(t) { return (FIELD.has(t.family) || PICTURE.has(t.rule) || t.rule === MAIN) && t.source === 'agent' && t.edits && t.status === 'review' && !t.second; }

  /** Every place the elements of a task stand at, and what the control was seen to do there: [{ page, effect, why }]. */
  places(t) { return t.findings.flatMap((f) => { const d = this.ctx.pressed(f); return !d ? [{ page: f.occurrences?.[0]?.page ?? 'a page', effect: null, why: 'it was not pressed' }] : d.places ?? [d]; }); }

  estimateCost(tasks, lines = []) {
    const shared = new Set(lines.flatMap((l) => l.tasks));
    const prefix = tokensOf(this.system);
    const per = tasks.map((t) => tokensOf(t.pack.text) + t.pack.images.reduce((n, im) => n + imageTokens(im), 0));
    const cost = (model, inTok, out, first) => costOf(model, { input: inTok, cacheWrite: first ? prefix : 0, cacheRead: first ? 0 : prefix, output: out }, { batch: this.batch });
    let total = 0;
    // (All colours that have a name are one question.)
    if (lines.length) { const q = sharedRequest(lines, this.ctx).request; total += costOf(this.models.change, { input: tokensOf(q.system) + tokensOf(q.user), cacheWrite: 0, cacheRead: 0, output: EXPECT.change }, { batch: this.batch }); }
    per.forEach((n, i) => {
      if (!shared.has(tasks[i])) {
        total += cost(this.models.triage, n + 120, EXPECT.triage, i === 0);
        total += cost(this.models.change, n + 250, EXPECT.change, i === 0);
      }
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
      let req;
      try { req = toReq(it); } catch (e) { it.fault = fault(e); for (const t of behind(it)) this.fell(t, e); continue; }
      const worst = costOf(req.model, { input: tokensOf(req.system) + tokensOf(req.user) + (req.images ?? []).reduce((n, im) => n + imageTokens(im), 0), output: req.maxTokens }) ?? 0;
      try { this.ledger.reserve(reserved + worst); } catch (e) {
        if (!(e instanceof CapReached)) throw e;
        it.status = 'failed'; it.why = e.message; continue;
      }
      reserved += worst;
      reqs.push(req); fit.push(it);
    }
    if (!reqs.length) return [];
    const res = await this.provider.callMany(reqs, { batch: this.batch }).catch((e) => reqs.map(() => ({ error: e })));
    return res.map((r, i) => {
      if (!r.error) try { this.ledger.record({ task: fit[i].id, step, result: r }); } catch (e) { return [fit[i], { error: new Error(fault(e)) }]; }
      return [fit[i], r];
    });
  }

  /**
   * calls(), with every answer held against what the program knows. wrong(item, answer): what of it is not so, or null. Such an answer goes back
   * once with that shown; r.wrong is what is still not so (then somebody has to look), r.again that it was asked a second time.
   */
  async asked(step, items, toReq, wrong) {
    const first = await this.calls(step, items, (x) => toReq(x)), odd = new Map(first.flatMap(([x, r]) => { const no = r.error ? null : wrong(x, r.data); return no ? [[x, { r, no }]] : []; }));
    if (!odd.size) return first;
    const second = new Map(await this.calls(`${step} again`, [...odd.keys()], (x) => { const q = toReq(x, true), { r, no } = odd.get(x); return { ...q, user: `${q.user}${oncemore(r.data, no)}` }; }));
    return first.map(([x, r]) => {
      if (!odd.has(x)) return [x, r];
      const s = second.get(x);
      return [x, s && !s.error ? { ...s, again: true, wrong: wrong(x, s.data) } : { ...r, wrong: `${odd.get(x).no}; asked once more, there was no answer${s ? ` (${s.error.message})` : ''}` }];
    });
  }

  req(t, model, user, schema, maxTokens, effort) {
    return { model, system: this.system, user, images: t.pack.images, schema, maxTokens, effort };
  }

  // A name for each control from what it does, then the test: somebody who gets the names only finds what each control does
  // among all that the controls of the page do. A name that fails goes back once, with what it was taken for.
  // What is written goes to every place the line draws. Where the control did something else at one of them, or was not seen there,
  // no test can say that the name is right for all: it is handed over, with what was seen at each.
  async names(tasks, pages) {
    for (const t of tasks) {
      const all = this.places(t), did = all.find((x) => x.effect?.length && pages.has(x.page)), kind = kindOf(did.effect);
      Object.assign(t, { did, at: all, odd: all.filter((x) => !x.effect || kindOf(x.effect) !== kind), status: 'needs-human', why: 'no name: what was seen of it does not say what it does' });
    }
    const groups = [...Map.groupBy(tasks, (t) => t.did.page)].map(([route, all]) => ({ id: `names of ${route}`, page: pages.get(route), todo: all }));
    for (let round = 0; round < 2; round++) {
      const open = groups.filter((g) => g.todo.length);
      if (!open.length) return;
      for (const g of open) for (const t of g.todo) t.name = null;
      const answers = await this.calls(round ? 'name again' : 'name', open, (g) => ({ model: this.models.change, ...nameRequest({ page: g.page, others: g.page.names, failed: round ? g.todo.map((t) => t.picked) : null,
        controls: g.todo.map((t) => ({ effect: t.did.effect, elsewhere: [...new Map(t.odd.filter((x) => x.effect).map((x) => [kindOf(x.effect), x])).values()], tag: t.findings[0].tag, picture: t.pack.images[0], source: sourceOf(t), line: t.line })) }) }));
      for (const [g, r] of answers) for (const [i, t] of g.todo.entries()) { const a = r.data?.names?.find((x) => x.control === i + 1); t.name = r.error || !a?.name?.trim() ? null : a.name.trim(); if (r.error) t.why = `name: ${r.error.message}`; else Object.assign(t, { model: r.model, provider: r.provider }); }
      if (!round) for (const g of open) if (g.why) for (const t of g.todo) t.why = g.why; // (the spend cap)
      for (const g of open) g.todo = g.todo.filter((t) => t.name && (t.edit = setAttr(t.m, 'aria-label', t.name.replace(/["{}<>]/g, ''))));
      const fresh = open.flatMap((g) => g.todo);
      for (const t of fresh.filter((x) => x.odd.length)) this.named(t, null);
      const names = fresh.filter((t) => !t.odd.length).flatMap((t) => { t.got = []; return [...new Map(t.at.filter((x) => pages.has(x.page)).map((x) => [`${x.page} ${x.effect.join()}`, x])).values()].map((x) => { const n = { t, page: x.page, name: t.name, effect: x.effect, none: 'the spend cap was reached' }; t.got.push(n); return n; }); });
      const asks = [...Map.groupBy(names, (n) => n.page)].map(([route, l]) => ({ id: `names of ${route}`, names: l, q: pickRequest({ page: pages.get(route), all: pages.get(route).all, names: l }) }));
      for (const [g, r] of await this.calls('pick', asks, (g) => ({ model: this.models.triage, ...g.q.request }))) for (const [i, x] of (r.error ? g.names.map(() => ({ none: r.error.message })) : g.q.right(r.data)).entries()) Object.assign(g.names[i], { none: null, ...x });
      for (const g of asks) if (g.fault) for (const n of g.names) n.none = g.fault;
      for (const t of fresh) if (!t.odd.length) this.named(t, pages, round);
      // (Only a name that was taken for something else is worth another one.)
      for (const g of groups) g.todo = g.todo.filter((t) => !t.odd.length && t.got.some((x) => !x.ok) && !t.got.some((x) => x.none));
    }
  }

  // A name that was written, with what is known of it.
  named(t, pages, round = 0) {
    const both = `aria-label="${t.name}": pressed twice in a copy of the app, both times it ${t.did.effect.join('; ')}.`, set = (x) => Object.assign(t, { edits: [{ ...t.edit, line: t.line }], why: null, picked: { name: t.name }, ...x });
    if (t.odd.length) {
      const say = (x) => `${x.page}: ${x.effect ? x.effect.join('; ') || 'nothing was seen to happen' : x.why}`, l = [...new Set(t.odd.map(say))];
      return set({ status: 'review', review: true, judged: null, explanation: `${both} The same line draws it at ${t.at.length} places, and at ${t.odd.length} of them that is not so, or not known: ${l.slice(0, 3).join(' | ')}${l.length > 3 ? ` | and ${l.length - 3} more` : ''}. So nobody could test whether one name is right for all.` });
    }
    const no = t.got.find((x) => !x.ok), of = Math.min(...t.got.map((x) => x.of ?? 0)), said = `${both}${t.at.length > 1 ? ` It did the same at each of its ${t.at.length} places.` : ''}`, on = new Set(t.got.map((x) => x.page)), blind = [...on].reduce((n, k) => n + (pages.get(k).unseen ?? 0), 0);
    if (no) return set({ status: 'review', review: true, judged: null, picked: { name: t.name, instead: no.instead }, explanation: `${said} A reader who got only the name ${no.none ? `was not asked${on.size > 1 ? ` on ${no.page}` : ''} (${no.none})` : no.of < 2 ? 'had nothing to take it for instead: it is the only control of the page that was seen to do something' : no.instead ? `expected something else: ${no.instead}` : 'did not find that among what the controls of this page do'}.` });
    // (The second name is a second try at the same test.)
    return set({ status: 'planned', review: false, judged: `a second AI, given only the name, found what the control does among ${of} things${round ? ', with the second name that was tried' : ''}${blind ? `; what ${blind} other control${blind === 1 ? '' : 's'} there do was not seen` : ''}`, explanation: `${said} A reader who got only the name found that among ${of} things the controls of this page do${on.size > 1 ? `, on each of the ${on.size} pages where it was asked` : ''}.` });
  }

  // A name that is not what the control shows: does what it shows say enough by itself? The same test, with nothing written:
  // when a reader finds what every one of these controls does from its text alone, the other name can go. Asked once: whoever hears
  // only the name is not told either that it is something else.
  async shown(tasks, pages) {
    const asks = new Map();
    for (const t of tasks) {
      Object.assign(t, { model: null, status: 'needs-human', why: 'Whether the text alone says enough was not tested: what it does was not seen at every place it stands.', items: [] });
      const known = t.findings.every((f) => {
        const name = visibleText(f.evidence?.excerpt).slice(0, 200), all = this.places({ findings: [f] }), here = all.filter((x) => x.effect?.length && pages.has(x.page)), kinds = new Set(here.map((x) => kindOf(x.effect)));
        t.items.push(...here.map((x) => ({ t, name, page: x.page, effect: x.effect })));
        // (A place on a page whose other controls were not pressed: it does what it does where the test is made.)
        return name && here.length && all.every((x) => x.effect?.length && kinds.has(kindOf(x.effect)));
      });
      if (known) for (const x of t.items) asks.set(x.page, [...asks.get(x.page) ?? [], x]);
    }
    const open = [...asks].map(([route, names]) => ({ id: `texts of ${route}`, names, q: pickRequest({ page: pages.get(route), names, all: pages.get(route).all, seed: 'shown' }) }));
    for (const [g, r] of await this.calls('pick', open, (g) => ({ model: this.models.triage, ...g.q.request }))) {
      if (r.error) continue;
      for (const [i, p] of g.q.right(r.data).entries()) (g.names[i].t.found ??= []).push({ ...p, name: g.names[i].name });
    }
    for (const t of tasks) {
      if (t.status === 'failed') continue;
      if (t.found?.length !== t.items.length) { if (t.found) t.why = 'Whether the text alone says enough was not tested on every page.'; continue; }
      const no = t.found.find((x) => !x.ok);
      if (no) t.why = `A reader who got only the text "${no.name.slice(0, 60)}" ${no.of < 2 ? 'had nothing to take it for instead' : no.instead ? `expected something else: ${no.instead}` : 'could not say what it does'}.`;
      else Object.assign(t, { edits: [t.det[0].drop], status: 'planned', why: null, judged: `a second AI, given only the text shown, found what each control does`, explanation: `Without it the name is what the control shows. A reader who got only that found what each of the ${t.items.length} does, among what the controls of the page were seen to do. Places on pages that were not visited were not tested.` });
    }
  }

  // A sign that is hard to see: does it tell something? "no" is no fault, "yes" is one, and goes the way of every other colour.
  async signs(tasks) {
    const asks = tasks.filter((t) => t.live?.image && this.provider.pictures !== false);
    for (const t of tasks) if (!asks.includes(t)) Object.assign(t, { status: 'needs-human', why: `Whether the sign tells something nobody was asked: ${t.live?.image ? `${this.provider.name} is not sent pictures` : 'there is no picture of the place'}.` });
    for (const [t, r] of await this.asked('sign', asks, (t) => ({ model: this.models.triage, ...signRequest(t) }), () => null)) await this.guard([t], () => {
      if (r.error) Object.assign(t, { status: 'failed', why: `sign: ${r.error.message}` });
      else if (r.data.tells === 'no') Object.assign(t, { status: 'no-fault', why: `A reader who saw the place says that nothing is missed without the sign: ${r.data.why}`, model: r.model, provider: r.provider });
      else if (r.data.tells === 'yes') { t.tells = r.data.why; t.pack.text += `\nA reader who saw the place says what is missed by those who cannot see it: ${r.data.why}`; }
      else Object.assign(t, { status: 'needs-human', why: `A reader who saw the place could not say whether the sign tells something: ${r.data.why}` });
    });
  }

  // Colours that have a name: one question for all lines that take one (shared.js). What the answer sets apart goes the way of any other finding.
  async together(lines) {
    if (!lines.length) return;
    const ask = sharedRequest(lines, this.ctx), all = { id: 'colours with a name', todo: lines.flatMap((l) => l.tasks) };
    // (A step between colours that would be gone goes back once, with that said. Whoever says the same again has decided it, and it is told with the repair.)
    let once = true;
    const say = (d) => { const first = once; once = false; return ask.right(d).why ?? (first && ask.lost(d) ? `with these new values ${ask.lost(d)}. Name them under "steps" to keep them apart, or give the same answer again when nobody would miss it` : null); }, [[, r] = []] = await this.asked('colours', [all], (_, again) => ({ model: again ? this.models.escalate : this.models.change, ...ask.request }), (_, d) => say(d));
    const got = !r ? { why: all.why ?? all.fault } : r.error ? { why: r.error.message } : r.wrong ? { why: r.wrong } : { ...ask.right(r.data), lost: ask.lost(r.data), model: r.model ?? this.models.change, provider: r.provider };
    const edits = got.why ? null : sharedEdits(got);
    for (const l of lines) for (const t of l.tasks) {
      const x = got.of?.get(l);
      if (x?.apart) { t.pack.text += `\nWhat was decided about it together with the other colours that have a name: it needs something of its own. ${x.apart}`; continue; }
      t.together = true;
      if (!x) { Object.assign(t, { status: 'failed', why: `colours: ${got.why}` }); continue; }
      const c = x.values.get(l.places.find((p) => p.f === t.findings[0]));
      // (Should it fail when it is measured, it goes back once like any other edit: the lines that were shown may change then.)
      t.plan = { difficulty: 'easy', risk: 'medium', reason: x.why, sites: t.pack.windows.filter((w) => !w.texts && !w.names).map((w) => ({ file: w.rel, startLine: w.from, endLine: w.to, change: 'the colour, and its name' })) };
      // (Which colour belongs to a text is a question where it takes another one. A text that keeps its own, darker or lighter by just what can be
      // read, is where its author put it: one name for lines that had one name. Whether everything else that takes the name can be read is looked up in the build.)
      const stays = x.name === l.name || (x.how === 'new name' && lines.every((o) => got.of.get(o)?.name !== x.name || o.name === l.name));
      t.lastEdit = edits.get(l).map((e) => `${e.rel} line ${e.line}: ${e.text.trim()}`).join('\n');
      Object.assign(t, { edits: edits.get(l), model: got.model, provider: got.provider, status: stays ? 'planned' : 'review', review: !stays, second: null, judged: null, kept: stays ? `it keeps the colour its author gave it, \`${l.name}\`, only as much ${luminance(c) < luminance(parseColor(t.findings[0].evidence.styles.color)) ? 'darker' : 'lighter'} as it takes to be read` : null, promise: c, promises: new Map(l.places.map((p) => [p.f.fingerprint, x.values.get(p)])), now: { was: t.findings[0].evidence.styles.color, now: toHex(c), plain: false, renewed: [] },
        explanation: `${x.why} \`${x.name}\` ${x.how === 'as it is' ? `is a colour of the project, ${toHex(c)} here` : `${x.how === 'new name' ? 'is new' : 'gets a new value'}: ${toHex(c)}, the nearest to the old colour that can be read at every place that takes it${x.besides?.length ? `. What else takes it changes too: ${x.besides.join(', ')}` : ''}${x.along ? `. It keeps its step to ${x.along.map((n) => `\`${n}\` (now ${got.gives.get(n)?.map((y) => y.value).join(' or ')})`).join(', ')}` : ''}`}.${got.lost ? ` Asked twice, the reader let this go: ${got.lost}.` : ''}` });
    }
  }

  async triage(tasks) {
    for (const [t, r] of await this.asked('triage', tasks, (t) => this.req(t, this.models.triage, triageUser(t.pack), TRIAGE_SCHEMA, MAX.triage, EFFORT.triage), (t, d) => unshown(d, t.pack.windows))) await this.guard([t], () => {
      if (r.wrong) { t.status = 'needs-human'; t.why = `the plan for it contradicts what is known: ${r.wrong}`; return; }
      if (r.error) { t.status = 'failed'; t.why = `triage: ${r.error.message}`; return; }
      t.plan = r.data;
      t.plan.sites ??= [];
      // New text in an i18n repo may need a key in every language: where the texts stand is always in the plan.
      for (const w of t.pack.windows) if (w.texts && !t.plan.sites.some((s) => s.file === w.rel && s.startLine <= w.from && s.endLine >= w.to)) t.plan.sites.push({ file: w.rel, startLine: w.from, endLine: w.to, change: 'a key for new text, if needed' });
      this.lack(t, (t.plan.needs ?? []).map((n) => /[\w$]+/.exec(n)?.[0]).filter(Boolean));
      this.allow(t);
      if (t.plan.difficulty === 'needs-human') { t.status = 'needs-human'; t.why = t.plan.reason; this.memory?.remember(verdictKey(t, this.system), { status: 'needs-human', why: t.why, model: r.model }); }
      else if (!t.plan.sites.length) { t.status = 'failed'; t.why = 'the plan names no lines'; }
    });
  }

  // Where the file of a task takes its names from is shown and in every plan: an edit that uses one the file does not have yet
  // (the function texts go through, a component) needs its import too, and how the project has it stands beside it (taken.js).
  async namesOf(t) {
    if (!t.pack || STYLE_FAMILIES.has(t.family) || !this.taken.code(t.rel)) return;
    const at = await importsAt(t.rel, t.m.text), [w] = t.pack.windows;
    if (!at) return;
    t.pack.windows.push({ rel: t.rel, file: w.file, from: at.from, to: at.to, names: true });
    if (at.from < w.from || at.to > w.to) t.pack.text += `\n\n--- ${t.rel} lines ${at.from}-${at.to} (${at.none ? 'this file takes no name from another one yet; an import would stand here' : 'where this file takes its names from'}; you may add an import: these lines are in every plan already) ---\n${t.m.text.split('\n').slice(at.from - 1, at.to).map((l, i) => `${String(at.from + i).padStart(4)}| ${l}`).join('\n')}`;
    if (TEXT_FAMILIES.has(t.family) && this.conv.i18n?.name) this.lack(t, [this.conv.i18n.name]);
  }
  /** Names a change would use and the place does not have: how the rest of the project has them, and where that is said here. */
  lack(t, names) {
    for (const n of new Set(names)) {
      if (t.takes?.has(n) || !this.taken.code(t.rel) || this.taken.has(t.rel, t.line, n)) continue;
      const how = this.taken.how(n, t.rel), head = how.ways.some((w) => w.bound) && this.taken.head(t.rel, t.line);
      (t.takes ??= new Map()).set(n, how.ways.flatMap((w) => [...w.needs, w.line]));
      t.pack.text += `\nThis place does not have \`${n}\` yet. ${told(n, how)}${how.ways.length && !how.without ? ' An edit that uses it has to add that here too.' : ''}`;
      if (!head || t.pack.windows.some((w) => w.names && w.from === head.from)) continue;
      t.pack.windows.push({ rel: t.rel, file: t.pack.windows[0].file, ...head, names: true });
      if (head.from < t.pack.windows[0].from) t.pack.text += `\n\n--- ${t.rel} lines ${head.from}-${head.to} (where the function this place is in begins; you may add there what gives it a name: these lines are in every plan already) ---\n${t.m.text.split('\n').slice(head.from - 1, head.to).map((l, i) => `${String(head.from + i).padStart(4)}| ${l}`).join('\n')}`;
    }
  }
  allow(t) { for (const w of t.pack.windows) if (w.names && !t.plan.sites.some((s) => s.file === w.rel && s.startLine <= w.from && s.endLine >= w.to)) t.plan.sites.push({ file: w.rel, startLine: w.from, endLine: w.to, change: 'what gives this file a name the edit uses, if it does not have it yet' }); }

  // Change, validate; an edit that fails validation gets its one retry here
  // (same model, the reason fed back).
  async change(tasks, { model = this.models.change, effort = EFFORT.change, failure = null, step = 'change' } = {}) {
    const todo = [];
    for (const [t, r] of await this.calls(step, tasks, (t) => this.req(t, model, changeUser(t.pack, t.plan, failure?.(t)), CHANGE_SCHEMA, MAX.change, effort))) {
      const ok = await this.guard([t], () => this.accept(t, r, model));
      if (!ok && !t.retried && t.status === 'invalid') todo.push(t);
    }
    if (!todo.length) return;
    for (const t of todo) { t.retried = 'validation'; refused(t, t.why); }
    for (const [t, r] of await this.calls(`${step}-retry`, todo, (t) => this.req(t, model, changeUser(t.pack, t.plan, { edit: t.lastEdit, why: t.why }), CHANGE_SCHEMA, MAX.change, effort))) await this.guard([t], () => this.accept(t, r, model));
  }

  async accept(t, r, model) {
    if (r.error) { t.status = 'failed'; t.why = `change: ${r.error.message}`; return false; }
    const a = r.data;
    t.model = r.model ?? model;
    t.provider = r.provider;
    if (a.outcome === 'needs-human') { t.status = 'needs-human'; t.why = a.explanation; this.memory?.remember(verdictKey(t, this.system), { status: 'needs-human', why: t.why, model: t.model }); return false; }
    t.lastEdit = a.edits.map((e) => `${e.file} ${e.startLine}-${e.endLine}:\n${e.replacement}`).join('\n').slice(0, 1500);
    const v = await validateChange(restore(a.edits), t.plan.sites, t.pack.windows, { family: t.family, conv: this.conv, takes: [...t.takes?.values() ?? []].flat() });
    if (!v.ok) { t.status = 'invalid'; t.why = `edit rejected before the build: ${v.why}`; return false; }
    // A name the file has from nowhere is seen before anything is built, where the rest of the project says where it is from.
    for (const rel of new Set(v.edits.map((e) => e.rel))) {
      const its = v.edits.filter((e) => e.rel === rel), was = readFileSync(its[0].file, 'utf8'), now = its.reduce((s, e) => s.slice(0, e.start) + e.text + s.slice(e.end), was), [no] = await this.taken.missing(rel, was, now);
      if (!no) continue;
      if (rel === t.rel) { this.lack(t, [no.name]); this.allow(t); }
      t.status = 'invalid'; t.why = `edit rejected before the build: \`${no.name}\` is used on line ${no.line} of ${rel}, and nothing there gives it. ${told(no.name, no)}`;
      return false;
    }
    // A name that has no value at this element is seen before anything is built: which ones hold here, the page said (places.js).
    const holds = t.family === 'contrast' && this.ctx.colour?.(t.findings[0])?.here, strange = holds && v.edits.flatMap((e) => [...e.newLines.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]).filter((n) => !e.oldLines.includes(n))).find((n) => !(n in holds) && !v.edits.some((e) => new RegExp(`${n}\\s*:`).test(e.newLines)));
    if (strange) { const at = this.ctx.tokens().get(strange); t.status = 'invalid'; t.why = `edit rejected before the build: \`${strange}\` is no colour at this element: ${at ? `it gets its value in ${[...new Set(at.map((x) => x.rel))].join(', ')}, and that does not hold here` : 'no style of the project gives it one'}. The names that hold here: ${Object.entries(holds).map(([n, x]) => `${n} (${x})`).join(', ') || 'none'}`; return false; }
    // What the check cannot measure is handed over to be read, however sure the model is.
    // (Whether the keyboard gets there is walked again after the repair: index.js of the fixer.)
    const review = t.family !== 'reach' && !t.findings.every(measured);
    Object.assign(t, { edits: v.edits, together: false, promises: null, explanation: a.explanation, second: null, judged: null, kept: null, altConfidence: a.altConfidence, review, status: review ? 'review' : 'planned' });
    this.look(t);
    return true;
  }

  // Contrast measures how readable a colour is, not whether it is the right one: until a second reader chose the same it is
  // handed over to be seen (belongs).
  look(t) {
    if (t.family !== 'contrast') return;
    t.now = newColour(t.edits, t.findings[0].evidence?.styles?.color, this.knownTokens());
    t.promise = t.now.now && parseColor(t.now.now);
    // What the project does at this place, and what an edit changes elsewhere, are facts. Whether to leave them is somebody's decision: no
    // reader is asked, and the project's own colours that can be read here stand beside it.
    const f = t.findings[0], names = Object.keys(this.ctx.colour?.(f)?.tokens ?? {}), can = t.promise ? choices(f, this.ctx, t.promise).flatMap((o) => o.names.map((n) => `\`${n.name}\` (${toHex(o.color)})`)) : [];
    const other = t.now.renewed.length ? `it gives ${t.now.renewed.map((n) => `\`${n}\` a new value, which changes every place that uses it (${this.ctx.where(n).join(', ') || 'none found'})`).join(', and ')}`
      : t.now.plain && names.length ? `this place takes its colour by a name (${names.map((n) => `\`${n}\``).join(', ')}), and the edit writes a plain one` : null;
    Object.assign(t, { review: true, status: 'review', second: other && `${other}. ${can.length ? `The project's own colours that can be read here: ${can.join(', ')}` : 'The project has no other named colour that can be read here'}` });
  }

  // The second reader, for what a model wrote about fields, the language and pictures: see fields.js and pictures.js.
  async fields(tasks) {
    const asks = [];
    for (const t of tasks.filter((x) => this.worded(x))) await this.guard([t], () => {
      if (t.rule === MAIN) {
        const qs = t.pages.map((k) => partsRequest(k, this.ctx.page(k), answer)), none = qs.find((q) => typeof q === 'string');
        if (none) t.second = `no second reader was asked: ${none}`; else asks.push(...qs.map((q) => ({ id: t.id, task: t, q })));
        return;
      }
      const pic = PICTURE.has(t.rule), wrote = pic ? written(t.edits, ['alt', 'aria-label', 'aria-hidden', 'title']) : written(t.edits);
      const qs = !wrote ? 'the edit does more than write one plain value' : !pic ? everywhere(t.live?.places, (seen) => fieldRequests(wrote, seen, t.id)) : this.provider.pictures === false ? `${this.provider.name} is not sent pictures` : pictureRequests(wrote, t.live?.picture, answer);
      if (typeof qs === 'string') t.second = `no second reader was asked: ${qs}`;
      else { t.wrote = wrote; asks.push(...qs.map((q) => ({ id: t.id, task: t, q }))); }
    });
    const said = new Map(asks.map((a) => [a, null]));
    for (const [a, r] of await this.asked('second', asks, (a) => ({ model: this.models.triage, ...a.q.request }), (a, d) => a.q.wrong?.(d) ?? misquoted(a.q.request, d.why, JSON.stringify({ ...d, why: '' })))) await this.guard([a.task], () => { said.set(a, r.error ? { ok: false, none: r.error.message } : r.wrong ? { ok: false, none: `what it said contradicts what is known: ${r.wrong}` } : a.q.right(r.data)); });
    for (const [t, l] of Map.groupBy(asks, (a) => a.task)) {
      if (t.second) continue; // (it fell)
      const no = l.map((a) => [a, said.get(a) ?? { ok: false, none: a.fault ?? 'the spend cap was reached' }]).find(([, x]) => !x.ok);
      if (!no && t.rule === MAIN) Object.assign(t, { review: false, status: 'planned', main: l.map((a) => said.get(a).main), judged: 'a second AI, not told which part was written as the main one, picked the same from what the parts of the page say' });
      else if (!no) Object.assign(t, { review: false, status: 'planned', judged: !PICTURE.has(t.rule) ? `a second AI, not told what was written, said the same from what is on the page${t.live.places.length > 1 ? `, at each of its ${t.live.places.length} places` : ''}` : `${l.length > 1 ? `a second AI found the picture by this text among ${l[1].q.of}` : 'a second AI, shown the page with and without the picture, missed nothing'}${t.live.places?.length > 1 ? `, asked at the first of its ${t.live.places.length} places` : ''}`, explanation: `${t.explanation} ${l.length > 1 && PICTURE.has(t.rule) ? `One reader misses something on the page without the picture, and another, who got only the text, found the picture by it among ${l[1].q.of}.` : PICTURE.has(t.rule) ? 'A second reader, who saw the page with and without the picture, misses nothing.' : 'A second reader, who was asked from what is on the page and not told what was written, said the same.'}` });
      else t.second = no[1].none ? `no second reader answered: ${no[1].none}` : no[0].q.no(no[1]);
    }
  }

  // The second reader, for every colour somebody wrote: see colours.js.
  async belongs(tasks, serverUrl) {
    const asks = [], open = tasks.filter((t) => this.coloured(t));
    for (const t of open) await this.guard([t], () => {
      const options = t.promise ? choices(t.findings[0], this.ctx, t.promise) : [];
      if (!t.promise) t.second = 'the edit does not say plainly which colour it gives';
      else if (options.length < 2) t.second = 'there was no other colour to choose from';
      else if (this.provider.pictures === false) t.second = `no second reader looked at it: ${this.provider.name} is not sent pictures`;
      else asks.push({ id: t.id, task: t, options, list: belongsRequest({ task: t, options, now: t.promise }).list });
    });
    if (!asks.length) return;
    const browser = await chromium.launch(launchOptions());
    try { await drawChoices(asks, { browser, serverUrl, ...this.at }); } finally { await browser.close(); }
    for (const a of asks) if (!a.picture) a.task.second = `no second reader looked at it: ${a.none}`;
    const ready = asks.filter((a) => a.picture), qs = new Map(ready.map((a) => [a, belongsRequest({ ...a, now: a.task.promise })]));
    for (const a of ready) a.task.second = 'no second reader looked at it: the spend cap was reached';
    for (const [a, r] of await this.asked('belongs', ready, (a) => ({ model: this.models.triage, ...qs.get(a).request }), (a, d) => offList(d.belongs, qs.get(a).list.length))) await this.guard([a.task], () => {
      if (r.wrong) { a.task.second = `the second reader's answer contradicts what is known: ${r.wrong}`; return; }
      const t = a.task, got = r.error ? null : qs.get(a).right(r.data);
      if (got?.ok) Object.assign(t, { review: false, status: 'planned', second: null, judged: `a second AI, not told which one was written, chose the same colour among ${got.of}${t.instances > 1 ? `, at the first of its ${t.instances} places` : ''}`, explanation: `${t.explanation} A second reader, who saw the place in ${got.of} colours and was not told which one was written, chose the same.` });
      else t.second = !got ? `no second reader looked at it: ${r.error.message}` : got.chose ? `a second reader, who saw the place in ${got.of} colours, chose ${got.chose}: ${got.why}` : `a second reader, who saw the place in ${got.of} colours, chose none: ${got.why}`;
    });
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
    // What was decided together brings its names before anything else needs them, and an edit written again after it failed comes last: it
    // has to fit what held, never the other way round.
    const turn = (t) => (t.retried === 'proof' ? 2 : t.together ? 0 : 1);
    for (const t of [...this.tasks].sort((a, b) => turn(a) - turn(b))) try {
      if (!['planned', 'review'].includes(t.status)) {
        for (const f of t.findings) { const d = out.get(f.fingerprint); out.set(f.fingerprint, { ...d, ...(t.status === 'no-fault' && { noFault: true, advice: t.why }), ...(d.drop && t.why && { advice: d.advice.replace('Nobody judged whether it does.', t.why) }), agent: { task: t.id, status: t.status ?? 'not-run', why: t.why ?? null } }); }
        continue;
      }
      // (What another task has brought already, one edit for several of them, is not written again: the same import for two controls of a file.)
      const had = t.edits.filter((e) => taken.includes(e)), own = t.edits.filter((e) => !had.includes(e)), tokens = t.together ? sameName(own, taken) : dropRepeatedTokens(own, taken);
      if (tokens.conflict) {
        t.status = 'failed'; t.why = tokens.conflict;
        for (const f of t.findings) { const d = out.get(f.fingerprint); out.set(f.fingerprint, { ...d, agent: { task: t.id, status: 'failed', why: t.why } }); }
        continue;
      }
      // The fix keeps the first definition's edit with it, so they are proved and delivered together.
      const twin = (e) => taken.find((x) => x.rel === e.rel && x.start === e.start && x.end === e.end && x.text === e.text), edits = tokens.edits.filter((e) => !twin(e));
      had.push(...tokens.edits.map(twin).filter(Boolean));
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
      for (const e of had) e.fixes.push(...t.findings.map((f) => f.fingerprint));
      for (const e of edits) { e.id = ++id; e.fixes = t.findings.map((f) => f.fingerprint); owner.set(e, `the fix for ${t.id}`); }
      taken.push(...edits);
      for (const f of t.findings) {
        const d = out.get(f.fingerprint);
        const change = [...edits, ...had].map((e) => e.text.trim() || '(removed)').join(' ; ').slice(0, 300);
        out.set(f.fingerprint, {
          // A review fix is measured like any other but delivered as a suggestion (fix/index.js).
          ...d, mode: 'auto', review: !!t.review, ...(t.promise && { promise: t.promises?.get(f.fingerprint) ?? t.promise }), ...(t.main && { main: t.main }), source: t.source, task: t.id, edits: [...edits, ...had, ...tokens.uses], at: { rel: t.rel, line: t.line, col: t.m.col },
          change, basis: t.explanation, ...(t.judged && !t.review && { judged: t.judged }), ...(t.kept && !t.review && { kept: t.kept }),
          advice: t.picked && t.review ? `${t.explanation} Look whether the name says what it does.` : t.second && t.family === 'contrast' ? `The text can be read with it: ${t.now.was} became ${t.now.now ?? 'a colour the edit does not say plainly'}. Whether it is the right colour is open: ${t.second}` : t.second ? `Written by ${t.model}: ${Object.entries(t.wrote ?? {}).map(([k, v]) => `${k}="${v}"`).join(', ') || 'see the edit'}. The finding is gone with it; whether it is right is open: ${t.second}` : t.review ? `Written by ${t.model}${t.altConfidence === 'low' ? ', which was not sure,' : ''} from the code around it${t.pack?.images?.length ? ' and a picture of it' : ''}. The finding is gone with it; whether it says what is true here, nobody checked.` : d.advice,
          detAdvice: d.advice,
        });
      }
    } catch (e) {
      Object.assign(t, { status: 'failed', why: fault(e) });
      this.log(`agent: ${t.id}: ${t.why}`);
      for (const f of t.findings) out.set(f.fingerprint, { ...fixes.find((x) => x.fingerprint === f.fingerprint), agent: { task: t.id, status: 'failed', why: t.why } });
    }
    return [...out.values()];
  }

  // After a failed proof: one retry, escalated, with what the measurement saw.
  async retry(failures, serverUrl) {
    const tasks = [];
    for (const [taskId, why] of failures) {
      const t = this.tasks.find((x) => x.id === taskId);
      // One retry per task in all: a task whose edit was already retried after validation is not retried again.
      // (No plan: a name was written from what the control does, or one was taken away. The proof says nothing about the words, so there
      // is no other edit to try.)
      if (!t || t.source !== 'agent' || t.retried || !t.plan) continue;
      t.retried = 'proof';
      t.firstFailure = why;
      refused(t, why);
      t.prevEdits = t.edits;
      tasks.push(t);
    }
    if (!tasks.length) return [];
    this.log(`agent: retrying ${tasks.length} task(s) on ${this.models.escalate} with the measured failure`);
    const was = new Map(tasks.map((t) => [t, t.lastEdit]));
    await this.guard(() => tasks.filter((t) => t.edits === t.prevEdits), () => this.change(tasks, { model: this.models.escalate, effort: EFFORT.escalate, step: 'escalate', failure: (t) => ({ edit: was.get(t), why: t.firstFailure }) }));
    await this.readAgain(tasks, serverUrl);
    return tasks.filter((t) => ['planned', 'review'].includes(t.status) && t.edits !== t.prevEdits);
  }

  // After the final proof: learn templates from proven model fixes, score memory ones.
  learn(proven) {
    for (const t of this.tasks) {
      if (!t.edits || !['planned', 'review'].includes(t.status)) continue;
      try {
        const ok = t.findings.some((f) => proven.has(f.fingerprint));
        t.gone = ok;
        t.proven = ok && !t.review;
        if (t.source === 'memory') this.memory?.outcome(t.template, ok);
        else if (ok && this.memory && t.findings.every(measured) && !t.review && !t.together) {
          const tpl = this.memory.learn(t, t.edits, { model: t.model, provider: t.provider, task: t.id, cost: this.ledger.byTask().get(t.id)?.cost ?? null });
          if (tpl) t.learned = tpl.id;
        }
      } catch (e) { this.log(`agent: ${t.id} is not remembered: ${fault(e)}`); }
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
    return { tasks, ...(this.failed && { failed: this.failed }), skipped: this.skipped, estimate: this.estimate ?? null, ledger: this.ledger.summary(), memory: this.memory ? { file: this.memory.file, templates: this.memory.templates.length, added: this.memory.added, hits: this.tasks.filter((t) => t.source === 'memory' && t.edits).length, verdicts: this.tasks.filter((t) => t.source === 'memory' && !t.edits).length } : null, conventions: { libraries: this.conv?.libraries, i18n: this.conv?.i18n?.name ?? null } };
  }
}

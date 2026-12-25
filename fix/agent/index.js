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
//      not measure the thing itself (fixers.js `measured`: names, picture texts, roles, the
//      language), the edit is a suggestion even when the finding is gone: nobody checked the words
//   7. proven fixes become templates (memory.js)
import { counting, ours, own, restore } from '../../engine/secrets/index.js';
import { conventions } from './conventions.js';
import { groupTasks, probeTasks, contextPack } from './context.js';
import { systemPrompt, triageUser, changeUser, TRIAGE_SCHEMA, CHANGE_SCHEMA, MODELS } from './prompts.js';
import { readFileSync } from 'node:fs';
import { newColour, validateChange, colourProblemOf, blockProblemOf, plannedProblem, dropRepeatedTokens } from './validate.js';
import { listSources } from '../source.js';
import { measured } from '../fixers.js';
import { parseColor } from '../color.js';
import { tokensOf, imageTokens } from './providers.js';
import { costOf, usd } from './pricing.js';
import { CapReached } from './ledger.js';
import { verdictKey } from './memory.js';

const MAX = { triage: 2000, change: 6000 };
const EFFORT = { triage: 'low', change: 'medium', escalate: 'high' };
// Expected output tokens (thinking included), for the pre-run estimate.
const EXPECT = { triage: 450, change: 900, escalate: 1600 };

export class Agent {
  constructor({ provider, ledger, memory, models = MODELS, batch = false, estimateOnly = false, log = () => {} }) {
    Object.assign(this, { provider, ledger, memory, models, batch, estimateOnly, log });
    this.tasks = [];
  }

  // Before the proof. Returns the fix list with agent and memory fixes in
  // place of the deterministic suggestions they replace.
  async propose({ report, ctx, fixes, serverUrl, reportDir, states = null }) {
    this.ctx = ctx;
    this.conv = conventions(ctx.root, ctx);
    this.system = systemPrompt(this.conv);
    const { tasks, skipped } = groupTasks(report, fixes, ctx);
    this.tasks = tasks;
    this.skipped = skipped;
    this.log(ours`agent: ${own(tasks.length)} tasks (source line x rule) for ${tasks.reduce((n, t) => n + t.findings.length, 0)} findings, ${tasks.reduce((n, t) => n + t.instances, 0)} instances; ${own(skipped.length)} findings not eligible`);
    for (const [why, k] of Object.entries(Object.groupBy(skipped, (x) => x.why.replace(/:.*$/, '')))) this.log(ours`  not eligible: ${own(k.length)} x ${why}`);

    for (const t of tasks) {
      const hit = measured(t.rule) && this.memory?.match(t, ctx, (edits) => !edits.some(blockProblemOf) && (t.family !== 'contrast' || !edits.some(colourProblemOf)));
      if (hit) Object.assign(t, { source: 'memory', template: hit.template.id, edits: hit.edits, explanation: ours`fix memory template ${hit.template.id} (proven ${hit.template.proven}x, from ${hit.template.origin?.model ?? own('a model')} on ${hit.template.created})`, status: 'planned' }) && this.look(t);
    }
    for (const t of tasks) {
      const v = !t.source && this.memory?.verdict(verdictKey(t, this.system));
      if (v) Object.assign(t, { source: 'memory', status: v.status, why: ours`${v.why} (judged by ${v.model} on ${v.date}; unchanged since)` });
    }
    // A task on an element that a memory fix already changes would only be deferred after its call: defer it now.
    const memEl = new Map(tasks.filter((t) => t.edits).map((t) => [ours`${t.m.rel}:${t.m.tag.start}`, t.id]));
    for (const t of tasks) {
      const other = !t.source && memEl.get(ours`${t.m.rel}:${t.m.tag.start}`);
      if (other) Object.assign(t, { source: 'agent', status: 'failed', why: ours`the fix for ${other} changes the same element; run again after applying that one` });
    }
    const fresh = tasks.filter((t) => !t.source);
    this.log(ours`agent: ${own(tasks.filter((t) => t.edits).length)} fixed from fix memory and ${own(tasks.filter((t) => t.source === 'memory' && !t.edits).length)} remembered as needs-human (no model call), ${own(fresh.length)} need the model`);
    if (fresh.length) {
      await probeTasks(fresh, serverUrl, report.run.viewport, reportDir, states);
      for (const t of fresh) { t.pack = contextPack(t, ctx, this.conv); t.source = 'agent'; }
      this.estimate = this.estimateCost(fresh);
      this.log(ours`agent: estimate ${usd(this.estimate.cost)} (${this.estimate.tokensPerTask} input tokens per task on average, prefix ${this.estimate.prefixTokens} cached)`);
      if (this.estimateOnly) return fixes;
      await this.triage(fresh);
      await this.change(fresh.filter((t) => t.plan && t.plan.difficulty !== 'needs-human' && t.status !== 'failed'));
    }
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
    // (asking first which texts of the code may be shown costs too)
    const res = await counting(({ model, usage: u }) => this.ledger.record({ task: null, step: 'texts', result: { model, provider: this.provider.name, usage: { input: u.input, output: u.output, cacheRead: u.cache_read, cacheWrite: u.cache_write } } }), () => this.provider.callMany(reqs, { batch: this.batch }));
    return res.map((r, i) => {
      if (!r.error) this.ledger.record({ task: fit[i].id, step, result: r });
      return [fit[i], r];
    });
  }

  req(t, model, user, schema, maxTokens, effort) {
    return { model, system: this.system, user, images: t.pack.images, schema, maxTokens, effort };
  }

  async triage(tasks) {
    for (const [t, r] of await this.calls('triage', tasks, (t) => this.req(t, this.models.triage, triageUser(t.pack), TRIAGE_SCHEMA, MAX.triage, EFFORT.triage))) {
      if (r.error) { t.status = 'failed'; t.why = ours`triage: ${r.error.message}`; continue; }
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
    for (const [t, r] of await this.calls(ours`${step}-retry`, todo, (t) => this.req(t, model, changeUser(t.pack, t.plan, { edit: t.lastEdit, why: t.why }), CHANGE_SCHEMA, MAX.change, effort))) await this.accept(t, r, model);
  }

  async accept(t, r, model) {
    if (r.error) { t.status = 'failed'; t.why = ours`change: ${r.error.message}`; return false; }
    const a = r.data;
    t.model = r.model ?? model;
    t.provider = r.provider;
    if (a.outcome === 'needs-human') { t.status = 'needs-human'; t.why = a.explanation; this.memory?.remember(verdictKey(t, this.system), { status: 'needs-human', why: t.why, model: t.model }); return false; }
    t.lastEdit = a.edits.map((e) => ours`${e.file} ${e.startLine}-${e.endLine}:\n${e.replacement}`).join('\n').slice(0, 1500);
    const v = await validateChange(restore(a.edits), t.plan.sites, t.pack.windows, { family: t.family, conv: this.conv });
    if (!v.ok) { t.status = 'invalid'; t.why = ours`edit rejected before the build: ${v.why}`; return false; }
    // What the check cannot measure is handed over to be read, however sure the model is.
    const review = !measured(t.rule);
    Object.assign(t, { edits: v.edits, explanation: a.explanation, altConfidence: a.altConfidence, review, status: review ? 'review' : 'planned' });
    this.look(t);
    return true;
  }

  // Contrast measures how readable a colour is, not which colour it is: another one than before is handed over to be seen.
  look(t) {
    if (t.family !== 'contrast') return;
    const c = newColour(t.edits, t.findings[0].evidence?.styles?.color, this.knownTokens());
    t.promise = c.now && parseColor(c.now);
    t.other = c.same ? null : c;
    if (t.other) Object.assign(t, { review: true, status: 'review' });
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
        for (const f of t.findings) { const d = out.get(f.fingerprint); out.set(f.fingerprint, { ...d, agent: { task: t.id, status: t.status ?? 'not-run', why: t.why ?? null } }); }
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
      const el = ours`${t.m.rel}:${t.m.tag.start}`;
      const inTag = edits.some((e) => e.rel === t.m.rel && e.start >= t.m.tag.start && e.end <= t.m.tag.end);
      const hit = edits.map(overlap).find(Boolean);
      const planned = hit || (inTag && elements.has(el)) ? null : plannedProblem([...taken, ...edits], edits, { known: this.knownTokens(), links: t.family === 'contrast' ? t.live?.links : null });
      const why = hit ? ours`its edit overlaps ${owner.get(hit)}` : inTag && elements.has(el) ? ours`${elements.get(el)} changes the same element` : planned ? ours`planned set: ${planned}` : null;
      if (why) {
        t.status = 'failed'; t.why = ours`${why}; run again after applying that one`;
        for (const f of t.findings) { const d = out.get(f.fingerprint); out.set(f.fingerprint, { ...d, agent: { task: t.id, status: 'deferred', why: t.why } }); }
        continue;
      }
      if (inTag) elements.set(el, ours`the fix for ${t.id}`);
      for (const e of edits) { e.id = ++id; e.fixes = t.findings.map((f) => f.fingerprint); owner.set(e, ours`the fix for ${t.id}`); }
      taken.push(...edits);
      for (const f of t.findings) {
        const d = out.get(f.fingerprint);
        const change = edits.map((e) => e.text.trim() || '(removed)').join(' ; ').slice(0, 300);
        out.set(f.fingerprint, {
          // A review fix is measured like any other but delivered as a suggestion (fix/index.js).
          ...d, mode: 'auto', review: !!t.review, ...(t.promise && { promise: t.promise }), source: t.source, task: t.id, edits: [...edits, ...tokens.uses], at: { rel: t.rel, line: t.line, col: t.m.col },
          change, basis: t.explanation,
          advice: t.other ? ours`The text can be read with it, and it is another colour than before: ${t.other.was} became ${t.other.now ?? own('one the edit does not say plainly')}. Look whether it still is what it should be.` : t.review ? ours`Written by ${t.model}${t.altConfidence === 'low' ? own(', which was not sure,') : ''} from the code around it${t.pack?.images?.length ? own(' and a picture of it') : ''}. The finding is gone with it; whether it says what is true here, nobody checked.` : d.advice,
          detAdvice: d.advice,
        });
      }
    }
    return [...out.values()];
  }

  // After a failed proof: one retry, escalated, with what the measurement saw.
  async retry(failures) {
    const tasks = [];
    for (const [taskId, why] of failures) {
      const t = this.tasks.find((x) => x.id === taskId);
      // One retry per task in all: a task whose edit was already retried after validation is not retried again.
      if (!t || t.source !== 'agent' || t.retried) continue;
      t.retried = 'proof';
      t.firstFailure = why;
      t.prevEdits = t.edits;
      tasks.push(t);
    }
    if (!tasks.length) return [];
    this.log(ours`agent: retrying ${own(tasks.length)} task(s) on ${this.models.escalate} with the measured failure`);
    const was = new Map(tasks.map((t) => [t, t.lastEdit]));
    await this.change(tasks, { model: this.models.escalate, effort: EFFORT.escalate, step: 'escalate', failure: (t) => ({ edit: was.get(t), why: t.firstFailure }) });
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
      else if (ok && this.memory && !t.review) {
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
        change: t.edits?.map((e) => ours`${e.rel}:${e.line}: ${e.text.trim().slice(0, 160)}`) ?? null, explanation: t.explanation ?? null,
      };
    });
    return { tasks, skipped: this.skipped, estimate: this.estimate ?? null, ledger: this.ledger.summary(), memory: this.memory ? { file: this.memory.file, templates: this.memory.templates.length, added: this.memory.added, hits: this.tasks.filter((t) => t.source === 'memory' && t.edits).length, verdicts: this.tasks.filter((t) => t.source === 'memory' && !t.edits).length } : null, conventions: { libraries: this.conv?.libraries, i18n: this.conv?.i18n?.name ?? null } };
  }
}

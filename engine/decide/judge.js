// The judge: answers what needs understanding on a page ("does this link say where it leads?", "is this bold line a
// heading?", "does the text say what the picture shows?"). No list of words does: a list knows one language, and even there
// not the place a word stands at. The questions and what an answer comes to are in questions.js.
//
// It is asked about two things:
//   what a check asks (window.__wrkr.toJudge, dom-checks.js `ask`): every link, every picture with a text, not only the ones
//     that look suspicious. What is judged "not met" becomes a finding
//   the review findings of checks that measured something and cannot say what it means (QUESTIONS[q].rules)
//
// Without an AI nothing is found and nothing is passed: window.__wrkr.notJudged says what was not judged, how many, and why.
//
// WRKR_JUDGE names the AI: mock | jev | claude | off (default off: a scan makes no paid call unless asked). WRKR_JUDGE_MODEL
// is the model (default claude-sonnet-5-5).
//
// "Not met" is a failure only when its question has a number: no false one among the cases it was counted on and a Wilson 95%
// lower bound at the bar of the precision gate (0.541), in judge-policy.json, for this model and this wording of the question.
// Otherwise a person is asked to look, with what the AI said. WRKR_JUDGE_MODE=measure records every verdict as a separate
// judge/<question> fail finding, for measurement only.
//
// Every kind of question is a call of its own, and all calls of a page go out at once. Several kinds in one call would save the
// head of each (SYSTEM and SCHEMA in questions.js); whether the answers stay as good is not counted.
// Many are asked in one call, and an answer is remembered by what was asked: the same element in the same surroundings is not
// asked about twice, on another page or in another run. Every call's tokens and cost go to WRKR_JUDGE_LOG (JSON lines), when set.
import { readFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { hide, restore, sending } from '../secrets/index.js';
import { BY_RULE, QUESTIONS, id, key, prompt, settle } from './questions.js';

const POLICY_FILE = process.env.WRKR_JUDGE_POLICY ?? new URL('./judge-policy.json', import.meta.url);
const policy = () => (existsSync(POLICY_FILE) ? JSON.parse(readFileSync(POLICY_FILE, 'utf8')).questions ?? {} : {});

/** In one call. With 40 links answers slipped to the wrong number; fewer cost more: the question itself is sent each time. */
export const IN_A_CALL = 20, PICTURES_IN_A_CALL = 10;
/** Of one kind on one page, where a picture has to be looked at for each. The rest is said to be not judged. */
const PICTURES_ON_A_PAGE = 40;

// Prices per million tokens (input, output), for the cost log.
const PRICE = { 'claude-haiku-5-5': [0.10, 0.50], 'claude-sonnet-5-5': [2, 10], 'claude-opus-5-5': [4, 20] };

/** Who answers: { name, model, ask(q, items) -> { answers, tokens, cost } }, or { name, unavailable }, or null. */
export function provider(name = process.env.WRKR_JUDGE ?? 'off', opts = {}) {
  if (name === 'off' || !name) return null;
  if (name === 'mock') {
    // Deterministic: opts.answer(question, item) is 'fails', 'passes' or 'cannot tell', or { verdict, quote }.
    const said = { fails: 'not met', passes: 'met' };
    return { name: 'mock', ask: async (q, items) => ({ tokens: 0, cost: 0, answers: items.map((it, i) => {
      const a = opts.answer?.(q, it) ?? 'cannot tell', v = a.verdict ?? a;
      return { n: i + 1, verdict: said[v] ?? v, reason: 'mock', first: '', quotes: [a.quote ?? Object.values(it.facts).find(Boolean) ?? ''] };
    }) }) };
  }
  if (name === 'jev') {
    const key = process.env.JEV_API_KEY || process.env.TYPESAFE_API_KEY;
    if (!key) return { name: 'jev', unavailable: 'no JEV_API_KEY / TYPESAFE_API_KEY' };
    return { name: 'jev', unavailable: 'jev-dom exposes no element-judgement call in this build' };
  }
  if (name === 'claude') {
    if (!process.env.ANTHROPIC_API_KEY) return { name: 'claude', unavailable: 'no ANTHROPIC_API_KEY' };
    const model = process.env.WRKR_JUDGE_MODEL || 'claude-sonnet-5-5';
    let client;
    return {
      name: 'claude', model,
      async ask(q, items) {
        if (!client) { const { default: Anthropic } = await import('@anthropic-ai/sdk'); client = new Anthropic({ fetch: sending }); }
        const { system, schema, user } = prompt(q, items);
        const shots = items.flatMap((it, i) => (it.shot ? [{ type: 'text', text: `The picture of [${i + 1}]:` }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: it.shot } }] : []));
        const r = await client.messages.create({
          model, max_tokens: 8000, system, output_config: { effort: 'low', format: { type: 'json_schema', schema } },
          messages: [{ role: 'user', content: [...shots, { type: 'text', text: user }] }],
        });
        const [pi, po] = PRICE[model] ?? [0, 0], u = r.usage ?? {};
        const spent = { tokens: (u.input_tokens ?? 0) + (u.output_tokens ?? 0), cost: ((u.input_tokens ?? 0) * pi + (u.output_tokens ?? 0) * po) / 1e6 };
        let answers = [];
        if (r.stop_reason !== 'refusal') { try { ({ answers } = JSON.parse(r.content.find((b) => b.type === 'text')?.text ?? '{}')); } catch { /* cut off, or no JSON: nobody answered */ } }
        return { answers, ...spent };
      },
    };
  }
  return { name, unavailable: `unknown judge ${name}` };
}

// What was answered before. In a file (JSON lines, so that several processes can add to it) and for this process.
const memories = new Map();
function memory(file) {
  if (memories.has(file)) return memories.get(file);
  const m = new Map();
  if (file && existsSync(file)) for (const l of readFileSync(file, 'utf8').split('\n')) { try { const { key: k, ...v } = JSON.parse(l); m.set(k, v); } catch { /* half a line of a run that broke off */ } }
  memories.set(file, m);
  return m;
}

/** In page: everything there is to ask, with what a person has at that place. */
function gather({ byRule }) {
  const norm = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
  // The element's markup without wrkr's own working attributes.
  const clean = (el) => {
    const c = el.cloneNode(true);
    for (const x of [c, ...c.querySelectorAll('*')]) for (const a of [...x.attributes]) if (a.name.startsWith('data-wrkr')) x.removeAttribute(a.name);
    return c.outerHTML.replace(/\s+/g, ' ').slice(0, 1200);
  };
  const list = window.__wrkr.findings, asked = window.__wrkr.toJudge, out = [];
  const reported = new Set(list.map((f) => f.el));
  const shown = (e) => { const r = e.getBoundingClientRect(); return r.width >= 16 && r.height >= 12 && e.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false && !e.closest('[aria-hidden="true"]'); };
  const around = (el) => {
    const block = el.closest('p, li, td, th, dd, article, section, form, nav, main, body') ?? el.parentElement ?? el;
    const c = block === el ? el.parentElement ?? el : block;
    return norm(c.innerText ?? c.textContent).slice(0, 600);
  };
  // Inline text made bold or italic by style alone: is it emphasis?
  for (const e of document.querySelectorAll('span, font, big, small, div')) {
    const par = e.parentElement;
    if (!par || reported.has(e) || !e.closest('p, li, td, dd, blockquote') || e.closest('a, button, label, h1, h2, h3, h4, h5, h6, th, em, strong, b, i, [role=heading]')) continue;
    const t = norm(e.textContent);
    if (t.length < 3 || t.length > 200 || e.querySelector('a, button, input, img') || !shown(e)) continue;
    const s = getComputedStyle(e), ps = getComputedStyle(par);
    const italic = s.fontStyle === 'italic' && ps.fontStyle !== 'italic';
    const bold = Number(s.fontWeight) >= 600 && Number(ps.fontWeight) < 600;
    if (!italic && !bold) continue;
    // Inline in running text: the parent has text of its own beside it.
    const own = norm([...par.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' '));
    if (own.length < 10 || s.display === 'block') continue;
    asked.push({ q: 'emphasis-by-style', el: e, facts: { text: t, 'shown as': [bold && 'bold', italic && 'italic'].filter(Boolean).join(' and '), 'text around it': around(e) } });
  }
  const answered = new Set(asked.filter((a) => a.rule).map((a) => a.el));
  asked.forEach((a, i) => out.push({ from: 'asked', i, q: a.q, facts: a.facts, rule: a.rule ?? null, open: a.open ?? null }));
  list.forEach((f, i) => {
    const el = f.el, q = byRule[f.rule];
    if (f.kind !== 'review' || !q || !el?.isConnected || answered.has(el)) return;
    const css = ['::before', '::after'].map((p) => getComputedStyle(el, p).content).filter((c) => c && c !== 'none' && c !== 'normal').join(' ');
    out.push({ from: 'found', i, q, rule: f.rule, facts: {
      'page title': document.title, 'page lang': document.documentElement.lang || '(none)', element: clean(el),
      name: norm(el.getAttribute('aria-label') || el.getAttribute('alt') || el.textContent).slice(0, 200), 'text inserted with CSS': css,
      'text around it': around(el), 'start of the page': norm(document.body?.innerText).slice(0, 600), 'what was measured': f.detail ?? '',
    } });
  });
  return out;
}

/** In page: what came of it. Returns nothing. */
function write({ said, open, measure }) {
  const list = window.__wrkr.findings, asked = window.__wrkr.toJudge, has = (e, t) => e.textContent.replace(/\s+/g, ' ').includes(t);
  const within = (els, quote) => { let e = els.find((x) => has(x, quote)); for (let c = e; c; c = [...c.children].find((x) => has(x, quote))) e = c; return e; };
  for (const v of said) {
    const a = v.from === 'asked' ? asked[v.i] : null, f = a ? a.rule && list.find((x) => x.el === a.el && x.rule === a.rule) : list[v.i];
    // (A question about the text of several elements: the smallest one that has the quoted words.)
    const el = a ? (a.among && within(a.among, v.quote)) || a.el : f.el, judge = { question: v.q, by: v.by, verdict: v.verdict, reason: v.reason, evidence: v.evidence };
    const words = `An AI judged this (${v.by}): ${v.verdict === 'passes' ? 'met' : 'not met'}. ${v.reason}${v.evidence ? ` It went by "${v.evidence}"` : ''}`;
    if (measure) { if (v.verdict === 'fails') list.push({ rule: `judge/${v.q}`, kind: 'fail', claim: 'fail', sc: v.sc, el, detail: v.reason }); if (f) f.judge = judge; continue; }
    if (f) { f.judge = judge; if (v.verdict === 'fails' && v.certain) f.kind = 'fail'; if (v.verdict !== 'cannot tell') f.detail = `${f.detail ? `${f.detail}. ` : ''}${words}`; }
    else if (v.verdict === 'fails') list.push({ rule: v.finds, kind: v.certain ? 'fail' : 'review', claim: 'fail', sc: v.sc, el, detail: words, judge });
  }
  window.__wrkr.notJudged = open;
}

const batches = (l, n) => Array.from({ length: Math.ceil(l.length / n) }, (_, i) => l.slice(i * n, i * n + n));

/** Asks what is not known yet, many in one call, and adds what was said to `known`. What was not answered is there as `now`, with its why. */
async function fill(judge, q, items, { known, file, spent, url }) {
  await Promise.all(batches(items, QUESTIONS[q].picture ? PICTURES_IN_A_CALL : IN_A_CALL).map(async (some) => {
    let r;
    try { r = await judge.ask(q, some); } catch (e) { r = { error: String(e.message).slice(0, 200) }; }
    spent.calls++; spent.tokens += r.tokens ?? 0;
    settle(some, r, restore).forEach((v, i) => {
      if (r.error || v.open) { known.set(some[i].key, { ...v, now: true, why: r.error ? `the AI did not answer: ${r.error}` : v.reason }); return; }
      known.set(some[i].key, v);
      remember(file, some[i].key, v);
    });
    log({ judge: judge.name, model: judge.model, url, q, items: some.length, tokens: r.tokens, cost: r.cost, ...(r.error ? { error: r.error } : {}) });
  }));
}

/** One question about things that are no elements of an open page: [facts] -> [{ verdict, reason, evidence, by } or { why } it was not judged]. */
export async function judged(q, facts, judge = provider(), { file = null, url = null } = {}) {
  if (!judge || judge.unavailable) return facts.map(() => ({ why: judge ? `the AI could not be asked: ${judge.unavailable}` : 'no AI was asked' }));
  const known = memory(file), by = `${judge.name}${judge.model ? ` ${judge.model}` : ''}`, items = facts.map((f) => ({ facts: f, key: key(q, judge.model ?? judge.name, { facts: f }) }));
  await fill(judge, q, [...new Map(items.filter((it) => !known.has(it.key)).map((it) => [it.key, it])).values()], { known, file, spent: { calls: 0, tokens: 0 }, url });
  const out = items.map((it) => { const v = known.get(it.key); return v.now ? { why: v.why } : v.verdict === 'cannot tell' ? { why: 'the AI could not tell' } : { ...v, by }; });
  for (const it of items) if (known.get(it.key)?.now) known.delete(it.key);
  return out;
}

/**
 * Asks about everything on a checked page and writes down what was said. Runs after the precision gate in check().
 * file: where answers are remembered between runs. Returns { verdicts, notJudged, calls, tokens }.
 */
export async function judgeFindings(page, judge = provider(), { file = null } = {}) {
  const items = await page.evaluate(gather, { byRule: BY_RULE });
  const who = !judge ? 'no AI was asked' : judge.unavailable ? `the AI could not be asked: ${judge.unavailable}` : null;
  const left = new Map(), verdicts = [], spent = { calls: 0, tokens: 0 };
  // (What a check found has its finding already; only what was asked by itself would be passed over in silence.)
  const leave = (it, why) => {
    if (it.from !== 'asked') return;
    const k = `${it.q}\u0000${why}`, { sc, of, asks } = QUESTIONS[it.q];
    (left.get(k) ?? left.set(k, { question: it.q, sc, of, asks, why, keys: new Set() }).get(k)).keys.add(key(it.q, '', { facts: it.facts }));
  };
  if (who) { for (const it of items) leave(it, it.open ?? who); if (judge && items.length) log({ judge: judge.name, skipped: judge.unavailable, items: items.length }); }
  else {
    for (const it of items) if (it.open) leave(it, it.open);
    const pol = policy(), known = memory(file), by = `${judge.name}${judge.model ? ` ${judge.model}` : ''}`;
    const kinds = Map.groupBy(items.filter((it) => !it.open), (it) => it.q), ask = [];
    for (const [q, all] of kinds) {
      const picture = QUESTIONS[q].picture, open = new Map();
      let seen = 0;
      for (const it of all) {
        if (picture) {
          if (++seen > PICTURES_ON_A_PAGE) { leave(it, `only ${PICTURES_ON_A_PAGE} of a kind are looked at on one page`); continue; }
          it.shot = await shot(page, it);
          if (!it.shot) { leave(it, 'no picture of them could be taken'); continue; }
        }
        it.key = key(q, judge.model ?? judge.name, it);
        if (!known.has(it.key)) (open.get(it.key) ?? open.set(it.key, []).get(it.key)).push(it);
      }
      ask.push([q, [...open.values()].map((l) => l[0])]);
    }
    await Promise.all(ask.map(([q, l]) => fill(judge, q, l, { known, file, spent, url: page.url() })));
    for (const [q, all] of kinds) {
      const certain = pol[q]?.fail === true && pol[q].model === (judge.model ?? judge.name) && pol[q].wording === id(q);
      for (const it of all) {
        const v = known.get(it.key);
        if (!v) continue;
        if (v.now) { leave(it, v.why); continue; }
        if (v.verdict === 'cannot tell') leave(it, 'the AI could not tell');
        verdicts.push({ from: it.from, i: it.i, q, by, rule: it.rule, sc: QUESTIONS[q].sc, finds: QUESTIONS[q].finds ?? null, verdict: v.verdict, reason: v.reason, evidence: v.evidence, quote: v.quote, certain });
      }
      // (Not answered is not remembered: the next page asks again.)
      for (const it of all) if (known.get(it.key)?.now) known.delete(it.key);
    }
  }
  const notJudged = [...left.values()].map((x) => ({ ...x, keys: [...x.keys], n: x.keys.size }));
  await page.evaluate(write, { said: verdicts, open: notJudged, measure: process.env.WRKR_JUDGE_MODE === 'measure' });
  return { verdicts, notJudged, ...spent };
}

/** The element as it looks, or null where nothing of it can be seen. */
async function shot(page, it) {
  try {
    const h = await page.evaluateHandle(({ from, i }) => (from === 'asked' ? window.__wrkr.toJudge : window.__wrkr.findings)[i].el, it);
    const buf = await h.asElement()?.screenshot({ timeout: 4000, animations: 'disabled' });
    await h.dispose();
    return buf && buf.length < 4_000_000 ? buf.toString('base64') : null;
  } catch { return null; }
}

function remember(file, k, v) {
  if (!file) return;
  try { mkdirSync(dirname(file), { recursive: true }); appendFileSync(file, `${JSON.stringify(hide({ key: k, ...v }))}\n`); } catch { /* asked again next time */ }
}

function log(entry) {
  const file = process.env.WRKR_JUDGE_LOG;
  if (file) { try { appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`); } catch {} }
}

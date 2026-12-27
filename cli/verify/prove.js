// From suspicion to proof. Review suspects something and writes down how to show it: the smallest
// code that reaches it, and what must be true of the answer. Here that test runs on the code before
// the change and after it, twice each, with clock and chance held still, and the answer decides:
//   broken    it held before and does not now, or the changed code fails in it: this change broke it
//   new       it does not hold, and before the change there was nothing to ask, or something else came back
//   before    it did not hold before either, and the very same came back: true, and not this change's doing
//   cleared   it holds: the suspicion was wrong
//   open      the test itself says nothing (it fails to run, answers differently each time, or was kept from something here)

import { unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { checkoutBase } from './git.js';
import { runSteps } from './drive.js';
import { languageOf } from '../../engine/graph/index.mjs';
import { partOf } from './drivers/calls.js';
import { SPOKEN, TEST_IS, runSide, unable } from './drivers/guests.js';
import { linkWorkspaceModules } from './drivers/run-calls.js';

/** One side's word on one test: true, false, or null with why (`kept`: it may be the refusal that speaks). */
function heard(one, two) {
  const kept = [one, two].map((r) => r && partOf(r)).find((x) => typeof x === 'string');
  if (kept !== undefined) return { holds: null, why: `it was kept from something here: ${kept}`, kept: true };
  const say = (r) => (!r ? 'it gave no answer' : r.timeout ? 'it did not finish' : !r.ok ? `it failed: ${r.error?.name ?? 'Error'}: ${String(r.error?.message ?? '').split('\n')[0]}` : r.unasked ? r.unasked.message.startsWith('the question') ? r.unasked.message : `the question to its answer failed: ${r.unasked.message}` : null);
  const why = say(one) ?? say(two);
  if (why) return { holds: null, why, ...(one && two && !one.ok && !two.ok && (one.timeout || one.within) && (two.timeout || two.within) ? { fails: true } : {}) };
  return one.holds === two.holds ? { holds: one.holds, value: one.value } : { holds: null, why: 'it answers differently each time' };
}

/** An answer as it is asked about: what JSON has no word for (a tuple, a set, an object) as its nearest plain value. */
function plain(v) {
  if (Array.isArray(v)) return v.map(plain);
  if (!v || typeof v !== 'object') return v;
  if (typeof v.$ !== 'string') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  if (v.$ === 'deep' || v.$ === 'more') throw new Error('its answer is too large to be told whole');
  if (v.$ === 'nan') return NaN;
  if (v.$ === 'inf' || v.$ === '-inf') return v.$ === 'inf' ? Infinity : -Infinity;
  if (v.$ === 'bigint') return BigInt(v.v);
  if (v.$ === 'bytes') return Buffer.from(v.v, 'base64').toString('latin1');
  if (v.$ === 'Map') return Object.fromEntries(v.v.map(([k, x]) => [typeof k === 'object' ? JSON.stringify(plain(k)) : String(k), plain(x)]));
  return 'v' in v ? plain(v.v) : v;
}

function decide(base, head) {
  if (base.kept || head.kept) return 'open';
  if (head.holds === true) return 'cleared';
  // (The test ran and held before: when the changed code now fails in it, or never ends, that is the change.)
  if (head.holds === null) return head.fails && base.holds === true ? 'broken' : 'open';
  if (base.holds === true) return 'broken';
  // A thing the change adds fails its test before the change too, by not being there. The same mistake gives the same answer.
  return base.holds === false && JSON.stringify(base.value) === JSON.stringify(head.value) ? 'before' : 'new';
}

/** Send one request of a test, with the cookies the ones before it were given. */
async function send(at, { method = 'GET', path, headers = {}, body }, cookies, may) {
  await may?.({ who: at, next: `by this request of a test: ${method} ${path}` });
  const h = new Headers(headers);
  if (cookies.size && !h.has('cookie')) h.set('cookie', [...cookies].map(([k, v]) => `${k}=${v}`).join('; '));
  const text = body === undefined || typeof body === 'string' ? body : JSON.stringify(body);
  if (text !== undefined && !h.has('content-type')) h.set('content-type', 'application/json');
  const r = await fetch(new URL(String(path), at), { method, headers: h, body: text, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
  for (const c of r.headers.getSetCookie()) { const [k, ...v] = c.split(';')[0].split('='); cookies.set(k.trim(), v.join('=')); }
  const raw = await r.text();
  let value = raw;
  try { value = JSON.parse(raw); } catch { /* a page, a text */ }
  return { status: r.status, headers: Object.fromEntries(r.headers), body: value };
}

/** Is it so? The question of a test, asked of its result: { holds, value } or, when it cannot be asked, { holds: null, why }. */
function judge(question, result, value = result, before = []) {
  try { return { holds: !!runInNewContext(`(${question}\n)`, { result, before }, { timeout: 1000 }), value }; } catch (e) { return { holds: null, why: `the question to its answer failed: ${e.message}` }; }
}

/** `{{1.body.id}}` in any text of a request is what the first answer before it had there. A text that is only that keeps its kind. */
function filled(x, answers) {
  const look = (way) => {
    const [n, ...keys] = way.split('.'), value = keys.reduce((o, k) => o?.[k], answers[n - 1]);
    if (value === undefined || value === null) throw new Error(`answer ${n} has no ${keys.join('.')}${answers[n - 1] ? ` (status ${answers[n - 1].status})` : ''}`);
    return value;
  };
  if (typeof x === 'string') { const whole = /^\{\{\s*([\w.-]+)\s*\}\}$/.exec(x); return whole ? look(whole[1]) : x.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, way) => { const v = look(way); return typeof v === 'object' ? JSON.stringify(v) : String(v); }); }
  if (Array.isArray(x)) return x.map((y) => filled(y, answers));
  return x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, filled(v, answers)])) : x;
}

async function ask(at, test, may) {
  // Each person of a test (`as`) has their own cookies. What the requests before were answered is kept: a sign-in that failed is seen there.
  const people = new Map(), answers = [], told = [], of = ({ as = '' }) => people.get(as) ?? people.set(as, new Map()).get(as);
  try {
    for (const r of test.before ?? []) { const x = await send(at, filled(r, answers), of(r), may), { status, body } = x; answers.push(x); told.push({ status, ...(status >= 400 && body ? { said: (typeof body === 'string' ? body : JSON.stringify(body)).slice(0, 400) } : {}) }); }
    const { holds, must, ...request } = test, result = await send(at, filled(request, answers), of(test), may);
    return { ...judge(holds, result, { status: result.status, body: result.body }, answers), ...(told.length ? { before: told } : {}) };
  } catch (e) { return { holds: null, why: `the request failed: ${e.cause?.code ?? e.message}`, ...(told.length ? { before: told } : {}) }; }
}

/**
 * The suspicions a request can show, asked of both versions: { base, head } are the addresses of two
 * copies that the wrkr started itself, never of anything else, since a request may save or delete. may: asked before each
 * request, throws when the copies may not be asked for anything more (gate.js).
 */
export async function proveRequests({ base, head, suspicions, may, log = () => {} }) {
  const out = [];
  for (const s of suspicions) {
    if (s.test?.kind !== 'request' || !s.test.holds || s.proof) { out.push(s); continue; }
    // One after the other: each copy has one state, and the next request meets what this one left.
    const [b, h] = await Promise.all([base ? ask(base, s.test, may) : { holds: null, why: 'there is no version before the change' }, ask(head, s.test, may)]);
    out.push({ ...s, proof: { verdict: decide(b, h), base: b, head: h } });
  }
  const n = out.filter((s, i) => s !== suspicions[i]).length;
  if (n) log(`  asked both versions ${n} request${n === 1 ? '' : 's'}`);
  return out;
}

/** One step of a test on a page, as runSteps knows it: `on` is what a person reads on the thing, or the key. */
const step = ({ do: what, on, value }) => ({ do: what, ...(what === 'goto' ? { path: on ?? value } : what === 'press' ? { key: on ?? value } : { text: on, label: on, value }) });
async function visit(side, { path = '/', steps = [], holds }) {
  const r = await runSteps(side, [{ do: 'goto', path }, ...steps.map(step)]);
  if (!r.ok) return { holds: null, why: `step ${r.failedAt} (${r.step?.do} ${r.step?.text ?? r.step?.key ?? r.step?.path ?? ''}) could not be done: ${r.error}` };
  const { path: at, title, lines, said } = r.after, { thrown, failed } = r.problems;
  return judge(holds, { path: at, title, lines, text: lines.join('\n'), said, thrown, failed }, { path: at, text: lines.join('\n').slice(0, 2000), ...(said.length ? { said } : {}), ...(thrown.length || failed.length ? { problems: [...thrown, ...failed] } : {}) });
}

/**
 * The suspicions only a page can show: { base, head } are the two sides of drive.js (base null when there is no version
 * before the change). test: { kind: 'page', path, steps: [{ do, on, value }], must, holds }; `holds` is asked of
 * result: { path, title, text, lines, said (by dialogs), thrown, failed (requests) }.
 */
export async function provePages({ base, head, suspicions, log = () => {} }) {
  const out = [];
  for (const s of suspicions) {
    if (s.test?.kind !== 'page' || !s.test.holds || s.proof) { out.push(s); continue; }
    const [b, h] = await Promise.all([base ? visit(base, s.test) : { holds: null, why: 'there is no version before the change' }, visit(head, s.test)]);
    out.push({ ...s, proof: { verdict: decide(b, h), base: b, head: h } });
  }
  const n = out.filter((s, i) => s !== suspicions[i]).length;
  if (n) log(`  tried ${n} suspicion${n === 1 ? '' : 's'} on the pages of both versions`);
  return out;
}

/**
 * suspicions: [{ file, ..., test: { kind: 'code', code, must, holds } }]. The code is in the language of the
 * file it is about (guests.js says how each runs it), `holds` always a JavaScript expression over `result`.
 * Those with another kind of test, or none, come back as they are. Returns the suspicions with `proof`: { verdict, base, head }.
 */
export async function prove({ root, mergeBase, suspicions, checkout = checkoutBase, log = () => {} }) {
  const mine = suspicions.filter((s) => s.test?.kind === 'code' && s.test.code && s.test.holds);
  if (!mine.length) return suspicions;
  const dir = join(tmpdir(), `wrkr-prove-${mergeBase.slice(0, 8)}-${randomBytes(3).toString('hex')}`);
  const co = checkout(root, mergeBase, dir, { log });
  const links = linkWorkspaceModules(root, co.dir);
  try {
    const proofs = new Map();
    // One process per test and side: a test that never returns takes no other with it.
    for (const s of mine) {
      const spoken = languageOf(s.file ?? ''), lang = SPOKEN.includes(spoken) ? spoken : 'ecma';
      const why = TEST_IS[lang] ? unable(lang, root) : `a test in ${lang} cannot be run yet`;
      if (why) { proofs.set(s, { verdict: 'open', base: { holds: null, why }, head: { holds: null, why } }); continue; }
      const calls = [{ probe: s.test.code, ...(lang === 'ecma' ? { holds: s.test.holds } : {}), inputs: ['[]'] }];
      const run = async (r) => {
        const [a, b] = await Promise.all([0, 1].map(async () => (await runSide({ root: r, home: root, lang, file: null, calls })).results[0]?.[0]));
        if (lang !== 'ecma') for (const x of [a, b]) if (x?.ok) { let said; try { said = judge(s.test.holds, plain(x.value)); } catch (e) { said = { holds: null, why: `the question to its answer failed: ${e.message}` }; } if (said.holds === null) x.unasked = { message: said.why }; else x.holds = said.holds; }
        return heard(a, b);
      };
      const [base, head] = [await run(co.dir), await run(root)];
      proofs.set(s, { verdict: decide(base, head), base, head });
    }
    log(`  proved: ${['broken', 'new', 'before', 'cleared', 'open'].map((v) => [v, [...proofs.values()].filter((p) => p.verdict === v).length]).filter(([, n]) => n).map(([v, n]) => `${n} ${v}`).join(', ')}`);
    return suspicions.map((s) => (proofs.has(s) ? { ...s, proof: proofs.get(s) } : s));
  } finally {
    // (The links first: a checkout removed with them inside takes the real folders along.)
    for (const l of links) try { unlinkSync(l); } catch { /* gone */ }
    co.remove?.();
  }
}

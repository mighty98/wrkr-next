// The one reading of a change. Review shows it, verify runs its tests, security asks it: the change is read once.
//
//   parts      the change cut along the code graph, each part with the code it works with (parts.js)
//   read       every part, one reader each: what should come out in every case, what does, where that differs
//   join       one reader over the whole: do the parts agree with each other and with what they work with
//   settle     one reader for the suspicions of a file: walks each test through the code, says who pays for it, when,
//              and how one gets there, and writes the test in a form a machine can run. It starts as soon as the parts
//              of its file are read; what the join adds is settled after it
//   again      where a run did not show it: that reader sees what came back and may correct the reason, once
//   sort       a run decides whether it happens, the reader how much it matters. Only a run or a line of code clears
//
// Every reader may look things up in the code graph and in git (lookup.js), so the cost follows what is open and not
// the size of the project.
//
// A suspicion that leaves here:
//   { file, line, title, why, change, severity, says, scenario, who, when, way, reached, walk, test, untested, proof? }
//   test  null, or { kind: 'code' | 'request' | 'page', ..., must, holds } as in engine/ARCHITECTURE.md
//   says  breaks   in ordinary use somebody gets a wrong result, loses something or gets in where they should not
//         less     nothing breaks, or only in an odd case; the author would change it all the same
//         noise    nobody would do anything about it; never shown
//         cleared  a run, or a line of code that is named, shows that it does not happen
//         open     not proven: neither shown nor cleared, or no way was found to get there
import { agentMode, callJSON, lookJSON } from '../review/src/model/llm.js';
import { hide, proving } from '../secrets/index.js';
import { LOOKUPS, lookUp } from './lookup.js';
import { Memory, readingsOf } from './memory.js';
import * as ask from './prompts.js';

/** Who answers: the model, or the coding agent that chooses its own. */
const who = (model) => (agentMode() ? process.env.WRKR_AGENT || process.env.WRKR_AGENT_CMD : model);
const ROOM = 400_000; // characters one reader can take in; a longer change is joined in stretches

/** At most n things at a time, whoever asks: a function that runs another when there is room. */
function atMost(n) {
  let busy = 0;
  const waiting = [];
  return async (fn) => {
    if (busy >= n) await new Promise((go) => waiting.push(go)); else busy++;
    try { return await fn(); } finally { if (waiting.length) waiting.shift()(); else busy--; }
  };
}

/** One call. A failure is written down and answered with null, except an agent that cannot run at all. */
async function heard(call, { ledger, stage, model, errors }) {
  const t0 = Date.now();
  try {
    const r = await call();
    if (r.json) return r;
    errors.push(new Error(r.refused ? 'the model declined the question' : 'the answer was cut short'));
  } catch (e) {
    if (e.agentFailed) throw e;
    errors.push(e);
    ledger.add({ stage, model, input: 0, output: 0, cache_read: 0, cache_write: 0, usd: 0, ms: Date.now() - t0, error: String(e.message || e).slice(0, 200) });
  }
  return null;
}

/** What a reader wrote about a part, as the reader of the whole gets it. */
const retold = (reading) => reading.units.map((u) => [
  `* ${u.name}: ${u.promise}`,
  ...u.counts_on.filter((c) => c.state !== 'holds').map((c) => `  counts on: ${c.what} (${c.state}; ${c.place})`),
  ...u.cases.map((c) => `  when ${c.when}: ${c.now}${c.fits ? '' : ` [should: ${c.ought}]`}`),
].join('\n')).join('\n');

/** Texts in stretches that fit one reader. */
export function stretches(texts, room = ROOM) {
  const out = [];
  let size = Infinity;
  for (const t of texts) { if (size + t.length > room) { out.push([]); size = 0; } out.at(-1).push(t); size += t.length; }
  return out;
}

const parsed = (t) => { try { return JSON.parse(t); } catch { return t; } };
const request = ({ as, method, path, headers, body }) => ({ ...(as ? { as } : {}), method, path, ...(headers ? { headers: parsed(headers) } : {}), ...(body ? { body: parsed(body) } : {}) });

/** The test as it is run: a request's headers and body are values, not text. */
export function runnable(run) {
  if (run?.kind !== 'request') return run ?? null;
  return { kind: 'request', ...request(run), ...(run.before.length ? { before: run.before.map(request) } : {}), must: run.must, holds: run.holds };
}

/** Is the line that is said to stop a suspicion really there? */
export function stops(repo, by) {
  const code = by?.code?.trim(), src = code ? repo.read(by.file, 'head') : null;
  // (a reader copies the line as it was shown: without the secret in it)
  return !!src && src.split('\n').some((l) => l.trim() === code || hide(l).trim() === code);
}

/**
 * What a suspicion comes to. A run decides whether it happens, the reader how much it matters. Where nothing ran, a
 * line of code that stops it clears it (`stopped`); an opinion clears nothing. Severity never decides, it only sorts.
 * What a run shows has happened, by whatever way. Where only a reader says so, somebody has to get there: what nobody
 * can reach is not proven, and what takes something out of the ordinary to reach is less than what people run into.
 * What was wrong before in the very same way is no reason to stop the change: worth a word where the change wrote the line, none of its
 * business elsewhere.
 */
export function sorted(s) {
  const ran = s.proof?.verdict, old = s.touched ? 'less' : 'noise';
  if (ran === 'broken' || ran === 'new') return s.kind === 'breaks' ? 'breaks' : 'less';
  if (ran === 'cleared') return 'cleared';
  if (ran === 'before') return old;
  if (s.happens === 'no') return s.stopped ? 'cleared' : 'open';
  if (s.happens !== 'yes') return 'open';
  if (s.reached === 'none') return 'open';
  if (s.meant === 'yes' || s.kind === 'noise') return 'noise';
  return s.before === 'same' ? old : s.kind === 'breaks' && s.reached !== 'ordinary' ? 'less' : s.kind;
}

/** Which entries of a list tell of the same mistake, by the word of who settled them (`same_as`), where they came to the same. */
export function alike(list) {
  const at = new Map(list.map((s, i) => [s.n, i]));
  return list.flatMap((s, i) => { const first = at.get(s.same_as); return first !== undefined && first !== i && list[first].says === s.says ? [[first + 1, i + 1]] : []; });
}

/** One entry for each mistake; the other places it was made at are listed with it. groups count from 1. */
export function joined(list, groups) {
  const root = list.map((_, i) => i), top = (i) => (root[i] === i ? i : top(root[i]));
  for (const g of groups) for (const n of g.slice(1)) if (list[g[0] - 1] && list[n - 1]) { const a = top(g[0] - 1), b = top(n - 1); root[Math.max(a, b)] = Math.min(a, b); }
  const out = new Map();
  list.forEach((x, i) => { const t = top(i), m = out.get(t); if (!m) out.set(t, { ...x, also: [] }); else if (x.file !== m.file || x.line !== m.line) m.also.push({ file: x.file, line: x.line }); });
  return [...out.values()].map(({ also, ...x }) => ({ ...x, ...(also.length ? { also, why: `${x.why} The same mistake is at ${also.map((a) => `${a.file}:${a.line}`).join(', ')}.` } : {}) }));
}

/** A suspicion whose reason the reader corrected after a run, ready to be run again; null when there is nothing new to run. */
export function corrected(s, again) {
  if (!again?.stands || !again.run) return null;
  const { proof, ...rest } = s;
  return { ...rest, title: again.title, why: again.why, change: again.change, test: runnable(again.run), first: { title: s.title, test: s.test, proof } };
}

const asText = (s, i) => `${i + 1}. ${s.file}:${s.line} ${s.wrong}\n   Start: ${s.test.start}\n   Do: ${s.test.do}\n   Must: ${s.test.must}\n   Gets: ${s.test.gets}${s.look_up ? `\n   To look up: ${s.look_up}` : ''}`;

/**
 * Readers may look anything up; at most so many calls at a time. looked() says how often they did. What was asked before
 * is not asked again (memory.js); `under` is what of `told` an earlier answer has to share to still count.
 */
function desk({ repo, told, under = told, models, ledger, effort = 'medium', concurrency = 12, errors = [] }) {
  const turn = atMost(concurrency), memory = new Memory(repo.root ? readingsOf(repo.root) : null);
  // a coding agent looks things up by itself: nobody knows what its answer rests on, so it is not kept
  const kept = agentMode() ? new Memory(null) : memory, rest = (stage, system, schema, model) => [stage, system, under, schema, who(model), effort];
  let looked = 0;
  return {
    looked: () => looked,
    memory,
    say: (stage, system, user, schema, maxTokens = 32000) => turn(() => heard(() => memory.answer(user, rest(stage, system, schema, models.ask), () => callJSON({ ledger, stage, model: models.ask, system: [`${system}\n\n${told}`], user, schema, effort, maxTokens })), { ledger, stage, model: models.ask, errors })),
    look: async (stage, model, system, user, schema, turns) => {
      const r = await turn(() => heard(() => kept.answer(user, rest(stage, system, schema, model), (run) => lookJSON({ ledger, stage, model, system: [`${system}\n\n${told}`], user, schema, tools: LOOKUPS, run, effort, maxTokens: 32000, turns }), (name, input) => lookUp(repo, name, input)), { ledger, stage, model, errors }));
      looked += r?.looked ?? 0;
      return r?.json ?? null;
    },
  };
}

/** Suspicions on their way: enter() takes them in, walk() has those of one file followed through the code, weigh() says what each came to. */
function settling({ repo, look, models, saw, touched = () => true, prove: run = null }) {
  const prove = proving(run);
  const suspicions = [], settled = new Map();
  const enter = (list) => { for (const s of list) { suspicions.push(s); s.n = suspicions.length; } return list; };
  const once = async (file, list) => {
    const user = `# THE SUSPICIONS\n${list.map(asText).join('\n\n')}\n\n# WHAT THE READERS SAW\n${saw(file, list) || '(nothing more)'}`;
    // a lookup or two for each suspicion, and some to find the way
    const r = await look('settle', models.judge, ask.SETTLE, user, ask.SETTLE_SCHEMA, 8 + list.length);
    // they are numbered for this reader alone, so that one more suspicion elsewhere does not make it another question
    for (const x of r?.settled ?? []) if (list[x.n - 1]) settled.set(list[x.n - 1].n, { ...x, n: list[x.n - 1].n, same_as: list[x.same_as - 1]?.n ?? null });
  };
  const walk = async (file, list) => {
    if (!list.length) return;
    await once(file, list);
    // a long list is sometimes answered in part: what was left out is asked once more
    const left = list.filter((s) => !settled.has(s.n));
    if (left.length && left.length < list.length) await once(file, left);
  };
  const weigh = async () => {
    let all = suspicions.map((s) => {
      const base = { n: s.n, file: s.file, line: s.line, touched: touched(s), scenario: `${s.test.do} It must be so that: ${s.test.must} It is: ${s.test.gets}`, happens: 'unclear', test: null };
      const x = settled.get(s.n);
      if (!x) return { ...base, title: s.wrong, why: s.wrong, change: '', severity: 'low', kind: 'noise', who: '', when: '', way: '', reached: 'none', walk: [], untested: 'Nobody settled it.', unsettled: true };
      const { run, stopped_by, ...rest } = x;
      return { ...base, ...rest, ...(stops(repo, stopped_by) ? { stopped: stopped_by } : {}), test: runnable(run), untested: run ? null : x.untested || 'No test was written.' };
    });
    if (prove) {
      all = await prove(all);
      // the run did not show it: one more try for the reader who wrote the test, with what came back in hand
      const second = await Promise.all(all.map(async (s) => {
        // (wrong before as well, where the reader says that the change brought it: one of the two is mistaken)
        if (!(['cleared', 'open'].includes(s.proof?.verdict) || (s.proof?.verdict === 'before' && s.before === 'new')) || s.stopped) return null;
        const user = `# THE SUSPICION\n${s.file}:${s.line} ${s.title}\n${s.why}\n\n# THE TEST\n${JSON.stringify(s.test, null, 1)}\n\n# WHAT CAME BACK\nBefore the change: ${JSON.stringify(s.proof.base)}\nAfter the change: ${JSON.stringify(s.proof.head)}\n\n# WHAT THE READERS SAW\n${saw(s.file, [suspicions[s.n - 1]]) || '(nothing more)'}`;
        return corrected(s, await look('again', models.judge, ask.AGAIN, user, ask.AGAIN_SCHEMA, 8));
      }));
      const tried = await prove(second.filter(Boolean)), of = new Map(tried.map((s) => [s.n, s]));
      all = all.map((s) => of.get(s.n) ?? s);
    }
    return all.map((s) => ({ ...s, says: sorted(s) }));
  };
  return { enter, walk, weigh };
}

/**
 * What suspicions come to: one reader for those of a file walks each through the code, with lookups, and writes a test;
 * a run decides where one can be made. Whoever suspects something hands it in here: the readers of a change, and the
 * engine that follows data through the code (security).
 * @param suspicions [{ file, line, wrong, test: { start, do, must, gets }, look_up }]
 * @param saw (file, suspicions) => the code its reader starts from; @param told what is being read, told to every reader
 * @returns { settled: each with `says` and what it rests on, in order; looked: lookups made }
 */
export async function settle({ repo, suspicions, saw, told, models, ledger, effort, concurrency, prove, touched }) {
  const { look, looked } = desk({ repo, told, models, ledger, effort, concurrency }), { enter, walk, weigh } = settling({ repo, look, models, saw, touched, prove }), files = new Map();
  for (const s of enter(suspicions)) files.set(s.file, [...(files.get(s.file) ?? []), s]);
  await Promise.all([...files].map(([file, list]) => walk(file, list)));
  return { settled: await weigh(), looked: looked() };
}

/**
 * Read a change.
 * @param parts from partsOf(); @param about what the change is, told to every reader; @param under what of it an earlier
 *   answer has to share to still count: not the list of the other files, which every push changes; @param prove runs the tests that
 *   can run: (suspicions) => the same with `proof` (cli/verify/prove.js). It runs code of the project, so only a caller
 *   that was asked to run the project gives it. @param onRead gets the readings as soon as every part is read
 * @returns { suspicions, readings, trace }: every suspicion with what it came to; readings[i] is of parts[i]
 */
export async function readChange({ repo, parts, about, under = about, models, ledger, effort, concurrency, prove = null, onRead = null }) {
  const errors = [], told = `# THE CHANGE\n${about}`, readings = parts.map(() => null);
  const { say, look, looked, memory } = desk({ repo, told, under, models, ledger, effort, concurrency, errors });
  const { enter, walk, weigh } = settling({
    repo, look, models, prove,
    touched: (s) => parts.some((p) => p.file === s.file && p.added.has(s.line)),
    saw: (file, list) => {
      const shown = new Set(list.map((s) => s.part).filter((i) => i >= 0));
      if (!shown.size) parts.forEach((p, i) => { if (p.file === file) shown.add(i); });
      return [...shown].map((i) => parts[i].text).join('\n\n====\n\n');
    },
  });

  // a file is settled as soon as all its parts are read, while the others are still being read
  const left = new Map(), going = [], start = (p) => { p.catch(() => {}); going.push(p); };   // one that fails is heard at the end
  for (const p of parts) left.set(p.file, (left.get(p.file) ?? 0) + 1);
  let raised = 0;
  await Promise.all(parts.map(async (p, i) => {
    readings[i] = await look('read', models.ask, ask.READ, p.text, ask.READ_SCHEMA, 3);
    raised += readings[i]?.suspicions.length ?? 0;
    left.set(p.file, left.get(p.file) - 1);
    if (!left.get(p.file)) start(walk(p.file, enter(parts.flatMap((q, k) => (q.file === p.file ? (readings[k]?.suspicions ?? []).map((s) => ({ ...s, part: k })) : [])))));
  }));
  // nothing answered: that is a failed reading, not a clean change
  if (parts.length && !readings.some(Boolean)) throw errors[0];
  onRead?.(readings);

  if (parts.length > 1) {
    const whole = stretches(parts.map((p, i) => `# PART ${i + 1}\n${p.changed}\n\n## what its reader wrote\n${readings[i] ? retold(readings[i]) : '(nobody read it)'}`)), more = new Map();
    for (const r of await Promise.all(whole.map((l) => look('join', models.ask, ask.JOIN, l.join('\n\n'), ask.JOIN_SCHEMA, 6)))) {
      for (const s of r?.suspicions ?? []) { raised++; more.set(s.file, [...(more.get(s.file) ?? []), { ...s, part: parts.findIndex((p) => p.file === s.file && p.lines.has(s.line)) }]); }
    }
    for (const [file, list] of more) start(walk(file, enter(list)));
  }
  await Promise.all(going);
  const all = await weigh();

  // one mistake is told once, with the other places it was made at under it
  const out = [];
  for (const says of ['noise', 'cleared', 'open', 'breaks', 'less']) {
    const l = all.filter((s) => s.says === says), told = alike(l), heads = l.map((_, i) => i + 1).filter((n) => !told.some(([, later]) => later === n));
    const same = heads.length > 1 && /^(breaks|less)$/.test(says) ? await say('same', ask.SAME, heads.map((n, i) => `${i + 1}. ${l[n - 1].file}:${l[n - 1].line} ${l[n - 1].title}\n   ${l[n - 1].why}`).join('\n'), ask.SAME_SCHEMA, 12000) : null;
    out.push(...joined(l, [...told, ...(same?.json.groups ?? []).map((g) => g.map((n) => heads[n - 1]))]));
  }
  const count = Object.fromEntries(['breaks', 'less', 'noise', 'cleared', 'open'].map((k) => [k, out.filter((s) => s.says === k).length]));
  memory.tidy();
  return { suspicions: out.map(({ n, same_as, ...s }) => s), readings, trace: { kept: memory.kept, parts: parts.length, read: readings.filter(Boolean).length, raised, looked: looked(), ran: all.filter((s) => s.proof).length, ...count, failed: errors.length } };
}

/** What the change does, file by file, and how risky it is, from what each part's reader said. */
export async function tell({ repo, parts, readings, about, models, ledger }) {
  const said = parts.flatMap((p, i) => (readings[i] ? [`- ${p.file}: ${readings[i].units.map((u) => `${u.name}: ${u.promise}`).join('; ')}`] : []));
  if (!said.length) return null;
  const model = models.judge, user = `# THE CHANGE\n${about}\n\n# ITS PARTS, AS THEIR READERS TOLD THEM\n${said.join('\n')}`;
  const memory = new Memory(repo?.root ? readingsOf(repo.root) : null);
  const r = await heard(() => memory.answer(user, ['summary', ask.SUMMARY, ask.SUMMARY_SCHEMA, who(model)], () => callJSON({ ledger, stage: 'summary', model, system: [ask.SUMMARY], user, schema: ask.SUMMARY_SCHEMA, effort: 'low', maxTokens: 8000 })), { ledger, stage: 'summary', model, errors: [] });
  if (!r) return null;
  const { summary, files, assessment: a } = r.json;
  return { summary, files: files.filter((x) => x.change.trim()).map((x) => ({ path: x.path, change: x.change.trim() })), assessment: { ...a, effort: Math.max(1, Math.min(5, Math.round(a.effort))), labels: a.labels.map((l) => l.toLowerCase().trim().replace(/\s+/g, '-')).filter(Boolean) } };
}

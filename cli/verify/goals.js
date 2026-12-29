// The changed lines as places to get to, on the page as it is walked.
//
// line.js says which step is the next one to a line; reach.js does steps and knows the states they lead to. Here the two
// meet: what can be done on the page is put as steps (a form is its fields and its button, for a person fills in one
// after the other), and what the graph asks is asked of the running page (questions.js).
import { Pursuit, outcome, partsOf, parting } from './line.js';
import { Play } from './whole.js';
import { Trial, wholeOf } from './trial.js';
import { alive, keyOf, literal, meets, wanted } from './wish.js';
import { forkOf } from './forks.js';

const short = (s, n = 90) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const heard = (ears = []) => ears.map(({ at, to }) => { const [, path, from] = /^(.*):(\d+):\d+$/.exec(at); return { path, from: Number(from), to }; });
const KEYS = new Set(['keydown', 'keyup', 'keypress', 'submit']);
// What a page is told as it is left (HTML, "unloading documents"): nobody can ask it anything any more by then.
const LEFT = new Set(['beforeunload', 'pagehide', 'unload', 'visibilitychange']);

/** An action as a step, whichever of the two versions offers it. */
export const stepId = (a) => (a.no ? 'no: ' : '') + (a.kind === 'form' ? `send ${a.path}` : a.kind === 'type' || (a.kind === 'fill' && a.enter) ? `enter ${a.path}` : a.kind === 'fill' ? `fill ${a.path}` : a.kind === 'choose' ? `choose ${a.path} ${a.value}` : a.kind === 'reload' ? 'open' : `${a.kind} ${a.path}`);

/** What can be done (offers in reach.js) as steps to a line. list.keyboard: what hears keys wherever they
 * are pressed. samples(field): what is typed there when nothing better is known. */
export function stepsOf(list, samples) {
  const out = new Map(), put = (s) => { if (!out.has(s.id)) out.set(s.id, { at: [], reads: [], names: [], text: '', ...s, path: s.path ?? s.id.slice(s.id.indexOf(' ') + 1) }); };
  const typing = (path, f, more) => put({ id: `fill ${path}`, kind: 'type', text: f.label || f.text || f.name || '', names: [f.id, f.name, f.label, f.text].filter(Boolean), now: f.value ?? '', sample: samples(f), act: (value) => ({ id: `fill ${path} ${value}`, group: `fill ${path}`, kind: 'fill', path, text: f.label || f.text || f.placeholder || f.name || '', value: String(value), about: String(value), shown: true }), ...more });
  for (const a of list) {
    if (a.kind === 'reload') put({ id: 'open', kind: 'open', text: 'load the page again', act: () => a });
    else if (a.kind === 'back' || a.kind === 'fill') continue;
    else if (a.kind === 'type') {
      if (a.about !== undefined) continue;   // the same field with another word in it
      typing(a.path, { ...a.meta, id: '', name: a.name, text: a.text, value: a.now }, { at: heard(a.ears) });
      if ((a.ears ?? []).some((e) => KEYS.has(e.event))) put({ id: `enter ${a.path}`, kind: 'press', text: '', at: heard(a.ears.filter((e) => KEYS.has(e.event))), act: () => ({ id: `enter ${a.path}`, group: `enter ${a.path}`, kind: 'fill', path: a.path, text: a.text, enter: true, shown: true }) });
    } else if (a.kind === 'form') {
      if (a.about !== undefined) continue;
      const sent = heard(a.ears), id = stepId(a);
      // sent as it stands; what is still empty is filled in first, or the browser would not send it
      put({ id, kind: 'press', text: a.form.submit?.text ?? '', at: sent, fills: a.form.fields.filter((f) => !f.value && typeof a.values[f.path] === 'string').map((f) => [`fill ${f.path}`, a.values[f.path]]),
        act: () => ({ ...a, id, group: id, values: Object.fromEntries(a.form.fields.map((f) => [f.path, f.type === 'checkbox' || f.type === 'radio' ? (f.checked ? undefined : a.values[f.path] === true ? true : undefined) : f.value ? undefined : a.values[f.path]])) }) });
      for (const f of a.form.fields) {
        const at = heard(f.ears);
        if (f.type === 'checkbox' || f.type === 'radio') put({ id: `click ${f.path}`, kind: 'toggle', text: f.label || f.name || '', names: [f.id, f.name].filter(Boolean), at, reads: sent, act: () => ({ id: `click ${f.path}`, group: `click ${f.path}`, kind: 'click', path: f.path, text: f.label || f.name || '', shown: true }) });
        else if (f.type === 'select') for (const o of f.options ?? []) { if (!o.disabled && o.value !== f.value) put({ id: `choose ${f.path} ${o.value}`, kind: 'choose', value: o.value, text: o.text, names: [f.id, f.name].filter(Boolean), at, reads: sent, act: () => ({ id: `choose ${f.path} ${o.value}`, group: `choose ${f.path}`, kind: 'choose', path: f.path, text: f.label || f.name || '', value: o.value, about: o.text || o.value, shown: true }) }); }
        else typing(f.path, f, { at, reads: sent });
      }
    } else put({ id: stepId(a), kind: a.kind === 'choose' ? 'choose' : a.choice ? 'toggle' : 'press', text: a.text, at: heard(a.ears), ...(a.kind === 'choose' ? { value: a.value } : {}), act: () => a });
  }
  // Whatever the page as a whole hears of the keyboard: any key can be pressed.
  for (const at of heard(list.keyboard)) put({ id: `key ${at.path}:${at.from}`, kind: 'key', text: 'a key', at: [at], sample: ['a'], act: (k) => ({ id: `keys key ${k}`, group: `keys ${at.path}:${at.from}`, kind: 'keys', path: `key ${k}`, text: k, keys: [k], shown: true }) });
  return [...out.values()];
}

/**
 * Get to the changed lines that have not run yet, one after another.
 * places: [{ path, line }]; reach: what the graph says of the old version (engine/graph/reaches); questions: what is asked of
 * the page that runs it. walker: { list(): what can be done now, told(): the answers, as held.js gives them, stood(): the
 * answers where the last step began, perform(action, why): could it be done, other(): what was done instead that nobody had done yet, or null, ran(place), near(place),
 * kept(names): how what is kept stands, for the address the page has: with the same a page opens the same way; names: only what is kept under these, whatever the address. state(): which state the page is in,
 * just(place): did it run in the last step, shown(place): was a difference seen that came through it, loaded(path): did a page
 * use this file, left() }.
 * further: go on, when the lines have run, for what decides behind them (`behind` of the graph) until it came out both ways;
 * walker.met(key): which ways it went, by the browser's count, where the versions were compared (forks.js).
 * changed: { at(place): what the line says in both versions, or null, questions: what asks the pages of the new version, empty: a window with nothing of the app in it (trial.js), ask: who is asked for inputs with which two versions differ that gave the same (ai.js, apart), or null }.
 * before(path): the text of a file in the other version, or null: a `try` that is the same in both asks whether the world fails, not what the change did.
 * walker.whole(key, now): every value something was seen to have, as code.
 * Gives of each line [{ path, line, ran, known, over, acted, begins, needs: [text] }]: did it run, is a way to it known, was there no time
 * left, was what the way begins with done, what is that, and what stood in the way. And of a line that ran, `unmet`: the
 * conditions behind it that never came out one way, [{ code, path, line, to, of, is, over, dear, unknown }], of: what kind of condition (engine/graph/reaches), over: the walk came to its limit first, dear: what it would take, unknown: why nobody can say whether it did (forks.js, DARK).
 */
export async function pursue(places, { reach, questions, changed = null, before = () => null, further = false, walker, samples, log = () => {} }) {
  const out = [];
  let list = null, steps = [], told = null, answers = new Map();
  const offers = () => { const now = walker.list(); if (now !== list) { list = now; steps = stepsOf(now ?? [], samples); } return steps; };
  const put = new Set();
  const page = {
    offers, near: walker.near, ...(walker.kept ? { kept: (names) => `${walker.kept(names)} ${put.size}` } : {}), state: walker.state, ran: walker.ran, get most() { return walker.most; },
    typed: () => new Map(offers().filter((s) => s.now !== undefined).map((s) => [s.id, s.now])),
    asked: () => { const now = walker.told(); if (now && now !== told) { told = now; answers = new Map([...now, ...(walker.toldNow?.() ?? []).map(([k, ...x]) => [`now ${k}`, ...x])].map(([k, value, live, anew]) => [k, { value, live, anew }])); } return answers; },
    stood: () => new Map((walker.stood?.() ?? []).map(([k, value]) => [k, { value }])),
    ask: (nodes) => { for (const n of nodes) put.add(`${!!n.now} ${keyOf(n)}`); questions.add(nodes.filter((n) => !n.now)); changed?.questions.add(nodes.filter((n) => n.now).map(({ now: _, ...n }) => n)); },
    do: async (step, value, why) => walker.left() && !!step.act && walker.perform(step.act(value), why),
    // (The step as it was offered before it was done: what hears it, and what it is, are known of it like of any other.)
    other: async () => { const had = offers(), a = walker.left() && await walker.other(); return a ? had.find((s) => s.id === stepId(a)) ?? { id: stepId(a), path: a.path, kind: 'press', text: a.text ?? '', at: [], reads: [], names: [] } : null; },
  };
  const known = (n) => literal(n) ?? page.asked().get(keyOf(n)) ?? null;
  /** Did the line just run with values for which the two are different, or was a difference seen that came through it? */
  const apart = ([was, now], p) => walker.shown(p) || (walker.just(p) && !!known(was) && !!known(now) && JSON.stringify(known(was).value) !== JSON.stringify(known(now).value));
  const pursuit = new Pursuit(reach, page, { log });
  /** Go for something; and what was not done again on the way to it, for whatever comes of it. */
  const go = async (...x) => { pursuit.spared.clear(); const r = await pursuit.to(...x); return { ...r, spared: [...pursuit.spared] }; };
  // Everything that is known to be asked is asked from the first page on: what a page had when it opened is seen by then.
  for (const p of places) { const { inside, ways } = pursuit.ways(p); page.ask([...inside, ...ways.flatMap((w) => w.needs)].filter((n) => n.of !== 'throws').flatMap((n) => partsOf(n.test))); }
  // And with which values the old and the new code of a line give something else: what they read is asked for as a whole.
  const pairs = new Map(changed ? places.map((p) => { const x = changed.at(p), play = Play.of(x?.whole); if (x && !x.was) { const [was, now] = play.at; return [p, { was, now, unasked: true, only: true, part: false, there: { path: now.path, line: now.line, to: now.endLine }, trial: null, play, spans: {} }]; } return [p, x && { play, ...(x.test ? { was: alive(x.test.was), now: alive(x.test.now) } : { was: x.was, now: x.now, unasked: true }), part: !!x.test?.part, there: { path: x.now.path, line: x.now.line, to: x.now.endLine ?? x.now.line }, trial: Trial.of(x.formula), spans: { trial: x.formula?.span, own: x.span } }]; }).filter(([, x]) => x) : []);
  const asIs = ({ whole: _, ...r }) => (r.now ? inNew(alive(r)) : alive(r));
  page.ask([...pairs.values()].flatMap((x) => [...(x.trial?.reads ?? []).flatMap((r) => [r, ...partsOf(asIs(r))]), ...x.play?.reads ?? []]));
  // (Both versions are asked the same, also the one whose conditions nobody follows here.)
  const all = new Map(places.map((p) => [p, (reach.behind?.(p.path, p.line, before(p.path)) ?? []).filter((n) => { if (n.of === 'throws') questions.tries?.[n.stands ? 'around' : 'changed'].add(forkOf(n)); return !n.stands; }).map((n) => ({ ...n, key: keyOf(n.test), fork: forkOf(n), test: alive(n.test), whole: n.test }))])), behind = further ? all : new Map(), asked = (n) => n.plain && n.of !== 'throws' && !questions.refused?.has(n.key), met = (n, is) => !!walker.met(n.fork)?.has(is);
  questions.watch([...all.values()].flat().map((n) => ({ test: n.whole, of: n.of })));
  page.ask([...all.values()].flat().filter(asked).flatMap((n) => [...partsOf(n.whole), ...partsOf(n.test)]));
  /** What was never met: lines that did not run, and conditions behind them that came out one way only. */
  const open = () => places.filter((p) => !walker.ran(p)).length + [...behind.values()].flat().filter((n) => asked(n) && ![true, false].every((is) => met(n, is))).length;
  // How often a changed place was judged, and with how many values: what the page showed since may say more.
  const judged = new Map(), seen = new Set();
  /** again: after everything else was tried. Nothing is gone for once more; what has run since then, or was seen with more values, is judged by them. */
  return Object.assign(async (again = false) => {
    if (again) for (const x of out.filter((e) => e.ran === false && !e.there && walker.ran(e) > 0)) out.splice(out.indexOf(x), 1);
    const lost = new Map();   // lines of one place ask the same: what did not lead to the first does not lead to the next, for the same reason
    if (!again) for (const p of places) {
      const { ways, inside } = pursuit.ways(p), as = JSON.stringify([p.path, ...ways.map((w) => [keyOf(w.start), w.needs.map(keyOf)]), inside.map(keyOf)]);
      if (walker.ran(p) > 0 || !(ways.length || walker.loaded(p.path))) continue;
      if (lost.has(as)) { out.push({ ...lost.get(as), ...p }); continue; }
      const r = await go(p);
      const over = !r.ran && !walker.left();
      out.push({ ...p, ran: r.ran, known: r.known, over, acted: !!r.acted, ...(!r.ran && ways.length && ways.every((w) => LEFT.has(w.start.event)) ? { leaving: ways[0].start.event } : {}), ...(!r.ran && r.spared.length ? { spared: r.spared } : {}), begins: ways[0] ? `${ways[0].start.event === 'load' ? 'the page being opened' : ways[0].start.event} (${ways[0].start.path}:${ways[0].start.line})` : null, needs: r.ran ? [] : needsOf(r, p, pursuit, over) });
      if (!r.ran) lost.set(as, out.at(-1));
    }
    // It ran; but did it run with values for which the old and the new code give something different? Where that can be worked
    // out, the page is taken to such values; where they give the same for every value tried, there is nothing to go for. Where
    // it cannot be worked out, another value may give another result, and nobody knows which.
    const had = (r) => walker.whole(wholeOf(r), !!r.now), named = new Map();
    // (All of them in one question.)
    if (changed?.ask) {
      const same = new Map();
      for (const [p, x] of pairs) {
        const k = keyOf(x.was), got = x.trial && !same.has(k) && !judged.has(k) && walker.ran(p) > 0 && !walker.shown(p) && await x.trial.run(changed.empty, had);
        if (got && !got.ways.length && !got.all && got.values.length) same.set(k, { ...x.trial.said, reads: got.values.map((v) => ({ code: v.node.code, seen: v.tried.filter(([, f]) => f === 'met').map(([t]) => short(t, 200)).slice(0, 5) })) });
      }
      if (same.size && walker.left()) try { const l = await changed.ask([...same.values()]); [...same.keys()].forEach((k, i) => named.set(k, l[i])); log(`  the AI named ${l.flat().length} inputs for ${same.size} changed place${same.size === 1 ? '' : 's'} that gave the same; each is run`); } catch (e) { log(`  the AI could not be asked for inputs that tell the two versions apart: ${short(e.message, 160)}`); }
    }
    // The function around it, old and new, run by itself: where what is another there could not be settled alone. It is asked once.
    const played = new Map(), whole = async (x) => {
      if (!x.play) return null;
      const id = JSON.stringify([x.there.path, x.play.span]);
      if (!played.has(id)) { const got = await x.play.run(changed.empty, had), r = got && found(got); log(`  ${x.there.path}:${x.play.at[1].line} as a whole function: ${!got ? 'not to be run' : got.ways.length ? `another thing when ${short(r.at, 160)}` : got.lost ? `nobody knows ${short(got.lost, 120)}` : r.settled ? `the same in ${r.none} tries` : `the same in ${r.none} tries, but ${short(r.lacks, 160)}`}`); played.set(id, r); }
      return played.get(id);
    };
    for (const [p, x] of pairs) {
      const k = walker.ran(p) > 0 && `${x.only ? 'whole ' : ''}${keyOf(x.was)}`;
      const old = judged.get(k), many = [...x.trial?.reads ?? [], ...x.play?.reads ?? []].reduce((n, r) => n + (had(r)?.length ?? 0), 0);
      if (!k || old?.sure || old?.many === many || (old && !again)) continue;
      if (old) out.splice(out.indexOf(old.said), 1);
      const say = (apart, more) => { const said = { ...p, ran: true, apart, there: x.there, was: short(x.was.code), now: short(x.now.code), ...more, needs: [] }; out.push(said); judged.set(k, { said, many, sure: apart || !said.parts || !!said.parts.settled || said.parts.same !== undefined }); };
      // (Two constants are the same for good, or never; of what they are only a part of, nobody knows.)
      if (literal(x.was) && literal(x.now)) { const same = Object.is(literal(x.was).value, literal(x.now).value); say(!same && !x.part, same ? { parts: { same }, span: x.spans.own } : x.part ? { parts: { unknown: 'whole' } } : {}); continue; }
      const pair = [x.was, inNew(x.now)], got = walker.shown(p) ? null : await x.trial?.run(changed.empty, had, named.get(k)) ?? null;
      const wish = ({ node, code, plain, value }) => { const n = asIs(node); return plain ? { value: n, op: '===', than: value } : code === '[]' ? { value: n, op: 'none' } : { value: n, op: '!==', than: known(n)?.value, any: true }; }, ways = got?.ways.filter((w) => !w.some((v) => v.code === 'NaN')).map((w) => w.map(wish));   // (nothing a person puts in is "no number": what could make one of it nobody works out here, so it is said and not gone for)
      const there = () => !!ways?.some((w) => w.every((v) => !v.any && known(v.value) && meets(v, known(v.value).value))), part = got ? !!x.trial.part : x.part, so = () => (!x.unasked && !(got && x.part) && apart(pair, p)) || walker.shown(p) || (walker.just(p) && there());
      const other = (know) => (x.unasked ? [] : pair.filter((n) => !literal(n) && know(n)).map((n) => [{ value: n, op: '!==', than: know(n).value, any: true }]));
      // (What is only a part of something may be another and the whole the same: that leads there, and shows nothing.)
      const r = walker.shown(p) || ways?.some((w) => !w.length) ? { ran: true } : (ways ? ways.length : !x.unasked) ? await go(p, [], null, parting(x.was, ways ? ways.flatMap((w) => w.map((v) => v.value)) : pair, ways ? () => ways : other, so)) : { ran: false };
      if (part && r.ran && !walker.shown(p)) r.ran = false;
      const parts = r.ran ? null : part && !(got && !got.ways.length) ? { unknown: 'whole' } : got ? found(got) : { unknown: x.unasked ? 'both' : 'values' }, done = parts && !parts.settled && !parts.at ? await whole(x) : null;
      say(r.ran, { over: !r.ran && !walker.left(), ...(!r.ran && r.spared?.length ? { spared: r.spared } : {}), ...(r.ran ? {} : done && (done.settled || done.at || parts.unknown) ? { parts: { ...done, whole: true }, ...(done.settled ? { span: x.play.span } : {}) } : { parts, ...(got ? { span: x.spans.trial } : {}) }) });
    }
    // What it calls, and what stands on it, asks something: with the one answer it gave the same, with the other nobody knows.
    const tried = new Set();
    for (const [p, l] of behind) {
      if (seen.has(p) || !(walker.ran(p) > 0) || walker.shown(p)) continue;
      seen.add(p);
      const unmet = [], spared = new Set();
      // (A way the count cannot prove is gone for as well, as far as the page says that it is so: there may be a difference. It is named as not known all the same.)
      const code = (n) => ({ code: short(n.code), path: n.path, line: n.line, to: n.endLine, ...(n.of ? { of: n.of } : {}) });
      for (const n of l) for (const is of [true, false]) {
        const so = () => met(n, is), id = `${n.fork} ${is}`, proven = () => questions.tells(n.fork).ways.includes(is), there = () => so() || (!proven() && wanted({ ...n, is }, known).some((w) => !w.length));
        if (asked(n) && !there() && !tried.has(id) && walker.left()) { tried.add(id); const r = await go(p, [], null, outcome(n, is, there)); if (!so()) for (const x of r.spared) spared.add(x); }
        if (!so()) unmet.push({ ...code(n), is, ...(proven() ? {} : { unknown: questions.tells(n.fork).why }), ...(walker.left() ? {} : { over: true }), ...(partsOf(n.test).map((x) => pursuit.dear.get(keyOf(x))).find(Boolean) ? { dear: partsOf(n.test).map((x) => pursuit.dear.get(keyOf(x))).find(Boolean) } : {}) });
      }
      if (!walker.shown(p)) out.push({ ...p, ran: true, unmet, ...(spared.size ? { spared: [...spared] } : {}), needs: [] });
    }
    return out;
  }, { open });
}
const FROM = { met: 'met', named: 'named by the AI', code: 'from the code', near: 'next to these' };
/**
 * What trying the two gave, in words. { at }: where they part, and with what else; or { none, with, stopped, all, settled, lacks }: that they did not, in how
 * many tries, with which values, was the time over before all of these were tried together, and were these all there are,
 * as with yes and no. settled promises this and no more: the same in so many tries, with the values the app had and those next to them; each thing had more than one, whatever
 * is read of one gave something at least once, and whatever the two ask came out both ways; nor on anything that was not given to them (`outside`, VALUES in trial.js); of whole functions (whole.js) also not on something nobody has (`lost`), and they did not fail with
 * everything (`none`); else `lacks` says what is missing for that.
 */
export function found({ ways: [first], lost = null, outside = null, none = false, chances = [], tried, all, over, each, values, one = [], bare = [], asked = [] }) {
  const said = (l) => (l.length > 1 ? `${l.slice(0, -1).join(', ')} and ${l.at(-1)}` : l[0]), few = (l, n) => (l.length > n ? [...l.slice(0, n), `${l.length - n} more`] : l);
  // (The others stood as they were: with another value there they may be the same.)
  if (first) { const is = (x, t, n) => `\`${short(x.node.code)}\` is ${short(t, n)}`, rest = values.filter((v) => !first.some((x) => x.node === v.node)); return { at: [first.map((x) => is(x, x.code)).join(' and '), rest.map((v) => is(v, v.now, 30)).join(' and ')].filter(Boolean).join(' while ') || 'it runs' }; }
  const from = (l) => Object.entries(FROM).flatMap(([k, t]) => { const its = l.filter(([, f]) => f === k).map(([v]) => short(v, 30)); return its.length ? [`${said(few(its, 4))} (${t})`] : []; }).join(', ');
  const lacks = [...(lost ? [`nobody knows ${lost}`] : outside ? [`nobody knows ${outside}`] : []), ...(none && !lost ? ['it failed each time'] : []), ...bare.map((n) => `\`${short(n.code)}\` never gave anything`), ...asked.filter((a) => a.key !== undefined).map((a) => `\`${short(a.text)}\` never gave anything${a.key === null ? '' : ` for ${short(JSON.stringify(a.key), 40)}`}`), ...(all ? [] : [...one.map((n) => `only one value is known for \`${short(n.code)}\``), ...asked.filter((a) => a.key === undefined).map((a) => `\`${short(a.text)}\` never ${a.of === 'runs' ? 'ran' : a.of === 'list' ? (a.is ? 'had anything in it' : 'was empty') : a.of === 'there' ? (a.is ? 'was there' : 'was missing') : `came out ${a.is}`}`), ...(each || one.length ? [] : ['the time was over before each was tried'])])];
  return { none: tried, with: said([...values.map((v) => `\`${short(v.node.code)}\` as ${from(v.tried)}`), ...(chances.length ? [`chance as ${said(few(chances.map((c) => String(Number(c.toFixed(4)))), 6))}`] : [])]) || 'they read nothing', ...(over ? { stopped: true } : {}), ...(all ? { all: true } : {}), ...(lacks.length ? { lacks: said(few([...new Set(lacks)], 3)) } : { settled: true }) };
}
/** The same test, its places being those of the new version. */
const inNew = (n) => (n && typeof n === 'object' ? { ...n, now: true, ...(n.of ? { of: n.of.map(inNew) } : {}), ...(n.means ? { means: inNew(n.means) } : {}) } : n);

/**
 * What a line that did not run would need, one for each way to it: any of them would do. Each with what became of it: was
 * nothing on the page able to make it so, or was only some of what would do tried.
 */
function needsOf({ stuck, idle = [] }, place, pursuit, over) {
  const l = stuck.length ? stuck : idle.length ? [] : pursuit.lacks(place);
  const why = (n) => {
    const { typed, of, unmade, dear } = pursuit.tried(n);
    return over ? 'and nothing had made that so yet' : dear ? `which would take ${dear.times.toLocaleString('en')} times "${dear.text}"` : unmade ? `and no text was found that fits ${short(unmade, 60)}` : of > typed.length && typed.length ? `and only ${typed.length} of the ${of.toLocaleString('en')} values that would do were tried` : `and nothing on the page made that so${typed.length ? ` (tried: ${typed.slice(0, 3).map((x) => short(JSON.stringify(x), 40)).join(', ')}${typed.length > 3 ? ` and ${typed.length - 3} more` : ''})` : ''}`;
  };
  return l.length ? [...l.map((n) => `${said(n, pursuit)}, ${why(n)}`), ...idle.map(({ start: s, done }) => `it is begun by ${s.event === 'load' ? 'the page being opened' : s.event} (${s.path}:${s.line}), ${done ? 'which was done, and did not lead there' : over ? 'which had not been done yet' : 'and nothing on the page that could be used does that'}`)] : [];
}
/** What a line still needed, and what the page had there instead. */
function said(need, { know }) {
  const values = partsOf(need.test).filter((n) => !n.op && !literal(n)).map((n) => [n.code, know(n)]).filter(([, k]) => k).map(([code, k]) => `\`${short(code, 40)}\` was ${short(JSON.stringify(k.value), 40)}`);
  return `${need.of === 'list' ? `there is ${need.is ? 'something' : 'nothing'} in \`${short(need.code)}\`` : `\`${short(need.code)}\` is ${need.of === 'missing' ? (need.is ? 'missing' : 'there') : need.is ? 'true' : 'false'}`}${values.length ? ` (${[...new Set(values)].slice(0, 3).join(', ')})` : ''}`;
}

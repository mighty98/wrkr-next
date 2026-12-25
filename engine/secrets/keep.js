// What may be kept: before a text or an object is written to a disk or a database, or shown to people, somebody has to
// know that there is no secret in it. Where nobody knows it, that is the answer: "unknown", with a sentence for people.
//
//   mayKeep(value, from)        at once, without an AI: { is, value, hidden, open, clean, why }
//   askKeep(value, from, ask)   the same after a reader was asked about what nobody has judged
//
//   is      "clean"; "hidden": the secrets that are known have a word in their place; "unknown": so has what nobody judged
//   value   what may be kept, in all three cases (as JSON has it: what JSON has no form for is not in it)
//   hidden  [{ at, line, kind, says }]   where a secret stood and what it is, never the secret; `at` the names above it;
//                              `says` is what a reader called it, "real" or "example", where one was asked: a key of a known form is known without
//   open    [{ at, line }]         what nobody has judged
//   clean   the whole texts in it that are clean at each place where they stand: to be handed in again as `from.clean`
//   why     one sentence, '' when it is clean
//
//   from.path, from.whole   the file a text is from, and all of it
//   from.name               what the value is, said by the caller with ours`the answer to ${method} ${route}`: own words
//                           and a route the project's code has are told to the reader, and nothing else in it is. (An
//                           address that somebody called can hold a key, and a name nobody marked can be one)
//   from.sent               what we sent before this came back. A text of it that was clean is no news where it comes
//                           back whole under the same name, or as a sentence in another text: "postman" was a user, and
//                           under "pass" it is a password. One that was hidden or open stays so wherever it comes back
//   from.clean              the `clean` that was given for `sent` when it was looked at: a list for this computer or its database
//   from.wrote              names of fields that hold what we wrote ourselves, with all that is below them
//
// A field that whoever built the object said to be his own (said.js: vouch, fields) is no news either: that is known of
// this very value in this field, not of the name. The names of our own formats are ours as well.
//
// A name in the code clears a word in a file (index.js), and a name of a field here. It never clears a value under a
// field: "postgres" is a name in most code that has it for a password.
import { isOurs, named as ourName, ours, together } from './said.js';

/** A picture by its first bytes, as text: PNG, JPEG, GIF, WebP. Nobody reads what is in it. */
const PICTURE = /^(?:data:image\/|iVBORw0KGgo|\/9j\/|R0lGOD|UklGR)/;
/** One word: judged by the name it stands under. Several: each by itself. */
const MANY = /[^\s:=@][\s:=@]+[^\s:=@]/;
const LONG = 2_000_000, NAMED = 3;   // characters: of more nothing is looked at and nothing kept, which is said. Places a sentence names
const hiddenText = (n) => `[a hidden text of ${n} characters]`;
const EDGE = /[\s"'`<>()[\]{},;=:/@]/;
/** Whether two routes of names lead to the same field: an answer often has a name more around what was sent, or one less. */
const KEY = '\u0000the name of a field', alike = (a, b) => Array.isArray(a) && a.length > 0 && b.length > 0 && Array.from({ length: Math.min(a.length, b.length) }, (_, i) => a.at(-1 - i) === b.at(-1 - i)).every(Boolean);
/** Where a whole text stands in another: between spaces and signs, not as a piece of a longer word. */
function* standsIn(text, piece) {
  for (let i = -1; (i = text.indexOf(piece, i + 1)) >= 0;) {
    const end = i + piece.length, after = /^[.!?]*/.exec(text.slice(end, end + 4))[0].length;
    if ((i === 0 || EDGE.test(text[i - 1]) || EDGE.test(piece[0])) && (end + after >= text.length || EDGE.test(text[end + after]) || EDGE.test(piece.at(-1)))) yield [i, end];
  }
}
/** The same wherever no letter or number goes on: for what has to stay hidden. */
function* isIn(text, piece) {
  const more = /[\p{L}\p{N}]/u;
  for (let i = -1; (i = text.indexOf(piece, i + 1)) >= 0;) { const end = i + piece.length; if (!(i > 0 && more.test(text[i - 1]) && more.test(piece[0])) && !(end < text.length && more.test(text[end]) && more.test(piece.at(-1)))) yield [i, end]; }
}
const parsed = (text) => { if (!/^[{[]/.test(text)) return null; try { const v = JSON.parse(text); return v && typeof v === 'object' && JSON.stringify(v) === text ? v : null; } catch { return null; } };
/** As it will be written down: JSON. A file or a picture in it is no text. */
const FILE = '\u0000a file';
const asJson = (value) => { const t = JSON.stringify(value, function (k, v) { return ArrayBuffer.isView(this[k]) || this[k] instanceof ArrayBuffer ? FILE : v; }); return t === undefined ? null : t.length > LONG ? undefined : JSON.parse(t); };

/** @param own what the memory of secrets knows and does (index.js) */
export function keeping(own) {
  /** Every text of a value, each with what is to be said of it; `lines` is what a reader gets to see of the whole. */
  function view(value, from, sent) {
    // What a reader said holds for the very thing it was shown: in another answer the same field can hold a code to sign in with.
    const same = own.hash(['kept', from.name ?? '', from.path ? '' : JSON.stringify(value)].join('\n'));
    const lines = [''], cuts = [], list = [], leaves = [], wrote = new Set(from.wrote ?? []);
    const write = (t) => { const [first, ...rest] = t.split('\n'); lines[lines.length - 1] += first; lines.push(...rest); };
    /** @param at the names above it, as they may be told @param route the same names as they are @param wait nobody could tell what this is: the name it stands under is hidden, or one above that is not judged yet */
    function leaf(text, { at, key = false, mine = false, wait = false, field = false, place = at, nth = 0, route = [] }) {
      const put = (got) => { leaves.push(got); got.word = from.word ?? ((v) => hiddenText(v.length)); return got; };
      if (text === FILE || PICTURE.test(text)) { write('[a picture or a file]'); return put({ at, text, lines: [text], cuts: [], list: [], file: true }); }
      const file = !field && !key && from.path, name = file ? '' : field ? place.join('.') : from.name ?? '';
      const got = file ? own.look(text, from.path) : own.look(text, '', name, { desk: { said: new Set() }, strict: field });
      const one = (field || key) && !got.cuts.length && !MANY.test(text.trim()) && text.trim();
      // (a name cannot be told from a value that is used as one, `{ "links": { "[1: 12]": ... } }`: it is guessed like any word)
      let pieces = one ? [{ line: 0, from: 0, to: text.length, value: text, key: own.hash([own.ASKED, same, key ? `a name ${nth}` : 'a value', ...place].join('\n')), ...(key ? { word: 'prose' } : { each: true }) }] : got.list;
      if (!file && !one) pieces = pieces.map((p) => ({ ...p, word: p.word ?? 'prose', of: undefined, key: own.hash([same, ...place, `line ${p.line} ${p.from}`, key ? `a name ${nth}` : 'a value', p.key].join('\n')) }));
      const all = got.lines, starts = all.reduce((o, l) => [...o, o.at(-1) + l.length + 1], [0]);
      const good = [], bad = [];
      for (const [t, names] of sent.clean) if (!names || (field || key ? t === text.trim() && (key ? names.includes(KEY) : names.some((r) => alike(r, route))) : MANY.test(t))) for (const s of standsIn(text, t)) good.push(s);
      for (const t of sent.barred) for (const s of isIn(text, t)) bad.push(s);
      const first = lines.length - 1, col = lines[first].length;
      const cut = got.cuts.map((c) => ({ ...c, kind: c.w && (c.what || c.w.replace(/^\[|(?:, no\. \d+)?\]$/g, '')) }));
      pieces = pieces.flatMap((p) => {
        const v = p.value ?? all[p.line].slice(p.from, p.to), a = starts[p.line] + p.from, b = starts[p.line] + p.to, j = own.saidOf(p, v), h = own.held.get(v);
        const it = { ...p, v }, hid = (kind) => ({ ...it, is: 'hidden', kind, put: own.wordOf(v, kind) });
        if (bad.some(([x, y]) => x < b && a < y)) return [h ? hid(h.said?.is || h.kind) : { ...it, is: 'open', put: hiddenText(v.length) }];
        if (own.KIND[j?.says] || (h && j?.says !== 'none')) return [own.KIND[j?.says] ? { ...hid(own.KIND[j.says]), kind: j.is || own.KIND[j.says], says: j.says } : { ...hid(h.kind), kind: h.said?.is || h.kind }];
        if (mine || j?.says === 'none' || good.some(([x, y]) => x <= a && b <= y) || (key && (own.isName(v) || (ourName(v) && !h)))) {
          const inner = own.within(all[p.line], p).map(([from, to]) => { const s = all[p.line].slice(from, to), k = own.held.get(s); return { line: p.line, from, to, v: s, is: 'hidden', kind: k.said?.is || k.kind, put: own.wordOf(s, k.kind) }; });
          return inner.length ? inner : [{ ...it, is: 'clean' }];
        }
        return [{ ...it, is: 'open', wait }];
      });
      write(text);
      const shift = (p) => ({ ...p, line: p.line + first, from: p.from + (p.line ? 0 : col), to: p.to + (p.line ? 0 : col) });
      for (const c of cut) cuts.push(shift(c));
      for (const p of pieces) if (p.is !== 'clean') list.push(shift(p));
      return put({ at, text, named: key ? KEY : field ? route : null, lines: all, cuts: cut, list: pieces });
    }
    /** @param field it is what a field holds, and @param name that field, for the values of a list as well */
    function go(v, at, was, field, name = '') {
      const how = (typeof v === 'string' || typeof v === 'number') && isOurs(name, v) ? { ...was, mine: true } : was;
      if (v === null || typeof v === 'boolean') { write(String(v)); return v; }
      if (typeof v === 'number') { const l = leaf(String(v), { ...how, at, field }); return () => { const t = l.done; return t === String(v) ? v : t; }; }
      if (typeof v === 'string') {
        const inner = parsed(v);
        if (inner) { const got = go(inner, at, how, field, name); return () => JSON.stringify(built(got)); }
        write('"'); const l = v.trim() ? leaf(v, { ...how, at, field }) : null; if (!l) write(v); write('"'); return l ? () => l.done : v;
      }
      if (Array.isArray(v)) { write('[\n'); const out = v.map((x, i) => { const got = go(x, [...at, i], { ...how, place: [...(how.place ?? []), i] }, true, name); write(',\n'); return got; }); write(']'); return out; }
      write('{\n');
      const picture = v.type === 'base64' || v.type === 'image', out = Object.entries(v).map(([k, x], nth) => {
        const mine = how.mine || wrote.has(k);
        write('"'); const l = k.trim() ? leaf(k, { ...how, mine, at, place: how.place ?? [], key: true, nth, wait: false }) : null; write('": ');
        if (l) finish(l);
        const name = l ? l.done : k, hidden = l?.list.filter((p) => p.is !== 'clean') ?? [], later = how.later || hidden.some((p) => p.is === 'open' && !own.judged(p)), wait = later || hidden.length > 0;
        if (l) l.at = [...at, name];
        // (known by its number: a name reads otherwise once it is cleared, and is the same place)
        const place = [...(how.place ?? []), nth], route = [...(how.route ?? []), k];
        const got = picture && k === 'data' && typeof x === 'string' ? go(FILE, [...at, name], { mine, wait, later, place, route }, true) : go(x, [...at, name], { mine, wait, later, place, route }, true, k);
        write(',\n'); return [name, got];
      });
      write('}'); return new Map(out.map((e) => [e, e]));
    }
    let tree;
    if (typeof value === 'string' && !(!from.path && parsed(value))) { const l = leaf(value, { at: [] }); tree = () => l.done; } else tree = go(value, [], { mine: false, wait: false }, false);
    leaves.forEach(finish);
    return { lines, cuts, list, leaves, value: built(tree) };
  }
  /** A text with a word in the place of what is not clean. */
  function finish(l) {
    if (l.done !== undefined) return;
    if (l.file) { l.done = '[a picture or a file]'; return; }
    const lines = [...l.lines];
    for (const [n, marks] of Map.groupBy([...l.cuts.filter((c) => c.w), ...l.list.filter((p) => p.is !== 'clean').map((p) => ({ ...p, w: p.is === 'hidden' ? p.put : l.word(p.v) }))], (m) => m.line)) {
      let now = '', at = 0;
      for (const m of marks.sort((a, b) => a.from - b.from)) if (m.from >= at) { now += lines[n].slice(at, m.from) + m.w; at = m.to; }
      lines[n] = now + lines[n].slice(at);
    }
    l.done = lines.join('\n');
  }
  /** (Two names that are hidden can have the same word: the second gets a number.) */
  function built(t) {
    if (typeof t === 'function') return built(t());
    if (Array.isArray(t)) return t.map(built);
    if (!(t instanceof Map)) return t;
    const out = {};
    for (const [k, v] of t.values()) { let n = 1, name = k; while (Object.hasOwn(out, name)) name = `${k.replace(/\]$/, '')}, no. ${++n}]`; Object.defineProperty(out, name, { value: built(v), enumerable: true, writable: true, configurable: true }); }
    return out;
  }

  const whereIs = (e) => together([e.at.length ? e.at.join('.') : ours('the text'), ...(e.line ? [ours`line ${ours(String(e.line))}`] : [])], ', ');
  const places = (list, say = whereIs) => together([...list.slice(0, NAMED).map(say), ...(list.length > NAMED ? [ours(`${list.length - NAMED} more`)] : [])], '; ');
  /** What it comes to. */
  function said({ leaves, value }, barred) {
    const hidden = [], open = [], good = new Set(), bad = new Set(barred), seen = new Set();
    for (const l of leaves) {
      const line = (n) => (l.lines.length > 1 ? { line: n + 1 } : {}), add = (to, e) => { const k = JSON.stringify([to === open, e]); if (!seen.has(k)) { seen.add(k); to.push(e); } };
      if (l.file) { add(open, { at: l.at }); continue; }
      const cuts = l.cuts.filter((c) => c.w), not = l.list.filter((p) => p.is !== 'clean');
      const called = (v, j = own.held.get(v)?.said) => (own.KIND[j?.says] ? { says: j.says } : {});
      for (const c of cuts) { const v = l.lines[c.line].slice(c.from, c.to); add(hidden, { at: l.at, ...line(c.line), kind: c.kind, ...called(v) }); bad.add(v); }
      for (const p of not) { add(p.is === 'hidden' ? hidden : open, { at: l.at, ...line(p.line), ...(p.is === 'hidden' ? { kind: p.kind, ...called(p.v, p.says ? p : undefined) } : {}) }); bad.add(p.v); }
      (cuts.length || not.length ? bad : good).add(l.text.trim());
    }
    const why = [...(hidden.length ? [ours`Taken out: ${places(hidden, (h) => ours`${h.kind} (${whereIs(h)})`)}.`] : []), ...(open.length ? [ours`Nobody could tell yet whether a secret stands here: ${places(open)}.`] : [])];
    return { is: open.length ? 'unknown' : hidden.length ? 'hidden' : 'clean', value, hidden, open, clean: [...good].filter((t) => !bad.has(t)), why: together(why, ' '), bad };
  }
  const nothing = (why) => ({ is: 'unknown', value: null, hidden: [], open: [{ at: [] }], clean: [], why });
  /** What was sent, by what is known of it: which of its texts are clean, and which stay hidden or open. */
  function sentBy(from) {
    const clean = (Array.isArray(from.clean) ? from.clean : []).filter((t) => typeof t === 'string' && t.trim());
    const named = new Map(clean.map((t) => [t, []]));
    if (from.sent === undefined) return { clean: named, barred: [] };
    const plain = asJson(from.sent);
    if (plain === undefined) return { clean: new Map(), barred: [] };
    const seen = view(plain, { wrote: from.wrote }, { clean: clean.map((t) => [t, null]), barred: [] }), got = said(seen, []);
    named.clear();
    for (const t of got.clean) named.set(t, seen.leaves.filter((l) => l.text.trim() === t).map((l) => l.named));
    return { clean: named, barred: [...got.bad].filter((t) => /[\p{L}\p{N}]/u.test(t)) };
  }
  function start(value, from) {
    if (from.path && from.whole) own.learn(from.whole, from.path);
    const plain = asJson(value);
    if (plain === undefined) return null;
    const sent = sentBy(from);
    return () => view(plain, from, sent);
  }
  const TOO_LONG = ours('This is too long to look for secrets in it, so nothing of it is kept.'), BROKEN = ours('This has no form that can be looked at, so nothing of it is kept.'), SILENT = ours('The reader that was asked gave no answer.');
  const done = (got) => { const { bad: _, ...kept } = said(got, []); return kept; };
  function mayKeep(value, from = {}) {
    let see;
    try { see = start(value, from); } catch { return nothing(BROKEN); }
    return see ? done(see()) : nothing(TOO_LONG);
  }
  async function askKeep(value, from = {}, ask) {
    let see;
    try { see = start(value, from); } catch { return nothing(BROKEN); }
    if (!see) return nothing(TOO_LONG);
    try { await own.asked(() => { const v = see(); return { ...v, path: from.path ?? '', name: from.path ? '' : from.name ?? '' }; }, ask); } catch (error) { const got = done(see()); return { ...got, why: together([got.why, SILENT].filter(Boolean), ' '), failed: error }; }
    return done(see());
  }
  return { mayKeep, askKeep, view };
}

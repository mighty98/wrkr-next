// From a condition to what has to be another value, and to values that would do.
//
// The graph says what is asked on the way to a line (engine/graph/reaches): tests in code form, with the outcome that lets
// the way go on. The running page says what the values are now. Here the two meet: `wishes` gives, for a condition with
// the wrong outcome, which of its values has to change and how. Nothing is searched: a comparison says itself what would
// be on its other side, and a list that is asked whether it holds something is itself the list of what would do.

/** A place in the code as a key: the same for a value here and in the page. now: it stands in the new version, seen from the old one. */
export const keyOf = ({ path, line, col, endLine, endCol, now, way }) => `${now ? 'now ' : ''}${path}:${line}:${col}-${endLine}:${endCol}${way?.length ? ` ${way.join('.')}` : ''}`;

/**
 * A test as it is held against the page now: a parameter holds what the last call gave it, so in its place comes what is
 * handed over (`given`), which goes on living where it stands; `way` is what is taken out of it. A test with such a part is
 * `made` of its parts: what it came out as in the last call says nothing.
 */
export function alive(n) {
  let g = null;
  for (let x = n, way = []; x.given; x = x.given) { way = [...x.given.way ?? [], ...way]; if (x.given.plain) g = { ...x.given, way, code: n.code, given: undefined }; }
  if (g) return g;
  const of = n.of?.map((x) => (x && typeof x === 'object' ? alive(x) : x)), means = n.means && alive(n.means);
  return of?.some((x, i) => x !== n.of[i]) || means !== n.means ? { ...n, ...(of ? { of } : {}), ...(means ? { means } : {}), made: true } : n;
}

/** What a piece of code is that says its own value: { value }, else null. */
export function literal(n) {
  const [o] = n.from ?? [], c = String(n.code ?? '').trim();
  if (n.op || n.from?.length !== 1 || o.kind !== 'constant' || o.set) return null;
  const rx = /^\/((?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+)\/([a-z]*)$/.exec(c);
  if (rx) { try { return { value: new RegExp(rx[1], rx[2].replace(/[gy]/g, '')) }; } catch { return null; } }
  if (/^(["'`])[^]*\1$/.test(c) && !c.includes('${')) return { value: o.value ?? c.slice(1, -1) };
  if (/^-?[\d.][\d._a-fxob]*$/i.test(c)) return { value: Number(c.replace(/_/g, '')) };
  return { true: { value: true }, false: { value: false }, null: { value: null }, undefined: { value: undefined }, NaN: { value: NaN } }[c] ?? null;
}

const COMPARE = {
  '===': (a, b) => a === b, '!==': (a, b) => a !== b, '==': (a, b) => a == b, '!=': (a, b) => a != b,   // eslint-disable-line eqeqeq
  '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b,
};
const NOT = { '===': '!==', '!==': '===', '==': '!=', '!=': '==', '<': '>=', '<=': '>', '>': '<=', '>=': '<' };
const TURNED = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
const HOLDS = new Set(['includes', 'has']), FITS = new Set(['test', 'match', 'exec']);
export const listed = (l) => (l instanceof Map ? [...l.keys()] : l instanceof Set || Array.isArray(l) ? [...l] : typeof l === 'string' ? l : null);

/** Does a value do what a wish asks? */
export function meets({ op, than }, v) {
  if (op === 'some' || op === 'none') return (v?.length ?? v?.size ?? (v ? 1 : 0)) > 0 === (op === 'some');
  if (op === 'missing' || op === 'there') return (v === null || v === undefined) === (op === 'missing');
  if (op === 'true') return !!v;
  if (op === 'false') return !v;
  if (op === 'fits') return typeof v === 'string' && than.test(v);
  if (op === 'fits not') return typeof v !== 'string' || !than.test(v);
  if (op === 'holds' || op === 'holds not') { const l = listed(v); return l === null ? false : l.includes(than) === (op === 'holds'); }
  if (op === 'in' || op === 'not in') { const l = listed(than); return l === null ? false : l.includes(v) === (op === 'in'); }
  return COMPARE[op](v, than);
}

/**
 * What has to change for a test to come out as `is`: ways to get there, each a list of wishes { value, op, than }, all of
 * which have to come true; [[]] when it is so already. know(node) => { value } of what the page held there last, or null.
 * An empty list: nothing on it can be changed.
 */
export function wishes(test, is, know) {
  const now = know(test);
  if (now && !!now.value === is) return [[]];
  const all = (l) => l.reduce((out, w) => out.flatMap((a) => w.map((b) => [...a, ...b])), [[]]), any = (l) => { const f = l.flat(); return f.some((w) => !w.length) ? [[]] : f; };
  const { op, of = [] } = test;
  if (op === 'not') return wishes(of[0], !is, know);
  if (op === 'and' || op === 'or') return ((op === 'and') === is ? all : any)(of.map((x) => wishes(x, is, know)));
  const value = (n) => literal(n) ?? know(n), wish = (n, op, than) => (literal(n) ? [] : [[{ value: n, op, ...(than === undefined && !/^[!=]/.test(op) ? {} : { than }) }]]);
  if (COMPARE[op]) {
    const [a, b] = of, x = value(a), y = value(b), o = is ? op : NOT[op];
    if (x && y && COMPARE[op](x.value, y.value) === is) return [[]];
    // a place in a list held against a number asks whether it is in there, when "not found" (-1) and the first place differ in that
    if (a.op === 'call' && a.name === 'indexOf' && a.of?.length === 2 && y && COMPARE[op](-1, y.value) !== COMPARE[op](0, y.value)) return wishes({ ...a, name: 'includes' }, COMPARE[op](0, y.value) === is, know);
    return [...(y ? wish(a, o, y.value) : []), ...(x ? wish(b, TURNED[o] ?? o, x.value) : [])];
  }
  if (op === 'call' && of.length === 2) {
    const [a, b] = of, l = value(a), x = value(b);
    if (HOLDS.has(test.name) && l && listed(l.value) !== null) { if (x && meets({ op: 'in', than: l.value }, x.value) === is) return [[]]; return [...wish(b, is ? 'in' : 'not in', l.value), ...(x ? wish(a, is ? 'holds' : 'holds not', x.value) : [])]; }
    if (FITS.has(test.name)) { const [rx, t, at] = l?.value instanceof RegExp ? [l.value, x, b] : x?.value instanceof RegExp ? [x.value, l, a] : []; if (rx) { if (t && meets({ op: 'fits', than: rx }, t.value) === is) return [[]]; return wish(at, is ? 'fits' : 'fits not', rx); } }
  }
  // a name for a condition: `const ready = a > 0 && b > 0`
  if (test.means) return wishes(test.means, is, know);
  const lit = literal(test);
  if (lit) return !!lit.value === is ? [[]] : [];
  return [[{ value: test, op: is ? 'true' : 'false' }]];
}

/** What a need asks (engine/graph/reaches), as `wishes` has it: of a list that there is something in it, of a value that it is there. */
export function wanted({ test, is, of }, know) {
  const op = { list: ['none', 'some'], loop: ['none', 'some'], missing: ['there', 'missing'] }[of]?.[Number(is)];
  if (!op || (of === 'loop' && test.op)) return wishes(test, is, know);
  const now = know(test);
  return now && meets({ op }, now.value) ? [[]] : [[{ value: test, op }]];
}

/**
 * How what a page was asked came out, by what is asked of it: of a list whether there is something in it, of a value that may be
 * missing whether it is there, of a loop whether it went round at all (it ends each time it does). Else true or false.
 */
export const outcomeOf = (of, is) => ({ list: ['none', 'some'], loop: ['at once', true], missing: ['there', 'missing'] }[of]?.[Number(is)] ?? is);

const NUMBERS = [7, 11, 13, 17, 19];   // told apart from one another, from none and from one
/**
 * Values that would do for a wish, in the order they are worth trying; `now`: what is there, which says what kind of thing
 * is wanted; nth: another one than the last time, so that two fields filled for one condition are told apart.
 */
export function values({ op, than }, now, nth = 0) {
  const n = NUMBERS[nth % NUMBERS.length], text = `Sample ${nth + 1}`, texts = [String(n), text], kind = typeof (than ?? now);
  const other = (x) => (typeof x === 'number' ? [x + n] : typeof x === 'boolean' ? [!x] : typeof x === 'string' ? texts : [...texts, n, true]);
  // (Nothing says whether a text is to be a word or a number: a number is a text as well, and what reckons with it can.)
  const l = op === 'in' || op === 'not in' ? listed(than) : null;
  const some = {
    true: () => (typeof now === 'boolean' ? [true] : typeof now === 'number' ? [n] : typeof now === 'string' ? texts : [...texts, n, true]),
    some: () => [], none: () => [], there: () => [text, n], missing: () => [''],
    false: () => (typeof now === 'boolean' ? [false] : typeof now === 'number' ? [0] : ['']),
    fits: () => { const t = fitting(than); return t === null ? [] : [t]; },
    'fits not': () => ['', '?', text],
    holds: () => (typeof than === 'string' ? [`${text} ${than}`, than] : [than]), 'holds not': () => [text],
    in: () => (typeof l === 'string' ? [l] : [...new Set([l[nth % (l.length || 1)], ...l.slice(0, 3)])]),
    'not in': () => [...(typeof l?.[0] === 'number' ? [n] : []), text],
    '===': () => [than], '==': () => [than], '!==': () => other(than), '!=': () => other(than),
    '>': () => (kind === 'number' ? [than + n, than + 1] : [`${than}z`]), '>=': () => (kind === 'number' ? [than + n, than] : [than]),
    '<': () => (kind === 'number' ? [than - 1, than / 2] : ['']), '<=': () => (kind === 'number' ? [than, than - 1] : [than]),
  }[op]();
  return some.filter((v) => Array.isArray(now) || meets({ op, than }, v));
}

/** A character that one part of a pattern takes, as the pattern itself says: the plain ones first, then whatever there is. */
const one = (atom, flags) => {
  const rx = new RegExp(`^(?:${atom})$`, flags.replace(/[gym]/g, ''));
  for (const c of '7aA -_x.') if (rx.test(c)) return c;
  for (let i = 0x20; i <= 0x10ffff; i++) { if (i >= 0xd800 && i <= 0xdfff) continue; const c = String.fromCodePoint(i); if (rx.test(c)) return c; }
  return ['\n', '\t', '\r'].find((c) => rx.test(c)) ?? null;
};
/** A text that fits a pattern, or null when none was made. Made from the pattern itself, then asked of it. */
export function fitting(rx) {
  const s = rx.source, groups = [], names = new Map();
  let i = 0, ahead = [];   // ahead: what has to come from here on as well
  const take = (r) => { const m = r.exec(s.slice(i)); if (m) i += m[0].length; return m; };
  const either = () => {   // up to ')' or the end: the first of the alternatives that says something
    const alts = [row()]; while (s[i] === '|') { i++; alts.push(row()); }
    return alts.find((a) => a) ?? alts[0];
  };
  const group = () => {
    const look = take(/^\?(<?)([=!])/), name = look ? null : take(/^\?<([^>]+)>/), bare = look || name ? null : take(/^\?[^:]*:/), nth = look || bare ? null : groups.push('') - 1, got = either();
    i++;
    if (look) { if (!look[1] && look[2] === '=' && got !== null) ahead.push(got); return ''; }
    if (nth !== null) { groups[nth] = got; if (name) names.set(name[1], nth); }
    return got;
  };
  const row = () => {
    let out = '';
    while (i < s.length && s[i] !== '|' && s[i] !== ')') {
      if (take(/^(?:[$^]|\\[bB])/)) continue;
      const back = take(/^\\(?:([1-9]\d*)|k<([^>]+)>)/);
      const x = back ? groups[back[1] ? back[1] - 1 : names.get(back[2])] ?? '' : s[i] === '(' ? (i++, group()) : one(take(/^(?:\[(?:[^\]\\]|\\.)*\]|\\(?:x[\da-f]{2}|u\{[\da-f]+\}|u[\da-f]{4}|c[a-z]|p\{[^}]*\}|.)|[^])/i)[0], rx.flags);
      const q = take(/^(?:([*+?])|\{(\d+)(?:,(\d*))?\})\??/);
      out = x === null || out === null ? null : out + x.repeat(q?.[2] !== undefined ? Number(q[2]) : 1);
    }
    return out;
  };
  const made = either(), bare = new RegExp(s, rx.flags.replace(/[gy]/g, ''));
  return (made === null ? [] : [made, ahead.join('') + made, made + ahead.join(''), made.toUpperCase()]).concat('7', 'a').find((t) => bare.test(t)) ?? null;
}

/** What a test comes out as, or null when a value in it is not known. */
export function truth(test, know) {
  const l = literal(test) ?? know(test);
  if (l) return !!l.value;
  const { op, of = [] } = test, value = (n) => literal(n) ?? know(n);
  if (op === 'not') { const x = truth(of[0], know); return x === null ? null : !x; }
  if (op === 'and' || op === 'or') { const l = of.map((x) => truth(x, know)); return l.includes(op === 'or') ? op === 'or' : l.includes(null) ? null : op === 'and'; }
  if (COMPARE[op]) { const [a, b] = of.map(value); return a && b ? COMPARE[op](a.value, b.value) : null; }
  if (op === 'call') { const open = wishes(test, true, know); return open.some((w) => !w.length) ? true : open.some((w) => w.some((x) => x.value === test)) ? null : of.every(value) ? false : null; }   // (when all that can be wished for is the call itself, its parts do not say what it gives)
  return test.means ? truth(test.means, know) : null;
}

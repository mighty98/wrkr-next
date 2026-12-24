// What text an expression can be: fixed parts, and holes for what is only known when the program runs.
//
// A text is a list of parts: a string, or a hole { param? , of? }: the parameter that fills it (so that callers can be
// asked), or the end it leads to.

// what one question may cost; of more than that nothing is said
export const WAYS = 64;     // different texts one expression can be
const LOOKS = 2000;  // expressions looked at for it

/**
 * Every text this expression can be: a list; a hole when it is not known, nothing when there is certainly none. `end`
 * says after which characters nobody cares: an address is the same whatever its query is.
 */
export function texts(trace, e, frame, end = null, on = { open: new Set(), left: LOOKS, end }) {
  if (!e || on.left-- <= 0) return [[{}]];
  const out = [];
  for (const x of trace.ends(e, frame)) {
    if (x.k === 'nothing') continue;
    if (x.k === 'param') out.push([{ param: x.p, path: x.path, fn: x.fn }]);
    else if (x.k !== 'written') out.push([{ of: x }]);
    else out.push(...written(trace, x.e, x.frame, on).map((t) => upTo(t, on.end)));
  }
  const all = unique(out);
  return all.length > WAYS ? [[{}]] : all;
}

function written(trace, e, frame, on) {
  if (e.k === 'lit' && e.v !== undefined) return [[e.v]];
  if (e.k === 'call') return replaced(trace, e, frame, on);
  const parts = e.k === 'lit' ? e.p : e.k === 'bin' && e.op === '+' ? [e.l, e.r] : null;
  if (!parts) return [[{}]];
  // `url = url + '?page=2'`: longer, but it starts the same; what it starts from is said by its other values
  if (on.open.has(e)) return [];
  on.open.add(e);
  let all = [[]];
  for (const p of parts) {
    const each = typeof p === 'string' ? [[p]] : texts(trace, p, frame, on.end, on);
    const more = unique(all.flatMap((a) => (ended(a, on.end) ? [a] : each.map((b) => upTo([...a, ...b], on.end)))));
    // too many to tell apart: how it starts is known, how it goes on is not
    if (more.length > WAYS) { all = all.map((a) => [...a, {}]); break; }
    all = more;
  }
  on.open.delete(e);
  return all.map(closed);
}

/** `path.replace(/\$(\w+)/g, (_, name) => values[name])`: the text with a hole, or what is put there, where the pattern is found. */
function replaced(trace, e, frame, on) {
  if (on.open.has(e)) return [];
  on.open.add(e);
  const [what, by] = e.a || e.args || [], from = texts(trace, e.f.o, frame, on.end, on), pattern = trace.ends(what || null, frame), put = by && by.k !== 'fn' ? texts(trace, by, frame, null, on) : [[{}]];
  on.open.delete(e);
  const found = pattern.length === 1 && pattern[0].k === 'written' ? finder(pattern[0].e, e.f.n === 'replaceAll') : null;
  if (!found) return [[{}]];
  return from.flatMap((t) => put.map((b) => closed(t.flatMap((p) => (typeof p === 'string' ? p.split(found.all).flatMap((x, i) => (!i ? [x] : [...b, x])) : [p])))));
}
/** The pattern as one to split by. One that can take forever is not tried: a group that is repeated. */
function finder(e, every) {
  const source = e.re ?? e.v?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!source || (e.re && /\)[*+{]/.test(source)) || (!every && !e.flags?.includes('g'))) return null;
  // without its groups: what is in one would be given back by `split`
  try { return { all: new RegExp(source.replace(/(^|[^\\])\((?!\?)/g, '$1(?:'), 'u') }; } catch { return null; }
}

const ended = (t, end) => !!end && t.some((p) => typeof p === 'string' && end.test(p));
/** A text without what comes after its end, the end itself kept. */
export function upTo(t, end) {
  const i = end ? t.findIndex((p) => typeof p === 'string' && end.test(p)) : -1;
  return i < 0 ? t : [...t.slice(0, i), t[i].slice(0, t[i].search(end)) + '?'];
}

/** Neighbouring strings as one. */
export function closed(parts) {
  const out = [];
  for (const p of parts) if (typeof p === 'string' && typeof out.at(-1) === 'string') out[out.length - 1] += p; else if (p !== '') out.push(p);
  return out;
}

const spell = (t) => t.map((p) => (typeof p === 'string' ? p : '\u0000')).join('');
const unique = (list) => [...new Map(list.map((t) => [spell(t), t])).values()];

/** How much of a text is written in the code. */
export const fixed = (t) => t.reduce((n, p) => n + (typeof p === 'string' ? p.length : 0), 0);

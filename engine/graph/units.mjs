// The named pieces of a file: its functions, classes, imports and constants, each by what the graph knows of it. A piece is
// another one when its facts are; a moved line, a comment or other spacing changes none.
import { createHash } from 'node:crypto';

/** What runs or stands at the top of a file without a name. */
export const REST = '*';
/** `export * from`: any name can come through it. */
export const STARS = 'export *';
/** One piece of one file. */
export const unit = (path, name) => `${path}\t${name}`;
export const pathOf = (u) => u.slice(0, u.indexOf('\t'));

/**
 * Map name -> what it is, as a short text. @param mod facts as they were read, not yet opened by a resolver
 * @param outside only what others see of it: what a function takes and gives, and not how it comes to it
 */
export function unitsOf(mod, outside = false) {
  const facts = new Map(), put = (n, x) => { if (!facts.has(n)) facts.set(n, []); facts.get(n).push(x); };
  const names = (to) => (typeof to === 'string' ? [to] : Array.isArray(to) ? to.flatMap((t) => (t ? names(t.rest || (t.key ? t.to : t)) : [])) : [REST]);
  const { path, lang, fns = [], classes = [], methods = [], lambdas = [], imports = [], binds = [], exports, stars = [], names: _, ...rest } = mod;
  const seen = (f) => (!outside ? f : { ...f, binds: null, refs: null, lambdas: null, fns: null, classes: null, imports: null, gets: null, stores: null, returns: f.ret ? null : f.returns });
  for (const f of [...fns, ...lambdas]) put(f.name || REST, seen(f));
  for (const c of classes) {
    put(c.name, { ...c, fns: (c.fns || []).map((f) => f.name) });
    for (const f of c.fns || []) put(`${c.name}.${f.name}`, seen(f));
  }
  for (const { of, f } of methods) put(`${of}.${f.name}`, seen(f));
  for (const i of imports) put(i.as, [i.from, i.name]);
  for (const b of binds) for (const n of names(b.to)) put(n, b);
  for (const [as, n] of exports || []) if (as !== n) put(as, n);
  if (stars.length) put(STARS, stars.map((s) => s.from));
  put(REST, rest);
  return new Map([...facts].map(([n, l]) => [n, brief(l)]));
}

const PLACES = new Set(['line', 'start', 'end']);
/** Facts as a short text, without where they stand. Facts can lead back to themselves: what was there before is said by its number. */
function brief(facts) {
  const hash = createHash('sha1'), seen = new Map();
  const walk = (x) => {
    if (!x || typeof x !== 'object') { hash.update(`${typeof x} ${x};`); return; }
    if (seen.has(x)) { hash.update(`^${seen.get(x)};`); return; }
    seen.set(x, seen.size);
    // (`l` is a line in a type, and the left side of a sum)
    const l = x instanceof Map || x instanceof Set ? [...x].entries() : Object.entries(x).filter(([k, v]) => !PLACES.has(k) && !(k === 'l' && typeof v === 'number'));
    hash.update('{');
    for (const [k, v] of l) { hash.update(`${k}:`); walk(v); }
    hash.update('}');
  };
  walk(facts);
  return hash.digest('base64').slice(0, 12);
}

/** Names of pieces that are not the same in two versions of a file; either can be missing. */
export function changedUnits(a, b, outside = false) {
  const was = a ? unitsOf(a, outside) : new Map(), now = b ? unitsOf(b, outside) : new Map();
  return [...new Set([...was.keys(), ...now.keys()])].filter((n) => was.get(n) !== now.get(n));
}

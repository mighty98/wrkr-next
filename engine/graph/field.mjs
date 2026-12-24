// The two ends of a field: where something is put under a name, and where something under that name is taken out.
//
// Many things carry a field of the same name. Asked from a place, the graph says which ends are certainly about the
// same thing: the same class, the same object handed on. The others share the name and nothing more is known. This is
// for somebody who reads on from there; it proves nothing, and what the graph can follow it follows by value.

/** What a value is, as far as two of them can be compared. */
const same = (v) => (v.k === 'inst' ? v.c.same || v.c : v.k === 'shape' ? v.node : v.k === 'mod' ? v.m : null);

/**
 * @param at { path, line } the place it is asked from
 * @param paths the files to look in, when not all of the project is open
 * @param ms how long the comparing may take; ends not compared by then are not sure
 * @returns {{ set: End[], read: End[] }} End { path, line, in, sure }: `in` is the function it stands in, or ''
 */
export function field(r, name, at = null, { ms = Infinity, paths = null } = {}) {
  const until = performance.now() + ms, set = new Map(), read = new Map(), here = new Set();
  const things = (of) => { const out = new Set(); if (performance.now() < until) for (const v of of()) { const x = same(v); if (x) out.add(x); } return out; };
  for (const site of paths ? paths.flatMap((p) => r.sitesOf(p)) : r.sites()) {
    const path = site.mod.path, seen = new Set(), value = (e) => () => r.expr(e, site.env());
    const add = (to, line, of) => { if (line && !to.has(`${path}:${line}`)) to.set(`${path}:${line}`, { path, line, in: site.from?.q || '', of }); };
    for (const e of site.x.refs || []) if (e.k === 'attr' && e.n === name) add(e.store ? set : read, e.line, value(e.o));
    for (const f of site.x.lambdas || []) if (f.named && f.name === name) add(set, f.start, () => []);                                    // value.name = function () {}
    const walk = (v, line) => {
      if (!v || typeof v !== 'object' || seen.has(v) || v.q !== undefined) return;   // a function or a class has a place of its own
      seen.add(v);
      const now = v.line || v.v?.e?.line || line;   // a binding stands where its value does
      if (v.k === 'obj' && !v.typed) for (const [n, x, at] of v.p || []) if (n === name) add(set, at?.line || x?.line || now, value(v));         // { name: value }
      if (Array.isArray(v.keys)) v.keys.forEach((n, i) => { if (n === name) add(set, v.e?.[i]?.line || now, () => []); });               // {'name': value} in Python, Ruby, Go
      if (v.k === 'sub' && (v.key ?? v.i?.v) === name) add(v.store ? set : read, now, value(v.o));                                                  // value['name']
      if (v.v?.e && names(v.to, name)) add(read, now, value(v.v.e));                                                                     // const { name } = value
      for (const k in v) if (typeof v[k] === 'object') walk(v[k], now);
    };
    for (const k in site.x) if (typeof site.x[k] === 'object') walk(site.x[k], site.x.start);
  }
  if (at) for (const m of [set, read]) { const x = m.get(`${at.path}:${at.line}`); if (x) for (const t of things(x.of)) here.add(t); }
  const list = (m) => [...m.values()].map(({ of, ...x }) => ({ ...x, sure: here.size > 0 && [...things(of)].some((t) => here.has(t)) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
  return { set: list(set), read: list(read) };
}

/** Does this pattern take something out under the name: `{ name }`, `{ name: other }`? */
const names = (to, name) => Array.isArray(to) && to.some((x) => x && x.key === name);

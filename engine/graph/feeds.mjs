// Where a value came from, going back: the lines that lead to some lines of code.
//
// Two ways lead to a line. Something calls the function it is in; and something sets what it reads. Both are followed
// from the text alone. Names taken apart from one value belong together: in `const [items, setItems] = useState()` or
// `const { count, add } = store()`, using the one is a way to change the other, whatever the library is called.

/** Names a binding pattern gives, all of them. */
const named = (to) => (typeof to === 'string' ? [to] : Array.isArray(to) ? to.flatMap((x) => (x ? named(x.rest || (x.key !== undefined ? x.to : x)) : [])) : to?.key !== undefined ? named(to.to) : []);
const inner = (x) => [...(x.fns || []), ...(x.lambdas || []), ...(x.classes || [])];
/** Every line a value is written on, with the functions written in it. */
function linesOf(v, out = new Set(), seen = new Set()) {
  if (!v || typeof v !== 'object' || seen.has(v)) return out;
  seen.add(v);
  if (v.fn?.start) { for (let l = v.fn.start; l <= v.fn.end; l++) out.add(l); return out; }
  if (v.k === 'obj' && v.end) for (let l = v.line; l <= v.end; l++) out.add(l);   // a table is all it says
  if (v.line) out.add(v.line);
  for (const k in v) if (typeof v[k] === 'object') linesOf(v[k], out, seen);
  return out;
}

/** The name an expression starts from: `state` in `state.tabs.push(x)`, `this.grid` in `this.grid.insert(x)`. */
function rootOf(e) { for (let x = e, below = null; x; below = x, x = x.o ?? x.f ?? x.e) { if (x.k === 'name') return x.n; if (x.k === 'this') return below?.n ? `this.${below.n}` : null; if (!['attr', 'sub', 'call', 'wait', 'cast'].includes(x.k)) return null; } return null; }
/** Does this reference change what it starts from, or may it: a value put in a field, or a method called on it. */
const touches = (e) => e.k === 'attr' && (e.store || e.call);

/** The function or file each name of a function is from, inside out: [{ fn, names }]. */
function chain(r, fn, mod) {
  const out = [];
  for (let f = fn; f; f = r.owners.get(f)?.up) out.push(f);
  if (out.at(-1) !== mod) out.push(mod);
  return out;
}

/** Lines of a file where what these lines read is set, or can be: [line]. */
export function feeds(r, path, only) {
  const mod = r.file(path), out = new Set(), lines = new Set(only);
  if (!mod) return [];
  // `const shown = items\n  .filter(...)\n  .sort(...)`: a line of it reads what the whole of it reads
  for (const site of r.sitesOf(path)) for (const b of site.x.binds || []) { const all = linesOf(b.v); if ([...all].some((l) => only.has(l))) for (const l of all) { if (!lines.has(l)) out.add(l); lines.add(l); } }
  for (const site of r.sitesOf(path)) {
    const read = new Set((site.x.refs || []).filter((e) => e.k === 'name' && lines.has(e.line)).map((e) => e.n));
    if (!read.size) continue;
    const at = chain(r, site.x === mod ? null : site.x, mod);
    for (const name of read) {
      const home = at.find((f) => r.table(f).has(name));
      if (!home) continue;
      const kin = new Set([name]);
      for (const b of home.binds || []) { const all = named(b.to); if (!all.includes(name)) continue; for (const l of linesOf(b.v)) if (!lines.has(l)) out.add(l); for (const n of all) kin.add(n); }
      // where the others of the same value are used; and where this one is set, from any function inside
      const walk = (x, left) => {
        for (const e of x.refs || []) if (!lines.has(e.line) && ((e.k === 'name' && e.n !== name && left.has(e.n)) || (touches(e) && rootOf(e.o) === name && left.has(name)))) out.add(e.line);
        if (x !== home) for (const b of x.binds || []) if (b.v?.set && named(b.to).includes(name)) for (const l of linesOf(b.v)) out.add(l);
        for (const y of inner(x)) { const rest = new Set([...left].filter((n) => !(r.table(y).get(n) || []).some((v) => !v.set))); if (rest.size) walk(y, rest); }   // a name only set in there is still ours
      };
      walk(home, kin);
    }
  }
  // what an object keeps: `this.grid` read here is what some method of the same class put there
  for (const site of r.sitesOf(path)) {
    const kept = new Set((site.x.refs || []).filter((e) => lines.has(e.line) && e.k === 'attr').map(rootOf).filter((n) => n?.startsWith('this.')));
    const c = kept.size && r.env(site.x).self?.c;
    if (!c) continue;
    for (const f of r.sitesOf(path)) if (r.env(f.x).self?.c === c) for (const e of f.x.refs || []) if (!lines.has(e.line) && touches(e) && (kept.has(rootOf(e.o)) || (e.store && kept.has(rootOf(e))))) out.add(e.line);
  }
  return [...out];
}

const MANY = 10_000;   // lines followed for one change; whoever asks is told how many were left (`left`)

/**
 * Everything that leads to lines of code: Map path -> Map line -> how many steps away. `lines`: Map path -> Set of line
 * numbers. Followed to the end, or until there are MANY: that step is still finished, so that the same change has the same
 * answer on a slow machine; `left` on the Map counts the lines known by then to lead there that were not followed. `users`: who uses a definition, when somebody else knows that than the graph (change.mjs).
 */
export function leads(graph, lines, { users = (d) => graph.users(d) } = {}) {
  const out = new Map(), asked = new Set();
  let found = 0;
  let now = [...lines].map(([path, set]) => [path, new Set(set)]);
  for (let far = 0; now.length && found < MANY; far++) {
    const next = new Map(), put = (path, line) => { if (out.get(path)?.has(line)) return; if (!next.has(path)) next.set(path, new Set()); next.get(path).add(line); };
    for (const [path, set] of now) { if (!out.has(path)) out.set(path, new Map()); for (const l of set) if (!out.get(path).has(l)) { out.get(path).set(l, far); found++; } }
    for (const [path, set] of now) {
      for (const l of feeds(graph.resolver, path, set)) put(path, l);
      for (const l of set) {
        const d = graph.defsIn(path).filter((x) => x.kind === 'function' && x.start <= l && l <= x.end).sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
        if (!d || asked.has(d)) continue;
        asked.add(d);
        const { refs, uses } = users(d);
        for (const x of [...refs, ...uses]) put(x.from.path, x.line);
      }
    }
    now = [...next];
  }
  out.left = now.reduce((n, [path, set]) => n + [...set].filter((l) => !out.get(path)?.has(l)).length, 0);
  return out;
}

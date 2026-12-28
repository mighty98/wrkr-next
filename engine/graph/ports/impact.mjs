// What some changed lines touch: the functions they are in, everything that calls those, to the end, the ports there,
// and the other side of each port. What could not be seen is part of the answer.

/** The function a place belongs to: a named one, or one that handles a route; null at the top of a file. */
export function homeOf(r, x, handlers) {
  for (let f = x; f && f.params; f = r.owners.get(f)?.up) if (handlers.has(f) || (f.name && (!f.is?.lambda || f.named))) return f;
  return null;
}

/** The classes of the project a function gives an object of. */
function made(ports, f) {
  const out = new Set(), at = ports.trace.home(f);
  for (const e of f.returns || []) for (const x of ports.trace.ends(e, at)) { const v = x.k === 'object' ? x.v : x.k === 'written' && x.e.k === 'cast' ? ports.trace.ask(() => ports.trace.typed(x.e.t, x.frame)).find((y) => y.k === 'object')?.v : null; if (v?.k === 'inst') out.add(v.c); }
  return out;
}
/** The line on which a method reads a field of its own object, or 0. */
function readsOwn(m, c) {
  const own = new Set((c.fields || []).map((f) => f.n)), me = m.params.find((p) => p.self)?.n || m.me;
  const e = (m.refs || []).find((x) => !x.store && ((x.k === 'attr' && own.has(x.n) && (x.o?.k === 'this' || (x.o?.k === 'name' && x.o.n === me))) || (x.k === 'name' && own.has(x.n) && !me && !m.params.some((p) => p.n === x.n))));
  return e ? e.line : 0;
}

/**
 * @param lines Map path -> Set of line numbers
 * @param ms    how long it may take; what was not looked at by then is counted in `left`
 * @returns { functions: [{ f, far, way }], ports: [{ port, way }], unseen: [{ from, name, line }], left }, `way` the steps from
 *   there down to what changed, the last of which is the change itself: [{ f, by, path, line }], `by` 'calls' or 'reads' the
 *   next one on that line, and 'changed' for the last; `may` where the next one makes an object of several fields and it
 *   cannot be told whether the one that is read is the one that changed
 */
export function impact(ports, lines, { ms = Infinity } = {}) {
  const { r } = ports, all = ports.of('http'), handlers = new Map(all.filter((p) => p.handler).map((p) => [p.handler, p]));
  const until = performance.now() + ms, far = new Map(), queue = [], unseen = new Map();
  const add = (x, n, step) => { if (x && !far.has(x)) { far.set(x, { far: n, ...step }); queue.push(x); } };
  // (the shortest way: whoever is found first is nearest)
  const wayOf = (f) => { const l = []; for (let x = f, w = far.get(x); w; x = w.from, w = x && far.get(x)) l.push({ f: x, by: w.by, path: w.path, line: w.line, ...(w.may ? { may: true } : {}) }); return l; };
  const inFile = new Map(), around = (path, l) => {
    if (!inFile.has(path)) inFile.set(path, [...new Set(r.sitesOf(path).map((s) => s.x))].filter((x) => x.params));
    return homeOf(r, inFile.get(path).filter((f) => f.start <= l && l <= f.end).sort((a, b) => (a.end - a.start) - (b.end - b.start))[0], handlers);
  };
  for (const [path, set] of lines) {
    for (const l of set) add(around(path, l), 0, { from: null, by: 'changed', path, line: l });
    // a constant, a type or a class whose own lines changed
    for (const [x, o] of r.owners) if (o.mod.path === path && o.kind !== 'fn' && x.name && [...set].some((l) => x.start <= l && l <= x.end && (o.kind === 'name' || ![...(x.fns || [])].some((f) => f.start <= l && l <= f.end)))) add(x, 0, { from: null, by: 'changed', path, line: [...set].find((l) => x.start <= l && l <= x.end) });
  }
  let left = 0;
  const up = new Map();   // a function -> those that use it
  const goUp = () => { while (queue.length) {
    const x = queue.shift(), now = far.get(x);
    if (!x.name) continue;   // only its framework calls it
    if (performance.now() > until) { left++; continue; }
    const u = r.users(x, Math.max(1, until - performance.now()));
    left += u.left;
    for (const y of u.unseen) unseen.set(`${y.mod.path}:${y.line}:${y.name}`, y);
    for (const [l, by] of [[u.refs, 'calls'], [u.uses, 'reads']]) for (const y of l) {
      const step = { from: x, by: by === 'calls' && y.call === false ? 'reads' : by, path: y.mod.path, line: y.line }, home = homeOf(r, y.site?.x ?? y.from, handlers) || around(y.mod.path, y.line);
      if (home) up.set(x, [...up.get(x) || [], home]);
      if (home) add(home, now.far + 1, step);
      // at the top of a file, where a server is put together: whoever reads what is made there goes on
      else for (const n of y.mod.names || []) if (n !== x && n.start <= y.line && y.line <= n.end) add(n, now.far + 1, step);
    }
  } };
  goUp();
  // What no request leads to runs when the server starts: what it makes is there for every request, and whoever reads a
  // field of it reads what changed.
  const asked = (f) => { const on = new Set([f]); for (const g of on) { if (handlers.has(g)) return true; for (const h of up.get(g) || []) on.add(h); } return false; };
  // (what is found on the way is looked at too: a Map goes on through what is added)
  for (const next of far.keys()) {
    if (!next.params || asked(next)) continue;
    for (const c of made(ports, next)) for (const m of c.fns || []) { const line = m !== next && !m.is?.ctor && readsOwn(m, c); if (line) add(m, far.get(next).far + 1, { from: next, by: 'reads', path: r.owners.get(m).mod.path, line, may: c.fields.length > 1 }); }
    goUp();
  }
  /** The way from a port to the change, or null when it is not touched. */
  const reached = (p) => {
    if (p.handler && far.has(p.handler)) return wayOf(p.handler);
    const itself = (path, line) => [{ f: null, by: 'changed', path, line }];
    if (lines.get(p.at.path)?.has(p.at.line)) return itself(p.at.path, p.at.line);
    for (const { e, site } of p.chain || []) { const f = homeOf(r, site.x, handlers); if (lines.get(site.mod.path)?.has(e.line)) return itself(site.mod.path, e.line); if (far.has(f)) return wayOf(f); }
    return null;
  };
  return { functions: [...far].map(([f, w]) => ({ f, far: w.far, way: wayOf(f) })), ports: all.map((port) => ({ port, way: reached(port) })).filter((x) => x.way), unseen: [...unseen.values()], left };
}

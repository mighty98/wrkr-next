// What some changed lines touch: the functions they are in, everything that calls those, to the end, the ports there,
// and the other side of each port. What could not be seen is part of the answer.

/** The function a place belongs to: a named one, or one that handles a route; null at the top of a file. */
export function homeOf(r, x, handlers) {
  for (let f = x; f && f.params; f = r.owners.get(f)?.up) if (handlers.has(f) || (f.name && (!f.is?.lambda || f.named))) return f;
  return null;
}

/**
 * @param lines Map path -> Set of line numbers
 * @param ms    how long it may take; what was not looked at by then is counted in `left`
 * @returns { functions: [{ f, far, from }], ports, unseen: [{ from, name, line }], left }
 */
export function impact(ports, lines, { ms = Infinity } = {}) {
  const { r } = ports, all = ports.of('http'), handlers = new Map(all.filter((p) => p.handler).map((p) => [p.handler, p]));
  const until = performance.now() + ms, far = new Map(), queue = [], unseen = new Map();
  const add = (x, n, from) => { if (x && !far.has(x)) { far.set(x, { far: n, from }); queue.push(x); } };
  for (const [path, set] of lines) {
    const fns = [...new Set(r.sitesOf(path).map((s) => s.x))].filter((x) => x.params);
    for (const l of set) add(homeOf(r, fns.filter((f) => f.start <= l && l <= f.end).sort((a, b) => (a.end - a.start) - (b.end - b.start))[0], handlers), 0, null);
    // a constant, a type or a class whose own lines changed
    for (const [x, o] of r.owners) if (o.mod.path === path && o.kind !== 'fn' && x.name && [...set].some((l) => x.start <= l && l <= x.end && (o.kind === 'name' || ![...(x.fns || [])].some((f) => f.start <= l && l <= f.end)))) add(x, 0, null);
  }
  let left = 0;
  while (queue.length) {
    const x = queue.shift(), now = far.get(x);
    if (!x.name) continue;   // only its framework calls it
    if (performance.now() > until) { left++; continue; }
    const u = r.users(x, Math.max(1, until - performance.now()));
    left += u.left;
    for (const y of u.unseen) unseen.set(`${y.mod.path}:${y.line}:${y.name}`, y);
    for (const y of [...u.refs, ...u.uses]) add(homeOf(r, y.site?.x ?? y.from, handlers), now.far + 1, x);
  }
  const touched = (p) => (p.handler && far.has(p.handler)) || lines.get(p.at.path)?.has(p.at.line) || (p.chain || []).some(({ e, site }) => far.has(homeOf(r, site.x, handlers)) || lines.get(site.mod.path)?.has(e.line));
  return { functions: [...far].map(([f, w]) => ({ f, ...w })), ports: all.filter(touched), unseen: [...unseen.values()], left };
}

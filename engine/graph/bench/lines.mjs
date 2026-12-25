/** Every entry of a look as a line of its own. */
export function* linesOf(who, k) {
  const name = (i) => who.names[i];
  for (const [p, x] of who.files) {
    const at = (i) => (i < 0 ? '' : x.from.slice(i * 3, i * 3 + 3).join(':'));
    for (let i = 0; i < x.refs.length; i += 4) yield `uses ${p} ${at(x.refs[i])} ${name(x.refs[i + 1])} ${x.refs[i + 2]} ${x.refs[i + 3]}`;
    for (let i = 0; i < x.unseen.length; i += 3) yield `unseen ${p} ${at(x.unseen[i])} ${name(x.unseen[i + 1])} ${x.unseen[i + 2]}`;
    yield `takes ${p} ${[...x.takes].sort()}`;
  }
  for (const [n, l] of who.below) for (const p of l) yield `below ${name(n)} ${p}`;
  for (const [p, l] of who.defs) for (const d of l) yield `defines ${p} ${[d.name, d.start, d.end, d.kind, d.title]}`;
  for (const [n, l] of who.places) for (const p of l) yield `place ${n} ${p}`;
  for (const t of who.titles) yield `title ${t}`;
  for (const f of who.fromRoot) yield `from root ${f}`;
  for (const [a, b] of who.folders) yield `folder ${a} ${b}`;
  for (const d of who.declared) yield `declared ${d}`;
  for (const g of who.givenOut) yield `given out ${JSON.stringify(g)}`;
  for (const f of who.functions) yield `function ${f}`;
  for (const j of k.joins) yield `connection ${JSON.stringify([j.key, j.by.map((n) => k.units[n]).sort(), [...j.laid].sort(), [...j.inner].sort(), j.route])}`;
  for (const r of k.routes) yield `route ${JSON.stringify(r)}`;
}

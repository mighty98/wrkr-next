// The connections of a whole project in plain data: which pieces of code decide each, and every route there is. With this
// kept from an earlier look, a change asks only for the connections it can touch (change.mjs).
import { unit } from '../units.mjs';
import { nameOf } from './connect.mjs';

/**
 * { units, joins: [{ key, by, laid, inner, route }], routes }: `key` names the call and what it reaches; `by` are the pieces
 * of code (units.mjs, as numbers into `units`) that decide what is asked for, what answers and what fits; `laid` the files
 * that put the route under its address, `inner` those between a call and the library, so that a new call can be followed.
 * Routes: see Served.plain. What decides a connection takes the longest: those whose key is in `had` are left out.
 */
export function look(ports, had = new Set()) {
  const links = ports.links(), sides = ports.sides(), { trace, served } = ports, joins = [], units = new Map();
  const number = (u) => { if (!units.has(u)) units.set(u, units.size); return units.get(u); };
  // what a field is counts as well as that it is there
  const kinds = (s) => { for (const f of s?.fields.values() || []) sides.kindOf(f); };
  // a shape is worked out once, and every request to the route goes through the same pieces
  const known = new Map(), answering = (to, method) => {
    const key = `${trace.r.id(to)} ${method}`;
    if (!known.has(key)) known.set(key, !to.handler ? [] : trace.watch(() => { trace.noteCode(to.handler); kinds(sides.takes(to, method)); kinds(sides.answers(to, method)); })[1]);
    return known.get(key);
  };
  for (const { from, to, how } of links) {
    if (!from || how !== 'named') continue;
    const site = from.chain[0].site, key = [site.mod.path, ...(site.from ? trace.unitOf(site.from) : []), nameOf(from), nameOf(to)].join('\t');
    if (had.has(key)) continue;
    const by = new Set([...from.units, ...answering(to, from.method), ...trace.watch(() => { kinds(sides.sends(from)); kinds(sides.expects(from)); })[1]]);
    const { route, symbol, through } = served.plain(to);
    // whom the route names, in the file that declares it
    if (symbol) by.add(unit(to.at.path, symbol.split('.')[0]));
    joins.push({ key, by: [...by].map(number), laid: through, inner: [...new Set(from.chain.slice(1).map((l) => l.site.mod.path))], route });
  }
  return { units: [...units.keys()], joins, routes: [...new Set(links.map((c) => c.to).filter(Boolean))].map((p) => served.plain(p)) };
}

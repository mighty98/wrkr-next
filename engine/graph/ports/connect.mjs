// Both sides of a connection: which request reaches which route, how sure that is, and where the two do not fit.
import { agree, fits, spelled } from './address.mjs';

/** Every request with the routes that may answer it: { from, to, how } in both directions. */
export function connect(takes, gives) {
  const out = [], byLength = new Map();
  for (const g of gives) { const n = g.pieces.length; if (!byLength.has(n)) byLength.set(n, []); byLength.get(n).push(g); }
  const open = gives.filter((g) => g.rest);
  for (const from of takes) {
    const { url } = from;
    if (!url.path) { out.push({ from, to: null, how: 'unknown', why: 'its address is not written in the project' }); continue; }
    const all = [...byLength.get(url.path.length) || [], ...open.filter((g) => g.pieces.length < url.path.length)];
    // `/{team}/{project}` takes any two pieces: without one word in common nothing says that it is meant
    const hits = all.map((g) => ({ g, fit: fits(url.path, g.pieces, g.rest), words: agree(url.path, g.pieces) })).filter((x) => x.fit && x.words);
    const same = narrow(hits.filter((x) => x.fit === 'same').map((x) => x.g)), served = same.filter((g) => answers(g, from.method));
    if (served.length) { for (const to of served) out.push({ from, to, words: agree(url.path, to.pieces), how: served.length === 1 && !url.host && !url.glued ? 'named' : 'likely' }); continue; }
    const maybe = hits.filter((x) => x.fit === 'maybe' && answers(x.g, from.method));
    if (maybe.length) { for (const x of maybe) out.push({ from, to: x.g, words: x.words, how: 'likely' }); continue; }
    // behind a start we do not know there may be the first pieces of the route
    const behind = url.start.length || !url.absolute ? gives.filter((g) => g.pieces.length > url.path.length && answers(g, from.method) && fits(url.path, g.pieces.slice(-url.path.length)) === 'same' && url.path.some((p, i) => typeof p[0] === 'string' && g.pieces.at(i - url.path.length) !== null)) : [];
    if (behind.length) { for (const to of behind) out.push({ from, to, words: agree(url.path, to.pieces.slice(-url.path.length)), how: 'likely' }); continue; }
    out.push({ from, to: null, how: 'no other side', others: same });
  }
  const links = oneCallOnce(out), asked = new Set(links.map((c) => c.to));
  for (const to of gives) if (!asked.has(to)) links.push({ from: null, to, how: 'no other side' });
  return links;
}
/** A call whose address can be written in several ways is one request: what reaches a route counts, and each route once. */
function oneCallOnce(links) {
  const by = new Map(), sure = ['named', 'likely'];
  for (const c of links) { if (!by.has(c.from.ways)) by.set(c.from.ways, []); by.get(c.from.ways).push(c); }
  return [...by.values()].flatMap((l) => {
    const hit = l.filter((c) => c.to);
    if (!hit.length) return [{ ...l[0], all: l }];
    // the way of writing it that has most in common with a route is the one that is meant
    const most = Math.max(...hit.map((c) => c.words)), near = hit.filter((c) => c.words === most), best = sure.find((how) => near.some((c) => c.how === how)), kept = new Map();
    for (const c of near) if (c.how === best && !kept.has(c.to)) kept.set(c.to, c);
    return [...kept.values()];
  });
}
const answers = (g, method) => !g.method || !method || g.method === method || (method === 'HEAD' && g.method === 'GET');

/** Of routes that all take a path, those with the most of it written: `/orders/new` before `/orders/{id}`. */
function narrow(list) {
  const count = (g) => g.pieces.filter((p) => p !== null).length - (g.rest ? 0.5 : 0), most = Math.max(...list.map(count));
  return list.filter((g) => count(g) === most);
}

export const nameOf = (port) => `${port.method || 'ANY'} ${port.side === 'gives' ? port.name.map((p) => (typeof p === 'string' ? p : `{${p.param}}`)).join('') : spelled(port.name)}`;

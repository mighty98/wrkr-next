// What a change broke between two sides: connections that fitted before and do not now.
//
// Comparing with before needs less than comparing two sides. That a handler no longer gives `total` is known when it gave
// it before, does not now, and nothing came in that could give it unseen, whatever else about its answer is not known.
import { nameOf } from './connect.mjs';
import { oneRoute } from './compare.mjs';
import { spelled } from './shape.mjs';
import { isClosed } from './types.mjs';

/**
 * [{ kind, field?, from, to, line, path, asked, instead, was?, now?, through }]: as in compare.mjs, `from` and `to` as they
 * are now. `line` and `path` are where the asking side has it, `asked` where the answering side has it; with `old` that is
 * the place it had before. `instead`: names that came in on the side that changed. `was` and `now` are the route's names.
 * `through`: the files each side goes through, in both versions. `by`: the side that changed. One more kind:
 *   'other route'   the same address is answered by another route now
 * @param was, now  { links, sides, homeOf(port), ... } of the two versions
 */
export function brokenSince(was, now, pair = pairs(was, now)) {
  const out = [], joined = new Map(), served = new Set(now.links.map((c) => c.to).filter(Boolean).map(nameOf));
  for (const c of now.links) if (c.from) joined.set(c.from.ways, [...joined.get(c.from.ways) || [], c]);
  const before = oneRoute(was.links), after = oneRoute(now.links), places = new Map();   // a call -> each route it reached, with what is broken there now
  for (const c of was.links) {
    if (!c.from || c.how !== 'named') continue;
    const same = pair.get(c.from.ways);
    if (!same) continue;   // nobody asks any more
    if (!places.has(c.from.ways)) places.set(c.from.ways, []);
    // a call that can go to two addresses is compared on the way it went before, with the route it reached before
    const all = joined.get(same.port.ways) || [], way = all.filter((l) => nameOf(l.from) === nameOf(c.from)), links = way.length ? way : all, link = links.find((l) => l.to && nameOf(l.to) === nameOf(c.to)) || links[0], from = link?.from || same.port, wrong = [], put = (kind, more) => wrong.push({ kind, from, to: link?.to || null, ...same.at, instead: [], through: through(c, { from, to: link?.to }, was, now), by: nameOf(from) === nameOf(c.from) ? 'server' : 'client', ...more });
    places.get(c.from.ways).push(wrong);
    if (link?.how === 'no other side') { put(link.others?.length ? 'no method' : 'no route', { was: nameOf(c.to), ...moved(c.to, was, now) }); continue; }
    // what it surely reached is gone; that it could be meant for something else by chance does not make it fit
    if (link?.how === 'likely' && nameOf(from) === nameOf(c.from) && !served.has(nameOf(c.to)) && !links.some((l) => sameHandler(was.nameOfHandler(c.to), now.nameOfHandler(l.to)))) { put('no route', { to: null, was: nameOf(c.to), ...moved(c.to, was, now) }); continue; }
    if (link?.how !== 'named') continue;
    // `/orders/new` is gone, and `/orders/{id}` takes what is asked of it
    if (nameOf(link.to) !== nameOf(c.to) && !sameHandler(was.nameOfHandler(c.to), now.nameOfHandler(link.to)) && nameOf(from) === nameOf(c.from)) { put('other route', { was: nameOf(c.to), asked: { path: link.to.at.path, line: link.to.at.line } }); continue; }
    if (before(c.from) && after(from)) fields(c, link, was.sides, now.sides, put);
  }
  // one call, two places it can go: as long as it still fits one of them, nothing says that it was meant for the other
  for (const l of places.values()) if (l.every((x) => x.length)) out.push(...l.flat());
  return out;
}

function fields(c, link, was, now, put) {
  const { from, to } = link, method = from.method;   // (that of the route, when the request can use several)
  const sentBefore = was.sends(c.from), sent = now.sends(from), tookBefore = was.takes(c.to, c.from.method), takes = now.takes(to, method);
  if (sent && tookBefore && takes) {
    const fresh = [...takes.fields].filter(([n]) => !tookBefore.fields.has(n)), place = (f) => ({ path: f.path, line: f.line });
    for (const [n, f] of gone(tookBefore, takes)) for (const [as, x] of called(n, sent, takes)) put('not read', { by: 'server', field: as, ...place(x), asked: fresh.length ? place(fresh[0][1]) : { ...place(f), old: true }, instead: fresh.map(([field]) => field) });
    for (const [n, f] of takes.fields) {
      const had = tookBefore.fields.get(n);
      if (f.must === true && had?.must !== true && !sent.fields.has(n) && !sent.open.length) put('not sent', { by: 'server', field: n, asked: place(f) });
    }
  }
  if (sentBefore && sent && takes) {
    const strange = [...sent.fields].filter(([n]) => !sentBefore.fields.has(n) && !takes.fields.has(n));
    for (const [n] of gone(sentBefore, sent)) {
      const asked = takes.fields.get(n);
      // no longer sent though it has to be, or sent under a name that the handler does not know
      if (asked && (asked.must === true || strange.length)) put('not sent', { by: 'client', field: n, asked: { path: asked.path, line: asked.line }, instead: strange.map(([x]) => x) });
    }
  }
  if (sent && takes) for (const [n, f] of sent.fields) differ(n, f, takes.fields.get(n), sentBefore?.fields.get(n), tookBefore?.fields.get(n), was, now, put);
  const gaveBefore = was.answers(c.to, c.from.method), gives = now.answers(to, method), wants = now.expects(from);
  if (!gives || !wants) return;
  const before = was.expects(c.from), had = new Set(before?.read.map((x) => spelled(x.names))), told = new Set();
  for (const { names, line, path, sure } of wants.read) {
    const n = spelled(names), l = now.at(gives, names), old = gaveBefore ? was.at(gaveBefore, names) : [], lost = told.has(n) ? null : without(names.at(-1), old, l);
    if (told.has(n)) continue;
    // it was given and is not any more: whoever reads it reads nothing
    if (lost) {
      const [then, x] = lost, fresh = [...x.home.fields].filter(([g]) => !then.home.fields.has(g));
      told.add(n);
      put('not given', { by: 'server', field: n, path, line, asked: fresh.length ? { path: fresh[0][1].path, line: fresh[0][1].line } : { path: then.f.path, line: then.f.line, old: true }, instead: fresh.map(([g]) => g) });
    // read since this change, out of an answer that is known whole and never had it
    } else if (sure && before && !had.has(n) && l.length && l.every((x) => !x.f && isClosed(x.home)) && !old.some((x) => x.f)) {
      // where the answer has what the page used to read in its place, or reads beside it
      const beside = new Set(wants.read.map((x) => x.names.at(-1))), instead = new Set(before.read.map((x) => x.names.at(-1)).filter((g) => !beside.has(g))), all = l.flatMap((x) => [...x.home.fields]), f = (all.find(([g]) => instead.has(g)) || all.find(([g]) => beside.has(g)) || all[0])?.[1];
      if (!f) continue;
      told.add(n);
      put('not given', { by: 'client', field: n, path, line, asked: { path: f.path, line: f.line } });
    }
  }
  for (const [n, f] of wants.fields) differ(n, f, gives.fields.get(n), before?.fields.get(n), gaveBefore?.fields.get(n), was, now, put);
}

const sameHandler = (a, b) => a !== '' && a === b;

/**
 * What is sent for a field of the handler: that name. A handler that renames what it is given (`isMuted` to `is_muted`)
 * reads the same words written in another way.
 */
function called(name, sent, takes) {
  if (sent.fields.has(name)) return [[name, sent.fields.get(name)]];
  return takes.renames ? [...sent.fields].filter(([n]) => words(n) === words(name)) : [];
}
const words = (n) => n.replaceAll('_', '').toLowerCase();

/**
 * Of what an answer can be, one that had a field and has it no more: [as it was, as it is], or null. When others still
 * have it, the one that lost it is the one that is new and has most in common with what it was.
 */
function without(name, old, now) {
  const names = (x) => (x.home ? [...x.home.fields.keys()].sort().join('\0') : ''), still = new Set(now.map(names)), before = new Set(old.map(names)), fresh = now.filter((x) => x.home && !x.f && !before.has(names(x)));
  for (const x of old) {
    if (!x.f || still.has(names(x))) continue;
    const common = (y) => [...y.home.fields.keys()].filter((n) => x.home.fields.has(n)).length, [y] = fresh.filter((y) => gone(x.home, y.home).some(([n]) => n === name)).sort((a, b) => common(b) - common(a));
    if (y && (common(y) || !now.some((z) => z.f || !z.home))) return [x, y];
  }
  return null;
}

/** Fields a side had and certainly has no more: nothing that could bring them has come in. */
function gone(before, after) {
  const known = new Set(before.open.map((o) => o.why));
  if (after.open.some((o) => !known.has(o.why))) return [];
  return [...before.fields].filter(([n]) => !after.fields.has(n));
}

/** The same field was one kind of thing on both sides and is two now. */
function differ(field, a, b, a0, b0, was, now, put) {
  if (!b || !a0 || !b0) return;
  const is = now.kindOf(a), other = now.kindOf(b);
  if (is && other && is !== other && was.kindOf(a0) === was.kindOf(b0)) put('other kind', { by: was.kindOf(b0) !== other ? 'server' : 'client', field, path: a.path, line: a.line, is, asked: { path: b.path, line: b.line, is: other } });
}

/** Where the route a request used to reach is now, and its name when it has another: the same handler under another address, or the only new route of its file. */
function moved(to, was, now) {
  const routes = (v) => [...new Set(v.links.map((c) => c.to).filter(Boolean))], home = was.nameOfHandler(to), old = new Set(routes(was).map(nameOf)), all = routes(now);
  const fresh = all.filter((p) => p.at.path === to.at.path && !old.has(nameOf(p)));
  // still there under its old name: it is the request that asks for something else now
  const same = all.find((p) => p.at.path === to.at.path && nameOf(p) === nameOf(to));
  if (same) return { asked: { path: same.at.path, line: same.at.line } };
  const at = (home && all.find((p) => now.nameOfHandler(p) === home)) || (fresh.length === 1 ? fresh[0] : null);
  return at ? { now: nameOf(at), asked: { path: at.at.path, line: at.at.line } } : { asked: { path: to.at.path, line: to.at.line, old: true } };
}

function through(before, after, was, now) {
  const files = (l) => [...new Set(l.flat().filter(Boolean))], chain = (p) => p.chain.map((l) => l.site.mod.path);
  return { server: files([was.fileOfHandler(before.to), before.to.at.path, after.to ? [now.fileOfHandler(after.to), after.to.at.path] : []]), client: files([chain(before.from), chain(after.from)]) };
}

/** Which request of now is which of before: by its address in the same function, the same file, a function of that name; else by its place. */
export function pairs(was, now) {
  const out = new Map(), taken = new Set(), of = (v) => [...new Map(v.links.filter((c) => c.from).map((c) => [c.from.ways, c.from])).values()];
  const old = of(was), fresh = of(now), home = new Map([...old.map((p) => [p, was.homeOf(p)]), ...fresh.map((p) => [p, now.homeOf(p)])]);
  const title = (p) => p.ways.map(nameOf).sort().join(' ');
  for (const key of [(p) => [p.at.path, home.get(p), title(p)], (p) => [p.at.path, title(p)], (p) => [home.get(p), title(p)], (p) => [p.at.path, home.get(p)]]) {
    const by = new Map();
    for (const p of fresh) if (!taken.has(p)) { const k = key(p).join('\0'); if (!by.has(k)) by.set(k, []); by.get(k).push(p); }
    for (const p of old) if (!out.has(p.ways)) { const x = by.get(key(p).join('\0'))?.shift(); if (x) { out.set(p.ways, { port: x, at: { path: x.at.path, line: x.at.line } }); taken.add(x); } }
  }
  // an address no route fits any more is asked of the callers: the place it had is on the way of theirs
  for (const p of old) if (!out.has(p.ways)) for (const x of fresh) { const c = x.chain.slice(1).find((l) => l.site.mod.path === p.at.path && now.homeOf(x, l) === home.get(p)); if (c) { out.set(p.ways, { port: x, at: { path: p.at.path, line: c.e.line } }); break; } }
  return out;
}

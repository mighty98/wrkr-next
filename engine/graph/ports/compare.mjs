// Where the two sides of a connection certainly do not fit.
import { fits, piecesOf } from './address.mjs';
import { nameOf } from './connect.mjs';
import { spelled } from './shape.mjs';
import { isClosed } from './types.mjs';

/**
 * [{ kind, from, to, field?, line, path }]. Only what both sides are known to do:
 *   'no route'    a request to an address nobody serves, beside addresses the same client reaches
 *   'no method'   the address is served, but not for this method
 *   'not read'    a field that is sent and that the handler never takes
 *   'not sent'    a field the handler always asks for, that is never sent
 *   'not given'   a field that is taken out of an answer that never has it
 *   'other kind'  a field that is one thing here and another there: a text and a list
 * Each field is judged for itself: one that is known on both sides does not wait for the others.
 */
export function misfits(links, sides) {
  const out = [], unserved = [], reached = links.filter((c) => c.from && c.to && c.how === 'named'), sure = oneRoute(links);
  for (const c of links) {
    if (!c.from) continue;
    if (c.how === 'no other side') {
      const lost = nowhere(c, reached, sides);
      if (lost) (lost.kind === 'no route' ? unserved : out).push(lost);
      continue;
    }
    if (c.how === 'named' && sure(c.from)) out.push(...between(c.from, c.to, sides));
  }
  return { out, unserved };
}

/**
 * (from) => is it known which route a request is for? One that can use several methods cannot be held against one route,
 * unless that is the only one there is for it.
 */
export function oneRoute(links) {
  const routes = new Map();
  for (const c of links) if (c.from && c.to) routes.set(c.from.ways, (routes.get(c.from.ways) || new Set()).add(c.to));
  return (from) => new Set(from.ways.map((p) => p.method)).size === 1 || routes.get(from.ways)?.size === 1;
}

function between(from, to, sides) {
  const out = [], put = (kind, field, f, more = {}) => out.push({ kind, from, to, field, line: f.line, path: f.path, ...more });
  const body = sides.sends(from), takes = body && sides.takes(to, from.method);
  if (body && takes) {
    const lost = isClosed(takes) ? [...body.fields].filter(([n]) => !takes.fields.has(n) && !(takes.lent?.length && sides.mentioned(n, takes.files))) : [], missing = isClosed(body) ? [...takes.fields].filter(([n]) => !body.fields.has(n)) : [];
    for (const [n, f] of lost) put('not read', n, f, { wants: missing.map(([field, x]) => ({ field, line: x.line, path: x.path })) });
    for (const [n, f] of missing) if (f.must === true && !lost.length) put('not sent', n, { line: from.at.line, path: from.at.path }, { asked: { line: f.line, path: f.path } });
    for (const [n, f] of body.fields) if (takes.fields.has(n)) { const m = kinds(f, takes.fields.get(n), sides); if (m) put('other kind', n, f, m); }
  }
  const answer = sides.expects(from), gives = answer && sides.answers(to, from.method);
  if (gives) for (const r of answer.read) {
    const l = r.sure ? sides.at(gives, r.names) : [];
    if (l.length && l.every((x) => !x.f && isClosed(x.home))) put('not given', spelled(r.names), r, { has: [...new Set(l.flatMap((x) => [...x.home.fields.keys()]))] });
  }
  if (gives) for (const [n, f] of answer.fields) if (gives.fields.has(n)) { const m = kinds(f, gives.fields.get(n), sides); if (m) put('other kind', n, f, m); }
  return out;
}

const PLAIN = new Set(['string', 'number', 'boolean']);
/** Two kinds that cannot be the same thing. A library that turns a text into a number takes either. */
function kinds(f, g, sides) {
  const a = sides.kindOf(f), b = sides.kindOf(g);
  if (!a || !b || a === b || (PLAIN.has(a) && PLAIN.has(b) && (f.loose || g.loose))) return null;
  return { is: a, asked: { is: b, line: g.line, path: g.path } };
}

/**
 * Of requests that nobody here serves, those that are surely wrong: the only ones of their client, apart from others on
 * the same `changed` lines. A client with more of them has a server that is not wholly in this project.
 */
export function alone(unserved, sides, changed = () => false) {
  const old = unserved.filter((m) => !changed(m));
  return unserved.filter((m) => !old.some((x) => x !== m && nameOf(x.from) !== nameOf(m.from) && sameClient(x.from, m.from, sides)));
}

/** Is it certain that nobody serves this? The client must be known to talk to this project, and in this part of its addresses. */
function nowhere(c, reached, sides) {
  // one call can have several addresses, by the server it is sent to: all of them go where the client's others go
  if (c.all.some((x) => x.from.url.host || !x.from.method)) return null;
  for (const x of c.all) { const m = x.how === 'no other side' && missing(x, reached, sides); if (m) return m; }
  return null;
}
function missing({ from, others }, reached, sides) {
  const { url } = from;
  // an address without a host is a page's own server; outside a browser it goes nowhere, as in a test of a handler
  if (url.absolute && !url.start.length && from.chain[0].site.mod.lang !== 'ecma') return null;
  if (url.glued || (!url.absolute && !url.start.length) || !url.path.length) return null;
  if (url.path.some((p) => p.length !== 1)) return null;
  const first = url.path[0][0];
  if (typeof first !== 'string') return null;
  // a registration that could not be read may be the one
  if (sides.unread.some((u) => fits(url.path.slice(0, piecesOf(u.start).length), piecesOf(u.start)))) return null;
  const same = reached.filter((c) => c.from.url.path[0]?.[0] === first && sameClient(c.from, from, sides));
  if (!same.length) return null;
  if (others.some((g) => sides.mayAnswer(g, from.method))) return null;
  return others.length ? { kind: 'no method', from, to: others[0], has: others.map((g) => g.method) } : { kind: 'no route', from, to: null, beside: same.length };
}
const key = (p) => (typeof p === 'string' ? p : p.param ? p.param : p.of?.k === 'outside' ? [p.of.from, p.of.name, ...p.of.path.filter((x) => typeof x === 'string')].join('.') : p.of?.e || p.of || p);
/** Sent by the same call of the library, or from the same package to the same start. */
const sameClient = (a, b, sides) => a.chain.at(-1).e === b.chain.at(-1).e || (sameStart(a.url, b.url) && sides.packageOf(a.at.path) === sides.packageOf(b.at.path));
const sameStart = (a, b) => a.start.length === b.start.length && a.start.every((p, i) => key(p) === key(b.start[i]));


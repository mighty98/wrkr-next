// Addresses: a text cut into where it goes, its path and the rest, and whether a path is one a route serves.
import { closed } from './text.mjs';

/** The start of every address of a client, and the address given to one call. */
export function join(base, url) {
  const absolute = typeof url[0] === 'string' && /^([a-z][a-z\d+.-]*:)?\/\//i.test(url[0]);
  if (!base.length || absolute) return url;
  if (!url.length) return base;
  const last = base.at(-1), first = url[0];
  const l = typeof last === 'string' ? [...base.slice(0, -1), last.replace(/\/+$/, '')] : base, r = typeof first === 'string' ? [`/${first.replace(/^\/+/, '')}`, ...url.slice(1)] : ['/', ...url];
  return closed([...l, ...r]);
}

/**
 * { host, start, path }: `host` when it is written; `start` the holes in front of the path (a setting, an argument);
 * `path` its pieces between slashes, each a list of parts; null when no part of a path is written.
 */
export function urlOf(text) {
  let parts = [...text], host = null;
  const start = [];
  if (typeof parts[0] === 'string') {
    const m = /^(?:[a-z][a-z\d+.-]*:)?\/\/([^/?#]*)/i.exec(parts[0]);
    if (m) {
      host = m[1]; parts[0] = parts[0].slice(m[0].length);
      // `http://${host}:3000/orders`: the host goes on until the first slash
      if (!parts[0]) { parts.shift(); while (parts.length && !(typeof parts[0] === 'string' && parts[0].includes('/'))) { host = null; start.push(parts.shift()); } if (parts.length) { const i = parts[0].indexOf('/'); if (i) start.push(parts[0].slice(0, i)); parts[0] = parts[0].slice(i); } }
    }
  }
  while (parts.length && (typeof parts[0] !== 'string' || parts[0] === '')) { const p = parts.shift(); if (p !== '') start.push(p); }
  if (!parts.length) return { host, start, path: null };
  // what comes after ? or # is no part of the path
  const path = [];
  let piece = [], done = false;
  for (const p of parts) {
    if (done) break;
    if (typeof p !== 'string') { piece.push(p); continue; }
    const end = p.search(/[?#]/), s = end < 0 ? p : p.slice(0, end);
    done = end >= 0;
    s.split('/').forEach((x, i) => { if (i) { path.push(piece); piece = []; } if (x) piece.push(x); });
  }
  path.push(piece);
  const glued = start.length > 0 && path[0].length > 0;   // `${base}orders`: where the first piece begins is not written
  if (!path[0].length) path.shift();
  if (path.length && !path.at(-1).length) path.pop();
  return { host, start, path, glued, absolute: text.length > 0 && typeof text[0] === 'string' && text[0][0] === '/' };
}

/** `/orders/{id}` as pieces: a string, or null for a parameter. */
export const piecesOf = (path) => path.split('/').filter(Boolean).map((s) => (/^\{[^{}]*\}$/.test(s) ? null : s));

/**
 * Does a path fit a route? 'same': wherever the route has text the path has the same one. 'maybe': it does if a hole
 * holds the right text. false: it cannot.
 */
export function fits(path, route, rest = false) {
  if (path.length !== route.length && !(rest && path.length >= route.length)) return false;
  let sure = 'same';
  for (let i = 0; i < route.length; i++) {
    const a = path[i], b = route[i];
    if (b === null) continue;   // a parameter takes anything
    if (a.length === 1 && typeof a[0] === 'string') { if (a[0] !== b && !b.includes('{')) return false; if (b.includes('{')) sure = 'maybe'; continue; }
    // text and holes: the text has to be there in its order
    let from = 0, ok = true;
    a.forEach((p, k) => { if (typeof p !== 'string') return; const at = k ? b.indexOf(p, from) : b.startsWith(p) ? 0 : -1; if (at < 0) ok = false; else from = at + p.length; });
    if (!ok && !b.includes('{')) return false;
    sure = 'maybe';
  }
  return sure;
}

/** On how many pieces a path and a route have the same text: what tells a route from any other of that length. */
export const agree = (path, route) => route.reduce((n, b, i) => n + (b !== null && path[i]?.length === 1 && path[i][0] === b ? 1 : 0), 0);

/** Is a path written just as the route is: text where that has text, a hole where that has a parameter? */
export const mirrors = (path, route) => path.length === route.length && route.some((b) => b !== null) && route.every((b, i) => path[i].length === 1 && (b === null ? typeof path[i][0] !== 'string' : path[i][0] === b));

/** A name as people write it. */
export const spelled = (text) => text.map((p) => (typeof p === 'string' ? p : '{}')).join('');

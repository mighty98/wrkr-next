// Crawling by template (live sites without a route table): pages found by
// following links are grouped by URL pattern, refined by the structure of the
// pages checked, and the page budget is spread across templates instead of
// spent first-in-first-out on one long list of product pages.
//
// Pattern: the route (the hash route on hash-routed apps, else the path) with
// id-like segments as :id and slug-like ones as :slug, plus the query's keys.
// Order: one page of every template first, in the order found; then more of
// each (up to perTemplate), each time the one that differs most from those of
// its template already taken (on a tie, the one farthest along the list). A template whose checked pages differ in
// structure (signatureOf) holds more than one page kind: it gets perTemplate
// more pages for each structure seen.
// Pages not checked are reported as "same template as" a checked page.

const ID = /^\d+$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^[0-9a-f]{12,}$|^[A-Za-z0-9_-]{20,}$/i;
// A slug: words joined by dashes, with a number in it or long enough to be a title.
const SLUG = (s) => /^[\w%]+(-[\w%]+){2,}$/.test(s) || (/^[\w%]+(-[\w%]+)+$/.test(s) && /\d/.test(s));

export function patternOf(url) {
  const u = new URL(url);
  const hashRoute = u.hash.length > 2 && u.hash.startsWith('#/');
  const [route, query] = hashRoute ? [u.hash.slice(1).split('?')[0], new URLSearchParams(u.hash.split('?')[1] ?? '')] : [u.pathname, u.searchParams];
  const path = route.split('/').map((s) => (ID.test(s) ? ':id' : SLUG(s) ? ':slug' : s)).join('/');
  const keys = [...new Set([...query.keys()])].sort();
  return `${hashRoute ? `${u.pathname}#` : ''}${path}${keys.length ? `?${keys.join('&')}` : ''}`;
}

// How unlike two URLs of one pattern are: differing segments and query values.
function distance(a, b) {
  const x = new URL(a), y = new URL(b);
  const sx = (x.pathname + x.hash).split(/[/#?&=]/), sy = (y.pathname + y.hash).split(/[/#?&=]/);
  let d = Math.abs(sx.length - sy.length);
  for (let i = 0; i < Math.min(sx.length, sy.length); i++) if (sx[i] !== sy[i]) d++;
  return d + (x.search === y.search ? 0 : 1);
}

export class TemplateQueue {
  constructor({ perTemplate = 3 } = {}) {
    this.perTemplate = perTemplate;
    this.templates = new Map(); // pattern -> { pattern, found: [url], taken: [url], signatures: Map(sig -> url) }
    this.seen = new Set();
  }

  add(url) {
    if (this.seen.has(url)) return false;
    this.seen.add(url);
    const p = patternOf(url);
    const t = this.templates.get(p) ?? this.templates.set(p, { pattern: p, found: [], taken: [], signatures: new Map() }).get(p);
    t.found.push(url);
    return true;
  }

  allowance(t) { return this.perTemplate * Math.max(1, t.signatures.size); }

  // The next page to check, or null.
  next() {
    const open = [...this.templates.values()].filter((t) => t.taken.length < Math.min(t.found.length, this.allowance(t)));
    if (!open.length) return null;
    // Templates with fewest pages taken first (one of each before a second of any), then in the order found.
    const fewest = Math.min(...open.map((t) => t.taken.length));
    const t = open.find((x) => x.taken.length === fewest);
    const left = t.found.filter((u) => !t.taken.includes(u));
    // Most unlike those taken; on a tie, the farthest along the list found.
    const pos = (u) => t.found.indexOf(u);
    const score = (u) => [Math.min(...t.taken.map((v) => distance(u, v))), Math.min(...t.taken.map((v) => Math.abs(pos(u) - pos(v))))];
    const better = (a, b) => { const [x, y] = [score(a), score(b)]; return x[0] > y[0] || (x[0] === y[0] && x[1] > y[1]); };
    const pick = t.taken.length ? left.reduce((best, u) => (better(u, best) ? u : best), left[0]) : left[0];
    t.taken.push(pick);
    return pick;
  }

  // A checked page's structure (signatureOf), to tell page kinds apart within a pattern.
  checked(url, signature) {
    const t = this.templates.get(patternOf(url));
    if (t && signature && !t.signatures.has(signature)) t.signatures.set(signature, url);
  }

  // Pages found but not checked, each with the checked page of its template.
  notChecked() {
    const out = [];
    for (const t of this.templates.values()) {
      for (const u of t.found) if (!t.taken.includes(u)) out.push({ url: u, template: t.pattern, sameAs: t.taken[0] ?? null });
    }
    return out;
  }

  summary() {
    return [...this.templates.values()].map((t) => ({ pattern: t.pattern, found: t.found.length, checked: t.taken.length, structures: t.signatures.size }));
  }
}

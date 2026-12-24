// Route coverage: the "miss nothing" metric.
//
// GODMODE-PLAN Phase 1c. Compares the static route DENOMINATOR (every route the
// app defines, from extract-routes) against the routes the dynamic engine
// actually REACHED, and reports: coverage %, which routes were reached, and
// the honest part: exactly which routes were NOT reached. That named-gap list
// is the "miss nothing" proof: not a hope, a measured number with the residual
// spelled out.
//
// A reached path is a concrete URL ("/tasks/5"); a denominator entry is a
// pattern ("/tasks/:id"). So each pattern is compiled to a matcher and a reached
// path counts for the most specific pattern it matches.
//
// Usage: node engine/static/coverage.mjs <appUrl> <reachedPathsFile>
//   (reachedPathsFile: one reached path/URL per line; the engine's states.json
//    paths, or anything that yields the paths it visited)

import { extractRoutes } from './extract-routes.mjs';
import { readFileSync } from 'node:fs';

// Compile a route pattern (Vue Router / Nuxt / generic) to an anchored RegExp.
// Handles :param, :param(regex), Nuxt :param(), and catch-alls (*, :x(.*)*).
export function routeToMatcher(pattern) {
  let p = pattern === '' ? '/' : pattern;
  if (p.length > 1) p = p.replace(/\/+$/, ''); // drop trailing slash except root
  const segs = p.split('/');
  const parts = segs.map((seg) => {
    if (seg === '') return '';
    // catch-all: * or :name(.*)* or :name*  -> matches the rest of the path
    if (seg === '*' || /:\w+\(\.\*\)\*?/.test(seg) || /:\w+\*$/.test(seg)) return '\u0000REST';
    // :name(regex)
    let m = seg.match(/^:(\w+)\(([^)]*)\)\*?$/);
    if (m) return m[2] === '' ? '[^/]+' : `(?:${m[2]})`;
    // :name() (Nuxt) or :name
    if (/^:\w+\(\)$/.test(seg) || /^:\w+$/.test(seg)) return '[^/]+';
    // (@:name, SvelteKit's /profile/@:user: the engine plants its value with the "@"
    // (render.js PLANTED: @item-1), recorded as @:param, before as :param.)
    if (/^@:\w+$/.test(seg)) return '(?:@[^/]+|:param)';
    // literal segment, possibly mixed with a :param (SvelteKit "@:user", "file-:id"):
    // escape regex specials, then turn any :param inside it into a segment matcher.
    return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:\w+/g, '[^/]+');
  });
  let body = parts.join('/');
  // A REST marker consumes the remainder (incl. nothing).
  body = body.replace(/\/?\u0000REST/, '(?:/.*)?');
  return new RegExp(`^${body}/?$`);
}

const specificity = (pattern) =>
  // more literal segments and fewer wildcards = more specific
  pattern.split('/').reduce((s, seg) => s + (seg.startsWith(':') || seg === '*' ? 0 : 2) + (seg ? 1 : 0), 0) -
  (pattern.includes('*') ? 5 : 0) -
  // (a repeatable param, :x(.*)*, ranks below the same one once, as Vue Router ranks it)
  (/\)[*+]$/.test(pattern) ? 1 : 0);

export const normalizePath = (u, basePath = '') => {
  let s = String(u).trim();
  if (!s) return '';
  try { if (/^https?:/i.test(s)) { const url = new URL(s); s = url.pathname + (url.hash || ''); } } catch {}
  // Hash-router: the route IS the URL fragment, so "/_/#/collections" and
  // "/react-admin-demo/#/orders" are the routes "/collections" and "/orders": the
  // served base path ("/_/", "/react-admin-demo/") is not part of the route. Taking
  // everything after the first "#" drops that base and also covers "/#/foo"/"#/foo".
  const h = s.indexOf('#');
  if (h >= 0) s = s.slice(h + 1).replace(/^!(?=\/)/, ''); // (AngularJS's #!/ prefix: Portainer)
  else if (basePath && basePath !== '/') {
    // No fragment: an app served under a base path reports routes relative to it,
    // and a bare hit on the base itself ("/react-admin-demo/") is the index route.
    const b = basePath.replace(/\/+$/, '');
    if (s === b || s === b + '/') s = '/';
    else if (s.startsWith(b + '/')) s = s.slice(b.length);
  }
  s = s.replace(/[?].*$/, '');        // drop query (incl. a query inside the fragment)
  if (!s.startsWith('/')) s = '/' + s;
  if (s.length > 1) s = s.replace(/\/+$/, '');
  return s;
};

// A run names a value it planted in an address :param (engine/state/render.js
// plantedPath): a number or an item-1, which a route's own regex,
// :projectId(\d+), is tested with.
export const plantedForms = (path) => (path.includes(':param') ? [path, ...['1', 'item-1'].map((v) => path.replaceAll(':param', v))] : [path]);

export function coverageReport({ denominator, reached, basePath = '' }) {
  // Build matchers, sorted most-specific-first so a concrete path is credited
  // to the tightest pattern it matches.
  const patterns = denominator
    .map((p) => ({ route: p, re: routeToMatcher(p), spec: specificity(p) }))
    .sort((a, b) => b.spec - a.spec);
  const hits = new Map(patterns.map((p) => [p.route, 0]));
  const unmatchedReached = [];

  for (const raw of reached) {
    const path = normalizePath(raw, basePath);
    if (!path) continue;
    const forms = plantedForms(path);
    const hit = patterns.find((p) => forms.some((f) => p.re.test(f)));
    if (hit) hits.set(hit.route, hits.get(hit.route) + 1);
    else unmatchedReached.push(path);
  }

  const reachedRoutes = [...hits].filter(([, n]) => n > 0).map(([r]) => r);
  const unreached = [...hits].filter(([, n]) => n === 0).map(([r]) => r);
  const total = denominator.length;
  return {
    total,
    reachedCount: reachedRoutes.length,
    coveragePct: total ? Math.round((reachedRoutes.length / total) * 1000) / 10 : 0,
    reachedRoutes: reachedRoutes.sort(),
    unreached: unreached.sort(),
    unmatchedReached: [...new Set(unmatchedReached)].sort(), // reached but not in the denominator
  };
}

if (process.argv[1]?.endsWith('coverage.mjs')) {
  const [url, reachedFile] = process.argv.slice(2);
  if (!url || !reachedFile) { console.error('usage: node engine/static/coverage.mjs <appUrl> <reachedPathsFile>'); process.exit(2); }
  const reached = readFileSync(reachedFile, 'utf8').split(/\r?\n/).filter(Boolean);
  extractRoutes(url).then(({ routes, parameterized }) => {
    const rep = coverageReport({ denominator: [...routes, ...parameterized], reached });
    console.log(`Denominator: ${rep.total} routes  |  Reached: ${rep.reachedCount}  |  Coverage: ${rep.coveragePct}%`);
    console.log(`\nUNREACHED (${rep.unreached.length}), the named gap ("miss nothing" residual):`);
    for (const r of rep.unreached) console.log(`  ${r}`);
    if (rep.unmatchedReached.length) {
      console.log(`\nReached but not in the static denominator (${rep.unmatchedReached.length}), dynamic/unknown routes to inspect:`);
      for (const r of rep.unmatchedReached) console.log(`  ${r}`);
    }
  }).catch((e) => { console.error('failed:', e.message || e); process.exit(1); });
}

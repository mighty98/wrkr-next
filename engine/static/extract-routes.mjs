// Static route extraction from a deployed app's served bundles.
//
// Part of the completeness engine (GODMODE-PLAN Phase 1a): build the DENOMINATOR
// of routes that exist in an app, so exploration coverage can be measured against
// it and the unreached routes named. This is the "miss nothing" proof's route half.
//
// Why static, and why it survives minification: route *paths* are string literals
// ("/login", "/user/:id") that minifiers keep verbatim, and route tables keep the
// `path` key because the framework reads it by that name (property-name mangling is
// rare in shipped bundles). So scanning the served bundles for route-shaped `path`
// literals recovers the route set from a minified, source-map-less prod bundle.
//
// This is a measurement-support tool (it builds the denominator we measure against
// and whose residual we name): not an accessibility verdict, so a best-effort
// static pass is appropriate; what it misses is reported as the named residual,
// never hidden. A later pass upgrades the regex scan to an AST walk and adds
// runtime router introspection for the frameworks that expose it.
//
// Usage: node engine/static/extract-routes.mjs <url>

const SCRIPT_SRC = /<script[^>]+src\s*=\s*(["'])((?:(?!\1).)*)\1/gi;
const MODULE_PRELOAD = /<link[^>]+rel\s*=\s*(["'])(?:module)?preload\1[^>]*href\s*=\s*(["'])((?:(?!\2).)*)\2/gi;
// A `path:"..."` / `path:'...'` entry inside a route-table object. Covers React
// Router (data routers and JSX-compiled <Route path=...>), Vue Router, Angular,
// and anything else that uses the conventional `path` key.
// Note the backtick in the quote class: rolldown/esbuild minifiers emit string
// literals as template strings, so route paths ship as `path:`/login`` not
// `path:"/login"`. Requiring a quote also discards the framework-internal cases
// (`path:e`, `path:r.record`) where `path:` is followed by a variable, not a
// literal: those are Vue Router's own code, not app routes.
const PATH_KEY = /[{,]\s*path\s*:\s*(["'`])((?:(?!\1).)*)\1/g;

export async function fetchText(url) {
  const res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'wrkr-denominator/0.1' } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  return await res.text();
}

// Pull the served script/preload URLs out of the HTML shell, resolved absolute.
// A string literal inside a bundle that names another same-origin JS chunk,
// i.e. a dynamic-import / lazy-route target. Code-split apps (Vite route
// splitting, Nuxt) reference most of their chunks this way, not in the HTML.
const CHUNK_REF = /["'`]([\w./@-]+\.m?js)["'`]/g;
const stripHash = (u) => String(u).split('#')[0];
const WEBPACK_CHUNKS = /(?:\(\{([^{}]*)\}\[[\w$]+\]\|\|[\w$]+\)|[\w$]+)\s*\+\s*"([^"]*)"\s*\+\s*\{([^{}]*)\}\[[\w$]+\]\s*\+\s*"(\.m?js)"/g;
const MAP_ENTRY = /(?:(\d+)|"([^"]+)"):"([^"]+)"/g;

// Transitively collect same-origin JS chunks: start from the HTML's scripts,
// then follow chunk-filename literals found inside each chunk, bounded. This
// recovers the lazily-loaded route and vendor chunks the initial HTML never
// references, so the route denominator (and framework scan) see the whole app,
// not just its shell. Fetches that 404 are harmless and skipped.
export async function collectChunks(url, { max = 250, concurrency = 12 } = {}) {
  const origin = new URL(url).origin;
  const seen = new Map(); // absolute url -> code | null
  const html = await fetchText(url);
  const queue = [...new Set(bundleUrls(html, url).map(stripHash))];
  const queued = new Set(queue);
  const order = [];

  const refsIn = (code, baseUrl) => {
    CHUNK_REF.lastIndex = 0;
    let m;
    while ((m = CHUNK_REF.exec(code))) {
      const ref = m[1];
      if (/^https?:/i.test(ref) || ref.includes('${')) continue;
      let child;
      try { child = stripHash(new URL(ref, baseUrl).href); } catch { continue; }
      if (new URL(child).origin !== origin) continue;
      if (!seen.has(child) && !queued.has(child)) { queued.add(child); queue.push(child); }
    }
    // A webpack runtime names its lazy chunks from maps, not literals:
    // `({1:"common"}[e]||e)+"."+{1:"2ec7…",7:"a21d…"}[e]+".js"` is common.2ec7….js
    // and 7.a21d….js, relative to the page.
    WEBPACK_CHUNKS.lastIndex = 0;
    while ((m = WEBPACK_CHUNKS.exec(code))) {
      const names = Object.fromEntries([...(m[1] ?? '').matchAll(MAP_ENTRY)].map((e) => [e[1] ?? e[2], e[3]]));
      for (const e of m[3].matchAll(MAP_ENTRY)) {
        const id = e[1] ?? e[2];
        let child;
        try { child = stripHash(new URL(`${names[id] ?? id}${m[2]}${e[3]}${m[4]}`, url).href); } catch { continue; }
        if (!seen.has(child) && !queued.has(child)) { queued.add(child); queue.push(child); }
      }
    }
  };

  // Some apps don't reference their entry chunks with <script src>: SvelteKit (and
  // other inline-bootstrapped apps) ship an inline module script that import()s
  // `./_app/immutable/entry/start.*.js`. bundleUrls only sees <script src>/preload
  // links, so those apps start with an empty queue. Scan the HTML itself for chunk
  // refs too, so the entry chunks (and from them the whole graph) are discovered.
  refsIn(html, url);

  // Cooperative worker pool: each worker drains the shared queue, and chunk refs
  // discovered along the way are picked up by workers still running in the same
  // wave. The outer loop re-spawns if new refs arrived after a wave drained.
  const worker = async () => {
    while (seen.size < max) {
      const abs = queue.shift();
      if (abs === undefined) return;
      if (seen.has(abs)) continue;
      let code = null;
      try { code = await fetchText(abs); } catch { try { code = await fetchText(abs); } catch {} }
      // (A page, not a script: a server answering every unknown address with the app's own
      // index.html. Directus's 413 scripts were read as 1999, and which 1999 changed from
      // run to run, with them the build's hash and its map's cache.)
      if (code && /^\s*<(?:!doctype|html|head|body)/i.test(code)) code = null;
      seen.set(abs, code);
      order.push(abs);
      if (code) refsIn(code, abs);
    }
  };
  while (queue.length && seen.size < max) {
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  }
  return { html, chunks: order, code: seen };
}

export function bundleUrls(html, baseUrl) {
  const urls = new Set();
  for (const re of [SCRIPT_SRC, MODULE_PRELOAD]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(html))) {
      const href = m[m.length - 1];
      if (!href || href.startsWith('data:')) continue;
      try {
        const abs = new URL(href, baseUrl).href;
        if (/\.m?js(\?|$)/i.test(abs)) urls.add(abs);
      } catch {}
    }
  }
  return [...urls];
}

// --- File-based routers: the route table is in the JS, keyed by path ----------
//
// A config router (React Router, Vue Router, Angular) ships `path:"/x"` literals,
// which PATH_KEY above catches. A FILE-BASED router (SvelteKit, Solid Start, Next
// Pages Router) has no `path:` in the app source: the path comes from the file's
// location in the source tree: but the build still MUST compile a client route
// table so the browser can match URLs, and it ships that table keyed BY the path.
// SvelteKit, verbatim from a prod bundle:
//     dictionary = {"/":[-4],"/article/[slug]":[-5],"/login":[-8],"/settings":[-13], ...}
// The paths are OBJECT KEYS, not `path:` values: which is the whole reason the
// value-form scan missed them. First principles: it's all JS, and a route table
// is a JS object (or array) of route-shaped strings. We recover it by that SHAPE,
// framework-agnostically, instead of by any one framework's keyword.
//
// The honest boundary: when routing is a SERVER concern (Next App Router streams
// RSC, SSR-only apps match on the server) there is no client route table to read.
// That shows up here as "no key-routes found" and is reported as the named
// residual: the same server-session boundary that limits signed-in reach.

// Bracket-param syntaxes across file-based routers:
//   SvelteKit/Next  [slug] [id=matcher] [[optional]] [...rest] [[...rest]]
//   (group) is a LAYOUT group, never a URL segment -> dropped.
// Canonicalize to :param / :param? / * so routes from different frameworks are
// comparable, and mark a route "parameterized" (a real route pattern whose
// concrete fill is runtime data: named residual on the fill, not a missed route).
const paramName = (s) => s.split('=')[0].replace(/[^\w$]/g, '') || 'p';
function canonicalizeRoute(raw) {
  // (A string in the bundle's source: `(\\d+)` in a param's regex is `(\d+)`.)
  let p = String(raw).replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/').replace(/\\\\/g, '\\');
  // Config routers (Angular, Vue Router children) ship RELATIVE paths,
  // `path:'article'`, and `path:''` for the index: not leading-slash absolute.
  // Anchor them so the coverage matcher can align a reached `/article` to the
  // table entry. The shape-harvest path is unaffected: routeKeyOk already
  // requires a leading slash (or the empty index key) before this runs.
  if (!p.startsWith('/')) p = '/' + p;
  const out = [];
  for (const seg of p.split('/')) {
    if (seg === '') { out.push(''); continue; }
    if (/^\(.*\)$/.test(seg)) continue;                                   // layout group: not a URL segment
    let m;
    if ((m = seg.match(/^@?\[\[?\.\.\.(.+?)\]?\]$/))) { out.push('*'); continue; }          // [...rest] / [[...rest]]
    if ((m = seg.match(/^(@?)\[\[(.+?)\]\]$/)))      { out.push(m[1] + ':' + paramName(m[2]) + '?'); continue; } // [[opt]]
    if ((m = seg.match(/^(@?)\[(.+?)\]$/)))          { out.push(m[1] + ':' + paramName(m[2])); continue; }       // [req]/@[user]
    if (/[[\]${}]/.test(seg)) return null;                                 // unresolved interpolation in a segment
    out.push(seg);
  }
  let path = out.join('/').replace(/\/{2,}/g, '/');
  if (path === '') path = '/';
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path;
}
const isParam = (p) => /:|\*/.test(p);

// --- Next.js App Router: the route table isn't in the client bundle ---
//
// The server renders each route and streams it as RSC flight data
// (`self.__next_f.push([1,"…"])` in the HTML). What a client needs of the
// routes travels there: a page's own chunk (`static/chunks/app/<segments>/
// page-<hash>.js`, its route in its path) and the props a server layout
// hands the client, such as a refine app's resource table
// (`resources:[{name:"categories",show:"/categories/:id"}]`: its list,
// create, edit, show and clone routes). Returns { routes, parameterized }
// or null when the page isn't an App Router page.
const RESOURCE_ACTION = /"(list|create|edit|show|clone)":"(\/[^"]*)"/g;
// (A page's or a nested layout's chunk: the root layout is every app's.
// Segments are URL-encoded there: app/categories/%5Bid%5D/layout-….js.)
const APP_PAGE = /static\/chunks\/app\/((?:[^"'\\\s/]+\/)+)(?:page|layout)-\w+\.js|static\/chunks\/app\/page-\w+\.js/g;
export function harvestAppRouter(html) {
  if (!/self\.__next_f\.push/.test(html)) return null;
  // (The flight data is JSON inside JS strings: unescaped once.)
  const flight = [...html.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)].map((m) => { try { return JSON.parse(`"${m[1]}"`); } catch { return ''; } }).join('');
  const text = `${html}\n${flight}`;
  const routes = new Set();
  const parameterized = new Set();
  const add = (raw) => { const c = canonicalizeRoute(raw); if (c != null) (isParam(c) ? parameterized : routes).add(c); };
  for (const m of flight.matchAll(RESOURCE_ACTION)) add(m[2]);
  for (const m of text.matchAll(APP_PAGE)) { try { add(`/${decodeURIComponent(m[1] ?? '')}`); } catch {} }
  if (routes.size + parameterized.size < 1) return null;
  return { routes, parameterized };
}

// Is this string, used as an object key or array element, route-shaped? Stricter
// than looksLikeRoute: must start with "/" (or be the empty index key), be short,
// no extension/space/scheme. The cluster requirement below guards the rest.
function routeKeyOk(raw) {
  const p = String(raw).replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/');
  if (p === '') return true;
  if (!p.startsWith('/')) return false;
  if (p.length > 120 || /\s|[<>"]|https?:/.test(p)) return false;
  if (/\.(js|css|png|jpe?g|svg|gif|webp|avif|woff2?|ttf|json|map|ico|mjs|txt|xml|wasm)$/i.test(p)) return false;
  return /^\/[\w$[\]().:@~%*=\-/]*$/.test(p);
}

// A route table is recognized by shape: route-shaped string literals used as
// OBJECT KEYS (`"/x":`) that CLUSTER: minified tables pack keys tightly, so a
// real table has >=2 route-shaped keys close together, while a lone `"/x":` (an
// icon map, an i18n entry) does not.
//
// Two shapes, and only as a FILE-BASED FALLBACK (see extractRoutes): a config
// router already gives its table precisely via `path:`, and an app has ONE router
// hence one table form, so we never run this on a config app. That matters because
// an API path (`/user/settings/email`) is the same SHAPE as a UI route: the only
// thing separating them is which table they live in. Reading the router's own
// table (value form when present, these forms when not) gets UI routes, not the
// app's fetch-endpoint constants. Returns canonical { routes, parameterized }.
//
//   KEY form  {"/x":[...],"/y":[...]}   SvelteKit `dictionary`, any path-keyed table.
//   ARR form  ["/x","/y","/z"]          Next Pages Router `sortedPages`, vinxi routes.
//
// The `(?!function...)` lookahead on KEY rejects a Webpack/CommonJS module map
// (`"/KAi":function(t,e,n){...}`, hashed module ids that happen to start with "/"),
// never a route table (which maps a path to node-id arrays, strings, or import()
// thunks, not to an inline function body).
const KEY_LIT = /(["'`])((?:(?!\1).){0,120})\1\s*:\s*(?!function[\s*(])/g;
const ARR_LIT = /(["'`])((?:(?!\1).){0,120})\1\s*(?=[,\]])/g; // "literal", or "literal"] (array element)
const CLUSTER_WINDOW = 200;
// A path table declared right after an absolute base URL is that site's paths,
// joined to it for links (twenty's `y="https://docs.twenty.com",c={KEY:"/developers/…"}`,
// its docs), not the app's screens. Its object literal is left out.
const BASE_THEN_TABLE = /=\s*(["'`])https?:\/\/[^"'`\s/]+[^"'`\s]*\1\s*[,;]\s*(?:(?:export\s+)?(?:const|let|var)\s+)?[\w$]+\s*=\s*\{/g;
function linkTables(code) {
  const spans = [];
  BASE_THEN_TABLE.lastIndex = 0;
  let m;
  while ((m = BASE_THEN_TABLE.exec(code))) {
    const start = m.index + m[0].length - 1;
    let depth = 0;
    let end = start;
    for (let q = null; end < code.length; end++) {
      const ch = code[end];
      if (q) { if (ch === '\\') end++; else if (ch === q) q = null; continue; }
      if (ch === '"' || ch === "'" || ch === '`') q = ch;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) break;
    }
    spans.push([start, end]);
  }
  return spans;
}
export function harvestTableRoutes(code) {
  const routes = new Set();
  const parameterized = new Set();
  const links = linkTables(code);
  const inLinks = (i) => links.some(([a, b]) => i > a && i < b);
  for (const re of [KEY_LIT, ARR_LIT]) {
    re.lastIndex = 0;
    const hits = [];
    let m;
    while ((m = re.exec(code))) if (routeKeyOk(m[2]) && !inLinks(m.index)) hits.push({ raw: m[2], i: m.index });
    // Keep only clustered hits: a hit with a route-shaped neighbor within the window.
    for (let k = 0; k < hits.length; k++) {
      const near =
        (k > 0 && hits[k].i - hits[k - 1].i <= CLUSTER_WINDOW) ||
        (k < hits.length - 1 && hits[k + 1].i - hits[k].i <= CLUSTER_WINDOW);
      if (!near) continue;
      const c = canonicalizeRoute(hits[k].raw);
      if (c == null) continue;
      (isParam(c) ? parameterized : routes).add(c);
    }
  }
  return { routes, parameterized };
}

// --- Hash-router SPAs: the route table is the set of `#/…` fragment literals ---
//
// A hash-router app (svelte-spa-router as in PocketBase's admin, React HashRouter)
// navigates by the URL FRAGMENT: a route ships verbatim as a string literal like
// `#/collections`: in nav-link hrefs and the router's own match table. This is the
// SIGNAL that fixes the wrong-table bug on hash routers. `/api/collections` (a fetch
// endpoint) and `/collections` (a UI route) are string-identical in path SHAPE, so
// the shape-harvest cannot tell them apart and grabs the clustered `/api/*` client
// constants. But a `#/` literal is unambiguous: the fragment is a browser-only
// construct an API endpoint never carries, so `#/collections` is cleanly a route.
// We harvest those, and when present they are authoritative: the app IS a hash
// router, and its route table is exactly this set, not any `/api/*` shape cluster.
const HASH_ROUTE = /(["'`])#(\/(?:(?!\1).)*)\1/g;
function harvestHashRoutes(sources) {
  const routes = new Set();
  const parameterized = new Set();
  for (const code of sources) {
    HASH_ROUTE.lastIndex = 0;
    let m;
    while ((m = HASH_ROUTE.exec(code))) {
      const raw = m[2].split('?')[0].split('#')[0]; // drop a trailing query / nested hash
      if (!routeKeyOk(raw)) continue;
      const c = canonicalizeRoute(raw);
      if (c == null) continue;
      (isParam(c) ? parameterized : routes).add(c);
    }
  }
  return { routes, parameterized };
}

// --- react-admin: routes are GENERATED from <Resource name=…> declarations ------
//
// react-admin ships no route table of path literals: it builds routes at runtime
// from a cluster of `<Resource name="orders" list=… edit=… />` declarations, so the
// value-form scan sees only the resources' relative sub-paths (`:id/*`, `create/*`)
// and a `${props.name}/*` dynamic. First principles: those Resource declarations ARE
// the route table, just expressed as component config. We recover it by shape,
// minified as `jsx(ResourceComp,{name:"orders",...Dh})`: then expand each resource
// to the routes react-admin actually registers for it: a resource with a `list`
// component gets `/orders`, `create` gets `/orders/create`, `edit` gets `/orders/:id`,
// `show` gets `/orders/:id/show`. The config lives in a spread var (`...Dh`), which we
// resolve to read which of those four ops the resource declares, so we add only the
// routes that exist, not a blind four-per-resource guess.
//
// This fires only when a cluster (>=2) of same-component `{name:"slug",…}` calls whose
// config carries route-op keys is found: react-admin's own shape, so a plain React
// app, or a form's `{name:"email"}` input, never trips it.
const RESOURCE_DECL = /jsxs?\s*\(\s*([\w$.]+)\s*,\s*\{\s*name\s*:\s*(["'`])([a-z][\w-]*)\2\s*,([^{}]{0,220})/g;
function resolveSpread(sources, ident) {
  const re = new RegExp('(?:^|[,;{ ])' + ident.replace(/\$/g, '\\$') + '\\s*=\\s*\\{([^{}]{0,300})');
  for (const code of sources) { const m = code.match(re); if (m) return m[1]; }
  return '';
}
function harvestResourceRoutes(sources) {
  // Collect { comp, name, opsText } for every resource-shaped declaration.
  const decls = [];
  const byComp = new Map();
  for (const code of sources) {
    RESOURCE_DECL.lastIndex = 0;
    let m;
    while ((m = RESOURCE_DECL.exec(code))) {
      const [, comp, , name, rest] = m;
      let opsText = rest;
      for (const s of rest.matchAll(/\.\.\.([\w$]+)/g)) opsText += ' ' + resolveSpread(sources, s[1]);
      if (!/\b(list|create|edit|show)\s*:/.test(opsText)) continue; // not a resource config
      decls.push({ comp, name, opsText });
      byComp.set(comp, (byComp.get(comp) || 0) + 1);
    }
  }
  // Keep only declarations whose component is used as a resource >=2 times: the
  // cluster that confirms it's the Resource component, not a one-off named element.
  const resources = decls.filter((d) => byComp.get(d.comp) >= 2);
  if (!resources.length) return null;

  const routes = new Set();
  const parameterized = new Set();
  const seen = new Set();
  for (const { name, opsText } of resources) {
    if (seen.has(name)) continue;
    seen.add(name);
    const base = '/' + name;
    if (/\blist\s*:/.test(opsText) || !/\b(create|edit|show)\s*:/.test(opsText)) routes.add(base);
    if (/\bcreate\s*:/.test(opsText)) routes.add(base + '/create');
    if (/\bedit\s*:/.test(opsText)) parameterized.add(base + '/:id');
    if (/\bshow\s*:/.test(opsText)) parameterized.add(base + '/:id/show');
  }
  // react-admin's own non-resource routes are declared in <CustomRoutes> with
  // ABSOLUTE `path:"/segments"` literals; the relative fragments (`reviews`,
  // `:id/*`) are resource-internal and are now covered by the expansion above.
  const ABS_PATH = /[{,]\s*path\s*:\s*(["'`])(\/(?:(?!\1).)*)\1/g;
  for (const code of sources) {
    ABS_PATH.lastIndex = 0;
    let m;
    while ((m = ABS_PATH.exec(code))) {
      if (!looksLikeRoute(m[2])) continue;
      const c = canonicalizeRoute(m[2]);
      if (c == null || c === '/*') continue; // catch-all wrapper, not a distinct UI route
      (isParam(c) ? parameterized : routes).add(c);
    }
  }
  return { routes, parameterized };
}

// --- Angular: the router config, nested and lazily loaded --------------------
//
// Angular's routes are arrays of `{path, component, children, loadChildren,
// redirectTo}` objects, and a route's path is its ancestors' joined: the
// profile module's `{path:":username", children:[{path:""},{path:"favorites"}]}`
// mounted at `{path:"profile", loadChildren:"./profile/profile.module#ProfileModule"}`
// is /profile/:username and /profile/:username/favorites; /profile alone matches
// nothing ("Cannot match any routes"). Read flat, every `path:` literal looks like
// a top-level route, and the router's own error message (its example config,
// `{ path: 'dashboard', component: DashboardComponent }`, inside a string) adds
// routes no app has. So the arrays are parsed as the router reads them: a route
// with children or a lazy module is only its children; `redirectTo` and `**`
// aren't screens; a lazy module's routes come from the chunk that defines it
// (named by the loadChildren string's `#Module`, or the chunk file it imports).
// An array inside a string never parses: its newlines are `\n` escapes, not
// white space.
const ROUTE_ARRAY = /\[\s*\{\s*path\s*:\s*["'`]/g;
// The index just past the bracket closing the one at `i`, strings skipped.
function closeOf(code, i) {
  const stack = [];
  for (let j = i; j < code.length; j++) {
    const c = code[j];
    if (c === '"' || c === "'" || c === '`') {
      for (j++; j < code.length && code[j] !== c; j++) if (code[j] === '\\') j++;
    } else if (c === '[' || c === '{' || c === '(') stack.push(c);
    else if (c === ']' || c === '}' || c === ')') { stack.pop(); if (!stack.length) return j + 1; }
  }
  return -1;
}
// The top-level comma-separated parts of a bracketed literal's inside.
function partsOf(text) {
  const out = [];
  let depth = 0, from = 0;
  for (let j = 0; j < text.length; j++) {
    const c = text[j];
    if (c === '"' || c === "'" || c === '`') { for (j++; j < text.length && text[j] !== c; j++) if (text[j] === '\\') j++; }
    else if ('[{('.includes(c)) depth++;
    else if (']})'.includes(c)) depth--;
    else if (c === ',' && depth === 0) { out.push(text.slice(from, j).trim()); from = j + 1; }
  }
  const last = text.slice(from).trim();
  if (last) out.push(last);
  return out;
}
const unquote = (v) => (/^(["'`])(.*)\1$/s.test(v) ? v.slice(1, -1) : null);
function routeObject(text) {
  const props = {};
  for (const part of partsOf(text.slice(1, -1))) {
    // (`key: value`, or a method: `redirect(to){…}`.)
    const m = part.match(/^["'`]?([\w$]+)["'`]?\s*:\s*([\s\S]*)$/) ?? part.match(/^(?:async\s+)?([\w$]+)\s*(\([\s\S]*)$/);
    if (m) props[m[1]] = m[2];
  }
  return props;
}
export function harvestAngularRoutes(chunks, code) {
  const sources = chunks.map((url) => ({ url, code: code.get(url) ?? '' }));
  if (!sources.some((s) => /\bloadChildren\s*:|ɵmod|ɵcmp|ngfactory/.test(s.code))) return null;
  // Every route array outside another's span, per chunk.
  const rootsOf = (src) => {
    const roots = [];
    ROUTE_ARRAY.lastIndex = 0;
    let m;
    while ((m = ROUTE_ARRAY.exec(src))) {
      const end = closeOf(src, m.index);
      if (end < 0) continue;
      roots.push(src.slice(m.index, end));
      ROUTE_ARRAY.lastIndex = end;
    }
    return roots;
  };
  const roots = new Map(sources.map((s) => [s.url, rootsOf(s.code)]));
  const routes = new Set();
  const parameterized = new Set();
  const redirects = new Set();
  const lazyOf = (spec, from) => {
    const file = spec.match(/["'`]\.?\/?([\w.-]+\.m?js)["'`]/)?.[1];
    const mod = spec.match(/#(\w+)/)?.[1] ?? [...spec.matchAll(/\.(\w+Module)\b/g)].pop()?.[1];
    const pick = sources.find((s) => s.url !== from && roots.get(s.url).length && ((file && s.url.endsWith(`/${file}`)) || (mod && new RegExp(`\\b${mod}(?:NgFactory)?\\b`).test(s.code))));
    return pick?.url ?? null;
  };
  const join = (a, b) => `${a.replace(/\/$/, '')}/${b}`.replace(/\/+$/, '') || '/';
  const walk = (arrayText, prefix, chunk, seen) => {
    for (const part of partsOf(arrayText.slice(1, -1))) {
      if (!part.startsWith('{')) continue;
      const r = routeObject(part);
      const path = r.path != null ? unquote(r.path.trim()) : null;
      if (path == null || path === '**') continue;
      const full = join(prefix, path);
      if (r.redirectTo) { redirects.add(full); continue; }
      if (r.children?.trim().startsWith('[')) walk(r.children.trim(), full, chunk, seen);
      if (r.loadChildren) {
        const lazy = lazyOf(r.loadChildren, chunk);
        if (lazy && !seen.has(lazy)) for (const a of roots.get(lazy)) walk(a, full, lazy, new Set([...seen, lazy]));
        continue;
      }
      if (r.children) continue;
      if (r.component || r.loadComponent) (/[:*]/.test(full) ? parameterized : routes).add(full);
    }
  };
  // (The roots of the app: arrays in chunks no lazy route loads.)
  const lazyChunks = new Set();
  for (const s of sources) for (const a of roots.get(s.url)) for (const spec of a.matchAll(/loadChildren\s*:\s*((?:["'`][^"'`]*["'`])|(?:[^,}]*\([^)]*\)[^,}]*))/g)) { const l = lazyOf(spec[1], s.url); if (l) lazyChunks.add(l); }
  for (const s of sources) if (!lazyChunks.has(s.url)) for (const a of roots.get(s.url)) walk(a, '/', s.url, new Set([s.url]));
  if (routes.size + parameterized.size < 1) return null;
  return { routes, parameterized, redirects };
}

// A config router given its table as `routes:[{path:…}]` (Vue Router's
// createRouter), read the way it matches: a child's relative path joins its
// parent's (`/admin` + `users` is /admin/users), an absolute child stays as
// it is (`/migrate/:service` under /user/settings), and a record with a
// `redirect` is a redirect, not a screen. Read flat, the children's paths
// would be routes of their own (/users) and the real ones missing.
// (A record's path need not be its first key: Vue RealWorld's is
// `routes:[{name:`global-feed`,path:`/`,…}`.)
const ROUTES_TABLE = /\broutes\s*:\s*(?=\[\s*\{[^{}[\]]{0,200}?\bpath\s*:\s*["'`])/g;
// (Nuxt's generated table is a variable, not `routes:`: B_=[{name:`index`,
// path:`/`,…,component:…},{name:`admin`,path:`/admin`,children:[{path:`backups`}]}].
// Read flat, Mealie's /admin/backups was /backups, /g/:groupSlug/r/create/ai
// was /ai: some 25 of 62 routes addresses the app doesn't have.)
const NUXT_TABLE = /=\s*(?=\[\s*\{\s*name\s*:[^,{}[\]]{1,80},\s*path\s*:\s*["'`])/g;
export function harvestConfigRouteTree(chunks, code) {
  const routes = new Set();
  const parameterized = new Set();
  const redirects = new Set();
  // (The source's string escapes: `(\\d+)` in the bundle is `(\d+)`.)
  const pathOf = (r) => (r.path != null ? unquote(r.path.trim())?.replace(/\\(.)/g, '$1') : null);
  const walk = (arrayText, prefix) => {
    for (const part of partsOf(arrayText.slice(1, -1))) {
      if (!part.startsWith('{')) continue;
      const r = routeObject(part);
      const path = pathOf(r);
      if (path == null) continue;
      const full = path.startsWith('/') ? path : `${prefix.replace(/\/$/, '')}/${path}`.replace(/(.)\/+$/, '$1');
      if (r.children?.trim().startsWith('[')) walk(r.children.trim(), full);
      if (r.redirect) redirects.add(full);
      else if (r.component || r.components) (/[:*]/.test(full) ? parameterized : routes).add(full);
    }
  };
  for (const url of chunks) {
    const src = code.get(url) ?? '';
    for (const table of [ROUTES_TABLE, NUXT_TABLE]) {
      table.lastIndex = 0;
      let m;
      while ((m = table.exec(src))) {
        const at = m.index + m[0].length;
        const end = closeOf(src, at);
        if (end > at) walk(src.slice(at, end), '/');
      }
    }
  }
  for (const r of redirects) { routes.delete(r); parameterized.delete(r); }
  if (routes.size + parameterized.size < 3) return null;
  return { routes, parameterized, redirects };
}

// React Router routes written as JSX, compiled to jsx(Route, {path, element, children}) calls
// inside jsx(Routes, {children: [...]}) blocks. Children join their parents' paths. A route
// with a splat child (`*`, `/*`, or children [``,`*`].map(...)) hands the rest of the address
// to its element, and the <Routes> blocks that element's code reaches list paths relative to
// it: Shlink's /server/:serverId renders /overview, /create-short-url, and its
// /short-code/:shortCode/visits renders by-time, list and the rest. A block goes under the
// splat whose element reaches it in the fewest references; a block no splat reaches is a root.
const JSX_CALL = /(?:\(\s*0\s*,\s*[\w$]+\.)?\b(?:jsxs?|jsxDEV|createElement)\)?\(\s*([\w$]+)\s*,\s*(?=\{)/g;
const JSX_HEAD = '(?:\\(\\s*0\\s*,\\s*[\\w$]+\\.)?\\b(?:jsxs?|jsxDEV|createElement)\\)?\\(\\s*';
const esc = (s) => s.replace(/\$/g, '\\$');
// The end of the expression starting at `i`: the first top-level `,` or `;`, or the bracket
// closing an enclosing one.
function exprEnd(code, i) {
  let depth = 0;
  for (let j = i; j < code.length; j++) {
    const c = code[j];
    if (c === '"' || c === "'" || c === '`') { for (j++; j < code.length && code[j] !== c; j++) if (code[j] === '\\') j++; }
    else if ('[{('.includes(c)) depth++;
    else if (']})'.includes(c)) { if (--depth < 0) return j; }
    else if ((c === ',' || c === ';') && depth === 0) return j;
  }
  return code.length;
}
export function harvestJsxRoutes(sources, urls = []) {
  const calls = [];
  sources.forEach((src, si) => {
    JSX_CALL.lastIndex = 0;
    let m;
    while ((m = JSX_CALL.exec(src))) {
      const at = m.index + m[0].length;
      const end = closeOf(src, at);
      if (end > at) calls.push({ si, comp: m[1], at: m.index, props: src.slice(at, end) });
    }
  });
  // (The Route component, per bundle, since each chunk minifies its imports to its own
  // names: the one most often given a path or index there.)
  const counts = new Map();
  for (const c of calls) if (/^\{\s*(?:path|index)\s*:/.test(c.props)) {
    const k = `${c.si} ${c.comp}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const routeOf = new Map();
  for (const [k, n] of [...counts].sort((a, b) => b[1] - a[1])) {
    const [si, comp] = k.split(' ');
    if (n >= 2 && !routeOf.has(+si)) routeOf.set(+si, comp);
  }
  if (!routeOf.size || [...counts.values()].reduce((a, b) => a + b, 0) < 3) return null;
  const headRe = new Map();
  const isRouteIn = (si) => {
    if (!headRe.has(si)) headRe.set(si, routeOf.has(si) ? new RegExp(`^${JSX_HEAD}${esc(routeOf.get(si))}\\s*,\\s*\\{`) : null);
    return headRe.get(si);
  };
  // (A child that is a Route call, or a fragment of them: as written, behind a condition
  // (`cond && <Route/>`, `cond ? <Route/> : …`), or in a variable assigned just before, as
  // the React Compiler's memo temporaries are: `t25=jsx(Route,{…})` … `children:[t24,t25]`.)
  const headOf = (si) => `${JSX_HEAD}(?:${esc(routeOf.get(si))}|[\\w$.]*Fragment)\\s*,\\s*\\{`;
  const headRe2 = new Map();
  const isHeadIn = (si) => {
    if (!headRe2.has(si)) headRe2.set(si, routeOf.has(si) ? new RegExp(`^${headOf(si)}`) : null);
    return headRe2.get(si);
  };
  const varsCache = new Map();
  const routeVars = (si) => {
    if (varsCache.has(si)) return varsCache.get(si);
    const vars = new Map(), src = sources[si];
    const re = new RegExp(`(?<![\\w$.])([A-Za-z_$][\\w$]*)\\s*=\\s*(?:!?[\\w$.]+\\s*(?:&&|\\?)\\s*)?(?=${headOf(si)})`, 'g');
    let m;
    while ((m = re.exec(src))) {
      const from = m.index + m[0].length;
      const list = vars.get(m[1]) ?? [];
      list.push({ at: m.index, text: src.slice(from, exprEnd(src, from)).trim() });
      vars.set(m[1], list);
    }
    varsCache.set(si, vars);
    return vars;
  };
  const asRoute = (si, part, at) => {
    const re = isHeadIn(si);
    if (!re) return null;
    if (re.test(part)) return part;
    if (/^[A-Za-z_$][\w$]*$/.test(part)) {
      // (The nearest assignment of a Route call to it before here; `t25=$[38]`, the memo
      // cache read, is not one.)
      const at2 = (routeVars(si).get(part) ?? []).filter((x) => x.at < at && at - x.at < 50000).pop();
      return at2 ? at2.text : null;
    }
    // (The condition must be this child's own, not one deep inside another element.)
    const m = part.match(new RegExp(`(?:&&|\\?)\\s*(?=${headOf(si)})`));
    return m && partsOf(`${part.slice(0, m.index)},x`).length === 2 && !/[([{]/.test(part.slice(0, m.index).replace(/\([^()]*\)|\[[^[\]]*\]/g, '')) ? part.slice(m.index + m[0].length) : null;
  };
  const elementOf = new RegExp(`\\belement\\s*:\\s*${JSX_HEAD}([\\w$]+)`);
  // (Definitions by name, per source: where `Name=` or `function Name(` starts and ends.)
  const defCache = new Map(), defIndex = new Map();
  const defOf = (si, name) => {
    const key = `${si}:${name}`;
    if (defCache.has(key)) return defCache.get(key);
    const src = sources[si];
    // (Every name's first definition, found in one pass over the bundle.)
    if (!defIndex.has(si)) {
      const idx = new Map();
      const re = /(?<![\w$.])(?:function\s+([A-Za-z_$][\w$]*)\s*\(|class\s+([A-Za-z_$][\w$]*)\b|([A-Za-z_$][\w$]*)\s*=(?![=>]))/g;
      let m;
      while ((m = re.exec(src))) {
        const nm = m[1] ?? m[2] ?? m[3];
        if (!idx.has(nm)) idx.set(nm, { at: m.index + m[0].length, block: !m[3] });
      }
      defIndex.set(si, idx);
    }
    const hit = defIndex.get(si).get(name);
    let def = null;
    if (hit) {
      const from = hit.at;
      const to = hit.block ? closeOf(src, src.indexOf('{', from)) : exprEnd(src, from);
      def = { from, to: to > from ? to : from };
    }
    defCache.set(key, def);
    return def;
  };
  // (`N9.byTime.subPath`: a member of an object literal defined in the bundle.)
  const valueOf = (si, expr) => {
    const q = unquote(expr);
    if (q != null) return q;
    const m = expr.match(/^([\w$]+)((?:\.[\w$]+)+)$/);
    if (!m) return null;
    const d = defOf(si, m[1]);
    let text = d && sources[si].slice(d.from, d.to).trim();
    for (const key of m[2].slice(1).split('.')) {
      if (!text?.startsWith('{')) return null;
      text = routeObject(text.slice(0, closeOf(text, 0)))[key]?.trim();
    }
    return text != null ? unquote(text) : null;
  };
  const join = (prefix, p) => (p.startsWith('/') ? p : `${prefix.replace(/\/$/, '')}/${p}`).replace(/(.)\/+$/, '$1') || '/';
  // (A block's paths, relative to where it is mounted, and its splats with their elements.)
  const walk = (si, parts, prefix, out, at) => {
    for (let part of parts) {
      part = asRoute(si, part, at);
      if (!part) continue;
      const props = part.slice(part.indexOf('{'), closeOf(part, part.indexOf('{')));
      const r = routeObject(props);
      if (!isRouteIn(si).test(part)) {
        // (A fragment: its routes are this level's.)
        const ch = r.children?.trim() ?? '';
        if (ch) walk(si, ch.startsWith('[') ? partsOf(ch.slice(1, -1)) : [ch], prefix, out, at);
        continue;
      }
      if (r.path == null) {
        // (An index route renders at its parent's own address.)
        if (/^(?:!0|true)$/.test(r.index?.trim() ?? '')) out.paths.push(prefix);
        continue;
      }
      const p = valueOf(si, r.path.trim());
      if (p == null) continue;
      const full = join(prefix, p);
      const ch = r.children?.trim() ?? '';
      const mapped = ch.match(/^\[([^\]]*)\]\s*\.map\(/);
      const el = (r.element ?? (mapped ? ch : ''))?.match(elementOf)?.[1] ?? (r.element ?? '').match(new RegExp(`^${JSX_HEAD}([\\w$]+)`))?.[1];
      if (mapped) {
        const vals = partsOf(mapped[1]).map((v) => valueOf(si, v)).filter((v) => v != null);
        if (vals.includes('*')) out.splats.push({ path: full, el });
        for (const v of vals) if (v && v !== '*') out.paths.push(join(full, v));
      } else if (ch.startsWith('[')) walk(si, partsOf(ch.slice(1, -1)), full, out, at);
      else if (ch) walk(si, [ch], full, out, at);
      if (/\/\*$/.test(full)) out.splats.push({ path: full.replace(/\/\*$/, '') || '/', el });
      if (p !== '*' && !/\/\*$/.test(full)) out.paths.push(full);
    }
  };
  // (Blocks: a call to something other than Route whose children are Route calls.)
  const blocks = [];
  for (const c of calls) {
    if (c.comp === routeOf.get(c.si)) continue;
    const ch = routeObject(c.props).children?.trim();
    if (!ch) continue;
    const parts = ch.startsWith('[') ? partsOf(ch.slice(1, -1)) : [ch];
    if (!parts.some((x) => asRoute(c.si, x, c.at))) continue;
    const out = { paths: [], splats: [] };
    walk(c.si, parts, '/', out, c.at);
    if (!out.paths.length && !out.splats.length) continue;
    // (A block nested inside another block's props is that block's: skip it.)
    if (blocks.some((b) => b.si === c.si && c.at > b.at && c.at < b.end)) continue;
    blocks.push({ si: c.si, at: c.at, end: c.at + c.props.length, ...out });
  }
  if (!blocks.length) return null;
  // (Which splat reaches each block: breadth-first over names referenced in definitions.)
  const parent = new Map(), edges = []; // block -> { splat, owner block, distance }
  for (const owner of blocks) for (const s of owner.splats) {
    if (!s.el) continue;
    const seen = new Set([`${owner.si}:${s.el}`]);
    const dist = new Map();
    let frontier = [s.el];
    for (let d = 0; d < 6 && frontier.length; d++) {
      const next = [];
      for (const name of frontier) {
        const def = defOf(owner.si, name);
        if (!def) continue;
        for (const b of blocks) if (b !== owner && b.si === owner.si && b.at >= def.from && b.at < def.to && !dist.has(b)) dist.set(b, d);
        // (A lazy page, `import("./ReportRouter.chunk.js")`: that chunk's blocks are its.)
        for (const im of sources[owner.si].slice(def.from, def.to).matchAll(/\bimport\(\s*["'`]([^"'`]+)["'`]/g)) {
          const base = im[1].split('/').pop();
          const sj = urls.findIndex((u) => u && u.split(/[?#]/)[0].endsWith(`/${base}`));
          if (sj >= 0) for (const b of blocks) if (b.si === sj && !dist.has(b)) dist.set(b, d + 1);
        }
        for (const id of new Set(sources[owner.si].slice(def.from, def.to).match(/[A-Za-z_$][\w$]*/g) ?? [])) {
          if (id.length > 40 || seen.has(`${owner.si}:${id}`)) continue;
          seen.add(`${owner.si}:${id}`);
          next.push(id);
        }
      }
      frontier = next;
    }
    // (References spread: far enough out, any element reaches the whole app. A splat's
    // reach counts up to the distance where it would pass half the blocks, and no further.)
    const cap = Math.max(1, Math.floor(blocks.length / 2));
    let kept = 0;
    for (const d of [...new Set(dist.values())].sort((a, b) => a - b)) {
      const at = [...dist].filter(([, x]) => x === d).map(([b]) => b);
      if (kept + at.length > cap) break;
      kept += at.length;
      for (const b of at) edges.push({ b, splat: s, owner, d });
    }
  }
  // (Nearest first; an edge that would put a block under itself is dropped, so the block
  // every element's code eventually reaches back to, the app's root, stays the root.)
  edges.sort((x, y) => x.d - y.d || y.splat.path.length - x.splat.path.length);
  if (process.env.SM_DEBUG) {
    for (const b of blocks) console.error('jsx block', b.si, b.at, b.paths.slice(0, 4), b.splats.map((s) => `${s.path}>${s.el}`));
    for (const e of edges) console.error('jsx edge', e.d, e.splat.path, e.owner.at, '->', e.b.at, e.b.paths.slice(0, 2));
  }
  // (One block can serve several splats, like Shlink's visits tabs under five pages: it goes
  // under every one of them that reaches it as near as the nearest.)
  const under = (b, a, seen = new Set()) => {
    if (b === a) return true;
    if (seen.has(b)) return false;
    seen.add(b);
    return (parent.get(b) ?? []).some((e) => under(e.owner, a, seen));
  };
  // (A root catch-all, `/*`, mounts nothing anywhere new. A block that repeats its would-be
  // parent's own addresses is not under it but beside it, the same app laid out for another
  // screen size.)
  const sibling = (a, b) => { const s = new Set(a.paths.filter((p) => p !== '/')); return b.paths.some((p) => s.has(p)); };
  for (const e of edges) {
    const cur = parent.get(e.b);
    if (e.splat.path === '/' || (cur && e.d > cur[0].d)) continue;
    if (under(e.owner, e.b) || sibling(e.owner, e.b)) continue;
    parent.set(e.b, [...(cur ?? []), e]);
  }
  // (A block's mount points: each splat's path under each of its owner's mount points.)
  const mount = new Map();
  const mountsOf = (b, depth = 0) => {
    if (mount.has(b)) return mount.get(b);
    const ps = parent.get(b);
    const at = !ps || depth > 8 ? ['/'] : [...new Set(ps.flatMap((p) => mountsOf(p.owner, depth + 1).map((m) => join(m, p.splat.path.replace(/^\//, '')))))];
    mount.set(b, at);
    return at;
  };
  const routes = new Set(), parameterized = new Set();
  for (const blk of blocks) for (const at of mountsOf(blk)) {
    for (const x of blk.paths) {
      const full = join(at, x.replace(/^\//, ''));
      (/[:*]/.test(full) ? parameterized : routes).add(full);
    }
  }

  if (routes.size + parameterized.size < 3) return null;
  return { routes, parameterized };
}

// Decide whether a captured `path` literal is a real route and not, say, an SVG
// path or a file path. Route paths are "/", "/segment", ":param", "*", or relative
// segments; they don't contain spaces, URL schemes, or file extensions.
function looksLikeRoute(p) {
  if (p === '' ) return true; // index route
  if (/^https?:|^\/\/|\s|[<>]/.test(p)) return false;
  if (/\.(js|css|png|jpe?g|svg|gif|webp|woff2?|ttf|json|map|ico|mjs)$/i.test(p)) return false;
  if (/^[MmLlHhVvCcSsQqTtAaZz][\d.,\s-]/.test(p)) return false; // SVG path data
  if (p.length > 120) return false;
  return /^[/:*]/.test(p) || /^[\w:*-]+(\/[\w:*-]+)*$/.test(p);
}

// Returns { routes, dynamic }: `routes` are static route literals (the clean
// denominator); `dynamic` are paths built with a template interpolation
// (`/${e}`), which the plan tracks as the NAMED RESIDUAL: paths that exist but
// whose concrete value depends on runtime data we cannot resolve statically.
// Whether the `path:` at `at` is in an object describing an HTTP request: a
// `method:` key beside it, or a base URL (`baseURL:`, `baseUrl:`). (Not
// `query:` and the like: a route record's meta or redirect can hold those.)
const REQUEST_KEY = /\b(?:method|baseURL|baseUrl)\s*:/;
function apiRequest(code, at) {
  const open = code.lastIndexOf('{', at);
  const close = code.indexOf('}', at);
  if (open < 0 || close < 0 || close - open > 400) return false;
  return REQUEST_KEY.test(code.slice(open, close));
}
export function extractFromCode(code) {
  const routes = new Set();
  const dynamic = new Set();
  PATH_KEY.lastIndex = 0;
  let m;
  while ((m = PATH_KEY.exec(code))) {
    const p = m[2];
    // (A request an API client describes, `{path:"/articles",method:"GET"}`,
    // or one joined to its base URL, is an endpoint, not a screen.)
    if (apiRequest(code, m.index)) continue;
    if (p.includes('${')) { dynamic.add(p); continue; }
    if (looksLikeRoute(p)) routes.add(p);
  }
  return { routes, dynamic };
}

export async function extractRoutes(url) {
  // Scan the FULL chunk graph (incl. lazily-loaded route chunks), not just the
  // bundles named in the initial HTML, so code-split apps' routes are counted.
  const { html, chunks, code } = await collectChunks(url);
  const sources = [...chunks.map((b) => code.get(b)).filter((c) => c != null), html];

  const routes = new Set();
  const parameterized = new Set();
  const dynamic = new Set();
  const add = (p) => { const c = canonicalizeRoute(p) ?? p; (isParam(c) ? parameterized : routes).add(c); };
  let source;

  // Specialized router recoveries run FIRST and, when they fire, are authoritative
  //: they identify the one router the app actually uses and read its real table,
  // so the generic path:/shape passes (which on these apps grab the API client's
  // fetch-endpoint constants instead) never run. An app has one router, so at most
  // one of these fires.
  const appRouter = harvestAppRouter(html);                       // Next.js App Router (flight data)
  const resourceTable = harvestResourceRoutes(sources);          // react-admin <Resource>
  const hash = harvestHashRoutes(sources);                        // hash-router #/… table
  const angular = harvestAngularRoutes(chunks, code);            // Angular router config
  const tree = angular ? null : harvestConfigRouteTree(chunks, code); // routes:[{path:…}] (Vue Router)
  const jsxTree = angular || tree || appRouter || resourceTable ? null : harvestJsxRoutes(sources, [...chunks.filter((b) => code.get(b) != null), null]); // <Route path> (React Router)
  const redirects = new Set();
  if (appRouter) {
    source = 'Next.js App Router (page chunks and resources in the RSC flight data)';
    for (const x of appRouter.routes) routes.add(x);
    for (const x of appRouter.parameterized) parameterized.add(x);
  } else if (resourceTable) {
    source = 'react-admin <Resource> table (expanded to CRUD routes)';
    for (const x of resourceTable.routes) routes.add(x);
    for (const x of resourceTable.parameterized) parameterized.add(x);
  } else if (hash.routes.size + hash.parameterized.size >= 3) {
    source = 'hash-router `#/…` table';
    for (const x of hash.routes) routes.add(x);
    for (const x of hash.parameterized) parameterized.add(x);
  } else if (angular) {
    source = 'Angular router config (nested and lazy routes joined)';
    for (const x of angular.routes) routes.add(x);
    for (const x of angular.parameterized) parameterized.add(x);
    for (const x of angular.redirects) redirects.add(x);
  } else if (tree) {
    source = 'config router `routes:` table (children joined to their parents)';
    for (const x of tree.routes) routes.add(x);
    for (const x of tree.parameterized) parameterized.add(x);
    for (const x of tree.redirects) redirects.add(x);
  } else if (jsxTree) {
    source = 'React Router <Route> tree (children and descendant <Routes> joined to their parents)';
    for (const x of jsxTree.routes) routes.add(x);
    for (const x of jsxTree.parameterized) parameterized.add(x);
  } else {
    // Pass 1: value form (`path:"/x"`): the config-router table, read directly.
    for (const c of sources) {
      const { routes: r, dynamic: d } = extractFromCode(c);
      for (const x of r) add(x);
      for (const x of d) dynamic.add(x);
    }

    // Pass 2: shape form, ONLY when pass 1 found no config route table: this app
    // is file-based, so recover its compiled key-form table. (An app has one
    // router; running both passes would let one app's fetch-endpoint maps leak in.)
    source = 'config `path:` table';
    if (routes.size + parameterized.size < 3) {
      source = 'file-based route table (shape-recovered)';
      for (const c of sources) {
        const t = harvestTableRoutes(c);
        for (const x of t.routes) routes.add(x);
        for (const x of t.parameterized) parameterized.add(x);
      }
      if (routes.size + parameterized.size === 0) {
        // Neither form present: a server-routed app (Next App Router, SSR-only)
        // keeps routing on the server: there is no client route table to read.
        source = 'none in client JS: routing is server-side (named residual)';
      }
    }
  }
  for (const p of parameterized) routes.delete(p);
  return {
    url,
    bundleCount: chunks.length,
    source,
    routes: [...routes].sort(),
    parameterized: [...parameterized].sort(),
    dynamic: [...dynamic].sort(),
    // (Routes the config declares as redirects: not screens, not counted.)
    redirects: [...redirects].sort(),
  };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('extract-routes.mjs')) {
  const url = process.argv[2];
  if (!url) { console.error('usage: node engine/static/extract-routes.mjs <url>'); process.exit(2); }
  extractRoutes(url).then((out) => {
    console.log(`URL: ${out.url}`);
    console.log(`Bundles scanned: ${out.bundleCount}`);
    console.log(`Route source: ${out.source}`);
    console.log(`\nStatic routes (${out.routes.length}):`);
    for (const r of out.routes) console.log(`  ${r === '' ? '"" (index)' : r}`);
    if (out.parameterized.length) {
      console.log(`\nParameterized route patterns (${out.parameterized.length}), real routes, concrete fill is runtime data (named residual):`);
      for (const r of out.parameterized) console.log(`  ${r}`);
    }
    if (out.dynamic.length) {
      console.log(`\nDynamic/residual paths (${out.dynamic.length}), built from runtime data, named not hidden:`);
      for (const r of out.dynamic) console.log(`  ${r}`);
    }
  }).catch((e) => { console.error('failed:', e.message || e); process.exit(1); });
}

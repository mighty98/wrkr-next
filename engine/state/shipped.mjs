// Is a route's UI shipped to the browser, or rendered on the server only?
// (engine/state/SERVER-APPS.md: mocking from the URL draws a screen exactly
// when the code that draws it is in the client bundle.)
//
// Evidence, per route:
//   1. What kind of rendering the server's HTML shows (renderKind): App Router
//      RSC payload, Astro islands, Pages Router / SvelteKit / Nuxt / Remix
//      hydration data, HTMX / Livewire / Hotwire attributes, or a plain MPA.
//   2. When the route's server HTML is visible: its UI text (headings, labels,
//      buttons, accessible names) compared with every client JS chunk. Text a
//      client component draws is a string literal in some chunk; text a server
//      component or template draws is in no chunk, only in the server's
//      response. Data values (from the database or an API) are in no chunk for
//      any kind of app, so they are left out: hydration data blobs, and, when
//      the caller has a render of the same route with no data, every string
//      that render lacks.
//   3. When it isn't (the server redirects a signed-out request), the render
//      kind decides: hydrating frameworks ship every page component, server
//      renderers don't.

// Rendering kinds and whether their route markup ships for hydration.
const KINDS = [
  ['next-app-router', /self\.__next_f\.push|\/_next\/static\/chunks\/app\//, 'server'],
  ['next-pages', /<script id="__NEXT_DATA__"/, 'client'],
  ['astro', /<astro-island|\/_astro\/|data-astro-cid/, 'server'],
  ['sveltekit', /__sveltekit_|data-sveltekit-/, 'client'],
  ['nuxt', /window\.__NUXT__|id="__NUXT_DATA__"|\/_nuxt\//, 'client'],
  ['remix', /__remixContext|__reactRouterContext/, 'client'],
  ['livewire', /\bwire:(model|click|submit|loading|poll)|livewire(\.min)?\.js|data-livewire/, 'server'],
  ['htmx', /\shx-(get|post|put|patch|delete|target|swap|boost)=|htmx(\.min)?\.js/, 'server'],
  ['hotwire', /<turbo-frame|data-turbo[=\s-]|@hotwired\/turbo/, 'server'],
];
const MODULE_SCRIPT = /<script\b[^>]*\bsrc=["'][^"']+\.m?js[^"']*["'][^>]*>/i;

export function renderKind(html) {
  for (const [kind, re, ships] of KINDS) {
    const m = html.match(re);
    if (m) return { kind, ships, evidence: `server HTML contains ${JSON.stringify(m[0].slice(0, 40))}` };
  }
  const text = visibleText(html);
  // An app shell: an empty mount point, or next to no text, plus scripts.
  const mount = html.match(/<(div|main|body)\b[^>]*\bid=["'](root|app|__next|__nuxt|svelte|main)["'][^>]*>\s*<\/\1>|<app-root[^>]*>\s*<\/app-root>/i);
  if (MODULE_SCRIPT.test(html) && (mount || text.length < 40)) return { kind: 'spa', ships: 'client', evidence: mount ? `an empty mount point ${JSON.stringify(mount[0].slice(0, 40))} and scripts` : `an app shell (${text.length} characters of text) that loads scripts` };
  // Otherwise the server sent the screen itself, and no hydrating framework
  // marks it: scripts it loads (if any) enhance server markup.
  if (!MODULE_SCRIPT.test(html)) return { kind: 'mpa', ships: 'server', evidence: 'server HTML loads no application script: every screen is a server response' };
  return { kind: 'mpa', ships: 'server', evidence: `server HTML carries the screen (${text.length} characters of text) with no hydrating framework's marker; its scripts enhance server markup` };
}

// ---- UI text in the server's HTML ----

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', hellip: '…', mdash: '—', ndash: '–', copy: '©' };
const decode = (s) => s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e.toLowerCase()] ?? m));
const stripNonUi = (html) => html
  .replace(/<!--[\s\S]*?-->/g, ' ')
  .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, ' ');

export const visibleText = (html) => decode(stripNonUi(html).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

// Values, not UI: numbers, money, dates, emails, ids, URLs.
const DATA_LIKE = /^[\d\s.,:/%$€£¥+\-()#]+$|@[\w-]+\.|^[\da-f]{8}-[\da-f]{4}-|^https?:|^\$?\d[\d,.]*\s*\w{0,3}$|^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+\d/i;

export function uiStrings(html) {
  const body = stripNonUi(html);
  const out = new Set();
  const add = (raw) => {
    const s = decode(raw).replace(/\s+/g, ' ').trim();
    if (s.length < 3 || s.length > 80 || (s.match(/\p{L}/gu) ?? []).length < 3 || DATA_LIKE.test(s)) return;
    out.add(s);
  };
  for (const m of body.matchAll(/>([^<]+)</g)) add(m[1]);
  for (const m of body.matchAll(/\s(?:aria-label|placeholder|alt|title)=["']([^"']+)["']/gi)) add(m[1]);
  return [...out];
}

// Strings that sit in hydration data (values the client receives as data,
// not as code): Pages Router, SvelteKit, Nuxt and Remix data blobs.
const DATA_BLOBS = /<script[^>]*(?:id="__NEXT_DATA__"|id="__NUXT_DATA__"|data-sveltekit-fetched|type="application\/json")[^>]*>([\s\S]*?)<\/script>|window\.__(?:remixContext|reactRouterContext|NUXT__)\s*=\s*([\s\S]*?)<\/script>/g;
export function hydrationData(html) {
  let s = '';
  for (const m of html.matchAll(DATA_BLOBS)) s += `${m[1] ?? m[2] ?? ''}\n`;
  return s;
}

// How a UI string would appear in compiled JS: as written, JSON-escaped, or
// with its non-ASCII characters as \u escapes.
const inCode = (js, s) => js.includes(s) || js.includes(JSON.stringify(s).slice(1, -1))
  || js.includes(JSON.stringify(s).slice(1, -1).replace(/[\u0080-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`))
  || js.includes(s.replace(/'/g, "\\'"));

const SHIPPED = 0.6, SERVER_ONLY = 0.25;
const MIN_STRINGS = 3;

// strings: UI strings of the route's server HTML; js: every client chunk's
// code, joined; noData: (optional) strings of the same route rendered with no
// data, so strings only the data render has are dropped as data.
export function shippedVerdict({ html, js, noData = null }) {
  const blob = hydrationData(html);
  let strings = uiStrings(html).filter((s) => !blob.includes(s) && !blob.includes(JSON.stringify(s).slice(1, -1)));
  if (noData) { const keep = new Set(noData); strings = strings.filter((s) => keep.has(s)); }
  const found = strings.filter((s) => inCode(js, s));
  const absent = strings.filter((s) => !found.includes(s));
  const ratio = strings.length ? found.length / strings.length : null;
  let verdict;
  if (strings.length < MIN_STRINGS) verdict = 'unknown';
  else if (ratio >= SHIPPED) verdict = 'shipped';
  else if (ratio <= SERVER_ONLY) verdict = 'server-only';
  else verdict = 'mixed';
  return { verdict, ratio, total: strings.length, found: found.length, absentExamples: absent.slice(0, 6), foundExamples: found.slice(0, 6) };
}

export const NEEDS_REPO = 'UI rendered on the server only: needs the repository';

// One route's classification, in words, with its proof.
// observed: { status, location, html } of the route's server response;
// js / chunks: the client code the route can load; kind: renderKind of the app;
// signedIn: the response was to a signed-in request (a session wrkr minted).
export function classifyRoute({ route, observed, js, chunks, kind, noData = null, signedIn = false }) {
  const base = { route, kind: kind.kind, status: observed.status };
  const redirected = observed.status >= 300 && observed.status < 400;
  if (redirected || observed.status === 401 || observed.status === 403 || !observed.html) {
    const why = redirected ? `the server redirected (${observed.status}) to ${observed.location ?? '?'}` : `the server answered ${observed.status}`;
    if (kind.ships === 'client') return { ...base, verdict: 'shipped (framework hydrates)', needsRepo: false, proof: `${why}; ${kind.kind} ships every page component for hydration (${kind.evidence}), so the route is drawn by mocking its data` };
    if (kind.ships === 'server') return { ...base, verdict: 'server-only (framework)', needsRepo: true, label: NEEDS_REPO, proof: `${why}, so its markup can't be seen from the URL; ${kind.kind} renders route markup on the server (${kind.evidence})` };
    return { ...base, verdict: 'unknown', needsRepo: null, proof: `${why}; render kind unknown` };
  }
  const v = shippedVerdict({ html: observed.html, js, noData });
  const counts = `${v.found} of ${v.total} UI strings of its server HTML are in the ${chunks} client chunks (${Math.round(js.length / 1024)} KB)`;
  if (v.verdict === 'shipped') return { ...base, verdict: 'shipped', needsRepo: false, ratio: v.ratio, proof: `${counts}, e.g. ${v.foundExamples.slice(0, 3).map((s) => JSON.stringify(s)).join(', ')}` };
  if (v.verdict === 'server-only' || v.verdict === 'mixed') {
    // The server serves this screen to anyone, so the screen as served is
    // checked from the URL; its other states (signed in, other data) can only
    // come from that server, so those need the repository.
    return { ...base, verdict: v.verdict, needsRepo: true, label: signedIn ? NEEDS_REPO : `${NEEDS_REPO} (for states other than the one served)`, ratio: v.ratio, proof: `${counts}; absent from every chunk: ${v.absentExamples.slice(0, 4).map((s) => JSON.stringify(s)).join(', ')}${v.verdict === 'mixed' ? ' (client components inside a server-rendered page)' : ''}` };
  }
  return { ...base, verdict: 'unknown', needsRepo: null, proof: `only ${v.total} UI strings in its server HTML: the screen is drawn in the browser or nearly empty; ${kind.evidence}` };
}

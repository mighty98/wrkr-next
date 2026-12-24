// Usage: node engine/state/probes/shipped-ui.mjs <app-url> [/route ...] [--needle "<signed-in text>" ...] [--json]
// From the URL alone: for each route, is its UI shipped to the browser (so
// mocking can draw it) or rendered on the server only (needs the repository)?
// Routes default to every concrete route the static extractor finds. Each
// route's server response is fetched without following redirects and judged
// by engine/state/shipped.mjs; --needle also reports whether given text (from
// a signed-in screen) is in the server HTML or any client chunk.
import { collectChunks, extractRoutes } from '../../static/extract-routes.mjs';
import { classifyRoute, renderKind } from '../shipped.mjs';

const args = process.argv.slice(2);
const needles = [], routes = [];
let url, json = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--needle') needles.push(args[++i]);
  else if (args[i] === '--json') json = true;
  else if (!url) url = args[i];
  else routes.push(args[i]);
}
if (!url) { console.error('usage: node engine/state/probes/shipped-ui.mjs <app-url> [/route ...] [--needle "text"] [--json]'); process.exit(2); }

const codeOf = (r) => { const c = r.code; return typeof c === 'string' ? c : c instanceof Map ? [...c.values()].join('\n') : Array.isArray(c) ? c.join('\n') : Object.values(c ?? {}).join('\n'); };
const origin = new URL(url).origin;
async function observe(route) {
  const res = await fetch(origin + route, { redirect: 'manual', headers: { accept: 'text/html' } }).catch((e) => ({ status: 0, error: e.message }));
  if (!res.headers) return { status: 0, html: '' };
  return { status: res.status, location: res.headers.get('location'), html: res.status < 300 ? await res.text() : '' };
}

const root = await observe(new URL(url).pathname || '/');
const kind = renderKind(root.html);
const base = await collectChunks(url, { max: 600 });
const chunkSet = new Map((base.chunks ?? []).map((c, i) => [c, i]));
let js = codeOf(base);
if (!routes.length) {
  const r = await extractRoutes(url).catch(() => ({ routes: [] }));
  routes.push(...(r.routes ?? []).filter((p) => !p.includes(':') && !p.includes('*')));
  if (!routes.length) routes.push('/');
}

const out = [];
for (const route of routes) {
  const observed = await observe(route);
  let routeJs = js, chunks = chunkSet.size;
  if (observed.html) {
    // The route's own page may name further chunks.
    const more = await collectChunks(origin + route, { max: 600 }).catch(() => null);
    if (more) { routeJs = `${js}\n${codeOf(more)}`; chunks = new Set([...chunkSet.keys(), ...(more.chunks ?? [])]).size; }
  }
  out.push(classifyRoute({ route, observed, js: routeJs, chunks, kind }));
}

if (json) console.log(JSON.stringify({ app: url, kind, chunks: chunkSet.size, jsBytes: js.length, routes: out }, null, 2));
else {
  console.log(`${url} | ${kind.kind} (${kind.evidence}) | ${chunkSet.size} chunks, ${js.length} js bytes`);
  for (const r of out) console.log(`  ${r.route}: ${r.verdict}${r.needsRepo ? `: ${r.label}` : ''}\n    ${r.proof}`);
  for (const n of needles) console.log(`  ${JSON.stringify(n)}: html ${root.html.includes(n)} js ${js.includes(n)}`);
}

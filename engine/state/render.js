// One render of the app in a world of synthesized data, reduced to a pure
// measurement (no open page). Renders run in parallel up to the machine's
// core count, and identical worlds are rendered once (content-addressed).
//
// A world is everything the page can observe from the engine:
//   bodies:   { [endpoint | "<endpoint> [<status>]" | "storage:<id>"]: JSON }
//   storage:  storage ids that hold a value (signed in), or null
//   override: { endpoint, status, key } | { endpoint, pending: true } | null
//   serverData: { channel, keys, boot }: the route is reached by client
//             navigation from boot, its server data answered from bodies
//             (serverdata.js); absent: a cold load
import { chromium } from 'playwright';
import { launchOptions } from '../browser.js';
import { createHash, randomUUID } from 'node:crypto';
import { availableParallelism, freemem } from 'node:os';
import { getHeapStatistics } from 'node:v8';
import { PROBE_SCRIPT } from './probe.js';
import { AppCode } from './appcode.js';
import { garbageCount } from './infer.js';
import { showsSignIn } from './wall.js';
import { channelRequest, svelteKitNodes, clientNavigate } from './serverdata.js';
import { LIVE, LiveSessions, COLD_SERVER_DATA } from './live.js';
import { rpcCodec, rpcAnswer, rpcMethod, rpcAnswered } from './rpc.js';

const DATA_TYPES = new Set(['fetch', 'xhr', 'eventsource']);
const PLACEHOLDER = { __wrkrp: 1 };
// Run-time budgets, not tuning: how long one page may take to load and to go
// idle, and how many quiet checks in a row count as idle.
const LOAD_TIMEOUT_MS = 30000;
const IDLE_TIMEOUT_MS = 10000;
const IDLE_POLL_MS = 50;
const QUIET_FRAMES = 3; // the page's own frames idle in a row (probe.js, quietFrames)
// Renders of one world that may time out before its measurement is kept anyway.
const RENDER_ATTEMPTS = 3;
// A render not settled in this long is given up (Renderer.#ceiling).
const RENDER_CEILING_MS = Number(process.env.WRKR_RENDER_CEILING_MS ?? 180000);
// Memory left to the rest of the machine: past MIN_RENDERS renders at once,
// no new render starts below FREE_MEMORY_RESERVE; up to MIN_RENDERS start
// while MEMORY_FLOOR is free. (A render's page measured about 100-150 MB on
// SvelteKit's RealWorld: rendering one at a time on a busy 14 GB machine,
// 1-2 GB free, made renders queue for minutes.)
const FREE_MEMORY_RESERVE = 2 * 1024 ** 3;
const MIN_RENDERS = 3;
// Pages of one list a render answers (see applyWorld).
const MAX_PAGES = Number(process.env.WRKR_MAX_PAGES ?? 20);
// WRKR_SEARCH_STALE_RENDERS=n stops a search (explore.js learn) once n of
// its renders in a row reached no app code and no accessibility structure
// the route hadn't reached. Off by default: renders count in the order they
// finish, which a loaded machine changes, so where it stops does too, and
// runs with it are not repeatable run to run (the run's summary says so).
// A search stops instead by fields in a fixed order (explore.js
// staleBatch): the same work in every run.
export const SEARCH_STALE_RENDERS = Number(process.env.WRKR_SEARCH_STALE_RENDERS ?? Infinity);
// Every render's browser: the same viewport, and the same timezone and locale
// whatever machine runs it. A server-rendered page formats dates on the
// server, in UTC as hosts do, and again in the browser when it hydrates: in
// the host's timezone, React throws on the difference (refine's /orders/1
// threw every render on a laptop in India, none on a UTC cloud runner).
export const CONTEXT = { viewport: { width: 1280, height: 800 }, timezoneId: 'UTC', locale: 'en-US' };
// (A session page measured 100-200 MB on Vikunja and Mealie, 370 MB at its
// most, beside ~700 MB of Chromium's own: the floor is about 1.2 times the
// most. 768 MB kept renders one at a time with 1-2 GB free.)
const MEMORY_FLOOR = 450 * 1024 ** 2;
// Below this, no render starts while another runs (one always may, so a run
// goes on).
const MEMORY_PAUSE = 300 * 1024 ** 2;
// Renders at once by free memory, measured with the running renders' pages
// already in use: one, and one more for each session page at its most
// (PAGE_PEAK, measured on Vikunja: pages 100-200 MB, 370 MB at most) above
// the MEMORY_PAUSE reserve: 3 from ~1.04 GB free, 2 from ~670 MB, else 1.
// (A fixed halving under 1 GB held a laptop at 0.7-1 GB free to 2, and the
// 768 MB floor then to one at a time.)
const PAGE_PEAK = 370 * 1024 ** 2;
export const rendersFor = (free, crashes = 0) => Math.max(1, Math.min(MIN_RENDERS - crashes, 1 + Math.floor((free - MEMORY_PAUSE) / PAGE_PEAK)));
// Browser processes (see Renderer.start).
const BROWSERS = 4;
// Memory budget of a run (fractions of the explorer's own heap limit). Past
// SHED_HEAP the render cache is dropped (renders are repeated instead of
// remembered); past STOP_HEAP the run stops cleanly with what it kept, so it
// never dies of an out-of-memory crash.
const SHED_HEAP = 0.6;
const STOP_HEAP = 0.85;
export class MemoryBudget extends Error {}
// Budgets in renders, not seconds (WRKR_RENDER_BUDGET=n): the run stops
// once n renders are asked for, as it stops at its memory budget (with what
// it kept), and every time budget of a route, a session or a pass is
// measured on a clock that advances WRKR_RENDER_MS (1000) a render asked
// for, not on the wall clock. The same build then makes the same renders
// under any load: in seconds, main scored 11, 18, 37 and 43 of Vikunja's 60
// routes on 11-18 as other work came and went, 799 to 1154 renders fitting
// in its 900 s. (A render is counted once however often an overloaded
// machine renders it again; a page's own load and idle limits stay in seconds.)
export const RENDER_BUDGET = Number(process.env.WRKR_RENDER_BUDGET ?? 0);
const RENDER_MS = Number(process.env.WRKR_RENDER_MS ?? 1000);
export class RunBudget extends MemoryBudget {}
// A route that runs past its time budget (Renderer.deadline) stops: explore.js
// records it as not converging and goes on with the next route.
export class RouteBudget extends Error {}
// The search stopped reaching new app code (explore.js keeps what it learned).
export class Stalled extends RouteBudget {}
const heapUsed = () => process.memoryUsage().heapUsed / getHeapStatistics().heap_size_limit;
// Errors kept per render (messages are compared as a set).
const MAX_ERRORS = 20;
// Pauses on cookie reads per inspecting render (a page that polls cookies).
const COOKIE_PAUSES = 20;
// How long the app may not answer before a run stops: tries, and the pause between them.
const ANSWER_TRIES = 4;
const ANSWER_PAUSE_MS = 15000;

// Values the engine plants in URLs (provenance, not a pattern of real data).
// (A value the engine planted, inside a URL: item-1, wrkr-item-1, a zq…x marker.)
const PLANTED_IN_URL = /(?:wrkr-)?item-\d+(?![\w-])|zq\d+x/;
const safeDecode = (u) => { try { return decodeURIComponent(u); } catch { return u; } };
// (A 1×1 grey PNG.)
const PLACEHOLDER_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
export const PLANTED = /^(@?item-\d+|zq\d+x|zqs\d+x|Lorem(%20| )ipsum.*|\d+)$/;
const SENTINELS = /zq\d+x/g;
// (A segment's "@", SvelteKit's /profile/@:user, is kept: /profile/@item-1 -> /profile/@:param, the
// pattern's, not /profile/:param, which no route of its table is.)
export const plantedPath = (pathname) => pathname.split('/').map((s) => (PLANTED.test(s) ? (s.startsWith('@') ? '@:param' : ':param') : s)).join('/');

// Endpoint id: method + host + path, planted segments as parameters,
// e.g. /articles/item-1 -> /articles/:param.
export function endpointOf(req) {
  const u = new URL(req.url());
  const base = `${req.method()} ${u.host}${plantedPath(u.pathname)}`;
  return dispatched.has(base) ? `${base} #${bodyId(req)}` : base;
}
// An API that answers different requests at one URL by what the request
// body asks for (GraphQL: every operation is POST /graphql). Seen when one
// render sends different bodies to the same URL: from then on that URL's
// requests are told apart by their body, with planted values as parameters
// (so the same operation for another element is the same endpoint).
const dispatched = new Set();
function bodyId(req) {
  let body = req.postData() ?? '';
  try { body = JSON.stringify(JSON.parse(body), (k, v) => (typeof v === 'string' && PLANTED.test(v) ? ':param' : v)); } catch {}
  return sha(body).slice(0, 8);
}
// The GraphQL operations each endpoint was asked for (by name): what a
// contract's generated operation types declare its response holds.
const operations = new Map();
// (An endpoint a GraphQL operation was asked of: its responses' errors and
// extensions are the protocol's, not data, shape.js.)
export const isGraphQL = (endpoint) => operations.has(endpoint);
export const operationOf = (endpoint) => {
  const ops = operations.get(endpoint);
  return ops?.size === 1 ? [...ops][0] : null;
};
function noteOperation(req, endpoint) {
  let op = null;
  try {
    const b = JSON.parse(req.postData() ?? '');
    op = b?.operationName ?? /^\s*(?:query|mutation|subscription)\s+(\w+)/.exec(b?.query ?? '')?.[1] ?? null;
  } catch {}
  if (op) (operations.get(endpoint) ?? operations.set(endpoint, new Set()).get(endpoint)).add(op);
}
export function noteBody(req, bodies) {
  const u = new URL(req.url());
  const base = `${req.method()} ${u.host}${plantedPath(u.pathname)}`;
  if (req.method() === 'GET' || dispatched.has(base)) return;
  const id = bodyId(req);
  const seen = bodies.get(base) ?? bodies.set(base, new Set()).get(base);
  seen.add(id);
  if (seen.size > 1) dispatched.add(base);
}

// Collapse consecutive identical sibling subtrees in an indented ARIA snapshot,
// so a structure records which kinds of elements exist, not how many.
function collapseRepeats(tree) {
  const lines = tree.split('\n');
  const indent = (l) => l.length - l.trimStart().length;
  const render = (start, end) => {
    if (start >= end) return '';
    const level = indent(lines[start]);
    let prev = null;
    const parts = [];
    for (let i = start; i < end;) {
      let j = i + 1;
      while (j < end && indent(lines[j]) > level) j++;
      const text = [lines[i], render(i + 1, j)].filter(Boolean).join('\n');
      if (text !== prev) parts.push(text);
      prev = text;
      i = j;
    }
    return parts.join('\n');
  };
  return render(0, lines.length);
}

const sha = (s) => createHash('sha1').update(s).digest('hex');

// Server-rendered apps run with the server probe preloaded
// (server-probe.mjs, set up by builder/build.js): it answers the server's
// own requests from the world too. Found per origin by asking it.
const servers = new Map();
export function serverProbe(origin) {
  if (!servers.has(origin)) {
    servers.set(origin, fetch(`${origin}/__wrkr/ping`).then((r) => (r.ok ? r.json() : null)).catch(() => null)
      .then((j) => (j?.wrkrServerProbe ? { origin, posted: new Map() } : null)));
  }
  return servers.get(origin);
}
// A session cookie the world holds (storage id "cookie:<name>") is sent with
// a sentinel value: JSON text holding a marker, so it passes the JSON checks
// cookie decoders make. Both probes trace how the app decodes it and serve
// what it parses out from the world's "storage:cookie:<name>" payload.
export const cookieSentinel = (id) => `zqs${parseInt(sha(id).slice(0, 8), 16)}x`;
const sessionCookies = (world) => (world.storage ?? []).filter((id) => id.startsWith('cookie:') && id !== 'cookie:*');
// What applyWorld's scripts plant for a world, all of it (a live session
// booted again in place replaces the planted values with these):
// window.__wrkrStorage, __wrkrStorageBodies and __wrkrSentinels, and the
// session cookies.
export function plantedFor(world, origin) {
  const decoded = Object.keys(world.bodies).filter((k) => k.startsWith('decoded:'));
  const cookies = world.storage ? sessionCookies(world) : [];
  return {
    globals: {
      __wrkrStorage: world.storage ?? null,
      __wrkrStorageBodies: { ...Object.fromEntries(decoded.map((k) => [k, world.bodies[k]])), ...Object.fromEntries((world.storage ?? []).map((id) => [`storage:${id}`, world.bodies[`storage:${id}`] ?? PLACEHOLDER])) },
      __wrkrSentinels: { ...Object.fromEntries(decoded.map((k) => [cookieSentinel(k), k])), ...Object.fromEntries(cookies.map((c) => [cookieSentinel(c), `storage:${c}`])) },
    },
    cookies: cookies.map((c) => ({ name: c.slice('cookie:'.length), value: encodeURIComponent(JSON.stringify({ [cookieSentinel(c)]: 1 })), url: origin })),
  };
}
// The server keeps worlds by content id; each is sent once.
export function postWorld(server, world) {
  const cookies = sessionCookies(world);
  const id = sha(JSON.stringify([world.bodies, world.override ?? null, cookies])).slice(0, 20);
  if (!server.posted.has(id)) {
    const sentinels = Object.fromEntries(cookies.map((c) => [cookieSentinel(c), `storage:${c}`]));
    server.posted.set(id, fetch(`${server.origin}/__wrkr/world/${id}`, { method: 'PUT', body: JSON.stringify({ world: { bodies: world.bodies, override: world.override ?? null }, planted: PLANTED.source, sentinels }) })
      .then((r) => { if (!r.ok) throw new Error(`server probe: world not accepted (${r.status})`); }));
  }
  return server.posted.get(id).then(() => id);
}
// Requests for the app's own files, which no world changes.
// Files whose app-code classifiers (source maps) are built at once.
const CLASSIFY_AT_ONCE = 32;
const STATIC_TYPES = new Set(['script', 'stylesheet', 'image', 'font', 'media']);
// A file, not data, on any host: what the browser asked it for (a font a
// service worker fetched on the page's behalf shows as a fetch), or a
// file extension no API answers with (a font on a CDN).
const STATIC_DEST = new Set(['font', 'image', 'style', 'script', 'audio', 'video', 'track', 'manifest', 'worker', 'sharedworker', 'serviceworker']);
const STATIC_FILE = /\.(woff2?|ttf|otf|eot|png|jpe?g|gif|webp|avif|svg|ico|css|m?js|map|mp4|webm|mp3|wav)$/i;
// (A service worker passing the page's own request through, as MSW does,
// keeps what it asked for: an image request's Accept names images first.)
const STATIC_ACCEPT = /^(image|text\/css|font|audio|video)\//;
export const isStaticFile = (req) => STATIC_DEST.has(req.headers()['sec-fetch-dest']) || STATIC_ACCEPT.test(req.headers().accept ?? '') || STATIC_FILE.test(new URL(req.url()).pathname);
// What one render's server side did (reads with callers, requests, errors).
export const serverLog = (server, render) => fetch(`${server.origin}/__wrkr/log/${render}`).then((r) => r.json()).catch(() => null);

// Put a browser context in a world: the probe (it unwraps the engine's
// payloads and records reads), the stored login, and every data request
// answered from the world's bodies. Other requests go out as usual, or to
// `asset` (same-origin GETs) when given. Applies to pages opened afterwards.
// For a server with the server probe, requests to it (pages, its data
// routes, form posts) carry the world's id and this context's render id,
// so what the server fetches is answered from the same world.
// Returns the endpoints requested and the numbers the app put in requests,
// as they happen, and the server render (for serverLog) if there is one.
// With `live` (live.js), the world is read from live.world at each request
// (it is swapped in place between states), the server tags from live.tags,
// and each data answer goes through live.hold(endpoint, answer), which
// decides when it is sent; reset() starts a new state's records.
export async function applyWorld(context, origin, world, { asset = null, live = null } = {}) {
  await context.addInitScript({ content: PROBE_SCRIPT });
  // Payloads encoded inside a field (a JWT in a stored JSON value): the
  // field holds their sentinel (explore.js), and the probe serves the
  // decoded payload when the app parses it.
  const decoded = Object.keys(world.bodies).filter((k) => k.startsWith('decoded:'));
  if (decoded.length) {
    await context.addInitScript(([sentinels, bodies]) => {
      window.__wrkrSentinels = { ...window.__wrkrSentinels, ...sentinels };
      window.__wrkrStorageBodies = { ...window.__wrkrStorageBodies, ...bodies };
    }, [Object.fromEntries(decoded.map((k) => [cookieSentinel(k), k])), Object.fromEntries(decoded.map((k) => [k, world.bodies[k]]))]);
  }
  // Signed in = the stored keys hold a value. The probe hands the app a
  // sentinel, traces how it decodes it, and serves what it parses out
  // from the learned shape for that key.
  if (world.storage) {
    const storageBodies = Object.fromEntries(world.storage.map((id) => [`storage:${id}`, world.bodies[`storage:${id}`] ?? PLACEHOLDER]));
    const cookies = sessionCookies(world);
    const sentinels = Object.fromEntries(cookies.map((c) => [cookieSentinel(c), `storage:${c}`]));
    await context.addInitScript(([storage, storageBodies, sentinels]) => {
      window.__wrkrStorage = storage;
      window.__wrkrStorageBodies = { ...window.__wrkrStorageBodies, ...storageBodies };
      window.__wrkrSentinels = { ...window.__wrkrSentinels, ...sentinels };
    }, [world.storage, storageBodies, sentinels]);
    if (cookies.length) await context.addCookies(cookies.map((c) => ({ name: c.slice('cookie:'.length), value: encodeURIComponent(JSON.stringify({ [cookieSentinel(c)]: 1 })), url: origin })));
  }
  const seen = new Set();
  const routed = new Set();
  const numbers = {};
  const nodes = new Set(); // server-data nodes answered (serverdata.js)
  const sentBodies = new Map();
  // (The world now: swapped in place under a live session.)
  const W = () => live?.world ?? world;
  const send = (endpoint, answer) => (live?.hold ? live.hold(endpoint, answer) : answer());
  // A request repeated with one number of its query grown (page=2, 3, ...)
  // walks a list's pages. A world's data is one page: past MAX_PAGES the app
  // is in a loop, as Vikunja's "until n >= total_pages" is when total_pages
  // is a marker the search is typing ("zq1x": n >= it is never true). The
  // request then fails, as a network error would, and the loop ends.
  const pagesOf = new Map(); // endpoint, the rest of the query and the number's name -> pages asked
  const pagedPast = (req, endpoint) => {
    if (req.method() !== 'GET') return false;
    const params = [...new URL(req.url()).searchParams];
    return params.some(([name, v], i) => {
      if (!/^\d+$/.test(v)) return false;
      const key = `${endpoint}?${params.filter((_, j) => j !== i).map(([a, b]) => `${a}=${b}`).sort().join('&')}#${name}`;
      const asked = (pagesOf.get(key) ?? new Set()).add(v);
      pagesOf.set(key, asked);
      return asked.size > MAX_PAGES;
    });
  };
  const server = await serverProbe(origin);
  const tags = server && { 'x-wrkr-world': await postWorld(server, world), 'x-wrkr-render': randomUUID() };
  if (live) live.tags = tags;
  const tags0 = tags;
  await context.route('**/*', async (r) => {
    const req = r.request();
    const sameOrigin = req.url().startsWith(origin);
    const world = W(), o = world.override, tags = live ? live.tags : tags0;
    const channel = world.serverData && sameOrigin ? channelRequest(req.url(), world.serverData.channel) : null;
    if (channel === 'sveltekit' || channel === 'devalue') return answerServerData(r, channel);
    if (world.serverData?.channel === 'sveltekit' && sameOrigin && req.resourceType() === 'document') return unhydrated(r);
    // (A service worker's own request to another host is the worker passing
    // the page's request through, a font or an image as MSW does: it goes
    // out as it is. Same-origin ones, an API a caching worker forwards, are
    // still data.)
    // (An image the app built from a value the engine planted, Nuxt Movies' poster_path joined to
    // TMDB's image base, https://image.tmdb.org/t/p/w500item-1: answered with a placeholder
    // image, as a real value would load one. Other images load as they are.)
    if (req.resourceType() === 'image' && PLANTED_IN_URL.test(safeDecode(req.url()))) return r.fulfill({ status: 200, contentType: 'image/png', body: PLACEHOLDER_PNG }).catch(() => r.abort());
    if (!sameOrigin && req.serviceWorker()) return r.continue().catch(() => r.abort());
    const isData = channel === 'json' || (DATA_TYPES.has(req.resourceType()) && !(sameOrigin && /\.\w{2,5}$/.test(new URL(req.url()).pathname)) && !isStaticFile(req));
    if (!isData) {
      if (tags && sameOrigin && !(req.method() === 'GET' && STATIC_TYPES.has(req.resourceType()))) return r.continue({ headers: { ...req.headers(), ...tags } }).catch(() => r.abort());
      return asset && sameOrigin && req.method() === 'GET' ? asset(r) : r.continue().catch(() => r.abort());
    }
    routed.add(req.url().split('#')[0]);
    noteBody(req, sentBodies);
    const endpoint = endpointOf(req);
    seen.add(endpoint);
    if (req.method() === 'POST') noteOperation(req, endpoint);
    // Numbers the app itself puts in requests (page sizes, offsets).
    for (const [, v] of new URL(req.url()).searchParams) if (/^\d+$/.test(v)) (numbers[endpoint] ??= new Set()).add(Number(v));
    // (A body-dispatched request carries its numbers in the body: GraphQL variables.)
    if (endpoint.includes(' #')) try { JSON.parse(req.postData() ?? '', (k, v) => { if (Number.isInteger(v) && v > 0) (numbers[endpoint] ??= new Set()).add(v); return v; }); } catch {}
    const mine = o?.endpoint === endpoint ? o : null;
    if (mine?.pending) return live?.never(req, endpoint); // never answer: the loading state
    if (pagedPast(req, endpoint)) return r.abort('failed');
    const key = mine?.key ?? endpoint;
    const body = world.bodies[key] ?? PLACEHOLDER;
    // (An RPC, Connect or gRPC-web: answered in the codec and framing it was
    // asked in, its message encoded by the schema the app embeds (rpc.js).)
    const rpc = rpcCodec(req);
    if (rpc) {
      if (rpcMethod(req.url())) rpcAnswered.add(endpoint);
      const answer = rpcAnswer(rpc, req.url(), body, mine?.status);
      return send(endpoint, () => r.fulfill(answer));
    }
    const envelope = JSON.stringify({ __wrkr: key, __wrkrBody: body });
    // (A server-sent event stream: the world's message as its one event.)
    if (req.resourceType() === 'eventsource') return send(endpoint, () => r.fulfill({ status: mine?.status ?? 200, contentType: 'text/event-stream', body: `data: ${envelope}

` }));
    return send(endpoint, () => r.fulfill({ status: mine?.status ?? 200, contentType: 'application/json', body: envelope }));
  });
  // Server data decoded with devalue (serverdata.js): each node's body, the
  // top-level fields the app's code reads seeded in, through the probe.
  // (A redirect or error the server would answer is answered with data.)
  const answerServerData = (r, channel) => {
    const req = r.request();
    const world = W(), o = world.override;
    const endpoint = endpointOf(req);
    const keys = channel === 'sveltekit' ? svelteKitNodes(req.url(), endpoint) : [endpoint];
    keys.forEach((k) => { seen.add(k); nodes.add(k); });
    if (o?.pending && keys.includes(o.endpoint)) return live?.never(req, o.endpoint);
    const seed = Object.fromEntries(world.serverData.keys.map((k) => [k, PLACEHOLDER]));
    // (A top-level field is one value in every node of the request: the app reads the page's
    // merged data, the page's node winning, so the field is learned there, and a load's
    // `await parent()` gets the layouts' alone. Learned in a node, a field's value is every
    // node's: the last one learned in SvelteKit's merge order (layouts, then the page). An
    // unknown, or a text marker nothing typed, is not learned. realworld's /profile went to
    // /profile/@undefined: its `user` learned in the page nodes, the layout's still a marker.)
    const learnedAt = (v) => v !== undefined && v !== PLACEHOLDER && !(typeof v === 'string' && /^zq\d+x$/.test(v)) && !(v && typeof v === 'object' && !Array.isArray(v) && '__wrkrp' in v);
    const shared = {};
    if (channel === 'sveltekit') {
      for (const key of keys) {
        const b = world.bodies[key];
        if (b && typeof b === 'object' && !Array.isArray(b)) for (const [f, v] of Object.entries(b)) if (learnedAt(v)) shared[f] = v;
      }
    }
    const answers = keys.map((key) => {
      if (o?.status && o.endpoint === key) return { key, status: o.status };
      const own = key in world.bodies ? world.bodies[key] : PLACEHOLDER;
      // (A node's own learned value stays its own: a variant of that node changes it there.)
      const b = own && typeof own === 'object' && !Array.isArray(own) ? { ...own, ...Object.fromEntries(Object.entries(shared).filter(([f]) => !learnedAt(own[f]))) } : own;
      // (Signed out: the session fields the real server answers null when no one
      // is signed in, null in every node, as the app merges them into one.)
      const nulls = Object.fromEntries((world.serverData.signedOut ?? []).map((f) => [f, null]));
      return { key, body: b && typeof b === 'object' && !Array.isArray(b) ? { ...seed, ...b, ...nulls } : b };
    });
    const body = channel === 'sveltekit' ? { __wrkrNodes: answers } : { __wrkrDevalue: answers[0].key, __wrkrBody: answers[0].body };
    return send(keys[keys.length - 1], () => r.fulfill({ status: 200, contentType: 'application/json', body: `${JSON.stringify(body)}
` }));
  };
  // A SvelteKit page arrives server-rendered, its load data (the real
  // server's, signed out) inlined for hydration, and the client reuses that
  // data: a layout's session is never asked for again, and a page that
  // decides in the browser from it (`await parent()`, then redirect) goes by
  // the real server's. The document is the real one with the hydration data
  // dropped (`kit.start(app, element)` with no third argument): the client
  // starts fresh, clears the server's markup, and loads every node's data
  // through the channel, from the world.
  const unhydrated = async (r) => {
    const req = r.request();
    const res = await r.fetch({ maxRedirects: 0, ...(tags && { headers: { ...req.headers(), ...tags } }) }).catch(() => null);
    if (!res) return r.abort().catch(() => {});
    const html = /html/.test(res.headers()['content-type'] ?? '') ? await res.text() : null;
    if (html === null) return r.fulfill({ response: res }).catch(() => r.abort());
    const body = html.replace(/kit\.start\(app,\s*element,\s*\{/, 'kit.start(app, (element.replaceChildren(), element), void {');
    return r.fulfill({ response: res, body }).catch(() => r.abort());
  };
  // WebSockets never reach a server either: once open, the socket receives
  // the world's message for its endpoint ("WS <host><path>", in the same
  // envelope, so the probe learns its shape from how the app parses it).
  // An error status closes it; a pending one stays silent.
  await context.routeWebSocket(/.*/, (ws) => {
    const u = new URL(ws.url());
    const endpoint = `WS ${u.host}${plantedPath(u.pathname)}`;
    seen.add(endpoint);
    const world = W(), o = world.override;
    const mine = o?.endpoint === endpoint ? o : null;
    if (mine?.pending) return;
    if (mine?.status) { ws.close({ code: 1011, reason: String(mine.status) }); return; }
    ws.send(JSON.stringify({ __wrkr: endpoint, __wrkrBody: world.bodies[endpoint] ?? PLACEHOLDER }));
  });
  const reset = () => { seen.clear(); routed.clear(); nodes.clear(); pagesOf.clear(); for (const k of Object.keys(numbers)) delete numbers[k]; };
  return { seen, routed, numbers, nodes, reset, server: tags && { ...server, render: tags['x-wrkr-render'] } };
}

// Idle = no pending requests, short timers, frames or scheduler messages,
// several checks in a row. (A held request is the point of the loading
// variant, so it doesn't count.) False if the page didn't go idle in time.
// The quiet spell is QUIET_FRAMES of the page's own frames (probe.js,
// quietFrames), not polls of the wall clock; IDLE_TIMEOUT_MS only caps it.
export const waitForIdle = (page, world) => quietFrames(page, !!world.override?.pending, Date.now() + IDLE_TIMEOUT_MS);
// (A navigation while it waits ends the old document's count: the new one's
// frames are counted from the start.)
const quietFrames = async (page, held, deadline) => {
  while (Date.now() <= deadline) {
    let timer;
    const cap = new Promise((r) => { timer = setTimeout(() => r(false), Math.max(0, deadline - Date.now())); });
    const quiet = page.evaluate(([h, n]) => { const S = window.__wrkrState; return S?.quietFrames ? S.quietFrames(h, n) : true; }, [held, QUIET_FRAMES]).catch(() => null);
    const got = await Promise.race([quiet, cap]).finally(() => clearTimeout(timer));
    if (got !== null) return got;
    if (page.isClosed()) return false;
    await page.waitForLoadState('domcontentloaded', { timeout: Math.max(1, deadline - Date.now()) }).catch(() => {});
  }
  return false;
};

// Settle like waitForIdle, but also wait for in-flight SCRIPT requests to drain.
// A lazy route's chunk loads through dynamic import(): the browser's module
// loader, not fetch/XHR: so the page-side idle check (which only counts fetch
// and XHR) can read idle in the microtask gap right after a client-side redirect,
// before the destination route's chunk has even begun loading. That measured the
// page before the redirect and missed the route a valid session unlocks (the
// login -> home transition recorded no gain, so the session value wasn't chosen).
// Script requests are visible at the Playwright level, so counting them here
// closes the gap. Data requests stay gated page-side; long-lived streams
// (EventSource, WebSocket, a held long-poll) aren't scripts, so they don't stall
// the settle. `inflight.scripts` is maintained by the caller from page request
// events; held worlds (a loading state) gate on page idle alone, as before.
export const waitForSettled = (page, world, inflight) => settleWait(page, world, inflight);
const settleWait = async (page, world, inflight) => {
  const held = !!world.override?.pending;
  const deadline = Date.now() + IDLE_TIMEOUT_MS;
  // (Quiet over the page's frames, then no script loading: a script that
  // started meanwhile is waited for, and the frames counted again.)
  while (Date.now() <= deadline) {
    if (!(await quietFrames(page, held, deadline))) break;
    if (inflight.scripts === 0) return true;
    while (inflight.scripts > 0 && Date.now() <= deadline) await page.waitForTimeout(IDLE_POLL_MS);
  }
  // (What kept it busy: the probe's pending work and the page's last requests.)
  if (process.env.WRKR_DEBUG) {
    const busy = await page.evaluate(() => { const S = window.__wrkrState; return S && { pending: S.pending, requests: S.requested.length, last: S.requested.slice(-4) }; }).catch(() => null);
    console.log(`    not idle at ${page.url()}: ${JSON.stringify({ ...busy, scripts: inflight.scripts })}`);
  }
  return false;
};

// A page's text with its white space collapsed, as coverage compares it.
const SCREEN_CAP = 4000;
const screenText = (t) => t.replace(/\s+/g, ' ').trim();

// Accessibility structure: roles, nesting and states, keyed by where the
// page actually is (after redirects). Text is dropped and repeated siblings
// collapse, so different words or list lengths don't count as new.
export async function structureOf(page, route) {
  const tree = await page.locator('body').ariaSnapshot({ timeout: 5000 }).catch(() => '');
  let at = route;
  try {
    const u = new URL(page.url());
    at = plantedPath(u.pathname) + (u.hash.length > 2 && u.hash.startsWith('#/') ? plantedPath(u.hash) : '');
  } catch {}
  return { at, ...(process.env.WRKR_LIVE_DUMP && { tree }), signature: sha(`${at}\n${collapseRepeats(tree.replace(/"[^"]*"/g, '""').replace(/: .*$/gm, '').replace(/\/url: .*$/gm, ''))}`) };
}

// Open a route in a world, the way a render does: load, then wait for idle.
// Then wait for the fonts the page is loading too: renders measure code,
// structure and text, which fonts don't change, but checks measure pixels
// and sizes, which they do (web fonts load from other hosts, late when the
// machine is busy).
export async function openInWorld(context, origin, route, world) {
  await applyWorld(context, origin, world);
  const page = await context.newPage();
  const sd = world.serverData;
  const response = await page.goto(origin + (sd ? sd.boot : route), { waitUntil: 'load', timeout: LOAD_TIMEOUT_MS });
  if (sd) { await waitForIdle(page, world); await clientNavigate(page, sd.channel, origin + route); }
  const idle = await waitForIdle(page, world);
  const fonts = await page.evaluate((ms) => Promise.race([document.fonts.ready.then(() => true), new Promise((r) => setTimeout(() => r(false), ms))]), IDLE_TIMEOUT_MS).catch(() => false);
  return { page, response, idle: idle && fonts };
}

// The measurement of a render whose browser failed: nothing reached, the
// failure as its only error.
const crashed = (route, world, e) => {
  const none = { app: [], other: [] };
  const errors = [`render failed: ${String(e?.message ?? e).split('\n')[0].slice(0, 200)}`];
  const id = sha(`crashed ${route}`);
  return {
    crashed: true, route, world, complete: false, at: route, blocks: new Set(), functions: new Set(), code: new Set(), thrown: errors, serviceWorker: null, answeredInBrowser: [], signature: id, garbage: {}, errors, sinks: {}, sinkAt: {},
    links: [], snippet: '', endpoints: [], serverEndpoints: [], numbers: {}, storage: [], storageLayers: {}, encoded: [],
    missing: none, touched: none, unknown: none, copied: none, screenshot: null, outcome: id, behaviour: id, sites: {},
  };
};

export class Renderer {
  constructor(appUrl, { log = console.log, concurrency = availableParallelism(), vendor = null } = {}) {
    this.origin = new URL(appUrl).origin;
    // Where the app BOOTS: its entry path (and start hash for a hash router).
    // A client route that returns a non-booting page when loaded cold (a host
    // with no SPA fallback) is reached by booting here, then navigating in-page.
    this.boot = (() => { const u = new URL(appUrl); return u.pathname + (u.hash.length > 2 && u.hash.startsWith('#/') ? u.hash : ''); })();
    // Routes that must be reached by in-page (History API) navigation, not a
    // cold document load: populated by explore when a cold probe runs none of
    // the app's code. Empty for apps whose host serves the app on any path.
    this.clientNav = new Set();
    this.log = log;
    // Server bundles (file: URLs in server stack frames) are read through
    // the server probe.
    this.appCode = new AppCode(log, { load: (url) => (url.startsWith('file:') ? fetch(`${this.origin}/__wrkr/source?url=${encodeURIComponent(url)}`).then((r) => (r.ok ? r.text() : null)).catch(() => null) : fetch(url).then((r) => (r.ok ? r.text() : null)).catch(() => null)), vendor });
    this.cache = new Map();
    this.assets = new Map();
    this.fnHashes = new Map();
    // (Each app function's zero-count block ranges seen this run, _measure.)
    this.shutRanges = new Map();
    this.closing = new Set();
    this.serverSources = new Map();
    this.slots = concurrency;
    // (Renders at once at most: past the memory cap while FREE_MEMORY_RESERVE is free, #admit.)
    this.concurrency = concurrency;
    this.waiting = [];
    this.active = 0;
    this.stats = { renders: 0, cached: 0, ms: 0, retried: 0, incomplete: 0, phases: {} };
    // (Renders asked for and started: the clock of a run budgeted in renders.)
    this.begun = 0;
    this.search = 0;
    // By default renders swap worlds in running pages (live.js); WRKR_RENDERER=cold: a fresh context each.
    this.live = LIVE ? new LiveSessions(this) : null;
    if (this.live) this.stats.live = this.live.stats;
  }

  // Whether a search (explore.js learn) is running. Each search is numbered:
  // a render it asked for that hasn't started when it ends isn't started.
  // (A search stopped by its budget leaves the rest of its parallel tries
  // queued; started, they held every slot for minutes after it ended.)
  get searching() { return this.searchOn ?? false; }
  set searching(on) {
    // (A search's renders count as stale from where it starts.)
    if (on && !this.searchOn) { this.search++; this.lastGain = this.routeRenders ?? 0; }
    this.searchOn = on;
  }

  // The clock time budgets are measured on: the wall clock, or (WRKR_RENDER_BUDGET)
  // WRKR_RENDER_MS for each render started since the renderer did.
  now() { return RENDER_BUDGET > 0 ? (this.startedAt ?? 0) + this.begun * RENDER_MS : Date.now(); }
  #begin() { this.begun++; if (RENDER_BUDGET > 0) this.stats.begun = this.begun; }

  // Several browser processes share the contexts: creating contexts and
  // loading pages is serialized inside one browser process.
  async start() {
    this.startedAt = Date.now();
    if (!(await this.answers())) throw new Error(`app at ${this.origin} doesn't answer`);
    this.browsers = await Promise.all(Array.from({ length: BROWSERS }, () => chromium.launch(launchOptions())));
    this.next = 0;
    return this;
  }
  // The next browser process, in turn. One that died (out of memory, a
  // crash) is started again: every context asked of a dead one fails, and
  // a quarter of a run's renders would fail with it ("Target crashed").
  async #browser() {
    const i = this.next++ % this.browsers.length;
    if (this.browsers[i].isConnected()) return this.browsers[i];
    // (Renders that find it dead at once share one launch.)
    this.relaunching ??= new Map();
    if (!this.relaunching.has(i)) {
      this.relaunching.set(i, chromium.launch(launchOptions()).then((b) => {
        this.browsers[i] = b;
        this.stats.relaunched = (this.stats.relaunched ?? 0) + 1;
        this.relaunching.delete(i);
        return b;
      }));
    }
    return this.relaunching.get(i);
  }
  // Does the app answer at all (any HTTP status)?
  // (A blip of the port relay isn't a dead app: it must fail several times in a row.)
  async answers() {
    for (let i = 0; i < ANSWER_TRIES; i++) {
      if (await fetch(this.origin, { signal: AbortSignal.timeout(LOAD_TIMEOUT_MS) }).then(() => true, () => false)) return true;
      await new Promise((r) => setTimeout(r, ANSWER_PAUSE_MS));
    }
    return false;
  }
  async close() { await this.live?.close(); await Promise.all(this.closing); await Promise.all((this.browsers ?? []).map((b) => b.close())); }
  // (For live.js: a browser, the app's files from memory, and a cold render.)
  _browser() { return this.#browser(); }
  _asset(r) { return this.#asset(r); }
  _cold(route, world, screenshot) { return this.#render(route, world, screenshot); }

  // A render's context is closed in the background: tearing one down takes
  // seconds, and nothing of it is read afterwards (each render has its own
  // context, so no state carries over). Its memory is still in use until it
  // closes, which the free-memory check before each render sees.
  #dispose(context) {
    const closed = context.close().catch(() => {});
    this.closing.add(closed);
    closed.then(() => this.closing.delete(closed));
  }

  // The app's own files (bundles, styles) are the same in every render:
  // fetched once, served from memory. (A redirect is served as the redirect,
  // and the browser follows it: followed here, a page the server sends to
  // /login would be /login's document at the guarded page's address.)
  async #asset(r) {
    const url = r.request().url();
    if (!this.assets.has(url)) this.assets.set(url, r.fetch({ maxRedirects: 0 }).then(async (res) => ({ status: res.status(), headers: res.headers(), body: await res.body() })).catch(() => null));
    const a = await this.assets.get(url);
    return a ? r.fulfill(a) : r.continue();
  }

  // Renders at once on a machine with little to spare: rendersFor(free
  // memory), and after a render of this run crashed (Chromium
  // out of memory: "Target crashed" with three signed-in Vikunja pages at
  // once) one fewer per crash, down to 1.
  #cap() {
    const crashes = this.stats.crashes ?? 0;
    return rendersFor(freemem(), crashes);
  }
  // A render starts when a core is free and the machine has memory to spare
  // (or nothing else is rendering, so a run always makes progress).
  #admit() {
    const room = () => this.active === 0 || (freemem() > MEMORY_PAUSE && ((this.active < this.#cap() && freemem() > MEMORY_FLOOR) || (!this.stats.crashes && freemem() > FREE_MEMORY_RESERVE)));
    while (this.waiting.length && this.slots > 0 && room()) {
      this.#occupy();
      this.slots--;
      this.active++;
      this.waiting.shift()();
    }
  }
  // Time spent in each phase of a render (stats.phases, ms summed over renders).
  // (own, if given, sums this render's own timed waits: the shared sums
  // also hold the renders running alongside it.)
  async #timed(name, fn, own = null) {
    const t = Date.now();
    try { return await fn(); } finally {
      this.stats.phases[name] = (this.stats.phases[name] ?? 0) + Date.now() - t;
      if (own) own.ms += Date.now() - t;
    }
  }
  // (stats.phases.held: each render's time in its slot, acquire to release;
  // stats.slotMs: slots held, integrated over time, so slotMs / wall time is
  // the renders running at once on average, against #cap().)
  async #slot(fn) {
    const queued = Date.now();
    await new Promise((r) => { this.waiting.push(r); this.#admit(); });
    const got = Date.now();
    this.stats.phases.queue = (this.stats.phases.queue ?? 0) + got - queued;
    try { return await fn(); } finally {
      this.stats.phases.held = (this.stats.phases.held ?? 0) + Date.now() - got;
      this.#occupy();
      this.slots++;
      this.active--;
      this.#admit();
    }
  }
  #occupy() {
    const now = Date.now();
    this.stats.slotMs = (this.stats.slotMs ?? 0) + this.active * (now - (this.occupiedAt ?? now));
    this.occupiedAt = now;
  }
  // Renders running at once on average since the renderer started, and the cap now.
  occupancy() { this.#occupy(); return { atOnce: this.stats.slotMs / Math.max(1, Date.now() - this.startedAt), cap: this.#cap() }; }

  // A render that hasn't settled in RENDER_CEILING_MS is given up: its slot
  // freed, its session closed, logged with the step it was last in (a
  // render whose promise never settled held a whole Mealie run for 7 min);
  // kept as crashed, not rendered again.
  #ceiling(route, fn) {
    let timer;
    const work = fn();
    const hung = new Promise((_, reject) => { timer = setTimeout(() => {
      const sessions = (this.live?.pool ?? []).filter((s) => s.busy && s.route === route);
      const where = sessions.length ? sessions.map((s) => `session after ${s.lastLap ?? 'nothing'}`).join(', ') : `cold after ${this.lastLap ?? 'nothing'}`;
      this.log(`    ! render of ${route} hung past ${RENDER_CEILING_MS / 1000} s (${where}): given up`);
      this.stats.hung = (this.stats.hung ?? 0) + 1;
      for (const s of sessions) s.close().catch(() => {});
      reject(new Error(`render hung past ${RENDER_CEILING_MS / 1000} s (${where})`));
    }, RENDER_CEILING_MS); });
    return Promise.race([work, hung]).finally(() => clearTimeout(timer));
  }
  // An inspect's time (its own context, a debugger and its pauses): stats.phases.inspect.
  async #inspecting(fn) {
    const t = Date.now();
    try { return await fn(); } finally { this.stats.phases.inspect = (this.stats.phases.inspect ?? 0) + Date.now() - t; }
  }
  // A session render (live.js), its time stats.phases.live: none of the
  // cold render's phases count it.
  async #live(route, world, screenshot) {
    const t = Date.now();
    try { return await this.live.render(route, world, screenshot); } finally { this.stats.phases.live = (this.stats.phases.live ?? 0) + Date.now() - t; }
  }

  // Same world, same route -> same measurement; rendered once.
  render(route, world, { screenshot = false, cache = true, budget = true, probe = false } = {}) {
    if (heapUsed() > SHED_HEAP && this.cache.size) { this.cache.clear(); this.stats.shed = (this.stats.shed ?? 0) + 1; }
    if (heapUsed() > STOP_HEAP) return Promise.reject(new MemoryBudget(`memory budget: heap at ${Math.round(heapUsed() * 100)}% of its limit`));
    // (The route's time budget bounds its searching (Renderer.deadline) and
    // its variants (Renderer.passEnd): checked here and again when a render
    // gets its turn, since a search can queue many renders at once.)
    const spent = this.#spent(budget);
    if (spent) return Promise.reject(spent);
    const search = this.searching ? this.search : null;
    const key = sha(JSON.stringify([route, this.clientNav.has(route), world.storage ?? null, world.override ?? null, world.serverData ?? null, Object.keys(world.bodies).sort().map((k) => [k, world.bodies[k]])]));
    const hit = cache && this.cache.get(key);
    if (hit && (!screenshot || hit.screenshot)) { this.stats.cached++; return hit.promise; }
    // A page that didn't finish loading or go idle in time (an overloaded
    // machine) isn't a measurement of the world: render it again.
    const promise = (async () => {
      let m;
      for (let i = 0; i < RENDER_ATTEMPTS; i++) {
        // (A browser that crashed, e.g. out of memory, is an incomplete render too.)
        // (A render whose turn comes after the pass's time budget is spent
        // isn't started; a screenshot of a state being kept is, budget false.)
        let late = null;
        // (A search's render counts toward its cap from when it starts: which
        // renders fit in the cap is the order they were asked for, not which
        // finished first, 3 at once.)
        const counts = !!this.seen && !probe;
        let started = false;
        m = await this.#slot(() => ((late = this.#spent(budget, search)) ? null : (i === 0 && this.#begin(), (started = counts) && (this.inFlight = (this.inFlight ?? 0) + 1), this.#ceiling(route, () => (this.live && !(COLD_SERVER_DATA && world.serverData) ? this.#live(route, world, screenshot) : this.#render(route, world, screenshot)))))).catch((e) => crashed(route, world, e));
        if (started) this.inFlight--;
        // (A crash is rendered again, with fewer renders at once: logged, and counted in the run's report.
        // A render that hung isn't: kept as crashed, each try would wait out the ceiling again.)
        if (!late && m.crashed && /^render failed: render hung/.test(m.errors[0])) break;
        // (A page that stopped answering: rendered again, in a new session, at as many at once.)
        const stopped = !late && m.crashed && /^render failed: page stopped answering/.test(m.errors[0]);
        if (!late && m.crashed && !stopped) {
          this.stats.crashes = (this.stats.crashes ?? 0) + 1;
          this.log(`    ! render of ${route} crashed (${m.errors[0].slice(0, 100)}): ${i + 1 < RENDER_ATTEMPTS ? 'rendering it again' : 'kept as crashed'}, ${this.#cap()} render(s) at once from now`);
        }
        if (late) { this.cache.delete(key); throw late; }
        // (A probe, a render that compares worlds (a session's), is not
        // exploration: what it reaches isn't the search's.)
        if (this.seen && !probe) {
          this.routeRenders++;
          const before = this.seen.size;
          for (const b of m.blocks) this.seen.add(b);
          const structure = !m.crashed && m.signature && !this.seenSignatures?.has(m.signature);
          if (structure) this.seenSignatures.add(m.signature);
          if (this.seen.size > before || structure) this.lastGain = this.routeRenders;
        }
        if (m.complete) break;
        // A render that didn't complete because the app itself stopped
        // answering (its server or sandbox is down) measures nothing: the
        // run stops instead of rendering against a dead server.
        if (!(await this.answers())) throw new Error(`app at ${this.origin} stopped answering`);
        this.stats.retried++;
      }
      return m;
    })();
    if (cache) this.cache.set(key, { promise, screenshot });
    return promise;
  }

  // A render with the browser's debugger attached, to read what the
  // page's own code holds where it runs (compare.js):
  //   probes:     [{ url, line, col, exprs }]: at each script location, the
  //               values of the expressions (evaluated without side
  //               effects in the paused frame, once).
  //   cookieArgs: pause where the page reads document.cookie and collect
  //               the string arguments of the functions on the stack (the
  //               cookie names a cookie helper was asked for).
  // Returns { values: [[...per expr] per probe], cookieArgs: [strings] }.
  inspect(route, world, { probes = [], cookieArgs = false } = {}) {
    let late = null;
    return this.#slot(() => this.#inspecting(async () => {
      if ((late = this.#spent(true))) return null;
      this.#begin();
      this.stats.renders++;
      const context = await (await this.#browser()).newContext(CONTEXT);
      const values = probes.map((p) => p.exprs.map(() => undefined));
      const args = new Set();
      try {
        await applyWorld(context, this.origin, world, { asset: (r) => this.#asset(r) });
        if (cookieArgs) await context.addInitScript(() => { window.__wrkrCookiePause = true; });
        const page = await context.newPage();
        const cdp = await context.newCDPSession(page);
        // (Call frames name their script by id; the probe's own frames are skipped.)
        const probeScripts = new Set();
        cdp.on('Debugger.scriptParsed', (e) => { if (e.url === 'wrkr-probe') probeScripts.add(e.scriptId); });
        await cdp.send('Debugger.enable');
        const byId = new Map();
        for (const [i, p] of probes.entries()) {
          const r = await cdp.send('Debugger.setBreakpointByUrl', { url: p.url, lineNumber: p.line - 1, columnNumber: p.col - 1 }).catch(() => null);
          if (r) byId.set(r.breakpointId, [...(byId.get(r.breakpointId) ?? []), i]);
        }
        let pauses = 0;
        const handling = [];
        cdp.on('Debugger.paused', (e) => handling.push(onPause(e)));
        const onPause = async (e) => {
          try {
            const frame = e.callFrames[0]?.callFrameId;
            // Side-effect free first; this page is thrown away afterwards, so
            // an expression that has to call into the app (a clock helper
            // that reads storage) is evaluated anyway if that fails.
            const once = (callFrameId, expression, throwOnSideEffect) => cdp.send('Debugger.evaluateOnCallFrame', { callFrameId, expression, throwOnSideEffect, returnByValue: true, timeout: 1000 })
              .then((r) => (r.exceptionDetails ? undefined : r.result.value), () => undefined);
            const evaluate = async (callFrameId, expression) => (await once(callFrameId, expression, true)) ?? once(callFrameId, expression, false);
            for (const id of e.hitBreakpoints ?? []) {
              for (const i of byId.get(id) ?? []) for (const [k, expr] of probes[i].exprs.entries()) values[i][k] ??= await evaluate(frame, expr);
              await cdp.send('Debugger.removeBreakpoint', { breakpointId: id }).catch(() => {});
            }
            if (!e.hitBreakpoints?.length && cookieArgs && pauses++ < COOKIE_PAUSES) {
              for (const f of e.callFrames) {
                if (probeScripts.has(f.location.scriptId)) continue;
                const got = await evaluate(f.callFrameId, '(function (a) { var r = []; for (var i = 0; i < a.length; i++) if (typeof a[i] === "string") r.push(a[i]); return r; })(arguments)');
                for (const s of got ?? []) args.add(s);
              }
            }
          } finally { await cdp.send('Debugger.resume').catch(() => {}); }
        };
        await page.goto(this.origin + route, { waitUntil: 'load', timeout: LOAD_TIMEOUT_MS }).catch(() => {});
        await waitForIdle(page, world);
        await Promise.all(handling);
        // (Detached before the page closes: a session closed while paused
        // leaves Playwright reading a cut-off message.)
        cdp.removeAllListeners('Debugger.paused');
        await cdp.send('Debugger.disable').catch(() => {});
        await cdp.detach().catch(() => {});
      } catch {} finally { await context.close().catch(() => {}); }
      return { values, cookieArgs: [...args] };
    })).then((r) => { if (late) throw late; return r; });
  }

  // The budget error a render started now would run past, or null.
  #spent(budget, search = null) {
    if (RENDER_BUDGET > 0 && this.begun >= RENDER_BUDGET) return new RunBudget(`render budget: ${RENDER_BUDGET} renders asked for`);
    if (search !== null && (!this.searching || this.search !== search)) return new Stalled('the search that asked for this render has ended');
    if (this.searching && this.routeRenders - this.lastGain >= SEARCH_STALE_RENDERS) return new Stalled(`${SEARCH_STALE_RENDERS} renders in a row reached no new app code or structure`);
    // (A search given a number of renders, breadth first's pass 0 learning a route: spent, it stops.)
    if (this.searching && this.renderCap && this.routeRenders + (this.inFlight ?? 0) >= this.renderCap) return new Stalled(`its ${this.renderCap} renders spent`);
    if (this.searching && this.deadline && this.now() > this.deadline) return new Stalled('route time budget spent');
    if (budget && this.passEnd && this.now() > this.passEnd) return new RouteBudget('route time budget spent before this render started');
    return null;
  }

  // Bring `page` to `route` and settle it; returns whether it loaded cleanly.
  // Normally a cold document load. But a client (pushState/history) route on a
  // host with no SPA fallback returns a non-booting page when loaded cold: the
  // app only boots at its entry. Such a route (marked in this.clientNav after a
  // cold probe ran none of the app's code) is reached the way a user following
  // a link would: boot at the entry, then navigate in-page via the History API
  // so the app's own router renders it. Coverage spans both, since it was
  // started before this and is read after.
  async #navigate(page, route, world, inflight, own = null) {
    const { origin } = this;
    const waitForSettled = (...a) => this.#timed('settle', () => settleWait(...a), own);
    const cold = (to) => this.#timed('load', () => page.goto(origin + to, { waitUntil: 'load', timeout: LOAD_TIMEOUT_MS })
      .then(() => true, (e) => { if (process.env.WRKR_DEBUG) console.log(`    load failed: ${String(e.message).split('\n')[0]}`); return false; }), own);
    // (Server data mocked: boot, then the app's own router fetches it.)
    if (world.serverData) {
      const ok = await cold(world.serverData.boot);
      await waitForSettled(page, world, inflight);
      await clientNavigate(page, world.serverData.channel, origin + route);
      return (await waitForSettled(page, world, inflight)) && ok;
    }
    if (!this.clientNav.has(route)) {
      const ok = await cold(route);
      return (await waitForSettled(page, world, inflight)) && ok;
    }
    const ok = await cold(this.boot);
    await waitForSettled(page, world, inflight);
    // pushState is not a navigation request, so the route handler above never
    // sees it; the router reacts to popstate and may fetch data/chunks (allowed).
    await page.evaluate((href) => { history.pushState({}, '', href); window.dispatchEvent(new PopStateEvent('popstate', { state: {} })); }, origin + route).catch(() => {});
    const settled = await waitForSettled(page, world, inflight);
    return ok && settled;
  }

  // What a page shows and ran, measured where it stands: coverage is the
  // list of script coverage entries ({ url, source, functions }) the state
  // ran; base, a live session's reads from its boot (live.js).
  // (`shoot`: how a picture is taken, when not page.screenshot(); `onLap`:
  // told each step as it ends, so a render that hangs names where.)
  async _measure(page, { route, world, complete, coverage, documents, seen, routed, numbers, nodes, server, departed, screenshot, base = null, timing = null, shoot = null, onLap = null }) {
    const { origin } = this;
    // (timing: ms per step, summed, for live.js's breakdown.)
    let tm = Date.now();
    const lap = timing ? (k) => { const now = Date.now(); timing[k] = (timing[k] ?? 0) + now - tm; tm = now; onLap?.(k); } : (k) => onLap?.(k);
    const blocks = new Set();
    // Functions by content (sha of their whole source text), so a saved
    // state can be checked against the app as it is now, whatever its files
    // are called and wherever the functions sit in them: functions, those
    // the page ran; code, every app function V8 reported, run or not.
    // (Functions, not blocks: V8 reports a block only when its count
    // differs from its function's, so the blocks of the same code differ
    // render to render. A script's top level, which spans the whole file,
    // isn't one: an edit anywhere in a bundle would change it.)
    const functions = new Set(), code = new Set();
    const sources = new Map();
    // Only the app's own code counts: library code (React's error handling,
    // data libraries) would otherwise reward values that crash the page.
    // Scripts inline in a page aren't the app's bundled code: a server
    // writes its hydration data into them, so their offsets move with the
    // data, and no source map attributes them.
    // (Each file's classifier is built once per run, from its source map,
    // fetched: built CLASSIFY_AT_ONCE at a time, not one after another. A
    // first state of Twenty, ~1,000 files, took ~6 minutes in turn.)
    // (A script whose source never came back: its page closed while coverage
    // was collected, a sign the machine is overloaded. A crash, said as one:
    // the renderer then renders fewer at once, which is what brings it back.
    // Measured as incomplete instead, nothing slowed and Mealie's gate fell
    // from 28 to 9 of 65.)
    const own = coverage.filter((s) => s.url.startsWith(origin) && !documents.has(s.url));
    if (own.some((s) => typeof s.source !== 'string')) throw new Error('page closed while its coverage was collected');
    // (The page's own files that ran at all, app code or library: what tells
    // a route of the app from a host's own page, explore.js scriptsOf. A
    // build that bundles the framework's runtime into its entry has the
    // entry counted as library code, and its lazy route chunks share
    // nothing else: by app code alone, every other route "ran none of the
    // app's scripts".)
    const ran = new Set(own.filter((s) => s.functions.some((f) => f.ranges[0]?.count > 0)).map((s) => s.url));
    for (let i = 0; i < own.length; i += CLASSIFY_AT_ONCE) await Promise.all(own.slice(i, i + CLASSIFY_AT_ONCE).map((s) => this.appCode.classifier(s.url, s.source)));
    for (const s of own) {
      sources.set(s.url, s.source);
      const isApp = await this.appCode.classifier(s.url, s.source);
      for (const f of s.functions) {
        const [whole] = f.ranges;
        if (whole && (whole.count > 0 || this.indexCode) && isApp(whole.startOffset) && !(whole.startOffset === 0 && whole.endOffset >= s.source.length)) {
          // (A function's hash, once per file and place: a load of Twenty
          // runs ~1,000 modules' functions, hashed again on every measure.)
          const at = `${s.url}|${s.source.length}|${whole.startOffset}-${whole.endOffset}`;
          let h = this.fnHashes.get(at);
          if (!h) this.fnHashes.set(at, (h = sha(s.source.slice(whole.startOffset, whole.endOffset)).slice(0, 12)));
          // (The whole index only while saved states are replayed: Renderer.indexCode.)
          if (this.indexCode) code.add(h);
          if (whole.count > 0) functions.add(h);
        }
        for (const r of f.ranges) if (r.count > 0 && isApp(r.startOffset)) blocks.add(`${s.url}#${r.startOffset}-${r.endOffset}`);
        // (V8 reports a block only where its count differs from the
        // function's: a block that ran as often as its function is no range
        // at all. So a block left out in one render (count 0: an early
        // return, a "logged out" flag's) and run in another isn't a new
        // range there: it is the zero range gone. Every zero range of the
        // app's seen this run is remembered, and in a render whose function
        // ran, one of its own no longer at zero, itself or inside one, ran: a
        // block. Kept per function: an inner function is its own entry.)
        if (!whole || !(whole.count > 0) || !isApp(whole.startOffset)) continue;
        const key = `${s.url}|${s.source.length}|${whole.startOffset}-${whole.endOffset}`;
        let shut = this.shutRanges.get(key);
        if (!shut) this.shutRanges.set(key, (shut = new Map()));
        const zero = f.ranges.slice(1).filter((r) => r.count === 0);
        for (const r of zero) if (isApp(r.startOffset)) shut.set(`${r.startOffset}-${r.endOffset}`, [r.startOffset, r.endOffset]);
        for (const [k, [a, b]] of shut) {
          if (zero.some((z) => z.startOffset <= a && b <= z.endOffset)) continue;
          blocks.add(`${s.url}#${k}`);
        }
      }
    }
    lap('m.coverage');
    const garbage = await garbageCount(page);
    lap('m.garbage');
    const { at, signature, tree } = await structureOf(page, route);
    lap('m.structure');
    // (The picture first, then the page read at once: a state's picture and
    // its text are the same moment of the page.)
    const shot = screenshot ? await (shoot ? shoot() : page.screenshot()).catch(() => null) : null;
    lap('m.screenshot');
    const raw = await page.evaluate(() => {
      const S = window.__wrkrState;
      const dump = (m) => [...m].map(([entry, callers]) => [entry, [...callers]]);
      // Where each sentinel landed: text, image source, link, URL segment,
      // date attribute, or another attribute.
      const sinks = {};
      const re = /zq\d+x/g;
      const text = document.body.innerText;
      // Text: the marker is shown, whole, in one text node (or an input's
      // value). A marker whose characters are shown in separate nodes was
      // iterated (a string walked like a list), not shown as text. Text
      // inside scripts (hydration data) and styles isn't shown.
      const kind = (el) => `${el.tagName.toLowerCase()}${[...el.classList].sort().map((c) => `.${c}`).join('')}`;
      const sinkAt = {};
      const add = (t, el) => { const k = kind(el); (sinkAt[t] ??= []).includes(k) || sinkAt[t].push(k); };
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      // (printed: a marker shown in quotes, its value printed as JSON, as
      // Vue shows a list it is handed as text: ["zq1x"].)
      const printed = {};
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!n.parentElement || n.parentElement.closest('script, style, template, noscript')) continue;
        for (const t of n.nodeValue.match(re) ?? []) add(t, n.parentElement);
        for (const q of n.nodeValue.matchAll(/"(zq\d+x)"/g)) printed[q[1]] = true;
      }
      for (const el of document.querySelectorAll('input, textarea, select')) for (const t of String(el.value).match(re) ?? []) add(t, el);
      for (const t of text.match(re) ?? []) if (sinkAt[t]) sinks[t] = 'text';
      for (const el of document.querySelectorAll('input, textarea, select')) for (const t of String(el.value).match(re) ?? []) sinks[t] = 'text';
      for (const el of document.querySelectorAll('*')) {
        const tag = el.tagName.toLowerCase();
        for (const a of el.attributes) {
          for (const t of a.value.match(re) ?? []) {
            if (sinks[t] === 'image') continue;
            const whole = a.value.trim() === t;
            sinks[t] = (a.name === 'src' || a.name === 'srcset' || a.name === 'poster') && ['img', 'source', 'video', 'image'].includes(tag) ? (whole ? 'image' : 'segment')
              : a.name === 'href' || a.name === 'to' ? (whole ? 'link' : 'segment')
              : a.name === 'datetime' ? 'date'
              // (A class list is tokens: a value shown there can't hold spaces.)
              : a.name === 'class' ? 'segment'
              : sinks[t] ?? 'attr';
          }
        }
      }
      // (A marker the app built an address from (probe urlSinks): the
      // address, its host or a segment of its path, whatever page shows it.
      // Shown, it is shown as part of the address: typed as text, the address
      // can't be built.)
      for (const [t, k] of Object.entries(S.urlSinks ?? {})) sinks[t] = k;
      // (sinkAt: the kind of element, tag and classes, each marker shown as
      // text landed in. Fields shown in the same kind of element lay out alike.)
      // Element kinds and classes (no text, no other attribute values): the
      // styling branches an app takes (selected, disabled, variant classes)
      // that neither coverage blocks nor the accessibility tree show.
      const dom = [...document.body.querySelectorAll('*')].map((el) => `${el.tagName}.${[...el.classList].sort().join('.')}${el.hidden ? '[hidden]' : ''}${el.disabled ? '[disabled]' : ''}`).join('\n');
      // Cap the biggest payloads this render ships back over the CDP transport
      // (page text, the element-kind list, and anchors). A data-heavy page (a
      // long list of linked rows) can otherwise make one returnByValue message
      // large enough to hit playwright-core's 64 KB transport-reassembly bug,
      // which throws asynchronously and escapes every try/catch. The caps are
      // far above any real page's signal: text and dom feed only hashes and a
      // 160-char snippet, and routes beyond the 5000th anchor repeat earlier
      // ones (enqueue dedups by route key).
      const CAP = 1_000_000;
      // The text a person sees: innerText leaves out display:none and
      // visibility:hidden, but not a view kept alive transparent or moved off
      // the page (a leaving transition, a KeepAlive copy), nor text clipped
      // to nothing. Only text whose element is visible (opacity and
      // content-visibility too), has a size, and lies on the page counts.
      const pageW = Math.max(document.documentElement.scrollWidth, innerWidth), pageH = Math.max(document.documentElement.scrollHeight, innerHeight);
      const shownEl = new Map();
      const shown = (el) => {
        if (shownEl.has(el)) return shownEl.get(el);
        const r = el.getBoundingClientRect();
        const v = el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true }) !== false
          && r.width > 1 && r.height > 1 && r.right + scrollX > 0 && r.bottom + scrollY > 0 && r.left + scrollX < pageW && r.top + scrollY < pageH;
        shownEl.set(el, v);
        return v;
      };
      const shownText = [];
      const textWalker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = textWalker.nextNode(); n; n = textWalker.nextNode()) {
        const el = n.parentElement;
        if (!el || !n.nodeValue.trim() || el.closest('script, style, template, noscript') || !shown(el)) continue;
        shownText.push(n.nodeValue);
      }
      for (const el of document.querySelectorAll('input:not([type=hidden]), textarea')) if (el.value && shown(el)) shownText.push(el.value);
      const visible = shownText.join(' ');
      // (What the page announces: its alert and live regions, toasts and
      // inline messages. Read whole, whatever a fade-in transition's opacity,
      // so an error the app shows is judged as one, coverage-from-run
      // brokenReason: Vikunja's "State does not match, refusing to continue!"
      // in a role=alert box, wording no other rule names.)
      // (A field's own help text, the box its aria-describedby names, isn't one: Vuetify
      // draws hints in a role=alert box. A field marked aria-invalid is in error.)
      const help = (e) => [...document.querySelectorAll('[aria-describedby]')].some((c) => c.getAttribute('aria-invalid') !== 'true' && c.getAttribute('aria-describedby').split(/\s+/).some((id) => { const d = id && document.getElementById(id); return d && (d === e || d.contains(e) || e.contains(d)); }));
      const alerts = [...document.querySelectorAll('[role=alert], [role=alertdialog], [role=status], [aria-live]:not([aria-live=off])')]
        .filter((el) => !help(el))
        .filter((el) => el.checkVisibility?.({ visibilityProperty: true }) !== false && !el.closest('[aria-hidden=true]'))
        .map((el) => el.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean)
        .filter((t, i, all) => all.indexOf(t) === i).slice(0, 10).map((t) => t.slice(0, 300));
      return {
        alerts,
        visible: visible.slice(0, CAP),
        dom: dom.slice(0, CAP),
        missing: dump(S.missing), touched: dump(S.touched), unknownReads: dump(S.unknownReads), copied: dump(S.copied), cloned: S.cloned ?? {}, printedUnknowns: [...(S.printedUnknowns ?? [])],
        storage: [...S.storage], storageLayers: S.storageLayers, errors: S.errors, thrown: S.thrown ?? [], thrownAt: S.thrownAt ?? [], sinks, sinkAt, printed, text: text.slice(0, CAP), encoded: [...S.encoded],
        // (A service worker that controls the page answers its requests
        // before the engine sees them: an in-browser mock such as MSW.)
        serviceWorker: navigator.serviceWorker?.controller?.scriptURL ?? null,
        requested: S.requested ?? [],
        sentinels: Object.fromEntries(S.sentinels ?? []),
        links: [...document.querySelectorAll('a[href]')].slice(0, 5000).map((a) => a.getAttribute('href')),
      };
    }).catch(() => ({ missing: [], touched: [], unknownReads: [], copied: [], storage: [], storageLayers: {}, errors: ['page crashed'], thrown: ['page crashed'], serviceWorker: null, sinks: {}, sinkAt: {}, printed: {}, text: '', links: [], dom: '', encoded: [] }));
    // (A live session's state: what the page read and threw while it
    // booted counts too, as a cold load of the same world would hold it.)
    if (base) {
      const merge = (a, b) => { const m = new Map(a.map(([k, c]) => [k, new Set(c)])); for (const [k, c] of b) for (const x of c) (m.get(k) ?? m.set(k, new Set()).get(k)).add(x); return [...m].map(([k, c]) => [k, [...c]]); };
      for (const k of ['missing', 'touched', 'unknownReads', 'copied']) raw[k] = merge(base[k], raw[k]);
      raw.cloned = { ...(base.cloned ?? {}), ...(raw.cloned ?? {}) };
      raw.printedUnknowns = [...new Set([...(base.printedUnknowns ?? []), ...(raw.printedUnknowns ?? [])])];
      raw.errors = [...base.errors, ...raw.errors];
      raw.thrown = [...base.thrown, ...(raw.thrown ?? [])];
      raw.thrownAt = [...(base.thrownAt ?? []), ...(raw.thrownAt ?? [])];
      raw.storage = [...new Set([...base.storage, ...raw.storage])];
      raw.storageLayers = { ...base.storageLayers, ...raw.storageLayers };
      raw.encoded = [...new Set([...base.encoded, ...(raw.encoded ?? [])])];
      raw.sentinels = { ...base.sentinels, ...raw.sentinels };
      raw.requested = [...new Set([...(base.requested ?? []), ...(raw.requested ?? [])])];
    }
    lap('m.read');
    // (The page shows a sign-in form: the login wall, unless it is the sign-in page.)
    const signIn = await showsSignIn(page);
    lap('m.signIn');
    // Split reads by who made them: app code (evidence about the data) or
    // framework, library and built-in code (rendering, copying, iterating).
    // The server side of the render: requests it answered from the world
    // and the reads its code made, merged with the browser's.
    const log = server ? await serverLog(server, server.render) : null;
    const serverEndpoints = [...new Set(log?.seen ?? [])].sort();
    if (log) {
      for (const e of log.seen) seen.add(e);
      for (const [e, ns] of Object.entries(log.numbers)) for (const n of ns) (numbers[e] ??= new Set()).add(n);
      const merge = (a, b) => { const m = new Map(a.map(([k, c]) => [k, new Set(c)])); for (const [k, c] of b) for (const x of c) (m.get(k) ?? m.set(k, new Set()).get(k)).add(x); return [...m].map(([k, c]) => [k, [...c]]); };
      for (const k of ['missing', 'touched', 'unknownReads', 'copied']) raw[k] = merge(raw[k], log[k]);
      raw.errors = [...raw.errors, ...log.errors];
      raw.storage = [...new Set([...raw.storage, ...(log.storage ?? [])])];
      raw.storageLayers = { ...(log.storageLayers ?? {}), ...raw.storageLayers };
      for (const url of new Set([...log.missing, ...log.touched, ...log.unknownReads, ...log.copied].flatMap(([, c]) => c).filter((c) => c.startsWith('file:')).map((c) => c.split('|')[0]))) {
        if (!this.serverSources.has(url)) this.serverSources.set(url, this.appCode.load(url));
        const text = await this.serverSources.get(url);
        if (text) sources.set(url, text);
      }
    }
    const byApp = async (entries) => {
      const app = [], other = [];
      for (const [entry, callers] of entries) {
        // (A payload the client decoded out of a field is checked by
        // whoever decodes it, often an SDK: every read of it counts.)
        let isApp = entry.startsWith('decoded:');
        for (const c of isApp ? [] : callers) {
          if (c === 'native') continue;
          const [url, line, col] = c.split('|');
          if (sources.has(url) && (await this.appCode.atLocation(url, sources.get(url), Number(line), Number(col)))) { isApp = true; break; }
        }
        (isApp ? app : other).push(entry);
        // Where in the served scripts the app read it (compare.js looks there).
        // (For a stored or decoded session, an SDK's reads too: they are the checks.)
        if (isApp || entry.startsWith('storage:')) sites[entry] = callers.filter((c) => c !== 'native' && /^https?:/.test(c));
      }
      return { app: app.sort(), other: other.sort() };
    };
    const sites = {};
    // (The engine's own boot page, a page that doesn't exist that the app starts on before it is
    // navigated to the start page, is the engine's: SvelteKit, starting there unhydrated, throws
    // "Not found: /__wrkr-boot" (the session renderer's away page, /__wrkr-away, too). Not the page's error.)
    const mine = (e) => /__wrkr-(?:boot|away)\b/.test(e);
    const errors = [...new Set(raw.errors.filter((e) => !mine(e)).map((e) => e.replace(SENTINELS, 'zq')))].sort().slice(0, MAX_ERRORS);
    const text = raw.text.replace(SENTINELS, '');
    // (What the page shows: its visible text, coverage judges a screen by it.)
    const visible = (raw.visible ?? raw.text).replace(SENTINELS, '');
    const m = {
      route, world, complete, at, blocks, functions, code, ran, signature, ...(tree && { tree }), garbage, errors, sinks: raw.sinks, sinkAt: raw.sinkAt, printed: raw.printed ?? {}, printedUnknowns: raw.printedUnknowns ?? [],
      thrown: [...new Set((raw.thrown ?? []).filter((e) => !mine(e)).map((e) => e.replace(SENTINELS, 'zq')))].sort().slice(0, MAX_ERRORS),
      // (Where each throw happened: repair starts at the fields read just before it.)
      thrownAt: (raw.thrownAt ?? []).filter((t) => !mine(t.message)).slice(0, MAX_ERRORS), serviceWorker: raw.serviceWorker ?? null,
      // Data requests the page made that never reached the engine: answered
      // in the browser (a service worker's mock, a cache), not synthesized.
      answeredInBrowser: [...new Set((raw.requested ?? []).filter((u) => !routed.has(u)).map((u) => { const x = new URL(u); return `${x.host}${plantedPath(x.pathname)}`; }))].sort(),
      links: [...raw.links, ...departed], snippet: visible.slice(0, 160).replace(/\s+/g, ' '),
      // The page's whole text (up to SCREEN_CAP), and its length: coverage
      // tells one screen from another, and a page from its frame, by it.
      screen: screenText(visible).slice(0, SCREEN_CAP), textLength: screenText(visible).length, alerts: (raw.alerts ?? []).map((t) => t.replace(SENTINELS, '')),
      endpoints: [...seen].sort(), serverEndpoints, numbers: Object.fromEntries(Object.entries(numbers).map(([k, v]) => [k, [...v].sort((a, b) => a - b)])),
      storage: raw.storage.sort(), storageLayers: raw.storageLayers ?? {}, encoded: raw.encoded ?? [],
      // Stored values the page used as the host of its own requests (a
      // server address): planted, they name a server that doesn't exist.
      addressKeys: [...new Set([...seen].map((e) => raw.sentinels?.[e.split(' ')[1]?.split('/')[0].split(':')[0]]).filter(Boolean))].sort(),
      missing: await byApp(raw.missing), touched: await byApp(raw.touched),
      unknown: await byApp(raw.unknownReads), copied: await byApp(raw.copied), cloned: raw.cloned ?? {},
      screenshot: shot, sites, signIn,
    };
    // Server-data nodes: the top-level fields the app's code reads are read
    // through a copy the probe can't see (serverdata.js); the code's own
    // reads of them are the evidence.
    // RPC answers: the protobuf runtime decodes a message whole, in code the
    // probe doesn't see, and the app reads the decoded copy. An answered
    // method's message is read: its fields are what its schema declares.
    const rpcs = [...seen].filter((e) => rpcAnswered.has(e));
    if (rpcs.length) m.touched.app = [...new Set([...m.touched.app, ...rpcs.map((e) => `${e}|`)])].sort();
    if (nodes.size) m.missing.app = [...new Set([...m.missing.app, ...[...nodes].flatMap((e) => world.serverData.keys.map((k) => `${e}||${k}`))])].sort();
    // (Signed out, the session fields are null whatever the world holds: what the page reads of
    // them is the session's absence, not evidence of their type. Typed from it, `user` became
    // text, and signed in the layout's user had no username: /profile/@undefined.)
    const forced = world.serverData?.signedOut ?? [];
    // (A server-data node by its name, whichever render answered it: the session renderer answers
    // the layout's once, when its session starts, and a swap's reads of it come later.)
    const nodeOf = (ep) => nodes.has(ep) || ep.startsWith('SVELTEKIT ') || /\/(?:__data|_payload)\.json$/.test(ep);
    if (forced.length) {
      const of = (x) => { const [ep, p = ''] = x.split('|'); return nodeOf(ep) && forced.some((f) => p === f || p.startsWith(`${f}.`) || p.startsWith(`${f}[`) || x === `${ep}||${f}`); };
      for (const k of ['missing', 'touched', 'unknown', 'copied']) m[k].app = m[k].app.filter((x) => !of(x));
    }
    // What the page did, for comparing worlds: code reached, structure,
    // visible text and element classes (sentinels removed, so a marker's own
    // text doesn't count).
    const dom = sha(raw.dom.replace(SENTINELS, ''));
    m.outcome = sha([[...blocks].sort().join(','), signature, sha(text), dom].join('\n'));
    // The same without text: what the app does, not what a value prints.
    m.behaviour = sha([[...blocks].sort().join(','), signature, dom].join('\n'));
    lap('m.attribute');
    return m;
  }

  async #render(route, world, screenshot) {
    this.stats.renders++;
    const t0 = Date.now();
    const { origin } = this;
    let lapAt = t0;
    const lap = (name) => { const now = Date.now(); this.stats.phases[name] = (this.stats.phases[name] ?? 0) + now - lapAt; lapAt = now; this.lastLap = `${name} at ${new Date(now).toISOString().slice(11, 19)}`; };
    const context = await (await this.#browser()).newContext(CONTEXT);
    try {
      const { seen, routed, numbers, nodes, server } = await applyWorld(context, origin, world, { asset: (r) => this.#asset(r) });
      const page = await context.newPage();
      // A render measures one page. A full navigation the page starts after
      // loading (a redirect to a login provider, location.href = …) would
      // replace the document and lose what was recorded on it: it isn't
      // followed, and its target counts as one of the page's links.
      const departed = [];
      let loaded = false;
      await page.route('**/*', (r) => {
        const q = r.request();
        if (q.isNavigationRequest() && q.frame() === page.mainFrame()) {
          if (!loaded) { loaded = true; return r.fallback(); }
          departed.push(q.url());
          // (Answered "No Content": the browser stays on the page. An aborted
          // navigation would commit an error page in its place.)
          return r.fulfill({ status: 204, body: '' });
        }
        return r.fallback();
      });
      const documents = new Set();
      // Script requests in flight (route chunks loaded by dynamic import()): the
      // settle waits for these to drain, which the page-side idle check can't see.
      const inflight = { scripts: 0 };
      const scriptDone = (q) => { if (q.resourceType() === 'script') inflight.scripts = Math.max(0, inflight.scripts - 1); };
      page.on('request', (q) => { if (q.resourceType() === 'document') documents.add(q.url()); if (q.resourceType() === 'script') inflight.scripts++; });
      page.on('requestfinished', scriptDone);
      page.on('requestfailed', scriptDone);
      await page.coverage.startJSCoverage({ resetOnNavigation: false, reportAnonymousScripts: false });
      lap('open');
      const waits = { ms: 0 };
      const complete = await this.#navigate(page, route, world, inflight, waits);
      if (!complete) this.stats.incomplete++;
      // (navigate: its time less the load and settle waits counted inside it.)
      lapAt += waits.ms;
      lap('navigate');
      const coverage = await page.coverage.stopJSCoverage();
      lap('coverage');

      const m = await this._measure(page, { route, world, complete, coverage, documents, seen, routed, numbers, nodes, server, departed, screenshot });
      lap('attribute');
      return m;
    } finally {
      this.#dispose(context);
      lap('close');
      this.stats.ms += Date.now() - t0;
    }
  }
}

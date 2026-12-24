// A mocked world to run agent tasks in: a statemap state reopened from its
// recipe (engine/statemap/map.mjs keeps, per state, the address it landed at,
// whether it was signed in, and every API body it was served). No real sign-in
// and no real backend: the session is the statemap's own (a stored JSON user,
// a JWT or a token, as the app's code reads it), every read is answered from
// the recipe, and writes are answered by a small in-memory store so the page
// sees what it would see after a real save (the object it sent back, with an
// id; a list it then asks for again includes what was created, minus what was
// deleted). Nothing leaves the browser.
//
//   const world = worldFromStatemap(statesJson, session)   // once, from a map run
//   const { page } = await openState(context, world, '058', 'http://127.0.0.1:5961/')
//
// A world file (engine/agent/tasks/worlds/<app>.json) is that object as JSON.
import { INPAGE } from '../statemap/inpage.js';

const epKey = (method, url) => `${method} ${new URL(url).pathname.replace(/\/\d+(?=\/|$)/g, '/:n')}`;
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

// The world of one statemap run: its states (where each landed, signed in or
// not, the bodies it alone was served) and the bodies every state shares.
export function worldFromStatemap(sm, session = {}, extra = {}) {
  const shared = {};
  for (const s of sm.states) for (const [k, v] of Object.entries(s.recipe?.bodies ?? {})) if (!(k in shared)) shared[k] = v;
  const states = sm.states.filter((s) => !(s.errors ?? []).length).map((s) => {
    const own = {};
    for (const [k, v] of Object.entries(s.recipe?.bodies ?? {})) if (JSON.stringify(v) !== JSON.stringify(shared[k])) own[k] = v;
    return { id: s.id, route: s.route, at: s.at, auth: !!s.auth, signIn: !!s.signIn, text: (s.screen ?? '').slice(0, 200), ...(s.recipe?.click && { click: s.recipe.click }), own };
  });
  return { app: sm.app, session: { forms: session.forms ?? {}, cookies: session.cookies ?? [] }, shared, states, ...extra };
}

const b64u = (t) => Buffer.from(t).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

// Writes and the reads that follow them.
function store() {
  let next = 90001;
  const created = new Map(); // kind (a path's last word: tasks, labels) -> [item]
  const updated = new Map(); // concrete path -> item
  const deleted = new Set(); // id as text
  const log = [];
  return { created, updated, deleted, log, fx: [], served: new Map(), nextId: () => next++ };
}

// The item a list body holds ({data: [...]}, [...]); the body itself otherwise.
function itemOf(body) {
  if (Array.isArray(body)) return isObj(body[0]) ? body[0] : {};
  if (isObj(body)) {
    for (const [k, v] of Object.entries(body)) if (Array.isArray(v) && isObj(v[0])) return { ...body, [k]: v[0] };
    return body;
  }
  return {};
}
function merge(t, r) {
  if (!isObj(t) || !isObj(r)) return r === undefined ? t : r;
  const out = { ...t };
  for (const [k, v] of Object.entries(r)) out[k] = isObj(t[k]) && isObj(v) ? merge(t[k], v) : v;
  return out;
}
// The object inside a one-key wrapper ({article: {...}}, {data: {...}}): where the id lives.
const inner = (o) => { const ks = isObj(o) ? Object.keys(o) : []; return ks.length === 1 && isObj(o[ks[0]]) ? o[ks[0]] : o; };
function withId(o, id) {
  const tgt = inner(o);
  if (isObj(tgt)) { const k = 'id' in tgt ? 'id' : Object.keys(tgt).find((x) => /^(_id|uuid|slug|shortCode)$/.test(x)) ?? 'id'; tgt[k] = typeof tgt[k] === 'string' ? `${tgt[k]}-${id}` : id; }
  return o;
}
function requestBody(req) {
  const raw = req.postData();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch {}
  try { return Object.fromEntries(new URLSearchParams(raw)); } catch { return {}; }
}

// What a path holds: its last word that is not an id or a verb (/projects/1/tasks/bulk: tasks).
const kindOf = (path) => path.split('/').filter((x) => x && !/^\d+$/.test(x) && !/^(bulk|new|create|batch)$/i.test(x)).pop() ?? '';

// A read answered with what the world holds, writes applied.
function overlay(body, path, ep, st) {
  const add = st.created.get(kindOf(path)) ?? [];
  const fix = (list) => {
    let out = list.filter((x) => !(isObj(x) && st.deleted.has(String(x.id ?? x.uuid ?? x.slug))));
    out = out.map((x) => (isObj(x) && st.updated.has(`${path}/${x.id}`) ? merge(x, inner(st.updated.get(`${path}/${x.id}`))) : x));
    return [...out, ...add.map(inner)];
  };
  if (Array.isArray(body)) return fix(body);
  if (isObj(body)) {
    const k = Object.keys(body).find((x) => Array.isArray(body[x]) && (isObj(body[x][0]) || !body[x].length));
    if (k) return { ...body, [k]: fix(body[k]) };
    if (st.updated.has(path)) return merge(body, st.updated.get(path));
  }
  return body;
}

// A read of an address an effect wrote to: the items appended, or merged in by id.
function applyEffects(body, path, st) {
  let out = body;
  for (const e of st.fx) {
    if (e.to !== `GET ${path}` || !isObj(out)) continue;
    const list = Array.isArray(out[e.field]) ? out[e.field] : [];
    out = { ...out, [e.field]: e.mode === 'append' ? [...list, ...e.items] : list.map((x) => { const p = e.items.find((i) => i.id === x.id); return p ? merge(x, p) : x; }) };
  }
  return out;
}

// The bodies of the state, then of the world.
// (A task file's seed, hand-written records in the shape the app reads, comes first: a
// statemap serves only the fields a page read, often an id and no title.)
const bodyFor = (world, state, ep) => (world.seed && ep in world.seed ? world.seed[ep] : ep in state.own ? state.own[ep] : ep in world.shared ? world.shared[ep] : undefined);

function answer(world, state, st, req) {
  const u = new URL(req.url());
  const method = req.method();
  const ep = epKey(method, req.url());
  const path = u.pathname.replace(/\/$/, '');
  const P = path.replace(/\/\d+(?=\/|$)/g, '/:n');
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    // (A seed may name one record by its concrete address: GET /api/tasks/2.)
    if (st.served.has(`GET ${path}`)) return st.served.get(`GET ${path}`);
    const last = path.split('/').pop();
    const made = st.created.get(kindOf(path))?.find((x) => String(inner(x).id) === last);
    if (made) return st.updated.has(path) ? merge(made, st.updated.get(path)) : made;
    // (A seed key may carry part of a query, GET /items/posts?aggregate: it answers only
    // requests whose query has that part, a count beside the list at the same address.)
    const q = decodeURIComponent(u.search);
    const byQuery = q && Object.keys(world.seed ?? {}).find((k) => k.startsWith(`GET ${path}?`) && q.includes(k.slice(`GET ${path}?`.length)));
    const b = (byQuery ? world.seed[byQuery] : undefined) ?? world.seed?.[`GET ${path}`] ?? bodyFor(world, state, ep);
    return applyEffects(overlay(b === undefined ? {} : b, path, ep, st), path, st);
  }
  // A write: what the page sent, on the shape of the thing it writes.
  const sent = requestBody(req);
  // (A task file's effects: what a write does where this world's own rules can't guess,
  // { on: "POST /items/create-bulk$", append: { to: "GET /lists/1", field: "listItems" },
  //   respond: { createdItems: "$items" } }. "$items": what was sent, each with an id.)
  for (const fx of world.effects ?? []) {
    const [m, re] = fx.on.split(' ');
    if (m !== method || !new RegExp(re).test(path)) continue;
    let items = (Array.isArray(sent) ? sent : [sent]).map((x) => ({ ...(fx.defaults ?? {}), ...x, id: x.id ?? `fx-${st.nextId()}` }));
    st.log.push({ method, path, sent, effect: fx.on });
    const fill = (v) => (v === '$items' ? items : v === '$item' ? items[0] : Array.isArray(v) ? v.map(fill) : isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v);
    // (mergeSent: the answer is the respond template with what was sent laid over it,
    // { comment: { id, author } } + { comment: { body } }; "item": the answer's field that is
    // the thing made, appended where it shows; "serve": an address that now answers with it.)
    const res = fx.mergeSent ? merge(fill(fx.respond ?? {}), sent) : fill(fx.respond ?? '$item');
    if (fx.item) items = [res[fx.item]];
    if (fx.append) st.fx.push({ ...fx.append, items, mode: 'append' });
    if (fx.patchIn) st.fx.push({ ...fx.patchIn, items, mode: 'patch' });
    if (fx.serve) st.served.set(fx.serve, res);
    return res;
  }
  const last = path.split('/').pop();
  const isItem = /^\d+$/.test(last) || st.created.get(kindOf(path))?.some((x) => String(inner(x).id) === last);
  const own = bodyFor(world, state, ep);
  const tpl = itemOf(own !== undefined ? own : bodyFor(world, state, `GET ${P}`) ?? bodyFor(world, state, `GET ${P}/:n`)
    // (Else any record of the same kind, …/tasks/:n; seeded ones first: they are the realistic ones.)
    ?? [...Object.entries(world.seed ?? {}), ...Object.entries(world.shared)].find(([k]) => k.startsWith('GET ') && k.replace(/\/\d+(?=\/|$)/g, '/:n').endsWith(`/${P.split('/').filter((x) => x !== ':n').pop()}/:n`))?.[1] ?? {});
  st.log.push({ method, path, sent });
  if (method === 'DELETE') { st.deleted.add(last); return isItem ? {} : tpl; }
  if (isItem || method === 'PATCH') {
    const cur = st.updated.get(path) ?? world.seed?.[`GET ${path}`] ?? bodyFor(world, state, `GET ${P}`) ?? tpl;
    // (A JSON Patch, [{ op, path, value }], Vikunja's PATCH: applied field by field.)
    const patch = Array.isArray(sent) && sent.every((o) => isObj(o) && o.op && typeof o.path === 'string');
    const obj = patch ? sent.reduce((o, p) => { const k = p.path.split('/').filter(Boolean); if (k.length !== 1) return o; if (p.op === 'remove') { const { [k[0]]: _, ...rest } = o; return rest; } return { ...o, [k[0]]: p.value }; }, structuredClone(cur)) : merge(cur, sent);
    st.updated.set(path, obj);
    return obj;
  }
  // (Many at once, { tasks: [ {...}, {...} ] }: each made, in the same shape.)
  const many = isObj(sent) && Object.keys(sent).length === 1 && Array.isArray(Object.values(sent)[0]) && isObj(Object.values(sent)[0][0]);
  if (many) {
    const [k, xs] = Object.entries(sent)[0];
    const made = xs.map((x) => withId(merge(structuredClone(inner(tpl)), x), st.nextId()));
    st.created.set(kindOf(path), [...(st.created.get(kindOf(path)) ?? []), ...made]);
    return { [k]: made };
  }
  const obj = withId(merge(structuredClone(tpl), sent), st.nextId());
  const list = st.created.get(kindOf(path)) ?? [];
  list.push(obj); st.created.set(kindOf(path), list);
  return obj;
}

export const DEVICE = { viewport: { width: 1280, height: 800 }, timezoneId: 'UTC', locale: 'en-US' };

// Open a state of the world on a served build of its app (`origin`: where it
// is served now; the path the map ran under is kept). Returns { page, world log }.
// signedOut: no session at all (a signed-out user on a page the map saw signed in).
export async function openState(context, world, stateId, origin, { log = () => {}, signedOut = false } = {}) {
  const state = world.states.find((s) => s.id === stateId);
  if (!state) throw new Error(`no state ${stateId} in the world of ${world.app}`);
  const mapped = new URL(world.app);
  const base = mapped.pathname.replace(/\/$/, '');
  const at = new URL(origin).origin;
  const hash = state.at.includes('#');
  const st = store();
  // The session, when the state was signed in: the forms the map found.
  const signedIn = state.auth && !signedOut;
  const forms = signedIn ? world.session.forms : {};
  const sessVal = {};
  const val = (k) => bodyFor(world, state, k);
  for (const [k, form] of Object.entries(forms)) {
    if (form === 'json') sessVal['storage:' + k] = JSON.stringify(val('storage:' + k) ?? {});
    if (form === 'jwt') sessVal['jwt:' + k] = JSON.stringify(val('jwt:' + k) ?? {});
  }
  if (signedIn && world.session.cookies?.length) await context.addCookies(world.session.cookies.map((c) => ({ name: c.name, value: c.form === 'jwt' ? `${b64u('{"alg":"HS256","typ":"JWT"}')}.${b64u(JSON.stringify(val('jwt:' + c.name) ?? {}))}.c2lnbmF0dXJl` : c.value ?? 'sm-token-1', url: at })));
  await context.addInitScript(([f, v]) => { window.__SM_MODE = 'plain'; window.__SM_KEYS = {}; window.__SM_FMT = {}; window.__SM_LEAF = {}; window.__SM_SESS = f; window.__SM_SESSVAL = v; window.__SM_PARAMS = {}; }, [forms, sessVal]);
  await context.addInitScript(INPAGE);
  const page = await context.newPage();
  let lastCall = Date.now();
  await page.route('**/*', async (r) => {
    const req = r.request();
    let u;
    try { u = new URL(req.url()); } catch { return r.abort(); }
    // (A third party's sign-in: refused. Tasks never sign in for real.)
    if (!['fetch', 'xhr'].includes(req.resourceType())) return u.origin === at ? r.continue() : r.abort();
    // (The app's own files fetched by its code, Actual's database engine (.wasm) and worker
    // scripts, come from the build, not from the mock.)
    if (u.origin === at && /\.(m?js|wasm|css|map|png|jpe?g|gif|webp|svg|woff2?|ttf|otf|ico|webmanifest)$/i.test(u.pathname)) return r.continue();
    // (Done as engine/statemap/map.mjs does: any other file the app's own server holds (its
    // .sql migrations, .sqlite, .txt index, its .json words) is the app's; a call from one of
    // its workers gets what the network gives. Actual's backend runs in a worker.)
    if (u.origin === at && req.method() === 'GET') {
      try {
        const real = await r.fetch({ timeout: 5000 }); const ct = real.headers()['content-type'] ?? '';
        if (real.status() === 200 && ct && (!/html|json/i.test(ct) || (/json/i.test(ct) && /\.json$/i.test(u.pathname)))) return r.fulfill({ response: real });
        if (/\.json$/i.test(u.pathname) && (real.status() === 404 || /html/i.test(ct))) return r.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' });
      } catch {}
    }
    {
      const ref = (await req.allHeaders().catch(() => ({}))).referer ?? '';
      if (ref && (page.workers().some((w) => w.url() === ref) || /\.m?js(?:[?#]|$)/.test(new URL(ref, at).pathname))) return u.origin === at ? r.continue() : r.abort();
    }
    lastCall = Date.now();
    let body;
    try { body = answer(world, state, st, req); } catch (e) { log(`world: ${req.method()} ${u.pathname}: ${e.message}`); body = {}; }
    // (Headers the app reads from its API, a task file's "headers": Vikunja's x-max-permission.)
    return r.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*', 'access-control-expose-headers': Object.keys(world.headers ?? {}).join(', '), ...(world.headers ?? {}) }, body: JSON.stringify(body ?? {}) });
  });
  const settle = async () => { const t0 = Date.now(); while (Date.now() - t0 < 6000 && Date.now() - lastCall < 400) await page.waitForTimeout(100); await page.waitForTimeout(300); };
  const here = () => page.evaluate(() => location.pathname + location.search + location.hash).catch(() => '');
  const steady = async () => { let last = await here(), since = Date.now(); const t0 = Date.now(); while (Date.now() - t0 < 8000 && Date.now() - since < 500) { await page.waitForTimeout(100); const h = await here(); if (h !== last) { last = h; since = Date.now(); } } };
  // The app opened at its start, then moved inside it to the state's address,
  // as a link does (the way the map reached it: a cold deep link can be sent
  // to sign-in before the app has loaded its user).
  const target = hash ? state.at : base + state.at;
  await page.goto(at + base + '/', { waitUntil: 'load', timeout: 30000 });
  await settle(); await steady();
  const go = () => page.evaluate(([t, h]) => {
    if (h) { location.hash = t.slice(t.indexOf('#') + 1); return; }
    const prev = history.state && typeof history.state === 'object' ? history.state : {};
    const s = { ...prev };
    if ('current' in prev) { s.back = prev.current; s.current = t; s.forward = null; }
    if (typeof prev.position === 'number') s.position = prev.position + 1;
    history.pushState(s, '', t); dispatchEvent(new PopStateEvent('popstate', { state: s }));
  }, [target, hash]).catch(() => {});
  for (let k = 0; k < 2 && (await here()) !== target; k++) { await go(); await settle(); await steady(); }
  if (state.click) {
    await page.locator('button, a, [role=button]').filter({ hasText: state.click }).first().click({ timeout: 5000 }).catch(() => {});
    await settle(); await steady();
  }
  const landed = (await here()) === target;
  return { page, landed, at: await here(), writes: st.log };
}

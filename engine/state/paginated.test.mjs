// A paginated response read through a store, as Mealie's recipes page reads
// /api/recipes (a browser: run it under the heavy-job lock):
//   node --test engine/state/paginated.test.mjs
// The API class wraps each response as {data, error}; the store's fetchMore
// returns data ? data.items : []; the page reads the page's length and
// shows each recipe. No types ship with it. Typed text, the body's items
// were a string's (undefined), and the page threw on their length (slot 89).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_ROUTE_BUDGET_MS ??= '60000';

const APP = `const routes = { recipesBase: '/api/recipes' };
class Requests { async get(url) { try { const r = await fetch(url); return { data: r.ok ? await r.json() : null, error: r.ok ? null : r.status }; } catch (e) { return { data: null, error: e }; } } }
class RecipeApi { constructor(requests) { this.requests = requests; this.baseRoute = routes.recipesBase; }
  async getAll(page = 1, perPage = 30) { return await this.requests.get(this.baseRoute + '?page=' + page + '&perPage=' + perPage); } }
const api = { recipes: new RecipeApi(new Requests()) };
const store = { recipes: [] };
async function fetchMore(page, perPage) { const { data } = await api.recipes.getAll(page, perPage); return data ? data.items : []; }
(async () => {
  const e = await fetchMore(1, 30);
  let more = true;
  if (e.length < 30) more = false;
  store.recipes = e;
  document.body.innerHTML = '<main><h1>Recipes</h1><ul>' + store.recipes.map((r) => '<li class="recipe">' + r.name + '</li>').join('') + '</ul>' + (more ? '<button>More</button>' : '') + '</main>';
})();`;

test('a paginated response read through a store: an object holding its items list; the page renders clean', { timeout: 600_000 }, async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>r</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-page-'));
  const { explore } = await import('./explore.js');
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: (l) => { if (process.env.SHOW) console.log(l); } });
    const r = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    if (process.env.SHOW) for (const s of r.states) console.log(`  ${s.variant ?? 'base'} ${JSON.stringify(s.errors)} | ${(s.text ?? '').slice(0, 80)}`);
    const body = Object.entries(r.endpoints).find(([k]) => /\/api\/recipes/.test(k))?.[1];
    console.log('recipes body', JSON.stringify(body)?.slice(0, 200), '| renders', r.renders.renders);
    assert.ok(body && typeof body === 'object' && !Array.isArray(body), 'the body is an object');
    assert.ok(Array.isArray(body.items), `its items a list (${JSON.stringify(body.items)?.slice(0, 60)})`);
    assert.ok(r.states.some((s) => !s.errors?.length && !s.threw && /Recipes/.test(s.text ?? '') && /class="recipe"|Lorem|zq/.test((s.dom ?? '') + (s.text ?? ''))), 'the page renders its recipes, clean');
    assert.ok(!r.states.some((s) => (s.errors ?? []).some((e) => /reading 'length'/.test(e))), 'never a throw on the items\' length');
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

// (As on Mealie, the body is parsed by app code in a render that reads none
// of it: the read waits on another response's flag. Parsing it touched its
// root; opened as a field, the root was given a text marker, and once the flag
// let the page read it, data ? data.items : [] read items off a string and the
// page threw on their length (slot 91). A body's root stays a recording
// object: the read is seen when it comes.)
const GATED = `class Requests { async get(url) { const r = await fetch(url); const text = await r.text(); return { data: r.ok ? JSON.parse(text) : null }; } }
const requests = new Requests();
const store = { recipes: [] };
async function fetchMore() { const { data } = await requests.get('/api/recipes?page=1&perPage=30'); return data; }
(async () => {
  const { data: settings } = await requests.get('/api/settings');
  const data = await fetchMore();
  if (!settings || !settings.showRecipes) { document.body.innerHTML = '<main><h1>Welcome</h1></main>'; return; }
  const e = data ? data.items : [];
  let more = true;
  if (e.length < 30) more = false;
  store.recipes = e;
  document.body.innerHTML = '<main><h1>Recipes</h1><ul>' + store.recipes.map((r) => '<li class="recipe">' + r.name + '</li>').join('') + '</ul>' + (more ? '<button>More</button>' : '') + '</main>';
})();`;

test('a body parsed before it is read stays a recording object: its items are seen when read (Mealie /api/recipes)', { timeout: 600_000 }, async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(GATED);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>g</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-gated-'));
  const { explore } = await import('./explore.js');
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: (l) => { if (process.env.SHOW) console.log(l); } });
    const r = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    if (process.env.SHOW) for (const s of r.states) console.log(`  ${s.variant ?? 'base'} ${JSON.stringify(s.errors)} | ${(s.text ?? '').slice(0, 80)}`);
    const body = Object.entries(r.endpoints).find(([k]) => /\/api\/recipes/.test(k))?.[1];
    console.log('gated recipes body', JSON.stringify(body)?.slice(0, 200), '| renders', r.renders.renders);
    assert.ok(body && typeof body === 'object' && !Array.isArray(body), `the body is an object, never a marker (${JSON.stringify(body)?.slice(0, 40)})`);
    assert.ok(Array.isArray(body.items), 'its items a list');
    assert.ok(r.states.some((s) => !s.errors?.length && !s.threw && /Recipes/.test(s.text ?? '')), 'the recipes page renders, clean');
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

// (The recorder sits under every string in the page: on a string that is no
// marker it must change nothing the app can see, and record nothing. Each
// check compares with the value the language gives without the recorder,
// confirmed in Node below; the page shows one bit per check, the state's
// text being capped.)
const CHECKS = [
  ['a missing property', "s.items === undefined && s.items?.length === undefined && t['99'] === undefined"],
  ["'x' in a missing property", "!('items' in Object(s))"],
  ["'x' in its length", "'length' in Object(s)"],
  ["'x' in a method", "'toUpperCase' in Object(s)"],
  ['Object.keys', "JSON.stringify(Object.keys(t)) === '[\"0\",\"1\"]'"],
  ['JSON.stringify', "JSON.stringify({ s, list: [t] }) === '{\"s\":\"plain text 42\",\"list\":[\"ab\"]}'"],
  ['JSON round trip', 'JSON.parse(JSON.stringify(s)) === s'],
  ['methods', "t.toUpperCase() + t.at(-1) + t.padStart(4, '-') + [...t].join('+') === 'ABb--aba+b'"],
  ['template', '`${t}` === t'],
  ['hasOwnProperty', "!Object.prototype.hasOwnProperty.call(t, 'items')"],
  ['spread', "JSON.stringify({ ...t }) === '{\"0\":\"a\",\"1\":\"b\"}'"],
  ['Object.entries', "Object.entries(t).length === 2 && Object.getOwnPropertyNames(t).join() === '0,1,length'"],
];
const INERT = `const s = 'plain text 42', t = 'ab';
const before = window.__wrkrState?.markerReads?.size ?? -1;
const bits = [${CHECKS.map(([, c]) => `(() => { try { return ${c}; } catch { return false; } })()`).join(', ')}].map((b) => (b ? 1 : 0)).join('');
const recorded = (window.__wrkrState?.markerReads?.size ?? -1) - before;
const proto = Object.getPrototypeOf(String.prototype) === Object.prototype ? 1 : 0;
document.body.innerHTML = '<main><h1>Inert</h1><p>INERT ' + bits + ' R' + recorded + ' P' + proto + ' END</p></main>';`;

test('the string recorder is inert on a string that is no marker: reads, in, keys, JSON unchanged, nothing recorded', { timeout: 300_000 }, async () => {
  // (Each check holds in Node's own V8, without the recorder.)
  const s = 'plain text 42', t = 'ab';
  for (const [name, c] of CHECKS) assert.ok(new Function('s', 't', `return ${c};`)(s, t), `in Node: ${name}`);
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(INERT);
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>i</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-inert-'));
  const { explore } = await import('./explore.js');
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: () => {} });
    const r = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    const got = r.states.map((x) => x.text ?? '').join(' ').match(/INERT (\d+) R(-?\d+) P(\d) END/);
    console.log('in the page', got?.[0]);
    assert.ok(got, 'the page reported');
    CHECKS.forEach(([name], i) => assert.equal(got[1][i], '1', `in the page: ${name}`));
    assert.equal(got[2], '0', 'nothing recorded for a plain string');
    // (The one thing that differs: String.prototype's own prototype is the recorder, not Object.prototype itself.)
    console.log('Object.getPrototypeOf(String.prototype) === Object.prototype:', got[3] === '1');
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

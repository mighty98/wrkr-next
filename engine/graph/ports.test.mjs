// Both ends of HTTP connections: found through wrappers, joined, and compared.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isConfig, languageOf, openGraph } from './index.mjs';
import { READERS } from './load.mjs';

const graph = (files) => openGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
const asks = (g) => g.ports().filter((p) => p.side === 'takes').map((p) => `${p.title} ${p.at.path}:${p.at.line}`).sort();
const wrong = (g) => g.misfits().map((m) => [m.kind, m.field || m.from.title, `${m.path}:${m.line}`].join(' ')).sort();

/** The shop: an Express API, a browser client, a Python worker and a Go service, with ten planted faults, five of them between HTTP sides. */
function shop() {
  const root = fileURLToPath(new URL('./test-data/shop/', import.meta.url)), files = [];
  const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n), path = relative(root, p).replaceAll('\\', '/'); if (statSync(p).isDirectory()) walk(p); else if (languageOf(path) || isConfig(path)) files.push({ path, text: readFileSync(p, 'utf8') }); } };
  walk(root);
  return files;
}

test('the shop: every HTTP side, who reaches whom, and the five that do not fit', async () => {
  const g = await openGraph(shop());
  assert.deepEqual(asks(g), ['GET /api/orders/{} web/src/orders.ts:11', 'GET http://api:3000/api/orders/{} billing/main.go:8', 'GET {}/api/orders/{} worker/main.py:11', 'POST /api/orders web/src/orders.ts:6', 'POST /api/refunds web/src/orders.ts:16', 'PUT /api/orders/{} web/src/orders.ts:20']);
  assert.deepEqual(wrong(g), ['no method PUT /api/orders/{} web/src/orders.ts:20', 'no route POST /api/refunds web/src/orders.ts:16', 'not given total web/src/orders.ts:12', 'not given total worker/main.py:12', 'not read qty web/src/orders.ts:6']);
  const charge = g.ports().find((p) => p.title === 'ANY /billing/charge');
  assert.deepEqual(g.connections(charge), [], 'served and asked for by nobody');
  const order = g.ports().find((p) => p.side === 'gives' && p.title === 'GET /api/orders/{id}');
  assert.deepEqual(g.connections(order).map((c) => [c.port.at.path, c.how]).sort(), [['billing/main.go', 'likely'], ['web/src/orders.ts', 'named'], ['worker/main.py', 'named']]);
});

test('the shop with its faults mended says nothing', async () => {
  const mend = (f) => ({ ...f, text: f.text.replaceAll('qty', 'quantity').replaceAll('data.total', 'data.amount').replaceAll('"total"', '"amount"').replace('/api/refunds', '/api/orders').replace("axios.put(`/api/orders/${id}`, { status: 'paid' })", 'axios.get(`/api/orders/${id}`)').replace("{ orderId: id }", '{ itemId: id }') });
  assert.deepEqual(wrong(await openGraph(shop().map(mend))), []);
});

test('impact goes from a changed line to the other side of every port, inline handlers by the name of their route', async () => {
  const g = await openGraph(shop()), got = g.impact(new Map([['api/src/store.ts', new Set([12])]]));
  assert.deepEqual(got.functions.map((f) => [f.name, f.far]), [['findOrder', 0], ['GET /api/orders/{id}', 1]]);
  assert.deepEqual(got.ports.flatMap((p) => p.across.map((x) => x.port.at.path)).sort(), ['billing/main.go', 'web/src/orders.ts', 'worker/main.py']);
  assert.equal(got.unseen.left, 0);
});

test('a request belongs where its address is written, however it gets to the library', async () => {
  const g = await graph({
    'client.ts': `import axios from 'axios';
const http = axios.create({ baseURL: '/api' });
export class Api {
  constructor(private base: string) {}
  send(path: string, options: { method?: string; body?: unknown } = {}) { return fetch(this.base + path, { ...options, body: JSON.stringify(options.body) }).then((r) => r.json()); }
  post(path: string, body: unknown) { return this.send(path, { method: 'POST', body }); }
}
export const api = new Api('/api');
export const users = () => http.get('/users');`,
    'page.ts': `import { api, users } from './client';
export const save = (name: string) => api.post('/people', { name });
export const load = () => api.send('/people?all=1');
export const both = () => users();
const cache = new Map(); cache.get('/users');`,
  });
  assert.deepEqual(asks(g), ['GET /api/people page.ts:3', 'GET /api/users client.ts:9', 'POST /api/people page.ts:2']);
  assert.deepEqual(g.ports().find((p) => p.title === 'POST /api/people').shape.sends, { fields: { name: { line: 2, path: 'page.ts', must: true, is: 'string' } }, unknown: [] });
});

const SERVER = (body) => `import express from 'express';\nconst app = express();\napp.use(express.json());\n${body}`;

test('nothing is said where one side is not wholly known', async () => {
  const ask = (code) => `export async function go(x: any) { ${code} }`;
  const case_ = async (server, client) => wrong(await graph({ 'server.ts': SERVER(server), 'web.ts': ask(client) }));
  // the handler hands the whole of it on
  assert.deepEqual(await case_("import { save } from 'store';\napp.post('/api/a', (req, res) => { save(req.body); res.json({ ok: true }); });", "await fetch('/api/a', { method: 'POST', body: JSON.stringify({ a: 1 }) });"), []);
  // the answer holds something we cannot see into
  assert.deepEqual(await case_("import { row } from 'store';\napp.get('/api/a', (req, res) => { res.json({ id: 1, ...row() }); });", "const r = await fetch('/api/a'); return (await r.json()).name;"), []);
  // a function of the project reads the rest
  assert.deepEqual(await case_("const pick = (b) => b.b;\napp.post('/api/a', (req, res) => { const { a } = req.body; res.json({ a, b: pick(req.body) }); });", "await fetch('/api/a', { method: 'POST', body: JSON.stringify({ a: 1, b: 2 }) });"), []);
  // somewhere else, or an address that is worked out
  assert.deepEqual(await case_("app.get('/api/a', (req, res) => res.json({}));", "await fetch('/api/a'); await fetch('https://elsewhere.test/api/b'); await fetch('/api/' + x); await fetch(x.url);"), []);
  // what else is on the request may hold what was read from it
  assert.deepEqual(await case_("app.post('/api/a', (req, res) => { const { a } = req.checked; res.json({ a }); });", "await fetch('/api/a', { method: 'POST', body: JSON.stringify({ b: 1 }) });"), []);
  // and where both are known, it is said
  assert.deepEqual(await case_("app.post('/api/a', ({ body: { a } }, res) => res.json({ a }));", "const { data: { b } } = { data: {} }; const { c } = await (await fetch('/api/a', { method: 'POST', body: JSON.stringify({ a: 1, b: 2 }) })).json();"), ['not given c web.ts:1', 'not read b web.ts:1']);
  assert.deepEqual(await case_("app.get('/api/a', (req, res) => res.json({}));", "await fetch('/api/a'); await fetch('/api/b');"), ['no route GET /api/b web.ts:1']);
});

test('a library that is not in the table is named, not guessed at', async () => {
  const g = await graph({ 'server.ts': SERVER("app.get('/api/orders', (req, res) => res.json([]));"), 'web.ts': "import { grab } from 'some-client';\nexport const load = () => grab('/api/orders');" });
  assert.deepEqual(g.impact(new Map()).unseen.libraries, [{ library: 'some-client', name: 'grab', path: 'web.ts', line: 2 }]);
});

test('every reader keeps the text of strings, with holes where something is put in', async () => {
  const samples = {
    ecma: ['a.ts', 'const u = f(`/orders/${id}/x`);'], python: ['a.py', 'u = f(f"/orders/{id}/x")\nv = f("/orders/%s/x" % id)\nw = f("/orders/{}/x".format(id))'], go: ['a.go', 'package a\nfunc g(id string) { f("/orders/" + id + "/x") }'],
    java: ['A.java', 'class A { void g(String id) { f("/orders/" + id + "/x"); } }'], kotlin: ['a.kt', 'fun g(id: String) { f("/orders/$id/x") }'], csharp: ['a.cs', 'class A { void G(string id) { F($"/orders/{id}/x"); } }'],
    php: ['a.php', '<?php f("/orders/$id/x"); f("/orders/" . $id . "/x");'], ruby: ['a.rb', 'f("/orders/#{id}/x")'], rust: ['a.rs', 'fn g(id: String) { f("/orders/".to_owned() + &id); f("/orders//x"); }'],
    swift: ['a.swift', 'func g(id: String) { f("/orders/\\(id)/x") }'], cpp: ['a.cpp', 'void g() { f("/orders/" "/x"); }'],
  };
  assert.deepEqual(Object.keys(samples).sort(), Object.keys(READERS).sort());
  const spell = (e) => e.v ?? (e.p || []).map((x) => (typeof x === 'string' ? x : x?.k === 'lit' ? spell(x) : '')).join('');
  for (const [lang, [path, text]] of Object.entries(samples)) {
    const g = await graph({ [path]: text }), seen = new Set(), found = [];
    const walk = (v) => { if (!v || typeof v !== 'object' || seen.has(v)) return; seen.add(v); if (v.k === 'lit' && (v.v !== undefined || v.p) && spell(v) === '/orders//x') found.push(v); for (const k in v) walk(v[k]); };
    walk(g.resolver.mods.get(path));
    assert.ok(found.length, lang);
  }
});

test('Django: lists of routes put together from other files, view sets, and views that are handed on', async () => {
  const g = await openGraph(Object.entries({
    'shop/urls.py': "from django.urls import include, path\nurlpatterns = [path('api/', include('shop.app.urls'))]\n",
    'shop/app/urls/__init__.py': 'from .order import urlpatterns as order_urls\nurlpatterns = [*order_urls]\n',
    'shop/app/urls/order.py': "from django.urls import path\nfrom shop.app.views import OrderSet, StateView\nurlpatterns = [\n    path('orders/', OrderSet.as_view({'get': 'list', 'post': 'create'})),\n    path('orders/state/', StateView.as_view()),\n]\n",
    'shop/app/views/__init__.py': 'from .order import OrderSet\nfrom .state import *\n',
    'shop/app/views/order.py': "from rest_framework.viewsets import ModelViewSet\nclass OrderSet(ModelViewSet):\n    def create(self, request):\n        return None\n",
    'shop/app/views/state.py': "from rest_framework.views import APIView\nclass StateView(APIView):\n    def get(self, request):\n        return None\n",
  }).map(([path, text]) => ({ path, text })));
  assert.deepEqual(g.ports().map((p) => `${p.title} ${p.handler?.name}`).sort(), ['GET /api/orders/ undefined', 'GET /api/orders/state/ StateView.get', 'POST /api/orders/ OrderSet.create']);
});

test('an address whose names are filled in by replace', async () => {
  const g = await openGraph([{ path: 'web.ts', text: "const NAMES = /\\$([\\w-]+)/g;\nfunction at(path: string, values?: any) {\n  let url = path;\n  if (values) url = url.replace(NAMES, (_, k) => encodeURIComponent(values[k]));\n  return url;\n}\nexport const one = (id: string) => fetch(at('/api/orders/$orderId/lines/', { orderId: id }));\nexport const two = (id: string) => fetch('/api/shops/:id'.replaceAll(':id', id));\n" }]);
  const said = g.ports().map((p) => p.title);
  assert.ok(said.includes('GET /api/orders/{}/lines/'), said.join());
  assert.ok(said.includes('GET /api/shops/{}'), said.join());
});

test('two files that hand a name to each other', async () => {
  const g = await openGraph(Object.entries({ 'a.ts': "export { send } from './b';\n", 'b.ts': "export { send } from './a';\n", 'web.ts': "import { send } from './a';\nexport const one = () => fetch(send('/api/orders'));\n" }).map(([path, text]) => ({ path, text })));
  assert.equal(g.ports().length, 1);
});

test('a package of the project under another name', async () => {
  const g = await openGraph(Object.entries({
    'package.json': '{ "name": "root", "devDependencies": { "shop": "workspace:@acme/app@*" } }', 'app/package.json': '{ "name": "@acme/app" }', 'admin/package.json': '{ "name": "admin", "dependencies": { "store": "link:../app" } }',
    'app/api.ts': "export const ask = (path: string) => fetch('/api' + path);\n", 'web.ts': "import { ask } from 'shop/api';\nexport const one = () => ask('/orders');\n", 'admin/web.ts': "import { ask } from 'store/api';\nexport const two = () => ask('/shops');\n",
  }).map(([path, text]) => ({ path, text })));
  assert.deepEqual(g.ports().map((p) => p.title).sort(), ['GET /api/orders', 'GET /api/shops']);
});

test('a Go client that a variable of the package holds, under a name no other file has', async () => {
  const g = await openGraph([
    { path: 'go.mod', text: 'module example.com/shop\n' },
    { path: 'main.go', text: 'package main\n\nimport "net/http"\n\nvar sender = &http.Client{Timeout: 5}\n\nfunc main() {\n\thttp.HandleFunc("/orders", orders)\n}\n\nfunc orders(w http.ResponseWriter, r *http.Request) {}\n\nfunc ask() { sender.Post("http://localhost:8080/orders", "", nil) }\n' },
  ]);
  assert.ok(g.http.of('http').some((p) => p.side === 'takes' && p.at.path === 'main.go'));
});

test('which of two methods a client uses, where it is known whether it is given something to send', async () => {
  const g = await openGraph(Object.entries({
    'client.ts': "export const ask = (url: string, options: any = {}) => fetch(url, { method: options.method || (options.data ? 'POST' : 'GET'), body: options.data });",
    'page.ts': "import { ask } from './client';\nask('/orders', { quiet: true });\nask('/orders', { data: { item: 'a' } });\nask('/orders', given);\nask('/orders', { method: 'PUT', data: { item: 'a' } });",
  }).map(([path, text]) => ({ path, text })));
  assert.deepEqual([...new Set(g.ports().filter((p) => p.at.path === 'page.ts').map((p) => `${p.method} ${p.at.line}`))].sort(), ['GET 2', 'GET 4', 'POST 3', 'POST 4', 'PUT 5', 'null 4']);
});

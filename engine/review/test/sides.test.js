// A change on one side of a connection, and what the other side still asks for: told in plain words, with no model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo } from './helpers.js';
import { review } from '../src/core/review.js';

const SERVER = `import express from 'express';
const app = express();
app.use(express.json());

app.get('/api/user', async (req, res) => {
  const user = await find(req);
  res.json({ id: user.id, name: user.name });
});

app.post('/api/orders', (req, res) => {
  const { item } = req.body;
  res.json({ ok: save(item) });
});
`;
const PAGE = `export async function greet() {
  const answer = await fetch('/api/user');
  const user = await answer.json();
  return 'Hello ' + user.name;
}

export function order(item) {
  return fetch('/api/orders', { method: 'POST', body: JSON.stringify({ item }) });
}
`;
const before = { 'server.js': SERVER, 'web/page.js': PAGE };
async function found(changed) {
  const root = makeRepo(before, changed), r = await review({ root, base: 'main', head: 'HEAD', noLlm: true, config: { show: 'all' } });
  for (const f of r.findings) assert.deepEqual([f.kind, f.status, f.severity, f.source, f.in_diff], ['breaks', 'verified', 'high', 'graph', true]);
  return r.findings.map((f) => `${f.file}:${f.line} | ${f.title} | ${f.why}`);
}

test('the server gives a field another name, and the page still reads the old one', async () => {
  assert.deepEqual(await found({ 'server.js': SERVER.replace('name: user.name', 'fullName: user.name') }), ['server.js:7 | GET /api/user does not answer with `name` | web/page.js:4 still reads `name` from the answer. The server now sends `fullName`.']);
});

test('the page reads or sends another name than the server knows', async () => {
  assert.deepEqual(await found({ 'web/page.js': PAGE.replace('user.name', 'user.fullName') }), ['web/page.js:4 | GET /api/user does not answer with `fullName` | This now reads `fullName` from the answer. What the server sends is at server.js:7, and that is not in it.']);
  assert.deepEqual(await found({ 'web/page.js': PAGE.replace('{ item })', '{ mug: item })') }), ['web/page.js:8 | POST /api/orders is not sent `item` | The server still reads `item` at server.js:11. This now sends `mug`, which it does not know.']);
});

test('the server asks for another field', async () => {
  assert.deepEqual(await found({ 'server.js': SERVER.replace('{ item } = req.body', '{ mug: item } = req.body') }), ['server.js:11 | POST /api/orders no longer reads `item` | web/page.js:8 still sends `item`. The server now reads `mug`.']);
});

test('an address is gone, or asked for in another way', async () => {
  assert.deepEqual(await found({ 'server.js': SERVER.replace('/api/orders', '/api/purchases') }), ['server.js:10 | Nothing answers POST /api/orders | web/page.js:8 still asks for it. It is POST /api/purchases now.']);
  assert.deepEqual(await found({ 'server.js': SERVER.replace(/\napp\.post[^]*$/, '') }), ['server.js:8 | Nothing answers POST /api/orders | web/page.js:8 still asks for it.']);
  assert.deepEqual(await found({ 'web/page.js': PAGE.replace("'/api/orders'", "'/api/order'") }), ['web/page.js:8 | Nothing answers POST /api/order | This asked for POST /api/orders before, which is still at server.js:10.']);
});

test('both sides changed together, and what was never certain, are not mentioned', async () => {
  assert.deepEqual(await found({ 'server.js': SERVER.replace('name: user.name', 'fullName: user.name'), 'web/page.js': PAGE.replace('user.name', 'user.fullName') }), []);
  assert.deepEqual(await found({ 'server.js': SERVER.replace('{ item } = req.body', 'item = req.body.item'), 'web/page.js': PAGE.replace('greet', 'hello') }), []);
  assert.deepEqual(await found({ 'server.js': SERVER.replace('{ id: user.id, name: user.name }', '{ id: user.id, ...rest(user) }') }), []);
});

test('two pages and one change are one finding, said where the address is put together; a test alone is none', async () => {
  const shop = { 'app.js': "import express from 'express';\nimport orders from './orders.js';\nconst app = express();\napp.use('/api', orders);\n", 'orders.js': "import { Router } from 'express';\nconst router = Router();\nrouter.get('/orders/:id', (req, res) => { res.json({ id: 1 }); });\nexport default router;\n", 'a.js': "export const a = (id) => fetch(`/api/orders/${id}`);\n", 'b.js': "export const b = (id) => fetch(`/api/orders/${id}`);\n" };
  const run = async (files) => { const root = makeRepo(files, { 'app.js': shop['app.js'].replace("'/api'", "'/v2'") }); return (await review({ root, base: 'main', head: 'HEAD', noLlm: true, config: { show: 'all' } })).findings.map((f) => `${f.file}:${f.line} | ${f.title} | ${f.why}`); };
  assert.deepEqual(await run(shop), ['app.js:4 | Nothing answers GET /api/orders/{id} | a.js:1, b.js:1 still ask for it. It is GET /v2/orders/{id} now.']);
  const { 'a.js': a, 'b.js': _, ...server } = shop;
  assert.deepEqual(await run({ ...server, 'test/a.test.js': a }), []);
});

test('the page takes the start of its address from another file, and that changed', async () => {
  const files = { 'server.js': SERVER, 'web/base.js': "export const BASE = '/api';\n", 'web/a.js': "import { BASE } from './base.js';\nexport const a = () => fetch(`${BASE}/user`);\n" };
  const r = await review({ root: makeRepo(files, { 'web/base.js': "export const BASE = '/v2';\n" }), base: 'main', head: 'HEAD', noLlm: true, config: { show: 'all' } });
  assert.deepEqual(r.findings.map((f) => `${f.file}:${f.line} | ${f.title} | ${f.why}`), ['web/base.js:1 | Nothing answers GET /v2/user | web/a.js:2 asked for GET /api/user before, which is still at server.js:5.']);
});

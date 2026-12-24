// What a change breaks between two sides, seen by comparing with the version before it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openGraph } from './index.mjs';

const graph = (files) => openGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
// what the handler does with the rest of it, and what else it answers, nobody can see
const SERVER = "import express from 'express';\nimport { audit, more } from 'elsewhere';\nconst app = express();\napp.post('/orders', (req, res) => {\n  const qty = req.body.qty;\n  audit(req.body);\n  res.json({ id: qty, total: 1, ...more() });\n});\n";
const WEB = "export async function add(qty: number) {\n  const answer = await fetch('/orders', { method: 'POST', body: JSON.stringify({ qty }) });\n  const { id, total } = await answer.json();\n  return [id, total];\n}\n";
const was = { 'server.ts': SERVER, 'web.ts': WEB };
const broken = async (files, before = was) => (await graph({ ...before, ...files })).brokenSince(await graph(before)).map((m) => [m.kind, m.field || m.was, `${m.path}:${m.line}`, m.asked && `${m.asked.path}:${m.asked.line}`].filter(Boolean).join(' '));

test('nothing is known to be wrong in one version alone', async () => {
  assert.deepEqual((await graph({ ...was, 'server.ts': SERVER.replaceAll('qty', 'count') })).misfits(), []);
});

test('a field renamed on the side that answers, though the rest of it is not known', async () => {
  assert.deepEqual(await broken({ 'server.ts': SERVER.replace('req.body.qty', 'req.body.count') }), ['not read qty web.ts:2 server.ts:5']);
  assert.deepEqual(await broken({ 'server.ts': SERVER.replace('total: 1', 'sum: 1') }), ['not given total web.ts:3 server.ts:7']);
});

test('a field renamed on the side that asks', async () => {
  assert.deepEqual(await broken({ 'web.ts': WEB.replace('{ qty })', '{ count: qty })') }), ['not sent qty web.ts:2 server.ts:5']);
});

test('an address, a method or a kind that is another one now', async () => {
  assert.deepEqual(await broken({ 'server.ts': SERVER.replace('/orders', '/purchases') }), ['no route POST /orders web.ts:2 server.ts:4']);
  assert.deepEqual(await broken({ 'server.ts': SERVER.replace('app.post', 'app.put') }), ['no method POST /orders web.ts:2 server.ts:4']);
  assert.deepEqual(await broken({ 'web.ts': WEB.replace("'/orders'", "'/order'") }), ['no route POST /orders web.ts:2 server.ts:4']);
});

test('what still fits is not mentioned', async () => {
  for (const files of [
    { 'server.ts': SERVER.replaceAll('qty', 'count'), 'web.ts': WEB.replace('{ qty })', '{ count: qty })') },
    { 'server.ts': SERVER.replace('total: 1,', 'total: 1, at: 2,').replace('const qty', 'const note = req.body.note;\n  const qty') },
    { 'web.ts': WEB.replace('add(', 'addOrder(').replaceAll('answer', 'got') },
    { 'web.ts': WEB, 'shop.ts': WEB, },
    { 'server.ts': SERVER.replace('const qty = req.body.qty', 'const { qty } = req.body') },
  ]) assert.deepEqual(await broken(files), []);
});

test('a route is gone and another one takes what is asked of it', async () => {
  const before = { ...was, 'server.ts': "import express from 'express';\nconst app = express();\nfunction names(req, res) { res.json({ id: 1 }); }\nfunction one(req, res) { res.json({ id: 1 }); }\napp.get('/orders/names', names);\napp.get('/orders/:id', one);\n", 'web.ts': "export const names = () => fetch('/orders/names');\n" };
  assert.deepEqual(await broken({ 'server.ts': before['server.ts'].replace('/orders/names', '/orders/titles') }, before), ['other route GET /orders/names web.ts:1 server.ts:6']);
  assert.deepEqual(await broken({ 'server.ts': before['server.ts'].replace('names(', 'titles(').replace("names', names", "names', titles") }, before), []);
});

test('one more field that nobody reads breaks nothing; the same words written in another way are the same field', async () => {
  const URLS = "from django.urls import path\nfrom views import OrderView\nurlpatterns = [path('orders/', OrderView.as_view())]\n", VIEWS = "from rest_framework import serializers\nfrom rest_framework.views import APIView\nfrom rest_framework.response import Response\nclass OrderSerializer(serializers.Serializer):\n    item_name = serializers.CharField()\n    is_new = serializers.BooleanField(required=False)\n    def __init__(self, instance=None, data=None, **kwargs):\n        data = snake(data)\n        super().__init__(instance=instance, data=data, **kwargs)\nclass OrderView(APIView):\n    def post(self, request):\n        s = OrderSerializer(data=request.data)\n        return Response({'id': 1})\n";
  const before = { 'urls.py': URLS, 'views.py': VIEWS, 'web.ts': "export const add = (itemName: string, fresh: boolean) => fetch('/orders/', {\n  method: 'POST',\n  body: JSON.stringify({\n    itemName,\n    isNew: fresh }) });\n" };
  assert.deepEqual(await broken({ 'views.py': VIEWS.replace(/ {4}is_new.*\n/, '') }, before), ['not read isNew web.ts:5 views.py:6']);
  assert.deepEqual(await broken({ 'web.ts': WEB.replace('{ qty })', '{ qty, note: 1 })'), 'server.ts': SERVER.replace('  audit(req.body);\n', '') }, { ...was, 'server.ts': SERVER.replace('  audit(req.body);\n', '') }), []);
});

test('a route is gone, and others could only by chance be meant', async () => {
  const server = "import express from 'express';\nconst app = express();\napp.get('/shops/:shop/drafts/:id', draft);\nfunction draft(req, res) { res.json({}); }\napp.get('/shops/files/:shop/:key', (req, res) => { res.json({}); });\n";
  const before = { 'server.ts': server, 'web.ts': "export const draft = (shop: string, id: string) => fetch(`/shops/${shop}/drafts/${id}`);\n" };
  assert.deepEqual(await broken({ 'server.ts': server.replace('drafts', 'sketches') }, before), ['no route GET /shops/{shop}/drafts/{id} web.ts:1 server.ts:3']);
});

test('a call that can go to two places: something is said only when neither fits any more', async () => {
  const server = "import express from 'express';\nconst app = express();\napp.put('/shops', (req, res) => { const { name, city } = req.body; res.json({}); });\napp.put('/orders', (req, res) => { const { name, note } = req.body; res.json({}); });\n";
  const before = { 'server.ts': server, 'web.ts': "export function save(x: any, shop: boolean) {\n  const at = shop ? '/shops' : '/orders';\n  return fetch(at, { method: 'PUT', body: JSON.stringify({ name: x.name }) });\n}\n" };
  assert.deepEqual(await broken({ 'server.ts': server.replace('{ name, city }', '{ title, city }') }, before), []);
  assert.deepEqual(await broken({ 'server.ts': server.replace("'/orders'", "'/purchases'") }, before), []);
  assert.deepEqual(await broken({ 'server.ts': server.replaceAll('{ name,', '{ title,') }, before), ['not read name web.ts:3 server.ts:3', 'not read name web.ts:3 server.ts:4']);
});

test('an answer that is a list, or a message why there is none: each is compared for itself', async () => {
  const server = "import express from 'express';\nconst app = express();\napp.get('/orders', (req, res) => {\n  if (!req.query.day) return res.status(400).json({ message: 'which day?' });\n  res.json([{ id: 1, total: 2 }]);\n});\napp.get('/order', (req, res) => {\n  const order = find(req.query.id);\n  if (order) return res.json({ found: true, total: order.total });\n  return res.json({ found: false, total: 0, why: 'none' });\n});\n";
  const web = "export async function page() {\n  const all = await (await fetch('/orders')).json();\n  const one = await (await fetch('/order')).json();\n  return all.map((o) => o.total + o.id) + one.found + one.total;\n}\n", before = { 'server.ts': server, 'web.ts': web };
  assert.deepEqual(await broken({ 'server.ts': server.replace('total: 2', 'sum: 2') }, before), ['not given total web.ts:4 server.ts:5']);
  assert.deepEqual(await broken({ 'server.ts': server.replace('found: false', 'known: false') }, before), ['not given found web.ts:4 server.ts:10']);
  assert.deepEqual(await broken({ 'web.ts': web.replace('one.total', 'one.sum') }, before), ['not given sum web.ts:4 server.ts:9']);
  // another reason, one more way to answer, a field that nobody reads
  assert.deepEqual(await broken({ 'server.ts': server.replace("message: 'which day?'", "error: 'which day?'").replace(", why: 'none'", '').replace('  if (order)', "  if (!req.query.id) return res.json({ message: 'which?' });\n  if (order)") }, before), []);
});

test('a list filled one by one; a client that uses one method or another, where one route answers', async () => {
  const views = "from rest_framework.views import APIView\nfrom rest_framework.response import Response\nclass OrderView(APIView):\n    def get(self, request):\n        out = []\n        for o in find():\n            one = {\n                'id': o.id,\n                'total': o.total,\n            }\n            out.append(one)\n        return Response(out, status=200)\n";
  const before = { 'urls.py': "from django.urls import path\nfrom views import OrderView\nurlpatterns = [path('orders/', OrderView.as_view())]\n", 'views.py': views, 'web.ts': "const ask = async (url: string, options: any = {}) => (await fetch(url, { method: options.method || (options.data ? 'POST' : 'GET') })).json();\nexport async function page() {\n  const all = await ask('/orders/');\n  return all.filter((o) => o.id)[0].total;\n}\n" };
  assert.deepEqual(await broken({ 'views.py': views.replace("'total':", "'sum':") }, before), ['not given total web.ts:4 views.py:9']);
  assert.deepEqual(await broken({ 'web.ts': before['web.ts'].replace('[0].total', '[0].sum') }, before), ['not given sum web.ts:4 views.py:9']);
});

test('what is written counts before the type it is said to be of, and what is put in later by another name is there', async () => {
  const views = "from typing import TypedDict, cast\nfrom rest_framework.views import APIView\nfrom rest_framework.response import Response\nclass Order(TypedDict):\n    id: str\n    total: int\n    note: str\ndef made(o) -> Order:\n    return {\n        'id': o.id,\n        'total': o.total,\n    }\nclass OrderView(APIView):\n    def get(self, request):\n        order = cast(Order, made(find()))\n        order['note'] = 'a'\n        return Response(order)\n";
  const before = { 'urls.py': "from django.urls import path\nfrom views import OrderView\nurlpatterns = [path('orders/', OrderView.as_view())]\n", 'views.py': views, 'web.ts': "export async function page() {\n  const order = await (await fetch('/orders/')).json();\n  return order.total + order.note;\n}\n" };
  assert.deepEqual((await graph(before)).misfits(), []);
  assert.deepEqual(await broken({ 'views.py': views.replace("'total':", "'sum':") }, before), ['not given total web.ts:3 views.py:11']);
  assert.deepEqual(await broken({ 'views.py': views.replace("order['note']", "order['text']") }, before), ['not given note web.ts:3 views.py:16']);
});

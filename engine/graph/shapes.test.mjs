// Where the fields of a request and an answer come from: one test for each source.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openGraph } from './index.mjs';

const graph = (files) => openGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
const port = (g, title, side) => g.ports().find((p) => p.title === title && p.side === side);
/** name, `!` always there, `?` may be missing, and its kind. */
const fields = (s) => (s ? Object.entries(s.fields).map(([n, f]) => `${n}${f.must === true ? '!' : f.must === false ? '?' : ''}${f.is ? `:${f.is}` : ''}`).sort() : null);
const EXPRESS = "import express from 'express';\nconst app = express();\n";
const URLS = "from django.urls import path\nfrom views import OrderView\nurlpatterns = [path('orders/', OrderView.as_view())]\n";

test('interfaces and object types: what is sent, what is asked for, what is expected back', async () => {
  const g = await graph({
    'types.ts': "export interface Base { id: string }\nexport interface Order extends Base { item: string; count?: number; tags: string[] }\nexport type Draft = Omit<Order, 'id'> & { note: string };\nexport type Patch = Partial<Order>;",
    'server.ts': `${EXPRESS}import type { Draft, Order } from './types';\napp.post('/orders', (req, res) => { const body: Draft = req.body; const made: Order = make(body); res.json(made); });\nfunction make(d: Draft): Order { return store(d); }`,
    'web.ts': "import axios from 'axios';\nimport type { Order, Draft, Patch } from './types';\nexport const add = (d: Draft) => axios.post<Order>('/orders', d);\nexport const change = (p: Patch) => axios.patch('/orders', p);",
  });
  assert.deepEqual(fields(port(g, 'POST /orders', 'takes').shape.sends), ['count?:number', 'item!:string', 'note!:string', 'tags!:list']);
  assert.deepEqual(fields(port(g, 'PATCH /orders', 'takes').shape.sends), ['count?:number', 'id?:string', 'item?:string', 'tags?:list']);
  assert.deepEqual(fields(port(g, 'POST /orders', 'takes').shape.expects), ['count?:number', 'id!:string', 'item!:string', 'tags!:list']);
  assert.deepEqual(fields(port(g, 'POST /orders', 'gives').shape.takes), ['count?:number', 'item!:string', 'note!:string', 'tags!:list']);
  assert.deepEqual(fields(port(g, 'POST /orders', 'gives').shape.answers), ['count?:number', 'id!:string', 'item!:string', 'tags!:list']);
});

test('a name that is worked out can be any name: in an object as it is written, and put in later', async () => {
  const server = { 'server.ts': `${EXPRESS}interface Order { month: number; day: number }\napp.post('/orders', (req, res) => { const o: Order = req.body; res.json(o.month + o.day); });` }, lacks = 'not sent day';
  const js = async (body) => { const g = await graph({ ...server, 'web.js': `export function send(k, v) {\n${body}\n}\n` }); const s = port(g, 'POST /orders', 'takes').shape.sends; return [fields(s), s.unknown.length > 0, g.misfits().map((m) => `${m.kind} ${m.field}`).join()]; };
  const web = (x) => js(`fetch('/orders', { method: 'POST', body: JSON.stringify(${x}) });`), late = (x) => js(`const b = { month: 1 };\n${x}\nfetch('/orders', { method: 'POST', body: JSON.stringify(b) });`), M = ['month!:number'];
  assert.deepEqual(await web('{ month: 1 }'), [M, false, lacks]);
  assert.deepEqual(await web('{ month: 1, [k]: v }'), [M, true, '']);
  assert.deepEqual(await web("{ month: 1, ['day']: 2 }"), [['day!:number', ...M], false, '']);
  assert.deepEqual(await late('b[k] = v;'), [M, true, '']);
  assert.deepEqual(await late('Object.assign(b, v);'), [M, true, '']);
  for (const x of ['Reflect.set(b, k, v);', 'Object.defineProperty(b, k, { value: v, enumerable: true });', 'b[k] += 1;', '({ x: b[k] } = v);']) assert.deepEqual(await late(x), [M, true, ''], x);
  for (const x of ['delete b.month;', 'delete b[k];']) assert.deepEqual(await late(x), [[], true, ''], x);   // from then on it is not known what is there
  assert.deepEqual(await late('Object.assign(b, { day: 2 });'), [['day?:number', ...M], false, '']);
  const py = async (body) => { const g = await graph({ ...server, 'web.py': `import requests\ndef send(k, v, d):\n${body.split('\n').map((l) => `    ${l}`).join('\n')}\n    requests.post('/orders', json=b)\n` }); const s = port(g, 'POST /orders', 'takes').shape.sends; return [fields(s), s.unknown.length > 0, g.misfits().map((m) => `${m.kind} ${m.field}`).join()]; };
  assert.deepEqual(await py("b = {'month': 1}"), [M, false, lacks]);
  for (const x of ["b = {'month': 1, k: v}", "b = {'month': 1, **d}", "b = {'month': 1}\nb[k] = v", "b = {'month': 1}\nb.update(d)", "b = {'month': 1}\nb.setdefault(k, v)", "b = {'month': 1}\nb |= d"]) assert.deepEqual(await py(x), [M, true, ''], x);
  for (const x of ["del b['month']", "b.pop('month')", 'b.clear()']) assert.deepEqual(await py(`b = {'month': 1}\n${x}`), [[], true, ''], x);
  assert.deepEqual(await py("b = {'month': 1}\nb.update(day=2)"), [['day?:number', ...M], false, '']);
});

test('a value taken out of an object may be what was put there under a name that is not known, or later', async () => {
  const js = async (how) => (await graph({ 'web.js': `export function send(k, v) {\n${how}\n  return fetch('/orders', how);\n}\n` })).ports().map((p) => p.title).sort();
  assert.deepEqual(await js("const how = { method: 'GET' };"), ['GET /orders']);
  assert.deepEqual(await js("const how = { [k]: v, method: 'GET' };"), ['GET /orders']);
  for (const x of ["const how = { method: 'GET', [k]: v };", "const how = { method: 'GET' };\nhow[k] = v;", "const how = { method: 'GET' };\nObject.assign(how, v);"]) assert.deepEqual(await js(x), ['ANY /orders', 'GET /orders'], x);
  assert.deepEqual(await js("const how = { method: 'GET' };\nhow.method = 'POST';"), ['GET /orders', 'POST /orders']);
  assert.deepEqual((await graph({ 'web.js': "export function send() {\n  const at = { url: '/orders' };\n  at.url += '/new';\n  return fetch(at.url);\n}\n" })).ports().map((p) => p.title).sort(), ['GET /orders', 'GET /orders/new']);
  const py = async (how) => (await graph({ 'web.py': `import requests\ndef send(k, v, d):\n${how.split('\n').map((l) => `    ${l}`).join('\n')}\n    requests.request(h['m'], '/orders')\n` })).ports().map((p) => p.title).sort();
  for (const x of ["h = {'m': 'GET'}", "h = {k: v, 'm': 'GET'}"]) assert.deepEqual(await py(x), ['GET /orders'], x);
  for (const x of ["h = {'m': 'GET', k: v}", "h = {'m': 'GET', **d}", "h = {'m': 'GET'}\nh[k] = v", "h = {'m': 'GET'}\nh.update(d)"]) assert.deepEqual(await py(x), ['ANY /orders', 'GET /orders'], x);
  assert.deepEqual(await py("h = {'m': 'GET'}\nh['m'] = 'POST'"), ['GET /orders', 'POST /orders']);
});

test('both ends of a field: where it is set and where it is read', async () => {
  const g = await graph({
    'made.js': "export const entry = (r) => ({\n  status: r.status,\n  timeline: r.log,\n});\nexport function late(x) { x.timeline = []; }\nexport function keep(x) {\n  x.timeline = (a) => a;\n}\n",
    'shown.js': "export function Row({ response }) {\n  const { timeline } = response;\n  return response.timeline.length + timeline.length;\n}\n",
    'made.py': "def entry(r):\n    return {'timeline': r.log}\n\ndef late(x):\n    return x.timeline\n\ndef by_key(x):\n    return x['timeline']\n",
  });
  const { set, read } = g.field('timeline', { path: 'shown.js', line: 3 }), at = (l) => l.map((x) => `${x.path}:${x.line}`);
  assert.deepEqual(at(set), ['made.js:3', 'made.js:5', 'made.js:7', 'made.py:2']);
  assert.deepEqual(at(read), ['made.py:5', 'made.py:8', 'shown.js:2', 'shown.js:3']);
  assert.ok([...set, ...read].every((x) => !x.sure), 'nobody says what the row is given');
});

test('ends of the same thing are told apart from ends of the same name', async () => {
  const g = await graph({
    'order.ts': "export class Order {\n  id = '';\n  name = '';\n}\n",
    'use.ts': "import { Order } from './order';\nexport function show(o: Order) {\n  return o.name;\n}\nexport function rename(o: Order, to: string) {\n  o.name = to;\n}\nexport function other(p: any) {\n  p.name = 1;\n  return p.name;\n}\nexport const make = () => {\n  const row = { name: 'x' };\n  return row.name;\n};\n",
  });
  const at = (l) => l.filter((x) => x.sure).map((x) => `${x.path}:${x.line}`), from = (line) => { const { set, read } = g.field('name', { path: 'use.ts', line }); return [at(set), at(read)]; };
  assert.deepEqual(from(3), [['use.ts:6'], ['use.ts:3']]);
  assert.deepEqual(from(14), [['use.ts:13'], ['use.ts:14']]);
  assert.equal(g.field('name').set.length, 3);
});

test('a TypedDict says what a function gives', async () => {
  const g = await graph({
    'urls.py': URLS,
    'views.py': "from typing import NotRequired, TypedDict\nfrom rest_framework.views import APIView\nfrom rest_framework.response import Response\nclass Order(TypedDict):\n    id: str\n    total: int\n    note: NotRequired[str]\ndef read(order) -> Order:\n    return order.values()\nclass OrderView(APIView):\n    def get(self, request):\n        return Response(read(find(request.GET)))\n",
  });
  const { answers } = port(g, 'GET /orders/', 'gives').shape;
  assert.deepEqual([fields(answers), answers.unknown], [['id!:string', 'note?:string', 'total!:number'], []]);
});

test('a REST framework serializer says what is taken; one that reads in its own way does not', async () => {
  const views = (own) => `from rest_framework import serializers\nfrom rest_framework.views import APIView\nfrom rest_framework.response import Response\nclass OrderSerializer(serializers.Serializer):\n    item = serializers.CharField()\n    count = serializers.IntegerField(required=False)\n    made = serializers.DateTimeField(read_only=True)\n${own}\nclass OrderView(APIView):\n    def post(self, request):\n        s = OrderSerializer(data=request.data)\n        s.is_valid()\n        return Response({'id': 1}, status=201)\n`;
  const plain = port(await graph({ 'urls.py': URLS, 'views.py': views('') }), 'POST /orders/', 'gives').shape;
  assert.deepEqual([fields(plain.takes), plain.takes.unknown, fields(plain.answers)], [['count?:number', 'item!:string'], [], ['id!:number']]);
  const own = port(await graph({ 'urls.py': URLS, 'views.py': views('    def to_internal_value(self, data):\n        return data\n') }), 'POST /orders/', 'gives').shape;
  assert.deepEqual([fields(own.takes), own.takes.unknown.map((u) => u.why)], [['count:number', 'item:string'], ['its own to_internal_value']]);
  const named = port(await graph({ 'urls.py': URLS, 'views.py': views('    def __init__(self, instance=None, data=None, **kwargs):\n        data = renamed(data)\n        super().__init__(instance=instance, data=data, **kwargs)\n') }), 'POST /orders/', 'gives').shape;
  assert.deepEqual(named.takes.unknown.map((u) => u.why), ['its own __init__']);
});

test('a struct a request is decoded into, through a function of the project, and one that is encoded', async () => {
  const g = await graph({
    'go.mod': 'module shop\n',
    'main.go': 'package main\nimport ("encoding/json"; "net/http")\ntype Order struct {\n\tItem string `json:"item"`\n\tCount int `json:"count,omitempty"`\n\tsecret string\n}\nfunc bind(r *http.Request, v any) error { return json.NewDecoder(r.Body).Decode(v) }\nfunc reply(w http.ResponseWriter, v any) { json.NewEncoder(w).Encode(v) }\nfunc create(w http.ResponseWriter, r *http.Request) {\n\tcmd := Order{}\n\tif err := bind(r, &cmd); err != nil { return }\n\treply(w, map[string]any{"id": 1, "item": cmd.Item})\n}\nfunc main() { http.HandleFunc("POST /orders", create) }\n',
  });
  const { takes, answers } = port(g, 'POST /orders', 'gives').shape;
  assert.deepEqual([fields(takes), takes.unknown], [['count:number', 'item:string'], []]);
  assert.deepEqual([fields(answers), answers.unknown], [['id!:number', 'item!'], []]);
});

test('a schema says what is taken: zod', async () => {
  const g = await graph({ 'server.ts': `${EXPRESS}import { z } from 'zod';\nconst base = z.object({ item: z.string().min(1), count: z.number().optional() });\nconst order = base.extend({ tags: z.array(z.string()) });\napp.post('/orders', (req, res) => { const got = order.safeParse(req.body); res.json({ ok: got.success }); });\napp.put('/orders', (req, res) => { base.partial().passthrough().parse(req.body); res.end(); });` });
  assert.deepEqual(fields(port(g, 'POST /orders', 'gives').shape.takes), ['count?:number', 'item!:string', 'tags!:list']);
  const put = port(g, 'PUT /orders', 'gives').shape.takes;
  assert.deepEqual([fields(put), put.unknown.map((u) => u.why)], [['count?:number', 'item?:string'], ['it lets other fields through']]);
});

test('a function that react-query calls gets what the call names, also later', async () => {
  const g = await graph({
    'query.ts': "export * from '@tanstack/react-query';",
    'api.ts': "import { useMutation, useQuery } from './query';\nconst load = async (context) => { const [url] = context.queryKey; return (await fetch(url)).json(); };\nexport const useLoad = (queryKey) => useQuery({ queryKey, queryFn: load });\nexport const useSave = () => useMutation({ mutationFn: ([url, body]) => fetch(url, { method: 'POST', body: JSON.stringify(body) }) });",
    'page.ts': "import { useLoad, useSave } from './api';\nexport function Page() {\n  useLoad(['/orders']);\n  const { mutate } = useSave();\n  mutate(['/orders', { item: 'a' }]);\n}",
  });
  assert.deepEqual(g.ports().map((p) => `${p.title} ${p.at.path}:${p.at.line}`).sort(), ['GET /orders page.ts:3', 'POST /orders page.ts:5']);
  assert.deepEqual(fields(port(g, 'POST /orders', 'takes').shape.sends), ['item!:string']);
});

test('a function that is only handed on gets the objects written for the type it asks for', async () => {
  const g = await graph({
    'queue.ts': "export interface Ask { url: string; method?: string }\nexport class Queue {\n  private kept: Record<string, Ask> = {};\n  constructor(private run: (a: Ask) => unknown) {}\n  add(id: string, a: Ask) { this.kept[id] = a; }\n  go() { for (const k of Object.keys(this.kept)) this.run(this.kept[k]); }\n}",
    'client.ts': "import { Ask, Queue } from './queue';\nclass Client {\n  private queue = new Queue(this.send);\n  private send(a: Ask) { return fetch(a.url, { method: a.method ?? 'GET' }); }\n  request(a: Ask) { this.queue.add('1', a); }\n  get(url: string) { return this.request({ url }); }\n}\nexport const client = new Client();\nexport const isOurs = (a: Ask) => a.url.startsWith('/');",
    'page.ts': "import { client, isOurs } from './client';\nexport const load = () => client.get('/orders');\nexport const ours = () => isOurs({ url: '/elsewhere' });",
  });
  assert.deepEqual(g.ports().map((p) => `${p.title} ${p.at.path}:${p.at.line}`), ['GET /orders page.ts:2']);
});

test('what is given back where it is certainly nothing has no fields', async () => {
  const web = "function body(options) {\n  if (!options) return options;\n  if (!options.data || typeof options.data === 'string') { return options.data; }\n  return JSON.stringify(options.data);\n}\nexport const send = () => ask({ url: '/orders', data: { item: 'a' } });\nconst ask = (options) => fetch(options.url, { method: 'POST', body: body(options) });";
  assert.deepEqual(fields(port(await graph({ 'web.ts': web }), 'POST /orders', 'takes').shape.sends), ['item!:string']);
  // the condition is of something else: it can be given back whole
  assert.deepEqual(fields(port(await graph({ 'web.ts': web.replace('(!options)', '(!other)') }), 'POST /orders', 'takes').shape.sends).length, 3);
});

test('a field that is read on some ways only need not be there', async () => {
  const g = await graph({ 'urls.py': URLS, 'views.py': "from rest_framework.views import APIView\nfrom rest_framework.response import Response\nclass OrderView(APIView):\n    def post(self, request):\n        item = request.data['item']\n        if 'note' in request.data and request.data['note']:\n            item = request.data['other']\n        request.data['made'] = 1\n        return Response({'id': item})\n" });
  assert.deepEqual(fields(port(g, 'POST /orders/', 'gives').shape.takes), ['item!', 'note', 'other']);
});

test('useMemo gives what its function gives', async () => {
  const g = await graph({ 'page.tsx': "import { useMemo } from 'react';\nexport function Page({ item }: { item: string }) {\n  const data = useMemo(() => { return { item, tags: ['a'] }; }, [item]);\n  return () => fetch('/orders', { method: 'POST', body: JSON.stringify({ ...data, note: 'b' }) });\n}" });
  assert.deepEqual(fields(port(g, 'POST /orders', 'takes').shape.sends), ['item!:string', 'note!:string', 'tags!:list']);
});

test('Go: what a handler gives back is an answer when it holds the text of something, or writes it', async () => {
  const respond = "package respond\nimport (\n\"bytes\"\n\"encoding/json\"\n\"net/http\"\n)\ntype Response interface { WriteTo(w http.ResponseWriter) }\ntype Normal struct { status int; body *bytes.Buffer; header http.Header }\nfunc (r *Normal) WriteTo(w http.ResponseWriter) { w.WriteHeader(r.status); w.Write(r.body.Bytes()) }\nfunc (r *Normal) Set(k, v string) *Normal { r.header.Set(k, v); return r }\ntype Stream struct { body any }\nfunc (s Stream) WriteTo(w http.ResponseWriter) { json.NewEncoder(w).Encode(s.body) }\nfunc Json(status int, body any) *Normal { return Respond(status, body).Set(\"a\", \"b\") }\nfunc Error(status int, message string) *Normal { data := make(map[string]any); data[\"message\"] = message; return Json(status, data) }\nfunc Respond(status int, body any) *Normal {\n\tvar b []byte\n\tswitch t := body.(type) {\n\tcase []byte:\n\t\tb = t\n\tdefault:\n\t\tvar err error\n\t\tif b, err = json.Marshal(body); err != nil { return Error(500, \"no\") }\n\t}\n\treturn &Normal{status: status, body: bytes.NewBuffer(b), header: make(http.Header)}\n}\n";
  const main = "package main\nimport (\n\"encoding/json\"\n\"net/http\"\n\"os\"\n\"shop/respond\"\n\"shop/store\"\n)\ntype Shop struct { orders store.Store }\nfunc wrap(h func(r *http.Request) respond.Response) http.HandlerFunc { return func(w http.ResponseWriter, r *http.Request) { h(r).WriteTo(w) } }\nfunc (s *Shop) one(r *http.Request) respond.Response {\n\tb, _ := json.Marshal(map[string]any{\"secret\": 1})\n\tos.WriteFile(\"log\", b, 0o600)\n\torder, err := s.orders.Find(1)\n\tif err != nil { return respond.Error(404, \"none\") }\n\treturn respond.Json(200, order)\n}\nfunc (s *Shop) all(r *http.Request) respond.Response { out := make([]*store.Order, 0); return respond.Stream{body: out} }\nfunc main() {\n\ts := &Shop{}\n\thttp.HandleFunc(\"GET /order\", wrap(s.one))\n\thttp.HandleFunc(\"GET /orders\", wrap(s.all))\n}\n";
  const g = await graph({ 'go.mod': 'module shop\n', 'respond/respond.go': respond, 'main.go': main, 'store/store.go': "package store\nimport \"time\"\ntype When struct { at time.Time }\nfunc (w When) MarshalJSON() ([]byte, error) { return nil, nil }\ntype Order struct {\n\tId int `json:\"id\"`\n\tNote string `json:\"note,omitempty\"`\n\tMade When `json:\"made\"`\n}\ntype Store interface { Find(id int) (*Order, error) }\n" });
  assert.deepEqual(fields(port(g, 'GET /order', 'gives').shape.answers), ['id?:number', 'made?', 'message?:string', 'note?:string']);
  assert.deepEqual(port(g, 'GET /order', 'gives').shape.answers.unknown, []);
  const all = port(g, 'GET /orders', 'gives').shape.answers;
  assert.deepEqual([fields(all), all.list], [['id!:number', 'made!', 'note?:string'], true]);
});

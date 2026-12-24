// Where an answer goes, and what is taken out of it on the way: one test for each way it can go.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openGraph } from './index.mjs';

/** The fields read as `field file:line`, and behind a stroke where all of the answer goes on unseen. */
async function read(files, title = 'GET /orders') {
  const g = await openGraph(Object.entries(files).map(([path, text]) => ({ path, text }))), s = g.ports().find((p) => p.title === title && p.side === 'takes').shape.expects;
  return [...s.read.map((x) => `${x.field} ${x.path}:${x.line}`).sort(), ...(s.on || []).filter((x) => !x.field).map((x) => `| ${x.why} ${x.path}:${x.line}`)];
}
const REACT = "import { useEffect, useState } from 'react';\n";

test('what a promise is told by a function that is called back is what the promise gives', async () => {
  const client = `export class Client {
  wrap(id: string, done?: (...args: any[]) => void) { return (...args: any[]) => { if (id) return done?.apply(this, args); }; }
  ask(path: string, options: any = {}) {
    const good = (meta: any, body: any) => { if (options.done) { this.wrap(path, options.done)(body, meta.status); } };
    fetch('/api' + path).then(async (response) => { let body; const text = await response.text(); try { body = JSON.parse(text); } catch {} good({ status: response.status }, body); });
  }
  get(path: string, { all, ...options }: any = {}): Promise<any> {
    return new Promise((resolve) => this.ask(path, { ...options, done: (body, status) => { if (all) { resolve([body, status]); } else { resolve(body); } } }));
  }
}`;
  assert.deepEqual(await read({ 'client.ts': client, 'page.ts': "import { Client } from './client';\nconst client = new Client();\nexport async function page() {\n  const answer = await client.get('/orders');\n  return answer.total + answer.note?.text;\n}" }, 'GET /api/orders'), ['note page.ts:5', 'note.text page.ts:5', 'total page.ts:5']);
  assert.deepEqual(await read({ 'client.ts': client, 'page.ts': "import { Client } from './client';\nconst client = new Client();\nexport async function page() {\n  const [{ total }, status] = await client.get('/orders', { all: true });\n  return total + status;\n}" }, 'GET /api/orders'), ['total page.ts:4']);
});

test('a function that is given nothing of a type and gives one back has it from the answer', async () => {
  const client = "import { Observable } from 'rxjs';\nimport { queue } from 'elsewhere';\ninterface Got<T> { body: T; status: number }\nexport class Client {\n  stream<T>(url: string): Observable<Got<T>> { return queue(fetch(url)); }\n  get<T>(url: string) { return this.stream<T>(url); }\n}\n";
  assert.deepEqual(await read({ 'client.ts': client, 'page.ts': "import { Client } from './client';\nimport { lastValueFrom, map } from 'rxjs';\nexport const page = () => lastValueFrom(new Client().get('/orders').pipe(map((got) => got.body))).then((order) => order.total);\nexport const seen = () => new Client().get('/orders').subscribe({ next: (got) => { show(got.body.note, got.status); } });" }), ['total page.ts:3']);
  assert.deepEqual(await read({ 'client.ts': client, 'page.ts': "import { Client } from './client';\nexport const seen = () => new Client().get('/orders').subscribe({ next: (got) => { show(got.body.note, got.status); } });" }), ['note page.ts:2']);
});

test('the state of a component, and the parts it is made of', async () => {
  assert.deepEqual(await read({
    'page.tsx': `${REACT}import { Row } from './row';\nexport function Page() {\n  const [order, setOrder] = useState<any>();\n  useEffect(() => { fetch('/orders').then((r) => r.json()).then((o) => setOrder(o)); }, []);\n  if (!order) return null;\n  return <Row title={order.title} lines={order.lines} />;\n}`,
    'row.tsx': 'export function Row({ title, lines }: any) {\n  return <p title={title}>{lines.map((l) => <b key={l.id}>{l.text}</b>)}</p>;\n}',
  }), ['lines page.tsx:7', 'lines.id row.tsx:2', 'lines.text row.tsx:2', 'title page.tsx:7']);
  assert.deepEqual(await read({ 'page.tsx': "import { Component } from 'react';\nexport class Page extends Component<any, any> {\n  state = { order: null };\n  load = async () => { const order = await (await fetch('/orders')).json(); this.setState({ order }); };\n  render() { const { order } = this.state; return <p>{order.total}</p>; }\n}" }), ['total page.tsx:5']);
});

test('what a library asks for gives its answer where the library says', async () => {
  assert.deepEqual(await read({
    'query.ts': "import { useQuery } from '@tanstack/react-query';\nconst load = async ({ queryKey: [url] }: any) => (await fetch(url)).json();\nexport function useAsk(url: string) { const { data, ...rest } = useQuery({ queryKey: [url], queryFn: load }); return { order: data, ...rest }; }",
    'page.tsx': "import { useAsk } from './query';\nexport function Page() {\n  const { order, isLoading } = useAsk('/orders');\n  return isLoading ? null : <p>{order.total}</p>;\n}",
  }), ['total page.tsx:4']);
  assert.deepEqual(await read({ 'page.tsx': "import { useMutation } from '@tanstack/react-query';\nexport function Page() {\n  const { mutate } = useMutation({ mutationFn: async (o) => (await fetch('/orders', { method: 'POST', body: o })).json(), onSuccess: (made) => { location.href = made.url; } });\n  return <b onClick={() => mutate('a')} />;\n}" }, 'POST /orders'), ['url page.tsx:3']);
});

test('one of a list, all of a list, and a list of answers', async () => {
  assert.deepEqual(await read({ 'page.ts': "export async function page(ids: string[]) {\n  const all = await (await fetch('/orders')).json();\n  const one = all.filter((o) => o.open).find((o) => o.id === ids[0]);\n  for (const o of all) count(o.size);\n  return all.reduce((sum, o) => sum + o.total, 0) + one?.name;\n}" }), ['id page.ts:3', 'name page.ts:5', 'open page.ts:3', 'size page.ts:4', 'total page.ts:5']);
  assert.deepEqual(await read({ 'page.ts': "export async function page(ids: string[]) {\n  const all = await Promise.all(ids.map(async () => (await fetch('/orders')).json()));\n  return ids.map((id, i) => [id, all[i].total]);\n}" }), ['total page.ts:3']);
});

test('given back to whoever calls, inside something else', async () => {
  assert.deepEqual(await read({ 'ask.ts': "export async function ask() {\n  const response = await fetch('/orders');\n  const order = (await response.json()) as any;\n  return { response, order };\n}", 'page.ts': "import { ask } from './ask';\nexport async function page() {\n  const { order, response } = await ask();\n  return response.ok && order.total;\n}" }), ['total page.ts:4']);
});

test('where it goes on unseen, nobody says that a field is not read', async () => {
  assert.deepEqual(await read({ 'page.ts': "import { keep } from 'elsewhere';\nexport async function page() {\n  const order = await (await fetch('/orders')).json();\n  keep({ ...order, seen: true });\n  return order.total;\n}" }), ['total page.ts:5', '| keep gets it page.ts:4']);
  assert.deepEqual(await read({ 'page.ts': "export const page = async () => (await fetch('/orders')).json();" }), ['| page gives it back page.ts:1']);
  // what is only looked at goes nowhere
  assert.deepEqual(await read({ 'page.tsx': "export async function page() {\n  const order = await (await fetch('/orders')).json();\n  if (!order || Array.isArray(order)) return null;\n  return <p title=\"a\">{order.note ? <b>{order.note}</b> : null}</p>;\n}" }), ['note page.tsx:4']);
});

test('put into a list, told by a name that is worked out, set by a part of the page', async () => {
  assert.deepEqual(await read({ 'page.ts': "export async function page(ids: string[]) {\n  const all: any[] = [], by: any = {};\n  for (const id of ids) { const o = await (await fetch('/orders')).json(); all.push(o); by[o.id] = o; }\n  return all.map((o) => o.total) + by.x.name;\n}" }), ['id page.ts:3', 'name page.ts:4', 'total page.ts:4']);
  assert.deepEqual(await read({ 'page.ts': "const tell = (options: any, name: string, ...args: any[]) => options[name]?.(...args);\nfunction ask(options: any) { fetch('/orders').then((r) => r.json()).then((o) => tell(options, 'done', o)); }\nask({ done: (o) => o.tags.length, not: (o) => o.never });" }), ['tags page.ts:3']);
  assert.deepEqual(await read({ 'page.tsx': `${REACT}function Page() { const [seen, setSeen] = useState<any>({}); return <Ask seen={seen} setSeen={setSeen} />; }\nfunction Ask({ seen, setSeen }: any) {\n  useEffect(() => { fetch('/orders').then((r) => r.json()).then((order) => { setSeen({ order }); }); }, []);\n  return <p>{seen.order.total}</p>;\n}` }), ['total page.tsx:5']);
});

test('what a page puts into an answer itself nobody has to give it', async () => {
  assert.deepEqual(await read({ 'page.ts': "export async function page() {\n  const order = await (await fetch('/orders')).json();\n  order.seen = true;\n  return order.seen && order['total'] && 'note' in order;\n}" }), ['note page.ts:4', 'total page.ts:4']);
});

test('what is made of itself has no end, and is followed once round', async () => {
  assert.deepEqual(await read({ 'page.ts': "async function load(id: any): Promise<any> { const own = await (await fetch('/orders')).json(); return { own, more: id ? [await load(own.next)] : [] }; }\nexport async function page() {\n  const all = await load(1);\n  return all.own.total + all.more[0].own.name;\n}" }), ['name page.ts:4', 'next page.ts:1', 'total page.ts:4']);
});

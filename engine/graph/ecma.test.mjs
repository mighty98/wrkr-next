// TypeScript and JavaScript: the call reaches the right function, across files, projects and styles.
import assert from 'node:assert/strict';
import test from 'node:test';
import { codeGraph } from './index.mjs';

async function graph(files) {
  const g = await codeGraph(Object.entries(files).map(([path, text]) => ({ path, text: typeof text === 'string' ? text : JSON.stringify(text) })));
  assert.deepEqual(g.failed, []);
  const at = (p) => `${p.path}#${p.name}`;
  return { callees: (from) => [...new Set(g.refs.filter((r) => at(r.from) === from).map((r) => at(r.to) + (r.via ? ` (${r.via})` : '')))].sort(), unseen: g.unseen.map((u) => `${at(u.from)} ${u.name}`) };
}

test('an injected service, this, an interface and its implementations', async () => {
  const g = await graph({
    'src/repo.ts': `
export interface Repo<T> { find(id: string): Promise<T | null>; all(): Promise<T[]> }
export class Order { total() { return 1 } }
export class OrderRepo implements Repo<Order> {
  async find(id: string) { return this.row(id) }
  async all() { return [] }
  private row(id: string): Order { return new Order() }
}`,
    'src/orders.service.ts': `
import { Order, type Repo } from './repo'
@Injectable()
export class OrdersService {
  constructor(private readonly repo: Repo<Order>, readonly clock: Clock) {}
  async show(id: string) { const o = await this.repo.find(id); return o?.total() }
  async sum() { return (await this.repo.all()).map((o) => o.total()).reduce((a, b) => a + b, 0) }
}
class Clock { now() {} }`,
    'src/orders.controller.ts': `
import { OrdersService } from './orders.service'
export class OrdersController {
  constructor(private orders: OrdersService) {}
  get(id: string) { this.orders.clock.now(); return this.orders.show(id) }
}`,
  });
  assert.deepEqual(g.callees('src/orders.service.ts#OrdersService.show'), ['src/repo.ts#Order.total', 'src/repo.ts#OrderRepo.find (override)', 'src/repo.ts#Repo.find']);
  assert.deepEqual(g.callees('src/orders.service.ts#OrdersService.sum'), ['src/repo.ts#Order.total', 'src/repo.ts#OrderRepo.all (override)', 'src/repo.ts#Repo.all']);
  assert.deepEqual(g.callees('src/repo.ts#OrderRepo.find'), ['src/repo.ts#OrderRepo.row']);
  assert.deepEqual(g.callees('src/orders.controller.ts#OrdersController.get'), ['src/orders.service.ts#Clock.now', 'src/orders.service.ts#OrdersService.show']);
});

test('path shortcuts, workspace packages, barrels and renamed exports', async () => {
  const g = await graph({
    'tsconfig.json': '{ // shortcuts\n "compilerOptions": { "paths": { "@/*": ["./web/*"] /* the app */, }, }, }',
    'packages/lib/package.json': { name: '@acme/lib', main: 'dist/index.js' },
    'packages/lib/src/index.ts': "export * from './money'\nexport { slug as toSlug } from './text'\nexport * as dates from './dates'",
    'packages/lib/src/money.ts': 'export function price(n: number) { return n }',
    'packages/lib/src/text.ts': 'export const slug = (s: string) => s',
    'packages/lib/src/dates.ts': 'export function today() {}',
    'web/cart.tsx': "import { price, toSlug, dates } from '@acme/lib'\nimport Button from '@/button'\nexport function Cart() { price(1); toSlug('a'); dates.today(); return <Button onClick={() => price(2)} /> }",
    'web/button.tsx': 'const Button = (p) => <b />\nexport default Button',
  });
  assert.deepEqual(g.callees('web/cart.tsx#Cart'), ['packages/lib/src/dates.ts#today', 'packages/lib/src/money.ts#price', 'packages/lib/src/text.ts#slug', 'web/button.tsx#Button']);
  assert.deepEqual(g.callees('web/button.tsx#'), [], 'handing a component on is not using it');
});

test('CommonJS, object methods, spread and prototypes', async () => {
  const g = await graph({
    'lib/store.js': `
function open() { return api }
const base = { close() { return this.flush() }, flush() {} }
const api = { ...base, read: (k) => k, write(k) { this.read(k) } }
module.exports = { open, api }
exports.helper = function () {}`,
    'lib/queue.js': 'function Queue() {}\nQueue.prototype.push = function (x) { return this.size() }\nQueue.prototype.size = function () {}\nmodule.exports = Queue',
    'main.js': `
const { open } = require('./lib/store')
const Queue = require('./lib/queue')
function run() { const s = open(); s.write(1); s.close(); new Queue().push(2) }`,
  });
  assert.deepEqual(g.callees('main.js#run'), ['lib/queue.js#Queue', 'lib/queue.js#Queue.push', 'lib/store.js#api.write', 'lib/store.js#base.close', 'lib/store.js#open']);
  assert.deepEqual(g.callees('lib/store.js#api.write'), ['lib/store.js#api.read']);
  assert.deepEqual(g.callees('lib/store.js#base.close'), ['lib/store.js#base.flush']);
  assert.deepEqual(g.callees('lib/queue.js#Queue.push'), ['lib/queue.js#Queue.size']);
});

test('a type that names a function depends on it; an unknown receiver is unseen', async () => {
  const g = await graph({ 'route.tsx': `
export async function loader() { return { user: null } }
export default function Page() { const { user } = useLoaderData<typeof loader>(); return user }
export function any(thing) { return thing.loader() }` });
  assert.deepEqual(g.callees('route.tsx#Page'), ['route.tsx#loader']);
  assert.deepEqual(g.callees('route.tsx#any'), []);
  assert.deepEqual(g.unseen, ['route.tsx#any loader']);
});

test('a variable declared in one block and set in another, and markup the grammar stumbles on', async () => {
  const g = await graph({
    'svc.ts': 'export class Svc { run() {} }',
    'svc.spec.ts': `
import { Svc } from './svc'
describe('svc', () => {
  let svc: Svc
  beforeAll(async () => { svc = ref.get(Svc); svc.run() })
  function again() { svc.run() }
})`,
    'card.tsx': 'export const Card = () => (<div className="p-2 [&_a]:underline"><a href="?a=1&b=2">x</a></div>)\nexport const Deck = () => <Card />',
  });
  assert.deepEqual(g.callees('svc.spec.ts#<function>.again'), ['svc.ts#Svc.run']);
  assert.ok(g.callees('svc.spec.ts#').includes('svc.ts#Svc.run'));
  assert.deepEqual(g.callees('card.tsx#Deck'), ['card.tsx#Card']);
});

test('a call through a type reaches the objects written with that type', async () => {
  const g = await graph({
    'video.ts': 'export type Video = { create(room: string): Promise<string>; name: string }',
    'zoom.ts': "import type { Video } from './video'\nexport const zoom = (): Video => { return { create: async (room) => link(room), name: 'zoom' } }\nfunction link(r) { return r }",
    'meet.ts': "import type { Video } from './video'\nconst meet: Video = { name: 'meet', async create(room) { return room } }\nexport default meet",
    'client.ts': "import type { Video } from './video'\nexport function book(v: Video) { return v.create('a') }",
  });
  assert.deepEqual(g.callees('client.ts#book'), ['meet.ts#meet.create (override)', 'video.ts#Video.create', 'zoom.ts#zoom.create (override)']);
});

test('where a class and a type are used', async () => {
  const files = {
    'a.ts': 'export class Mailer { send() {} }\nexport interface User { id: string }\n',
    'b.ts': "import { Mailer as M, type User } from './a';\nfunction go(u: User): User[] { const m = new M(); m.send(); return [u]; }\n",
    'c.ts': 'class Mailer {}\nfunction other() { return new Mailer(); }\n',
  };
  const { uses, defs } = await codeGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
  const of = (path, name) => uses.filter((u) => u.to.path === path && u.to.name === name).map((u) => `${u.from.path}#${u.from.name}`);
  assert.deepEqual([...new Set(of('a.ts', 'Mailer'))], ['b.ts#go']);
  assert.deepEqual([...new Set(of('a.ts', 'User'))], ['b.ts#go']);
  assert.deepEqual([...new Set(of('c.ts', 'Mailer'))], ['c.ts#other']);
  assert.ok(defs.some((d) => d.path === 'a.ts' && d.name === 'User' && d.kind === 'type'));
});

test('enums, type aliases and constants have users too, through imports and re-exports', async () => {
  const files = {
    'a.ts': "export enum Code { Bad = 'bad', Good = 'good' }\nexport type Id = string | number;\nexport const LIMIT = 10;\nconst hidden = 1;\n",
    'index.ts': "export * from './a';\nexport { LIMIT as MAX } from './a';\n",
    'b.ts': "import { Code, type Id, MAX } from './index';\nimport * as all from './a';\nfunction go(id: Id) { if (id === Code.Bad) return MAX; return all.LIMIT; }\n",
    'c.ts': 'const LIMIT = 3;\nfunction own() { return LIMIT; }\nfunction inner() { const LIMIT = 4; return LIMIT; }\n',
  };
  const { uses } = await codeGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
  const of = (path, name) => [...new Set(uses.filter((u) => u.to.path === path && u.to.name === name && u.from.name).map((u) => `${u.from.path}#${u.from.name}:${u.line}`))].sort();
  assert.deepEqual(of('a.ts', 'Code'), ['b.ts#go:3']);
  assert.deepEqual(of('a.ts', 'Id'), ['b.ts#go:3']);
  assert.deepEqual(of('a.ts', 'LIMIT'), ['b.ts#go:3']);
  assert.deepEqual(of('c.ts', 'LIMIT'), ['c.ts#own:2']);
});

test('a wrapper from outside around a function given by name, and the actions of a slice', async () => {
  const g = await graph({
    'src/watch.js': "import React from 'react';\nimport { debounce } from 'lodash';\nconst Watch = () => null;\nconst save = () => {};\nexport const later = debounce(save, 100);\nexport default React.memo(Watch);\n",
    'src/logs.js': "import { createSlice } from '@reduxjs/toolkit';\nconst logs = createSlice({ name: 'logs', reducers: { addLog: (state, action) => { state.n++; }, clear(state) {} } });\nexport const { addLog, clear } = logs.actions;\n",
    'src/app.js': "import Watch, { later } from './watch';\nimport { addLog, clear as wipe } from './logs';\nexport function App({ dispatch }) { later(); dispatch(addLog({})); dispatch(wipe()); return <Watch />; }\nexport function timer(run) { const id = setTimeout(run, 5); return id; }\n",
  });
  assert.deepEqual(g.callees('src/app.js#App'), ['src/logs.js#logs.reducers.addLog', 'src/logs.js#logs.reducers.clear', 'src/watch.js#Watch', 'src/watch.js#save']);
  assert.deepEqual(g.callees('src/app.js#timer'), []);
});

test('path shortcuts taken over from another settings file', async () => {
  const g = await graph({
    'tsconfig.json': { extends: './config/base.json' }, 'config/tsconfig.base.json': { compilerOptions: { paths: { 'app/*': ['../src/*'] } } }, 'config/tsconfig.json': {},
    'web/tsconfig.json': { extends: '../config/tsconfig.base' }, 'src/api.ts': 'export function load() {}', 'web/page.ts': "import { load } from 'app/api';\nexport const show = () => load();",
  });
  assert.deepEqual(g.callees('web/page.ts#show'), ['src/api.ts#load']);
});

test('a call awaited with a type argument, and text added to a name', async () => {
  const g = await graph({ 'a.ts': 'export async function get<T>(u: string): Promise<T> { return null as any; }\nexport async function run() { let u = "/a"; u += "/b"; const { data } = await get<{ data: string }>(u); return data; }' });
  assert.deepEqual(g.callees('a.ts#run'), ['a.ts#get']);
});

// Is a method the language's own? Yes and no only where that is proven; everything else is not known.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openGraph } from './index.mjs';

/** What is said of each call of a file: `name line` -> true, false or null. */
const said = async (text, path = 'a.ts', more = []) => {
  const g = await openGraph([{ path, text }, ...more]);
  g.http.gives();
  const { trace } = g.http, out = {};
  for (const s of g.resolver.sitesOf(path)) for (const e of s.x.refs || []) if (e.call && e.k === 'attr') out[`${e.n} ${e.line}`] = trace.native.owns(e.o, e.n, trace.frame(s.env()));
  return out;
};

test('what is made here, what a type says, and what comes out of a chain', async () => {
  assert.deepEqual(await said(`const all = [1, 2];
all.push(3);
const by = new Map(), day = new Date();
by.set('a', 1);
day.toISOString();
export function f(l: string[], m: Map<string, string[]>, x) {
  l.filter((t) => t).map((t) => t);
  m.get('a');
  x.set(1);
}
`), { 'push 2': true, 'set 4': true, 'toISOString 5': true, 'map 7': true, 'filter 7': true, 'get 8': true, 'set 9': null });
});

test('what extends a thing of the language is one; its own method is its own', async () => {
  assert.deepEqual(await said(`class Orders extends Map {}
class Lines extends Array<string> { add(x) { this.push(x); } }
class Own extends Map { set(k, v) { return super.set(k, v); } }
interface Store extends Map<string, number> { note: string }
const o = new Orders(), l = new Lines(), w = new Own();
o.set('a', 1);
l.push('b');
w.set('a', 1);
w.get('a');
export function g(s: Store) {
  s.set('a', 1);
}
`), { 'push 2': true, 'set 3': null, 'set 6': true, 'push 7': true, 'set 8': false, 'get 9': true, 'set 11': true });
});

test('a parent nobody knows, a class of the project alone, and a name that only sounds like the language', async () => {
  assert.deepEqual(await said(`import { Base, Map } from 'shop-kit';
class A extends Base {}
class B { set(k) { return k; } }
class C extends Map {}
new A().set(1);
new B().set(1);
new B().push(1);
new C().set(1);
`), { 'set 5': null, 'set 6': false, 'push 7': false, 'set 8': null });
});

test('forms and JSON', async () => {
  assert.deepEqual(await said(`export async function h(request: Request) {
  const form = new FormData();
  form.get('photo').slice(0, 1);
  JSON.parse('[]').map((x) => x);
  JSON.parse('[]', (k, v) => v).map((x) => x);
}
`), { 'slice 3': null, 'get 3': true, 'map 4': true, 'parse 4': true, 'map 5': null, 'parse 5': true });
});

test('a value of several kinds: a method is the language\'s when each of them has it, and what comes out is known when each says it', async () => {
  // a list of a thing of a library, or a Set: what is in it is not the language's own
  assert.deepEqual(await said("import { make } from 'kit';\nfunction f(p) {\n  p.forEach((x) => x.set(1));\n  p.push(1);\n  p.trim();\n}\nf([make()]);\nf(new Set());\n"), { 'forEach 3': true, 'set 3': null, 'push 4': null, 'trim 5': false });
  // the list is known, what the function makes of its things is not; what is only chosen from JSON still is JSON
  assert.deepEqual(await said("import { make } from 'kit';\nconst l = JSON.parse(text);\nl.map((x) => make(x)).filter(Boolean);\nl.map((x) => make(x))[0].set(1);\nl.filter(Boolean)[0].trim();\nl.reduce((all, x) => all.set(x), make());\n"),
    { 'parse 2': true, 'map 3': true, 'filter 3': true, 'map 4': true, 'set 4': null, 'filter 5': true, 'trim 5': true, 'reduce 6': true, 'set 6': null });
  // a class of the project that extends a Map, handed to a function
  assert.deepEqual(await said("class Own extends Map { set(k, v) { return super.set(k, v); } }\nfunction f(p) {\n  p.set(1, 2);\n  p.get(1);\n}\nf(new Own());\n"), { 'set 1': null, 'set 3': false, 'get 4': true });
  assert.deepEqual(await said("class Own extends Map { set(k, v) { return super.set(k, v); } }\nfunction f(p) {\n  p.set(1, 2);\n  p.get(1);\n}\nf(new Own());\nf(new Map());\n"), { 'set 1': null, 'set 3': null, 'get 4': true });
});

test('a promise that is waited for is what it gives, where that is seen', async () => {
  assert.deepEqual(await said("async function f(p: Promise<string[]>) {\n  const rows = await new Promise((ok) => ok([1]));\n  rows.map((x) => x);\n  (await p).map((x) => x);\n  (await fetch('/a')).trim();\n}\n"), { 'map 3': null, 'map 4': true, 'trim 5': null });
});

test('what the program puts into something that came as JSON is what it is', async () => {
  const own = "class Own { get(k) { return k; } map(f) { return 1; } }\n";
  assert.deepEqual(await said(`${own}const s = JSON.parse(text);
s.items = new Own();
s.items.get(1);
s.items.map((x) => x);
s.lines.map((x) => x);
s.lines[0].trim();
`), { 'parse 2': true, 'get 4': null, 'map 5': null, 'map 6': true, 'trim 7': true });
  assert.deepEqual(await said(`${own}function f(c) {
  c.cart ??= new Own();
  c.cart.map(1);
  c.list.map(1);
}
f(JSON.parse(text));
`), { 'map 4': null, 'map 5': true, 'parse 7': true });
  assert.deepEqual(await said(`${own}const list = JSON.parse(text);
list.push(new Own());
list.forEach((x) => x.map(1));
list[0].map(1);
list.filter(Boolean)[0].map(1);
for (const x of list) x.map(1);
`), { 'parse 2': true, 'push 3': true, 'forEach 4': true, 'map 4': null, 'map 5': null, 'map 6': null, 'filter 6': true, 'map 7': null });
  // deeper, by a name that is worked out, and all at once
  assert.deepEqual(await said(`${own}const a = JSON.parse(text), b = JSON.parse(text), c = JSON.parse(text);
a.cart.lines = new Own();
a.cart.lines.map(1);
a.cart.map(1);
b[key] = new Own();
b.any.map(1);
Object.assign(c, other);
c.any.map(1);
`), { 'parse 2': true, 'map 4': null, 'map 5': true, 'map 7': null, 'assign 8': true, 'map 9': null });
  // what is put there is the language's own itself, or leads on and on
  assert.deepEqual(await said("const s = JSON.parse(text);\ns.list = [];\ns.list.map(1);\ns.next = s.next.next;\ns.next.map(1);\n"), { 'parse 1': true, 'map 3': true, 'map 5': null });
});

test('what a function hands to itself: the question is recognised, whatever way it takes', async () => {
  /** What is said, and how much was looked at for it. */
  const asked = async (text) => { const g = await openGraph([{ path: 'a.ts', text }]); g.http.gives(); const { trace } = g.http, { of } = trace; let n = 0; trace.of = function (...a) { n++; return of.apply(this, a); }; const s = g.resolver.sitesOf('a.ts').flatMap((s) => (s.x.refs || []).filter((e) => e.call && e.k === 'attr').map((e) => trace.native.owns(e.o, e.n, trace.frame(s.env())))); return [s, n < 200]; };
  assert.deepEqual(await asked('function again(l) { l.push(1); again(l); }\nagain([]);\n'), [[true], true]);
  // one step further each time round: there is no end to that, so it is not known
  assert.deepEqual(await asked('function walk(node) { node.items.push(1); walk(node.next); }\nwalk({ items: [], next: null });\n'), [[null], true]);
  assert.deepEqual(await asked('function a(x) { x.list.push(1); b(x.left); }\nfunction b(y) { y.list.push(1); a(y.right); }\na(root);\n'), [[null, null], true]);
});

test('who asks first does not matter', async () => {
  const text = 'function a(l) { l.push(1); b(l); }\nfunction b(l) { l.push(1); a(l); }\na([]);\nb([]);\n';
  const g = await openGraph([{ path: 'a.ts', text }]);
  g.http.gives();
  const { trace } = g.http, all = g.resolver.sitesOf('a.ts').flatMap((s) => (s.x.refs || []).filter((e) => e.call && e.k === 'attr').map((e) => [e, trace.frame(s.env())]));
  for (const l of [all, [...all].reverse()]) { trace.native.kept.clear(); assert.deepEqual(l.map(([e, at]) => trace.native.owns(e.o, e.n, at)), [true, true]); }
});

test('a list handed on through two thousand functions is still a list', async () => {
  const many = 2000, text = 'f0([]);\n' + Array.from({ length: many }, (_, i) => `function f${i}(l) { ${i === many - 1 ? 'l.push(1)' : `f${i + 1}(l)`}; }`).join('\n');
  assert.deepEqual(Object.values(await said(text)), [true]);
});

test('a way that goes through the same name again and again is not known, and everything else still is', async () => {
  assert.deepEqual(await said('function walk(node) {\n  node.list.push(1);\n  walk(node.next);\n}\nwalk({ list: [], next: null });\nfunction one(p) {\n  p.list.push(1);\n}\none({ list: [] });\n'), { 'push 2': null, 'push 7': true });
});

test('functions that hand one list to each other in many ways: each is asked a few times, and all have the answer', async () => {
  /** `many` functions, each handing what it gets to `calls` others; the first is called with what `first` says. */
  const circle = async (many, calls, first) => {
    const text = Array.from({ length: many }, (_, i) => `function f${i}(l) { l.push(${i}); ${Array.from({ length: calls }, (_, j) => `f${(i + j * j + 1) % many}(l);`).join(' ')} }\n`).join('') + first;
    const g = await openGraph([{ path: 'a.ts', text }]);
    g.http.gives();
    const { trace } = g.http, { native } = trace, { look } = native;
    let n = 0;
    native.look = function (...a) { n++; return look.apply(this, a); };
    const all = g.resolver.sitesOf('a.ts').flatMap((s) => (s.x.refs || []).filter((e) => e.call && e.n === 'push').map((e) => native.owns(e.o, e.n, trace.frame(s.env()))));
    return [new Set(all), all.length, n];
  };
  for (const [many, calls] of [[8, 7], [20, 3], [25, 3], [60, 5]]) {
    const [said, all, looked] = await circle(many, calls, 'f0([]);\n');
    assert.deepEqual([[...said], all], [[true], many]);
    // what is written there is looked at in a first round, in one that hands it on to all, and in one that finds nothing more
    assert.ok(looked <= 4 * many * (calls + 2), `${many} functions, ${calls} calls each: looked ${looked} times`);
  }
  // one of them gets something else: then it is known of none
  assert.deepEqual([...(await circle(20, 3, "import { make } from 'kit';\nf0([]);\nf7(make());\n"))[0]], [null]);
  // nobody hands anything in
  assert.deepEqual([...(await circle(8, 3, ''))[0]], [null]);
});

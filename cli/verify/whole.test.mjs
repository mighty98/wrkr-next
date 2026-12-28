// A whole function of the old and of the new code, run by itself in a window that has nothing of the app in it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { openGraph } from '../../engine/graph/index.mjs';
import { openReaches } from '../../engine/graph/reaches/index.mjs';
import { found } from './goals.js';
import { Play } from './whole.js';
import { Empty } from './trial.js';

// (a window without the app: here one of node's)
const empty = Object.assign(new Empty(null), { run: async (fn, arg, ms) => JSON.parse(JSON.stringify(await vm.runInNewContext(`(${fn})(${JSON.stringify(arg)})`, { performance, setTimeout }, { timeout: ms }))) });
/** What comes of two versions, each around the same: 'same', 'another', 'not known: why', or null when there is no function to run. met: what the page had, by how it is read. */
const of = async (around, was, now, met = {}, path = 'a.tsx') => {
  const [a, b] = [was, now].map(around), at = a.split('\n').findIndex((l, i) => l !== b.split('\n')[i]) + 1;
  const x = (await openReaches(await openGraph([{ path, text: a }]))).changed(path, at, b), play = Play.of(x?.whole);
  if (!play) return null;
  const got = await play.run(empty, (r) => met[r.at] ?? []);
  if (got.ways.length) return 'another';
  const { settled, lacks } = found(got);
  return settled ? 'same' : `not known: ${lacks}`;
};
const method = (b) => `export class Shop {\n  remove(id) {\n${b}\n  }\n}\n`, fn = (b) => `import { ask, show } from './other';\nexport function f(a, list, on) {\n${b}\n}\n`;

test('what a function hands to others counts: which of them, with what, in which order, and what a function it hands out does', async () => {
  const met = { id: ['1', '2'] }, was = "this.model.remove(id, () => { this.view.show('gone', id); });";
  assert.equal(await of(method, was, 'this.model.remove(id, () => {});', met), 'another');
  assert.equal(await of(method, was, "this.model.remove(id, () => { this.view.show('gone', id + 1); });", met), 'another');
  assert.equal(await of(method, was, "const { view } = this; this.model.remove(id, () => { view.show('gone', id); });", met), 'same');
  assert.equal(await of(fn, 'show(a); ask(a);', 'ask(a); show(a);', { a: ['1', '2'] }), 'another');
  assert.equal(await of(fn, 'show(a); ask(a);', 'show(a); ask(a, on);', { a: ['1', '2'] }), 'another');
  // put into something of the program, or changed in it
  assert.equal(await of(fn, 'on.open = a;', 'on.open = !a;', { a: ['true', 'false'] }), 'another');
  assert.equal(await of(fn, 'return on.list.push(a);', 'return on.list.splice(on.list.length, 0, a);', { a: ['1', '2'], 'on.list': ['[1]', '[]'] }), 'another');   // (what is given back is another)
  assert.equal(await of(fn, 'on.list.push(a);', 'on.list.splice(on.list.length, 0, a);', { a: ['1', '2'], 'on.list': ['[1]', '[]'] }), 'same');
  assert.equal(await of(fn, 'on.list.push(a);', 'on.list.unshift(a);', { a: ['1', '2'], 'on.list': ['[1]', '[]'] }), 'another');
});

test('more than one thing is another, and all of it together does the same', async () => {
  assert.equal(await of(fn, 'if (a === 3) { return; }\nshow(a + 1);', 'if (a !== 3) { show(a + 1); }', { a: ['1', '2'] }), 'same');
  assert.equal(await of(fn, 'if (a === 3) { return; }\nshow(a + 1);', 'if (a !== 4) { show(a + 1); }', { a: ['1', '2'] }), 'another');
  assert.equal(await of(fn, 'return a < 1024 ? `${a} bytes` : `${ask(a / 1024, 2)}k`;', 'return !(a < 1024) ? `${ask(a / 1024, 2)}k` : `${a} bytes`;', { a: ['5', '3000'] }), 'same');
  assert.equal(await of(fn, 'return a < 1024 ? 1 : ask(a);', 'return a >= 1024 ? ask(a) : 1;', { a: ['5', '3000'] }), 'another');   // (with what is no number)
  assert.equal(await of(fn, 'let n = 0;\nfor (const x of list) n += x;\nreturn n;', 'return list.reduce((n, x) => n + x, 0);', { list: ['[1,2]', '[]'] }), 'same');
  assert.equal(await of(fn, 'switch (a) { case 1: return "one"; default: return "more"; }', 'return a === 1 ? "one" : "more";', { a: ['1', '2'] }), 'same');
  assert.equal(await of(fn, 'switch (a) { case 1: return "one"; default: return "more"; }', 'return a <= 1 ? "one" : "more";', { a: ['1', '2'] }), 'another');
  // a part of the page, and what stands on it
  assert.equal(await of(fn, 'return <b title="x" onClick={() => on(a)}>{a} of {list.length}</b>;', 'const n = list.length;\nreturn <b title="x" onClick={() => on(a)}>{a} of {n}</b>;', { a: ['1', '2'], list: ['[1]', '[]'] }), 'same');
  assert.equal(await of(fn, 'return <b title="x" onClick={() => on(a)}>{a} of {list.length}</b>;', 'const n = list.length;\nreturn <b title="x" onClick={() => on(n)}>{a} of {n}</b>;', { a: ['1', '2'], list: ['[1]', '[]'] }), 'another');
});

test('what waits, and a call to the outside that fails', async () => {
  const later = (b) => fn(b).replace('export function', 'export async function'), met = { a: ['true', 'false'] };
  assert.equal(await of(later, 'const how = a ? on.del : on.add;\nconst { data } = await how(list);\nshow(data);', 'const pick = (x: boolean) => x ? on.del : on.add;\nconst { data } = await pick(a)(list);\nshow(data);', met), 'same');
  assert.equal(await of(later, 'const how = a ? on.del : on.add;\nconst { data } = await how(list);\nshow(data);', 'const how = a ? on.del : on.add;\nhow(list);\nshow(list);', met), 'another');
  assert.equal(await of(later, 'on.busy = true;\ntry { await ask(); } finally { on.busy = false; }', 'on.busy = true;\nawait ask();\non.busy = false;', {}), 'another');
  assert.equal(await of(later, 'try { await ask(); } catch { show(1); }', 'try { await ask(); } catch { show(2); }', {}), 'another');
});

test('chance is tried between the numbers written there, and on each of them', async () => {
  assert.equal(await of(fn, 'return Math.random() < 0.8 ? 0 : 1;', 'return Math.random() >= 0.8 ? 1 : 0;'), 'same');
  assert.equal(await of(fn, 'return Math.random() < 0.8 ? 0 : 1;', 'return Math.random() > 0.8 ? 1 : 0;'), 'another');
  assert.equal(await of(fn, 'return Math.random() < 0.8 ? 0 : 1;', 'return Math.random() < 0.9 ? 0 : 1;'), 'another');
});

test('what nobody has a value for says nothing about itself: then nothing is settled', async () => {
  const lost = /^not known: nobody knows what `on\.open` is/;
  assert.match(await of(fn, 'if (on.open) show(1);', 'if (on.open === true) show(1);'), lost);
  assert.match(await of(fn, 'show(on.open ? 1 : 2);', 'show(!on.open ? 2 : 1);'), lost);
  assert.match(await of(fn, 'show(on.open + 1);', 'show(1 + on.open);'), lost);
  assert.match(await of(fn, 'show([1].includes(on.open));', 'show([1].indexOf(on.open) >= 0);'), lost);
  assert.match(await of(fn, 'try { show(on.open.x > 1); } catch { }', 'try { show(on.open.x > 2); } catch { }'), /^not known: nobody knows/);
  assert.match(await of(fn, 'show([on.open].filter(Boolean).length);', 'show([on.open].length);'), /^not known: nobody knows/);
  assert.match(await of(fn, 'show(list.filter((x) => on.has(x)).length);', 'show(list.filter((x) => !!on.has(x)).length);', { list: ['[1,2]'] }), /^not known: nobody knows/);
  // the same thing handed on is the same whatever it is
  assert.equal(await of(fn, 'const x = on.open; show(x);', 'show(on.open);'), 'same');
  assert.equal(await of(fn, 'const x = on.open; show(x);', 'show(on.shut);'), 'another');
});

test('settled is only what ran: each question both ways, each part of it, and each value more than once', async () => {
  assert.match(await of(fn, 'for (const x of list) { show(x); }', 'list.forEach((x) => { show(x); });', { list: ['[]'] }), /^not known: /);
  assert.match(await of(fn, 'if (a.size > 5 && a.kind === "new") return 1;\nreturn 2;', 'return a.size > 5 && a.kind === "new" ? 1 : 2;', { a: ['{}'] }), /^not known: /);
  assert.match(await of(fn, 'show(a.b.c); show(1);', 'show(a.b.c, 1);', { a: ['null'] }), /^not known: /);
});

test('no function is made of what cannot stand alone, and of a change outside of every function', async () => {
  assert.equal(await of(fn, 'return arguments.length;', 'return arguments.length + 0;'), null);
  assert.equal(await of(fn, 'return eval(a);', 'return eval(`${a}`);'), null);
  assert.equal(await of((b) => `const x = ${b};\nexport default x;\n`, '1', '2'), null);
  // with other parameters it is another function: then the one around it
  assert.equal(await of(fn, 'return list.filter((x) => on[x.name]);', 'return list.filter(({ name }) => on[name]);', { list: ['[{name:"a"}]', '[{name:"b"}]'], on: ['{a:true}', '{b:1}'] }), 'same');
  assert.equal(await of(fn, 'return list.filter((x) => on[x.name]);', 'return list.filter(({ id }) => on[id]);', { list: ['[{name:"a"}]', '[{name:"b"}]'], on: ['{a:true}', '{b:1}'] }), 'another');
});

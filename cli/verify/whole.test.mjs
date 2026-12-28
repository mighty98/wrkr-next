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
/** What comes of two versions, each around the same: 'settled', 'same' when they did the same and met what was not given to them, 'another', 'not known: why', or null when there is no function to run. met: what the page had, by how it is read. */
const of = async (around, was, now, met = {}, path = 'a.tsx') => {
  const [a, b] = [was, now].map(around), at = a.split('\n').findIndex((l, i) => l !== b.split('\n')[i]) + 1;
  const x = (await openReaches(await openGraph([{ path, text: a }]))).changed(path, at, b), play = Play.of(x?.whole);
  if (!play) return null;
  const got = await play.run(empty, (r) => met[r.at] ?? []);
  if (got.ways.length) return 'another';
  const { settled, lacks } = found({ ...got, outside: null });
  return !settled ? `not known: ${lacks}` : got.outside ? 'same' : found(got).settled ? 'settled' : 'none';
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
  assert.equal(await of(fn, 'let n = 0;\nfor (const x of list) n += x;\nreturn n;', 'return list.reduce((n, x) => n + x, 0);', { list: ['[1,2]', '[]'] }), 'settled');
  assert.equal(await of(fn, 'switch (a) { case 1: return "one"; default: return "more"; }', 'return a === 1 ? "one" : "more";', { a: ['1', '2'] }), 'settled');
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
  assert.equal(await of(fn, 'return list.filter((x) => on[x.name]);', 'return list.filter(({ name }) => on[name]);', { list: ['[{name:"a"}]', '[{name:"b"}]'], on: ['{a:true}', '{b:1}'] }), 'settled');
  assert.equal(await of(fn, 'return list.filter((x) => on[x.name]);', 'return list.filter(({ id }) => on[id]);', { list: ['[{name:"a"}]', '[{name:"b"}]'], on: ['{a:true}', '{b:1}'] }), 'another');
});

// Two that are another program and did the same here: each of them was once taken for the same.
test('a value and a key count as seen only when the app had them with something in them', async () => {
  const never = async (was, now, met, text) => { const is = await of(fn, was, now, met); assert.ok(is.startsWith(`not known: ${text}`), `${is}: ${was} | ${now}`); };
  await never('return Number(a);', 'const n = Number(a);\nreturn Math.round(n);', { a: ['undefined', 'null'] }, '`a` never gave anything');
  // each key that is put together or looked up by a value counts by itself: one with something under it says nothing of the others
  const box = { a: ['{btn_s:"x1"}', '{btn_s:"x2"}'] }, all = (x) => `const l = [];\nfor (const k of ["s", "m"]) l.push(${x});\nreturn l;`;
  for (const [was, now, said = was] of [
    ['a["btn_" + k]', 'a["btn_" + (k === "m" ? "md" : k)]'], ['a["btn_" + k]', 'a[`btn_${k === "m" ? "md" : k}`]'], ['a?.["btn_" + k]', 'a?.["btn_" + (k === "m" ? "md" : k)]'],
    ['a["btn_" + k] ? 1 : 0', 'a["btn_" + (k === "m" ? "md" : k)] ? 1 : 0', 'a["btn_" + k]'], ['a["btn_" + k] ?? 0', 'a["btn_" + (k === "m" ? "md" : k)] ?? 0', 'a["btn_" + k]'],
  ]) await never(all(was), all(now), box, `\`${said}\` never gave anything for "btn_m"`);
  await never('return a[list];', 'const k = `${list}`;\nreturn a[k];', { a: ['{new:"New"}', '{new:"N"}'], list: ['"new"', '"old"'] }, '`a[list]` never gave anything for "old"');
  await never('const o = {};\nfor (const x of list) o[x] += 1;\nreturn o;', 'const o = {}; for (const y of list) o[y] += 1;\nreturn o;', { list: ['["a"]', '["b","b"]'] }, '`o[x]` never gave anything for "a"');
  // the place in a list is no key; and where every key the app had has something under it, that is enough
  assert.equal(await of(fn, 'return list.map((x, i) => list[i + 1]);', 'const n = 1;\nreturn list.map((x, i) => list[i + n]);', { list: ['[1,2]', '[]'] }), 'settled');
  assert.equal(await of(fn, 'return a[`btn_${list}`];', 'const k = `btn_${list}`;\nreturn a[k];', { a: ['{btn_s:"x1",btn_m:"y"}', '{btn_s:"x2",btn_m:"z"}'], list: ['"s"', '"m"'] }), 'settled');
  // a key that is taken apart by a name that is worked out
  assert.equal(await of(fn, 'const { [list]: v } = a;\nreturn v;', 'const { [list]: w } = a;\nreturn w;', { a: ['{x:1}', '{x:2}'], list: ['"x"', '"y"'] }), null);
});

test('nothing is settled by what a function met that nobody gave it', async () => {
  const met = { a: ['1', '2'], list: ['[1,2]', '[]'] }, later = (b) => fn(b).replace('export function', 'export async function'), open = async (around, was, now) => { const is = await of(around, was, now, met); assert.ok(is && is !== 'settled', `${is}: ${now}`); };
  // the time
  await open(fn, 'return new Date().getDay() + 1;', 'const d = new Date().getDay() + 1;\nreturn d % 7;');
  await open(fn, 'return Date.now() / 1000;', 'const t = Date.now();\nreturn t / 60000;');
  await open(fn, 'return new Date();', 'const d = new Date();\nreturn d;');
  // where whoever looks at it is, and which language they have
  await open(fn, 'const n = a * 1000;\nreturn n.toLocaleString();', 'const n = a * 1000;\nreturn `${n.toLocaleString(undefined)}`;');
  assert.notEqual(await of(fn, 'const t = `${a}`;\nreturn t;', 'const t = a.toString();\nreturn t;', { a: ['new Date(5)', 'new Date(7)'] }), 'settled');
  // what a function that is handed out keeps from one time to the next
  await open(fn, 'let n = 0;\non.press(() => { n += 1; show(n); });', 'const n = 1;\non.press(() => { show(n); });');
  await open(fn, 'let n = 0;\nreturn () => { n += 1; return n; };', 'const n = 1;\nreturn () => n;');
  // what it is called on
  await open(fn, 'const c = on; const o = { v() { return this.id; } };\nc.click(o.v);', 'const o = { v() { return this.key; } };\non.click(o.v);');
  await open(fn, 'const o = { v() { return this.id; } };\nreturn [1].map(o.v);', 'const l = [1]; const p = { v() { return this.key; } };\nreturn l.map(p.v);');
  // what the rest of the program changes meanwhile: by a call, while it waits, before the function it handed out is run
  await open(fn, 'const v = on.x;\nask(); show(v);', 'ask();\nshow(on.x);');
  await open(fn, 'const n = list.length;\nask(list); show(n);', 'ask(list);\nshow(list.length);');
  await open(later, 'const n = list.length;\nawait 1; return n;', 'await 1;\nreturn list.length;');
  await open(fn, 'const c = on;\nc.press(() => { show(c.count); });', 'const { count } = on;\non.press(() => { show(count); });');
  // chance, another function of the language, and two names that may be one thing
  await open(fn, 'return Math.random().toString(36).slice(2);', 'const r = Math.random();\nreturn r.toString(36).slice(2, 4);');
  await open(fn, 'const o = { a };\nreturn Object.assign({}, o);', 'const o = { a };\nreturn Object.assign(o, {});');
  assert.notEqual(await of(fn, 'const n = on.length;\nlist.push(1); return n;', 'list.push(1);\nreturn on.length;', { list: ['[1,2]', '[]'], on: ['[1,2]', '[]'] }), 'settled');
  assert.equal(await of(fn, 'return Array(3);', 'return [undefined, undefined, undefined];'), 'another');
});

test('what is read has to give something at least once, and a name of a block is not the one around it', async () => {
  const met = { a: ['{id:1,name:"x"}', '{id:2,name:"y"}'], list: ['[{id:9}]', '[{id:1}]', '[]'] };
  assert.match(await of(fn, 'const note = a.note;\nreturn { id: a.id, note };', 'const { notes: note } = a;\nreturn { id: a.id, note };', met), /^not known: `a\.note` never gave anything/);
  assert.match(await of(fn, 'const n = a.max;\nreturn Math.min(n, 10);', 'const n = a.max;\nconst m = Math.min(n, 20); return m;', met), /^not known: `a\.max` never gave anything/);
  assert.match(await of(fn, 'return <b title={a.title}>{a.id}</b>;', 'const n = a.id;\nreturn <b title={a.titel}>{n}</b>;', met), /^not known: `a\.title` never gave anything/);
  // (what is set, counted up or taken away is no reading, and is done all the same)
  assert.equal(await of(fn, 'const o = { n: 0 };\nfor (const x of list) { o.n += x.id; o.n++; o.last = x.id; }\ndelete o.last; return o;', 'let n = 0;\nfor (const x of list) n = n + x.id + 1;\nreturn { n };', met), 'settled');
  const total = (b) => fn(b).replace('f(a, list, on)', 'f(list, total)'), block = 'for (const x of list) { const total = x.id; if (total > 5) return 1; }\n';
  assert.equal(await of(total, `${block}try { return total + 1; } catch { return 0; }`, `${block}try { const m = 2; return total + m; } catch { return 0; }`, { ...met, total: ['3', '4'] }), null);
  assert.equal(await of(fn, 'for (const x of list) { const n = x.id; if (n > 5) return n; }\nfor (const x of list) { const n = x.id; if (n > 0) return -n; }\nreturn 0;', 'for (const x of list) { const n = x.id; if (n > 5) return n; }\nfor (const y of list) { const n = y.id; if (n > 0) return -n; }\nreturn 0;', met), 'settled');
});

test('a function that only counts with what it is given is settled', async () => {
  const met = { a: ['1', '2'], list: ['[1,2]', '[]'] };
  assert.equal(await of(fn, 'const x = a + 1;\nreturn x * 2;', 'const y = a + 1;\nreturn 2 * y;', met), 'settled');
  assert.equal(await of(fn, 'const out = [];\nfor (const x of list) out.push(x * a);\nreturn out;', 'return list.map((x) => x * a);', met), 'settled');
  assert.equal(await of(fn, 'const x = a + 1;\nreturn x * 2;', 'const y = a + 1;\nreturn 3 * y;', met), 'another');
});

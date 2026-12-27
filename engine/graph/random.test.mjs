// Small programs nobody thought of, always the same ones: functions that hand lists, Maps, things of a library and what comes
// out of them to each other, to themselves, through names, fields, returns and lists. Every question has to come to an end, and
// its answer must not hang on what was asked before it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openGraph } from './index.mjs';
import { Flow } from './ports/flow.mjs';

const random = (seed) => () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
function program(seed) {
  const r = random(seed), one = (l) => l[Math.floor(r() * l.length)], plain = r() < 0.5, many = 2 + Math.floor(r() * 5), F = Array.from({ length: many }, (_, i) => `f${i}`);
  const value = (names, deep = 0) => {
    const v = () => (deep < 3 ? value(names, deep + 1) : one(names));
    if (plain) return one([() => one(names), () => one(names), () => `${one(names)}.next`, () => `${one(names)}.next`, () => `${one(names)}[0]`, ...(names.includes('p') && r() < 0.7 ? [] : [() => '[]', () => 'new Map()', () => 'make()', () => '[new Map()]', () => '{ next: [] }', () => '{ next: make() }', () => `{ next: ${v()} }`, () => `[${v()}]`])])();
    return one([() => one(names), () => one(names), () => one(names), () => `${one(names)}.next`, () => `${one(names)}.rest`, () => '[]', () => 'new Map()', () => 'new Set()', () => 'make()', () => 'JSON.parse(text)', () => "'a'",
      () => `[${v()}]`, () => `{ next: ${v()}, rest: ${v()} }`, () => `${one(F)}(${v()})`, () => `${one(F)}(${v()})`, () => `${one(names)}[0]`, () => `${one(names)}.map((x) => ${one([...names, 'x'])})`, () => `${one(names)}.filter((x) => ${one(names)})`,
      () => `(${v()} || ${v()})`, () => `(${one(names)} ? ${v()} : ${v()})`, () => `own.${one(['a', 'b'])}`, () => `new Own(${v()})`, () => `${one(names)}.get('a')`, () => `await ${v()}`])();
  };
  const line = (names) => plain ? one([() => `${one(names)}.${one(['push', 'set'])}(1);`, () => `${one(F)}(${value(names)}, ${value(names)});`, () => `${one(F)}(${value(names)});`, () => `${one(names)}.forEach((x) => { x.${one(['set', 'push'])}(1); ${one(F)}(x); });`])() : one([() => `${one(names)}.${one(['push', 'set', 'add', 'map', 'get', 'trim', 'next'])}(${value(names)});`, () => `${one(names)}.${one(['push', 'set'])}(1);`, () => `${one(F)}(${value(names)});`, () => `own.${one(['a', 'b'])} = ${value(names)};`,
    () => `${one(names)}.${one(['next', 'rest'])} = ${value(names)};`, () => `v = ${value(names)};`, () => `v = v.${one(['map', 'filter', 'concat', 'reduce'])}((x) => ${one(F)}(x));`, () => `${one(names)} = ${one(names)}.${one(['map', 'filter'])}((x) => ${one(F)}(x));`, () => `${one(names)}.forEach((x) => { x.${one(['set', 'push', 'trim'])}(1); ${one(F)}(x); });`, () => `for (const x of ${value(names)}) { x.push(1); ${one(F)}(x); }`])();
  return `import { make } from 'kit';\nconst got = make();\nclass Own extends Map { constructor(x) { super(); this.x = x; } get(k) { return this.x; } }\nlet v = ${value(['text', 'own'])};\nconst own = {};\n${F.map((f) => `async function ${f}(p, q) {\n${Array.from({ length: 1 + Math.floor(r() * 4) }, () => `  ${line(['p', 'q', 'v', 'own'])}\n`).join('')}${r() < 0.6 ? `  return ${value(['p', 'q', 'v'])};\n` : ''}}\n`).join('')}${Array.from({ length: 1 + Math.floor(r() * 4) }, () => `${one(F)}(${value(['v', 'own', 'got'])}, ${value(['v', 'own'])});\n`).join('')}`;
}

/** The method calls of a program with what is said of each: { [call]: answer }. `order`: as they are written, backwards, or each with nothing kept. */
async function said(text, order) {
  const g = await openGraph([{ path: 'a.ts', text }]);
  g.http.gives();
  const { trace } = g.http, all = g.resolver.sitesOf('a.ts').flatMap((s, i) => (s.x.refs || []).flatMap((e, j) => (e.call && e.k === 'attr' ? [[`${e.n} in line ${e.line}, ${i} ${j}`, e, trace.frame(s.env())]] : []))), out = {};
  for (const [name, e, at] of order === 'backwards' ? all.reverse() : all) { if (order === 'alone') trace.native.kept.clear(); out[name] = trace.native.owns(e.o, e.n, at); }
  return out;
}
/** Every value of a program, while the answer of `make()` is followed. */
async function followed(text) {
  const g = await openGraph([{ path: 'a.ts', text }]);
  g.http.gives();
  const { trace } = g.http, sites = g.resolver.sitesOf('a.ts');
  trace.flow = new Flow(trace);
  for (const s of sites) for (const b of s.x.binds || []) if (b.v?.e?.k === 'call' && b.v.e.f?.n === 'make') trace.flow.mark(b.v.e.f, [{ at: [], of: [] }]);
  for (const s of sites) for (const e of [...(s.x.refs || []), ...(s.x.returns || []), ...(s.x.binds || []).map((b) => b.v?.e)]) if (e) assert.ok(trace.ends(e, trace.frame(s.env())).length);
}

test('a list whose own method gives what it is made of again: while an answer is followed, that ends', async () => {
  await followed('let own = {};\nfunction again() {\n  own = own.map((x) => x);\n}\n');
});

test('a hundred and fifty programs: each question ends, and who asks first does not matter', async () => {
  for (let seed = 1; seed <= 150; seed++) {
    const text = program(seed), as = {};
    for (const order of ['as written', 'backwards', 'alone']) as[order] = await said(text, order);
    assert.deepEqual(as.backwards, as['as written'], `program ${seed}\n${text}`);
    assert.deepEqual(as.alone, as['as written'], `program ${seed}\n${text}`);
    await followed(text);
  }
});

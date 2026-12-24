// The graph on C and C++, one rule of the languages at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codeGraph } from './index.mjs';

async function graph(files) {
  const g = await codeGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
  assert.deepEqual(g.failed, []);
  return { ...g, from: (name) => [...new Set(g.refs.filter((r) => r.from.name === name).map((r) => r.to.name + (r.via ? '*' : '')))].sort(), at: (name, to) => g.refs.filter((r) => r.from.name === name && r.to.name === to).map((r) => `${r.to.path}:${r.to.start}`) };
}

test('C: a call goes to the definition behind the header, a static stays in its file', async () => {
  const g = await graph({
    'lib/store.h': 'int open_store(const char *name);\nvoid close_store(void);\n',
    'lib/store.c': '#include "store.h"\nstatic int check(void) { return 1; }\nint open_store(const char *name) { return check(); }\nvoid close_store(void) { check(); }\n',
    'app/main.c': '#include "../lib/store.h"\nstatic int check(void) { return 2; }\nint main(void) { open_store("a"); check(); lonely(); return 0; }\n',
    'other/x.c': 'int open_store(const char *name) { return 9; }\nvoid lonely(void) {}\n',
  });
  assert.deepEqual(g.at('main', 'open_store'), ['lib/store.c:3']);
  assert.deepEqual(g.at('main', 'check'), ['app/main.c:2']);
  assert.deepEqual(g.at('open_store', 'check'), ['lib/store.c:2']);
  assert.deepEqual(g.from('main'), ['check', 'open_store']);
});

test('C: macros, function pointers in tables, names that hide others', async () => {
  const g = await graph({
    'a.c': '#define TWICE(x) (run(x) + run(x))\n#define go run\n#define LIMIT 5\nstatic int run(int n) { return n; }\nstatic int do_open(int n) { return n; }\nstruct ops { int (*open)(int); };\nstatic const struct ops table = { .open = do_open };\nint a(void) { return TWICE(LIMIT); }\nint b(void) { return go(1); }\nint c(int (*run)(int)) { return run(2); }\nvoid d(void) { int do_open = 3; do_open++; }\n',
  });
  assert.deepEqual(g.from('a'), ['TWICE']);
  assert.deepEqual(g.from('TWICE'), ['run']);
  assert.deepEqual(g.from('b'), ['run']);
  assert.deepEqual(g.from('c'), []);
  assert.deepEqual(g.from('d'), []);
  assert.ok(g.refs.some((r) => r.to.name === 'do_open' && r.line === 7));
});

test('C++: classes in headers, methods outside them, namespaces, using, constructors', async () => {
  const g = await graph({
    'db/store.h': '#pragma once\nnamespace app { namespace db {\nclass Store {\n public:\n  explicit Store(int n);\n  int open(int n);\n  static Store *make();\n private:\n  int check() const;\n};\nint helper();\n} }\n',
    'db/store.cc': '#include "db/store.h"\nnamespace app::db {\nStore::Store(int n) { check(); }\nint Store::open(int n) { return check() + helper(); }\nStore *Store::make() { return new Store(1); }\nint Store::check() const { return 1; }\nint helper() { return 2; }\n}\n',
    'main.cc': '#include "db/store.h"\nusing app::db::Store;\nint main() { Store s(1); s.open(2); Store::make()->open(3); app::db::helper(); auto p = new Store(4); p->open(1); }\n',
  });
  assert.deepEqual(g.from('main'), ['Store.Store', 'Store.make', 'Store.open', 'helper']);
  assert.deepEqual(g.at('main', 'helper'), ['db/store.cc:7']);
  assert.deepEqual(g.from('Store.open'), ['Store.check', 'helper']);
  assert.deepEqual(g.from('Store.make'), ['Store.Store']);
  assert.deepEqual(g.from('Store.Store'), ['Store.check']);
});

test('C++: virtual methods, bases, templates, containers, smart pointers', async () => {
  const g = await graph({
    'a.cc': '#include <vector>\nstruct Shape { virtual int area() const = 0; int twice() { return area(); } virtual ~Shape() {} };\nstruct Sq : public Shape { int area() const override { return 1; } void own() { Shape::twice(); } };\nstruct Ci : Shape { int area() const override { return 2; } };\ntemplate <typename T> struct Box { T *v; T *operator->() { return v; } T &get() { return *v; } };\nint a(const Shape &s) { return s.area(); }\nvoid b(std::vector<Sq> &l) { for (auto &s : l) s.own(); l[0].area(); l.back().own(); }\nvoid c(Box<Sq> x) { x->own(); x.get().area(); }\nvoid d(std::unique_ptr<Sq> p) { p->own(); p.get()->area(); auto q = std::make_unique<Ci>(); q->area(); }\nvoid e(std::map<int, Sq> m) { for (auto &[k, v] : m) v.own(); auto it = m.find(1); it->second.area(); }\nvoid f(Shape *s) { static_cast<Sq *>(s)->own(); auto g = [&](Sq &z) { z.area(); }; if (auto *z = dynamic_cast<Ci *>(s)) z->twice(); }\n',
  });
  assert.deepEqual(g.from('a'), ['Ci.area*', 'Shape.area', 'Sq.area*']);
  for (const f of ['b', 'e']) assert.deepEqual(g.from(f), ['Sq.area', 'Sq.own'], f);
  assert.deepEqual(g.from('c').filter((x) => /^Sq/.test(x)), ['Sq.area', 'Sq.own']);
  assert.deepEqual(g.from('d'), ['Ci.area', 'Sq.area', 'Sq.own']);
  assert.deepEqual(g.from('f'), ['Shape.twice', 'Sq.area', 'Sq.own']);
  assert.deepEqual(g.from('Sq.own'), ['Shape.twice']);
});

test('C++: overloads by number and kind of arguments, scopes, uses of types and constants', async () => {
  const g = await graph({
    'a.cc': 'enum class Color { Red, Green };\nenum Mode { Fast, Slow };\nconst int kMax = 3;\nvoid put(int n) {}\nvoid put(const char *s) {}\nvoid put(int a, int b) {}\nvoid a() { put(1); }\nvoid b() { put("x"); }\nvoid c() { put(1, 2); }\nstruct K { void run() {} };\nvoid d(Color c) { K x; { int x = kMax; x++; } x.run(); if (c == Color::Red || Fast) return; }\nvoid e(unknown_t u) { u.run(); }\n',
  });
  assert.deepEqual(['a', 'b', 'c'].map((f) => g.at(f, 'put')), [['a.cc:4'], ['a.cc:5'], ['a.cc:6']]);
  assert.deepEqual(g.from('d'), ['K.run']);
  assert.deepEqual(g.from('e'), []);
  assert.deepEqual(g.unseen.map((u) => u.name), ['run']);
  assert.deepEqual([...new Set(g.uses.filter((u) => u.from?.name === 'd').map((u) => u.to.name))].sort(), ['Color', 'Fast', 'K', 'kMax']);
});

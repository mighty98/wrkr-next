// The graph on Go, one rule of the language at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codeGraph } from './index.mjs';

async function graph(files) {
  const g = await codeGraph(Object.entries({ 'go.mod': 'module example.com/app\n\ngo 1.22\n', ...files }).map(([path, text]) => ({ path, text })));
  assert.deepEqual(g.failed, []);
  const on = (r) => `${r.to.path}#${r.to.name}`;
  return {
    ...g,
    /** What a function reaches, as `file#name`; versions reached through an interface end in `*`. */
    from: (path, name) => [...new Set(g.refs.filter((r) => r.from.path === path && r.from.name === name).map((r) => on(r) + (r.via ? '*' : '')))].sort(),
  };
}

test('a package is a folder: functions, variables and methods from any of its files', async () => {
  const g = await graph({
    'store/a.go': 'package store\ntype Store struct{}\nfunc New() *Store { return &Store{} }\nvar shared = New()\n',
    'store/b.go': 'package store\nfunc (s *Store) Save() {}\nfunc use() { shared.Save(); New().Save(); helper() }\n',
    'store/c.go': 'package store\nfunc helper() {}\n',
    'other/c.go': 'package other\nfunc helper() {}\ntype Store struct{}\nfunc (s Store) Save() {}\n',
  });
  assert.deepEqual(g.from('store/b.go', 'use'), ['store/a.go#New', 'store/b.go#Store.Save', 'store/c.go#helper']);
});

test('a field and an entry are given the first of two values', async () => {
  const g = await graph({
    'a/a.go': 'package a\ntype Id struct{ Login string }\nfunc use(id *Id, all map[string]any) {\n\tid.Login, _ = all["sub"].(string)\n\tall["x"], _ = all["sub"]\n\thelper()\n}\nfunc helper() {}\n',
  });
  assert.deepEqual(g.from('a/a.go', 'use'), ['a/a.go#helper']);
});

test('imports by module path, by another name, and a package named unlike its folder', async () => {
  const g = await graph({
    'pkg/models/user.go': 'package models\ntype User struct{ Team Team }\ntype Team struct{}\nfunc (t Team) Name() string { return "" }\nfunc Find() (*User, error) { return nil, nil }\n',
    'pkg/go-log/log.go': 'package log\nfunc Info() {}\n',
    'cmd/main.go': 'package main\nimport (\n m "example.com/app/pkg/models"\n "example.com/app/pkg/go-log"\n)\nfunc main() {\n u, err := m.Find()\n _ = err\n u.Team.Name()\n log.Info()\n}\n',
  });
  assert.deepEqual(g.from('cmd/main.go', 'main'), ['pkg/go-log/log.go#Info', 'pkg/models/user.go#Find', 'pkg/models/user.go#Team.Name']);
});

test('an embedded struct lends its methods; the outer type’s own method comes first', async () => {
  const g = await graph({
    'a.go': 'package a\ntype Base struct{}\nfunc (b *Base) Open() { b.Close() }\nfunc (b *Base) Close() {}\ntype File struct{ *Base }\nfunc (f *File) Close() {}\nfunc use(f *File) { f.Open(); f.Close(); f.Base.Close() }\n',
  });
  assert.deepEqual(g.from('a.go', 'use'), ['a.go#Base.Close', 'a.go#Base.Open', 'a.go#File.Close']);
  assert.deepEqual(g.from('a.go', 'Base.Open'), ['a.go#Base.Close']);
});

test('an interface reaches the types that have its methods, and only those', async () => {
  const g = await graph({
    'a.go': 'package a\ntype Getter interface{ Get(id int) (string, error) }\ntype Mem struct{}\nfunc (m *Mem) Get(id int) (string, error) { return "", nil }\ntype Odd struct{}\nfunc (o Odd) Get() string { return "" }\ntype Named interface{ Getter\n Name() string }\nfunc use(g Getter, n Named) { g.Get(1) }\nfunc two(n Named) { n.Get(1) }\n',
    'b.go': 'package a\ntype Cache struct{ Getter }\nfunc viaField(c Cache) { c.Get(2) }\nvar _ Getter = (*Mem)(nil)\n',
  });
  assert.deepEqual(g.from('a.go', 'use'), ['a.go#Getter.Get', 'a.go#Mem.Get*']);
  assert.deepEqual(g.from('a.go', 'two'), ['a.go#Getter.Get']);
  assert.deepEqual(g.from('b.go', 'viaField'), ['a.go#Getter.Get', 'a.go#Mem.Get*']);
});

test('a name declared again in an inner block is another variable', async () => {
  const g = await graph({
    'a.go': 'package a\ntype A struct{}\nfunc (A) Go() {}\ntype B struct{}\nfunc (B) Go() {}\nfunc first() { x := A{}; if true { x := B{}; _ = x }; x.Go() }\nfunc second() { x := A{}; { x := B{}; x.Go() }; _ = x }\nfunc third(v any) { switch t := v.(type) { case A: t.Go()\n case *B: _ = t } }\nfunc next(n *N) { for n := n.next; n != nil; n = n.next { n.do() } }\ntype N struct{ next *N }\nfunc (n *N) do() {}\n',
  });
  assert.deepEqual(g.from('a.go', 'first'), ['a.go#A.Go']);
  assert.deepEqual(g.from('a.go', 'second'), ['a.go#B.Go']);
  assert.deepEqual(g.from('a.go', 'third'), ['a.go#A.Go']);
  assert.deepEqual(g.from('a.go', 'next'), ['a.go#N.do']);
});

test('slices, maps, channels, ranges and the two-value forms', async () => {
  const g = await graph({
    'a.go': 'package a\ntype U struct{}\nfunc (u *U) Go() {}\ntype Us []*U\nfunc (us Us) All() []*U { return us }\nfunc a(l []U) { for _, u := range l { u.Go() } }\nfunc b(m map[string]*U) { if u, ok := m["x"]; ok { u.Go() } }\nfunc c(ch chan *U) { for u := range ch { u.Go() } }\nfunc d(ch chan *U) { select { case u := <-ch: u.Go() } }\nfunc e(us Us) { for _, u := range us { u.Go() }; us.All()[0].Go() }\nfunc f(x any) { u, _ := x.(*U); u.Go() }\nfunc h() { var l []*U; l = append(l, new(U)); l[1:][0].Go() }\n',
  });
  for (const n of ['a', 'b', 'c', 'd', 'f', 'h']) assert.deepEqual(g.from('a.go', n), ['a.go#U.Go'], n);
  assert.deepEqual(g.from('a.go', 'e'), ['a.go#U.Go', 'a.go#Us.All']);
});

test('functions as values: literals, fields, named function types, method values', async () => {
  const g = await graph({
    'a.go': 'package a\ntype U struct{ run func() *U }\nfunc (u *U) Go() {}\ntype H func(int) *U\nfunc (h H) Serve() { h(1).Go() }\nfunc work(f func(*U)) {}\nfunc a() { f := func() *U { return nil }; f().Go() }\nfunc b(u *U) { u.run().Go() }\nfunc c(u *U) { work(func(x *U) { x.Go() }); go u.Go() }\nfunc d(u *U) { g := u.Go; g(); h := (*U).Go; _ = h }\n',
  });
  assert.deepEqual(g.from('a.go', 'H.Serve'), ['a.go#U.Go']);
  assert.deepEqual(g.from('a.go', 'a'), ['a.go#U.Go']);
  assert.deepEqual(g.from('a.go', 'b'), ['a.go#U.Go']);
  assert.deepEqual(g.from('a.go', 'c'), ['a.go#U.Go', 'a.go#work']);
  assert.deepEqual(g.from('a.go', 'd'), ['a.go#U.Go']);
});

test('generics: a container gives back what it holds', async () => {
  const g = await graph({
    'a.go': 'package a\ntype U struct{}\nfunc (u *U) Go() {}\ntype Box[T any] struct{ v T }\nfunc (b *Box[E]) Get() E { return b.v }\nfunc Make[T any](v T) *Box[T] { return &Box[T]{v: v} }\nfunc a(b *Box[*U]) { b.Get().Go() }\nfunc b() { x := Box[*U]{}; x.Get().Go() }\n',
  });
  assert.deepEqual(g.from('a.go', 'a'), ['a.go#Box.Get', 'a.go#U.Go']);
  assert.deepEqual(g.from('a.go', 'b'), ['a.go#Box.Get', 'a.go#U.Go']);
});

test('a variable named after the package it comes from', async () => {
  const g = await graph({
    'bus/bus.go': 'package bus\ntype Bus struct{}\nfunc New() *Bus { return nil }\nfunc (b *Bus) Send() {}\n',
    'a.go': 'package a\nimport "example.com/app/bus"\nfunc use() { if true { bus := bus.New(); bus.Send() }; bus.New() }\n',
  });
  assert.deepEqual(g.from('a.go', 'use'), ['bus/bus.go#Bus.Send', 'bus/bus.go#New']);
});

test('types without a name: test tables, fields, parameters', async () => {
  const g = await graph({
    'a.go': 'package a\ntype U struct{}\nfunc (u *U) Go() {}\nfunc (u *U) Stop() {}\ntype C struct{ opt struct{ u *U } }\nfunc a() { for _, tc := range []struct{ name string; u *U }{{"x", nil}} { tc.u.Go() } }\nfunc b(c C) { c.opt.u.Go() }\nfunc c(x interface{ Stop() }) { x.Stop() }\nfunc d() { tests := map[string]struct{ in U }{}; for _, tc := range tests { func() { tc.in.Go() }() } }\n',
  });
  for (const n of ['a', 'b', 'd']) assert.deepEqual(g.from('a.go', n), ['a.go#U.Go'], n);
  assert.deepEqual(g.from('a.go', 'c'), ['a.go#U.Stop*', 'a.go#c.<type>.Stop']);
});

test('a library kept in the project under its own name', async () => {
  const g = await graph({
    'go.mod': 'module example.com/app\n\nreplace (\n\torm.io/orm v1.2.3 => ./third/orm\n)\n',
    'third/orm/orm.go': 'package orm\nfunc Open() {}\n',
    'a.go': 'package a\nimport "orm.io/orm"\nfunc use() { orm.Open() }\n',
  });
  assert.deepEqual(g.from('a.go', 'use'), ['third/orm/orm.go#Open']);
});

test('constants and aliases of a package', async () => {
  const g = await graph({
    'conf/a.go': 'package conf\nconst Max = 3\nvar Default, other = 1, 2\ntype Alias = int\n',
    'conf/b.go': 'package conf\nfunc near() int { return Max }\n',
    'a.go': 'package a\nimport "example.com/app/conf"\nfunc far(x conf.Alias) int { return conf.Max + conf.Default }\n',
  });
  const of = (name) => [...new Set(g.uses.filter((u) => u.to.name === name).map((u) => u.from.name))].sort();
  assert.deepEqual(of('Max'), ['far', 'near']);
  assert.deepEqual(of('Default'), ['far']);
  assert.deepEqual(of('Alias'), ['far']);
});

test('Go beside TypeScript: each finds its own packages', async () => {
  const g = await codeGraph([
    { path: 'package.json', text: '{ "workspaces": ["packages/*"] }' }, { path: 'packages/ui/package.json', text: '{ "name": "@shop/ui", "main": "index.ts" }' },
    { path: 'packages/ui/index.ts', text: 'export function show() {}' }, { path: 'web/a.ts', text: "import { show } from '@shop/ui';\nexport const run = () => show();" },
    { path: 'go.mod', text: 'module shop' }, { path: 'pkg/a.go', text: 'package pkg\nfunc Run() { load() }\nfunc load() {}' },
  ]);
  assert.deepEqual(g.refs.filter((r) => r.call).map((r) => `${r.from.name} ${r.to.name}`).sort(), ['Run load', 'run show']);
});

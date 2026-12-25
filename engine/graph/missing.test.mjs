// Go: a method that is called and that the type does not have. The compiler refuses such a program, so each case here is known
// for certain: told where the type is written, and never told where another file, a type taken in or a program can give it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openGraph } from './index.mjs';

const SHELF = 'package shop\n\ntype Shelf struct { n int }\n\nfunc (s Shelf) Near(a int) int { return a }\nfunc (s *Shelf) Set(a int) { s.n = a }\nfunc NewShelf() *Shelf { return &Shelf{} }\n';
const F = (body, more = {}, top = '') => ({ 'shelf.go': SHELF, 'use.go': `package shop\n\n${top}\nfunc Use(p Shelf, q *Shelf) {\n\t${body}\n}\n`, ...more });
const lib = { 'go.mod': 'module acme.org/shop\n\ngo 1.22\n' };
const CASES = [
  ['literal', F('Shelf{}.Far(3)'), true], ['address of literal', F('(&Shelf{}).Far(3)'), true], ['name := literal', F('s := Shelf{}\n\ts.Far(3)'), true], ['name := &literal', F('s := &Shelf{}\n\ts.Far(3)'), true],
  ['var s Shelf', F('var s Shelf\n\ts.Far(3)'), true], ['parameter', F('p.Far(3)'), true], ['pointer parameter', F('q.Far(3)'), true], ['made by a function', F('s := NewShelf()\n\ts.Far(3)'), true], ['called on its result', F('NewShelf().Far(3)'), true], ['new(Shelf)', F('new(Shelf).Far(3)'), true],
  ['one of two results', F('s, err := Open()\n\t_ = err\n\ts.Far(3)', { 'open.go': 'package shop\n\nfunc Open() (*Shelf, error) { return nil, nil }\n' }), true], ['one of two results, the other', F('b, s := Open()\n\t_ = s\n\tb.Far(3)', { 'open.go': 'package shop\n\ntype Box struct{}\nfunc (b Box) Far(a int) {}\nfunc Open() (Box, *Shelf) { return Box{}, nil }\n' }), false],
  ['an interface that holds one', F('var s Fars = Shelf2{}\n\ts.Far(3)', {}, 'type Fars interface { Far(int) }\ntype Shelf2 struct{}\nfunc (s Shelf2) Far(a int) {}'), false], ['a function that gives an interface', F('s := Any()\n\ts.Far(3)', {}, 'type Fars interface { Far(int) }\nfunc Any() Fars { return nil }'), false],
  ['a function that gives what it is given', F('s := Same(Rack{})\n\ts.Far(3)', {}, 'type Rack struct{}\nfunc (r Rack) Far(a int) {}\nfunc Same[T any](x T) T { return x }'), false], ['a type parameter named like a type', F('s := Same(Rack{})\n\ts.Far(3)', {}, 'type Rack struct{}\nfunc (r Rack) Far(a int) {}\nfunc Same[Shelf any](x Shelf) Shelf { return x }'), false],
  ['a type of the same name in another package', F('s := shop2.Open()\n\ts.Far(3)', { ...lib, 'two/two.go': 'package shop2\n\ntype Shelf struct{}\nfunc (s Shelf) Far(a int) {}\nfunc Open() Shelf { return Shelf{} }\n' }, 'import shop2 "acme.org/shop/two"'), false],
  ['made in a literal of a list', F('for _, s := range []Rack{{}} { s.Far(3) }', {}, 'type Rack struct{}\nfunc (r Rack) Far(a int) {}'), false], ['a type test', F('var a any = p\n\tif s, ok := a.(*Shelf); ok { s.Far(3) }'), true], ['a switch over types', F('var a any = p\n\tswitch s := a.(type) {\n\tcase Rack:\n\t\ts.Far(3)\n\tcase Shelf:\n\t\ts.Near(3)\n\t}', {}, 'type Rack struct{}\nfunc (r Rack) Far(a int) {}'), false],
  ['a function in a variable', F('mk := func() Rack { return Rack{} }\n\tmk().Far(3)', {}, 'type Rack struct{}\nfunc (r Rack) Far(a int) {}'), false], ['a chain', F('NewShelf().Self().Far(3)', { 'self.go': 'package shop\n\nfunc (s *Shelf) Self() *Shelf { return s }\n' }), true],
  ['in a field', F('var b Box\n\tb.in.Far(3)', {}, 'type Box struct { in *Shelf }'), true], ['in a field of the receiver', F('', { 'more.go': 'package shop\n\ntype Box struct { in Shelf }\nfunc (b *Box) Go() { b.in.Far(1) }\n' }), true],
  ['an interface in a field', F('b := Box{in: p}\n\tb.in.Far(3)', {}, 'type Fars interface { Far(int) }\ntype Box struct { in Fars }'), false], ['a list in a field', F('var b Box\n\tb.in[0].Far(3)', {}, 'type Rack struct{}\nfunc (r Rack) Far(a int) {}\ntype Box struct { in []Rack }'), false],
  ['a type parameter in a field', F('b := Box[Rack]{}\n\tb.in.Far(3)', {}, 'type Rack struct{}\nfunc (r Rack) Far(a int) {}\ntype Box[Shelf any] struct { in Shelf }'), false], ['a field of what is taken in', F('var b Box\n\tb.in.Far(3)', {}, 'type Low struct { in Shelf }\ntype Box struct { Low }'), true],
  ['a field further out has the name first', F('var b Box\n\tb.in.Far(3)', {}, 'type Rack struct{}\nfunc (r Rack) Far(a int) {}\ntype Low struct { in Shelf }\ntype Box struct { Low; in Rack }'), false], ['many handed over', F('', { 'more.go': 'package shop\n\nfunc Go(l ...Shelf) { l[0].Near(1) }\n' }), false],
  ['a field of a type of a library', F('b := Box{}\n\tb.Shelf.Far(3)', {}, 'import "acme.org/lib"\ntype Box struct { lib.Shelf }'), false], ['a parameter with a type of a library of that name', F('', { 'more.go': 'package shop\n\nimport "acme.org/lib"\n\nfunc Go(s lib.Shelf, t *lib.Shelf) { s.Far(1); t.Far(1); u := lib.Shelf{}; u.Far(2); lib.Shelf{}.Far(3) }\n' }), false],
  ['once for each platform', { 'a_linux.go': 'package shop\n\ntype Low struct { n int }\n\nfunc New() *Low {\n\tl := &Low{}\n\tl.Init()\n\tl.Both()\n\treturn l\n}\nfunc (l *Low) Init() {}\n', 'a_windows.go': 'package shop\n\ntype Low struct{}\n\nfunc New() *Low { l := &Low{}; l.Both(); return l }\n', 'both.go': 'package shop\n\nfunc (l *Low) Both() {}\nfunc Go() { New().Both() }\n' }, false],
  ['once for each platform, and missing', { 'a_linux.go': 'package shop\n\ntype Low struct { n int }\n\nfunc (l *Low) Go() { l.Init() }\n', 'a_windows.go': 'package shop\n\ntype Low struct{}\n\nfunc (l *Low) Init() {}\n' }, true],
  ['receiver', F('', { 'more.go': 'package shop\n\nfunc (s *Shelf) Go() { s.Far(1) }\n' }), true], ['a method it has', F('Shelf{}.Near(3)\n\tq.Set(1)'), false],
  ['in another file of the folder', F('p.Far(3)', { 'far.go': 'package shop\n\nfunc (s Shelf) Far(a int) int { return a }\n' }), false],
  ['only under a build tag', F('p.Far(3)', { 'far_linux.go': '//go:build linux\n\npackage shop\n\nfunc (s Shelf) Far(a int) int { return a }\n' }), false],
  ['a field that is a function', F('Box{}.Far(3)', {}, 'type Box struct { Far func(int) }'), false], ['taken in from another', F('Box{}.Far(3)', {}, 'type Rack struct{}\nfunc (r Rack) Far(a int) {}\ntype Box struct { Rack }'), false],
  ['taken in from another by pointer', F('Box{}.Far(3)', {}, 'type Rack struct{}\nfunc (r *Rack) Far(a int) {}\ntype Box struct { *Rack }'), false],
  ['taken in from a library', F('Box{}.Far(3)', {}, 'import "sync"\ntype Box struct { sync.Mutex }'), false], ['taken in, an interface', F('Box{}.Far(3)', {}, 'type Fars interface { Far(int) }\ntype Box struct { Fars }'), false],
  ['taken in, an interface of a library', F('Box{}.Far(3)', {}, 'import "io"\ntype Box struct { io.Reader }'), false], ['taken in, an interface with one of a library', F('Box{}.Far(3)', {}, 'import "io"\ntype Fars interface { io.Reader }\ntype Box struct { Fars }'), false],
  ['taken in, none has it', F('Box{}.Far(3)', {}, 'type Rack struct{}\ntype Box struct { Rack }'), true],
   ['another name for a type of a library', F('var b Box\n\tb.Far(3)', {}, 'import "sync"\ntype Box = sync.Mutex'), false],
  ['a type made of a library\'s', F('var b Box\n\tb.Far(3)', {}, 'import "sync"\ntype Box struct { m sync.Mutex }'), true], ['a type over an interface', F('var b Box\n\tb.Far(3)', {}, 'type Fars interface { Far(int) }\ntype Box Fars'), false],
  ['an interface without it', F('var b Fars\n\tb.Far(3)', {}, 'type Fars interface { Near(int) }'), true], ['an interface with an interface of a library', F('var b Fars\n\tb.Far(3)', {}, 'import "io"\ntype Fars interface { io.Reader }'), false],
  ['a type parameter', F('', { 'g.go': 'package shop\n\ntype Fars interface { Far(int) }\nfunc All[T Fars](x T) { x.Far(3) }\n' }), false], ['a type with a type parameter', F('b := Box[int]{}\n\tb.Far(3)', {}, 'type Box[T any] struct { v T }\nfunc (b Box[T]) Far(a T) {}'), false],
  ['a name hides the type', F('Shelf := Rack{}\n\tShelf.Far(3)', {}, 'type Rack struct{}\nfunc (r Rack) Far(a int) {}'), false], ['declared again further in', F('s := Shelf{}\n\t{\n\t\ts := Rack{}\n\t\ts.Far(3)\n\t}\n\t_ = s', {}, 'type Rack struct{}\nfunc (r Rack) Far(a int) {}'), false],
  ['the same type name inside a function', F('type Shelf struct { Far func(int) }\n\ts := Shelf{}\n\ts.Far(3)'), false], ['written for another build', { ...F('p.Far(3)'), 'shelf.go': '//go:build !linux\n\n' + SHELF, 'shelf_linux.go': '//go:build linux\n\npackage shop\n\ntype Shelf struct{}\n\nfunc (s Shelf) Far(a int) {}\n' }, false],
  ['generated files are not there', F('p.Far(3)', { 'gen.go': 'package shop\n\n//go:generate stringer -type=Shelf\n' }), false], ['a tested package in its own folder', F('', { 'use_test.go': 'package shop_test\n\nimport "acme.org/shop"\n\nfunc t() { shop.Shelf{}.Far(3) }\n', ...lib }), true],
  ['another package of the project', F('', { 'app/a.go': 'package app\n\nimport "acme.org/shop"\n\nfunc t(p shop.Shelf) { p.Far(3) }\n', ...lib }), true], 
  ['in cgo', F('p.Far(3)', { 'c.go': 'package shop\n\nimport "C"\n' }), true], 
];

for (const [name, files, told] of CASES) test(`a missing method: ${name}`, async () => {
  const g = await openGraph(Object.entries(files).map(([path, text]) => ({ path, text }))), got = Object.keys(files).filter((p) => p.endsWith('.go')).flatMap((p) => g.proofs(p).missing.filter((m) => !m.why).map((m) => m.name));
  assert.equal(got.length > 0, told, got.join());
});

test('a type written once for each platform: each method is known to be used', async () => {
  const files = CASES.find(([n]) => n === 'once for each platform')[1], g = await openGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
  const users = (path, name) => [...new Set(g.users(g.defs.find((d) => d.path === path && d.name.endsWith(name))).refs.map((u) => u.from.path))].sort();
  assert.deepEqual(users('a_linux.go', 'Init'), ['a_linux.go']);
  assert.deepEqual(users('both.go', 'Both'), ['a_linux.go', 'a_windows.go', 'both.go']);
});

// The graph on Swift, one rule of the language at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codeGraph } from './index.mjs';

async function graph(files) {
  const g = await codeGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
  assert.deepEqual(g.failed, []);
  return { ...g, from: (name) => [...new Set(g.refs.filter((r) => r.from.name === name).map((r) => r.to.name + (r.via ? '*' : '')))].sort(), at: (name, to) => g.refs.filter((r) => r.from.name === name && r.to.name === to).map((r) => `${r.to.path}:${r.to.start}`) };
}

test('files of a module see each other, extensions add from any file, initialisers, super', async () => {
  const g = await graph({
    'Sources/App/User.swift': 'class Base { init() {}\n func hello() {} }\nclass User: Base {\n  let team: Team\n  init(team: Team) { self.team = team; super.init(); setup() }\n  private func setup() {}\n  override func hello() { super.hello() }\n}\nstruct Team { func go() {} }\n',
    'Sources/App/More.swift': 'extension User { func more() { team.go(); hello() }\n var label: String { return name() }\n func name() -> String { return "" } }\n',
    'Sources/App/Main.swift': 'func run() { let u = User(team: Team()); u.more(); print(u.label) }\nfunc sub(_ b: Base) { b.hello() }\n',
  });
  assert.deepEqual(g.from('run'), ['User.init', 'User.label', 'User.more']);
  assert.deepEqual(g.from('User.more'), ['Team.go', 'User.hello']);
  assert.deepEqual(g.from('User.label'), ['User.name']);
  assert.deepEqual(g.from('User.init'), ['Base.init', 'User.setup']);
  assert.deepEqual(g.from('User.hello'), ['Base.hello']);
  assert.deepEqual(g.from('sub'), ['Base.hello', 'User.hello*']);
});

test('labels tell functions apart; defaults and trailing closures', async () => {
  const g = await graph({ 'a.swift': 'func send(_ a: Int) {}\nfunc send(to a: Int) {}\nfunc send(to a: Int, now b: Bool = true, then: () -> Void) {}\nfunc a() { send(1) }\nfunc b() { send(to: 1) }\nfunc c() { send(to: 1) { } }\nfunc d() { send(to: 1, now: false) { } }\n' });
  assert.deepEqual(['a', 'b', 'c', 'd'].map((f) => g.at(f, 'send')), [['a.swift:1'], ['a.swift:2'], ['a.swift:3'], ['a.swift:3']]);
});

test('protocols, their extensions and what conforms; generics', async () => {
  const g = await graph({ 'a.swift': 'protocol Shape { func area() -> Int }\nextension Shape { func twice() -> Int { return area() * 2 } }\nstruct Sq: Shape { func area() -> Int { return 1 } }\nstruct Ci {}\nextension Ci: Shape { func area() -> Int { return 2 } }\nclass Box<T: Shape> { let item: T\n init(_ i: T) { item = i }\n func get() -> T { return item } }\nfunc a(_ s: Shape) { s.area(); s.twice() }\nfunc b<T: Shape>(_ s: T) { s.area() }\nfunc c(_ x: Box<Sq>) { x.get().area(); x.item.twice() }\n' });
  assert.deepEqual(g.from('a'), ['Ci.area*', 'Shape.area', 'Shape.twice', 'Sq.area*']);
  assert.deepEqual(g.from('b'), ['Ci.area*', 'Shape.area', 'Sq.area*']);
  assert.deepEqual(g.from('c'), ['Box.get', 'Shape.twice', 'Sq.area']);
});

test('optionals, guard and if let, closures, collections, enums with values', async () => {
  const g = await graph({ 'a.swift': 'struct U { func go() {}\n func ok() -> Bool { return true }\n var friend: U? }\nenum Ev { case one(U), two(a: Int, b: U), three }\nclass C { var map: [String: U] = [:]\n var list = [U]()\n func a() { guard let z = map["a"] else { return }; z.go(); if let f = z.friend, f.ok() { f.go() } }\n func b() { list.filter { $0.ok() }.forEach { u in u.go() }; for (i, u) in list.enumerated() where u.ok() { u.go() } }\n func c(_ e: Ev) { switch e { case .one(let u): u.go()\n case let .two(_, b): b.ok()\n default: break } }\n func d() { list.first?.go(); map.values.map { $0 }.first!.ok(); let l = list[0]; l.go() } }\n' });
  for (const f of ['C.a', 'C.b', 'C.c', 'C.d']) assert.deepEqual(g.from(f).filter((x) => /^U\.(go|ok)$/.test(x)), ['U.go', 'U.ok'], f);
});

test('types, constants, private names, and what it cannot see', async () => {
  const g = await graph({
    'a.swift': 'let limit = 5\ntypealias Handler = (U) -> Void\nstruct U { func go() {} }\nprivate func helper() {}\nfunc a(h: Handler) { helper(); if limit > 3 { h(U()) } }\nfunc b(x: Outside) { x.thing().go(); .shared.go() }\n',
    'b.swift': 'private func helper() {}\nfunc c() { helper() }\n',
  });
  assert.deepEqual(g.at('a', 'helper'), ['a.swift:4']);
  assert.deepEqual(g.at('c', 'helper'), ['b.swift:1']);
  assert.deepEqual(g.from('b'), []);
  assert.deepEqual([...new Set(g.unseen.map((u) => u.name))], ['go']);
  assert.deepEqual([...new Set(g.uses.filter((u) => u.from?.name === 'a').map((u) => u.to.name))].sort(), ['Handler', 'U', 'limit']);
});

test('a type nested in an extension is reported in its own file; closures given to something nameless', async () => {
  const g = await graph({ 'a.swift': 'struct T {}\n', 'b.swift': 'extension T {\n struct In { let u = U()\n func f() { u.go() } }\n}\nstruct U { init() {}\n func go() {} }\nfunc z(_ x: [Int]) { (x.count > 1 ? x : x) { $0.go() } }\n' });
  assert.deepEqual([...new Set(g.refs.map((r) => `${r.from.path}:${r.line} ${r.to.name}`))].sort(), ['b.swift:2 U.init', 'b.swift:3 U.go']);
});

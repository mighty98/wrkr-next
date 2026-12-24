// The graph on C#, one rule of the language at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codeGraph } from './index.mjs';

async function graph(files) {
  const g = await codeGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
  assert.deepEqual(g.failed, []);
  return { ...g, from: (name) => [...new Set(g.refs.filter((r) => r.from.name === name).map((r) => r.to.name + (r.via ? '*' : '')))].sort() };
}

test('namespaces, usings, aliases and nested types', async () => {
  const g = await graph({
    'M.cs': 'namespace App.Models;\npublic class User { public Team Team { get; set; } public User(string n) { } public class Key { public void Turn() { } } }\npublic class Team { public void Go() { } }\n',
    'D.cs': 'namespace App.Data { public class Repo { public Models.User Find() => null; } }\nnamespace Other { public class Repo { public int Find() => 1; } }\n',
    'W.cs': 'using App.Data;\nusing T = App.Models.Team;\nnamespace App.Web;\npublic class C { void A() { new Repo().Find().Team.Go(); new T().Go(); } void B() { var u = new App.Models.User("x"); new Models.User.Key().Turn(); } }\n',
  });
  assert.deepEqual(g.from('C.A'), ['Repo.Find', 'Team.Go']);
  assert.ok(g.refs.filter((r) => r.from.name === 'C.A' && r.to.name === 'Repo.Find').every((r) => r.to.start === 1));
  assert.deepEqual(g.from('C.B'), ['User', 'User.Key.Turn']);
});

test('interfaces, overrides, base calls, partial classes, properties', async () => {
  const g = await graph({
    'a.cs': 'interface IShape { int Area(); IShape Next { get; } }\nclass Sq : IShape { public int Area() => 1; public IShape Next => this; }\nclass Base { public virtual void Hi() { Low(); } protected void Low() { } }\npartial class Kid : Base { public override void Hi() { base.Hi(); More(); } }\n',
    'b.cs': 'partial class Kid { void More() { } public Sq Owner { get { return Make(); } } Sq Make() => new Sq(); }\nclass X { void A(IShape s) { s.Area(); } void B(Kid k) { k.Hi(); k.Owner.Area(); } }\n',
  });
  assert.deepEqual(g.from('X.A'), ['IShape.Area', 'Sq.Area*']);
  assert.deepEqual(g.from('X.B'), ['Kid.Hi', 'Kid.Owner', 'Sq.Area']);
  assert.deepEqual(g.from('Kid.Hi'), ['Base.Hi', 'Kid.More']);
  assert.deepEqual(g.from('Kid.Owner'), ['Kid.Make']);
});

test('extension methods, LINQ, lambdas, queries', async () => {
  const g = await graph({
    'a.cs': 'using System.Linq;\nnamespace App;\nclass U { public bool Ok() => true; public U Friend; public void Go() { } }\nstatic class Ext { public static U Twice(this U u) => u; public static T Second<T>(this System.Collections.Generic.IEnumerable<T> l) => default(T); public static void Twice(this string s) { } }\nclass X {\n  void A(List<U> l) { foreach (var x in l.Where(a => a.Ok()).Select(b => b.Friend)) x.Go(); }\n  void B(U u, List<U> l) { u.Twice().Go(); l.Second().Go(); }\n  void C(List<U> l) { var m = from k in l where k.Ok() select k.Friend; m.First().Go(); }\n  void D() { Func<int, U> f = i => new U(); f(1).Go(); f.Invoke(2)?.Go(); }\n}\n',
  });
  assert.deepEqual(g.from('X.A'), ['U.Go', 'U.Ok']);
  assert.deepEqual(g.from('X.B'), ['Ext.Second', 'Ext.Twice', 'U.Go']);
  assert.deepEqual(g.from('X.C'), ['U.Go', 'U.Ok']);
  assert.deepEqual(g.from('X.D'), ['U.Go']);
});

test('async, patterns, tuples, switch, records, header constructors', async () => {
  const g = await graph({
    'a.cs': 'using System.Threading.Tasks;\nclass U { public void Go() { } }\nclass Admin : U { public void Rule() { } }\nrecord P(int X, U Who);\nclass R { public async Task<U> Find() => new U(); public (U, int) Pair() => (new U(), 1); }\nclass S(R repo) {\n  async Task A() { (await repo.Find()).Go(); var u = await repo.Find().ConfigureAwait(false); u.Go(); }\n  void B(object o) { if (o is Admin a && true) a.Rule(); switch (o) { case U b: b.Go(); break; } }\n  void C(P p) { p.Who.Go(); var (x, y) = repo.Pair(); x.Go(); }\n  void D(U u) { var z = u ?? new Admin(); z.Go(); var w = u switch { Admin q => q, _ => null }; w?.Rule(); }\n}\n',
  });
  assert.deepEqual(g.from('S.A'), ['R.Find', 'U.Go']);
  assert.deepEqual(g.from('S.B'), ['Admin.Rule', 'U.Go']);
  assert.deepEqual(g.from('S.C'), ['R.Pair', 'U.Go']);
  assert.deepEqual(g.from('S.D'), ['Admin.Rule', 'U.Go']);
});

test('overloads by their arguments, optional and named ones', async () => {
  const g = await graph({
    'a.cs': 'class U { }\nclass M {\n  public void Put(string s) { }\n  public void Put(U u, int n = 1) { }\n  public void Put(int a, int b) { }\n  void A() { Put("x"); }\n  void B(U u) { Put(u); Put(u: u, n: 3); }\n  void C() { Put(1, 2); }\n}\n',
  });
  const to = (n) => [...new Set(g.refs.filter((r) => r.from.name === n).map((r) => r.to.start))];
  assert.deepEqual(to('M.A'), [3]);
  assert.deepEqual(to('M.B'), [4]);
  assert.deepEqual(to('M.C'), [5]);
});

test('a type and its generic namesake are two types', async () => {
  const g = await graph({
    'a.cs': 'namespace A;\nclass U { public void Go() { } }\nstatic class Outcome { public static Outcome<T> From<T>(T v) => new Outcome<T>(); }\n',
    'b.cs': 'namespace A;\nstruct Outcome<T> { public T Get() => default; public void Check() { } }\nclass X { void A(Outcome<U> o) { o.Get().Go(); } void B() { var o = Outcome.From(1); o.Check(); } }\n',
  });
  assert.deepEqual(g.from('X.A'), ['Outcome.Get', 'U.Go']);
  assert.deepEqual(g.from('X.B'), ['Outcome.Check', 'Outcome.From']);
});

test('two programs in one repository, each with its own Person', async () => {
  const g = await graph({
    'one/Program.cs': 'class Person { public void Go() { } }\nclass P1 { void A() { new Person().Go(); } }\n',
    'two/Program.cs': 'class Person { public void Go() { } }\nclass P2 { void A() { new Person().Go(); } }\n',
  });
  assert.deepEqual([...new Set(g.refs.map((r) => `${r.from.path} ${r.to.path}`))].sort(), ['one/Program.cs one/Program.cs', 'two/Program.cs two/Program.cs']);
});

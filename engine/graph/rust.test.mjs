// The graph on Rust, one rule of the language at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codeGraph } from './index.mjs';

async function graph(files) {
  const g = await codeGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
  assert.deepEqual(g.failed, []);
  return { ...g, from: (name) => [...new Set(g.refs.filter((r) => r.from.name === name).map((r) => r.to.name + (r.via ? '*' : '')))].sort(), at: (name, to) => g.refs.find((r) => r.from.name === name && r.to.name === to)?.to.path };
}
const CARGO = (name) => `[package]\nname = "${name}"\nversion = "0.1.0"\n`;

test('modules, use, globs, re-exports, super and another crate', async () => {
  const g = await graph({
    'core/Cargo.toml': CARGO('my-core'), 'app/Cargo.toml': CARGO('app'),
    'core/src/lib.rs': 'pub mod user;\npub use user::User;\npub fn boot() {}\n',
    'core/src/user.rs': 'pub struct User { pub team: Team }\npub struct Team;\nimpl User { pub fn new() -> Self { User { team: Team } } }\nimpl Team { pub fn go(&self) { super::boot(); } }\n',
    'app/src/main.rs': 'mod util;\nuse my_core::{User, boot as start};\nuse util::*;\nfn main() { User::new().team.go(); start(); help(); crate::util::deep::low(); }\nfn boot() {}\n',
    'app/src/util/mod.rs': 'pub mod deep;\npub fn help() { self::deep::low(); }\n',
    'app/src/util/deep.rs': 'pub fn low() { super::help(); }\n',
  });
  assert.deepEqual(g.from('main'), ['Team.go', 'User.new', 'boot', 'help', 'low']);
  assert.equal(g.at('main', 'boot'), 'core/src/lib.rs');
  assert.deepEqual(g.from('Team.go'), ['boot']);
  assert.deepEqual(g.from('low'), ['help']);
});

test('traits: default methods, dyn, bounds, and the impls behind them', async () => {
  const g = await graph({
    'src/lib.rs': 'trait Shape { fn area(&self) -> i32; fn show(&self) { self.area(); } }\nstruct Sq; struct Ci;\nimpl Shape for Sq { fn area(&self) -> i32 { 1 } }\nimpl Shape for Ci { fn area(&self) -> i32 { 2 } }\nfn a(s: &dyn Shape) { s.area(); }\nfn b<T: Shape>(t: T) { t.show(); }\nfn c(s: Box<dyn Shape>) { s.show(); }\nfn d<T>(t: &T) where T: Shape { t.area(); }\nfn e() { Sq.area(); }\n',
  });
  for (const f of ['a', 'd']) assert.deepEqual(g.from(f), ['Ci.area*', 'Shape.area', 'Sq.area*']);
  assert.deepEqual(g.from('b'), ['Shape.show']);
  assert.deepEqual(g.from('c'), ['Shape.show']);
  assert.deepEqual(g.from('e'), ['Sq.area']);
});

test('impl blocks in other files, generics, Self, derived constructors', async () => {
  const g = await graph({
    'src/lib.rs': 'mod more;\n#[derive(Default)]\npub struct Car { pub n: i32 }\npub struct Pool<T> { items: Vec<T> }\nimpl<T> Pool<T> { fn first(&self) -> Option<&T> { self.items.first() } fn all(&self) -> &Vec<T> { &self.items } }\nfn a(p: Pool<Car>) { p.first().unwrap().run(); for c in p.all() { c.stop(); } }\nfn b() { let c = Car::default(); c.run(); }\n',
    'src/more.rs': 'use crate::Car;\nimpl Car { pub fn run(&self) { Self::make().stop(); } pub fn stop(&self) {} fn make() -> Self { Car { n: 1 } } }\n',
  });
  assert.deepEqual(g.from('a'), ['Car.run', 'Car.stop', 'Pool.all', 'Pool.first']);
  assert.deepEqual(g.from('b'), ['Car.run']);
  assert.deepEqual(g.from('Car.run'), ['Car.make', 'Car.stop']);
});

test('patterns, enums, Option, Result, ?, closures and iterators', async () => {
  const g = await graph({
    'src/lib.rs': 'struct U { f: Option<Box<U>> }\nimpl U { fn go(&self) {} fn ok(&self) -> bool { true } }\nenum Ev { One(U), Pair(i32, U), Named { who: U, n: i32 } }\nfn load() -> Result<U, String> { todo!() }\nfn a(e: Ev) { match e { Ev::One(u) => u.go(), Ev::Pair(_, u) if u.ok() => {} Ev::Named { who, .. } => who.go(), _ => {} } }\nfn b() -> Result<(), String> { load()?.go(); if let Ok(u) = load() { u.ok(); } Ok(()) }\nfn c(l: Vec<U>) { l.iter().filter(|u| u.ok()).map(|u| u).for_each(|u| u.go()); }\nfn d(l: Vec<(i32, U)>) { for (i, (_, u)) in l.iter().enumerate() { u.go(); } let Some((_, x)) = l.first() else { return }; x.ok(); }\nfn e(u: U) { if let Some(f) = &u.f { f.go(); } let g = u.f.as_ref().map(|x| x.ok()); }\n',
  });
  for (const f of ['a', 'c', 'd', 'e']) assert.deepEqual(g.from(f), ['U.go', 'U.ok'], f);
  assert.deepEqual(g.from('b'), ['U.go', 'U.ok', 'load']);
});

test('shared and locked values, async, statics', async () => {
  const g = await graph({
    'src/lib.rs': 'use std::sync::{Arc, Mutex};\nstruct Db; impl Db { async fn get(&self) -> Row { Row } fn close(&self) {} }\nstruct Row; impl Row { fn id(&self) {} }\nstruct App { db: Arc<Mutex<Db>> }\nstatic MAIN: Db = Db;\nimpl App { async fn a(&self) { let d = self.db.lock().unwrap(); d.get().await.id(); } fn b(&self) { Arc::clone(&self.db).lock().unwrap().close(); MAIN.close(); } }\n',
  });
  assert.deepEqual(g.from('App.a'), ['Db.get', 'Row.id']);
  assert.deepEqual(g.from('App.b'), ['Db.close']);
});

test('macros: arguments, matches!, json!, and code that is not code', async () => {
  const g = await graph({
    'src/lib.rs': 'struct U; impl U { fn go(&self) -> i32 { 1 } fn ok(&self) -> bool { true } }\nfn mk() -> U { U }\nfn a(u: U) { println!("{}", u.go()); assert!(u.ok(), "x"); let l = vec![mk(), mk()]; l[0].go(); }\nfn b(u: Option<U>) { if matches!(&u, Some(x) if x.ok()) {} }\nfn c(u: U) { json!({ "a": u.go(), "b": { "c": if u.ok() { 1 } else { 2 } } }); }\nmacro_rules! m { ($x:expr) => { $x.go() }; }\n',
  });
  assert.deepEqual(g.from('a'), ['U.go', 'U.ok', 'mk']);
  assert.deepEqual(g.from('b'), ['U.ok']);
  assert.deepEqual(g.from('c'), ['U.go', 'U.ok']);
});

test('functions a macro writes, shadowed names, Deref, blanket traits, modules by declaration', async () => {
  const g = await graph({
    'Cargo.toml': '[package]\nname = "x"\n',
    'src/lib.rs': 'macro_rules! verb {\n  ($n:ident, GET) => { verb!(\n /// doc\n $n, GET2); };\n  ($(#[$m:meta])+ $n:ident, $v:ident) => { $(#[$m])* pub fn $n(r: R) -> R { r.go(); r } };\n}\nverb!(get, GET);\nstruct R; impl R { fn go(&self) {} }\nstruct W(R); impl std::ops::Deref for W { type Target = R; fn deref(&self) -> &R { &self.0 } }\ntrait Ext { fn twice(&self) {} }\nimpl<T> Ext for T {}\nfn a() { get(R).go(); }\nfn b(w: W) { w.go(); R.twice(); }\nfn c(x: R, y: W) { let x = y; x.0; x.own(); }\nimpl W { fn own(&self) {} }\n',
    'tests/all.rs': 'mod util;\nfn t() { util::help(); util::T::new().run(); }\n',
    'tests/util.rs': 'pub fn help() {}\npub struct T;\nimpl T { pub fn new() -> T { T } pub fn run(self) { x::get(todo!()); } }\n',
  });
  assert.deepEqual(g.from('get'), ['R.go']);
  assert.deepEqual(g.from('a'), ['R.go', 'get']);
  assert.deepEqual(g.from('b'), ['Ext.twice', 'R.go']);
  assert.deepEqual(g.from('c'), ['W.own']);
  assert.deepEqual(g.from('t'), ['T.new', 'T.run', 'help']);
  assert.deepEqual(g.from('T.run'), ['get']);
});

test('uses of types and constants; what it cannot see is said', async () => {
  const g = await graph({
    'src/lib.rs': 'mod k;\nuse k::LIMIT;\npub struct Cfg { n: i32 }\ntype Map = Vec<Cfg>;\nfn a(m: Map) -> Cfg { let x = LIMIT + k::OTHER; Cfg { n: x } }\nfn b(x: Outside) { x.thing().go(); }\nstruct Z; impl Z { fn go(&self) {} }\n',
    'src/k.rs': 'pub const LIMIT: i32 = 1;\npub static OTHER: i32 = 2;\n',
  });
  const used = (f) => [...new Set(g.uses.filter((u) => u.from?.name === f).map((u) => u.to.name))].sort();
  assert.deepEqual(used('a'), ['Cfg', 'LIMIT', 'Map', 'OTHER']);
  assert.deepEqual(g.from('b'), []);
  assert.deepEqual(g.unseen.map((u) => u.name), ['go']);
});

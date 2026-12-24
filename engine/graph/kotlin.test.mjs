// The graph on Kotlin, one rule of the language at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codeGraph } from './index.mjs';

async function graph(files) {
  const g = await codeGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
  assert.deepEqual(g.failed, []);
  return { ...g, from: (name) => [...new Set(g.refs.filter((r) => r.from.name === name).map((r) => r.to.name + (r.via ? '*' : '')))].sort() };
}

test('packages, imports, top-level functions and constructors', async () => {
  const g = await graph({
    'a/User.kt': 'package a\nclass User(val name: String, val team: Team)\nclass Team { fun go() {} }\nfun load(): User = TODO()\nclass Other\n',
    'b/Main.kt': 'package b\nimport a.User\nimport a.load as fetch\nimport a.*\nfun main() {\n  val u = fetch()\n  u.team.go()\n  User("x", Team())\n  helper()\n}\n',
    'b/Help.kt': 'package b\nfun helper() {}\n',
    'c/Help.kt': 'package c\nfun helper() {}\n',
  });
  assert.deepEqual(g.from('main'), ['Team.go', 'User', 'helper', 'load']);
  assert.ok(g.refs.some((r) => r.from.name === 'main' && r.to.path === 'b/Help.kt'));
});

test('members, companions, objects, interfaces and overrides', async () => {
  const g = await graph({
    'a.kt': 'package a\ninterface Shape { fun area(): Int }\nclass Sq : Shape { override fun area() = 1 }\nopen class Base(val n: Int) { open fun hi() { low() }\n  fun low() {} }\nclass Kid : Base(1) { override fun hi() { super.hi() }\n  companion object { fun make(): Kid = Kid() } }\nobject Tool { fun run2() {} }\nfun a(s: Shape) { s.area() }\nfun b() { Kid.make().hi(); Tool.run2(); Kid().low() }\n',
  });
  assert.deepEqual(g.from('a'), ['Shape.area', 'Sq.area*']);
  assert.deepEqual(g.from('b'), ['Base.low', 'Kid.Companion.make', 'Kid.hi', 'Tool.run2']);
  assert.deepEqual(g.from('Kid.hi'), ['Base.hi']);
  assert.deepEqual(g.from('Base.hi'), ['Base.low']);
});

test('extension functions go by their receiver', async () => {
  const g = await graph({
    'a.kt': 'package a\nclass U { fun go() {} }\nclass V\nfun U.label(): U { go(); this.go(); return this }\nfun V.label() {}\nfun <T> List<T>.second(): T = this[1]\nfun a(u: U, l: List<U>) { u.label().go(); l.second().go() }\nfun b(v: V) { v.label() }\n',
  });
  assert.deepEqual(g.from('a'), ['U.go', 'label', 'second']);
  assert.deepEqual(g.from('label'), ['U.go']);
  assert.equal(g.refs.filter((r) => r.from.name === 'b')[0].to.start, 5);
});

test('blocks: it, named parameters, let, apply, with, and the value of the last line', async () => {
  const g = await graph({
    'a.kt': 'package a\nclass U { val next: U? = null\n  fun go() {}\n  fun stop(): U = this }\nfun a(l: List<U>) { l.filter { it.next != null }.forEach { u -> u.go() }; l.map { it.stop() }.first().go() }\nfun b(u: U?) { u?.let { it.go() }; u?.let { x -> x.stop() }?.go() }\nfun c(u: U) { u.apply { go() }; with(u) { stop() }; u.also { it.go() }.go() }\nfun d(l: Map<String, U>) { for ((k, v) in l) v.go(); l.values.forEach(U::go) }\nfun e(run: (U) -> Unit) {}\nfun f() { e { it.go() }; e(fun(x: U) { x.stop() }) }\n',
  });
  for (const n of ['a', 'b', 'c']) assert.deepEqual(g.from(n), ['U.go', 'U.stop'], n);
  assert.deepEqual(g.from('d'), ['U.go']);
  assert.deepEqual(g.from('f'), ['U.go', 'U.stop', 'e']);
});

test('smart values: elvis, when, if as a value, lazy, getters, lateinit', async () => {
  const g = await graph({
    'a.kt': 'package a\nclass U { fun go() {} }\nclass A {\n  private val x by lazy { U() }\n  lateinit var y: U\n  val z: U get() = U()\n  fun a() { x.go(); y.go() }\n  fun b(u: U?) { val v = u ?: return; v.go() }\n  fun c(n: Int) { val v = when (n) { 1 -> U(); else -> null }; v?.go(); val w = if (n > 1) U() else y; w.go() }\n  fun d() { z.go() }\n}\n',
  });
  assert.deepEqual(g.from('A.a'), ['U.go']);
  assert.deepEqual(g.from('A.b'), ['U.go']);
  assert.deepEqual(g.from('A.c'), ['U.go']);
  assert.deepEqual(g.from('A.d'), ['A.z', 'U.go']);
});

test('Java and Kotlin in one project', async () => {
  const g = await graph({
    'a/J.java': 'package a;\npublic class J { private K k; public String getName() { return k.hello(); } public K getK() { return k; } void use(K k) { k.getTitle(); } }\n',
    'a/K.kt': 'package a\nclass K(val title: String) { fun hello(): String = ""\n  fun use(j: J) { j.name; j.getK().hello() } }\n',
  });
  assert.deepEqual(g.from('J.getName'), ['K.hello']);
  assert.deepEqual(g.from('K.use'), ['J.getK', 'J.getName', 'K.hello']);
});

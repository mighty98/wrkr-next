// Python: the call reaches the right function, and what cannot be seen is said.
import assert from 'node:assert/strict';
import test from 'node:test';
import { codeGraph } from './index.mjs';

async function graph(files) {
  const g = await codeGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
  assert.deepEqual(g.failed, []);
  const at = (p) => `${p.path}#${p.name}`;
  return { callees: (from) => [...new Set(g.refs.filter((r) => at(r.from) === from).map((r) => at(r.to) + (r.via ? ` (${r.via})` : '')))].sort(), unseen: g.unseen.map((u) => `${at(u.from)} ${u.name}`) };
}

const SHOP = {
  'shop/__init__.py': 'from .store import Store as Store\n',
  'shop/base.py': `
class Repo:
    def load(self, key): ...
    def first(self, keys):
        return self.load(keys[0])
`,
  'shop/store.py': `
from __future__ import annotations
from typing import Iterator, overload
from .base import Repo

class Item:
    def price(self): ...

class Store(Repo):
    size: int = 0
    def __init__(self, items: list[Item] | None = None):
        self.items = items or []
        self.best = self.items[0]
    @property
    def cheapest(self) -> Item: ...
    @property
    def label(self): return self._label
    @label.setter
    def label(self, v): self._label = clean(v)
    def load(self, key):
        return self.items[key]
    @classmethod
    def open(cls) -> Store:
        return cls()
    def __enter__(self): return self
    def __exit__(self, *a): self.close()
    def close(self): ...
    def __iter__(self) -> Iterator[Item]: ...
    @overload
    def find(self, k: int) -> Item: ...
    @overload
    def find(self, k: str) -> Item: ...
    def find(self, k): return self.load(k)

def clean(v): return v
`,
  'app.py': `
import shop
from shop import Store

def total(store: Store):
    return sum(i.price() for i in store)

def main():
    with Store.open() as s:
        s.first([1]).price()
        s.cheapest.price()
        s.best.price()
        s.label = "x"
        s.find(1).price()
        total(s)
    shop.Store().close()

def later(thing):
    thing.close()

def unrelated(f):
    f.write("close")
`,
};

test('values are followed through properties, containers, with, inheritance and re-exports', async () => {
  const g = await graph(SHOP);
  const S = 'shop/store.py#Store';
  assert.deepEqual(g.callees('app.py#main'), ['app.py#total', 'shop/base.py#Repo.first', 'shop/store.py#Item.price', `${S}.__init__`, `${S}.cheapest`, `${S}.close`, `${S}.find`, `${S}.label`, `${S}.open`]);
  assert.deepEqual(g.callees('app.py#total'), ['shop/store.py#Item.price']);
});

test('a base class calling its own method reaches the version a subclass puts in its place', async () => {
  const g = await graph(SHOP);
  assert.deepEqual(g.callees('shop/base.py#Repo.first'), ['shop/base.py#Repo.load', 'shop/store.py#Store.load (override)']);
});

test('every definition of a repeated name keeps its own body', async () => {
  const g = await graph(SHOP);
  assert.deepEqual(g.callees('shop/store.py#Store.find'), ['shop/store.py#Store.load']);
  assert.deepEqual(g.callees('shop/store.py#Store.label'), ['shop/store.py#clean']);
});

test('a receiver nobody can name is listed as unseen, never linked by its method name', async () => {
  const g = await graph(SHOP);
  assert.deepEqual(g.callees('app.py#later'), []);
  assert.ok(g.unseen.includes('app.py#later close'));
  assert.deepEqual(g.callees('app.py#unrelated'), []);
});

test('a decorator is a call, and an outside type remembers what is inside it', async () => {
  const g = await graph({ 'a.py': `
from contextvars import ContextVar
class Session:
    def user(self): ...
current: ContextVar[Session] = ContextVar("current")
def logged(f): return f
@logged
def who():
    return current.get().user()
` });
  assert.deepEqual(g.callees('a.py#who'), ['a.py#Session.user', 'a.py#logged']);
});

test('classes that build and iterate themselves end', async () => {
  const g = await graph({ 'a.py': `
class Node:
    def __iter__(self): return self
    def __next__(self): return self.child()
    def child(self): return Node()
def walk(n: Node):
    for x in n:
        for y in x:
            y.child()
` });
  assert.deepEqual(g.callees('a.py#walk'), ['a.py#Node.child']);
});

test('a file that imports a module with its own name, in a repository with two source roots', async () => {
  const g = await graph({
    'a/src/json.py': 'import json\ndef dump(): json.dump()\n',
    'b/src/json.py': 'def dump(): ...\n',
  });
  assert.deepEqual(g.callees('b/src/json.py#dump'), []);
});

test('two parents that share one: super goes through both before the one they share', async () => {
  const g = await graph({
    'a.py': 'class Root:\n    def go(self): ...\nclass Left(Root): ...\nclass Right(Root):\n    def go(self): ...\nclass Both(Left, Right):\n    def go(self): super().go()\n',
  });
  assert.deepEqual(g.callees('a.py#Both.go'), ['a.py#Right.go']);
});

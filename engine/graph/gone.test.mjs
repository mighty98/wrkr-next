// A name of the project is gone and a line still uses it: false only where it can come from nowhere else.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EVERYBODY, SOMEWHERE } from './everybody.mjs';
import { LANGUAGE, PAGE, declared } from './everybody.make.mjs';
import { openGraph } from './index.mjs';

/** What is said of `name` on the last line of a file that writes it. */
const said = async (path, text, name = 'pay', more = {}) => {
  const g = await openGraph(Object.entries({ [path]: text, ...more }).map(([p, t]) => ({ path: p, text: t })));
  const is = g.alive(path, text.split('\n').findLastIndex((l) => l.includes(name)) + 1, name);
  return is?.why ? 'unknown' : is;
};
const all = async (cases, want) => { for (const c of cases) assert.equal(await said(...c), want, c[1]); };

test('nothing gives it: it is gone', () => all([
  ['a.js', 'export function go() { return pay(1); }\n'],
  ['p/A.java', 'package p;\nclass A {\n  int go() { return pay(); }\n}\n'],
  ['a.go', 'package a\n\nfunc Go() int { return pay() }\n', 'pay', { 'go.mod': 'module x\n' }],
], false));

test('In Python a library can give a name to every file, so there it is never certain', () => all([
  ['a.py', 'def go():\n    return pay()\n'],
  ['a.py', 'from kit import *\n\n\ndef go():\n    return pay()\n', 'pay', { 'kit.py': 'def tax():\n    return 1\n' }],
], 'unknown'));

test('Rust and C++ have no second reader yet (understood/), so nothing is certain there; each of these is gone when they have', () => all([
  ['src/lib.rs', 'pub fn go() -> i32 { pay() }\n', 'pay', { 'Cargo.toml': '[package]\nname = "x"\n' }],
  ['a.cpp', 'int go() { return pay(); }\n'],
  ['a.cpp', '#include "kit.h"\nint go() { return pay(); }\n', 'pay', { 'kit.h': 'int tax();\n' }],
], 'unknown'));

test('a library that is taken in as a whole may give it', () => all([
  ['a.py', 'from kit import *\n\n\ndef go():\n    return pay()\n'],
  ['p/A.java', 'package p;\nimport static kit.Money.*;\nclass A {\n  int go() { return pay(); }\n}\n'],
  ['p/A.java', 'package p;\nimport kit.*;\nclass A {\n  Object go() { return new Pay(); }\n}\n', 'Pay'],
  ['A.kt', 'package p\nimport kit.*\nfun go(): Int = pay()\n'],
  ['a.go', 'package a\n\nimport . "kit/money"\n\nfunc Go() int { return Pay() }\n', 'Pay', { 'go.mod': 'module x\n' }],
  ['A.cs', 'using Kit;\nnamespace P;\nclass A { object Go() { return new Pay(); } }\n', 'Pay'],
  ['A.swift', 'import Kit\nfunc go() -> Int { return pay() }\n'],
  ['src/lib.rs', 'use kit::*;\npub fn go() -> i32 { pay() }\n', 'pay', { 'Cargo.toml': '[package]\nname = "x"\n' }],
  ['a.cpp', '#include <kit.h>\nint go() { return pay(); }\n'],
  ['a.rb', "require 'kit'\ndef go\n  pay()\nend\n"],
  ['a.php', '<?php\nfunction go() { return pay(); }\n'],
  // and so may a parent that is not of the project
  ['a.py', 'from kit import Base\n\n\nclass A(Base):\n    pass\n\n\ndef go():\n    return A().pay()\n'],
  ['p/A.java', 'package p;\nimport kit.Base;\nclass A extends Base {\n  int go() { return pay(); }\n}\n'],
], 'unknown'));

test('the language gives it to everybody', async () => {
  await all([['a.py', 'def go():\n    return print(1)\n', 'print'], ['a.js', 'export const go = () => parseInt("1");\n', 'parseInt']], true);
  // (Go's reader keeps no use of those: the line does not name it)
  await all([['a.go', 'package a\n\nfunc Go() int { return max(1, 2) }\n', 'max', { 'go.mod': 'module x\n' }]], null);
  // whether there is a page or Node around it hangs on where it runs
  assert.equal(await said('a.js', 'export const go = () => fetch("/");\n', 'fetch'), 'unknown');
});

test('the names everybody has are those the files of the standard have; run everybody.make.mjs when this fails', () => {
  assert.deepEqual([...EVERYBODY.ecma].sort(), declared(LANGUAGE));
  assert.deepEqual(declared(PAGE).filter((n) => !SOMEWHERE.ecma.has(n) && !EVERYBODY.ecma.has(n)), []);
});
